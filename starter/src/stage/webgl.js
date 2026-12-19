/**
 * Probe WebGL2 without leaking a context: browsers cap live contexts (~16),
 * so the test context is released immediately.
 */
export function hasWebGL2() {
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    gl?.getExtension('WEBGL_lose_context')?.loseContext();
    return !!gl;
  } catch {
    return false;
  }
}

/** Replace the 3D host with a readable fallback and disable 3D-only controls. */
export function renderFallback(host, message, controls = []) {
  host.innerHTML = `<div class="nogl" role="status">${message}</div>`;
  for (const btn of controls) {
    btn.disabled = true;
    btn.title = 'This control needs WebGL 2.';
  }
}
