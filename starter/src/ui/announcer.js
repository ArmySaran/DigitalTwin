/**
 * Screen-reader announcements through one polite live region.
 * Clearing first and setting on the next frame makes repeated messages
 * announce again.
 */
export function createAnnouncer(el) {
  let last = '';
  let lastAt = 0;
  return (msg) => {
    const now = performance.now();
    if (msg === last && now - lastAt < 4000) return; // de-duplicate bursts
    last = msg;
    lastAt = now;
    el.textContent = '';
    requestAnimationFrame(() => { el.textContent = msg; });
  };
}
