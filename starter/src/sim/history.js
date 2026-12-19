/**
 * State history stored as run-length tracks: one `[tStart, state]` entry per
 * CHANGE, not per tick. A rolling window keeps memory bounded. Enough to draw
 * a Gantt/timeline or compute availability for any recent interval.
 */
export class History {
  constructor(n, windowMin = 8 * 60) {
    this.windowMin = windowMin;
    /** @type {[number, string][][]} */
    this.tracks = Array.from({ length: n }, () => []);
  }

  record(t, i, state) {
    const tr = this.tracks[i];
    if (tr.length && tr[tr.length - 1][1] === state) return;
    tr.push([t, state]);
  }

  /** Drop entries that ended before `t - windowMin` (keep the one still open at the cut). */
  trim(t) {
    const cut = t - this.windowMin;
    for (const tr of this.tracks) {
      let k = 0;
      while (k + 1 < tr.length && tr[k + 1][0] <= cut) k++;
      if (k) tr.splice(0, k);
    }
  }

  /** Segments `{ from, to, state }` for track `i`, clipped to `[from, now]`. */
  segments(i, from, now) {
    const tr = this.tracks[i];
    const out = [];
    for (let k = 0; k < tr.length; k++) {
      const a = Math.max(tr[k][0], from);
      const b = k + 1 < tr.length ? tr[k + 1][0] : now;
      if (b > a) out.push({ from: a, to: b, state: tr[k][1] });
    }
    return out;
  }

  snapshot() {
    return structuredClone(this.tracks);
  }

  restore(tracks) {
    this.tracks = structuredClone(tracks);
  }
}
