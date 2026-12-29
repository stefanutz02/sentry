import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';
import { REPEAT_AFTER } from '../server/alerts.js';

let clock, db, mails, pushes, pushStatus, mailFails, server, base, alerts, closeStreams;
const sub = (n) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${n}`, keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) } });
const settle = () => new Promise((r) => setTimeout(r, 40));

beforeEach(async () => {
  if (server) await stop();
  clock = Date.now();
  mails = []; pushes = []; pushStatus = {}; mailFails = 0;
  db = openDb(':memory:');
  const built = createApp({
    db, publicUrl: 'http://localhost', mailFrom: 'Sentry <s@example.com>', now: () => clock,
    transport: { sendMail: async (m) => { if (mailFails > 0) { mailFails--; throw new Error('smtp down'); } mails.push(m); } },
    sendPush: async (s, body, options) => {
      const id = s.endpoint.split('/').pop();
      if (pushStatus[id]) throw Object.assign(new Error('gone'), { statusCode: pushStatus[id] });
      pushes.push({ id, options, ...JSON.parse(body) });
    },
  });
  ({ alerts, closeStreams } = built);
  server = await new Promise((r) => { const s = built.app.listen(0, '127.0.0.1', () => r(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});
const stop = () => { closeStreams(); server.closeAllConnections(); return new Promise((r) => server.close(r)); };
after(stop);

function client() {
  let cookie = '';
  const call = async (method, path, body, headers = { 'X-Sentry': '1' }) => {
    const res = await fetch(`${base}/api${path}`, { method, headers: { ...headers, cookie, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, ...(await res.json()) };
  };
  return { get: (p) => call('GET', p), post: (p, b = {}, h) => call('POST', p, b, h), cookie: () => cookie };
}
const lastCode = (email) => mails.filter((m) => m.to === email && /code/.test(m.subject)).at(-1).subject.slice(0, 6);

async function person(name, { device = true } = {}) {
  const c = client();
  const creds = { email: `${name.toLowerCase()}@example.com`, password: 'correct horse' };
  await c.post('/register', { name, ...creds });
  const state = await c.post('/login', { ...creds, code: lastCode(creds.email) });
  assert.equal(state.status, 200);
  if (device) assert.equal((await c.post('/devices', { subscription: sub(name) })).status, 200);
  return Object.assign(c, creds, { name });
}
async function family(...names) {
  const people = [];
  for (const n of names) people.push(await person(n));
  const { groups } = await people[0].post('/groups', { name: 'Family' });
  for (const p of people.slice(1)) await p.post('/groups/join', { code: groups[0].code });
  mails.length = 0;
  return people;
}
const HERE = { lat: 44.4268, lng: 26.1025, accuracy: 12 };
const sos = (c, id = 'press-0001', location = HERE) => c.post('/sos', { clientId: id, location });

test('sign up needs the emailed code, and the right password', async () => {
  const c = client();
  const creds = { email: 'Ana@Example.com', password: 'correct horse' };
  assert.equal((await c.post('/register', { name: 'Ana', ...creds })).needsCode, true);
  assert.equal((await c.post('/login', creds)).needsCode, true);
  assert.equal((await c.get('/state')).status, 401);
  const code = lastCode('ana@example.com');
  const wrong = code === '000000' ? '111111' : '000000';
  assert.equal((await c.post('/login', { ...creds, code: wrong })).error, 'bad_code');
  assert.equal((await c.post('/login', { ...creds, password: 'something else', code })).status, 401);
  assert.equal((await c.post('/login', { ...creds, code })).user.name, 'Ana');
  assert.equal((await c.post('/register', { name: 'Eve', ...creds })).error, 'exists');
});

test('a code dies after six wrong tries and after 15 minutes', async () => {
  const c = client();
  const creds = { email: 'ana@example.com', password: 'correct horse' };
  await c.post('/register', { name: 'Ana', ...creds });
  const code = lastCode(creds.email);
  for (let i = 0; i < 6; i++) await c.post('/login', { ...creds, code: code === '000000' ? '1' : '000000' });
  assert.equal((await c.post('/login', { ...creds, code })).error, 'code_expired');
  clock += 60_000;
  await c.post('/login', creds);
  const fresh = lastCode(creds.email);
  clock += 16 * 60_000;
  assert.equal((await c.post('/login', { ...creds, code: fresh })).error, 'code_expired');
});

test('password reset signs out every other phone', async () => {
  const ana = await person('Ana');
  const other = client();
  await other.post('/password/forgot', { email: ana.email });
  assert.equal((await other.post('/password/reset', { email: ana.email, code: lastCode(ana.email), password: 'brand new one' })).status, 200);
  assert.equal((await ana.get('/state')).status, 401);
  assert.equal((await client().post('/password/forgot', { email: 'nobody@example.com' })).ok, true);
});

test('email invitations wait in the app, and joining makes both reachable', async () => {
  const ana = await person('Ana');
  const { groups } = await ana.post('/groups', { name: 'Family' });
  await ana.post(`/groups/${groups[0].id}/invite`, { email: 'Dan@example.com' });
  assert.match(mails.at(-1).text, new RegExp(groups[0].code));
  const dan = await person('Dan');
  const [invite] = (await dan.get('/state')).invites;
  assert.equal(invite.inviter, 'Ana');
  assert.equal((await dan.post(`/groups/${invite.groupId}/accept`)).reach, 1);
  assert.equal((await ana.get('/state')).reach, 1);
  assert.equal((await client().post('/groups/join', { code: groups[0].code })).status, 401);
  const eve = await person('Eve');
  assert.equal((await eve.post(`/groups/${invite.groupId}/accept`)).status, 404);
  assert.equal((await eve.post(`/groups/${invite.groupId}/invite`, { email: 'x@example.com' })).status, 404);
});

test('an SOS reaches every phone and inbox in the group, with the location', async () => {
  const [ana] = await family('Ana', 'Dan', 'Mia');
  await person('Stranger');
  mails.length = 0;
  const state = await sos(ana);
  assert.equal(state.sos.people.length, 2);
  await settle();
  assert.deepEqual(pushes.map((p) => p.id).sort(), ['Dan', 'Mia']);
  assert.equal(pushes[0].options.urgency, 'high');
  assert.match(pushes[0].notification.body, /44\.42680, 26\.10250/);
  assert.deepEqual(mails.map((m) => m.to).sort(), ['dan@example.com', 'mia@example.com']);
  assert.match(mails[0].subject, /SOS: Ana needs help/);
  assert.match(mails[0].text, /query=44\.4268,26\.1025/);
});

test('someone who shares two groups with the sender is alerted once', async () => {
  const [ana, dan] = await family('Ana', 'Dan');
  const { groups } = await ana.post('/groups', { name: 'Work' });
  await dan.post('/groups/join', { code: groups[1].code });
  mails.length = 0;
  await sos(ana);
  await settle();
  assert.equal(pushes.length, 1);
  assert.equal(mails.length, 1);
});

test('retries of the same press do not send twice', async () => {
  const [ana] = await family('Ana', 'Dan');
  await Promise.all([sos(ana), sos(ana), sos(ana)]);
  await settle();
  assert.equal(pushes.length, 1);
  assert.equal(mails.length, 1);
  await ana.post(`/sos/${(await ana.get('/state')).sos.id}/safe`);
  assert.equal((await sos(ana)).sos, null, 'a late retry must not restart an ended SOS');
});

test('the alarm repeats until each person has seen it', async () => {
  const [ana, dan] = await family('Ana', 'Dan', 'Mia');
  const { sos: alert } = await sos(ana);
  await settle();
  clock += REPEAT_AFTER[0];
  await alerts.tick();
  assert.equal(pushes.length, 4);
  await dan.post(`/sos/${alert.id}/seen`);
  assert.ok((await ana.get('/state')).sos.people.find((p) => p.name === 'Dan').seenAt);
  pushes.length = 0;
  for (let i = 0; i < 60; i++) { clock += 45_000; await alerts.tick(); }
  assert.ok(pushes.every((p) => p.id === 'Mia'));
  assert.equal(pushes.length, REPEAT_AFTER.length - 1, 'and it ends');
});

test('without a location the alarm still goes out, and the place follows', async () => {
  const [ana, dan] = await family('Ana', 'Dan');
  const { sos: alert } = await sos(ana, 'press-0001', null);
  await settle();
  assert.equal(pushes.length, 1);
  assert.match(mails[0].text, /has not shared a location yet/);
  await ana.post(`/sos/${alert.id}/location`, { location: HERE });
  await settle();
  assert.match(pushes.at(-1).notification.body, /44\.42680/);
  assert.match(mails.at(-1).text, /44\.426800/);
  assert.equal(mails.length, 2);
  await ana.post(`/sos/${alert.id}/location`, { location: { ...HERE, lat: 44.5 } });
  await settle();
  assert.equal(mails.length, 2, 'later moves are not emailed');
  assert.equal((await dan.get('/state')).incoming[0].location.lat, 44.5);
});

test('failed emails are retried', async () => {
  const [ana] = await family('Ana', 'Dan');
  mailFails = 2;
  await sos(ana);
  await settle();
  assert.equal(mails.length, 0);
  clock += 5_000; await alerts.tick();
  clock += 15_000; await alerts.tick();
  assert.equal(mails.length, 1);
  assert.equal((await ana.get('/state')).sos.people[0].email, 'sent');
});

test('"I am safe" stops everything, tells everyone and hides the location', async () => {
  const [ana, dan] = await family('Ana', 'Dan');
  const { sos: alert } = await sos(ana);
  await settle();
  assert.equal((await dan.post(`/sos/${alert.id}/safe`)).incoming.length, 1, 'only the sender can end it');
  await ana.post(`/sos/${alert.id}/safe`);
  await settle();
  assert.equal(pushes.at(-1).kind, 'safe');
  assert.match(mails.at(-1).subject, /Ana is safe/);
  const count = pushes.length;
  clock += 60_000; await alerts.tick();
  assert.equal(pushes.length, count);
  const old = await dan.get(`/sos/${alert.id}`);
  assert.equal(old.alert ?? old.location, null);
  assert.equal((await ana.post(`/sos/${alert.id}/location`, { location: HERE })).status, 404);
});

test('strangers cannot see or touch an alert', async () => {
  const [ana] = await family('Ana', 'Dan');
  const eve = await person('Eve');
  const { sos: alert } = await sos(ana);
  assert.equal((await eve.get(`/sos/${alert.id}`)).status, 404);
  assert.equal((await eve.post(`/sos/${alert.id}/location`, { location: HERE })).status, 404);
  await eve.post(`/sos/${alert.id}/safe`);
  assert.ok((await ana.get('/state')).sos);
  assert.equal((await sos(eve)).error, 'nobody');
});

test('dead phones are forgotten; signing out stops alarms there', async () => {
  const [ana, dan, mia] = await family('Ana', 'Dan', 'Mia');
  pushStatus.Dan = 410;
  await mia.post('/logout');
  await sos(ana);
  await settle();
  assert.equal(pushes.length, 0);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM devices').n, 1);
  assert.equal(mails.length, 2, 'email still reaches both');
  assert.equal((await dan.get('/state')).incoming.length, 1);
});

test('removing someone changes the code; owners hand over when they leave', async () => {
  const [ana, dan, mia] = await family('Ana', 'Dan', 'Mia');
  const [g] = (await ana.get('/state')).groups;
  const danId = g.members.find((m) => m.name === 'Dan').id;
  assert.equal((await mia.post(`/groups/${g.id}/remove`, { userId: danId })).status, 403);
  await ana.post(`/groups/${g.id}/remove`, { userId: danId });
  assert.equal((await dan.post('/groups/join', { code: g.code })).status, 404);
  await ana.post(`/groups/${g.id}/leave`);
  assert.equal((await mia.get('/state')).groups[0].owner, true);
});

test('deleting an account removes everything about it', async () => {
  const [ana, dan] = await family('Ana', 'Dan');
  await sos(ana);
  await settle();
  assert.equal((await ana.post('/account/delete', { password: 'nope' })).status, 400);
  assert.equal((await ana.post('/account/delete', { password: ana.password })).ok, true);
  const state = await dan.get('/state');
  assert.equal(state.incoming.length, 0);
  assert.equal(state.groups[0].owner, true);
  assert.equal(db.get('SELECT COUNT(*) AS n FROM alerts').n, 0);
});

test('refuses forged requests, odd push addresses and names with links', async () => {
  const ana = await person('Ana');
  assert.equal((await ana.post('/groups', { name: 'X' }, {})).status, 403);
  for (const endpoint of ['http://fcm.googleapis.com/x', 'https://127.0.0.1/x', 'https://evilgoogleapis.com/x', 'https://fcm.googleapis.com:22/x']) {
    assert.equal((await ana.post('/devices', { subscription: { ...sub('x'), endpoint } })).status, 400, endpoint);
  }
  assert.equal((await ana.post('/groups', { name: 'Win at www.spam.example' })).status, 400);
  assert.equal((await ana.post('/groups', { name: '<b>x</b>' })).status, 400);
});

test('open apps are told about an SOS at once', async () => {
  const [ana, dan] = await family('Ana', 'Dan');
  const res = await fetch(`${base}/api/stream`, { headers: { cookie: dan.cookie() } });
  const reader = res.body.getReader();
  await reader.read();
  await sos(ana);
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: changed/);
  await reader.cancel();
});

test('serves the app on its deep links', async () => {
  for (const path of ['/', '/join/ABCD2345', '/alert/x']) assert.match(await (await fetch(base + path)).text(), /<title>Sentry SOS/);
  assert.doesNotMatch(await (await fetch(`${base}/sw.js`)).text(), /__VERSION__/);
  assert.equal((await fetch(`${base}/api/nope`)).status, 404);
});
