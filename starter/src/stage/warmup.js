import * as THREE from 'three';

/**
 * Compile every shader before the first visible frame so the scene does not
 * stutter when it appears.
 *
 * - `compileAsync` uses KHR_parallel_shader_compile where available and
 *   resolves when the programs are ready.
 * - Shadow depth materials are separate programs that are only built the first
 *   time the shadow map renders; one throw-away shadow pass into a 1×1 target
 *   builds them now instead of on the first animated frame.
 *
 * @param {import('./Stage.js').Stage} stage
 * @param {number} timeoutMs give up waiting after this long (slow drivers)
 */
export async function warmUp(stage, timeoutMs = 4000) {
  const { renderer, scene, camera } = stage;
  const timeout = new Promise((r) => setTimeout(r, timeoutMs));
  try {
    await Promise.race([renderer.compileAsync(scene, camera), timeout]);
  } catch {
    /* compileAsync is an optimisation; the first render compiles anyway */
  }
  if (renderer.shadowMap.enabled) {
    const rt = new THREE.WebGLRenderTarget(1, 1);
    const prev = renderer.getRenderTarget();
    try {
      renderer.setRenderTarget(rt);
      renderer.shadowMap.needsUpdate = true;
      renderer.render(scene, camera);
    } finally {
      renderer.setRenderTarget(prev);
      rt.dispose();
      renderer.shadowMap.needsUpdate = true;
    }
  }
}
