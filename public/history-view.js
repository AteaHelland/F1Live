// History: every saved session to search, one session in numbers, trends over a season, the season
// from its results, and a circuit over the years. All of it comes from the server's digests of saved
// sessions and from Jolpica; what isn't there is said, never filled in. Sessions that spoiler-free
// hides stay covered, and so do numbers that contain them.
import { shaped } from './ask.js';
import { patch, xyChart, strategyChart, dashList, swatch, kind, source } from './charts.js';

const TABS = [['sessions', 'Sessions'], ['trends', 'Trends'], ['season', 'Season'], ['circuit', 'Circuits']];
const METRICS = {
  quali: { label: 'Qualifying gap', codes: ['Q', 'SQ'], pick: [['Q', 'Qualifying'], ['SQ', 'Sprint qualifying']], what: 'Gap to the fastest lap of the session, in percent, from the last part each driver ran in. Percent, because a tenth at a short lap is more than a tenth at a long one.', tyre: 'Each driver\'s best lap on % tyres, whichever part it was in, against the best lap on them, in percent.' },
  race: { label: 'Race pace', codes: ['R', 'S'], pick: [['R', 'Race'], ['S', 'Sprint']], what: 'The driver\'s median clean lap against the median of the field, in percent. Below zero is quicker than the field. Clean laps leave out lap 1, laps in and out of the pits, safety car laps and laps 7% off the pace.', tyre: 'Only clean laps on % tyres, each held against what the field did in that lap, in percent. Below zero is quicker. How old the tyres were still counts.' },
  pits: { label: 'Pit stops', codes: ['R'], pick: [['R', 'Race']], what: 'Median time standing still at a stop. Penalties served at the stop are part of it; stops of a minute or more (repairs, red flags) are left out.' },
  tyres: { label: 'Tyre wear', codes: ['R', 'S'], pick: [['R', 'Race'], ['S', 'Sprint']], what: 'How much slower the laps got per lap of a stint, against the field in the same laps. Below zero, the tyres held up better than most.', tyre: 'How much slower the laps got per lap of a stint on % tyres, against the usual stint on them. Below zero, they held up better than most.' },
};
const CODES = { P1: 'Practice 1', P2: 'Practice 2', P3: 'Practice 3', Q: 'Qualifying', SQ: 'Sprint qualifying', SS: 'Sprint shootout', S: 'Sprint', R: 'Race' };
const TYRES = { SOFT: 'Soft', MEDIUM: 'Medium', HARD: 'Hard', INTERMEDIATE: 'Intermediate', WET: 'Wet' };
const MAX_LINES = 6, PAGE = 40;
const num = (v, d) => (v == null || !Number.isFinite(Number(v)) ? '–' : `${Number(v) < 0 ? '−' : ''}${Math.abs(Number(v)).toFixed(d)}`);

// What has to be in each answer.
const LISTS = { search: ['sessions'], trends: ['series'], season: ['drivers'], laps: ['years'], strategies: ['years'], session: ['results', 'stints', 'stops', 'best', 'pace'] };

