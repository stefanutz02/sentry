import { randomUUID } from 'node:crypto';
import { mapsUrl } from './mail.js';
import { notification } from './push.js';

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;

// Web apps cannot play their own siren on a locked phone, only trigger the
// phone's notification sound. So the notification repeats, for about five
// minutes, until each person taps "I've seen it".
export const REPEAT_AFTER = [8, 8, 8, 10, 10, 15, 15, 20, 20, 30, 30, 40, 40, 40].map((s) => s * SEC);
const EMAIL_RETRY = [5, 15, 45, 120, 300].map((s) => s * SEC);
const FIRST_TTL = 4 * 60 * 60; // seconds: still worth delivering to a phone that was off
const EXPIRE_AFTER = 24 * HOUR;
const DELETE_AFTER = 7 * 24 * HOUR;

export function createAlerts({ db, push, mailer, publicUrl, changed, now = Date.now }) {
  const byId = (id) => db.get('SELECT a.*, u.name AS sender FROM alerts a JOIN users u ON u.id = a.user_id WHERE a.id = ?', id);
  const audience = (a) => [a.user_id, ...db.all('SELECT user_id FROM deliveries WHERE alert_id = ?', a.id).map((r) => r.user_id)];
  const announce = (a) => changed(audience(a));

  const recipients = (userId) => db.all(
    `SELECT DISTINCT o.user_id AS id FROM members mine JOIN members o ON o.group_id = mine.group_id
     WHERE mine.user_id = ? AND o.user_id != ?`, userId, userId,
  ).map((r) => r.id);

  function setLocation(id, loc) {
    db.run('UPDATE alerts SET lat = ?, lng = ?, accuracy = ?, located_at = ? WHERE id = ?', loc.lat, loc.lng, loc.accuracy, loc.at, id);
  }

  function sosPayload(a) {
    const where = a.lat != null
      ? `Location: ${a.lat.toFixed(5)}, ${a.lng.toFixed(5)} (within ${Math.round(a.accuracy)} m). Tap to open.`
      : 'Tap to open. Waiting for their location.';
    return notification({ kind: 'sos', title: `SOS: ${a.sender} needs help`, body: where, url: `${publicUrl}/alert/${a.id}`, alertId: a.id });
  }

  /** One round of notifications to everyone who has not reacted yet. */
  async function pushRound(a) {
    const waiting = db.all('SELECT user_id FROM deliveries WHERE alert_id = ? AND seen_at IS NULL', a.id);
    const delay = REPEAT_AFTER[a.round];
    db.run('UPDATE alerts SET round = round + 1, next_push_at = ? WHERE id = ?', waiting.length && delay ? now() + delay : null, a.id);
    const payload = sosPayload(a);
    await Promise.all(waiting.map(async ({ user_id }) => {
      const n = await push.toUser(user_id, payload, { ttl: a.round === 0 ? FIRST_TTL : 30 });
      if (n) db.run('UPDATE deliveries SET pushed = MAX(pushed, ?) WHERE alert_id = ? AND user_id = ?', n, a.id, user_id);
    }));
    if (a.round === 0) announce(a);
  }

  async function sendEmail(d) {
    const a = byId(d.alert_id);
    const { email } = db.get('SELECT email FROM users WHERE id = ?', d.user_id);
    // Claimed before the slow part, so the next tick does not send it twice.
    db.run(`UPDATE deliveries SET email_state = 'sending' WHERE alert_id = ? AND user_id = ?`, d.alert_id, d.user_id);
    // If a first location arrives meanwhile the row goes back to 'pending'; leave that alone.
    const settle = (state, attempts, next) => db.run(
      `UPDATE deliveries SET email_state = ?, email_attempts = ?, email_next_at = ?
       WHERE alert_id = ? AND user_id = ? AND email_state = 'sending'`, state, attempts, next, d.alert_id, d.user_id);
    try {
      await mailer.sos({ to: email, sender: a.sender, alert: a });
      settle('sent', 0, 0);
    } catch (err) {
      const retry = EMAIL_RETRY[d.email_attempts];
      console.error(`SOS email failed (attempt ${d.email_attempts + 1}): ${err.message}`);
      settle(retry ? 'pending' : 'failed', d.email_attempts + 1, retry ? now() + retry : 0);
    }
    announce(a);
  }

  /** Does everything that is due. State lives in the database, so a restart
   *  in the middle of an alert carries on where it stopped. */
  async function tick() {
    const t = now();
    const jobs = [
      ...db.all(`SELECT a.*, u.name AS sender FROM alerts a JOIN users u ON u.id = a.user_id
                 WHERE a.status = 'active' AND a.next_push_at <= ?`, t).map(pushRound),
      ...db.all(`SELECT d.* FROM deliveries d JOIN alerts a ON a.id = d.alert_id
                 WHERE a.status = 'active' AND d.email_state = 'pending' AND d.email_next_at <= ?`, t).map(sendEmail),
    ];
    for (const r of await Promise.allSettled(jobs)) if (r.status === 'rejected') console.error('alert job failed', r.reason);
  }

  function cleanup() {
    const t = now();
    for (const a of db.all(`SELECT * FROM alerts WHERE status = 'active' AND created_at < ?`, t - EXPIRE_AFTER)) {
      db.run(`UPDATE alerts SET status = 'expired', ended_at = ?, next_push_at = NULL WHERE id = ?`, t, a.id);
      announce(a);
    }
    db.run('DELETE FROM alerts WHERE created_at < ?', t - DELETE_AFTER);
    db.run('DELETE FROM codes WHERE expires_at < ?', t);
    db.run('DELETE FROM sessions WHERE seen_at < ?', t - 400 * 24 * HOUR);
  }

  return {
    recipients,

    /** Returns the alert, or null if the sender has nobody to alert. */
    start(userId, clientId, location) {
      // The phone retries until it hears back, so the same SOS can arrive twice.
      const same = db.get('SELECT * FROM alerts WHERE user_id = ? AND client_id = ?', userId, clientId);
      if (same) return same;

      const people = recipients(userId);
      if (!people.length) return null;

      const t = now();
      const id = db.tx(() => {
        const active = db.get(`SELECT id FROM alerts WHERE user_id = ? AND status = 'active'`, userId);
        const alertId = active?.id ?? randomUUID();
        if (active) {
          // Pressed again, for instance on a second phone: sound the alarm again.
          db.run('UPDATE alerts SET round = 0, next_push_at = ? WHERE id = ?', t, alertId);
          db.run('UPDATE deliveries SET seen_at = NULL WHERE alert_id = ?', alertId);
        } else {
          db.run('INSERT INTO alerts (id, user_id, client_id, created_at, next_push_at) VALUES (?, ?, ?, ?, ?)', alertId, userId, clientId, t, t);
        }
        for (const p of people) db.run('INSERT OR IGNORE INTO deliveries (alert_id, user_id) VALUES (?, ?)', alertId, p);
        if (location) setLocation(alertId, location);
        return alertId;
      });
      const alert = byId(id);
      announce(alert);
      tick();
      return alert;
    },

    locate(userId, id, location) {
      const a = byId(id);
      if (!a || a.user_id !== userId || a.status !== 'active') return false;
      if (a.located_at && location.at < a.located_at) return true;
      const first = a.lat == null;
      setLocation(id, location);
      if (first) {
        // The alarm went out without a place. Tell everyone where, right away.
        db.run(`UPDATE deliveries SET email_state = 'pending', email_attempts = 0, email_next_at = 0 WHERE alert_id = ?`, id);
        db.run('UPDATE alerts SET next_push_at = ? WHERE id = ?', now(), id);
        tick();
      }
      announce(a);
      return true;
    },

    seen(userId, id) {
      const { changes } = db.run('UPDATE deliveries SET seen_at = ? WHERE alert_id = ? AND user_id = ? AND seen_at IS NULL', now(), id, userId);
      if (changes) announce(byId(id));
    },

    async safe(userId, id) {
      const a = byId(id);
      if (!a || a.user_id !== userId) return false;
      if (a.status !== 'active') return true;
      db.run(`UPDATE alerts SET status = 'safe', ended_at = ?, next_push_at = NULL WHERE id = ?`, now(), id);
      announce(a);
      const people = db.all('SELECT u.id, u.email, d.email_state FROM deliveries d JOIN users u ON u.id = d.user_id WHERE d.alert_id = ?', id);
      const payload = notification({ kind: 'safe', title: `${a.sender} is safe`, body: 'They ended the SOS.', url: `${publicUrl}/alert/${id}`, alertId: id });
      await Promise.allSettled(people.flatMap((p) => [
        push.toUser(p.id, payload, { ttl: FIRST_TTL }),
        p.email_state === 'pending' ? null : mailer.safe({ to: p.email, sender: a.sender })
          .catch((err) => console.error(`"safe" email failed: ${err.message}`)),
      ]));
      return true;
    },

    /** What `userId` may see of an alert, or null. */
    view(userId, id) {
      const a = byId(id);
      if (!a) return null;
      const mine = a.user_id === userId;
      const delivery = db.get('SELECT * FROM deliveries WHERE alert_id = ? AND user_id = ?', id, userId);
      if (!mine && !delivery) return null;
      const people = db.all('SELECT u.name, d.pushed, d.email_state, d.seen_at FROM deliveries d JOIN users u ON u.id = d.user_id WHERE d.alert_id = ? ORDER BY d.seen_at IS NULL, d.seen_at, u.name', id);
      // A location is only shared while help is needed.
      const located = a.lat != null && a.status === 'active';
      return {
        id, mine, sender: a.sender, status: a.status, createdAt: a.created_at, endedAt: a.ended_at,
        location: located ? { lat: a.lat, lng: a.lng, accuracy: a.accuracy, at: a.located_at, maps: mapsUrl(a.lat, a.lng) } : null,
        seen: Boolean(delivery?.seen_at),
        people: people.map((p) => ({ name: p.name, pushed: p.pushed, email: p.email_state, seenAt: p.seen_at })),
      };
    },

    activeFor(userId) {
      const mine = db.get(`SELECT id FROM alerts WHERE user_id = ? AND status = 'active'`, userId);
      const incoming = db.all(
        `SELECT a.id FROM alerts a JOIN deliveries d ON d.alert_id = a.id
         WHERE d.user_id = ? AND a.status = 'active' ORDER BY a.created_at DESC`, userId);
      return { mine: mine ? this.view(userId, mine.id) : null, incoming: incoming.map((r) => this.view(userId, r.id)) };
    },

    tick,
    startLoop() {
      // Emails caught mid-send by a restart: sending one twice beats not at all.
      db.run(`UPDATE deliveries SET email_state = 'pending' WHERE email_state = 'sending'`);
      cleanup();
      const timers = [setInterval(tick, 1000), setInterval(cleanup, 10 * MIN)];
      tick();
      return () => timers.forEach(clearInterval);
    },
  };
}
