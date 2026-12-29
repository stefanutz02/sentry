import { createHash, randomBytes, randomInt, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const PARAMS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

export const sha256 = (s) => createHash('sha256').update(s).digest('hex');
export const newToken = () => randomBytes(32).toString('base64url');
export const newCode = () => String(randomInt(1_000_000)).padStart(6, '0');

// No 0/O, 1/I/L: codes get read out loud.
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
export const newGroupCode = () => Array.from({ length: 8 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scryptAsync(password.normalize('NFKC'), salt, 32, PARAMS);
  return `${salt.toString('base64')}.${key.toString('base64')}`;
}

const DUMMY = `${Buffer.alloc(16).toString('base64')}.${Buffer.alloc(32).toString('base64')}`;

/** Pass undefined as `stored` for an unknown account: it takes as long and fails. */
export async function checkPassword(password, stored) {
  const [salt, key] = (stored ?? DUMMY).split('.').map((p) => Buffer.from(p, 'base64'));
  const got = await scryptAsync(password.normalize('NFKC'), salt, 32, PARAMS);
  return timingSafeEqual(got, key) && Boolean(stored);
}

/** Sliding-window limiter, in memory. */
export function createLimiter(now = Date.now) {
  const hits = new Map();
  setInterval(() => {
    for (const [k, v] of hits) if (v.until < now()) hits.delete(k);
  }, 60_000).unref();
  return (key, max, windowMs) => {
    const t = now();
    const times = (hits.get(key)?.times ?? []).filter((x) => x > t - windowMs);
    if (times.length >= max) return false;
    times.push(t);
    hits.set(key, { times, until: t + windowMs });
    return true;
  };
}
