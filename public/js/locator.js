let watch = null;
let last = null;
let denied = false;
const listeners = new Set();

/** Keeps a fresh position ready, so an SOS does not have to wait for GPS. */
export function startLocating() {
  if (watch !== null || !navigator.geolocation) return;
  watch = navigator.geolocation.watchPosition(
    ({ coords, timestamp }) => {
      denied = false;
      last = { lat: coords.latitude, lng: coords.longitude, accuracy: coords.accuracy, at: Math.min(timestamp, Date.now()) };
      for (const fn of listeners) fn(last);
    },
    (err) => {
      if (err.code !== err.PERMISSION_DENIED) return; // no fix yet: keep watching
      denied = true;
      stopLocating();
      for (const fn of listeners) fn(null);
    },
    { enableHighAccuracy: true, maximumAge: 5000 },
  );
}

export function stopLocating() {
  if (watch !== null) navigator.geolocation.clearWatch(watch);
  watch = null;
}

export function onLocation(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export const lastLocation = (maxAge = 60_000) => (last && Date.now() - last.at <= maxAge ? last : null);
export const locationDenied = () => denied;

/** A position now, or whatever we have after `wait` ms, or null. */
export function getLocation(wait) {
  startLocating();
  const now = lastLocation();
  if (now || denied || !navigator.geolocation) return Promise.resolve(now);
  return new Promise((resolve) => {
    const done = () => { off(); clearTimeout(timer); resolve(lastLocation(5 * 60_000)); };
    const off = onLocation(done);
    const timer = setTimeout(done, wait);
  });
}

/** 'granted', 'denied', 'prompt', or 'unsupported'. */
export async function locationPermission() {
  if (!navigator.geolocation) return 'unsupported';
  if (last && !denied) return 'granted';
  if (denied) return 'denied';
  try {
    return (await navigator.permissions.query({ name: 'geolocation' })).state;
  } catch {
    return 'prompt';
  }
}
