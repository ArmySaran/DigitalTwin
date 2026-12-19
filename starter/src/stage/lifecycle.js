/**
 * Create the 3D view when its host scrolls into view and dispose it when it
 * leaves, so a page with several twins keeps at most a few WebGL contexts
 * alive. The model (simulation / live data) keeps running regardless: only the
 * VIEW is mounted and unmounted.
 *
 * @param {HTMLElement} host
 * @param {() => Promise<{ dispose(): void }> | { dispose(): void }} mount
 * @returns {() => void} stop observing and dispose
 */
export function mountWhenVisible(host, mount, { rootMargin = '200px' } = {}) {
  let view = null;
  let pending = null;
  let wantVisible = false;

  const sync = async () => {
    if (pending) return;
    if (wantVisible && !view) {
      pending = Promise.resolve(mount());
      view = await pending;
      pending = null;
    } else if (!wantVisible && view) {
      view.dispose();
      view = null;
    }
    // Visibility may have changed while mounting.
    if ((wantVisible && !view) || (!wantVisible && view)) sync();
  };

  const io = new IntersectionObserver(([e]) => {
    wantVisible = e.isIntersecting;
    sync();
  }, { rootMargin });
  io.observe(host);

  return () => {
    io.disconnect();
    wantVisible = false;
    sync();
  };
}

/**
 * Print support: a WebGL canvas often prints blank, so swap it for a PNG
 * snapshot before printing and restore afterwards.
 *
 * @param {() => (string | null)} takeSnapshot returns a data URL or null
 * @param {HTMLElement} host
 */
export function enablePrintSnapshot(host, takeSnapshot) {
  let img = null;
  const before = () => {
    const url = takeSnapshot();
    if (!url) return;
    img = document.createElement('img');
    img.className = 'print-snap';
    img.alt = '3D view of the production line at print time';
    img.src = url;
    host.after(img);
  };
  const after = () => {
    img?.remove();
    img = null;
  };
  addEventListener('beforeprint', before);
  addEventListener('afterprint', after);
  return () => {
    removeEventListener('beforeprint', before);
    removeEventListener('afterprint', after);
  };
}
