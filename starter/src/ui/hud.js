import { STATES, css } from '../scene/palette.js';
import { SCENARIOS } from '../sim/whatif.js';

const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const pct = (v) => `${(v * 100).toFixed(0)}%`;
const clock = (t) => {
  const d = Math.floor(t / 1440) + 1;
  const m = Math.floor(t % 1440);
  return `Day ${d} · ${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
};

const METRICS = [
  { k: 'throughputPerHour', label: 'Throughput', unit: '/h', fmt: (v) => v.toFixed(1), better: 1 },
  { k: 'wip', label: 'WIP', unit: 'units', fmt: (v) => v.toFixed(1), better: -1 },
  { k: 'leadTimeMin', label: 'Lead time', unit: 'min', fmt: (v) => v.toFixed(0), better: -1 },
  { k: 'oee', label: 'Line OEE', unit: '', fmt: pct, better: 1 },
];

/**
 * The 2D dashboard. It only reads snapshots and calls the `actions` it is
 * given, so it works with or without the 3D view (WebGL fallback).
 *
 * @param {HTMLElement} el
 * @param {{ onSelect(id: string|null): void, onFly(id: string): void, onPause(): void,
 *           onSpeed(v: number): void, onLowPower(): void, onResetView(): void,
 *           onEvaluate(id: string): any, onApply(id: string|null): void,
 *           history: import('../sim/history.js').History, isLowPower(): boolean }} actions
 */
export function createHud(el, actions) {
  el.innerHTML = `
    <header class="hud-head">
      <h1>Line twin <small>three.js starter</small></h1>
      <p class="clock" data-clock></p>
    </header>
    <div class="row" role="toolbar" aria-label="Simulation controls">
      <button type="button" data-a="pause" aria-keyshortcuts="Space"></button>
      <label class="speed">Speed <select data-a="speed" aria-label="Simulation speed">
        ${[2, 6, 20, 60].map((v) => `<option value="${v}">${v} min/s</option>`).join('')}
      </select></label>
      <button type="button" data-a="lowpower" aria-keyshortcuts="L" aria-pressed="false">Low power</button>
      <button type="button" data-a="reset" aria-keyshortcuts="R" data-3d>Reset view</button>
    </div>
    <section aria-labelledby="h-kpi"><h2 id="h-kpi">Last shift</h2>
      <div class="kpis">${METRICS.map((m) => `<div class="kpi"><span>${m.label}</span><b data-kpi="${m.k}">–</b><i>${m.unit}</i></div>`).join('')}</div>
    </section>
    <section aria-labelledby="h-st"><h2 id="h-st">Stations</h2>
      <ul class="stations" data-stations></ul>
      <canvas class="timeline" data-timeline height="110" role="img" aria-label="Station state timeline, last 8 hours"></canvas>
      <p class="legend">${Object.entries(STATES).map(([k, s]) => `<span class="state-${k}"><span class="glyph" aria-hidden="true">${s.glyph}</span>${s.label}</span>`).join('')}</p>
    </section>
    <section aria-labelledby="h-wi"><h2 id="h-wi">What-if <kbd>W</kbd></h2>
      <div class="wi-menu" role="group" aria-label="What-if scenarios">
        ${Object.entries(SCENARIOS).map(([id, s]) => `<button type="button" data-wi="${id}">${esc(s.title)}</button>`).join('')}
      </div>
      <div class="wi-result" data-wi-result hidden></div>
    </section>
    <section aria-labelledby="h-an"><h2 id="h-an">Andon</h2><ul class="andon" data-andon aria-label="Latest events"></ul></section>`;

  const $ = (s) => el.querySelector(s);
  const pauseBtn = $('[data-a="pause"]');
  const lpBtn = $('[data-a="lowpower"]');
  const stList = $('[data-stations]');
  const result = $('[data-wi-result]');
  const canvas = $('[data-timeline]');
  let selected = null;
  let lastSnap = null;
  let builtStations = false;
  let lastSpeed = null;
  let lastEventsKey = '';

  pauseBtn.addEventListener('click', actions.onPause);
  $('[data-a="speed"]').addEventListener('change', (e) => actions.onSpeed(Number(e.target.value)));
  lpBtn.addEventListener('click', actions.onLowPower);
  $('[data-a="reset"]').addEventListener('click', actions.onResetView);
  stList.addEventListener('click', (e) => {
    const b = e.target.closest('[data-st]');
    if (!b) return;
    actions.onSelect(b.dataset.st);
    actions.onFly(b.dataset.st);
  });

  el.querySelectorAll('[data-wi]').forEach((b) =>
    b.addEventListener('click', () => {
      result.hidden = false;
      result.innerHTML = `<p class="muted">Running ${6} paired replications…</p>`;
      // Yield a frame so the message paints before the synchronous run.
      requestAnimationFrame(() => setTimeout(() => showResult(actions.onEvaluate(b.dataset.wi)), 0));
    }),
  );

  function showResult(r) {
    const days = r.horizonMin / 480;
    result.innerHTML = `
      <h3>${esc(r.title)}</h3>
      <p class="muted">${r.reps} replications × ${days} shifts, same random numbers for both sides.</p>
      <table><thead><tr><th scope="col">KPI</th><th scope="col">Baseline</th><th scope="col">Scenario</th><th scope="col">Δ</th></tr></thead>
      <tbody>${METRICS.map((m) => {
        const d = r.delta[m.k];
        const good = Math.abs(d) < 1e-9 ? '' : d * m.better > 0 ? 'good' : 'bad';
        const sign = d > 0 ? '+' : d < 0 ? '−' : '';
        return `<tr><th scope="row">${m.label}</th><td>${m.fmt(r.baseline[m.k])}</td><td>${m.fmt(r.scenario[m.k])}</td>
          <td class="${good}">${sign}${m.fmt(Math.abs(d))}</td></tr>`;
      }).join('')}</tbody></table>
      <div class="row"><button type="button" data-apply="${r.id}">Apply to live twin</button>
      <button type="button" data-apply="">Back to baseline</button></div>`;
    result.querySelectorAll('[data-apply]').forEach((b) => b.addEventListener('click', () => actions.onApply(b.dataset.apply || null)));
    result.querySelector('h3').setAttribute('tabindex', '-1');
    result.querySelector('h3').focus();
  }

  function buildStations(snap) {
    stList.innerHTML = snap.stations.map((s) => `
      <li><button type="button" data-st="${s.id}" aria-pressed="false">
        <span class="glyph" aria-hidden="true"></span><span class="nm">${esc(s.name)}</span>
        <span class="st"></span><span class="bar"><i></i></span><span class="ut"></span>
      </button></li>`).join('');
    builtStations = true;
  }

  function drawTimeline(snap) {
    const ctx = canvas.getContext('2d');
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const w = canvas.clientWidth;
    const h = 110;
    if (canvas.width !== Math.round(w * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = h * dpr; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const span = actions.history.windowMin;
    const from = Math.max(0, snap.t - span);
    const rowH = h / snap.stations.length;
    snap.stations.forEach((s, i) => {
      for (const seg of actions.history.segments(i, from, snap.t)) {
        ctx.fillStyle = css(STATES[seg.state].color);
        const x0 = ((seg.from - from) / span) * w;
        const x1 = ((seg.to - from) / span) * w;
        ctx.fillRect(x0, i * rowH + 2, Math.max(1, x1 - x0), rowH - 4);
      }
    });
  }

  function update(snap) {
    lastSnap = snap;
    if (!builtStations) buildStations(snap);
    $('[data-clock]').textContent = `${clock(snap.t)}${snap.scenario ? ` · scenario: ${SCENARIOS[snap.scenario].title}` : ''}`;
    pauseBtn.textContent = snap.paused ? 'Resume' : 'Pause';
    if (snap.speed !== lastSpeed) $('[data-a="speed"]').value = String((lastSpeed = snap.speed));
    lpBtn.setAttribute('aria-pressed', String(actions.isLowPower()));
    for (const m of METRICS) $(`[data-kpi="${m.k}"]`).textContent = m.fmt(snap.kpi[m.k]);

    snap.stations.forEach((s) => {
      const b = stList.querySelector(`[data-st="${s.id}"]`);
      const meta = STATES[s.state];
      b.className = `state-${s.state}`;
      b.setAttribute('aria-pressed', String(selected === s.id));
      b.querySelector('.glyph').textContent = meta.glyph;
      b.querySelector('.st').textContent = meta.label;
      b.querySelector('.bar i').style.width = pct(s.utilization);
      b.querySelector('.ut').textContent = pct(s.utilization);
      b.title = `Cycle ${s.cycleMin.toFixed(1)} min · MTBF ${s.mtbfMin.toFixed(0)} min · MTTR ${s.mttrMin.toFixed(0)} min`;
    });

    const eventsKey = snap.events.map((e) => e.t).join(',');
    if (eventsKey !== lastEventsKey) {
      lastEventsKey = eventsKey;
      $('[data-andon]').innerHTML = snap.events.map((e) =>
        `<li class="lv-${e.level}"><time>${clock(e.t).split(' · ')[1]}</time> ${esc(e.text)}</li>`).join('') || '<li class="muted">No events yet</li>';
    }
    drawTimeline(snap);
  }

  return {
    update,
    setSelected(id) {
      selected = id;
      if (lastSnap) update(lastSnap);
    },
    /** Re-render with the last snapshot (e.g. after a UI-only change while paused). */
    refresh() {
      if (lastSnap) update(lastSnap);
    },
    focusWhatIf: () => el.querySelector('[data-wi]')?.focus(),
    disable3dControls() {
      el.querySelectorAll('[data-3d]').forEach((b) => { b.disabled = true; b.title = 'Needs WebGL 2'; });
    },
  };
}
