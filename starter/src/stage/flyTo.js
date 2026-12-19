import * as THREE from 'three';

const easeInOutCubic = (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);
export const prefersReducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

/**
 * Pull a view back along its own direction until `width` metres fit across the
 * screen at the camera's current aspect. A fixed overview position that frames
 * the line on a wide monitor crops it on a portrait phone.
 */
export function fitToWidth(view, camera, width, margin = 1.08) {
  const target = new THREE.Vector3(...view.target);
  const dir = new THREE.Vector3(...view.pos).sub(target);
  const vFov = THREE.MathUtils.degToRad(camera.fov);
  const hFov = 2 * Math.atan(Math.tan(vFov / 2) * camera.aspect);
  const need = (width * margin) / 2 / Math.tan(hFov / 2);
  if (need <= dir.length()) return view;
  return { pos: target.add(dir.setLength(need)).toArray(), target: view.target };
}

/**
 * Camera flights between named viewpoints.
 * - A flight is cancelled as soon as the user grabs the controls.
 * - Damping is disabled during the flight (it would fight the tween) and restored after.
 * - With reduced motion the camera jumps.
 *
 * @param {import('./Stage.js').Stage} stage
 * @param {Record<string, View | (() => View)>} views a function is resolved at fly time
 * @typedef {{ pos: number[], target: number[] }} View
 */
export function createCameraRig(stage, views) {
  const { camera, controls } = stage;
  let flight = null;

  const finish = () => {
    if (!flight) return;
    const f = flight;
    flight = null;
    controls.enableDamping = f.damping;
    f.off();
    f.resolve();
  };
  controls.addEventListener('start', finish);

  /**
   * @param {string | { pos: number[], target: number[] }} view
   * @param {number} seconds
   */
  function flyTo(view, seconds = 1.2) {
    finish();
    const named = typeof view === 'string' ? views[view] ?? views.overview : view;
    const v = typeof named === 'function' ? named() : named;
    const toPos = new THREE.Vector3(...v.pos);
    const toTarget = new THREE.Vector3(...v.target);
    if (seconds <= 0 || prefersReducedMotion()) {
      camera.position.copy(toPos);
      controls.target.copy(toTarget);
      controls.update();
      return Promise.resolve();
    }
    const fromPos = camera.position.clone();
    const fromTarget = controls.target.clone();
    return new Promise((resolve) => {
      let t = 0;
      const damping = controls.enableDamping;
      controls.enableDamping = false;
      const off = stage.onTick((dt) => {
        t = Math.min(1, t + dt / seconds);
        const k = easeInOutCubic(t);
        camera.position.lerpVectors(fromPos, toPos, k);
        controls.target.lerpVectors(fromTarget, toTarget, k);
        if (t >= 1) finish();
      });
      flight = { resolve, off, damping };
    });
  }

  return {
    flyTo,
    dispose() {
      finish();
      controls.removeEventListener('start', finish);
    },
  };
}
