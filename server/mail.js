import nodemailer from 'nodemailer';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export function createTransport(env) {
  if (!env.SMTP_HOST) {
    console.warn('SMTP_HOST is not set: emails are printed here instead of sent.');
    return {
      sendMail: async (m) => console.log(`\n--- email to ${m.to}\n${m.subject}\n${m.text}\n---`),
      verify: async () => true,
    };
  }
  const port = Number(env.SMTP_PORT || 587);
  return nodemailer.createTransport({
    host: env.SMTP_HOST,
    port,
    secure: port === 465,
    requireTLS: port !== 465,
    auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
    pool: true,
    maxConnections: 3,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
}

function layout({ heading, paragraphs = [], code, button, color = '#1a1400', footer }) {
  return `<!doctype html><html lang="en"><body style="margin:0;background:#ffffff;font-family:Arial,Helvetica,sans-serif;color:#1a1400">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:24px 16px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px"><tr><td>
<div style="height:12px;background:#ffcd00;margin-bottom:28px"></div>
<h1 style="font-size:28px;line-height:1.15;margin:0 0 16px;color:${color}">${esc(heading)}</h1>
${paragraphs.map((p) => `<p style="font-size:17px;line-height:1.5;margin:0 0 14px">${esc(p)}</p>`).join('\n')}
${code ? `<p style="font-size:38px;font-weight:bold;letter-spacing:6px;margin:20px 0">${esc(code)}</p>` : ''}
${button ? `<p style="margin:24px 0"><a href="${esc(button.url)}" style="display:inline-block;background:#d3121b;color:#ffffff;text-decoration:none;font-size:18px;font-weight:bold;padding:16px 26px;border-radius:8px">${esc(button.label)}</a></p>` : ''}
${footer ? `<p style="font-size:14px;line-height:1.5;color:#5c5540;margin:28px 0 0">${esc(footer)}</p>` : ''}
</td></tr></table></td></tr></table></body></html>`;
}

function message({ to, subject, urgent, ...content }) {
  const { heading, paragraphs = [], code, button, footer } = content;
  const text = [heading, ...paragraphs, code, button && `${button.label}: ${button.url}`, footer].filter(Boolean).join('\n\n');
  return {
    to, subject, text, html: layout(content),
    ...(urgent && { priority: 'high', headers: { 'X-Priority': '1', Importance: 'high' } }),
  };
}

export const mapsUrl = (lat, lng) => `https://www.google.com/maps/search/?api=1&query=${lat},${lng}`;

export function createMailer({ transport, from, publicUrl }) {
  const send = (m) => transport.sendMail({ from, ...message(m) });
  return {
    code: ({ to, code, kind }) => send({
      to,
      subject: `${code} is your Sentry code`,
      heading: kind === 'reset' ? 'Reset your password' : 'Confirm your email',
      paragraphs: ['Enter this code in the app. It works for 15 minutes.'],
      code,
      footer: 'If you did not ask for this, ignore this email.',
    }),

    invite: ({ to, inviter, group, code }) => send({
      to,
      subject: `${inviter} invited you to their SOS group`,
      heading: `Join ${group} on Sentry`,
      paragraphs: [
        `${inviter} wants you to be alerted if they need help. When someone in the group sends an SOS, everyone else gets an alarm and their location.`,
        `Install the app, create an account with this email address, and the invitation will be waiting. You can also enter the group code ${code}.`,
      ],
      button: { label: 'Open Sentry', url: `${publicUrl}/join/${code}` },
      footer: 'If you do not know this person, ignore this email.',
    }),

    sos: ({ to, sender, alert }) => {
      const located = alert.lat != null;
      const sent = new Date(alert.created_at).toISOString().slice(0, 16).replace('T', ' ');
      return send({
        to,
        urgent: true,
        subject: `SOS: ${sender} needs help`,
        heading: `${sender} needs help`,
        color: '#d3121b',
        paragraphs: [
          `${sender} sent an SOS at ${sent} UTC.`,
          located
            ? `Location: ${alert.lat.toFixed(6)}, ${alert.lng.toFixed(6)}, accurate to about ${Math.round(alert.accuracy)} m.`
            : 'Their phone has not shared a location yet. You will get another email as soon as it does.',
          'Call them now. If you cannot reach them, call 112.',
        ],
        button: located
          ? { label: 'Open location in Maps', url: mapsUrl(alert.lat, alert.lng) }
          : { label: 'Open the alert', url: `${publicUrl}/alert/${alert.id}` },
        footer: `Follow their live location in the app: ${publicUrl}/alert/${alert.id}`,
      });
    },

    safe: ({ to, sender }) => send({
      to,
      subject: `${sender} is safe`,
      heading: `${sender} is safe`,
      color: '#00734a',
      paragraphs: [`${sender} ended the SOS and marked themselves as safe.`],
    }),
  };
}
