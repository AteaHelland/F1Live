// Strategy: the engine in strategy.js run on what's on screen, so it follows the broadcast delay and
// replays, and drawn next to what it was worked out from. Used for the Strategy view and, in a
// profile, as a card. Once the race is over it looks back instead: the strategy that was driven next to
// what else there was, in the same panels.
import { list } from './merge.js';
import { analyse, review } from './strategy.js';
import { median } from './stints.js';
import { patch, xyChart, swatch, kind as tag, source } from './charts.js';

const EVERY = 4000; // ms between two calculations, however fast laps come in
const COLOR = { SOFT: 'var(--soft)', MEDIUM: 'var(--medium)', HARD: 'var(--hard)', INTERMEDIATE: 'var(--inter)', WET: 'var(--wet)' };
const LATE = 180000; // ms the last answer stays while a car is on its way to the flag
const UNDER = { sc: 'safety car', vsc: 'VSC', red: 'red flag' };
const cap = (c) => (c ? c.charAt(0).toUpperCase() + c.slice(1).toLowerCase() : '');
const raceTime = (t) => `${Math.floor(t / 3600)}:${String(Math.floor((t % 3600) / 60)).padStart(2, '0')}:${(t % 60).toFixed(1).padStart(4, '0')}`;
const signed = (v, d = 1) => `${v >= 0 ? '+' : '−'}${Math.abs(v).toFixed(d)}`;
// The panels, during the race and looking back.
const TITLES = [['sv-h1', 'Plans to the flag', 'What else there was'], ['sv-h2', 'When to stop', 'How well the model fits']];
let serial = 0;

