/**
 * One semantic palette shared by the 3D scene and the HTML UI.
 * Change a colour here and both follow.
 */
export const COLORS = {
  ink: 0x0f172a,
  floor: 0xe2e8f0,
  aisle: 0xcbd5e1,
  structure: 0x94a3b8,
  machine: 0xf2c94c,
  conveyor: 0x475569,
  roller: 0xcbd5e1,
  unit: 0x2563eb,
  ok: 0x16a34a,
  warn: 0xf59e0b,
  bad: 0xdc2626,
  idle: 0x94a3b8,
};

/**
 * Machine states. Each has a colour AND a distinct glyph, so the state is
 * readable without colour vision (and in greyscale print).
 */
export const STATES = {
  run: { label: 'Running', color: COLORS.ok, glyph: '▶', tint: null },
  idle: { label: 'Starved', color: COLORS.idle, glyph: '❚❚', tint: COLORS.idle },
  blocked: { label: 'Blocked', color: COLORS.warn, glyph: '■', tint: COLORS.warn },
  down: { label: 'Down', color: COLORS.bad, glyph: '✕', tint: COLORS.bad },
};

export const css = (hex) => `#${hex.toString(16).padStart(6, '0')}`;

/** Expose the palette as CSS custom properties (--c-ok, --c-bad, …). */
export function applyPaletteToCss(root = document.documentElement) {
  for (const [k, v] of Object.entries(COLORS)) root.style.setProperty(`--c-${k}`, css(v));
}
