// Small SVG/HTML chart builders for the dashboard. They return markup plus the scale
// information the page needs for hover; colours of text stay in text tokens (CSS).

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export function niceMax(v, steps = 4) {
  if (!(v > 0)) return { max: 1, step: 1 };
  const raw = v / steps;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw);
  return { max: Math.ceil(v / step) * step, step };
}

// ---------- tyre strategy (HTML, scales with its container) ----------
export const COMPOUND_LETTER = { SOFT: 'S', MEDIUM: 'M', HARD: 'H', INTERMEDIATE: 'I', WET: 'W' };

// rows: [{ num, pos, tla, color, out, fav, ranges: [{ compound, fresh, from, to }] }]
// `over`: a race that has been run. `percent`: the axis in percent of it. `bands`: [{ from, to, label }] in laps.
export function strategyChart(rows, { totalLaps, currentLap, over = false, percent = false, bands = [], legend: withLegend = true }) {
  const maxLap = Math.max(totalLaps || 0, currentLap || 0, ...rows.flatMap((r) => r.ranges.map((x) => x.to)), 1);
  const pct = (lap) => `${((lap / maxLap) * 100).toFixed(3)}%`;
  const step = maxLap > 50 ? 10 : 5;
  const ticks = [];
  for (let l = 0; l <= maxLap; l += step) ticks.push(l);
  if (percent) ticks.splice(0, ticks.length, ...[0, 25, 50, 75, 100].map((p) => (p / 100) * maxLap));
  const shade = bands.map((b) => `<i class="st-band" style="left:${pct(b.from)};width:${pct(b.to - b.from)}" title="${esc(b.label)}"></i>`).join('');
  const axis = `<div class="st-axis"><span class="st-lbl"></span><div class="st-track">${ticks.map((l) => `<span class="st-tick" style="left:${pct(l)}">${percent ? `${Math.round((l / maxLap) * 100)}%` : l}</span>`).join('')}</div></div>`;
  const now = currentLap ? `<span class="st-now" style="left:${pct(currentLap)}"></span>` : '';
  const body = rows.map((r) => {
    const last = r.ranges.length - 1;
    return `<div class="st-row${r.out ? ' out' : ''}${r.fav ? ' fav' : ''}">
      <span class="st-lbl"><span class="st-pos">${esc(r.pos || '')}</span><span class="bar" style="background:${esc(r.color)}"></span><b>${esc(r.tla)}</b></span>
      <div class="st-track">${shade}${now}${r.ranges.map((x, i) => {
        const laps = x.to - x.from;
        const letter = COMPOUND_LETTER[x.compound] || '?';
        const live = i === last && !r.out && !over;
        const tip = `${r.tla} · stint ${i + 1}: ${x.compound.toLowerCase()}${x.fresh ? '' : ' (used set)'} · laps ${x.from + 1}–${x.to}${live ? ' so far' : ''} (${laps} lap${laps === 1 ? '' : 's'})${x.stop ? ` · then a ${x.stop} stop` : ''}`;
        return `<span class="st-stint c-${esc(x.compound)}${x.fresh ? '' : ' used'}${live ? ' live' : ''}" style="left:${pct(x.from)};width:calc(${pct(laps)} - 2px)" data-tip="${esc(tip)}"><span>${laps >= Math.max(4, maxLap / 9) ? `${letter} ${laps}` : laps >= Math.max(2, maxLap / 16) ? letter : ''}</span></span>`;
      }).join('')}</div>
    </div>`;
  }).join('');
  const legend = `<div class="legend">${['SOFT', 'MEDIUM', 'HARD', 'INTERMEDIATE', 'WET'].map((c) =>
    `<span class="lg"><span class="lg-sw c-${c}"></span>${c[0]}${c.slice(1).toLowerCase()}</span>`).join('')}<span class="lg"><span class="lg-sw used-sw"></span>Faded: used set</span></div>`;
  return `${withLegend ? legend : ''}<div class="strategy">${axis}${body}</div>`;
}

