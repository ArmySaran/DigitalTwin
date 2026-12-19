import * as THREE from 'three';

/**
 * Outline edges for a "technical drawing" look, without z-fighting and
 * without one draw call per mesh.
 */

/**
 * Pull lines very slightly toward the camera in clip space so they win the
 * depth test against the faces they sit on. No polygonOffset needed.
 * `customProgramCacheKey` is essential: without it three.js may reuse a
 * program compiled for an unpatched material of the same type.
 */
export function withDepthBias(material, scale = 0.9994) {
  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader.replace(
      '#include <project_vertex>',
      `#include <project_vertex>\n\tgl_Position = projectionMatrix * vec4( mvPosition.xyz * ${scale.toFixed(5)}, 1.0 );`,
    );
  };
  material.customProgramCacheKey = () => `edge-bias-${scale}`;
  return material;
}

export const EDGE_MATERIAL = withDepthBias(
  new THREE.LineBasicMaterial({ color: 0x0f172a, transparent: true, opacity: 0.35 }),
);

/** EdgesGeometry is expensive; cache its positions per (geometry, angle). */
const cache = new WeakMap();
function edgePositions(geometry, angle) {
  let byAngle = cache.get(geometry);
  if (!byAngle) cache.set(geometry, (byAngle = new Map()));
  let arr = byAngle.get(angle);
  if (!arr) {
    const eg = new THREE.EdgesGeometry(geometry, angle);
    arr = eg.getAttribute('position').array.slice();
    eg.dispose();
    byAngle.set(angle, arr);
  }
  return arr;
}

/**
 * Bake the edges of every mesh under `root` (skipping `userData.noEdges`) into
 * ONE LineSegments in root-local space. For static content: call once.
 * For moving parts, call again (or keep them out with `noEdges`).
 */
export function bakeEdges(root, { angle = 30, material = EDGE_MATERIAL } = {}) {
  root.updateWorldMatrix(true, true);
  const inv = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const m = new THREE.Matrix4();
  const v = new THREE.Vector3();
  const chunks = [];
  let total = 0;

  root.traverse((o) => {
    if (!o.isMesh || o.isInstancedMesh || o.userData.noEdges || o.userData.isEdge) return;
    const src = edgePositions(o.geometry, angle);
    m.multiplyMatrices(inv, o.matrixWorld);
    chunks.push({ src, matrix: m.clone() });
    total += src.length;
  });

  const out = new Float32Array(total);
  let off = 0;
  for (const { src, matrix } of chunks) {
    for (let i = 0; i < src.length; i += 3) {
      v.set(src[i], src[i + 1], src[i + 2]).applyMatrix4(matrix);
      out[off++] = v.x; out[off++] = v.y; out[off++] = v.z;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(out, 3));
  g.computeBoundingSphere();
  const lines = new THREE.LineSegments(g, material);
  lines.name = 'edges';
  lines.userData.isEdge = true;
  lines.userData.noTint = true;
  lines.raycast = () => {}; // never pickable
  root.add(lines);
  return lines;
}
