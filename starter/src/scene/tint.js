import * as THREE from 'three';

/**
 * State tinting by material SWAP, never by mutating a shared material.
 * - Tinted clones are cached per (original material × colour), so toggling
 *   states allocates nothing after the first time and causes no recompiles.
 * - The original material is restored exactly on `clear`.
 * - Meshes flagged `userData.noTint` (edges, markers, lamps) are left alone.
 */
export function createTinter() {
  /** @type {WeakMap<THREE.Material, Map<number, THREE.Material>>} */
  const clones = new WeakMap();
  /** @type {Map<THREE.Object3D, { color: number, recs: { mesh: THREE.Mesh, orig: any }[] }>} */
  const active = new Map();

  const tinted = (mat, color) => {
    let byColor = clones.get(mat);
    if (!byColor) clones.set(mat, (byColor = new Map()));
    let c = byColor.get(color);
    if (!c) {
      c = mat.clone();
      const col = new THREE.Color(color);
      if (c.color) c.color.lerp(col, 0.66);
      if (c.emissive) {
        c.emissive.copy(col);
        c.emissiveIntensity = 0.25;
      }
      byColor.set(color, c);
    }
    return c;
  };

  function clear(root) {
    const a = active.get(root);
    if (!a) return;
    for (const r of a.recs) r.mesh.material = r.orig;
    active.delete(root);
  }

  /** @param {number | null} color null removes the tint */
  function set(root, color) {
    const a = active.get(root);
    if (a?.color === color) return;
    clear(root);
    if (color == null) return;
    const recs = [];
    root.traverse((o) => {
      if (!o.isMesh || o.userData.noTint || o.userData.isEdge || !o.material) return;
      const orig = o.material;
      o.material = Array.isArray(orig) ? orig.map((m) => tinted(m, color)) : tinted(orig, color);
      recs.push({ mesh: o, orig });
    });
    active.set(root, { color, recs });
  }

  return { set, clear };
}
