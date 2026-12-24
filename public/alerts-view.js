// Alerts: what the server noticed (safety cars, stops, penalties …) as a history behind the bell, as
// messages in the page, and as notifications. Nothing shows before the broadcast delay has reached
// it, and nothing from a session that spoiler-free hides. What counts is set per device; Discord has
// rules of its own on the server.
import { ask } from './ask.js';
import { CATEGORIES, defaultRules, matches, validateRules } from './notify-rules.js';
import { patch } from './charts.js';

const KEEP = 500, FRESH = 2 * 60000, TOASTS = 4;
const GROUPS = [['all', 'All'], ['track', 'Track'], ['pit', 'Pit stops'], ['position', 'Positions'], ['stewards', 'Stewards'], ['other', 'Other']];
const GROUP_OF = { sc: 'track', vsc: 'track', red: 'track', yellow: 'track', green: 'track', pit: 'pit', position: 'position', penalty: 'stewards', investigation: 'stewards' };
const FLAG = { sc: 'SC', vsc: 'SC', red: 'RED', yellow: 'YELLOW', green: 'GREEN', session: 'CHEQUERED' };

const bytes = (b64) => Uint8Array.from(atob(b64.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(b64.length / 4) * 4, '=')), (c) => c.charCodeAt(0));
const isApple = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const standalone = () => window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

