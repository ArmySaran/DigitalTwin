/**
 * A page-wide low-power flag.
 * - Persisted in localStorage so a user who needed it once keeps it.
 * - Broadcast with a CustomEvent so every stage (and the UI toggle) reacts.
 */
const KEY = 'twin-starter.lowpower';
const EVENT = 'lowpower:change';

let current = (() => {
  try { return localStorage.getItem(KEY) === '1'; } catch { return false; }
})();

export const isLowPower = () => current;

export function setLowPower(on, reason = 'user') {
  if (on === current) return;
  current = on;
  try { localStorage.setItem(KEY, on ? '1' : '0'); } catch { /* private mode */ }
  dispatchEvent(new CustomEvent(EVENT, { detail: { on, reason } }));
}

/** @returns {() => void} unsubscribe */
export function onLowPowerChange(fn) {
  const h = (e) => fn(e.detail.on, e.detail.reason);
  addEventListener(EVENT, h);
  return () => removeEventListener(EVENT, h);
}

/**
 * Switch low power on automatically, once, when the smoothed FPS stays under
 * `minFps` for `sustainSec` after a grace period. Never switches it back off:
 * that decision is the user's.
 *
 * @param {import('./Stage.js').Stage} stage
 * @returns {() => void} unsubscribe
 */
export function watchFrameRate(stage, { minFps = 30, graceSec = 4, sustainSec = 3, enabled = true } = {}) {
  if (!enabled) return () => {};
  let elapsed = 0;
  let slow = 0;
  let done = false;
  return stage.onTick((dt) => {
    if (done || current || document.hidden) return;
    elapsed += dt;
    if (elapsed < graceSec) return;
    slow = stage.fps > 0 && stage.fps < minFps ? slow + dt : 0;
    if (slow > sustainSec) {
      done = true;
      setLowPower(true, 'auto');
    }
  });
}
