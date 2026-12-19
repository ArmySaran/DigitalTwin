import * as THREE from 'three';
import { COLORS, STATES } from './palette.js';
import { bakeEdges, EDGE_MATERIAL } from './edges.js';
import { createTinter } from './tint.js';
import { InstancePool, mergeStatic, notPickable } from './instancing.js';
import { mulberry32 } from '../sim/rng.js';

const LINE_Z = 0.7; // units travel along this z
const HOUSING_Z = -0.9;
const CONVEYOR_TOP = 0.78;
const PLINTH_H = 0.9;
const UNIT = [0.7, 0.5, 0.7];

/** Shared materials: one instance per look, never one per mesh. */
const MAT = {
  floor: new THREE.MeshStandardMaterial({ color: COLORS.floor, roughness: 0.95 }),
  aisle: new THREE.MeshStandardMaterial({ color: 0xfacc15, roughness: 0.8 }),
  structure: new THREE.MeshStandardMaterial({ color: COLORS.structure, roughness: 0.6, metalness: 0.15 }),
  machine: new THREE.MeshStandardMaterial({ color: COLORS.machine, roughness: 0.5, metalness: 0.05 }),
  conveyor: new THREE.MeshStandardMaterial({ color: COLORS.conveyor, roughness: 0.6, metalness: 0.2 }),
  roller: new THREE.MeshStandardMaterial({ color: COLORS.roller, roughness: 0.35, metalness: 0.6 }),
  unit: new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.5 }),
  crate: new THREE.MeshStandardMaterial({ color: 0xb7895b, roughness: 0.9 }),
  lamp: new THREE.MeshBasicMaterial({ color: 0xffffff }), // unlit = looks lit; per-instance colour
};

const box = (w, h, d, x, y, z) => new THREE.BoxGeometry(w, h, d).translate(x, y, z);

/**
 * Build the plant from layout data and return a view that consumes twin
 * snapshots. The view holds no simulation logic.
 *
 * @param {import('../stage/Stage.js').Stage} stage
 * @param {typeof import('../layout.js').LAYOUT} layout
 */