export function createStrategy(ctx, root, { card = false } = {}) {
  const { esc } = ctx, id = `st${++serial}`;
  let result = null, late = null, good = null, first = null, key = '', at = 0, checked = 0, pick = ctx.store.get('stratDriver', '');
  const box = card ? '' : 'card';

  root.classList.add('sv-root');
  root.innerHTML = `<div class="${card ? 'sv' : 'page-in sv'}">
    <section class="${box} sv-top"><div class="sv-head"></div><div class="sv-strip"></div><div class="sv-verdict"></div></section>
    <div class="sv-none"></div>
    <div class="sv-cols">
      <div class="sv-main">
        <section class="${box}"><div class="card-head"><h2 class="sv-h1">Plans to the flag</h2></div><div class="page-body sv-plans"></div></section>
        <section class="${box}"><div class="card-head"><h2 class="sv-h2">When to stop</h2></div><div class="page-body sv-window"></div></section>
        <section class="${box}"><div class="card-head"><h2>Tyre wear</h2></div><div class="page-body sv-deg"></div></section>
      </div>
      <div class="sv-side">
        <section class="${box}"><div class="card-head"><h2>Against the cars around</h2></div><div class="page-body sv-under"></div></section>
        <section class="${box}"><div class="card-head"><h2>If there's a safety car</h2></div><div class="page-body sv-sc"></div></section>
        <section class="${box} sv-basis"><div class="card-head"><h2>What this rests on</h2></div><div class="page-body sv-from"></div></section>
      </div>
    </div></div>`;
  const q = (c) => root.querySelector(`.${c}`);

  function driver() {
    const n = pick && ctx.numOfTla(pick);
    if (n && ctx.state.TimingData?.Lines?.[n]) return n;
    const f = ctx.favNum();
    if (f && ctx.state.TimingData?.Lines?.[f]) return f;
    // Whoever leads at first, and then the same one: the page mustn't change drivers by itself.
    const k = ctx.sessionKey();
    if (first?.k !== k || !ctx.state.TimingData?.Lines?.[first.n]) { const n = ctx.runningOrder()[0]?.[0]; first = n ? { k, n } : null; }
    return first?.n || null;
  }
  // Work it out again only when a lap, a stop, the track or a setting changed, a few seconds apart.
  function compute() {
    const now = Date.now(), n = driver();
    // Another session, driver or moment (a jump in a replay, another delay): at once.
    const quick = `${ctx.epoch}|${ctx.sessionKey()}|${n}|${ctx.pitLossManual()}|${ctx.sessionOver()}|${ctx.viewing?.id || ''}`;
    if (result && result.quick === quick && now - checked < 1000) return;
    checked = now;
    const h = ctx.shownHist(), l = ctx.state.TimingData?.Lines?.[n];
    let count = 0, last = 0;
    for (const e of h) if (e.k === 'lap' || e.k === 'pit' || e.k === 'ts') { count++; last = e.t; }
    const k = `${quick}|${count}|${last}|${ctx.state.TrackStatus?.Status}|${l?.Position}|${l?.Retired}${l?.Stopped}|${list(ctx.state.TimingAppData?.Lines?.[n]?.Stints).map((s) => `${s.Compound}${s.TotalLaps}`)}`;
    if (k === key) return;
    if (result && result.quick === quick && now - at < EVERY) { setTimeout(ctx.touch, EVERY - (now - at) + 20); return; }
    key = k; at = now;
    result = { quick, n, r: n ? analyse({ state: ctx.state, history: h, driver: n, pitLossManual: ctx.pitLossManual(), race: ctx.isRace() }) : null };
    if (result.r?.ok) good = result;
    // Over for this driver: look back. The answer stays the same until more laps come in.
    const of = `${ctx.sessionKey()}|${n}|${ctx.viewing?.id || ''}|${ctx.epoch}`;
    result.of = of;
    result.rev = n && !result.r.ok && ctx.isRace() && (ctx.sessionOver() || /over/.test(result.r.reason)) ? review({ state: ctx.state, history: h, driver: n, pitLossManual: ctx.pitLossManual(), race: ctx.isRace() }) : null;
    // The flag is out, but this car is still on its way to it.
    if (!result.rev || result.rev.ok || !/last laps|isn't over/.test(result.rev.reason)) late = null;
    else if (late?.of !== of) { late = { of, at: now }; setTimeout(ctx.touch, LATE + 50); }
  }

  const tyre = (c) => ctx.tyreChip(c);

  // Who got to the flag, and why the others can't be looked back on: car → reason, or nothing.
  function outs() {
    const total = Number(ctx.state.LapCount?.TotalLaps) || 0, last = {}, out = {};
    let flag = Infinity;
    for (const e of ctx.shownHist()) if (e.k === 'lap') { last[e.n] = e; if (total && e.lap >= total) flag = Math.min(flag, e.t); }
    for (const [n, l] of ctx.runningOrder()) {
      const home = last[n] && (last[n].lap >= total || last[n].t >= flag), used = list(ctx.state.TimingAppData?.Lines?.[n]?.Stints).map((x) => x.Compound);
      if (!home && (l.Retired || l.Stopped)) out[n] = `out on lap ${(last[n]?.lap || 0) + 1}`;
      else if (used.some((c) => c === 'INTERMEDIATE' || c === 'WET')) out[n] = 'drove on wet-weather tyres';
    }
    return out;
  }
  function head(n, r, { waiting, soon, over }) {
    const order = ctx.runningOrder(), why = over ? outs() : {};
    const live = waiting ? `as of lap ${r.lap}: F1 hasn't said yet which tyres are on now` : soon ? `as of lap ${r.lap}: the race is looked back on once this car is at the flag`
      : over ? 'the race looked back on' : ctx.replay ? 'at the replay\'s position' : ctx.delay ? `${ctx.fmtDelay(ctx.delay)} behind live, like the rest of the page` : 'as it runs';
    const src = ctx.source?.() || '';
    const opt = ([x, l]) => `<option value="${esc(ctx.tlaOf(x))}"${x === n ? ' selected' : ''}>P${esc(l.Position || '–')} ${esc(ctx.tlaOf(x))}${ctx.tlaOf(x) === ctx.fav ? ' ★' : ''}${why[x] ? ` · ${why[x]}` : ''}</option>`;
    patch(q('sv-head'), JSON.stringify([n, order.map(([x]) => x), live, ctx.sessionKey(), src, why]), () => {
      const no = order.filter(([x]) => why[x]);
      return `
      <select class="sel sv-pick" data-sv-driver aria-label="Driver for the strategy">${no.length ? `<optgroup label="Finished">${order.filter(([x]) => !why[x]).map(opt).join('')}</optgroup><optgroup label="Can't be looked back on">${no.map(opt).join('')}</optgroup>` : order.map(opt).join('')}</select>
      <span class="sv-who"><span class="bar" style="background:${ctx.colorOf(n)}"></span><b>${esc(ctx.drivers()[n]?.FullName || ctx.tlaOf(n))}</b>${src ? source(src) : ''}<span class="muted">${esc(live)}</span></span>`;
    });
  }
  const cell = (k, v, sub) => `<div><span class="wx-k">${k}</span><span class="sv-v">${v}</span><span class="sv-s">${sub}</span></div>`;
  const conf = (r) => cell('Confidence', `<span class="conf c-${r.confidence.level}"><i></i><i></i><i></i></span> ${cap(r.confidence.level)}`, 'how much there is to go on, not a chance of being right');
  function strip(r) {
    const best = r.plans[0], w = r.window, stop = best?.stops[0];
    patch(q('sv-strip'), JSON.stringify([r.ok, r.tyre, r.lap, w && [w.from, w.to, w.best, w.needed], best, r.confidence, r.model?.pitLoss]), !r.ok ? '' : () => [
      cell('Tyres now', `${tyre(r.tyre.compound)} ${r.tyre.age} laps`, `${cap(r.tyre.compound)}, ${r.tyre.fresh ? 'fitted new' : 'a used set'}, stint ${r.tyre.stint}`),
      cell('Next stop', stop && !w ? `Lap ${stop.lap}` : stop && w ? (w.from === w.to ? `Lap ${w.best}` : `Laps ${w.from}–${w.to}`) : 'None', stop ? `best on lap ${stop.lap}, to ${tyre(stop.compound)}` : best?.why ? 'fewer stops, less risk' : 'staying out is quickest'),
      cell('Finishing', best?.position ? `P${best.position.est}` : '–', best?.position ? (best.position.low === best.position.high ? 'if the plan holds' : `between P${best.position.low} and P${best.position.high}`) : 'too few gaps to say'),
      cell('A stop costs', `${r.model.pitLoss.secs} s`, esc(r.model.pitLoss.source)),
      conf(r),
    ].join(''));
  }

  // The lap axis that every plan's bar is drawn on.
  function lapAxis(total) {
    const pct = (v) => `${((v / total) * 100).toFixed(2)}%`;
    const bar = (c, from, to, planned, label) => (to > from ? `<span class="pl-b c-${esc(c)}${planned ? ' planned' : ''}" style="left:${pct(from)};width:calc(${pct(to - from)} - 2px)" data-tip="${esc(label)}"><span>${to - from >= total / 14 ? `${esc(c[0])} ${to - from}` : ''}</span></span>` : '');
    const step = total > 50 ? 10 : 5, ticks = [];
    for (let l = 0; l <= total; l += step) ticks.push(l);
    return { pct, bar, ticks: ticks.map((l) => `<span class="st-tick" style="left:${pct(l)}">${l}</span>`).join('') };
  }
  // Every plan as a bar over the race: driven so far, then what it would take.
  function plans(r) {
    const total = r.totalLaps, { pct, bar, ticks } = lapAxis(total);
    const past = r.stints.map((s) => bar(s.compound, s.from, s.to, false, `Stint ${s.stint}: ${s.compound.toLowerCase()}, laps ${s.from + 1}–${s.to}`)).join('');
    const rows = r.plans.map((p, i) => {
      const legs = [{ lap: r.lap, compound: r.tyre.compound }, ...p.stops];
      const ahead = legs.map((s, k) => bar(s.compound, k ? s.lap : r.lap, legs[k + 1]?.lap ?? total, true, `${k ? 'Then' : 'Now'} ${s.compound.toLowerCase()} to lap ${legs[k + 1]?.lap ?? total}`)).join('');
      return `<div class="pl${i ? '' : ' best'}">
        <span class="pl-n"><b>${p.stops.length ? `${p.stops.length} stop${p.stops.length > 1 ? 's' : ''}` : 'No stop'}</b><span class="muted">${p.stops.length ? `lap ${p.stops.map((s) => s.lap).join(' and ')}` : 'to the end'}</span></span>
        <span class="pl-t">${past}${ahead}<i class="pl-now" style="left:${pct(r.lap)}"></i></span>
        <span class="pl-d"><b>${p.delta > 0.05 ? `${signed(p.delta)} s` : 'quickest'}</b><span class="muted">${raceTime((r.elapsed ?? 0) + p.total)}</span></span>
        ${p.why ? `<span class="pl-why">${esc(p.why)}</span>` : ''}<span class="pl-p">${p.position ? `<b>P${p.position.est}</b><span class="muted">${p.position.low === p.position.high ? '' : `P${p.position.low}–${p.position.high}`}</span>` : '<span class="muted">–</span>'}</span>
      </div>`;
    }).join('');
    const guessed = r.plans.some((p) => p.assumed);
    patch(q('sv-plans'), JSON.stringify([r.plans, r.stints.map((s) => [s.from, s.to]), r.lap, r.elapsed]), `<div class="pls"><div class="pl pl-axis"><span></span><span class="pl-t">${ticks}</span><span>${r.elapsed == null ? 'To the flag' : 'Race time'}</span><span>Finish</span></div>${rows}</div>
      ${r.timeNote ? `<p class="sv-note">${esc(r.timeNote)}</p>` : ''}
      <p class="hint chart-note">${tag('estimate')} Solid: laps driven. Outlined: still to come. ${r.elapsed == null ? 'Time from now to the flag' : 'Time for the whole race'}, against the quickest plan. The first is the one to go for.${guessed ? ' Some of these use a compound nobody has run enough here; its wear is a typical value, not one from this session.' : ''}</p>`);
  }

  function windowChart(r) {
    const el = q('sv-window'), width = el.clientWidth - 24, w = r.window;
    if (width < 100) return;
    if (!w) { patch(el, 'none', '<div class="empty small">There is no lap left on which a stop would make sense.</div>'); return; }
    patch(el, JSON.stringify([w, r.lap, width]), () => {
      const base = r.plans[0].total, pts = w.laps.map((x) => [x.lap, x.total - base]);
      const most = Math.min(Math.max(...pts.map((p) => p[1])), 40);
      const { svg, scale } = xyChart([{ label: 'Loss', color: 'var(--text)', points: pts.map(([a, b]) => [a, b > most ? null : b]) }], {
        id: `${id}w`, width, height: 210, xMin: r.lap, xMax: r.totalLaps, yMin: Math.min(0, ...pts.map((p) => p[1])), yMax: Math.max(2, most), flip: true, yFmt: (v, d) => (v ? `${v > 0 ? '+' : '−'}${Math.abs(v).toFixed(d)}` : '0'),
        yTitle: 'Seconds against the plan to go for, by the lap of the next stop', bands: [{ from: w.from - 0.5, to: w.to + 0.5, cls: 'win-band' }], marks: [{ x: w.best, label: `Lap ${w.best}`, cls: 'pick' }], label: 'Time lost against the best lap to stop, by lap', padL: 44,
      });
      ctx.chartReg[`${id}w`] = { scale, tip: (lap) => { const p = pts.find((x) => x[0] === lap); return `<b>Stop on lap ${lap}</b><div>${p ? (Math.abs(p[1]) < 0.05 ? 'The plan to go for' : `${Math.abs(p[1]).toFixed(1)} s ${p[1] > 0 ? 'slower' : 'quicker'} than the plan to go for`) : '<span class="muted">Too soon after the last stop, or too late</span>'}</div>`; } };
      return `<div class="trace-wrap">${svg}</div><p class="hint chart-note">${tag('estimate')} The best race that stops next on each lap, with as many stops as the plan to go for. Shaded: laps ${w.from} to ${w.to}, within 1.5 s of the best lap to stop.${w.needed ? '' : ' The plan to go for doesn\'t stop again.'}</p>`;
    });
  }

  // What the model makes of each compound, from the whole field.
  const tyreTable = (r) => `<div class="table-wrap"><table class="tbl sv-cmp"><thead><tr><th>Compound</th><th class="num-c">Wear per lap</th><th class="num-c">New-tyre pace</th><th class="num-c hide-sm">Clean laps</th><th>From</th></tr></thead><tbody>${Object.entries(r.model.compounds).map(([c, x]) => `<tr${x.source === 'assumed' ? ' class="guess"' : ''}><td>${tyre(c)} <span class="hide-sm">${cap(c)}</span></td><td class="num-c b">${x.deg > 0 ? `${signed(x.deg, 3)} s` : '<span class="muted">none seen</span>'}</td><td class="num-c">${c === r.model.reference ? '<span class="muted">reference</span>' : `${signed(x.offset, 2)} s`}</td><td class="num-c hide-sm">${x.n}</td><td>${x.source === 'assumed' ? `${tag('estimate')} <span class="hide-sm">typical value</span>` : `${tag('estimate')} <span class="hide-sm">${x.stints} stint${x.stints === 1 ? '' : 's'} of the field${x.learnt != null ? `, ${Math.round(x.learnt * 100)}% settled by them` : ''}</span>`}</td></tr>`).join('')}</tbody></table></div>`;
  function wear(r) {
    const el = q('sv-deg'), width = el.clientWidth - 24;
    if (width < 100) return;
    const st = r.stints.filter((s) => s.points.length);
    patch(el, JSON.stringify([st.map((s) => [s.stint, s.points.length, s.slope]), r.model.compounds, width]), () => {
      if (!st.length) return '<div class="empty small">No clean laps yet.</div>';
      const seen = {};
      const series = st.flatMap((s) => {
        const c = COLOR[s.compound] || 'var(--muted)', dash = seen[s.compound] ? '6 4' : ''; seen[s.compound] = 1;
        const out = [];
        if (s.slope != null) {
          const b = median(s.points.map((p) => p.t - s.slope * p.age)), a0 = s.points[0].age, a1 = s.points[s.points.length - 1].age;
          out.push({ label: `Stint ${s.stint}`, color: c, dash, points: [[a0, b + s.slope * a0], [a1, b + s.slope * a1]] });
        }
        out.push({ label: '', color: c, kind: 'dots', r: 3.5, points: s.points.map((p) => [p.age, p.t]) });
        return out;
      });
      const all = st.flatMap((s) => s.points), ages = all.map((p) => p.age), ts = all.map((p) => p.t).sort((a, b) => a - b);
      const { svg, scale } = xyChart(series, { id: `${id}d`, width, height: 230, xMin: Math.min(...ages), xMax: Math.max(...ages, Math.min(...ages) + 4), yMin: ts[0] - 0.1, yMax: ts[ts.length - 1] + 0.1, yFmt: ctx.lapTick, yTitle: 'Lap time', xTitle: 'Laps on the set', ends: true, label: 'Lap time against tyre age, per stint', padL: 58 });
      ctx.chartReg[`${id}d`] = { scale, tip: (age) => `<b>${age} laps old</b>${st.map((s) => { const p = s.points.find((x) => x.age === age); return p ? `<div class="tip-row wide">${swatch(COLOR[s.compound], '', 14)}Stint ${s.stint}<span>${ctx.fmtLap(p.t)} on lap ${p.lap}</span></div>` : ''; }).join('') || '<div class="muted">No clean lap at this age</div>'}` };
      return `<div class="trace-wrap">${svg}</div>
        ${tyreTable(r)}
        <p class="hint chart-note">Dots: this driver's clean laps ${tag('derived')} Lines: the trend through them ${tag('estimate')}, as driven. The table is for the whole field with the fuel taken out; what its laps can't settle is a typical value: burning it off makes laps ${r.model.fuelPerLap.toFixed(3)} s quicker each, which hides that much wear.</p>`;
    });
  }

  // ---------- looking back ----------
  const stopsText = (stops) => (stops.length ? `lap ${stops.map((s) => `${s.lap}${s.under ? ` (${UNDER[s.under]})` : ''}`).join(' and ')}` : 'to the end');
  function lookBack(r) {
    const d = r.driven, best = r.plans[0], fit = r.fit, known = fit.attributed || [], off = fit.leftErrorS ?? fit.totalErrorS; // off: besides what is known
    const count = (xs) => (xs.length ? `${xs.length} stop${xs.length > 1 ? 's' : ''}` : 'No stop');
    const chain = (start, stops) => [start, ...stops.map((s) => s.compound)].map(tyre).join('');
    const err = (x) => (x.margin ? `, give or take ${x.margin.toFixed(0)} s` : '');
    patch(q('sv-strip'), `rv${JSON.stringify([d, best, fit, r.confidence])}`, () => [
      cell('Driven', `<span class="sv-chain">${chain(d.start, d.stops)}</span>`, `${count(d.stops)}, ${stopsText(d.stops)}${d.position ? `; finished P${d.position}` : ''}`),
      cell('Race time', d.measured == null ? '–' : raceTime(d.measured), d.measured == null ? 'not in what was saved' : `${tag('derived')} the real one, before any penalty`),
      cell('In the model', raceTime(d.modelled), `${tag('estimate')} ${off == null ? 'the same race' : `the same race, ${Math.abs(off).toFixed(1)} s ${off < 0 ? 'quicker' : 'slower'} than it was${known.length ? `, besides ${known.length > 1 ? 'the time' : 'a time'} lost in the pits` : ''}`}`),
      cell('Quickest plan', !best ? '–' : Math.abs(best.delta) < 0.05 ? 'Level' : `${signed(best.delta)} s`, best ? `${tag('estimate')} against the model${err(best)}` : 'nothing to compare with'),
      conf(r),
    ].join(''));
    const word = !best ? 'Nothing to compare with' : { close: 'Too close to call', quicker: 'There was a quicker one', best: 'The best there was' }[r.verdict.level];
    patch(q('sv-verdict'), JSON.stringify(r.verdict), `<b class="vd-w v-${r.verdict.level}">${/^Can't be told/.test(r.verdict.text) ? 'Can\'t be told' : word}</b><span>${esc(r.verdict.text.replace(/^(Too close to call\.|Can't be told: )\s*/, '').replace(/^./, (c) => c.toUpperCase()))}</span><span class="muted">${tag('estimate')} With hindsight: nobody knew during the race when a safety car would come or how the tyres would last.</span>`);

    const end = r.laps || r.totalLaps, total = Math.max(r.totalLaps, end), { pct, bar, ticks } = lapAxis(total);
    const zones = (ctx.traceBands?.(ctx.shownHist()) || []).filter((z) => z.kind !== 'red').map((z) => ({ ...z, from: Math.max(0, z.from - 1), to: Math.min(total, Math.max(z.to, z.from)) }));
    const shade = zones.map((z) => `<i class="pl-z" style="left:${pct(z.from)};width:${pct(z.to - z.from)}"></i>`).join('');
    const bars = (start, stops, planned) => [{ lap: 0, compound: start }, ...stops].map((s, i) => { const to = stops[i]?.lap ?? end; return bar(s.compound, s.lap, to, planned, `${cap(s.compound)}, laps ${s.lap + 1}–${to}${s.under ? `, fitted under a ${UNDER[s.under]}` : ''}`); }).join('');
    const row = (cls, name, sub, start, stops, diff, dsub, time, tsub, why = '') => `<div class="pl ${cls}"><span class="pl-n"><b>${name}</b><span class="muted">${sub}</span></span><span class="pl-t">${shade}${bars(start, stops, cls !== 'driven')}</span>
      <span class="pl-d"><b>${diff}</b><span class="muted">${dsub}</span></span>${why ? `<span class="pl-why">${why}</span>` : ''}<span class="pl-p"><b>${time}</b><span class="muted">${tsub}</span></span></div>`;
    const rows = r.plans.map((p) => {
      return row('', count(p.stops), stopsText(p.stops), p.start, p.stops, Math.abs(p.delta) < 0.05 ? 'level' : `${signed(p.delta)} s`, p.margin ? `± ${p.margin.toFixed(0)} s` : '', raceTime(p.modelled), 'model', p.thin ? 'Drives a tyre further than three cars did, so it is less sure than the others.' : p.assumed ? 'Uses a compound that was hardly seen here: its wear is a typical value.' : '');
    }).join('');
    patch(q('sv-plans'), `rv${JSON.stringify([d, r.plans, zones, end])}`, `<div class="pls back"><div class="pl pl-axis"><span></span><span class="pl-t">${ticks}</span><span>Difference</span><span>Race time</span></div>
      ${row('driven', 'As driven', `${count(d.stops).toLowerCase()}, ${stopsText(d.stops)}`, d.start, d.stops, 'reference', '', raceTime(d.modelled), 'model')}${rows}</div>
      <p class="hint chart-note">${tag('estimate')} Solid: what was driven. Outlined: what else was possible, quickest first, in clear air.${zones.length ? ' Shaded: safety car or VSC. A plan with a stop under one counts on a cheap stop that nobody knew was coming.' : ''} Every time here is the model's, so like is compared with like; the real race time isn't. A difference smaller than its ± says nothing.</p>`);

    const line = (k, v, how) => `<div><dt>${k}</dt><dd>${v}</dd>${how}</div>`;
    patch(q('sv-window'), `rv${JSON.stringify([d.measured, d.modelled, fit])}`, `<dl class="sv-dl">
      ${line('The race as it was', d.measured == null ? 'not known' : raceTime(d.measured), tag('derived'))}
      ${line('The same race in the model', raceTime(d.modelled), tag('estimate'))}
      ${fit.totalErrorS == null ? '' : line('Difference', `${signed(fit.totalErrorS)} s`, tag('derived'))}
      ${known.map((x) => line(`Of that, lap ${esc(x.lap)}: ${esc(x.what)}`, `${x.secs.toFixed(1)} s`, tag('estimate'))).join('')}
      ${line(known.length ? 'What the model is off by, besides that' : 'What the model is off by', off == null ? 'not known' : `${signed(off)} s`, tag('derived'))}
      ${line('Off on a typical clean lap', `${fit.medianErrorS.toFixed(2)} s, over ${fit.laps} laps`, tag('derived'))}</dl>
      <p class="hint chart-note">How well the model repeats what really happened. The further off, the less the differences above are worth. Traffic, mistakes and saving fuel or tyres are in the real race and not in the model.</p>`);
    patch(q('sv-deg'), `rv${JSON.stringify(r.model.compounds)}`, `${tyreTable(r)}<p class="hint chart-note">From the clean laps of the whole field over the whole race, with the fuel taken out. Compounds nobody ran are left out.</p>`);
  }

  function around(r) {
    const row = (x, kind) => {
      const t = `<span class="bar" style="background:${ctx.colorOf(x.target)}"></span><b>${esc(ctx.tlaOf(x.target))}</b>`;
      const text = { undercut: `Undercut ${t}`, overcut: `Overcut ${t}`, threat: `${t} undercuts ${esc(ctx.tlaOf(r.driver))}` }[kind];
      return `<div class="uc2 v-${x.verdict}"><span class="uc2-w">${text}</span><span class="uc2-v">${x.verdict}</span><span class="uc2-t">${x.gap.toFixed(1)} s ${kind === 'threat' ? 'behind' : 'ahead'}; ${kind === 'overcut' ? `staying out ${x.laps} more lap${x.laps === 1 ? '' : 's'}` : `stopping ${x.laps} lap${x.laps === 1 ? '' : 's'} earlier`} ${x.gain >= 0 ? 'gains' : 'loses'} ${Math.abs(x.gain).toFixed(1)} s</span></div>`;
    };
    const rows = [...r.undercut.map((x) => row(x, 'undercut')), ...r.threats.map((x) => row(x, 'threat')), ...r.overcut.map((x) => row(x, 'overcut'))];
    patch(q('sv-under'), JSON.stringify([r.driver, r.undercut, r.overcut, r.threats]), rows.length ? `${rows.join('')}<p class="hint chart-note">${tag('estimate')} Undercut: stop first and gain on new tyres. Overcut: stay out while the other car warms up its new ones. Only cars within 25 s that still have a stop to make. Traffic at the pit exit isn't in it.</p>`
      : '<div class="empty small">No car within reach that still has to stop, or it\'s too soon after the last stop.</div>');
    const code = String(ctx.state.TrackStatus?.Status), out = code === '4' ? 'sc' : code === '6' || code === '7' ? 'vsc' : null;
    const n = r.neutral, line = (k, label) => {
      const x = n[k];
      if (!x) return '';
      return `<div class="sc2${k === out ? ' now' : ''}"><span class="sc2-k">${label}${k === out ? '<b>out now</b>' : ''}</span><span><b>${x.gain > 0.5 ? `Stop: ${x.gain.toFixed(1)} s won` : `Stay out: a stop loses ${Math.abs(x.gain).toFixed(1)} s`}</b><span class="muted">${x.gain > 0.5 ? `fitting ${tyre(x.compound)} at the end of this lap for ${r.model.pitLoss[k]} s instead of ${r.model.pitLoss.secs} s` : `even at ${r.model.pitLoss[k]} s instead of ${r.model.pitLoss.secs} s`}</span></span></div>`;
    };
    patch(q('sv-sc'), JSON.stringify([n, r.model.pitLoss, out]), n.sc || n.vsc ? `${line('sc', 'Safety car')}${line('vsc', 'Virtual')}<p class="hint chart-note">${tag('estimate')} If it came out now, against the best plan without one.</p>` : '<div class="empty small">Too close to the end for a stop to matter.</div>');
  }

  function basis(r) {
    const li = (xs) => `<ul class="sv-ul">${xs.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`;
    patch(q('sv-from'), JSON.stringify([r.ok, r.inputs, r.assumptions, r.confidence, r.limitations]), `
      ${r.inputs.length ? `<h3 class="sub-h">Inputs</h3><dl class="sv-dl">${r.inputs.map((x) => `<div><dt>${esc(x.label)}</dt><dd>${esc(x.value)}</dd>${tag(x.kind)}</div>`).join('')}</dl>` : ''}
      ${r.ok ? `<h3 class="sub-h">Confidence: ${esc(r.confidence.level)}</h3>${li(r.confidence.reasons)}` : ''}
      ${r.assumptions.length ? `<h3 class="sub-h">Assumed</h3>${li(r.assumptions)}` : ''}
      <h3 class="sub-h">Not taken into account</h3>${li(r.limitations)}
      <p class="hint chart-note">${tag('measured')} F1 sent it. ${tag('derived')} arithmetic on that. ${tag('estimate')} a model with the assumptions above.</p>`);
  }

  function render() {
    const frame = root.firstElementChild, base = card ? 'sv' : 'page-in sv';
    const opening = ctx.opening?.(); // a saved session on its way to the screen, or one that didn't get there
    const cover = ctx.spoilerHold() ? ctx.spoilerCover(false) || { key: 'hold', html: '<div class="empty">Hidden until you\'ve watched the last session.</div>' } : null;
    const none = cover ? [cover.key, cover.html]
      : !ctx.hasSession() && opening ? [`op|${opening.error || ''}`, opening.error ? `<div class="empty">Couldn't load the recording: ${esc(opening.error)}<br><br><button type="button" class="btn" data-sv-again>Try again</button></div>` : '<div class="empty">Loading the recording…</div>']
      : !ctx.hasSession() ? ['no', '<div class="empty">No session on screen. Strategy works during a race or sprint, live or replayed.<br><br><button type="button" class="btn" data-sv-open>Open a saved race</button></div>']
        : null;
    if (none) {
      frame.className = `${base} is-none`;
      patch(q('sv-none'), none[0], none[1]);
      return;
    }
    compute();
    const { n } = result;
    let { r } = result;
    if (!r) { frame.className = `${base} is-none`; patch(q('sv-none'), 'wait', '<div class="empty">Waiting for the timing data…</div>'); return; }
    // After a stop F1 can take a minute to say which tyres went on, and at the end the leader is home
    // before the others. Until then the last answer stays, and says so: taking the whole page away and
    // bringing it back would throw the reader to the top.
    const waiting = !r.ok && r.wait && good?.quick === result.quick && r.lap - good.r.lap <= 3;
    const soon = !r.ok && late && good?.of === late.of && Date.now() - late.at < LATE;
    if (waiting || soon) r = good.r;
    const over = !r.ok && result.rev;
    if (over) r = result.rev;
    frame.className = `${base}${!r.ok ? ' is-off' : over ? ' is-back' : ''}`;
    for (const [c, a, b] of TITLES) { const el = q(c), t = over ? b : a; if (el.textContent !== t) el.textContent = t; }
    head(n, r, { waiting, soon, over });
    patch(q('sv-none'), r.ok ? 'ok' : r.reason, r.ok ? '' : `<div class="empty"><b>${esc(r.reason)}</b><br>${over ? 'Another driver may work: pick one above.' : /out of/.test(r.reason) ? 'Pick another driver above.' : 'It needs a race or sprint in the dry, and a few clean laps: usually from lap 4 or 5.'}</div>`);
    basis(r);
    if (!r.ok) return;
    if (over) return lookBack(r);
    strip(r); plans(r); windowChart(r); wear(r); around(r);
  }
  root.addEventListener('change', (e) => {
    if (e.target.dataset.svDriver === undefined) return;
    pick = e.target.value;
    ctx.store.set('stratDriver', pick);
    e.target.blur();
    ctx.touch();
  });
  root.addEventListener('click', (e) => { if (e.target.closest('[data-sv-open]')) ctx.openSessions(); else if (e.target.closest('[data-sv-again]')) ctx.openAgain(); });
  return { show() {}, hide() {}, render };
}