export function createAlerts(ctx, { btn, count, dialog, toasts }) {
  const { esc, store } = ctx;
  const all = new Map();   // id → event that may be shown
  let waiting = [];        // events the delay hasn't reached: { e, quiet }
  const known = new Set(); // every id seen, shown or waiting
  let server = null, err = null;
  const born = Date.now(); // of this page
  let connectedAt = 0;     // the moment on screen when the live feed was last picked up
  let rules = validateRules(store.get('alertRules', {})).rules || defaultRules();
  let readAt = store.get('alertsRead', 0) || (store.set('alertsRead', Date.now()), Date.now());
  let tab = 'events', group = 'all', mine = false;
  let local = store.get('alertsNotify', false);        // notifications while the page is in the background
  let push = store.get('alertsPush', null);            // { id, delay }, once this browser is subscribed
  let busy = '', note = '', dNote = '', dConf = null, dRules = null, dDirty = false;

  // ---------- events ----------
  const liveNow = () => ctx.liveNow();
  const sessionOf = (e) => ctx.sessions?.find((s) => s.key === e.session || s.id === e.session) || null;
  // Would this give away a session that hasn't been watched? The one running on the live screen is
  // being watched; any other goes by the watched list.
  function covered(e) {
    if (ctx.status?.demo) return false;
    const s = sessionOf(e), here = !ctx.viewing && (e.session === ctx.sessionKey() || (s && s.key === ctx.sessionKey()));
    if (here) return ctx.spoilerHold();
    if (ctx.hiddenSession(e.session) || (s && ctx.hiddenSession(s.id))) return true;
    return !s && ctx.listStale(); // one that ended while this page was away isn't in the list yet
  }
  // `backfill`: from the server's history after connecting. What the screen had passed by then is no
  // news there, but a notification that a hidden page missed while it was cut off still comes.
  function add(e, backfill) {
    if (!e?.id || known.has(e.id)) return;
    known.add(e.id);
    const quiet = backfill && e.t <= connectedAt;
    waiting.push({ e, quiet, missed: quiet && e.t > born });
    if (known.size > KEEP * 4) { const keep = new Set([...all.keys(), ...waiting.map((w) => w.e.id)]); for (const k of known) if (!keep.has(k)) known.delete(k); }
  }
  function tick() {
    const now = liveNow();
    if (waiting.length) {
      const due = waiting.filter((w) => w.e.t <= now).sort((a, b) => a.e.t - b.e.t);
      if (due.length) {
        waiting = waiting.filter((w) => w.e.t > now);
        for (const { e, quiet, missed } of due) {
          all.set(e.id, e);
          if ((quiet && !missed) || now - e.t >= FRESH || ctx.viewing || !matches(rules, e) || covered(e)) continue;
          if (quiet) tell(e); else announce(e);
        }
        while (all.size > KEEP) all.delete([...all.values()].reduce((a, b) => (b.t < a.t ? b : a)).id);
      }
    }
    const n = unread().length;
    const text = n > 99 ? '99+' : String(n || '');
    if (count.textContent !== text) { count.textContent = text; count.hidden = !n; btn.setAttribute('aria-label', n ? `Alerts, ${n} new` : 'Alerts'); }
    if (dialog.open) render();
  }
  const unread = () => [...all.values()].filter((e) => e.t > readAt && matches(rules, e) && !covered(e));

  // ---------- telling about one ----------
  function announce(e) {
    toast({ title: e.title, body: e.body, severity: e.severity, category: e.category });
    tell(e);
  }
  const unwatched = () => document.visibilityState === 'hidden';
  const tell = (e) => { if (local && !push && unwatched()) notify(e); };
  function toast({ title, body = '', severity = 'info', category = '' }) {
    const el = document.createElement('div');
    el.className = `toast s-${severity}`;
    if (severity === 'critical') el.setAttribute('role', 'alert');
    el.innerHTML = `${mark(category)}<span class="ts-t"><b>${esc(title)}</b>${body ? `<span>${esc(body)}</span>` : ''}</span><button type="button" class="x-btn" aria-label="Dismiss">✕</button>`;
    let timer = null;
    const since = Date.now();
    const go = () => { clearTimeout(timer); el.remove(); };
    const start = () => { timer = setTimeout(go, severity === 'critical' ? 15000 : 8000); };
    el.addEventListener('pointerenter', () => clearTimeout(timer));
    el.addEventListener('pointerleave', start);
    el.querySelector('button').addEventListener('click', go);
    toasts.append(el);
    while (toasts.children.length > TOASTS) toasts.firstChild.remove();
    if (!unwatched()) return start();
    // Nobody is looking: it waits for them, unless it's old by then.
    const back = () => { if (unwatched()) return; document.removeEventListener('visibilitychange', back); if (Date.now() - since > FRESH) go(); else start(); };
    document.addEventListener('visibilitychange', back);
  }
  async function notify(e) {
    const opts = { body: e.body || '', tag: e.id, icon: 'icon-192.png', data: { url: './' } };
    try {
      const reg = await navigator.serviceWorker?.getRegistration();
      if (reg) await reg.showNotification(e.title, opts); else new Notification(e.title, opts); // Android only takes the first
    } catch {}
  }

  // ---------- the server's side ----------
  async function load() {
    try {
      const last = Math.max(0, ...[...all.values(), ...waiting.map((w) => w.e)].map((e) => e.t));
      const d = await ctx.getJson(`api/alerts?since=${last}&limit=200`);
      server = d; err = null;
      for (const e of d.events || []) add(e, true); // history, not news
    } catch (e) { err = e.message; }
    ctx.touch();
  }
  // The subscription may have gone: cleared by the browser, or dropped by the server.
  async function checkPush() {
    if (!push || !('serviceWorker' in navigator)) return;
    const reg = await navigator.serviceWorker.getRegistration().catch(() => null);
    const sub = await reg?.pushManager?.getSubscription().catch(() => null);
    if (!sub) { push = null; store.set('alertsPush', null); ctx.touch(); }
  }
  const call = async (method, url, body, secret = false) => {
    const opts = { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
    const res = secret ? await ctx.send(opts, url) : await ask(url, opts);
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(d.error || `HTTP ${res.status}`), { status: res.status });
    return d;
  };
  // Why this device can't get notifications, or null.
  function cant(kind) {
    if (!window.isSecureContext) return 'Browsers only allow notifications on an https address, and this one isn\'t. Open the dashboard at its https address.';
    if (isApple() && !standalone()) return 'On an iPhone or iPad this works once the page is on the Home Screen: tap Share, then Add to Home Screen, and open it from there.';
    if (!('Notification' in window)) return 'This browser has no notifications.';
    if (Notification.permission === 'denied') return 'Notifications are blocked for this address. Allow them in the browser\'s settings for this site, then reload.';
    if (kind === 'push') {
      if (!('serviceWorker' in navigator) || !('PushManager' in window)) return 'This browser can\'t receive notifications while the page is closed.';
      if (server && !server.push?.available) return server.push?.reason || 'Not available on this server.';
      if (!server) return err ? `Couldn't ask the server: ${err}` : 'Asking the server…';
    }
    return null;
  }
  async function allow() {
    if (Notification.permission !== 'granted') await Notification.requestPermission();
    if (Notification.permission !== 'granted') throw new Error('Notifications weren\'t allowed.');
  }
  async function act(name, fn) {
    if (busy) return;
    busy = name; note = '';
    render();
    try { note = (await fn()) || ''; } catch (e) { note = e.message; }
    busy = '';
    render();
  }
  async function pushOn() {
    await allow();
    await navigator.serviceWorker.register('sw.js');
    const reg = await navigator.serviceWorker.ready;
    const key = bytes(server.push.publicKey);
    let sub = await reg.pushManager.getSubscription();
    // Made for another key (a new server, say): it would never arrive.
    if (sub?.options?.applicationServerKey) { const k = new Uint8Array(sub.options.applicationServerKey); if (k.length !== key.length || k.some((v, i) => v !== key[i])) { await sub.unsubscribe(); sub = null; } }
    sub ||= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }).catch((e) => { throw new Error(`The browser couldn't set it up (${e.message}).`); });
    const delay = Math.min(120, Math.round(ctx.delay));
    const d = await call('POST', 'api/alerts/push', { subscription: sub.toJSON(), rules, delay });
    push = { id: d.id, delay };
    store.set('alertsPush', push);
    return 'On. This device now gets alerts while the page is closed.';
  }
  async function pushOff() {
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = await reg?.pushManager.getSubscription();
    if (sub) { await call('DELETE', 'api/alerts/push', { id: push.id, endpoint: sub.endpoint }).catch(() => {}); await sub.unsubscribe(); }
    push = null;
    store.set('alertsPush', null);
    return 'Off.';
  }
  let pushTimer = null;
  function pushRules() { // the server filters pushes, so it needs to know what this device wants
    if (!push) return;
    clearTimeout(pushTimer);
    pushTimer = setTimeout(async () => {
      try {
        const sub = await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription();
        if (!sub) return checkPush();
        await call('PUT', 'api/alerts/push', { id: push.id, endpoint: sub.endpoint, rules, delay: push.delay });
        note = '';
      } catch (e) {
        if (e.status === 404) { push = null; store.set('alertsPush', null); note = 'The server no longer knew this device. Turn it on again.'; } else note = `Couldn't save this for notifications: ${e.message}`;
      }
      render();
    }, 600);
  }
  async function loadDiscord() {
    try { const d = await ctx.getJson('api/alerts/config'); dConf = d; if (!dDirty) dRules = { delay: 0, ...defaultRules(), ...(d.discord?.rules || {}) }; } catch (e) { dConf = { error: e.message }; }
    render();
  }
  async function saveDiscord(change, done) {
    if (busy) return;
    const typed = q('alUrl')?.value || '';
    let failed = false;
    busy = 'discord'; dNote = 'Saving…'; render();
    try { dConf = await call('PUT', 'api/alerts/config', { discord: change }, true); dDirty = false; dNote = done; } catch (e) { dNote = e.message; failed = true; }
    busy = '';
    await loadDiscord();
    if (failed && q('alUrl')) q('alUrl').value = typed; // to correct, not to type again
  }

  // ---------- panel ----------
  const mark = (c) => `<span class="al-m ${FLAG[c] ? `flag ${FLAG[c]}` : `m-${esc(c)}`}" aria-hidden="true"></span>`;
  function shell() {
    dialog.innerHTML = `<div class="settings-inner al">
      <div class="card-head al-head"><div class="tabs" role="tablist" aria-label="Alerts">
        <button type="button" role="tab" id="alT1" data-al-tab="events" aria-controls="alP1">Alerts</button><button type="button" role="tab" id="alT2" data-al-tab="settings" aria-controls="alP2">Settings</button></div>
        <button type="button" class="icon-btn" data-al-close aria-label="Close">✕</button></div>
      <div role="tabpanel" id="alP1" aria-labelledby="alT1"><div class="al-filter" id="alFilter"></div><div id="alList"></div></div>
      <div role="tabpanel" id="alP2" aria-labelledby="alT2"><section class="al-sec" id="alMine"></section><section class="al-sec" id="alDevice"></section><section class="al-sec" id="alDiscord"></section></div></div>`;
  }
  const q = (id) => dialog.querySelector(`#${id}`);
  const toggle = (k, on, label, sub = '', off = false) => `<button type="button" class="sw-row" role="switch" aria-checked="${on}" data-al="${k}"${off ? ' disabled' : ''}><span><b>${label}</b>${sub ? `<span class="hint">${sub}</span>` : ''}</span><span class="swt"></span></button>`;
  // The same controls for this device and for Discord; `w` says whose they are.
  function ruleFields(w, r) {
    const ds = ctx.runningOrder().map(([n]) => ({ tla: ctx.tlaOf(n), color: ctx.colorOf(n) }));
    const tlas = [...new Set([...ds.map((d) => d.tla), ...(ctx.standings?.drivers || []).map((d) => d.code).filter(Boolean), ...r.drivers.list])];
    const sel = r.drivers.mode === 'selected';
    return `<div class="al-cats" role="group" aria-label="What to tell about">${CATEGORIES.map((c) => `<button type="button" class="al-cat" role="checkbox" aria-checked="${r.categories[c.id]}" data-al="${w}:cat:${c.id}">${mark(c.id)}<span>${esc(c.label)}</span></button>`).join('')}</div>
      ${r.categories.position ? `<div class="al-line"><span>Position changes of at least</span><span class="lw"><button type="button" data-al="${w}:places:-1" aria-label="Fewer"${r.minPlaces <= 1 ? ' disabled' : ''}>−</button><b>${r.minPlaces}</b><button type="button" data-al="${w}:places:1" aria-label="More"${r.minPlaces >= 10 ? ' disabled' : ''}>+</button></span></div>` : ''}
      <div class="al-line"><span>Stops, positions and stewards for</span><span class="chips"><button type="button" class="chip-btn${sel ? '' : ' on'}" aria-pressed="${!sel}" data-al="${w}:who:all">Everyone</button><button type="button" class="chip-btn${sel ? ' on' : ''}" aria-pressed="${sel}" data-al="${w}:who:selected">Some drivers</button></span></div>
      ${sel ? `<div class="cv-chips al-drv">${tlas.map((t) => { const on = r.drivers.list.includes(t), d = ds.find((x) => x.tla === t); return `<button type="button" class="drv-chip${on ? ' on' : ''}" aria-pressed="${on}" data-al="${w}:drv:${esc(t)}"><span class="bar" style="background:${esc(d?.color || 'var(--line)')}"></span>${esc(t)}</button>`; }).join('')}</div>${r.drivers.list.length ? '' : '<p class="hint">Nobody picked yet, so only alerts about the whole race come through.</p>'}` : ''}`;
  }
  const delayField = (w, v) => `<div class="al-line"><label for="al-${w}-delay">Wait before sending</label><span class="al-delay"><input id="al-${w}-delay" class="sel" type="number" inputmode="numeric" min="0" max="120" step="1" value="${v}" data-al-delay="${w}"> s</span></div>`;

  function render() {
    if (!dialog.open || !dialog.firstElementChild) return;
    for (const b of dialog.querySelectorAll('[data-al-tab]')) { const on = b.dataset.alTab === tab; b.setAttribute('aria-selected', on); b.tabIndex = on ? 0 : -1; }
    q('alP1').hidden = tab !== 'events'; q('alP2').hidden = tab !== 'settings';
    if (tab === 'events') {
      const evs = [...all.values()].sort((a, b) => b.t - a.t);
      const open = evs.filter((e) => !covered(e));
      const hidden = new Map();
      for (const e of evs) if (covered(e)) { const s = sessionOf(e); hidden.set(e.session, { s, n: (hidden.get(e.session)?.n || 0) + 1 }); }
      const list = open.filter((e) => (group === 'all' || (GROUP_OF[e.category] || 'other') === group) && (!mine || e.tlas?.includes(ctx.fav)));
      patch(q('alFilter'), `${group}|${mine}|${ctx.fav}`, `<div class="chips" role="group" aria-label="Filter">${GROUPS.map(([v, l]) => `<button type="button" class="chip-btn${group === v ? ' on' : ''}" aria-pressed="${group === v}" data-al="group:${v}">${l}</button>`).join('')}${ctx.fav ? `<button type="button" class="chip-btn${mine ? ' on' : ''}" aria-pressed="${mine}" data-al="mine">★ ${esc(ctx.fav)}</button>` : ''}</div>`);
      const cut = Number(dialog.dataset.readAt) || readAt;
      patch(q('alList'), JSON.stringify([list.map((e) => e.id), [...hidden].map(([k, v]) => [k, v.n]), err, cut, Boolean(server), ctx.sessions?.length]), () => {
        const cover = [...hidden.values()].map(({ s, n }) => `<div class="empty spoiler"><span>🙈 ${n} alert${n === 1 ? '' : 's'} from <b>${esc(s ? ctx.sesLabel(s) : 'a session you haven\'t watched')}</b> ${n === 1 ? 'is' : 'are'} hidden while spoiler-free is on.</span>${s ? `<button type="button" class="btn sm" data-reveal="${esc(s.id)}">Show anyway</button>` : ''}</div>`).join('');
        if (!list.length) return cover + (err && !server ? `<div class="empty">Couldn't load the alerts: ${esc(err)}</div>` : !server ? '<div class="empty">Loading…</div>' : hidden.size ? '' : server.off ? '<div class="empty">Alerts are switched off on the server (ALERTS=0).</div>' : `<div class="empty">${open.length ? 'Nothing here with this filter.' : 'Nothing yet. Safety cars, flags, stops, position changes and penalties are listed here as they happen.'}</div>`);
        let last = null;
        return `${cover}<ol class="al-list">${list.slice(0, 200).map((e) => {
          const s = sessionOf(e), day = `${s ? ctx.sesLabel(s) : e.sessionName || ''} · ${ctx.fmtDay.format(new Date(e.t))}`.replace(/^ · /, '');
          const h = day === last ? '' : `<li class="al-day">${esc(day)}</li>`;
          last = day;
          return `${h}<li class="${e.t > cut ? 'new' : ''}"><time>${ctx.fmtTimeSec.format(new Date(e.t))}</time>${mark(e.category)}<span class="al-t"><b>${esc(e.title)}</b>${e.body ? `<span>${esc(e.body)}</span>` : ''}</span></li>`;
        }).join('')}</ol>`;
      });
      return;
    }
    // Settings
    patch(q('alMine'), JSON.stringify([rules, ctx.runningOrder().length, ctx.standings?.round]), () => `<h3>In this page</h3>${toggle('mine:on', rules.enabled, 'Show alerts', 'As short messages, and counted on the bell. Saved on this device.')}${rules.enabled ? ruleFields('mine', rules) : ''}`);
    const noLocal = cant('local'), noPush = cant('push');
    patch(q('alDevice'), JSON.stringify([noLocal, noPush, local, push, busy, note, rules.enabled]), () => `<h3>Notifications on this device</h3>
      ${toggle('local', local && !noLocal, 'While the page is in the background', '', Boolean(noLocal || busy))}
      ${noLocal ? `<p class="al-why">${esc(noLocal)}</p>` : ''}
      ${toggle('push', Boolean(push), 'Also when the page is closed', '', Boolean((noPush && !push) || busy))}
      ${noPush && noPush !== noLocal ? `<p class="al-why">${esc(noPush)}</p>` : ''}
      ${push ? `${delayField('push', push.delay)}<button type="button" class="btn sm" data-al="pushTest"${busy ? ' disabled' : ''}>Send a test</button>` : ''}
      <p class="hint">Both use the choices above. In the background, the page keeps to your broadcast delay and to spoiler-free. With the page closed, the server sends them: those don't follow spoiler-free, they only wait the delay you set${push ? ' here' : ' once it\'s on'}.</p>
      ${busy && busy !== 'discord' ? '<p class="hint" role="status">Working…</p>' : note ? `<p class="al-note" role="status">${esc(note)}</p>` : ''}`);
    const d = dConf?.discord;
    patch(q('alDiscord'), JSON.stringify([dConf, dRules, dDirty, busy === 'discord', dNote]), () => `<h3>Discord</h3>
      ${!dConf ? '<p class="hint">Loading…</p>' : dConf.error ? `<p class="al-why">Couldn't load the Discord settings: ${esc(dConf.error)}</p>` : d.available === false ? `<p class="al-why">${ctx.status?.demo ? 'Not in demo mode.' : 'Alerts are switched off on the server (ALERTS=0).'}</p>` : `
      ${d.configured ? toggle('discord:on', d.enabled, 'Send to Discord', d.source === 'env' ? 'The webhook is set in the server\'s settings (DISCORD_WEBHOOK_URL).' : 'A webhook is saved on the server.', busy === 'discord') : '<p class="hint">Posts alerts in a Discord channel, for everyone in it. In Discord: channel settings, Integrations, Webhooks, New Webhook, Copy Webhook URL.</p>'}
      ${d.source === 'env' ? '' : `<label class="cv-f"><span>${d.configured ? 'Replace the webhook' : 'Webhook URL'}</span><input id="alUrl" class="sel wide" type="password" autocomplete="off" spellcheck="false" placeholder="https://discord.com/api/webhooks/…"></label>
      <div class="row"><button type="button" class="btn sm primary" data-al="discord:url">${d.configured ? 'Replace' : 'Save webhook'}</button>${d.configured ? '<button type="button" class="btn sm" data-al="discord:remove">Remove</button>' : ''}</div><p class="hint">Once saved it isn't shown again, not even here.</p>`}
      ${d.problem ? `<p class="al-why">Last time it didn't work: ${esc(d.problem)}</p>` : ''}
      ${d.configured ? `${ruleFields('discord', dRules)}${delayField('discord', dRules.delay ?? 0)}<div class="row"><button type="button" class="btn sm primary" data-al="discord:save"${dDirty ? '' : ' disabled'}>Save changes</button><button type="button" class="btn sm" data-al="discord:test">Send a test</button></div>` : ''}
      <p class="hint">These messages don't follow spoiler-free: they only wait the delay you set${d.configured ? ' above' : ' once there is a webhook'}, for everyone in the channel.</p>
      ${dConf.needSecret ? '<p class="hint">Changing this needs the dashboard\'s secret.</p>' : ''}`}
      ${dNote ? `<p class="al-note" role="status">${esc(dNote)}</p>` : ''}`);
  }
  function setRules(next) { rules = validateRules(next).rules || rules; store.set('alertRules', rules); pushRules(); render(); }
  function change(r, what, v) {
    const n = ctx.clone(r);
    if (what === 'cat') n.categories[v] = !n.categories[v];
    else if (what === 'places') n.minPlaces = Math.min(10, Math.max(1, n.minPlaces + Number(v)));
    else if (what === 'who') { n.drivers.mode = v; if (v === 'selected' && !n.drivers.list.length && ctx.fav) n.drivers.list = [ctx.fav]; }
    else if (what === 'drv') n.drivers.list = n.drivers.list.includes(v) ? n.drivers.list.filter((x) => x !== v) : [...n.drivers.list, v];
    return n;
  }
  function showTab(t) {
    tab = t;
    if (t === 'settings' && !dConf) loadDiscord();
    render();
    dialog.querySelector('.settings-inner').scrollTop = 0;
  }
  function open() {
    if (!dialog.firstElementChild) shell();
    dialog.dataset.readAt = readAt; // what was new when it opened stays marked
    dialog.showModal();
    if (tab === 'events') markRead();
    if (!server || err) load();
    if (tab === 'settings') loadDiscord();
    render();
    dialog.querySelector('[aria-selected="true"]')?.focus();
  }
  function markRead() { readAt = Math.max(readAt, Math.min(Date.now(), liveNow())); store.set('alertsRead', readAt); ctx.touch(); }
  btn.addEventListener('click', open);
  dialog.addEventListener('close', markRead);
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) return dialog.close(); // beside the panel
    const t = e.target.closest('[data-al-tab]');
    if (t) return showTab(t.dataset.alTab);
    if (e.target.closest('[data-al-close]')) return dialog.close();
    const b = e.target.closest('[data-al]');
    if (!b) return;
    const [a, what, v] = b.dataset.al.split(':');
    if (a === 'group') { group = what; render(); }
    else if (a === 'mine' && !what) { mine = !mine; render(); }
    else if (a === 'mine') setRules(what === 'on' ? { ...rules, enabled: !rules.enabled } : change(rules, what, v));
    else if (a === 'local') act('local', async () => { if (!local) await allow(); local = !local; store.set('alertsNotify', local); return ''; });
    else if (a === 'push') act('push', push ? pushOff : pushOn);
    else if (a === 'pushTest') act('test', async () => { await call('POST', 'api/alerts/test', { channel: 'push', id: push.id }); return 'Sent. It should arrive in a few seconds.'; });
    else if (a === 'discord') {
      if (what === 'on') saveDiscord({ enabled: !dConf.discord.enabled }, dConf.discord.enabled ? 'Off.' : 'On.');
      else if (what === 'url') { const u = q('alUrl').value.trim(); if (!u) { dNote = 'Paste the webhook URL first.'; render(); } else saveDiscord({ url: u, enabled: true }, 'Webhook saved. Send a test to see it arrive.'); }
      else if (what === 'remove') saveDiscord({ url: null }, 'Webhook removed.');
      else if (what === 'save') saveDiscord({ rules: dRules }, 'Saved.');
      else if (what === 'test') { (async () => { busy = 'discord'; dNote = 'Sending…'; render(); try { await call('POST', 'api/alerts/test', { channel: 'discord' }, true); dNote = 'Sent. Look in the Discord channel.'; } catch (x) { dNote = x.message; } busy = ''; render(); })(); }
      else { dRules = change(dRules, what, v); dDirty = true; render(); }
    }
  });
  dialog.addEventListener('change', (e) => {
    const w = e.target.dataset.alDelay;
    if (!w) return;
    const v = Math.min(120, Math.max(0, Math.round(Number(e.target.value) || 0)));
    e.target.value = v;
    if (w === 'push') { push = { ...push, delay: v }; store.set('alertsPush', push); pushRules(); } else { dRules = { ...dRules, delay: v }; dDirty = true; }
    render();
  });
  dialog.addEventListener('keydown', (e) => {
    if (!e.target.closest('[role=tablist]') || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    showTab(tab === 'events' ? 'settings' : 'events');
    dialog.querySelector('[aria-selected="true"]').focus();
  });
  checkPush();
  return { tick, toast, connected: () => { connectedAt = liveNow(); return load(); }, event: (e) => add(e, false) };
}