export function buildPlant(stage, layout, { seed = 1 } = {}) {
  const root = new THREE.Group();
  root.name = 'plant';
  stage.scene.add(root);
  const tinter = createTinter();

  // --- Static decoration: merged, not pickable, no edges -------------------
  const floor = new THREE.Mesh(new THREE.PlaneGeometry(layout.floor.w, layout.floor.d).rotateX(-Math.PI / 2), MAT.floor);
  floor.receiveShadow = true;
  floor.userData.noEdges = true;
  root.add(notPickable(floor));

  const halfW = layout.floor.w / 2;
  const halfD = layout.floor.d / 2;
  const stripes = [
    box(layout.floor.w - 2, 0.02, 0.12, 0, 0.011, 3.2),
    box(layout.floor.w - 2, 0.02, 0.12, 0, 0.011, 5.4),
  ];
  const aisle = new THREE.Mesh(mergeStatic(stripes), MAT.aisle);
  aisle.receiveShadow = true;
  aisle.userData.noEdges = true;
  root.add(notPickable(aisle));

  const columns = [];
  for (let x = -halfW + 1; x <= halfW - 1 + 1e-6; x += (layout.floor.w - 2) / 5) {
    columns.push(box(0.5, 5, 0.5, x, 2.5, -halfD + 0.6));
  }
  // Procedural clutter from a seeded PRNG: varied, yet identical on every load.
  const rnd = mulberry32(seed * 977);
  for (let x = -halfW + 2; x < halfW - 2; x += 1.6 + rnd() * 1.4) {
    const h = 0.6 + rnd() * 1.4;
    columns.push(box(1.1, h, 1.1, x, h / 2, -halfD + 2.2 + rnd() * 0.8));
  }
  const decor = new THREE.Mesh(mergeStatic(columns), MAT.structure);
  decor.castShadow = decor.receiveShadow = true;
  decor.userData.noEdges = true;
  root.add(notPickable(decor));

  // --- Stations ---------------------------------------------------------------
  const stations = layout.stations.map((s) => {
    const [w, h, d] = s.size;
    const g = new THREE.Group();
    g.name = s.id;
    g.userData.stationId = s.id;
    g.position.set(s.x, 0, s.z);

    const plinth = new THREE.Mesh(new THREE.BoxGeometry(w, PLINTH_H, d).translate(0, PLINTH_H / 2, 0), MAT.structure);
    const housing = new THREE.Mesh(new THREE.BoxGeometry(w * 0.9, h, d * 0.45).translate(0, PLINTH_H + h / 2, HOUSING_Z), MAT.machine);
    const cabinet = new THREE.Mesh(new THREE.BoxGeometry(0.7, 1.8, 0.6).translate(-w / 2 - 0.5, 0.9, HOUSING_Z), MAT.structure);
    for (const m of [plinth, housing, cabinet]) {
      m.castShadow = m.receiveShadow = true;
      g.add(m);
    }
    bakeEdges(g); // static: baked once, one draw call per station

    const label = stage.label('', 'state-idle');
    label.position.set(0, PLINTH_H + h + 1.3, HOUSING_Z);
    g.add(label);
    root.add(g);
    return { def: s, group: g, label, state: null, ux: s.x - w / 2 + UNIT[0] / 2 };
  });

  // --- Conveyors + rollers (one InstancedMesh for every roller) -------------
  const frames = [];
  const rollerSpots = [];
  for (const b of layout.buffers) {
    const len = b.to - b.from;
    const cx = (b.from + b.to) / 2;
    frames.push(box(len, CONVEYOR_TOP - 0.08, 1.1, cx, (CONVEYOR_TOP - 0.08) / 2, LINE_Z));
    for (let x = b.from + 0.2; x < b.to - 0.1; x += 0.32) rollerSpots.push(x);
  }
  const conveyor = new THREE.Mesh(mergeStatic(frames), MAT.conveyor);
  conveyor.castShadow = conveyor.receiveShadow = true;
  root.add(conveyor);

  const rollers = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.06, 0.06, 1.0, 10).rotateX(Math.PI / 2), MAT.roller, rollerSpots.length);
  const m4 = new THREE.Matrix4();
  rollerSpots.forEach((x, i) => rollers.setMatrixAt(i, m4.makeTranslation(x, CONVEYOR_TOP - 0.04, LINE_Z)));
  rollers.computeBoundingSphere(); // static instances: keep frustum culling, with a correct sphere
  rollers.receiveShadow = true;
  root.add(notPickable(rollers));

  // --- Dynamic: units (pool) and andon lamps (3 per station) ----------------
  const maxUnits = layout.buffers.reduce((a, b) => a + b.cap + 6, 0) + layout.stations.length;
  const units = new InstancePool(new THREE.BoxGeometry(...UNIT), MAT.unit, maxUnits, { name: 'units' });
  root.add(notPickable(units.mesh));

  const lampColors = [COLORS.bad, COLORS.warn, COLORS.ok]; // top → bottom
  const lampFor = { down: 0, blocked: 1, run: 2, idle: -1 };
  const lamps = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.11, 0.11, 0.2, 12), MAT.lamp, stations.length * 3);
  lamps.userData.noTint = true;
  stations.forEach((st, i) => {
    const [w, h] = st.def.size;
    for (let k = 0; k < 3; k++) {
      lamps.setMatrixAt(i * 3 + k, m4.makeTranslation(st.def.x + w * 0.45 - 0.25, PLINTH_H + h + 0.75 - k * 0.24, HOUSING_Z));
    }
  });
  lamps.computeBoundingSphere();
  root.add(notPickable(lamps));
  const col = new THREE.Color();
  const dim = new THREE.Color(0x334155);
  const setLamps = (i, state) => {
    for (let k = 0; k < 3; k++) {
      col.setHex(lampColors[k]);
      if (lampFor[state] !== k) col.lerp(dim, 0.82);
      lamps.setColorAt(i * 3 + k, col);
    }
    lamps.instanceColor.needsUpdate = true;
  };
  stations.forEach((_, i) => setLamps(i, 'idle'));

  // --- Selection outline -------------------------------------------------------
  const selBox = new THREE.LineSegments(
    new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1)),
    new THREE.LineBasicMaterial({ color: 0x2563eb }),
  );
  selBox.visible = false;
  selBox.userData.isEdge = true;
  root.add(notPickable(selBox));

  const pickTargets = stations.map((s) => s.group);
  let selected = null;

  // --- Snapshot → scene ----------------------------------------------------------
  let last = null;
  function update(snap) {
    last = snap;
    units.begin();
    snap.stations.forEach((s, i) => {
      const st = stations[i];
      if (st.state !== s.state) {
        st.state = s.state;
        const meta = STATES[s.state];
        tinter.set(st.group, meta.tint);
        setLamps(i, s.state);
        st.label.element.className = `tag3d state-${s.state}`;
        st.label.element.innerHTML = `<span class="glyph" aria-hidden="true">${meta.glyph}</span>${s.name}<span class="sr-only"> · ${meta.label}</span>`;
      }
      if (s.hasUnit) {
        const w = st.def.size[0] - UNIT[0];
        units.push(st.ux + w * s.progress, PLINTH_H + UNIT[1] / 2, LINE_Z, 1, s.state === 'down' ? COLORS.bad : COLORS.unit);
      }
    });
    snap.buffers.forEach((b, i) => {
      const def = layout.buffers[i];
      for (let k = 0; k < b.wip; k++) {
        units.push(def.to - 0.5 - k * 0.85, CONVEYOR_TOP + UNIT[1] / 2, LINE_Z, 1, COLORS.unit);
      }
    });
    units.end();
    // Shadows follow the data rate (10 Hz), not the frame rate.
    stage.requestShadowUpdate();
  }

  function select(id) {
    selected = stations.find((s) => s.def.id === id) ?? null;
    selBox.visible = !!selected;
    if (selected) {
      const [w, h, d] = selected.def.size;
      selBox.scale.set(w + 0.4, PLINTH_H + h + 0.4, d + 0.4);
      selBox.position.set(selected.def.x, (PLINTH_H + h) / 2, selected.def.z);
    }
  }

  /** Map a raycast hit to a station id. */
  function stationFromHit(hit) {
    for (let o = hit?.object; o; o = o.parent) if (o.userData.stationId) return o.userData.stationId;
    return null;
  }

  return { root, update, select, stationFromHit, pickTargets, get last() { return last; }, edgeMaterial: EDGE_MATERIAL };
}