// ---------- race trace (SVG sized to the container width) ----------
// series: [{ num, tla, color, dashed, emphasis, points: [[lap, gapSeconds|null], ...] }]
// bands: [{ from, to, label }]
export function raceTrace(series, { width, height, maxLap, bands = [], endLabels = true }) {
  const pad = { l: 50, r: endLabels ? 44 : 12, t: 16, b: 24 };
  const W = Math.max(260, Math.round(width));
  const H = height;
  let gmax = 0;
  for (const s of series) for (const [, g] of s.points) if (g != null && g > gmax) gmax = g;
  const { max, step } = niceMax(Math.max(gmax, 2));
  const lapMax = Math.max(maxLap, 2);
  const x = (lap) => pad.l + ((lap - 1) / (lapMax - 1)) * (W - pad.l - pad.r);
  const y = (g) => pad.t + (g / max) * (H - pad.t - pad.b);
  const parts = [];

  let lastLbl = -Infinity;
  for (const b of bands) {
    const x0 = x(Math.max(1, b.from)), x1 = x(Math.min(lapMax, Math.max(b.to, b.from + 0.6)));
    parts.push(`<rect class="rt-band b-${esc(b.kind)}" x="${x0.toFixed(1)}" y="${pad.t}" width="${Math.max(2, x1 - x0).toFixed(1)}" height="${H - pad.t - pad.b}"/>`);
    const lx = (x0 + x1) / 2;
    if (lx - lastLbl < 28) continue; // labels would overlap; the shading still shows
    lastLbl = lx;
    parts.push(`<text class="rt-band-lbl" x="${lx.toFixed(1)}" y="${pad.t - 4}">${esc(b.label)}</text>`);
  }
  for (let g = 0; g <= max + 1e-9; g += step) {
    const yy = y(g).toFixed(1);
    parts.push(`<line class="rt-grid" x1="${pad.l}" x2="${W - pad.r}" y1="${yy}" y2="${yy}"/>`);
    parts.push(`<text class="rt-ylbl" x="${pad.l - 6}" y="${yy}">${g === 0 ? 'Leader' : `+${+g.toFixed(1)}s`}</text>`);
  }
  const lstep = lapMax > 60 ? 10 : lapMax > 25 ? 5 : lapMax > 10 ? 2 : 1;
  for (let l = 1; l <= lapMax; l += 1) {
    if (l !== 1 && l % lstep !== 0) continue;
    parts.push(`<text class="rt-xlbl" x="${x(l).toFixed(1)}" y="${H - 6}">${l}</text>`);
  }

  const ordered = [...series].sort((a, b) => (a.emphasis || 0) - (b.emphasis || 0));
  const ends = [];
  for (const s of ordered) {
    let d = '';
    let pen = false;
    let lastPt = null;
    for (const [lap, g] of s.points) {
      if (g == null) { pen = false; continue; }
      d += `${pen ? 'L' : 'M'}${x(lap).toFixed(1)},${y(g).toFixed(1)}`;
      pen = true;
      lastPt = [lap, g];
    }
    if (!d) continue;
    const cls = `rt-line${s.dashed ? ' dashed' : ''}${s.emphasis > 0 ? ' em' : ''}${s.emphasis < 0 ? ' dim' : ''}`;
    parts.push(`<path class="rt-halo${s.emphasis < 0 ? ' dim' : ''}" d="${d}"/><path class="${cls}" d="${d}" style="stroke:${esc(s.color)}"/>`);
    if (lastPt && s.points.length === 1) parts.push(`<circle class="rt-dot" cx="${x(lastPt[0])}" cy="${y(lastPt[1])}" r="3" style="fill:${esc(s.color)}"/>`);
    if (lastPt && s.emphasis >= 0) ends.push({ x: x(lastPt[0]), y: y(lastPt[1]), s });
  }
  if (endLabels) {
    ends.sort((a, b) => a.y - b.y);
    const gap = 12;
    for (let i = 1; i < ends.length; i++) if (ends[i].y < ends[i - 1].y + gap) ends[i].y = ends[i - 1].y + gap;
    const bottom = H - pad.b;
    for (let i = ends.length - 1; i >= 0; i--) {
      const lim = i === ends.length - 1 ? bottom : ends[i + 1].y - gap;
      if (ends[i].y > lim) ends[i].y = lim;
    }
    for (const e of ends) {
      parts.push(`<text class="rt-end${e.s.emphasis > 0 ? ' em' : ''}" x="${W - pad.r + 6}" y="${e.y.toFixed(1)}"><tspan style="fill:${esc(e.s.color)}">▪</tspan> ${esc(e.s.tla)}</text>`);
    }
  }
  parts.push(`<line class="rt-cross" x1="0" x2="0" y1="${pad.t}" y2="${H - pad.b}" visibility="hidden"/>`);
  const svg = `<svg class="trace" data-chart="trace" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Race trace: each driver's gap to the leader by lap">${parts.join('')}</svg>`;
  return { svg, scale: { padL: pad.l, padR: pad.r, W, lapMax, x } };
}

