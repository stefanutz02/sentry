// Drives the real app in Chromium: npx playwright install chromium
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { hold, twoPhones, until } from './helpers.js';

let kit, ana, dan;
before(async () => { kit = await twoPhones(); ({ ana, dan } = kit); });
beforeEach(() => kit.reset());
after(() => kit?.stop());
const count = () => kit.server.db.get('SELECT COUNT(*) AS n FROM alerts').n;
const sent = () => ana.getByRole('heading', { name: 'SOS sent' }).waitFor();

test('hold 3 seconds and let go: the other phone sounds the alarm and shows the place', async () => {
  await dan.locator('.stage').click({ position: { x: 5, y: 5 } }); // a touch unlocks sound
  await hold(ana, 3200, { release: false });
  assert.equal(count(), 0, 'nothing is sent while still holding');
  assert.equal(await ana.locator('#sos-label').innerText(), 'Let go');
  await ana.mouse.up();
  await sent();
  const alarm = dan.getByRole('alertdialog');
  await alarm.getByText('Ana needs help').waitFor();
  await alarm.getByText('Within 12 m of 44.42680, 26.10250').waitFor();
  await until(() => dan.evaluate(() => window.sounds === 1));
  assert.equal(await ana.evaluate(() => window.sounds), 0, 'the sender stays silent');
  await dan.getByRole('button', { name: 'I’ve seen it' }).click();
  assert.equal(await dan.evaluate(() => window.sounds), 0);
  assert.match(await dan.getByRole('link', { name: 'Open in Maps' }).getAttribute('href'), /query=44\.4268,26\.1025$/);
  await ana.getByText('Has seen it', { exact: true }).waitFor();
  await ana.getByRole('button', { name: 'I’m safe' }).click();
  await ana.getByRole('button', { name: 'Yes, I’m safe' }).click();
  await ana.locator('#sos').waitFor();
  await dan.getByRole('heading', { name: 'Ana is safe' }).waitFor();
});

test('letting go early sends nothing', async () => {
  await hold(ana, 2500);
  await ana.getByText('Not sent. Hold for the full 3 seconds.').waitFor();
  await ana.waitForTimeout(1000);
  assert.equal(count(), 0);
});

test('sliding off the button still sends', async () => {
  await hold(ana, 3200, { slide: true });
  await sent();
});

test('works from the keyboard', async () => {
  await ana.locator('#sos').focus();
  await ana.keyboard.down('Space');
  await ana.waitForTimeout(3200);
  await ana.keyboard.up('Space');
  await sent();
});

test('no script errors along the way', () => assert.deepEqual(kit.errors, []));
