// Plays the alarm while the app is open. Browsers only allow sound after the
// person has touched the page, so the audio system is unlocked on first touch.
let ctx;
let buffer;
let source;
let fallback;
let playing = false;
let buzz;

const bytes = fetch('/sounds/siren.mp3').then((r) => r.arrayBuffer()).catch(() => null);

async function unlock() {
  try {
    ctx ??= new AudioContext();
    if (ctx.state !== 'running') await ctx.resume();
    if (!buffer) buffer = await ctx.decodeAudioData((await bytes).slice(0));
  } catch { /* the <audio> fallback covers it */ }
  // Touching the screen during a blocked alarm starts the sound.
  if (playing) sound();
}
for (const type of ['pointerup', 'touchend', 'keydown']) document.addEventListener(type, unlock, { passive: true, capture: true });

function sound() {
  // "playback" makes iPhones ignore the silent switch.
  if (navigator.audioSession) navigator.audioSession.type = 'playback';
  if (ctx?.state === 'running' && buffer) {
    fallback?.pause();
    if (source) return;
    source = ctx.createBufferSource();
    source.buffer = buffer;
    source.loop = true;
    source.connect(ctx.destination);
    source.start();
    return;
  }
  if (!fallback) {
    fallback = new Audio('/sounds/siren.mp3');
    fallback.loop = true;
  }
  fallback.play().catch(() => { /* blocked until the next touch */ });
}

export function startSiren() {
  if (playing) return;
  playing = true;
  ctx?.resume().then(() => playing && sound()).catch(() => {});
  sound();
  const pattern = [100, 100, 100, 100, 100, 300, 400, 100, 400, 100, 400, 300, 100, 100, 100, 100, 100, 500];
  const vibrate = () => navigator.vibrate?.(pattern);
  vibrate();
  buzz = setInterval(vibrate, pattern.reduce((a, b) => a + b));
}

export function stopSiren() {
  if (!playing) return;
  playing = false;
  clearInterval(buzz);
  navigator.vibrate?.(0);
  source?.stop();
  source = null;
  fallback?.pause();
  if (navigator.audioSession) navigator.audioSession.type = 'auto';
}
