// The SOS when things go wrong: interrupted touches, no signal, no location.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { hold, signUp, twoPhones, until } from './helpers.js';

let kit, ana, dan;
before(async () => { kit = await twoPhones(); ({ ana, dan } = kit); });
beforeEach(() => kit.reset());
after(() => kit?.stop());
const count = () => kit.server.db.get('SELECT COUNT(*) AS n FROM alerts').n;
const sent = () => ana.getByRole('heading', { name: 'SOS sent' }).waitFor();

test('a real touch works, and an armed touch the system takes away still sends', async () => {
  for (const end of ['touchEnd', 'touchCancel']) {
    kit.server.db.run('DELETE FROM alerts');
    await ana.reload();
    await ana.locator('#sos').waitFor();
    const box = await ana.locator('#sos').boundingBox();
    const cdp = await ana.context().newCDPSession(ana);
    const touchPoints = [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }];
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints });
    await ana.waitForTimeout(3300);
    await cdp.send('Input.dispatchTouchEvent', { type: end, touchPoints: [] });
    await sent();
  }
});

test('a live update during the hold does not break it', async () => {
  await hold(ana, 1500, { release: false });
  await dan.evaluate(() => fetch('/api/groups', { method: 'POST', headers: { 'X-Sentry': '1', 'Content-Type': 'application/json' }, body: '{"name":"Other"}' }));
  await ana.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await ana.waitForTimeout(1800);
  await ana.mouse.up();
  await sent();
});

test('with no signal it keeps trying, survives a restart of the app, and sends once', async () => {
  await until(() => ana.evaluate(() => navigator.serviceWorker.controller !== null));
  kit.server.pause();
  await hold(ana, 3200);
  await ana.getByRole('heading', { name: 'Not sent yet' }).waitFor();
  await ana.reload(); // opens from the stored copy
  await ana.getByRole('heading', { name: /Not sent yet|Sending your SOS/ }).waitFor();
  assert.equal(count(), 0);
  await kit.server.resume();
  await sent();
  assert.equal(count(), 1);
});

test('without location permission it is sent anyway', async () => {
  const mia = await kit.phone({ located: false });
  await signUp(mia, kit.server, { name: 'Mia', email: 'mia@example.com' });
  const code = kit.server.db.get(`SELECT code FROM groups WHERE name = 'Family'`).code;
  await mia.getByLabel('Group code').fill(code);
  await mia.getByRole('button', { name: 'Join group' }).click();
  await mia.locator('p.code').waitFor();
  await mia.getByRole('button', { name: 'SOS', exact: true }).click();
  await hold(mia, 3200);
  await mia.getByRole('heading', { name: 'SOS sent' }).waitFor();
  await dan.getByRole('alertdialog').getByText('Mia needs help').waitFor();
  await mia.context().close();
});

test('no script errors along the way', () => assert.deepEqual(kit.errors, []));
