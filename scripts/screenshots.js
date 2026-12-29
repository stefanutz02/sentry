// Plays through the app on pretend phones and saves docs/screenshots/*.png.
import { fileURLToPath } from 'node:url';
import { chromium, devices } from 'playwright';
import { hold, signUp, startServer } from '../test/helpers.js';

const server = await startServer({ sendPush: async () => {} });
const browser = await chromium.launch();

async function phone(name, installed = true) {
  const ctx = await browser.newContext({
    ...devices['iPhone 14'], defaultBrowserType: undefined, deviceScaleFactor: 2,
    geolocation: { latitude: 44.43552, longitude: 26.1025, accuracy: 9 }, permissions: ['geolocation', 'notifications'],
  });
  await ctx.addInitScript(([id, standalone]) => {
    Object.defineProperty(navigator, 'standalone', { value: standalone });
    // Headless browsers have no notifications and no push service.
    Object.defineProperty(Notification, 'permission', { get: () => 'granted' });
    const sub = { options: {}, toJSON: () => ({ endpoint: `https://fcm.googleapis.com/fcm/send/${id}`, keys: { p256dh: 'B'.repeat(87), auth: 'a'.repeat(22) } }) };
    PushManager.prototype.getSubscription = async () => null;
    PushManager.prototype.subscribe = async () => sub;
    navigator.share ??= async () => {};
  }, [name, installed]);
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  return page;
}
const shot = async (page, name) => {
  await page.evaluate(() => { document.activeElement?.blur(); document.querySelector('#toast').className = ''; scrollTo(0, 0); });
  await page.waitForTimeout(350);
  await page.screenshot({ path: fileURLToPath(new URL(`../docs/screenshots/${name}.png`, import.meta.url)), animations: 'disabled' });
};

const visitor = await phone('visitor', false);
await visitor.goto(server.url);
await shot(visitor, 'install');
await visitor.context().close();

const people = {};
for (const name of ['Ana', 'Dan', 'Ioana']) {
  people[name] = await phone(name);
  if (name === 'Ana') { await people.Ana.goto(server.url); await shot(people.Ana, 'welcome'); }
  await signUp(people[name], server, { name, email: `${name.toLowerCase()}@example.com` });
}
const { Ana, Dan, Ioana } = people;
await Ana.getByLabel('Name for a new group').fill('Family');
await Ana.getByRole('button', { name: 'Create group' }).click();
const code = (await Ana.locator('p.code').innerText()).replace(' ', '');
for (const p of [Dan, Ioana]) {
  await p.getByLabel('Group code').fill(code);
  await p.getByRole('button', { name: 'Join group' }).click();
  await p.locator('p.code').waitFor();
}
await Ana.getByText('Ioana').waitFor();
await shot(Ana, 'group');
await Ana.getByRole('button', { name: 'This phone' }).click();
await shot(Ana, 'phone');
await Ana.getByRole('button', { name: 'SOS', exact: true }).click();
await shot(Ana, 'home');
await hold(Ana, 1800, { release: false });
await Ana.screenshot({ path: fileURLToPath(new URL('../docs/screenshots/holding.png', import.meta.url)) });
await Ana.waitForTimeout(1500);
await Ana.screenshot({ path: fileURLToPath(new URL('../docs/screenshots/armed.png', import.meta.url)) });
await Ana.mouse.up();
await Dan.getByRole('alertdialog').getByText('Within').waitFor();
await shot(Dan, 'alarm');
await Dan.getByRole('button', { name: 'I’ve seen it' }).click();
await Ana.getByText('Has seen it', { exact: true }).waitFor();
await shot(Dan, 'alert');
await shot(Ana, 'sent');

await browser.close();
server.stop();
process.exit(0);
