import { chromium, devices } from 'playwright';
import { createApp } from '../server/app.js';
import { openDb } from '../server/db.js';

/** The real server on localhost, with a throwaway database and emails kept in a list. */
export async function startServer({ port = 0, sendPush } = {}) {
  const db = openDb(':memory:');
  const mails = [];
  let server;
  const listen = () => new Promise((r) => { server = built.app.listen(port, '127.0.0.1', () => { port = server.address().port; r(); }); });
  const built = createApp({
    db, publicUrl: 'http://localhost', mailFrom: 'Sentry <s@example.com>', sendPush,
    transport: { sendMail: async (m) => { mails.push(m); } },
  });
  await listen();
  const stopLoop = built.alerts.startLoop();
  return {
    db, mails, url: `http://localhost:${port}`,
    code: (email) => mails.filter((m) => m.to === email && /code/.test(m.subject)).at(-1)?.subject.slice(0, 6),
    // Unplugs the network cable, so to speak.
    pause: () => { server.close(); server.closeAllConnections(); },
    resume: listen,
    stop: () => { stopLoop(); built.closeStreams(); server.closeAllConnections(); server.close(); },
  };
}

export async function signUp(page, server, { name, email, password = 'correct horse' }) {
  await page.goto(`${server.url}/`);
  await page.getByRole('button', { name: /Create a free account|Continue in the browser/ }).click();
  const create = page.getByRole('button', { name: 'Create an account' });
  if (await create.isVisible()) await create.click();
  await page.getByLabel('Your name').fill(name);
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByLabel('Code').fill(await until(() => server.code(email)));
  await page.getByRole('button', { name: 'Confirm' }).click();
  await page.getByRole('heading', { name: 'Group', exact: true }).waitFor();
}

export async function until(fn, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('Timed out');
}

export async function hold(page, ms, { release = true, slide = false } = {}) {
  const box = await page.locator('#sos').boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.waitForTimeout(ms);
  if (slide) await page.mouse.move(5, 5);
  if (release) await page.mouse.up();
}

/** Ana and Dan, each on a phone, in one group. */
export async function twoPhones() {
  const errors = [];
  const [browser, server] = await Promise.all([chromium.launch(), startServer()]);

  async function phone({ located = true } = {}) {
    const ctx = await browser.newContext({
      ...devices['Pixel 7'],
      ...(located && { geolocation: { latitude: 44.4268, longitude: 26.1025, accuracy: 12 }, permissions: ['geolocation'] }),
    });
    ctx.setDefaultTimeout(8000);
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(e.message));
    // Counts what reaches the speakers.
    await page.addInitScript(() => {
      window.sounds = 0;
      const { start, stop } = AudioBufferSourceNode.prototype;
      AudioBufferSourceNode.prototype.start = function (...a) { window.sounds++; return start.apply(this, a); };
      AudioBufferSourceNode.prototype.stop = function (...a) { window.sounds--; return stop.apply(this, a); };
    });
    return page;
  }

  const [ana, dan] = await Promise.all([phone(), phone()]);
  await Promise.all([
    signUp(ana, server, { name: 'Ana', email: 'ana@example.com' }),
    signUp(dan, server, { name: 'Dan', email: 'dan@example.com' }),
  ]);
  await ana.getByLabel('Name for a new group').fill('Family');
  await ana.getByRole('button', { name: 'Create group' }).click();
  const code = (await ana.locator('p.code').innerText()).replace(' ', '');
  await dan.getByLabel('Group code').fill(code.toLowerCase());
  await dan.getByRole('button', { name: 'Join group' }).click();
  await dan.locator('p.code').waitFor();

  return {
    server, ana, dan, phone, errors, code,
    async reset() {
      server.db.run('DELETE FROM alerts');
      await Promise.all([ana, dan].map(async (p) => {
        await p.goto(server.url);
        await p.locator('#sos').waitFor();
        await p.getByText(/^Alerts \d (person|people)/).waitFor();
      }));
    },
    async stop() { await browser.close(); server.stop(); },
  };
}
