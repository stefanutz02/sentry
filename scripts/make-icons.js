// Renders public/icons/logo.svg into every icon size phones ask for.
import { readFileSync } from 'node:fs';
import { chromium } from 'playwright';

const dir = new URL('../public/icons/', import.meta.url);
const logo = readFileSync(new URL('logo.svg', dir), 'utf8');
const fullBleed = logo.replace(' rx="112"', '');
// Android cuts maskable icons to a circle, so the drawing shrinks inside it.
const maskable = fullBleed.replace('</rect>', '').replace(/(<rect[^>]*>)([\s\S]*)<\/svg>/, '$1<g transform="translate(256 256) scale(.84) translate(-256 -260)">$2</g></svg>');
const pin = '<path d="M48 6a31 31 0 0 0-31 31c0 22 23 34 31 53 8-19 31-31 31-53A31 31 0 0 0 48 6zm0 18a13 13 0 1 1 0 26 13 13 0 0 1 0-26z" fill="#fff"/>';
const badge = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96">${pin}</svg>`;

const browser = await chromium.launch();
for (const [file, svg, size] of [
  ['icon-192.png', logo, 192],
  ['icon-512.png', logo, 512],
  ['maskable-512.png', maskable, 512],
  ['apple-touch-icon.png', fullBleed, 180],
  ['favicon-48.png', logo, 48],
  ['badge-96.png', badge, 96],
]) {
  const page = await browser.newPage({ viewport: { width: size, height: size } });
  await page.setContent(`<style>*{margin:0}svg{display:block;width:100vw;height:100vh}</style>${svg}`);
  await page.screenshot({ path: new URL(file, dir).pathname.replace(/^\/([A-Z]:)/i, '$1').replaceAll('%20', ' '), omitBackground: true });
  await page.close();
}
await browser.close();
