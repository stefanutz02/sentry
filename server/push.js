import * as webpush from 'web-push';

// Subscriptions come from the browser, and we POST to whatever address they
// hold. Only real push services are accepted, so nobody can aim the server at
// an internal host.
const PUSH_HOSTS = [
  /(^|\.)googleapis\.com$/,
  /(^|\.)google\.com$/,
  /(^|\.)push\.apple\.com$/,
  /(^|\.)push\.services\.mozilla\.com$/,
  /(^|\.)notify\.windows\.com$/,
];

export function validSubscription(s) {
  if (typeof s?.endpoint !== 'string' || s.endpoint.length > 2000) return false;
  if (!/^[\w-]{80,100}=*$/.test(s.keys?.p256dh ?? '') || !/^[\w-]{20,30}=*$/.test(s.keys?.auth ?? '')) return false;
  try {
    const url = new URL(s.endpoint);
    return url.protocol === 'https:' && !url.port && PUSH_HOSTS.some((re) => re.test(url.hostname));
  } catch {
    return false;
  }
}

/** Keys are made once and kept in the database: changing them would silently
 *  disconnect every phone. */
export function loadVapidKeys(db) {
  const row = db.get(`SELECT value FROM meta WHERE key = 'vapid'`);
  if (row) return JSON.parse(row.value);
  const keys = webpush.generateVAPIDKeys();
  db.run(`INSERT INTO meta (key, value) VALUES ('vapid', ?)`, JSON.stringify(keys));
  return keys;
}

export function createPush({ db, subject, send = webpush.sendNotification }) {
  const vapid = loadVapidKeys(db);

  /** Sends to every device of a user. Resolves to how many push services accepted it. */
  async function toUser(userId, payload, { ttl = 60 } = {}) {
    const devices = db.all('SELECT * FROM devices WHERE user_id = ?', userId);
    const body = JSON.stringify(payload);
    const results = await Promise.all(devices.map(async (d) => {
      try {
        await send(
          { endpoint: d.endpoint, keys: { p256dh: d.p256dh, auth: d.auth } },
          body,
          { TTL: ttl, urgency: 'high', timeout: 10_000, vapidDetails: { subject, ...vapid } },
        );
        return true;
      } catch (err) {
        // The browser dropped this subscription; the app makes a new one on next open.
        if (err.statusCode === 404 || err.statusCode === 410) db.run('DELETE FROM devices WHERE id = ?', d.id);
        else console.error(`push failed for device ${d.id}: ${err.statusCode ?? ''} ${err.message}`);
        return false;
      }
    }));
    return results.filter(Boolean).length;
  }

  return { publicKey: vapid.publicKey, toUser };
}

/** Understood by our service worker, and by Safari's declarative push, which
 *  shows the notification even if iOS has evicted the service worker. */
export function notification({ kind, title, body, url, ...rest }) {
  return { web_push: 8030, notification: { title, body, navigate: url, lang: 'en', silent: false }, kind, ...rest };
}