// ---------- lap chart: every driver's position lap by lap ----------
// series: [{ num, tla, color, dashed, emphasis, points: [[lap, position], ...] }]; lap 0 is the grid.
export function positionChart(series, { width, height, maxLap, rows, bands = [] }) {
  const pad = { l: 34, r: 44, t: 16, b: 24 };
  const W = Math.max(260, Math.round(width));
  const H = height;
  const lapMax = Math.max(maxLap, 2);
  const n = Math.max(rows, 2);
  const x = (lap) => pad.l + (lap / lapMax) * (W - pad.l - pad.r);
  const y = (pos) => pad.t + ((pos - 1) / (n - 1)) * (H - pad.t - pad.b);
  const parts = [];
  let lastLbl = -Infinity;
  for (const b of bands) {
    const x0 = x(Math.max(0, b.from)), x1 = x(Math.min(lapMax, Math.max(b.to, b.from + 0.6)));
    parts.push(`<rect class="rt-band b-${esc(b.kind)}" x="${x0.toFixed(1)}" y="${pad.t - 6}" width="${Math.max(2, x1 - x0).toFixed(1)}" height="${H - pad.t - pad.b + 12}"/>`);
    const lx = (x0 + x1) / 2;
    if (lx - lastLbl < 28) continue;
    lastLbl = lx;
    parts.push(`<text class="rt-band-lbl" x="${lx.toFixed(1)}" y="${pad.t - 8}">${esc(b.label)}</text>`);
  }
  const pstep = H / n < 13 ? 2 : 1; // every position, or every other one when it's cramped
  for (let p = 1; p <= n; p++) {
    const yy = y(p).toFixed(1);
    parts.push(`<line class="rt-grid pc-grid" x1="${pad.l}" x2="${W - pad.r}" y1="${yy}" y2="${yy}"/>`);
    if (p === 1 || p % pstep === 0) parts.push(`<text class="rt-ylbl" x="${pad.l - 6}" y="${yy}">P${p}</text>`);
  }
  const lstep = lapMax > 60 ? 10 : lapMax > 25 ? 5 : lapMax > 10 ? 2 : 1;
  parts.push(`<text class="rt-xlbl" x="${x(0).toFixed(1)}" y="${H - 6}">Grid</text>`);
  for (let l = lstep; l <= lapMax; l += lstep) {
    if (x(l) - x(0) < 30) continue; // room for "Grid"
    parts.push(`<text class="rt-xlbl" x="${x(l).toFixed(1)}" y="${H - 6}">${l}</text>`);
  }
  const ordered = [...series].sort((a, b) => (a.emphasis || 0) - (b.emphasis || 0));
  const ends = [];
  for (const s of ordered) {
    let d = '', last = null;
    for (const [lap, pos] of s.points) {
      if (!pos) continue;
      d += `${d ? 'L' : 'M'}${x(lap).toFixed(1)},${y(pos).toFixed(1)}`;
      last = [lap, pos];
    }
    if (!d) continue;
    const cls = `rt-line${s.dashed ? ' dashed' : ''}${s.emphasis > 0 ? ' em' : ''}${s.emphasis < 0 ? ' dim' : ''}`;
    parts.push(`<path class="rt-halo${s.emphasis < 0 ? ' dim' : ''}" d="${d}"/><path class="${cls}" d="${d}" style="stroke:${esc(s.color)}"/>`);
    if (s.points.length === 1 || s.out) parts.push(`<circle class="rt-dot" cx="${x(last[0]).toFixed(1)}" cy="${y(last[1]).toFixed(1)}" r="3" style="fill:${esc(s.color)}"/>`);
    if (s.emphasis >= 0) ends.push({ x: x(last[0]), y: y(last[1]), s });
  }
  // Labels down the right edge never overlap: spread them out like the race trace does.
  const right = ends.filter((e) => !e.s.out).sort((a, b) => a.y - b.y);
  const gap = Math.min(12, (H - pad.t - pad.b) / Math.max(1, right.length - 1));
  for (let i = 1; i < right.length; i++) if (right[i].y < right[i - 1].y + gap) right[i].y = right[i - 1].y + gap;
  for (let i = right.length - 1; i >= 0; i--) {
    const lim = i === right.length - 1 ? H - pad.b : right[i + 1].y - gap;
    if (right[i].y > lim) right[i].y = lim;
  }
  for (const e of ends) {
    parts.push(`<text class="rt-end${e.s.emphasis > 0 ? ' em' : ''}${e.s.out ? ' out' : ''}" x="${(e.s.out ? e.x + 6 : W - pad.r + 6).toFixed(1)}" y="${e.y.toFixed(1)}">${e.s.out ? '' : `<tspan style="fill:${esc(e.s.color)}">▪</tspan> `}${esc(e.s.tla)}</text>`);
  }
  parts.push(`<line class="rt-cross" x1="0" x2="0" y1="${pad.t}" y2="${H - pad.b}" visibility="hidden"/>`);
  const svg = `<svg class="trace" data-chart="positions" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Lap chart: each driver's position by lap">${parts.join('')}</svg>`;
  return { svg, scale: { padL: pad.l, padR: pad.r, W, lapMax, lapMin: 0, x } };
}

// ---------- tiny line for weather trends ----------
export function sparkline(values, w = 64, h = 18) {
  const v = values.filter((n) => Number.isFinite(n));
  if (v.length < 2) return '';
  const lo = Math.min(...v), hi = Math.max(...v);
  const span = hi - lo || 1;
  const d = v.map((n, i) => `${i ? 'L' : 'M'}${((i / (v.length - 1)) * (w - 2) + 1).toFixed(1)},${(h - 2 - ((n - lo) / span) * (h - 4)).toFixed(1)}`).join('');
  return `<svg class="spark" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" aria-hidden="true"><path d="${d}"/></svg>`;
}

// ---------- telemetry trace: speed line + throttle and brake strips, last `span` seconds ----------
// samples: [{ t (ms), v, thr, brk }]
// Speeds in `samples` are already in the unit to show; `max` and `ticks` follow that unit.
export function teleTrace(samples, { width, span = 30, max = 360, ticks = [100, 200, 300] }) {
  const W = Math.max(240, Math.round(width));
  const H = 118, padL = 34, padR = 8, top = 6, lineH = 70, stripH = 9;
  if (!samples.length) return '';
  const tEnd = samples[samples.length - 1].t;
  const x = (t) => padL + (1 - (tEnd - t) / (span * 1000)) * (W - padL - padR);
  const y = (v) => top + lineH - (Math.min(max, v) / max) * lineH;
  const vis = samples.filter((s) => tEnd - s.t <= span * 1000);
  const parts = [];
  for (const v of ticks) {
    parts.push(`<line class="rt-grid" x1="${padL}" x2="${W - padR}" y1="${y(v)}" y2="${y(v)}"/><text class="rt-ylbl" x="${padL - 5}" y="${y(v)}">${v}</text>`);
  }
  parts.push(`<path class="tt-speed" d="${vis.map((s, i) => `${i ? 'L' : 'M'}${x(s.t).toFixed(1)},${y(s.v).toFixed(1)}`).join('')}"/>`);
  const strip = (row, key, cls, label) => {
    const yy = top + lineH + 8 + row * (stripH + 5);
    parts.push(`<text class="rt-ylbl" x="${padL - 5}" y="${yy + stripH / 2}">${label}</text>`);
    parts.push(`<rect class="tt-strip-bg" x="${padL}" y="${yy}" width="${W - padL - padR}" height="${stripH}" rx="2"/>`);
    for (let i = 0; i < vis.length; i++) {
      const s = vis[i];
      const val = key === 'brk' ? (s.brk > 0 ? 100 : 0) : s.thr;
      if (!val) continue;
      const x0 = x(s.t), x1 = i + 1 < vis.length ? x(vis[i + 1].t) : W - padR;
      parts.push(`<rect class="${cls}" x="${x0.toFixed(1)}" y="${yy}" width="${Math.max(1, x1 - x0).toFixed(1)}" height="${stripH}" opacity="${(0.25 + 0.75 * val / 100).toFixed(2)}"/>`);
    }
  };
  strip(0, 'thr', 'tt-thr', 'Thr');
  strip(1, 'brk', 'tt-brk', 'Brk');
  return `<svg class="tele-trace" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Speed, throttle and brake over the last ${span} seconds">${parts.join('')}</svg>`;
}