export function createHistory(ctx, root) {
  const { esc } = ctx;
  let tab = 'sessions', id = null, seasonsFor = null;
  let f = { season: '', event: '', driver: '', team: '', code: '', compound: '', q: '' }, more = PAGE;
  let tr = { metric: 'quali', season: '', code: 'Q', by: 'driver', compound: '', on: null };
  let year = '', sort = { by: 'points', up: false }, cir = { circuit: '', code: 'Q', compound: '' };
  const cache = new Map(); // url → { loading } | { data, at } | { error, at }
  let typing = null, asked = 0, askTimer = null;

  root.innerHTML = `<div class="page-in">
    <div class="hv-bar"><div class="tabs hv-tabs" role="tablist" aria-label="History">${TABS.map(([v, l]) => `<button type="button" role="tab" id="hvT-${v}" aria-controls="hvP" data-hv-tab="${v}">${l}</button>`).join('')}</div></div>
    <div id="hvP" role="tabpanel"><section class="card" id="hvMain"><div id="hvTools" class="hv-tools"></div><div id="hvBody" class="page-body"></div></section><div id="hvMore" class="hv-more"></div></div></div>`;
  const $ = (x) => root.querySelector(`#${x}`);

  // One answer per address, kept while it's fresh; asked again after a failure, but not when it was
  // "too many requests": asking has been tried twice by then, so that waits for a tap.
  function get(url, ttl = 5 * 60000) {
    const had = cache.get(url);
    if (had && (had.loading || had.tooMany || Date.now() - had.at < (had.error ? 20000 : ttl))) return had;
    const slot = had?.data ? { ...had, at: Date.now() } : { loading: true };
    cache.set(url, slot);
    const lists = LISTS[/history\/(\w+)/.exec(url)[1]];
    ctx.getJson(url).then((d) => shaped(d, ...lists)).then((data) => cache.set(url, { data, at: Date.now() }), (e) => cache.set(url, had?.data ? slot : { error: e.message, tooMany: e.status === 429, at: Date.now() })).finally(() => {
      while (cache.size > 40) cache.delete(cache.keys().next().value);
      ctx.touch();
    });
    return slot;
  }
  const query = (o) => new URLSearchParams(Object.entries(o).filter(([, v]) => v !== '' && v != null)).toString();
  const busy = (r, what) => (r.error ? `<div class="empty">Couldn't load ${what}: ${esc(r.error)}<br><br><button type="button" class="btn" data-hv-again>Try again</button></div>` : `<div class="empty">Loading ${what}…</div>`);
  // The session that is on would run ahead of the screen here.
  function busyNow(which) {
    const key = ctx.runningKey(), s = key && !ctx.status?.demo && ctx.sessions?.find((x) => x.key === key);
    return s && which(s) ? { key: `on|${s.id}`, html: `<div class="empty"><b>${esc(ctx.sesLabel(s))}</b> is still on. Its numbers show here once it's over on your screen.</div>` } : null;
  }
  const coverFor = (which) => busyNow(which) || ctx.coverFor(which);
  const opts = (list, cur, any) => `${any != null ? `<option value="">${any}</option>` : ''}${list.map((x) => { const [v, l] = Array.isArray(x) ? x : [x, x]; return `<option value="${esc(v)}"${String(v) === String(cur) ? ' selected' : ''}>${esc(l)}</option>`; }).join('')}`;
  const field = (k, label, html) => `<label class="cv-f"><span>${label}</span><select class="sel" data-hv="${k}">${html}</select></label>`;
  // Which tyre to go by: the ones there are saved laps on, and the one picked.
  const tyresHad = () => get('api/history/search?limit=1').data?.facets?.compounds;
  const tyreField = (k, cur, off = '') => {
    if (off) return `<label class="cv-f"><span>Tyre</span><select class="sel" data-hv="${k}" disabled title="${off}"><option>${off}</option></select></label>`;
    const has = tyresHad();
    return field(k, 'Tyre', opts(Object.entries(TYRES).filter(([c]) => !has || has.includes(c) || c === cur), cur, 'All'));
  };
  const onTyre = (c) => (c ? ` on ${TYRES[c].toLowerCase()} tyres` : '');
  const draw = (tools, toolsKey, body, bodyKey, extra = '') => {
    patch($('hvTools'), toolsKey, tools);
    patch($('hvBody'), bodyKey, body);
    patch($('hvMore'), extra ? bodyKey : 'none', extra);
  };
  // What isn't there and why, rounds with the same reason together: "R4, R7–R22 (not saved here)".
  function missing(list, text) {
    if (!list?.length) return '';
    const by = new Map();
    for (const m of list) { const why = typeof m === 'string' ? '' : m.why || ''; if (!by.has(why)) by.set(why, []); by.get(why).push(typeof m === 'string' ? m : m.round ?? m.id ?? ''); }
    const runs = (xs) => {
      if (!xs.every(Number.isInteger)) return xs.map(String);
      const out = [];
      for (const n of [...xs].sort((a, b) => a - b)) { const r = out[out.length - 1]; if (r && n === r[1] + 1) r[1] = n; else out.push([n, n]); }
      return out.map(([a, b]) => (a === b ? `R${a}` : b === a + 1 ? `R${a}, R${b}` : `R${a}–R${b}`));
    };
    return `<p class="cv-note warn-n hv-miss">${text}: ${[...by].map(([why, xs]) => `${esc(runs(xs).join(', '))}${why ? ` (${esc(why)})` : ''}`).join('; ')}.</p>`;
  }
  const drv = (code, color, sub = '') => `<span class="drv"><span class="bar" style="background:${esc(color || 'var(--line)')}"></span><span class="tla">${esc(code)}</span>${sub ? `<span class="team">${esc(sub)}</span>` : ''}</span>`;
  const seasons = () => { const r = get('api/history/search?limit=1'); return r.data?.facets?.seasons?.map(String) || []; };
  const colorOf = (code) => { const n = ctx.numOfTla(code); return n ? ctx.colorOf(n) : null; };

  // ---------- sessions ----------
  function sessions() {
    const r = get(`api/history/search?${query({ ...f, limit: more, offset: 0 })}`, 60000);
    const base = get('api/history/search?limit=1'), fc = base.data?.facets || r.data?.facets;
    const events = fc?.events || [];
    const tools = `<label class="cv-f hv-q"><span>Search</span><input type="search" class="sel" data-hv-q value="${esc(f.q)}" placeholder="Circuit, grand prix, driver" autocomplete="off"></label>
      ${field('season', 'Season', opts(fc?.seasons || [], f.season, 'All'))}
      ${field('event', 'Event', opts(events.map((e) => (typeof e === 'string' ? e : [e.id ?? e.circuit ?? e.name, e.name ?? e.circuit])), f.event, 'All'))}
      ${field('code', 'Session', opts((fc?.codes || []).map((c) => [c, CODES[c] || c]), f.code, 'All'))}
      ${field('driver', 'Driver', opts((fc?.drivers || []).map((d) => [d.tla, d.name && d.name !== d.tla ? `${d.tla} · ${d.name}` : d.tla]), f.driver, 'All'))}
      ${tyreField('compound', f.compound)}
      ${field('team', 'Team', opts(fc?.teams || [], f.team, 'All'))}`;
    // The search box keeps its text and the cursor: only the drop-downs follow what is there.
    const tk = `s|${JSON.stringify([fc, { ...f, q: '' }])}`;
    if (document.activeElement?.dataset?.hvQ === undefined || !$('hvTools').contains(document.activeElement)) patch($('hvTools'), tk, tools);
    const d = r.data;
    if (!d) return patch($('hvBody'), `s|${r.error || 'loading'}`, busy(r, 'the saved sessions')), patch($('hvMore'), 'none', '');
    // Digests still being made: ask again, while someone is looking and for a minute at most.
    if (!d.pending) asked = 0;
    else if (asked < 20 && !askTimer) askTimer = setTimeout(() => { askTimer = null; if (ctx.page !== 'history') return; asked++; cache.delete(`api/history/search?${query({ ...f, limit: more, offset: 0 })}`); cache.delete('api/history/search?limit=1'); ctx.touch(); }, 3000);
    const filtered = Object.values(f).some(Boolean);
    patch($('hvBody'), `s|${JSON.stringify([d.sessions.map((s) => [s.id, s.recorded, s.complete, s.missing]), d.total, d.pending, ctx.unseen().map((s) => s.id)])}`, () => (!d.sessions.length
      ? `<div class="empty">${filtered ? 'No saved session fits that. <button type="button" class="link" data-hv-clear>Clear the filters</button>' : 'Nothing saved yet. Sessions are saved here as they run, and older ones can be imported from F1\'s archive.<br><br><button type="button" class="btn" data-open-import>Import past sessions</button>'}</div>`
      : `<p class="hint hv-n">${d.total} session${d.total === 1 ? '' : 's'}${d.pending ? ` · still looking through ${d.pending} of them, so drivers and teams may be missing in the lists` : ''}${filtered ? ' · <button type="button" class="link" data-hv-clear>Clear the filters</button>' : ''}</p>
      <ul class="hv-list">${d.sessions.map((s) => {
        const hide = ctx.hiddenSession(s.id), what = (s.missing || []).map((m) => (typeof m === 'string' ? m : m.why || '')).filter(Boolean);
        return `<li><a class="hv-row" href="#/history?id=${encodeURIComponent(s.id)}" data-hv-open="${esc(s.id)}">
          <span class="hv-code">${esc(s.code)}</span>
          <span class="hv-name"><b>${esc(s.circuit)} ${esc(s.name)}</b><span class="muted">${esc(s.year)}${s.round ? ` · round ${esc(s.round)}` : ''}${s.meeting ? ` · ${esc(s.meeting)}` : ''}</span></span>
          <span class="hv-date muted">${s.start ? esc(ctx.fmtDay.format(new Date(s.start))) : ''}</span>
          <span class="hv-st">${hide ? '<span class="muted">not watched yet</span>' : ''}${what.length ? `<span class="hv-inc" title="${esc(what.join('; '))}">incomplete</span>` : ''}${s.recorded ? '<span class="hv-rec">● replay</span>' : ''}</span></a></li>`;
      }).join('')}</ul>${d.total > d.sessions.length ? `<button type="button" class="btn hm-more" data-hv-more>Show ${Math.min(PAGE, d.total - d.sessions.length)} more of ${d.total - d.sessions.length}</button>` : ''}`));
    patch($('hvMore'), 'none', '');
  }

  // ---------- trends ----------
  function trends() {
    const m = METRICS[tr.metric], ys = seasons();
    if (!tr.season && ys.length) tr.season = ys[0];
    const cover = coverFor((s) => m.codes.includes(s.code) && s.code === tr.code && String(s.year) === String(tr.season));
    const tools = `<div class="hv-f"><span id="hvM">Show</span><div class="chips" role="group" aria-labelledby="hvM">${Object.entries(METRICS).map(([k, x]) => `<button type="button" class="chip-btn${tr.metric === k ? ' on' : ''}" aria-pressed="${tr.metric === k}" data-hv-metric="${k}">${x.label}</button>`).join('')}</div></div>
      ${field('trSeason', 'Season', opts(ys, tr.season))}${field('trCode', 'From', opts(m.pick, tr.code))}${field('trBy', 'By', opts([['driver', 'Driver'], ['team', 'Team']], tr.by))}${tyreField('trTyre', tr.compound, m.tyre ? '' : 'Not for pit stops')}`;
    const tyre = m.tyre ? tr.compound : '';
    const tk = `t|${tr.metric}|${tr.season}|${tr.code}|${tr.by}|${tr.compound}|${ys}|${tyresHad()}`;
    if (cover) return draw(tools, tk, cover.html, cover.key);
    if (!tr.season) { const b = get('api/history/search?limit=1'); return draw(tools, tk, b.data ? '<div class="empty">No saved sessions to compare yet.</div>' : busy(b, 'the seasons'), `t|none|${b.error}`); }
    const r = get(`api/history/trends?${query({ metric: tr.metric, season: tr.season, code: tr.code, compound: tyre })}${tr.by === 'team' ? '&teams=' : ''}`);
    const d = r.data, body = $('hvBody'), width = body.clientWidth - 32;
    if (!d) return draw(tools, tk, busy(r, 'the trend'), `t|${r.error || 'loading'}|${tk}`);
    if (width < 100) return;
    const src = d.source || {}, nR = Array.isArray(src.rounds) ? src.rounds.length : src.rounds || 0;
    if (!d.series?.length) return draw(tools, tk, `<div class="empty">Nothing to show for ${esc(tr.season)}${onTyre(tyre)} yet: this needs saved ${m.pick.find(([c]) => c === tr.code)?.[1].toLowerCase()} sessions${tyre ? ' in which they were used' : ''}.</div>${missing(src.missing, 'Left out')}`, `t|empty|${tk}`);
    const sum = Object.fromEntries((d.summary || []).map((s) => [s.key, s]));
    // Best first, by the season's median.
    const ser = [...d.series].sort((a, b) => ((sum[a.key]?.median ?? 1e9) - (sum[b.key]?.median ?? 1e9)) * (d.lowerIsBetter === false ? -1 : 1));
    if (!tr.on || !tr.on.some((k) => ser.some((s) => s.key === k))) {
      const mine = ser.find((s) => s.key === ctx.fav);
      tr.on = [...new Set([mine, ...ser].filter(Boolean).map((s) => s.key))].slice(0, 4);
    }
    const on = ser.filter((s) => tr.on.includes(s.key));
    // Rounds in their real places: one that's missing leaves a hole, and no line runs over it.
    const xs = [...new Set(ser.flatMap((s) => s.points.map((p) => p.round)))].sort((a, b) => a - b), all = Array.from({ length: xs[xs.length - 1] - xs[0] + 1 }, (_, i) => xs[0] + i);
    const nameOf = (r) => `R${String(r).padStart(2, '0')}`;
    const key = `t|${tk}|${tr.on}|${width}|${r.at}|${ctx.fav}`;
    if (body.drawnKey === key) return patch($('hvTools'), tk, tools);
    const second = secondDrivers(ser), dashes = dashList(on.map((s) => ({ key: s.key, color: col(s) })), (x) => second.has(x.key));
    const dash = Object.fromEntries(on.map((s, i) => [s.key, dashes[i]]));
    const at = (s) => all.map((x) => [x, s.points.find((p) => p.round === x)?.value ?? null]);
    const dec = d.unit === 's/lap' ? 3 : 2;
    const vals = ser.flatMap((s) => s.points.map((p) => p.value)).filter(Number.isFinite).sort((a, b) => a - b);
    const top = vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.97))];
    const { svg, scale } = xyChart([...ser.filter((s) => !tr.on.includes(s.key)).map((s) => ({ color: '#4a5361', faint: true, points: at(s) })), ...on.map((s) => ({ label: short(s), color: col(s), dash: dash[s.key], kind: 'both', points: at(s) }))], {
      id: 'hvTrend', width, height: width < 560 ? 260 : 340, xMin: xs[0], xMax: Math.max(xs[0] + 1, xs[xs.length - 1]), yMax: top, xTicks: xs, xFmt: nameOf, whole: false,
      yFmt: num, flip: d.lowerIsBetter !== false, ends: true, zero: 0, yTitle: `${m.label} (${d.unit}), best at the top`, label: `${m.label} by round`, padL: 48,
    });
    ctx.chartReg.hvTrend = { scale, tip: (x) => `<b>${nameOf(x)}</b>${on.map((s) => { const p = s.points.find((q) => q.round === x); return `<div class="tip-row wide">${swatch(col(s), dash[s.key], 18)}${esc(short(s))}<span>${p ? `${num(p.value, dec)} ${esc(d.unit)}${p.note ? ` · ${esc(p.note)}` : ''}` : 'no data'}</span></div>`; }).join('')}` };
    const legend = `<div class="cv-chips hv-pick" role="group" aria-label="Who to show">${ser.map((s) => { const o = tr.on.includes(s.key); return `<button type="button" class="drv-chip${o ? ' on' : ''}" aria-pressed="${o}" data-hv-line="${esc(s.key)}"${!o && on.length >= MAX_LINES ? ' disabled title="Six lines at most"' : ''}>${o ? swatch(col(s), dash[s.key], 18) : `<span class="bar" style="background:${esc(col(s))}"></span>`}${esc(s.key)}</button>`; }).join('')}</div>`;
    const table = `<div class="table-wrap"><table class="tbl hv-sum"><thead><tr><th>${tr.by === 'team' ? 'Team' : 'Driver'}</th><th class="num-c">Rounds</th><th class="num-c">Median</th><th class="num-c">Mean</th><th class="num-c">Best</th><th class="num-c">Spread</th><th class="num-c">Trend per round</th></tr></thead><tbody>${ser.map((s) => {
      const x = sum[s.key] || {}, t = x.trendPerRound;
      return `<tr class="${s.key === ctx.fav ? 'fav' : ''}"><td>${drv(s.key, col(s), tr.by === 'team' ? '' : s.label)}</td><td class="num-c">${x.n ?? s.points.length}${(x.n ?? s.points.length) < nR ? `<span class="muted">/${nR}</span>` : ''}</td><td class="num-c b">${num(x.median, dec)}</td><td class="num-c">${num(x.mean, dec)}</td><td class="num-c">${num(x.best, dec)}</td><td class="num-c">${num(x.stdev, dec)}</td><td class="num-c">${t == null ? '<span class="muted">–</span>' : `${t < 0 ? '−' : '+'}${Math.abs(t).toFixed(3)}`}</td></tr>`;
    }).join('')}</tbody></table></div>`;
    draw(tools, tk, `${legend}${xs.length > 1 ? `<div class="trace-wrap">${svg}</div>` : `<p class="cv-note hv-miss">Only ${nameOf(xs[0])} is saved here so far, and a line takes two rounds. The numbers are below.</p>`}
      <p class="hint chart-note">${source('historical')} ${kind('derived')} ${tyre ? m.tyre.replace('%', TYRES[tyre].toLowerCase()) : m.what}${xs.length > 1 ? ' Grey: the others.' : ''}</p>`, key,
    `<section class="card"><div class="card-head"><h2>In numbers</h2></div><div class="page-body">${table}
      <p class="hint chart-note">In ${esc(d.unit)}. Spread: the standard deviation, how much it varies from round to round. Trend: the change per round on a line through all of them${d.lowerIsBetter === false ? '' : '; below zero is getting better'}. Shown from four rounds on; with a handful that line still says little.</p>
      ${missing(src.missing, 'Not in here')}${(d.notes || []).map((n) => `<p class="hint">${esc(typeof n === 'string' ? n : n.text)}</p>`).join('')}
      <p class="hint">From ${src.sessions ?? '?'} saved session${src.sessions === 1 ? '' : 's'} of ${esc(tr.season)}.</p></div></section>`);
  }
  const short = (s) => (tr.by === 'team' ? s.key.split(' ')[0] : s.key);
  const col = (s) => ctx.hex(s.color, colorOf(s.key) || '#8a94a3');
  // Of drivers with one colour, the later ones by name are dashed, so it doesn't change with the picks.
  function secondDrivers(ser) {
    const seen = {}, out = new Set();
    for (const s of [...ser].sort((a, b) => a.key.localeCompare(b.key))) { const c = col(s); if (seen[c]) out.add(s.key); seen[c] = 1; }
    return out;
  }

  // ---------- season ----------
  const COLS = [['points', 'Points', 0], ['wins', 'Wins', 0], ['podiums', 'Podiums', 0], ['poles', 'Poles', 0], ['starts', 'Starts', 0], ['dnfs', 'Out', 0], ['avgGrid', 'Grid', 1, true], ['avgFinish', 'Finish', 1, true], ['qualiGapMedianPct', 'Quali gap', 2, true]];
  function season() {
    const top = new Date().getFullYear(), list = [];
    for (let y = top; y >= 2003; y--) list.push(y);
    const saved = seasons();
    if (!year) { if (!get('api/history/search?limit=1').data && !get('api/history/search?limit=1').error) return draw('', 'y|wait', busy({}, 'the seasons'), 'y|wait'); year = saved[0] || String(top); }
    const tools = field('year', 'Season', opts(list, year));
    const cover = ctx.coverFor((s) => String(s.year) === String(year)); // results and points hold all of them
    if (cover) return draw(tools, `y|${year}`, cover.html, cover.key);
    const r = get(`api/history/season?year=${encodeURIComponent(year)}`, 30 * 60000), d = r.data;
    if (!d) return draw(tools, `y|${year}`, r.error ? busy(r, `the ${esc(year)} season`) : '<div class="empty">Adding up the season. The first time takes a while: every round is fetched once.</div>', `y|${year}|${r.error || 'loading'}`);
    if (!d.drivers?.length) return draw(tools, `y|${year}`, `<div class="empty">No results for ${esc(year)} yet.</div>${missing(d.missing, 'Missing')}`, `y|${year}|none`);
    const c = COLS.find(([k]) => k === sort.by) || COLS[0];
    const order = (rows) => [...rows].sort((a, b) => { const x = a[c[0]], y = b[c[0]]; if (x == null || y == null) return (x == null) - (y == null); return (x - y) * (sort.up ? 1 : -1) || (b.points ?? 0) - (a.points ?? 0); });
    const best = (rows, k, low) => { const v = rows.map((x) => x[k]).filter((x) => x != null); return v.length ? (low ? Math.min(...v) : Math.max(...v)) : null; };
    const tcol = (r2) => ctx.hex(r2.color, colorOf(r2.code) || teamColor(r2.team || r2.name));
    const table = (rows, who, cols) => `<div class="table-wrap"><table class="tbl hv-season"><thead><tr><th class="num-c">#</th><th>${who}</th>${cols.map(([k, l]) => `<th class="num-c"><button type="button" class="th-sort${sort.by === k ? ' on' : ''}" data-hv-sort="${k}">${l}${sort.by === k ? (sort.up ? ' ▴' : ' ▾') : ''}</button></th>`).join('')}</tr></thead>
      <tbody>${order(rows).map((x, i) => `<tr class="${x.code && x.code === ctx.fav ? 'fav' : ''}"><td class="num-c muted">${i + 1}</td><td>${drv(x.code || x.name, tcol(x), x.code ? x.team : '')}</td>${cols.map(([k, , dg, low]) => { const v = x[k]; return `<td class="num-c${k === sort.by ? ' b' : ''}${v != null && !['starts', 'dnfs'].includes(k) && v === best(rows, k, low) && (low || v > 0) ? ' t-ob' : ''}">${v == null ? '<span class="muted">–</span>' : dg ? num(v, dg) : +Number(v).toFixed(1)}</td>`; }).join('')}</tr>`).join('')}</tbody></table></div>`;
    const teamCols = COLS.filter(([k]) => d.teams?.some((t) => t[k] != null));
    const src = typeof d.source === 'string' ? d.source : d.source?.name || 'Jolpica';
    draw(tools, `y|${year}`, `${table(d.drivers, 'Driver', COLS)}
      <p class="hint chart-note">${source('historical')} ${kind('derived')} ${d.finished > d.rounds ? `${esc(d.rounds)} of ${esc(d.finished)} finished rounds` : `After ${esc(d.rounds)} round${d.rounds === 1 ? '' : 's'}`}${d.planned > (d.finished ?? d.rounds) ? ` of ${esc(d.planned)}` : ''}, from ${esc(src)}'s results; points include sprints. Out: races not finished. Grid and Finish are averages. Quali gap: the median gap to pole, in percent. Purple is the best in each column. Tap a column to sort.</p>${missing(d.missing, 'These rounds are missing, so the numbers are too low')}`,
    `y|${year}|${r.at}|${sort.by}${sort.up}|${ctx.fav}|${Object.keys(ctx.drivers()).length}`,
    d.teams?.length ? `<section class="card"><div class="card-head"><h2>Teams</h2></div><div class="page-body">${table(d.teams, 'Team', teamCols)}</div></section>` : '');
  }
  const teamColor = (name) => { for (const [n, d] of Object.entries(ctx.drivers())) if (d?.TeamName === name) return ctx.colorOf(n); return 'var(--line)'; };

  // ---------- one circuit over the years ----------
  function circuits() {
    lapsHere();
    strategies();
  }
  // The lap times of one kind of session. Fills the tools and the first card; strategies() the one below.
  function lapsHere() {
    const draw = (tools, toolsKey, body, bodyKey) => { patch($('hvTools'), toolsKey, tools); patch($('hvBody'), bodyKey, body); };
    const list = [...new Set((ctx.sessions || []).filter((s) => !s.testing).map((s) => s.circuit))].sort((a, b) => a.localeCompare(b));
    if (!cir.circuit && list.length) cir.circuit = ctx.sessions.find((s) => !s.testing)?.circuit || list[0];
    const codes = [...new Set((ctx.sessions || []).filter((s) => s.circuit === cir.circuit).map((s) => s.code))].sort((a, b) => Object.keys(CODES).indexOf(b) - Object.keys(CODES).indexOf(a));
    if (codes.length && !codes.includes(cir.code)) [cir.code] = codes;
    const tools = field('circuit', 'Circuit', opts(list, cir.circuit)) + field('cirCode', 'Session', opts(codes.map((c) => [c, CODES[c] || c]), cir.code)) + tyreField('cirTyre', cir.compound);
    const tk = `c|${cir.circuit}|${cir.code}|${cir.compound}|${tyresHad()}|${list.length}|${codes}`;
    if (!ctx.sessions) return draw('', 'c|wait', busy(ctx.listFailed ? { error: 'the server didn\'t answer. Trying again.' } : {}, 'the saved sessions'), `c|wait${ctx.listFailed}`);
    if (!list.length) return draw('', 'c|none', '<div class="empty">No saved sessions yet.</div>', 'c|none');
    const cover = coverFor((s) => s.circuit === cir.circuit && s.code === cir.code);
    if (cover) return draw(tools, tk, cover.html, cover.key);
    const r = get(`api/history/laps?${query({ circuit: cir.circuit, code: cir.code, compound: cir.compound })}`), d = r.data;
    if (!d) return draw(tools, tk, busy(r, 'the lap times'), `${tk}|${r.error || 'loading'}`);
    const ys = yearsOf(d);
    if (!ys.length) return draw(tools, tk, `<div class="empty">No lap times${onTyre(cir.compound)} saved for this session here.</div>`, `${tk}|none`);
    const body = $('hvBody'), width = body.clientWidth - 32, key = `${tk}|${r.at}|${width}|${ctx.fav}`;
    if (body.drawnKey === key || width < 100) return;
    const rows = new Map();
    for (const y of ys) for (const l of y.laps) { if (!rows.has(l.tla)) rows.set(l.tla, { tla: l.tla, color: l.color, by: {} }); const x = rows.get(l.tla); x.by[y.year] = l; x.color ||= l.color; }
    const bestOf = Object.fromEntries(ys.map((y) => [y.year, Math.min(...y.laps.map((l) => l.secs))]));
    const last = ys[ys.length - 1].year, wet = (d.years || []).filter((y) => y.rain).map((y) => y.year);
    const sorted = [...rows.values()].sort((a, b) => (a.by[last]?.secs ?? 1e9) - (b.by[last]?.secs ?? 1e9) || Math.min(...Object.values(a.by).map((l) => l.secs)) - Math.min(...Object.values(b.by).map((l) => l.secs)));
    let chart = '';
    if (ys.length > 1) {
      const { svg, scale } = xyChart([{ label: '', color: 'var(--text)', kind: 'both', r: 4, points: ys.map((y) => [y.year, bestOf[y.year]]) }], { id: 'hvCir', width, height: 220, xMin: ys[0].year, xMax: last, xTicks: ys.map((y) => y.year), yFmt: ctx.lapTick, flip: true, yTitle: `Fastest lap${onTyre(cir.compound) || ' of the session'}, quickest at the top`, label: 'Fastest lap per year', whole: false });
      ctx.chartReg.hvCir = { scale, tip: (y) => { const x = ys.find((q) => q.year === y), b = x?.laps.find((l) => l.secs === bestOf[y]); return `<b>${y}</b><div>${b ? `${esc(b.tla)} ${ctx.fmtLap(b.secs)}` : '<span class="muted">Not saved</span>'}</div>`; } };
      chart = `<div class="trace-wrap">${svg}</div>`;
    }
    draw(tools, tk, `${chart}<div class="table-wrap"><table class="tbl hv-cir"><thead><tr><th>Driver</th>${ys.map((y) => `<th class="num-c">${esc(y.year)}</th>`).join('')}</tr></thead><tbody>${sorted.map((x) => `<tr class="${x.tla === ctx.fav ? 'fav' : ''}"><td>${drv(x.tla, ctx.hex(x.color, colorOf(x.tla)))}</td>${ys.map((y) => { const l = x.by[y.year]; return `<td class="num-c${l?.secs === bestOf[y.year] ? ' t-ob b' : ''}">${l ? ctx.fmtLap(l.secs) : '<span class="muted">–</span>'}</td>`; }).join('')}</tr>`).join('')}</tbody></table></div>
      <p class="hint chart-note">${source('historical')} ${kind('measured')} Each driver's best lap${onTyre(cir.compound)} in the ${esc(CODES[cir.code] || cir.code).toLowerCase()} sessions saved here${ys.length === 1 ? '. Only one year is saved; import more to compare' : ''}. Cars, tyres, weather and sometimes the track itself differ from year to year.${wet.length ? ` Rain in ${esc(wet.join(', '))}.` : ''} Purple is the quickest of each year.</p>${missing(d.missing, 'Not in here')}`, key);
  }
  // How the races here were driven: tyres and stops of the first ten, year by year. A race for
  // qualifying and practice too, as those have no strategy of their own.
  function strategies() {
    const el = $('hvMore'), code = cir.code === 'S' ? 'S' : 'R', kindOf = code === 'S' ? 'sprint' : 'race', here = (s) => s.circuit === cir.circuit && s.code === code;
    if (!ctx.sessions?.some(here)) return patch(el, 'none', '');
    const card = (key, html) => patch(el, `cs|${key}`, () => `<section class="card" id="hvStrat"><div class="card-head"><h2>Tyre strategies in the ${kindOf}s</h2></div><div class="page-body">${typeof html === 'function' ? html() : html}</div></section>`);
    const cover = coverFor(here);
    if (cover) return cir.code === code ? patch(el, 'none', '') : card(cover.key, cover.html); // said above already
    const r = get(`api/history/strategies?${query({ circuit: cir.circuit, code, compound: cir.compound })}`), d = r.data;
    if (!d) return card(r.error || 'loading', busy(r, 'the strategies'));
    const ys = d.years || [], sum = d.summary || {};
    const left = (d.missing || []).length ? `<p class="cv-note warn-n hv-miss">Not in here: ${d.missing.map((m) => `${esc(m.year)}${m.why ? ` (${esc(m.why)})` : ''}`).join(', ')}.</p>` : '';
    const had = ys.filter((y) => y.drivers.length);
    if (!had.length) return card(`none|${cir.circuit}|${code}|${cir.compound}|${r.at}`, `<div class="empty">${cir.compound ? `Nobody in the first ten used ${TYRES[cir.compound].toLowerCase()} tyres in the ${kindOf}s saved here.` : `No ${kindOf} with tyres in it is saved for this circuit.`}</div>${left}`);
    card(`${cir.circuit}|${code}|${cir.compound}|${r.at}|${ctx.fav}`, () => {
      const mixed = new Set(ys.map((y) => y.raceLaps)).size > 1;
      const seq = (v) => `<span class="hs-seq" title="${esc(v.split('-').map((c) => TYRES[c] || c).join(', then '))}">${v.split('-').map((c) => ctx.tyreChip(c)).join('')}</span>`;
      const n = sum.years ?? ys.length, few = n < 3;
      const slowed = (y) => { const x = y.neutralised || {}, t = (v, w) => (v ? `${v} ${w}${v > 1 ? 's' : ''}` : ''); return [t(x.sc, 'safety car'), t(x.vsc, 'VSC'), t(x.red, 'red flag')].filter(Boolean).join(', ') || 'never neutralised'; };
      const byYear = Object.fromEntries((sum.byYear || []).map((x) => [x.id, x]));
      const table = (head, rows) => `<div class="table-wrap"><table class="tbl"><thead><tr>${head.map(([l, c]) => `<th${c ? ' class="num-c"' : ''}>${l}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;
      const years = table([['Year'], ['Winner'], ['Most used'], ['Drivers', 1]], had.map((y) => { const x = byYear[y.id]; return `<tr><td class="b">${esc(y.year)}</td><td>${y.winner ? drv(y.winner.tla, ctx.hex(y.winner.color, '#888')) : '–'}</td><td>${x?.strategies.length ? x.strategies.map(seq).join(' or ') : '<span class="muted">no two the same</span>'}</td><td class="num-c">${x?.strategies.length ? `${x.n} of ${x.of}${x.strategies.length > 1 ? ' each' : ''}` : ''}</td></tr>`; }));
      const stops = table([['Stops'], ['Drivers', 1], ['Share', 1]], (sum.stops || []).map((x) => `<tr><td>${x.stops ? `${x.stops} stop${x.stops > 1 ? 's' : ''}` : 'No stop'}</td><td class="num-c">${x.n}</td><td class="num-c b">${Math.round(x.share * 100)}%</td></tr>`));
      const stints = table([['Tyre'], ['Stints', 1], ['Median laps', 1], ['From–to', 1]], (sum.stints || []).map((x) => `<tr><td>${ctx.tyreChip(x.compound)} ${TYRES[x.compound] || esc(x.compound)}</td><td class="num-c">${x.n}</td><td class="num-c b">${+x.median.toFixed(1)}</td><td class="num-c">${x.min}–${x.max}</td></tr>`));
      return `<p class="cv-note${few ? ' warn-n' : ''} hv-miss">${n === 1 ? `One ${kindOf}` : `${n} ${kindOf}s`}, ${sum.drivers} drivers${cir.compound ? ` who ran ${TYRES[cir.compound].toLowerCase()} tyres` : ''}. ${few ? 'That shows what was done, not what usually works here.' : `${n < 6 ? 'Still few, and cars' : 'Cars'}, tyres and rules change from year to year.`}</p>
        <div class="hs-sum">${years}${stops}${stints}</div>
        <p class="hint chart-note">${source('historical')} ${kind('measured')} The tyres as F1 sent them. ${kind('derived')} The counts. ${(d.notes || []).filter((x) => !/saved here: that shows/.test(x)).map(esc).join(' ')}</p>
        <div class="hs-years">${had.map((y, i) => `<div class="hs-y"><h3>${esc(y.year)}</h3><p class="hs-s">${esc(y.meeting)} · ${esc(y.raceLaps)} laps · ${slowed(y)}${y.rain ? ' · rain' : ''}</p>${strategyChart(y.drivers.map((x) => ({ num: x.tla, pos: x.pos, tla: x.tla, color: ctx.hex(x.color, '#888'), out: false, fav: x.tla === ctx.fav, ranges: x.stints.map((q) => ({ compound: q.compound || 'UNKNOWN', from: q.from - 1, to: q.to, fresh: q.fresh })) })), { totalLaps: y.raceLaps, over: true, percent: mixed, legend: !i, bands: (y.neutral || []).map((b) => ({ from: Math.max(0, b.from - 1), to: b.to, label: { sc: 'Safety car', vsc: 'VSC', red: 'Red flag' }[b.kind] })) })}</div>`).join('')}</div>
        <p class="hint chart-note">The first ten of each ${kindOf}${cir.compound ? ' who ran that tyre' : ''}. ${mixed ? 'These races weren\'t equally long, so each bar is drawn in percent of its own race; the numbers in it are laps.' : 'Every bar is on the same lap axis.'} Shaded: safety car, VSC or red flag.</p>${left}`;
    });
  }
  function yearsOf(d) {
    const src = d.years || d.laps || d.rows || [];
    if (!Array.isArray(src)) return [];
    const by = new Map();
    for (const y of src) {
      const ls = Array.isArray(y.laps) ? y.laps : Array.isArray(y.drivers) ? y.drivers : [y];
      for (const l of ls) {
        const yy = Number(y.year ?? l.year), secs = l.secs ?? (l.time ? ctx.parseLap(l.time) : null);
        if (!yy || !secs) continue;
        if (!by.has(yy)) by.set(yy, []);
        by.get(yy).push({ tla: l.tla || l.code, color: l.color, secs });
      }
    }
    return [...by].map(([yr, laps]) => ({ year: yr, laps })).sort((a, b) => a.year - b.year);
  }

  // ---------- one session ----------
  function detail() {
    const meta = ctx.sessions?.find((s) => s.id === id), secret = ctx.secretSession(id);
    const back = '<button type="button" class="btn sm" data-hv-back>All sessions</button>';
    const on = busyNow((x) => x.id === id);
    if (on) return draw(back, `d|b|${id}`, on.html, on.key);
    if (secret) return draw(back, `d|b|${id}`, ctx.oneCover(secret), `d|cover|${id}|${secret.unknown}|${secret.failed}|${secret.gone}`);
    // The one that is on can only be told from the list.
    if (!ctx.sessions && !ctx.listFailed) return draw('', 'd|wait', busy({}, 'the session'), 'd|wait');
    const r = get(`api/history/session?id=${encodeURIComponent(id)}`, 10 * 60000), d = r.data;
    if (!d) return draw(back, `d|b|${id}`, busy(r, 'the session'), `d|${id}|${r.error || 'loading'}`);
    const body = $('hvBody'), width = body.clientWidth, key = `d|${id}|${d.savedAt}|${ctx.fav}|${width}`;
    if (body.drawnKey === key) return;
    const s = d.session, race = s.type === 'race', quali = s.type === 'qualifying';
    for (const x of d.results) x.color = ctx.hex(x.color, '#888');
    const who = Object.fromEntries(d.results.map((x) => [x.num, x]));
    const name = (n, sub) => drv(who[n]?.tla || n, who[n]?.color, sub ? who[n]?.team : '');
    const head = `<div class="hv-hs"><h2>${esc(s.circuit)} ${esc(s.name)}</h2><span class="muted">${source('historical')} ${esc(s.meeting)} · ${s.start ? esc(`${ctx.fmtDay.format(new Date(s.start))} ${s.year}`) : esc(s.year)}${s.round ? ` · round ${esc(s.round)}` : ''}</span></div>
      <button type="button" class="btn sm primary" data-hv-replay="${esc(id)}">${meta?.recorded ? 'Replay' : 'Open the final screen'}</button><button type="button" class="btn sm" data-hv-compare="${esc(id)}">Compare laps</button>${race ? `<button type="button" class="btn sm" data-hv-review="${esc(id)}">Race review</button>` : ''}${back}`;
    const wx = d.weather, sp = (x) => (x ? (x.max - x.min < 0.5 ? ctx.tempStr(x.median) : `${ctx.tempStr(x.min)} to ${ctx.tempStr(x.max)}`) : '–');
    const top = d.best[0], n = d.neutralised, times = (v, one) => `${v} ${one}${v === 1 ? '' : 's'}`;
    const facts = [
      top && ['Fastest lap', `${esc(who[top.num]?.tla || top.num)} ${ctx.fmtLap(top.secs)}`, `lap ${top.lap}${top.compound ? `, ${esc(top.compound.toLowerCase())} ${esc(top.tyreAge)} laps old` : ''}`],
      race && ['Neutralised', n.sc || n.vsc || n.red ? [n.sc && times(n.sc, 'safety car'), n.vsc && times(n.vsc, 'VSC'), n.red && times(n.red, 'red flag')].filter(Boolean).join(', ') : 'Never', s.laps ? `${s.laps} laps` : ''],
      race && d.stops.length && (() => { const q = d.stops.filter((x) => x.still > 0).sort((a, b) => a.still - b.still)[0]; return q ? ['Quickest stop', `${esc(who[q.num]?.tla || q.num)} ${q.still.toFixed(1)} s`, `lap ${q.lap}`] : null; })(),
      wx && ['Track', sp(wx.track), wx.rain ? 'rain during the session' : 'dry'],
      wx && ['Air', sp(wx.air), ''],
    ].filter(Boolean);
    const factHtml = `<div class="hv-facts">${facts.map(([k, v, sub]) => `<div><span>${k}</span><b>${v}</b><span>${sub}</span></div>`).join('')}</div>`;
    const lost = d.missing?.length ? `<p class="cv-note warn-n hv-miss">Not everything of this session is here: ${d.missing.map(esc).join(' ')}</p>` : '';
    const gain = (x) => (x.grid && x.pos && !x.out ? (x.grid > x.pos ? `<span class="gain-up">▲${x.grid - x.pos}</span>` : x.grid < x.pos ? `<span class="gain-down">▼${x.pos - x.grid}</span>` : '<span class="gain-0">–</span>') : '');
    const fast = Math.min(...d.results.map((x) => x.best).filter((v) => v > 0)), nq = d.results.find((x) => x.q)?.q.length || 0, pre = /sprint/i.test(s.name) ? 'SQ' : 'Q';
    const lap = (v, best) => (v ? `<span class="${v === best ? 't-ob b' : ''}">${ctx.fmtLap(v)}</span>` : '<span class="muted">–</span>');
    const cols = race ? '<th class="num-c">Grid</th><th class="num-c">+/−</th><th class="num-c">Gap</th><th class="num-c">Best lap</th><th class="num-c">Stops</th>'
      : quali ? `${Array.from({ length: nq }, (_, i) => `<th class="num-c">${pre}${i + 1}</th>`).join('')}<th class="num-c">Gap</th>` : '<th class="num-c">Best lap</th><th class="num-c">Gap</th><th class="num-c">Laps</th>';
    const bestQ = Array.from({ length: nq }, (_, i) => Math.min(...d.results.map((x) => x.q?.[i]).filter((v) => v > 0)));
    const results = `<div class="table-wrap"><table class="tbl hv-res"><thead><tr><th class="num-c">P</th><th>Driver</th>${cols}</tr></thead><tbody>${d.results.map((x) => `<tr class="${x.tla === ctx.fav ? 'fav' : ''}${x.out ? ' out' : ''}"><td class="num-c b">${x.out ? 'Out' : x.pos ?? '–'}</td><td>${drv(x.tla, x.color, x.team)}</td>${race
      ? `<td class="num-c">${x.grid ?? '–'}</td><td class="num-c">${gain(x)}</td><td class="num-c">${x.out ? `${x.laps} laps` : x.pos === 1 ? 'winner' : esc(x.gap)}</td><td class="num-c">${lap(x.best, fast)}</td><td class="num-c">${x.stops || ''}</td>`
      : quali ? `${x.q.map((v, i) => `<td class="num-c">${lap(v, bestQ[i])}</td>`).join('')}<td class="num-c muted">${x.pos > 1 && x.best ? `+${(x.best - fast).toFixed(3)}` : ''}</td>`
        : `<td class="num-c">${lap(x.best, fast)}</td><td class="num-c muted">${x.best && x.best !== fast ? `+${(x.best - fast).toFixed(3)}` : ''}</td><td class="num-c">${x.laps}</td>`}</tr>`).join('')}</tbody></table></div>`;
    const card = (title, html, hint = '') => `<section class="card"><div class="card-head"><h2>${title}</h2></div><div class="page-body">${html}${hint ? `<p class="hint chart-note">${hint}</p>` : ''}</div></section>`;

    // Pace against the field's: a bar to the left is quicker, to the right slower.
    const span = Math.max(0.2, ...d.pace.map((x) => Math.abs(x.gapPct)));
    const pace = d.pace.length ? card('Pace', `<div class="hv-pace">${d.pace.map((x) => { const w = (Math.min(1, Math.abs(x.gapPct) / span) * 50).toFixed(1); return `<div class="${who[x.num]?.tla === ctx.fav ? 'fav' : ''}" title="${x.n} clean laps">${name(x.num)}<b>${ctx.fmtLap(x.median)}</b><span class="hp-t"><i style="${x.gapPct < 0 ? 'right' : 'left'}:50%;width:${w}%;background:${esc(who[x.num]?.color || '#888')}"></i></span><span class="hp-v">${num(x.gapPct, 2).replace(/^(?=\d)/, '+')}%</span></div>`; }).join('')}</div>`,
      `${kind('derived')} Median of the clean laps, against the field's (${ctx.fmtLap(d.fieldMedian)}). Left is quicker. Drivers with fewer than three clean laps aren't in it. Traffic and strategy count.`) : '';
    const maxLap = Math.max(1, ...d.stints.map((x) => x.to));
    const order = d.results.map((x) => x.num), stintsOf = (nn) => d.stints.filter((x) => x.num === nn && x.to > x.from);
    const rows = order.filter((nn) => stintsOf(nn).length).map((nn) => ({ num: nn, pos: who[nn].pos ?? '', tla: who[nn].tla, color: who[nn].color || '#888', out: Boolean(who[nn].out), fav: who[nn].tla === ctx.fav, ranges: stintsOf(nn).map((x) => ({ ...x, compound: x.compound || 'UNKNOWN' })) }));
    const stints = rows.length ? card('Stints', strategyChart(rows, { totalLaps: s.laps || maxLap, currentLap: 0 })) : '';
    const long = d.stints.filter((x) => x.median && x.clean >= 5).sort((a, b) => a.median - b.median);
    const quick = {};
    for (const x of long) quick[x.compound] ??= x.median;
    const stintTable = long.length ? card('Stint pace', `<div class="table-wrap hv-tall"><table class="tbl"><thead><tr><th>Driver</th><th>Tyre</th><th class="num-c">Laps</th><th class="num-c">Median lap</th>${race ? '<th class="num-c">Against the field</th>' : ''}</tr></thead><tbody>${long.map((x) => `<tr class="${who[x.num]?.tla === ctx.fav ? 'fav' : ''}"><td>${name(x.num)}</td><td>${ctx.tyreChip(x.compound)}${x.fresh ? '' : ' <span class="used">used</span>'}</td><td class="num-c muted">${x.from + 1}–${x.to}</td><td class="num-c${x.median === quick[x.compound] ? ' t-ob b' : ''}">${ctx.fmtLap(x.median)}</td>${race ? `<td class="num-c">${x.drift == null ? '<span class="muted">–</span>' : `${num(x.drift, 3).replace(/^(?=\d)/, '+')} s/lap`}</td>` : ''}</tr>`).join('')}</tbody></table></div>`,
      `${kind('derived')} Stints with five clean laps or more, quickest first; purple is the quickest on that compound.${race ? ' Against the field: how much slower the laps got per lap than everyone\'s in the same laps, a hint of the wear.' : ''}`) : '';
    const still = d.stops.some((x) => x.still != null), qs = Math.min(...d.stops.map((x) => x.still).filter((v) => v > 0)), ql = Math.min(...d.stops.map((x) => x.lane).filter((v) => v > 0));
    const stops = d.stops.length ? card('Pit stops', `<div class="table-wrap hv-tall"><table class="tbl pits"><thead><tr><th class="num-c">Lap</th><th>Driver</th><th>Tyres</th>${still ? '<th class="num-c">Stopped</th>' : ''}<th class="num-c">Pit lane</th></tr></thead><tbody>${[...d.stops].sort((a, b) => a.lap - b.lap).map((x) => `<tr class="${who[x.num]?.tla === ctx.fav ? 'fav' : ''}"><td class="num-c b">${x.lap}</td><td>${name(x.num)}</td><td><span class="tyre-change">${ctx.tyreChip(x.from)}${x.to ? `<span class="arrow">→</span>${ctx.tyreChip(x.to)}` : ''}${x.neutralised ? '<span class="muted">SC</span>' : ''}</span></td>${still ? `<td class="num-c${x.still && x.still === qs ? ' t-ob b' : ''}">${ctx.stopText(x.still) || '<span class="muted">–</span>'}</td>` : ''}<td class="num-c${x.lane && x.lane === ql ? ' t-ob b' : ''}">${ctx.stopText(x.lane) || '<span class="muted">–</span>'}</td></tr>`).join('')}</tbody></table></div>`,
      `${kind('measured')} SC: under a safety car, VSC or red flag.${d.stops.some((x) => x.still == null) ? ' – : F1 sent no time standing still for it.' : ''}`) : '';
    const secs = [0, 1, 2].map((i) => Math.min(...d.best.map((x) => x.s?.[i]).filter((v) => v > 0)));
    const laps = d.best.length ? card('Best laps', `<div class="table-wrap hv-tall"><table class="tbl"><thead><tr><th>Driver</th><th class="num-c">Lap</th><th class="num-c">Time</th><th class="num-c">S1</th><th class="num-c">S2</th><th class="num-c">S3</th><th>Tyre</th></tr></thead><tbody>${d.best.map((x) => `<tr class="${who[x.num]?.tla === ctx.fav ? 'fav' : ''}"><td>${name(x.num)}</td><td class="num-c muted">${x.lap}</td><td class="num-c b">${ctx.fmtLap(x.secs)}</td>${[0, 1, 2].map((i) => `<td class="num-c${x.s?.[i] === secs[i] ? ' t-ob b' : ''}">${x.s ? x.s[i].toFixed(3) : '<span class="muted">–</span>'}</td>`).join('')}<td>${ctx.tyreChip(x.compound)}</td></tr>`).join('')}</tbody></table></div>`,
      `${kind('measured')} The quickest lap with its sectors, as the dashboard saw it. In purple: the best in each sector.`) : '';
    draw(`<div class="hv-head">${head}</div>`, `d|h|${id}|${meta?.recorded}`, `${factHtml}${lost}${results}`, key,
      `<div class="page-2">${race ? `<div class="hv-col">${pace}${stops}</div><div class="hv-col">${stints}${stintTable}${laps}</div>` : `<div class="hv-col">${laps}</div><div class="hv-col">${pace}${stints}${stintTable}</div>`}</div>`);
  }

  function address() { ctx.sync(new URLSearchParams(Object.entries(id ? { id } : tab === 'trends' ? { t: tab, m: tr.metric, y: tr.season, c: tr.code, ...(tr.by === 'team' ? { by: 'team' } : {}), ...(METRICS[tr.metric].tyre ? { compound: tr.compound } : {}), ...(tr.on ? { d: tr.on.join('.') } : {}) } : tab === 'season' ? { t: tab, y: year } : tab === 'circuit' ? { t: tab, ci: cir.circuit, c: cir.code, compound: cir.compound } : Object.fromEntries(Object.entries(f).filter(([, v]) => v))).filter(([, v]) => v))); }
  function show(p) {
    ctx.wantSessions();
    id = p.get('id') || null;
    const known = (o, k) => k != null && Object.hasOwn(o, k), tyre = known(TYRES, p.get('compound')) ? p.get('compound') : '';
    const t = p.get('t');
    tab = TABS.some(([v]) => v === t) ? t : 'sessions';
    if (tab === 'trends') { tr.compound = tyre; tr.by = p.get('by') === 'team' ? 'team' : 'driver'; if (known(METRICS, p.get('m'))) tr.metric = p.get('m'); if (/^\d{4}$/.test(p.get('y') || '')) tr.season = p.get('y'); const c = p.get('c'); tr.code = METRICS[tr.metric].codes.includes(c) ? c : METRICS[tr.metric].pick[0][0]; if (p.get('d')) tr.on = p.get('d').split('.').slice(0, MAX_LINES); }
    else if (tab === 'season') { if (/^\d{4}$/.test(p.get('y') || '')) year = p.get('y'); }
    else if (tab === 'circuit') { cir.compound = tyre; if (p.get('ci')) cir.circuit = p.get('ci'); if (known(CODES, p.get('c'))) cir.code = p.get('c'); }
    else if (!id) for (const k of Object.keys(f)) f[k] = k === 'compound' ? tyre : p.get(k) || '';
  }
  function render() {
    for (const b of root.querySelectorAll('[data-hv-tab]')) { const on = b.dataset.hvTab === (id ? 'sessions' : tab); if (b.getAttribute('aria-selected') !== String(on)) b.setAttribute('aria-selected', on); b.tabIndex = on ? 0 : -1; }
    $('hvP').setAttribute('aria-labelledby', `hvT-${id ? 'sessions' : tab}`);
    root.classList.toggle('hv-one', Boolean(id));
    if (id) detail(); else if (tab === 'trends') trends(); else if (tab === 'season') season(); else if (tab === 'circuit') circuits(); else sessions();
  }
  const open = (t) => { ctx.go('history', { params: t }); window.scrollTo({ top: 0 }); };

  root.addEventListener('click', (e) => {
    const a = e.target.closest('[data-hv-open]');
    if (a && !(e.metaKey || e.ctrlKey || e.shiftKey)) { e.preventDefault(); return open({ id: a.dataset.hvOpen }); }
    const b = e.target.closest('button');
    if (!b) return;
    const x = b.dataset;
    if (x.hvAgain !== undefined) { for (const [u, r] of cache) if (r.error) cache.delete(u); ctx.touch(); }
    else if (x.hvTab) { id = null; tab = x.hvTab; address(); render(); }
    else if (x.hvClear !== undefined) { for (const k of Object.keys(f)) f[k] = ''; $('hvTools').drawnKey = ''; address(); ctx.touch(); }
    else if (x.hvMore !== undefined) { more += PAGE; ctx.touch(); }
    else if (x.hvMetric) { tr.metric = x.hvMetric; if (!METRICS[tr.metric].pick.some(([c]) => c === tr.code)) tr.code = METRICS[tr.metric].pick[0][0]; tr.on = null; address(); ctx.touch(); }
    else if (x.hvLine) { tr.on = tr.on.includes(x.hvLine) ? tr.on.filter((k) => k !== x.hvLine) : [...tr.on, x.hvLine]; if (!tr.on.length) tr.on = null; address(); ctx.touch(); }
    else if (x.hvSort) { const low = COLS.find(([k]) => k === x.hvSort)?.[3]; sort = sort.by === x.hvSort ? { by: x.hvSort, up: !sort.up } : { by: x.hvSort, up: Boolean(low) }; ctx.touch(); }
    else if (x.hvBack !== undefined) { if (window.history.length > 1 && x.hvBack === '1') window.history.back(); else open({}); }
    else if (x.hvReplay) ctx.openSession(x.hvReplay);
    else if (x.hvReview) { ctx.openReview(x.hvReview); window.scrollTo({ top: 0 }); }
    else if (x.hvCompare) ctx.go('compare', { params: { s: x.hvCompare } });
  });
  root.addEventListener('change', (e) => {
    const k = e.target.dataset.hv, v = e.target.value;
    if (!k) return;
    e.target.blur();
    if (k in f) { f[k] = v; more = PAGE; }
    else if (k === 'trSeason') tr.season = v;
    else if (k === 'trCode') tr.code = v;
    else if (k === 'trBy') { tr.by = v; tr.on = null; }
    else if (k === 'trTyre') tr.compound = v;
    else if (k === 'cirTyre') cir.compound = v;
    else if (k === 'year') year = v;
    else if (k === 'circuit') cir.circuit = v;
    else if (k === 'cirCode') cir.code = v;
    address(); ctx.touch();
  });
  root.addEventListener('input', (e) => {
    if (e.target.dataset.hvQ === undefined) return;
    clearTimeout(typing);
    typing = setTimeout(() => { f.q = e.target.value.trim(); more = PAGE; address(); ctx.touch(); }, 250);
  });
  root.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: -1, ArrowRight: 1 }[e.key];
    if (!step || !e.target.closest('.hv-tabs')) return;
    const i = TABS.findIndex(([v]) => v === tab), n = TABS[(i + step + TABS.length) % TABS.length][0];
    root.querySelector(`[data-hv-tab="${n}"]`).click();
    root.querySelector(`[data-hv-tab="${n}"]`).focus();
  });
  return { show, render, hide() { clearTimeout(typing); } };
}
