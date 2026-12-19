/**
 * The plant as DATA. Geometry, simulation parameters and camera views all come
 * from here, so a new line is a new layout file, not new code.
 * Units: metres for space, minutes for time.
 */
const SPACING = 7.5;

const stations = [
  { id: 'cut', name: 'Laser cut', cycleMin: 4.0, mtbfMin: 300, mttrMin: 12, size: [3.2, 2.2, 3.0] },
  { id: 'weld', name: 'Robot weld', cycleMin: 4.6, mtbfMin: 180, mttrMin: 22, size: [3.6, 2.8, 3.4] },
  { id: 'paint', name: 'Paint', cycleMin: 4.2, mtbfMin: 260, mttrMin: 15, size: [4.2, 3.2, 3.6] },
  { id: 'asm', name: 'Assembly', cycleMin: 4.4, mtbfMin: 240, mttrMin: 10, size: [3.4, 2.4, 3.2] },
  { id: 'test', name: 'End-of-line test', cycleMin: 3.8, mtbfMin: 420, mttrMin: 8, size: [3.0, 2.6, 2.8] },
].map((s, i, all) => ({ ...s, x: (i - (all.length - 1) / 2) * SPACING, z: 0 }));

const buffers = stations.slice(0, -1).map((s, i) => ({
  id: `b${i + 1}${i + 2}`,
  cap: 4,
  from: s.x + s.size[0] / 2,
  to: stations[i + 1].x - stations[i + 1].size[0] / 2,
}));

const cameras = {
  overview: { pos: [2, 24, 40], target: [0, 0, 1] },
  ...Object.fromEntries(stations.map((s) => [s.id, { pos: [s.x + 7, 7, 10], target: [s.x, 1.2, 0] }])),
};

export const LAYOUT = {
  floor: { w: SPACING * stations.length + 8, d: 22 },
  stations,
  buffers,
  cameras,
};

/** Only what the simulation needs (no geometry). */
export const lineParams = (layout = LAYOUT) => ({
  stations: layout.stations.map(({ id, name, cycleMin, mtbfMin, mttrMin }) => ({ id, name, cycleMin, mtbfMin, mttrMin })),
  buffers: layout.buffers.map(({ id, cap }) => ({ id, cap })),
});