// ---------- generic lap chart: one value per lap per series (lap times, gaps) ----------
// series: [{ label, color, dashed (or dash: a pattern), rings: laps to mark, points: [[lap, value], ...] }]
// Values outside yMin..yMax are drawn as open markers on the edge, so outliers (pit laps,
// safety car laps, timing glitches) don't squash the rest of the chart.
export function lapChart(series, { id, width, height, maxLap, yMin, yMax, yFmt = (v, digits) => v.toFixed(digits), zero = false, label = '' }) {
  const pad = { l: 58, r: 12, t: 10, b: 24 };
  const W = Math.max(260, Math.round(width));
  const H = height;
  const lapMax = Math.max(maxLap, 2);
  const span = yMax - yMin || 1;
  const raw = span / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((x) => x >= raw);
  const lo = Math.floor(yMin / step) * step, hi = Math.ceil(yMax / step) * step;
  const x = (lap) => pad.l + ((lap - 1) / (lapMax - 1)) * (W - pad.l - pad.r);
  const y = (v) => pad.t + (1 - (Math.max(lo, Math.min(v, hi)) - lo) / (hi - lo || 1)) * (H - pad.t - pad.b);
  const parts = [];
  for (let v = lo; v <= hi + 1e-9; v += step) {
    const yy = y(v).toFixed(1);
    parts.push(`<line class="rt-grid${zero && Math.abs(v) < 1e-9 ? ' zero' : ''}" x1="${pad.l}" x2="${W - pad.r}" y1="${yy}" y2="${yy}"/>`);
    parts.push(`<text class="rt-ylbl" x="${pad.l - 6}" y="${yy}">${esc(yFmt(v, stepDigits(step)))}</text>`);
  }
  const lstep = lapMax > 60 ? 10 : lapMax > 25 ? 5 : lapMax > 10 ? 2 : 1;
  for (let l = 1; l <= lapMax; l++) if (l === 1 || l % lstep === 0) parts.push(`<text class="rt-xlbl" x="${x(l).toFixed(1)}" y="${H - 6}">${l}</text>`);
  for (const s of series) {
    // Runs of back-to-back laps, each drawn as one smooth curve.
    const runs = [];
    let run = null, prevLap = null;
    const marks = [];
    for (const [lap, v] of s.points) {
      if (v == null || !Number.isFinite(v)) { run = null; continue; }
      if (prevLap != null && lap !== prevLap + 1) run = null; // only join laps that follow each other
      prevLap = lap;
      if (v > hi || v < lo) { // out of range: open marker on the edge, line broken
        marks.push(`<circle class="lc-clip" cx="${x(lap).toFixed(1)}" cy="${y(v > hi ? hi : lo).toFixed(1)}" r="3" style="stroke:${esc(s.color)}"/>`);
        run = null;
        continue;
      }
      if (!run) runs.push((run = []));
      run.push([x(lap), y(v)]);
      marks.push(s.dash // the second car in a colour is hollow, where no line shows its dash
        ? `<circle class="lc-clip" cx="${x(lap).toFixed(1)}" cy="${y(v).toFixed(1)}" r="2.5" style="stroke:${esc(s.color)}"/>`
        : `<circle class="lc-dot" cx="${x(lap).toFixed(1)}" cy="${y(v).toFixed(1)}" r="${'dash' in s ? 3 : 2.5}" style="fill:${esc(s.color)}"/>`);
    }
    const d = runs.map(smoothPath).join('');
    if (d) parts.push(`<path class="rt-halo" d="${d}"/><path class="rt-line${s.dashed ? ' dashed' : ''}" d="${d}" style="stroke:${esc(s.color)}"${s.dash ? ` stroke-dasharray="${esc(s.dash)}"` : ''}/>`);
    parts.push(marks.join(''));
    for (const ring of s.points.filter((p) => p[1] != null && s.rings?.includes(p[0]))) parts.push(`<circle class="lc-ring" cx="${x(ring[0]).toFixed(1)}" cy="${y(ring[1]).toFixed(1)}" r="6" style="stroke:${esc(s.color)}"/>`);
  }
  parts.push(`<line class="rt-cross" x1="0" x2="0" y1="${pad.t}" y2="${H - pad.b}" visibility="hidden"/>`);
  const svg = `<svg class="trace lapchart" data-chart="${esc(id)}" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(label)}">${parts.join('')}</svg>`;
  return { svg, scale: { padL: pad.l, padR: pad.r, W, lapMax, x } };
}

