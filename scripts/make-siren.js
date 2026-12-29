// Synthesises the alarm: "SOS" in Morse, played as harsh two-tone pulses in the
// 1-3 kHz range where phone speakers are loudest. It is deliberately not a copy
// of the real RO-Alert signal, so nobody mistakes one for the other.
// Needs ffmpeg.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RATE = 44100;
const UNIT = 0.105;
const HIGH = [1046, 1397];
const LOW = [880, 1175];

const samples = [];
function sound(freqs, units) {
  const n = Math.round(units * UNIT * RATE);
  for (let i = 0; i < n; i++) {
    if (!freqs) { samples.push(0); continue; }
    const t = i / RATE;
    const wave = freqs.reduce((sum, f) => sum + [1, 2, 3, 5].reduce((s, h) => s + Math.sin(2 * Math.PI * f * h * t) / h, 0), 0);
    const edge = Math.min(1, i / 200, (n - i) / 200);
    samples.push(Math.tanh(wave * 1.6) * 0.97 * edge);
  }
}
for (const [letter, freqs, units] of [['S', HIGH, 1], ['O', LOW, 3], ['S', HIGH, 1]]) {
  for (let i = 0; i < 3; i++) { sound(freqs, units); sound(null, i < 2 ? 1 : letter === 'S' && samples.length > RATE * 2 ? 5 : 2); }
}

const pcm = Int16Array.from(samples, (s) => Math.round(s * 32767));
const out = (name) => fileURLToPath(new URL(`../public/sounds/${name}`, import.meta.url));
const encode = (file, loops) => execFileSync('ffmpeg', [
  '-y', '-loglevel', 'error', '-f', 's16le', '-ar', String(RATE), '-ac', '1', '-i', 'pipe:0', '-b:a', '96k', '-map_metadata', '-1', file,
], { input: Buffer.concat(Array(loops).fill(Buffer.from(pcm.buffer))) });

encode(out('siren.mp3'), 1);           // looped by the app
encode(out('sentry-sos-alarm.mp3'), 8); // to set as the notification sound on Android
console.log(`One loop: ${(samples.length / RATE).toFixed(2)} s`);
