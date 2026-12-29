export const HOLD_MS = 3000;

/** Hold for 3 seconds, then let go to send. Letting go earlier does nothing.
 *  Once armed, every way the press can end sends, including the system taking
 *  the touch away (a call coming in, the screen locking). */
export function attachHold(button, { onStart, onArmed, onCancel, onSend }) {
  let press = null;

  function start(id) {
    if (press) return;
    press = { id, at: performance.now(), armed: false };
    press.timer = setTimeout(arm, HOLD_MS);
    onStart();
  }
  function arm() {
    if (!press || press.armed) return;
    press.armed = true;
    onArmed();
  }
  function end(id) {
    if (!press || (id !== undefined && press.id !== id)) return;
    // Timers can run late on a busy phone; the clock decides.
    const armed = press.armed || performance.now() - press.at >= HOLD_MS;
    clearTimeout(press.timer);
    press = null;
    if (armed) onSend();
    else onCancel();
  }
  const endAny = () => end();
  const onHidden = () => { if (document.hidden) end(); };

  button.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    // Sliding off the button must not matter.
    try { button.setPointerCapture(e.pointerId); } catch { /* already lifted */ }
    start(e.pointerId);
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) button.addEventListener(type, (e) => end(e.pointerId));
  // Stops the long-press menu, magnifier and text selection.
  button.addEventListener('touchstart', (e) => e.preventDefault(), { passive: false });
  button.addEventListener('contextmenu', (e) => e.preventDefault());

  button.addEventListener('keydown', (e) => {
    if (e.key !== ' ' && e.key !== 'Enter') return;
    e.preventDefault();
    if (!e.repeat) start('key');
  });
  button.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') end('key'); });
  button.addEventListener('blur', () => end('key'));
  document.addEventListener('visibilitychange', onHidden);
  window.addEventListener('pagehide', endAny);

  return () => {
    document.removeEventListener('visibilitychange', onHidden);
    window.removeEventListener('pagehide', endAny);
  };
}