// A smooth curve through every point (monotone cubic, Fritsch-Carlson): it passes exactly
// through each value and never overshoots, so a bend can't suggest a lap that didn't happen.
export function smoothPath(pts) {
  const n = pts.length;
  if (!n) return '';
  const f = (v) => v.toFixed(1);
  if (n < 3) return pts.map(([px, py], i) => `${i ? 'L' : 'M'}${f(px)},${f(py)}`).join('');
  const dx = [], slope = [];
  for (let i = 0; i < n - 1; i++) {
    dx.push(pts[i + 1][0] - pts[i][0]);
    slope.push((pts[i + 1][1] - pts[i][1]) / (dx[i] || 1));
  }
  const m = [slope[0]];
  for (let i = 1; i < n - 1; i++) m.push(slope[i - 1] * slope[i] <= 0 ? 0 : (slope[i - 1] + slope[i]) / 2);
  m.push(slope[n - 2]);
  for (let i = 0; i < n - 1; i++) {
    if (slope[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
    const a = m[i] / slope[i], b = m[i + 1] / slope[i];
    const h = a * a + b * b;
    if (h > 9) { const t = 3 / Math.sqrt(h); m[i] = t * a * slope[i]; m[i + 1] = t * b * slope[i]; }
  }
  let d = `M${f(pts[0][0])},${f(pts[0][1])}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i] / 3;
    d += `C${f(pts[i][0] + h)},${f(pts[i][1] + m[i] * h)} ${f(pts[i + 1][0] - h)},${f(pts[i + 1][1] - m[i + 1] * h)} ${f(pts[i + 1][0])},${f(pts[i + 1][1])}`;
  }
  return d;
}

// ---------- shared by the Compare, Strategy and History views ----------
// Put `html` in a node only when `key` says it changed, and never under an open drop-down.
// What a number is and where it's from: one set of labels for every view.
const KINDS = { measured: 'F1 sent it', derived: 'Worked out from what F1 sent', estimate: 'What a model makes of it, with assumptions' };
const SOURCES = { live: 'From the session that is on', replay: 'From a recording, up to the point being played', recorded: 'From a session that is over, as saved here', historical: 'From earlier sessions: saved here, or results from Jolpica', demo: 'Made up, to show how it looks' };
export const kind = (k) => `<span class="kind k-${k}" title="${KINDS[k]}">${k}</span>`;
export const source = (s) => `<span class="src s-${s}" title="${SOURCES[s]}">${s}</span>`;

export function patch(node, key, html) {
  if (!node || node.drawnKey === key) return false;
  const at = document.activeElement;
  if (at?.tagName === 'SELECT' && node.contains(at) && node.drawnKey !== undefined && !node.force) return false;
  node.force = false;
  node.drawnKey = key;
  const back = at && at !== node && node.contains(at) ? focusKey(at) : null;
  node.innerHTML = typeof html === 'function' ? html() : html;
  if (back) node.querySelector(back)?.focus({ preventScroll: true });
  return true;
}
// A selector that finds the same control again after a redraw, so the keyboard doesn't lose its place.
function focusKey(el) {
  if (el.id) return `#${CSS.escape(el.id)}`;
  const d = Object.entries(el.dataset);
  return d.length ? el.tagName.toLowerCase() + d.map(([k, v]) => `[data-${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}="${CSS.escape(v)}"]`).join('') : null;
}

// Drivers of one team share a colour, and one driver can be there twice (two laps, two sessions):
// everyone after the first with a colour gets another dash. `prefer` holds the second drivers.
export const DASHES = ['', '6 4', '2 3', '9 3 2 3', '12 3', '4 2 1 2'];
export function dashList(items, prefer = () => false) {
  const used = {};
  return items.map((it) => {
    const mine = (used[it.color] ||= new Set());
    let i = prefer(it) ? 1 : 0;
    while (mine.has(i) && i < DASHES.length - 1) i++;
    if (mine.has(i)) i = [...DASHES.keys()].find((k) => !mine.has(k)) ?? i;
    mine.add(i);
    return DASHES[i];
  });
}
export const swatch = (color, dash = '', w = 22) => `<svg class="sw" viewBox="0 0 ${w} 8" width="${w}" height="8" aria-hidden="true"><path d="M1 4H${w - 1}" style="stroke:${esc(color)}"${dash ? ` stroke-dasharray="${dash}"` : ''}/></svg>`;

export function niceStep(span, n = 4) {
  const raw = span / n || 1, mag = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 2.5, 5, 10].map((m) => m * mag).find((x) => x >= raw - 1e-12);
}

// Laps, rounds and years are whole numbers, and so is every step between them.
export const wholeStep = (span, n) => { let m = 1; for (;;) { for (const k of [1, 2, 5]) if (k * m >= span / n - 1e-9) return k * m; m *= 10; } };
// Digits after the point that a scale with this step needs, so that no label is rounded.
export function stepDigits(step) {
  for (let d = 0; d < 6; d++) if (Math.abs(step * 10 ** d - Math.round(step * 10 ** d)) < 1e-6) return d;
  return 6;
}

// `yFmt(value, digits)`: digits as stepDigits says. `whole`: x is counted, not measured.
// Any values against laps, rounds or tyre age. series: [{ label, color, dash, points: [[x, y|null], …],
// kind: 'line' | 'dots' | 'both', dim, faint }]. A null breaks the line. Labels sit at the line ends
// when `ends` is set. `marks`: [{ x, label, cls }] vertical lines; `bands`: [{ from, to, label, cls }].
export function xyChart(series, { id, width, height = 240, xMin, xMax, yMin, yMax, yFmt = String, xFmt = String, xStep, xTicks, yTicks = 4, ends = false, bands = [], marks = [], zero = null, flip = false, label = '', yTitle = '', xTitle = '', padL = 58, whole = true }) {
  const W = Math.max(240, Math.round(width)), H = height;
  const pad = { l: padL, r: ends ? Math.max(50, Math.max(0, ...series.filter((s) => s.label && !s.dim).map((s) => s.label.length)) * 7 + 20) : 14, t: (yTitle ? 18 : 8) + (marks.some((m) => m.label) || bands.some((b) => b.label) ? 14 : 2), b: xTitle ? 38 : 24 };
  const vals = series.flatMap((s) => s.points.map((p) => p[1])).filter(Number.isFinite);
  let lo = yMin ?? (vals.length ? Math.min(...vals) : 0), hi = yMax ?? (vals.length ? Math.max(...vals) : 1);
  if (hi - lo < 1e-9) { hi += 0.5; lo -= 0.5; }
  const step = niceStep(hi - lo, yTicks), dec = stepDigits(step);
  lo = Math.floor(lo / step + 1e-9) * step; hi = Math.ceil(hi / step - 1e-9) * step;
  const x0 = xMin, x1 = xMax > xMin ? xMax : xMin + 1;
  const x = (v) => pad.l + ((v - x0) / (x1 - x0)) * (W - pad.l - pad.r);
  const y = (v) => { const f = (Math.max(lo, Math.min(hi, v)) - lo) / (hi - lo); return pad.t + (flip ? f : 1 - f) * (H - pad.t - pad.b); };
  const out = [];
  for (const b of bands) {
    const a = x(Math.max(x0, b.from)), z = x(Math.min(x1, b.to));
    if (z <= a) continue;
    out.push(`<rect class="${esc(b.cls || 'rt-band b-sc')}" x="${a.toFixed(1)}" y="${pad.t}" width="${Math.max(2, z - a).toFixed(1)}" height="${H - pad.t - pad.b}"/>`);
    if (b.label) out.push(`<text class="rt-band-lbl" x="${((a + z) / 2).toFixed(1)}" y="${pad.t - 6}">${esc(b.label)}</text>`);
  }
  for (let v = lo; v <= hi + step * 1e-6; v += step) {
    const yy = y(v).toFixed(1);
    out.push(`<line class="rt-grid${zero != null && Math.abs(v - zero) < step * 1e-6 ? ' zero' : ''}" x1="${pad.l}" x2="${W - pad.r}" y1="${yy}" y2="${yy}"/><text class="rt-ylbl" x="${pad.l - 6}" y="${yy}">${esc(yFmt(Math.abs(v) < step * 1e-6 ? 0 : v, dec))}</text>`);
  }
  if (yTitle) out.push(`<text class="ax-t" x="${pad.l}" y="10">${esc(yTitle)}</text>`);
  let ticks = xTicks;
  if (!ticks) {
    const n = Math.max(2, Math.floor((W - pad.l - pad.r) / (whole ? 40 : 56))), per = xStep || (whole ? wholeStep : niceStep)(x1 - x0, n);
    ticks = [];
    for (let v = Math.ceil(x0 / per) * per; v <= x1 + 1e-9; v += per) ticks.push(v);
    if (whole && ticks[0] !== x0 && x(ticks[0]) - x(x0) > 24) ticks.unshift(x0);
  }
  let lastX = -Infinity;
  for (const t of ticks) {
    const xx = x(t), text = xFmt(t), need = text.length * 6.5 + 8;
    if (xx - lastX < need) continue;
    lastX = xx;
    out.push(`<text class="rt-xlbl" x="${xx.toFixed(1)}" y="${H - pad.b + 17}">${esc(text)}</text>`);
  }
  if (xTitle) out.push(`<text class="ax-t mid" x="${((pad.l + W - pad.r) / 2).toFixed(1)}" y="${H - 4}">${esc(xTitle)}</text>`);
  // Labels of marks close together take turns above each other's line instead of overlapping.
  let mx = -Infinity;
  for (const m of [...marks].sort((a, b) => a.x - b.x)) {
    if (m.x < x0 || m.x > x1) continue;
    const xx = x(m.x), w = (m.label || '').length * 6.2;
    out.push(`<line class="xy-mark ${esc(m.cls || '')}" x1="${xx.toFixed(1)}" x2="${xx.toFixed(1)}" y1="${pad.t}" y2="${H - pad.b}"/>`);
    if (m.label && xx - w / 2 > mx) { out.push(`<text class="rt-band-lbl" x="${Math.min(W - pad.r - w / 2, Math.max(pad.l + w / 2, xx)).toFixed(1)}" y="${pad.t - 6}">${esc(m.label)}</text>`); mx = xx + w / 2 + 6; }
  }
  const tails = [], top = []; // dots go over every line
  for (const s of series) {
    let d = '', pen = false, last = null;
    const dots = [];
    for (const [px, py] of s.points) {
      if (py == null || !Number.isFinite(py) || px < x0 || px > x1) { pen = false; continue; }
      const X = x(px).toFixed(1), Y = y(py).toFixed(1);
      d += `${pen ? 'L' : 'M'}${X},${Y}`;
      if (s.kind === 'dots' || s.kind === 'both') dots.push(s.dash ? `<circle class="lc-clip" cx="${X}" cy="${Y}" r="${s.r || 3}" style="stroke:${esc(s.color)}"/>` : `<circle class="lc-dot" cx="${X}" cy="${Y}" r="${s.r || 3}" style="fill:${esc(s.color)}"/>`);
      else if (!pen) dots.push([X, Y]); // a value with no neighbours still has to show
      pen = true;
      last = [px, py];
    }
    if (!d) continue;
    const cls = `${s.dim ? ' dim' : ''}${s.faint ? ' faint' : ''}`;
    if (s.kind !== 'dots') {
      out.push(`${s.faint ? '' : `<path class="rt-halo${cls}" d="${d}"/>`}<path class="rt-line${cls}" d="${d}" style="stroke:${esc(s.color)}"${s.dash ? ` stroke-dasharray="${esc(s.dash)}"` : ''}/>`);
      if (s.kind !== 'both' && d.split('M').some((run) => run && !run.includes('L'))) for (const q of dots) out.push(`<circle class="lc-dot" cx="${q[0]}" cy="${q[1]}" r="2.5" style="fill:${esc(s.color)}"/>`);
    }
    if (s.kind === 'dots' || s.kind === 'both') top.push(`<g class="${cls.trim()}">${dots.join('')}</g>`);
    if (ends && last && !s.dim && s.label) tails.push({ y: y(last[1]), s });
  }
  out.push(...top, endLabels(tails, W - pad.r + 6, pad.t, H - pad.b));
  out.push(`<line class="rt-cross" x1="0" x2="0" y1="${pad.t}" y2="${H - pad.b}" visibility="hidden"/>`);
  return {
    svg: `<svg class="trace xy" data-chart="${esc(id)}" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(label)}">${out.join('')}</svg>`,
    scale: { padL: pad.l, padR: pad.r, W, lapMin: x0, lapMax: x1, x },
  };
}
// Names down the right edge, spread out so they never overlap.
function endLabels(tails, x, top, bottom) {
  tails.sort((a, b) => a.y - b.y);
  const gap = Math.min(13, (bottom - top) / Math.max(1, tails.length - 1));
  for (let i = 1; i < tails.length; i++) tails[i].y = Math.max(tails[i].y, tails[i - 1].y + gap);
  for (let i = tails.length - 1; i >= 0; i--) tails[i].y = Math.min(tails[i].y, i === tails.length - 1 ? bottom : tails[i + 1].y - gap);
  return tails.map((e) => `<text class="rt-end" x="${x}" y="${e.y.toFixed(1)}"><tspan style="fill:${esc(e.s.color)}">▪</tspan> ${esc(e.s.label)}</text>`).join('');
}

// ---------- lap telemetry: delta, speed, throttle, brake and gear over one lap ----------
// traces: [{ label, color, dash, delta, speed, throttle, brake, gear }] with one value per step of the
// lap, null where F1 sent nothing. from/to: the part of the lap on screen (0…1). sectors: progress of
// the sector lines. Everything shares one x-axis, so one crosshair reads all of it.
export function lapStack(traces, { width, from = 0, to = 1, points, lengthM, sectors = [], speedTicks = [100, 200, 300], speedMax = 350, speedUnit = 'km/h', speedOf = (v) => v, compact = false }) {
  const W = Math.max(280, Math.round(width));
  const long = Math.max(...traces.map((t) => t.label.length)) * 7 + 22;
  const padL = Math.max(compact ? 40 : 58, long - 8), padR = Math.max(40, long);
  const x = (p) => padL + ((p - from) / (to - from)) * (W - padL - padR);
  const N = points - 1;
  const i0 = Math.max(0, Math.floor(from * N) - 1), i1 = Math.min(N, Math.ceil(to * N) + 1);
  const n = traces.length, lane = 9;
  const H = { delta: compact ? 96 : 120, speed: compact ? 150 : 200, throttle: compact ? 54 : 70, brake: n * lane + 4, gear: compact ? 60 : 80 };
  const out = [];
  let top = 18;
  const rows = [];
  const panel = (key, title) => {
    const y0 = top, h = H[key];
    rows.push({ key, y0, h });
    out.push(`<text class="ax-t" x="${padL}" y="${y0 - 5}">${esc(title)}</text>`);
    top = y0 + h + 24;
    return [y0, h];
  };
  const grid = (yy, text, cls = '') => out.push(`<line class="rt-grid${cls}" x1="${padL}" x2="${W - padR}" y1="${yy.toFixed(1)}" y2="${yy.toFixed(1)}"/>${text ? `<text class="rt-ylbl" x="${padL - 6}" y="${yy.toFixed(1)}">${esc(text)}</text>` : ''}`);
  const line = (vals, yOf, step) => {
    let d = '', pen = false, py = 0;
    for (let i = i0; i <= i1; i++) {
      const v = vals?.[i];
      if (v == null) { pen = false; continue; }
      const X = x(i / N).toFixed(1), Y = yOf(v).toFixed(1);
      d += !pen ? `M${X},${Y}` : step && Y !== py ? `H${X}V${Y}` : `L${X},${Y}`;
      pen = true; py = Y;
    }
    return d;
  };
  const draw = (key, yOf, step) => traces.forEach((t) => {
    const d = line(t[key], yOf, step);
    if (d) out.push(`<path class="rt-line ls-line" d="${d}" style="stroke:${esc(t.color)}"${t.dash ? ` stroke-dasharray="${t.dash}"` : ''}/>`);
  });

  if (n > 1) {
    const [y0, h] = panel('delta', 'Time behind the reference (s)');
    let lo = 0, hi = 0;
    for (const t of traces) for (let i = i0; i <= i1; i++) { const v = t.delta?.[i]; if (v != null) { if (v < lo) lo = v; if (v > hi) hi = v; } }
    if (hi - lo < 0.1) { hi += 0.05; lo -= 0.05; }
    const st = niceStep(hi - lo, 3);
    lo = Math.floor(lo / st) * st; hi = Math.ceil(hi / st) * st;
    const yOf = (v) => y0 + ((v - lo) / (hi - lo)) * h; // behind is down, like a car on the road
    const dec = stepDigits(st);
    for (let v = lo; v <= hi + st * 1e-6; v += st) grid(yOf(v), Math.abs(v) < st * 1e-6 ? '0' : `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(dec)}`, Math.abs(v) < st * 1e-6 ? ' zero' : '');
    draw('delta', yOf);
    const tails = [];
    traces.forEach((t) => { for (let i = i1; i >= i0; i--) if (t.delta?.[i] != null) { tails.push({ y: yOf(t.delta[i]), s: t }); break; } });
    out.push(endLabels(tails, W - padR + 5, y0, y0 + h));
  }
  {
    const [y0, h] = panel('speed', `Speed (${speedUnit})`);
    let lo = Infinity;
    for (const t of traces) for (let i = i0; i <= i1; i++) { const v = t.speed?.[i]; if (v != null && v < lo) lo = v; }
    lo = Number.isFinite(lo) ? Math.max(0, Math.floor((speedOf(lo) - 10) / 50) * 50) : 0; // from just under the slowest corner
    const yOf = (v) => y0 + h - ((Math.min(speedMax, v) - lo) / (speedMax - lo)) * h;
    for (const v of speedTicks) if (v > lo) grid(yOf(v), String(v));
    grid(y0 + h, String(lo));
    draw('speed', (v) => yOf(speedOf(v)));
  }
  {
    const [y0, h] = panel('throttle', 'Throttle (%)');
    const yOf = (v) => y0 + h - (Math.min(100, v) / 100) * h;
    for (const v of [0, 50, 100]) grid(yOf(v), String(v));
    draw('throttle', yOf);
  }
  {
    const [y0] = panel('brake', 'Brake (on or off)');
    traces.forEach((t, k) => {
      const yy = y0 + k * lane;
      // The lane itself is only there where F1 sent data, so a hole reads as "no data", not "off".
      const runs = (test) => {
        const r = []; let s = null;
        for (let i = i0; i <= i1; i++) { const on = test(t.brake?.[i]); if (on && s == null) s = i; if ((!on || i === i1) && s != null) { r.push([s, on ? i : i - 1]); s = null; } }
        return r;
      };
      const rect = ([a, b], cls, style = '') => { const xa = Math.max(padL, x((a - 0.5) / N)), xb = Math.min(W - padR, x((b + 0.5) / N)); return xb > xa ? `<rect class="${cls}" x="${xa.toFixed(1)}" y="${yy}" width="${(xb - xa).toFixed(1)}" height="${lane - 3}" rx="1"${style}/>` : ''; };
      out.push(runs((v) => v != null).map((r) => rect(r, 'ls-lane')).join(''), runs((v) => v > 0).map((r) => rect(r, 'ls-brk', ` style="fill:${esc(t.color)}"`)).join(''));
      out.push(`<text class="rt-ylbl ls-tla" x="${padL - 6}" y="${yy + (lane - 3) / 2}">${esc(t.label)}</text>`);
    });
  }
  {
    const [y0, h] = panel('gear', 'Gear');
    const yOf = (v) => y0 + h - (Math.max(0, Math.min(8, v)) / 8) * h;
    for (const v of [2, 4, 6, 8]) grid(yOf(v), String(v));
    draw('gear', yOf, true);
  }
  const bottom = top - 24;
  // Sector lines, and the scale along the bottom: distance when it could be worked out, else percent.
  sectors.forEach((p, i) => { if (p > from && p < to) out.push(`<line class="xy-mark" x1="${x(p).toFixed(1)}" x2="${x(p).toFixed(1)}" y1="12" y2="${bottom}"/><text class="rt-band-lbl" x="${x(p).toFixed(1)}" y="${bottom + 30}">S${i + 1} ends</text>`); });
  const span = (to - from) * (lengthM ? lengthM / 1000 : 100), st = niceStep(span, Math.max(3, Math.floor(W / 110)));
  const unit = lengthM ? 1000 / lengthM : 0.01;
  for (let v = Math.ceil((from / unit) / st - 1e-9) * st; v * unit <= to + 1e-9; v += st) {
    out.push(`<text class="rt-xlbl" x="${x(v * unit).toFixed(1)}" y="${bottom + 16}">${lengthM ? `${+v.toFixed(stepDigits(st))}${v === 0 ? '' : ' km'}` : `${+v.toFixed(stepDigits(st))}%`}</text>`);
  }
  out.push(`<line class="rt-cross" x1="0" x2="0" y1="12" y2="${bottom}" visibility="hidden"/><rect class="ls-zoom" y="12" height="${bottom - 12}" x="0" width="0" visibility="hidden"/>`);
  const total = bottom + (sectors.length ? 36 : 22);
  return {
    svg: `<svg class="trace lapstack" viewBox="0 0 ${W} ${total}" width="${W}" height="${total}" role="img" aria-label="Time difference, speed, throttle, brake and gear over the lap for ${esc(traces.map((t) => t.label).join(', '))}">${out.join('')}</svg>`,
    x, W, padL, padR, height: total,
  };
}
