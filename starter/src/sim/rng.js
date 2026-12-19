/**
 * Deterministic random numbers.
 *
 * - `mulberry32(seed)` – a tiny, fast PRNG for procedural layout/decoration.
 * - `stream(...keys)` – an independent PRNG whose seed is a hash of its keys,
 *   e.g. stream(seed, 'station', 3, replication). Each station draws from its
 *   own stream, so changing one station never shifts the random numbers any
 *   other station receives. That is what makes what-if comparisons fair
 *   (common random numbers).
 *
 * Stream state is a plain `{ s: number }` object, so a whole simulation state
 * can be copied with `structuredClone` and continue identically.
 */

/** FNV-1a over the keys, finished with a murmur3 mixer. Returns uint32. */
export function hashKeys(...keys) {
  let h = 0x811c9dc5;
  for (const k of keys) {
    const s = String(k);
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    h ^= 0xff; // key separator: ('ab','c') ≠ ('a','bc')
    h = Math.imul(h, 0x01000193);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/** Advance a `{ s }` state and return a float in [0, 1). */
export function next(r) {
  r.s = (r.s + 0x6d2b79f5) >>> 0;
  let t = r.s;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

export const stream = (...keys) => ({ s: hashKeys(...keys) });

/** Exponential variate with the given mean (time to failure, time to repair). */
export const exponential = (r, mean) => -Math.log(1 - next(r)) * mean;

/** Closure-style PRNG for one-off procedural generation. */
export function mulberry32(seed) {
  const r = { s: seed >>> 0 };
  return () => next(r);
}
