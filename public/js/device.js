import { post } from './api.js';

const ua = navigator.userAgent;
export const isIOS = /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
export const isAndroid = /Android/.test(ua);
export const isPhone = isIOS || isAndroid;
export const isInstalled = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
export const canPush = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

let installPrompt = null;
export const canPromptInstall = () => Boolean(installPrompt);
export function watchInstall(onChange) {
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installPrompt = e; onChange(); });
  window.addEventListener('appinstalled', () => { installPrompt = null; onChange(); });
}
export async function promptInstall() {
  const prompt = installPrompt;
  installPrompt = null;
  await prompt?.prompt();
}

const toBytes = (b64) => Uint8Array.from(atob(b64.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const sameKey = (sub, key) => {
  const a = new Uint8Array(sub.options.applicationServerKey ?? []);
  return a.length === key.length && a.every((b, i) => b === key[i]);
};

let syncing = null;
/** Makes sure this phone can be reached, and that the server knows how.
 *  Runs on every start, because browsers sometimes drop subscriptions. The very
 *  first subscription can take a minute, so callers share the one in progress. */
export function syncPush(vapidKey) {
  syncing ??= subscribe(vapidKey).finally(() => { syncing = null; });
  return syncing;
}

async function subscribe(vapidKey) {
  const reg = await navigator.serviceWorker.ready;
  const key = toBytes(vapidKey);
  let sub = await reg.pushManager.getSubscription();
  if (sub && !sameKey(sub, key)) { await sub.unsubscribe(); sub = null; }
  sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  return post('/devices', { subscription: sub.toJSON() });
}

export async function dropPush() {
  const reg = await navigator.serviceWorker?.getRegistration();
  const sub = await reg?.pushManager?.getSubscription();
  await sub?.unsubscribe();
}
