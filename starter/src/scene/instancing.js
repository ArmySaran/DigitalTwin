import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/** A matrix that collapses an instance to a point: hides it without reordering. */
export const HIDDEN = new THREE.Matrix4().makeScale(0, 0, 0);

/**
 * A fixed-capacity pool of instances for things whose number changes
 * (units in a buffer, AGVs, people). Uses `mesh.count` so only active
 * instances are drawn. One draw call for the whole pool.
 */
export class InstancePool {
  constructor(geometry, material, capacity, { name = 'pool', castShadow = true } = {}) {
    this.mesh = new THREE.InstancedMesh(geometry, material, capacity);
    this.mesh.name = name;
    this.mesh.count = 0;
    this.mesh.castShadow = castShadow;
    this.mesh.receiveShadow = true;
    // Instances move every frame, so the cached bounding sphere would be stale.
    this.mesh.frustumCulled = false;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.capacity = capacity;
    this._n = 0;
    this._m = new THREE.Matrix4();
    this._c = new THREE.Color();
    // Create instanceColor up front: adding it later changes the shader
    // (USE_INSTANCING_COLOR) and forces a recompile after warm-up.
    for (let i = 0; i < capacity; i++) this.mesh.setColorAt(i, this._c.setHex(0xffffff));
  }

  begin() {
    this._n = 0;
  }

  /** Add an instance at (x, y, z) with optional uniform scale and colour. */
  push(x, y, z, scale = 1, color) {
    if (this._n >= this.capacity) return;
    this._m.makeScale(scale, scale, scale).setPosition(x, y, z);
    this.mesh.setMatrixAt(this._n, this._m);
    if (color != null) this.mesh.setColorAt(this._n, this._c.setHex(color));
    this._n++;
  }

  end() {
    this.mesh.count = this._n;
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.mesh.instanceColor) this.mesh.instanceColor.needsUpdate = true;
  }
}

/**
 * Merge static decoration into one geometry (one draw call).
 * Falls back to non-indexed geometries when indexed and non-indexed are mixed,
 * and returns null (with a warning) instead of throwing.
 *
 * @param {THREE.BufferGeometry[]} geometries already transformed to their final place
 */
export function mergeStatic(geometries) {
  if (!geometries.length) return null;
  if (geometries.length === 1) return geometries[0];
  const merged =
    mergeGeometries(geometries, false) ??
    mergeGeometries(geometries.map((g) => (g.index ? g.toNonIndexed() : g)), false);
  if (!merged) console.warn('[mergeStatic] merge failed; keeping separate meshes');
  else geometries.forEach((g) => g.dispose());
  return merged;
}

/** Opt an object (and its children) out of raycasting: cheaper picking, no false hits. */
export function notPickable(obj) {
  obj.traverse((o) => { o.raycast = () => {}; });
  return obj;
}
