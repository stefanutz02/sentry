import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { checkPassword, createLimiter, hashPassword, newCode, newGroupCode, newToken, sha256 } from './auth.js';
import { createAlerts } from './alerts.js';
import { createMailer } from './mail.js';
import { createPush, notification, validSubscription } from './push.js';

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const COOKIE = 'sentry_session';

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    Object.assign(this, { status, code });
  }
}
const fail = (status, code, message) => { throw new ApiError(status, code, message); };

// ---- input checks ----
const EMAIL = /^[^\s@<>"',;:()[\]\\]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;
function readEmail(v) {
  const email = String(v ?? '').trim().toLowerCase();
  if (email.length > 200 || !EMAIL.test(email)) fail(400, 'bad_email', 'Enter a valid email address.');
  return email;
}
function readName(v, what) {
  const name = String(v ?? '').replace(/[\p{C}\s]+/gu, ' ').trim();
  if (!name) fail(400, 'bad_name', `Enter ${what}.`);
  if (name.length > 40) fail(400, 'bad_name', 'Use 40 characters or fewer.');
  // Names go into emails to other people: keep links and markup out.
  if (/[<>/\\]|www\.|\.(com|net|org|ro|info)\b/i.test(name)) fail(400, 'bad_name', 'A name cannot contain links or the characters < > / \\.');
  return name;
}
function readPassword(v) {
  if (typeof v !== 'string' || v.length < 8) fail(400, 'bad_password', 'Use at least 8 characters for the password.');
  if (v.length > 200) fail(400, 'bad_password', 'That password is too long.');
  return v;
}
function readLocation(v) {
  if (v == null) return null;
  const { lat, lng, accuracy, at } = v;
  if (![lat, lng, accuracy].every(Number.isFinite) || Math.abs(lat) > 90 || Math.abs(lng) > 180 || accuracy < 0) return null;
  // A phone with a wrong clock must not block later updates.
  return { lat, lng, accuracy, at: Number.isFinite(at) ? Math.min(at, Date.now()) : Date.now() };
}

export function createApp({ db, transport, publicUrl, mailFrom, sendPush, now = Date.now }) {
  const allow = createLimiter(now);
  const limit = (key, max, windowMs) => {
    if (!allow(key, max, windowMs)) fail(429, 'slow_down', 'Too many attempts. Wait a few minutes and try again.');
  };
  const mailer = createMailer({ transport, from: mailFrom, publicUrl });
  const push = createPush({ db, subject: publicUrl.startsWith('https:') ? publicUrl : 'https://example.com', send: sendPush });
  const secure = publicUrl.startsWith('https:');

  // ---- live updates: tells open apps to fetch the state again ----
  const streams = new Map();
  const changed = (userIds) => {
    for (const id of new Set(userIds)) for (const res of streams.get(id) ?? []) res.write('event: changed\ndata: {}\n\n');
  };
  const alerts = createAlerts({ db, push, mailer, publicUrl, changed, now });

  const app = express();
  app.set('trust proxy', 'loopback');
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      'Permissions-Policy': 'geolocation=(self), camera=(), microphone=()',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      ...(secure && { 'Strict-Transport-Security': 'max-age=31536000' }),
    });
    next();
  });

  // ---- API ----
  const api = express.Router();
  api.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    // Other sites cannot add a custom header without permission, which blocks forged requests.
    if (req.method !== 'GET' && !req.get('X-Sentry')) fail(403, 'forbidden', 'Request refused.');
    next();
  });
  api.use(express.json({ limit: '20kb' }));
  api.use((req, res, next) => {
    req.body ??= {};
    const token = new RegExp(`(?:^|;\\s*)${COOKIE}=([\\w-]+)`).exec(req.headers.cookie ?? '')?.[1];
    if (!token) return next();
    const hash = sha256(token);
    const row = db.get('SELECT u.*, s.seen_at AS session_seen FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.hash = ?', hash);
    if (row) {
      req.user = row;
      req.session = hash;
      if (row.session_seen < now() - DAY) {
        db.run('UPDATE sessions SET seen_at = ? WHERE hash = ?', now(), hash);
        setCookie(res, token);
      }
    }
    next();
  });
  const signedIn = (req, res, next) => (req.user ? next() : fail(401, 'signed_out', 'Sign in to continue.'));

  const cookieOptions = { httpOnly: true, secure, sameSite: 'lax', path: '/' };
  const setCookie = (res, token) => res.cookie(COOKIE, token, { ...cookieOptions, maxAge: 400 * DAY });
  function openSession(res, userId) {
    const token = newToken();
    db.run('INSERT INTO sessions (hash, user_id, seen_at) VALUES (?, ?, ?)', sha256(token), userId, now());
    setCookie(res, token);
  }

  async function sendCode(email, kind) {
    const last = db.get('SELECT sent_at FROM codes WHERE email = ? AND kind = ?', email, kind);
    if (last && last.sent_at > now() - 30_000) return; // the previous one is on its way
    limit(`code:${email}`, 8, HOUR);
    const code = newCode();
    db.run(
      `INSERT INTO codes (email, kind, hash, sent_at, expires_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (email, kind) DO UPDATE SET hash = excluded.hash, attempts = 0, sent_at = excluded.sent_at, expires_at = excluded.expires_at`,
      email, kind, sha256(`${email}:${code}`), now(), now() + 15 * MIN);
    try {
      await mailer.code({ to: email, code, kind });
    } catch (err) {
      console.error(`code email failed: ${err.message}`);
      db.run('DELETE FROM codes WHERE email = ? AND kind = ?', email, kind);
      fail(502, 'mail_failed', 'The code could not be emailed. Check the address and try again.');
    }
  }
  function useCode(email, kind, code) {
    const row = db.get('SELECT * FROM codes WHERE email = ? AND kind = ? AND expires_at > ?', email, kind, now());
    if (!row || row.attempts >= 6) fail(400, 'code_expired', 'That code has expired. Request a new one.');
    db.run('UPDATE codes SET attempts = attempts + 1 WHERE email = ? AND kind = ?', email, kind);
    if (row.hash !== sha256(`${email}:${String(code).replace(/\D/g, '')}`)) fail(400, 'bad_code', 'That code is not right. Check the latest email.');
    db.run('DELETE FROM codes WHERE email = ? AND kind = ?', email, kind);
  }

  function stateFor(user) {
    const groups = db.all('SELECT g.* FROM groups g JOIN members m ON m.group_id = g.id WHERE m.user_id = ? ORDER BY m.joined_at', user.id);
    const { mine, incoming } = alerts.activeFor(user.id);
    return {
      user: { id: user.id, name: user.name, email: user.email },
      vapidKey: push.publicKey,
      reach: alerts.recipients(user.id).length,
      groups: groups.map((g) => ({
        id: g.id, name: g.name, code: g.code, owner: g.owner_id === user.id,
        members: db.all(
          `SELECT u.id, u.name, (SELECT COUNT(*) FROM devices d WHERE d.user_id = u.id) AS devices
           FROM members m JOIN users u ON u.id = m.user_id WHERE m.group_id = ? ORDER BY m.joined_at`, g.id),
        invited: db.all('SELECT email FROM invites WHERE group_id = ? ORDER BY created_at', g.id).map((i) => i.email),
      })),
      invites: db.all(
        `SELECT g.id AS groupId, g.name AS "group", u.name AS inviter FROM invites i
         JOIN groups g ON g.id = i.group_id JOIN users u ON u.id = i.invited_by WHERE i.email = ?`, user.email),
      sos: mine,
      incoming,
    };
  }
  const sendState = (req, res) => res.json(stateFor(req.user));

  api.get('/health', (req, res) => {
    db.get('SELECT 1');
    res.json({ ok: true });
  });

  // ---- accounts ----
  api.post('/register', async (req, res) => {
    limit(`register:${req.ip}`, 30, HOUR);
    const name = readName(req.body.name, 'your name');
    const email = readEmail(req.body.email);
    const pass = await hashPassword(readPassword(req.body.password));
    const existing = db.get('SELECT * FROM users WHERE email = ?', email);
    if (existing?.verified_at) fail(409, 'exists', 'This email already has an account. Sign in instead.');
    if (existing) db.run('UPDATE users SET name = ?, pass = ? WHERE id = ?', name, pass, existing.id);
    else db.run('INSERT INTO users (name, email, pass, created_at) VALUES (?, ?, ?, ?)', name, email, pass, now());
    await sendCode(email, 'verify');
    res.json({ needsCode: true });
  });

  // An unconfirmed account signs in with its password plus the emailed code.
  api.post('/login', async (req, res) => {
    const email = readEmail(req.body.email);
    limit(`login:${req.ip}`, 60, 15 * MIN);
    limit(`login:${email}`, 15, 15 * MIN);
    const user = db.get('SELECT * FROM users WHERE email = ?', email);
    if (!(await checkPassword(String(req.body.password ?? ''), user?.pass))) fail(401, 'bad_login', 'Wrong email or password.');
    if (!user.verified_at) {
      if (!req.body.code) {
        await sendCode(email, 'verify');
        return res.json({ needsCode: true });
      }
      useCode(email, 'verify', req.body.code);
      db.run('UPDATE users SET verified_at = ? WHERE id = ?', now(), user.id);
    }
    openSession(res, user.id);
    res.json(stateFor(user));
  });

  api.post('/password/forgot', async (req, res) => {
    limit(`forgot:${req.ip}`, 20, HOUR);
    const email = readEmail(req.body.email);
    if (db.get('SELECT id FROM users WHERE email = ?', email)) await sendCode(email, 'reset');
    res.json({ ok: true });
  });

  api.post('/password/reset', async (req, res) => {
    limit(`reset:${req.ip}`, 30, HOUR);
    const email = readEmail(req.body.email);
    const password = readPassword(req.body.password);
    useCode(email, 'reset', req.body.code);
    const pass = await hashPassword(password);
    const user = db.get('SELECT * FROM users WHERE email = ?', email);
    if (!user) fail(400, 'code_expired', 'That code has expired. Request a new one.');
    db.run('UPDATE users SET pass = ?, verified_at = COALESCE(verified_at, ?) WHERE id = ?', pass, now(), user.id);
    db.run('DELETE FROM sessions WHERE user_id = ?', user.id);
    openSession(res, user.id);
    res.json(stateFor(user));
  });

  api.post('/logout', (req, res) => {
    if (req.session) db.run('DELETE FROM sessions WHERE hash = ?', req.session);
    res.clearCookie(COOKIE, cookieOptions).json({ ok: true });
  });

  function leaveGroup(groupId, userId) {
    db.run('DELETE FROM members WHERE group_id = ? AND user_id = ?', groupId, userId);
    const next = db.get('SELECT user_id FROM members WHERE group_id = ? ORDER BY joined_at LIMIT 1', groupId);
    if (!next) db.run('DELETE FROM groups WHERE id = ?', groupId);
    else db.run('UPDATE groups SET owner_id = ? WHERE id = ? AND owner_id = ?', next.user_id, groupId, userId);
  }
  const memberIds = (groupId) => db.all('SELECT user_id FROM members WHERE group_id = ?', groupId).map((m) => m.user_id);

  api.post('/account/delete', signedIn, async (req, res) => {
    limit(`delete:${req.user.id}`, 10, HOUR);
    if (!(await checkPassword(String(req.body.password ?? ''), req.user.pass))) fail(400, 'bad_password', 'Wrong password.');
    const groups = db.all('SELECT group_id AS id FROM members WHERE user_id = ?', req.user.id);
    db.tx(() => {
      for (const g of groups) leaveGroup(g.id, req.user.id);
      db.run('DELETE FROM users WHERE id = ?', req.user.id);
    });
    changed(groups.flatMap((g) => memberIds(g.id)));
    res.clearCookie(COOKIE, cookieOptions).json({ ok: true });
  });

  api.get('/state', signedIn, sendState);

  api.get('/stream', signedIn, (req, res) => {
    const { id } = req.user;
    res.set({ 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
    res.write('retry: 2000\n\n');
    if (!streams.has(id)) streams.set(id, new Set());
    streams.get(id).add(res);
    const beat = setInterval(() => res.write(': beat\n\n'), 20_000);
    res.on('close', () => {
      clearInterval(beat);
      streams.get(id)?.delete(res);
      if (!streams.get(id)?.size) streams.delete(id);
    });
  });

  // ---- phones ----
  api.post('/devices', signedIn, (req, res) => {
    const s = req.body.subscription;
    if (!validSubscription(s)) fail(400, 'bad_subscription', 'This browser sent an unknown kind of notification address.');
    // One phone, one address: drop what this session registered before.
    db.run('DELETE FROM devices WHERE session_hash = ? AND endpoint != ?', req.session, s.endpoint);
    db.run(
      `INSERT INTO devices (user_id, session_hash, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, session_hash = excluded.session_hash, p256dh = excluded.p256dh, auth = excluded.auth`,
      req.user.id, req.session, s.endpoint, s.keys.p256dh, s.keys.auth, now());
    changed(db.all('SELECT group_id AS id FROM members WHERE user_id = ?', req.user.id).flatMap((g) => memberIds(g.id)));
    sendState(req, res);
  });

  api.post('/devices/test', signedIn, async (req, res) => {
    limit(`test:${req.user.id}`, 20, 10 * MIN);
    const delivered = await push.toUser(req.user.id, notification({
      kind: 'test', title: 'Test alert', body: 'Alerts work on this phone. Only you got this one.', url: `${publicUrl}/`,
    }));
    if (!delivered) fail(502, 'no_device', 'No phone could be reached. Turn alerts off and on again.');
    res.json({ delivered });
  });

  // ---- groups ----
  const myGroup = (req) => db.get(
    'SELECT g.* FROM groups g JOIN members m ON m.group_id = g.id WHERE g.id = ? AND m.user_id = ?', Number(req.params.id), req.user.id,
  ) ?? fail(404, 'no_group', 'You are not in this group.');

  function addMember(group, user) {
    const already = db.get('SELECT 1 FROM members WHERE group_id = ? AND user_id = ?', group.id, user.id);
    if (!already) {
      if (memberIds(group.id).length >= 50) fail(400, 'full', 'This group is full (50 people).');
      if (db.get('SELECT COUNT(*) AS n FROM members WHERE user_id = ?', user.id).n >= 20) fail(400, 'too_many', 'You can be in up to 20 groups.');
      db.run('INSERT INTO members (group_id, user_id, joined_at) VALUES (?, ?, ?)', group.id, user.id, now());
    }
    db.run('DELETE FROM invites WHERE group_id = ? AND email = ?', group.id, user.email);
    changed(memberIds(group.id));
  }

  api.post('/groups', signedIn, (req, res) => {
    limit(`group:${req.user.id}`, 20, DAY);
    const name = readName(req.body.name, 'a group name');
    db.tx(() => {
      const { lastInsertRowid } = db.run('INSERT INTO groups (name, code, owner_id, created_at) VALUES (?, ?, ?, ?)', name, newGroupCode(), req.user.id, now());
      addMember({ id: lastInsertRowid }, req.user);
    });
    sendState(req, res);
  });

  api.post('/groups/join', signedIn, (req, res) => {
    limit(`join:${req.user.id}`, 15, 10 * MIN);
    const code = String(req.body.code ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const group = db.get('SELECT * FROM groups WHERE code = ?', code)
      ?? fail(404, 'bad_code', 'No group has that code. Ask for the current one.');
    addMember(group, req.user);
    sendState(req, res);
  });

  api.post('/groups/:id/accept', signedIn, (req, res) => {
    const group = db.get('SELECT g.* FROM groups g JOIN invites i ON i.group_id = g.id WHERE g.id = ? AND i.email = ?', Number(req.params.id), req.user.email)
      ?? fail(404, 'no_invite', 'This invitation is no longer valid.');
    addMember(group, req.user);
    sendState(req, res);
  });

  api.post('/groups/:id/decline', signedIn, (req, res) => {
    db.run('DELETE FROM invites WHERE group_id = ? AND email = ?', Number(req.params.id), req.user.email);
    sendState(req, res);
  });

  api.post('/groups/:id/invite', signedIn, async (req, res) => {
    const group = myGroup(req);
    const email = readEmail(req.body.email);
    const known = db.get('SELECT u.id FROM users u JOIN members m ON m.user_id = u.id WHERE m.group_id = ? AND u.email = ?', group.id, email);
    if (known) fail(409, 'already_in', 'They are already in this group.');
    limit(`invite:${req.user.id}`, 30, DAY);
    limit(`invited:${email}`, 5, DAY);
    try {
      await mailer.invite({ to: email, inviter: req.user.name, group: group.name, code: group.code });
    } catch (err) {
      console.error(`invite email failed: ${err.message}`);
      fail(502, 'mail_failed', 'The invitation could not be emailed. Check the address, or share the code instead.');
    }
    db.run('INSERT OR REPLACE INTO invites (group_id, email, invited_by, created_at) VALUES (?, ?, ?, ?)', group.id, email, req.user.id, now());
    const invitee = db.get('SELECT id FROM users WHERE email = ?', email);
    changed([...memberIds(group.id), ...(invitee ? [invitee.id] : [])]);
    sendState(req, res);
  });

  api.post('/groups/:id/leave', signedIn, (req, res) => {
    const group = myGroup(req);
    db.tx(() => leaveGroup(group.id, req.user.id));
    changed(memberIds(group.id));
    sendState(req, res);
  });

  api.post('/groups/:id/remove', signedIn, (req, res) => {
    const group = myGroup(req);
    const target = Number(req.body.userId);
    if (group.owner_id !== req.user.id) fail(403, 'not_owner', 'Only the person who runs the group can remove people.');
    if (target === req.user.id) fail(400, 'self', 'Use "Leave group" instead.');
    db.tx(() => {
      db.run('DELETE FROM members WHERE group_id = ? AND user_id = ?', group.id, target);
      // Otherwise they could walk back in with the old code.
      db.run('UPDATE groups SET code = ? WHERE id = ?', newGroupCode(), group.id);
    });
    changed([...memberIds(group.id), target]);
    sendState(req, res);
  });

  // ---- SOS ----
  api.post('/sos', signedIn, (req, res) => {
    limit(`sos:${req.user.id}`, 60, HOUR);
    const { clientId } = req.body;
    if (typeof clientId !== 'string' || !/^[\w-]{8,64}$/.test(clientId)) fail(400, 'bad_request', 'Bad request.');
    if (!alerts.start(req.user.id, clientId, readLocation(req.body.location))) {
      fail(409, 'nobody', 'Nobody is in your group yet, so nobody was alerted.');
    }
    sendState(req, res);
  });

  api.post('/sos/:id/location', signedIn, (req, res) => {
    const location = readLocation(req.body.location) ?? fail(400, 'bad_location', 'Bad location.');
    if (!alerts.locate(req.user.id, req.params.id, location)) fail(404, 'no_alert', 'This SOS has ended.');
    res.json({ ok: true });
  });

  api.post('/sos/:id/seen', signedIn, (req, res) => {
    alerts.seen(req.user.id, req.params.id);
    sendState(req, res);
  });

  api.post('/sos/:id/safe', signedIn, (req, res) => {
    alerts.safe(req.user.id, req.params.id).catch((err) => console.error('safe failed', err));
    sendState(req, res);
  });

  api.get('/sos/:id', signedIn, (req, res) => {
    res.json(alerts.view(req.user.id, req.params.id) ?? fail(404, 'no_alert', 'This alert no longer exists.'));
  });

  api.use((req) => fail(404, 'not_found', `No such endpoint: ${req.method} ${req.originalUrl}`));
  api.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status ?? 500;
    if (status >= 500 && !(err instanceof ApiError)) console.error(err);
    const known = err instanceof ApiError;
    res.status(status).json({ error: known ? err.code : 'error', message: known ? err.message : 'Something went wrong. Try again.' });
  });
  app.use('/api', api);

  // ---- the app itself ----
  const files = readdirSync(PUBLIC, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name)).sort();
  const version = files.reduce((h, f) => h.update(readFileSync(f)), createHash('sha256')).digest('hex').slice(0, 12);
  app.get('/sw.js', (req, res) => {
    res.type('js').set('Cache-Control', 'no-cache').send(readFileSync(join(PUBLIC, 'sw.js'), 'utf8').replace('__VERSION__', version));
  });
  app.use(express.static(PUBLIC, {
    setHeaders: (res, path) => res.set('Cache-Control', /fonts|sounds|icons/.test(path) ? 'public, max-age=604800' : 'no-cache'),
  }));
  app.get(['/join/:code', '/alert/:id'], (req, res) => res.set('Cache-Control', 'no-cache').sendFile(join(PUBLIC, 'index.html')));
  app.use((req, res) => res.status(404).type('text').send('Not found'));

  return { app, alerts, closeStreams: () => { for (const set of streams.values()) for (const res of set) res.end(); } };
}
