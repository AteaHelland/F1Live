// Profiles: named arrangements of the live screen, kept on the server for every device. Which one is
// in use is this device's own choice, and none is where everyone starts. This module keeps the list,
// the one in use (and its unsaved arrangement) and the menu; app.js places the cards.
import { ask as request } from './ask.js';
import { builtinProfile, builtinProfiles, cleanName, exportProfile, importProfile, isBuiltin, MAX_FILE } from './profiles.js';

const DENSITY = [['normal', 'Normal'], ['compact', 'Tight'], ['large', 'Large']];
const HEADER = [['full', 'Full'], ['slim', 'Slim']];
const INSIGHTS = [['cards', 'A card each'], ['tabs', 'One card']];

export function createProfiles(ctx, { menu, btn, dialog, onChange, arrange, viewMode, setViewMode, currentLayout }) {
  const { esc, store, clone } = ctx;
  let list = builtinProfiles(), rev = null, err = null, loaded = false, msg = '';
  let activeId = store.get('profile', '');
  let active = activeId ? store.get('profileCopy', null) : null; // as last seen, for a start without waiting
  if (active?.id !== activeId) active = builtinProfile(activeId);
  // A change the server didn't take: kept on this device until it does, or until it's thrown away.
  // { profile, from }: from is the server's version it was made on.
  let unsaved = store.get('profileUnsaved', null);
  const keep = (u) => { unsaved = u; store.set('profileUnsaved', u); };
  if (unsaved?.profile?.id === activeId && active) active = unsaved.profile;
  let draft = null, began = ''; // { wide, narrow } while arranging, and what it began from

  // ---------- the server's copy ----------
  async function api(method, path = '', body) {
    const res = await request(`api/profiles${path}`, { method, cache: 'no-store', headers: { 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const d = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(d.error || `HTTP ${res.status}`), { status: res.status, data: d });
    return d;
  }
  async function load() {
    try {
      const d = await api('GET');
      list = d.profiles; rev = d.rev; err = null; loaded = true;
      if (activeId) {
        const p = list.find((x) => x.id === activeId);
        if (!p && draft) { list = [...list, active]; } // told on Done
        else if (!p) use('', `The profile that was in use is gone: it was deleted on another device.`);
        else if (unsaved?.profile.id === activeId) ; // the change made here stays on screen
        else if (JSON.stringify(p) !== JSON.stringify(active)) { active = p; store.set('profileCopy', p); if (!draft) onChange(); }
      }
    } catch (e) { err = e.message; }
    render();
  }
  function use(id, note = '') {
    msg = note;
    activeId = id;
    active = id ? clone((unsaved?.profile.id === id && unsaved.profile) || list.find((p) => p.id === id) || builtinProfile(id)) : null;
    if (id && !active) { activeId = ''; }
    draft = null;
    store.set('profile', activeId);
    store.set('profileCopy', active);
    onChange();
    render();
  }
  // Save a change to the profile in use; someone else may have changed it meanwhile.
  async function put(p, again = false) {
    try {
      const d = await api('PUT', `/${encodeURIComponent(p.id)}`, { rev, profile: { name: p.name, base: p.base, layout: p.layout, options: p.options } });
      rev = d.rev;
      list = list.map((x) => (x.id === d.profile.id ? d.profile : x));
      if (activeId === d.profile.id) { active = d.profile; store.set('profileCopy', active); }
      msg = '';
      if (unsaved?.profile.id === d.profile.id) keep(null);
      onChange(); render();
      return true;
    } catch (e) {
      if (e.status === 409 && !again) {
        // Another profile was saved in between: that's no conflict with this one.
        const before = JSON.stringify(list.find((x) => x.id === p.id));
        const d = await api('GET').catch(() => null);
        if (d) {
          const theirs = d.profiles.find((x) => x.id === p.id);
          list = d.profiles; rev = d.rev;
          if (theirs && JSON.stringify(theirs) === before) return put(p, true);
          return conflict(p, theirs);
        }
      }
      keep({ profile: p, from: unsaved?.profile.id === p.id ? unsaved.from : JSON.stringify(list.find((x) => x.id === p.id)) });
      fail('Couldn\'t save the profile', new Error(`${e.message}${/[.!?]$/.test(e.message) ? '' : '.'} The change is kept on this device; save it again from the profile menu.`));
      return false;
    }
  }
  const fail = (what, e) => { msg = `${what}: ${e.message}`; if (!dialog.open && menu.hidden) ctx.toast?.({ title: what, body: e.message, severity: 'warn' }); render(); };
  async function create(profile) {
    try {
      const d = await api('POST', '', { profile });
      rev = d.rev;
      if (!list.some((x) => x.id === d.profile.id)) list = [...list, d.profile];
      return d.profile;
    } catch (e) { fail('Couldn\'t save the profile', e); return null; }
  }
  const freeName = (name) => {
    let n = name, i = 2;
    while (list.some((p) => p.name.toLowerCase() === n.toLowerCase())) n = `${name.slice(0, 36)} ${i++}`;
    return n;
  };

  // ---------- small dialogs ----------
  // One dialog element for a name, a yes or no, and a choice. Resolves with the button's value.
  function ask({ title, text = '', input = null, buttons }) {
    return new Promise((done) => {
      dialog.innerHTML = `<form method="dialog" class="settings-inner"><div class="card-head"><h2>${esc(title)}</h2><button class="icon-btn" value="" aria-label="Close">✕</button></div>
        <div class="field">${text ? `<p class="pd-text">${esc(text)}</p>` : ''}${input != null ? `<label class="cv-f"><span>Name</span><input class="sel wide pd-in" maxlength="40" value="${esc(input)}" autocomplete="off"></label><span class="hint pd-err" role="alert"></span>` : ''}
        <div class="row pd-row">${buttons.map(([v, l, c]) => `<button class="btn ${c || ''}" value="${v}">${esc(l)}</button>`).join('')}</div></div></form>`;
      const box = dialog.querySelector('input'), form = dialog.querySelector('form');
      dialog.returnValue = '';
      form.addEventListener('submit', (e) => {
        if (box && e.submitter?.value === 'ok' && !cleanName(box.value)) { e.preventDefault(); dialog.querySelector('.pd-err').textContent = 'Give it a name.'; box.focus(); }
      });
      // Enter in the field is the main button, not the ✕ that comes first.
      box?.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); dialog.querySelector('.btn.primary')?.click(); } });
      dialog.addEventListener('close', () => done(dialog.returnValue ? { value: dialog.returnValue, name: box ? cleanName(box.value) : null } : null), { once: true });
      dialog.showModal();
      (box || dialog.querySelector('.btn')).focus();
      box?.select();
    });
  }
  async function conflict(mine, theirs) {
    const r = await ask({ title: 'Changed on another device', text: `"${mine.name}" was ${theirs ? 'changed' : 'deleted'} on another device while you were arranging it here.`,
      buttons: [...(theirs ? [['theirs', 'Use that version'], ['mine', 'Keep mine', 'primary']] : []), ['copy', 'Save mine as a copy', theirs ? '' : 'primary']] });
    if (r?.value === 'mine') return put(mine, true);
    if (r?.value === 'copy') { const p = await create({ name: freeName(`${mine.name} copy`), base: mine.base, layout: mine.layout, options: mine.options }); if (p) use(p.id); return Boolean(p); }
    if (unsaved?.profile.id === mine.id) keep(null);
    use(theirs ? mine.id : '');
    return false;
  }

  // ---------- what the menu does ----------
  const acts = {
    async save() {
      const u = unsaved;
      if (!u) return;
      try {
        const d = await api('GET'), theirs = d.profiles.find((x) => x.id === u.profile.id);
        list = d.profiles; rev = d.rev;
        if (JSON.stringify(theirs) === u.from) await put(u.profile); else if (await conflict(u.profile, theirs)) keep(null);
      } catch (e) { fail('Couldn\'t save the profile', e); }
    },
    drop() { const id = unsaved?.profile.id; keep(null); if (id && id === activeId) use(list.some((p) => p.id === id) ? id : ''); else render(); },
    async rename() { const r = await ask({ title: 'Rename profile', input: active.name, buttons: [['ok', 'Rename', 'primary']] }); if (r?.name && r.name !== active.name) put({ ...active, name: r.name }); },
    async duplicate() { const r = await ask({ title: 'Duplicate profile', input: freeName(`${active.name} copy`), buttons: [['ok', 'Duplicate', 'primary']] }); if (!r) return; const p = await create({ name: r.name, base: active.base, layout: active.layout, options: active.options }); if (p) use(p.id); },
    async create() {
      const r = await ask({ title: 'New profile', text: active ? '' : 'Starts with the cards as they are on this screen.', input: freeName('My profile'), buttons: [['ok', 'Create', 'primary']] });
      if (!r) return;
      const p = await create({ name: r.name, base: 'custom', ...(active ? { layout: active.layout, options: active.options } : currentLayout()) });
      if (p) { use(p.id); }
    },
    async reset() {
      const r = await ask({ title: `Reset ${active.name}`, text: 'Its cards, sizes and options go back to how they were made, on every device.', buttons: [['ok', 'Reset', 'primary']] });
      if (r) remove(false);
    },
    async delete() {
      const r = await ask({ title: `Delete ${active.name}`, text: 'It goes for every device. Export it first if you may want it back.', buttons: [['ok', 'Delete', 'primary']] });
      if (r) remove(true);
    },
    export() {
      const blob = new Blob([JSON.stringify(exportProfile(active), null, 1)], { type: 'application/json' });
      const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(blob), download: `f1live-${active.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'profile'}.json` });
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    },
    import() {
      const f = Object.assign(document.createElement('input'), { type: 'file', accept: '.json,application/json' });
      f.addEventListener('change', async () => {
        const file = f.files?.[0];
        if (!file) return;
        if (file.size > MAX_FILE) { msg = 'This file is too big to be a profile.'; render(); return; }
        const r = importProfile(await file.text());
        if (!r.ok) { msg = r.error; render(); return; }
        const p = await create({ ...r.profile, name: freeName(r.profile.name) });
        if (p) use(p.id, [`Imported "${p.name}".`, ...r.notes].join(' '));
      });
      f.click();
    },
    arrange() { close(); arrange(); },
    full() { close(); fullScreen(); },
  };
  async function remove(gone) {
    const id = active.id, ok = async () => { const d = await api('DELETE', `/${encodeURIComponent(id)}`, { rev }); rev = d.rev ?? rev; };
    try {
      try { await ok(); } catch (e) { if (e.status !== 409) throw e; const d = await api('GET'); rev = d.rev; await ok(); }
      const d = await api('GET');
      list = d.profiles; rev = d.rev;
      if (unsaved?.profile.id === id) keep(null);
      use(gone ? '' : id);
    } catch (e) { fail(gone ? 'Couldn\'t delete the profile' : 'Couldn\'t reset the profile', e); }
  }

  // ---------- full screen ----------
  const el = document.documentElement;
  const canFull = () => Boolean(document.fullscreenEnabled || document.webkitFullscreenEnabled) && Boolean(el.requestFullscreen || el.webkitRequestFullscreen);
  const isFull = () => Boolean(document.fullscreenElement || document.webkitFullscreenElement) || document.body.classList.contains('bare');
  const exitBtn = Object.assign(document.createElement('button'), { type: 'button', className: 'bare-exit', hidden: true, textContent: 'Exit full screen' });
  document.body.append(exitBtn);
  function bare(on) { document.body.classList.toggle('bare', on); exitBtn.hidden = !on; onChange(); render(); }
  async function fullScreen() {
    if (document.body.classList.contains('bare')) return bare(false);
    if (isFull()) return (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    if (canFull()) { try { await (el.requestFullscreen || el.webkitRequestFullscreen).call(el); return; } catch {} }
    bare(true); // iPhone: no such thing, so the page's own bars go instead
  }
  exitBtn.addEventListener('click', () => bare(false));
  for (const ev of ['fullscreenchange', 'webkitfullscreenchange']) document.addEventListener(ev, () => { document.body.classList.toggle('is-full', isFull()); onChange(); render(); });

  // ---------- menu ----------
  function render() {
    btn.querySelector('.profile-name').textContent = active ? active.name : '';
    btn.title = active ? `Profile: ${active.name}` : 'View and profiles';
    if (menu.hidden) return;
    const at = document.activeElement?.dataset?.pm;
    const item = (v, label, note, on) => `<button type="button" class="pm-i" role="radio" aria-checked="${on}" data-pm="${esc(v)}"><span class="pm-dot"></span><span>${esc(label)}</span>${note ? `<span class="muted">${esc(note)}</span>` : ''}</button>`;
    const chips = (k, label, opts) => `<div class="pm-o"><span id="pm-${k}">${label}</span><span class="chips" role="group" aria-labelledby="pm-${k}">${opts.map(([v, l]) => `<button type="button" class="chip-btn${active.options[k] === v ? ' on' : ''}" aria-pressed="${active.options[k] === v}" data-pm="opt:${k}:${v}">${l}</button>`).join('')}</span></div>`;
    const act = (k, label) => `<button type="button" class="btn sm" data-pm="act:${k}">${label}</button>`;
    menu.innerHTML = `<div class="pm-h"><b>View</b><button type="button" class="x-btn" data-pm="close" aria-label="Close">✕</button></div>
      ${msg ? `<p class="pm-msg" role="status">${esc(msg)}</p>` : ''}
      <div role="radiogroup" aria-label="View">
        ${item('view:standard', 'Standard', 'no profile', !active && viewMode() !== 'beta')}
        ${item('view:beta', 'Beta', 'no profile, this tab only', !active && viewMode() === 'beta')}
        <div class="pm-sep">Profiles</div>
        ${list.map((p) => item(`use:${p.id}`, p.name, p.builtin && p.changed ? 'changed' : '', p.id === activeId)).join('')}
      </div>
      ${err && !loaded ? `<p class="pm-msg">Couldn't reach the saved profiles (${esc(err)}). The built-in ones work, but changes can't be saved.</p>` : ''}
      ${unsaved ? `<div class="pm-un"><span>A change to <b>${esc(unsaved.profile.name)}</b> isn't saved yet: it's only on this device.</span>${act('save', 'Save again')}${act('drop', 'Undo it')}</div>` : ''}
      ${active ? `<div class="pm-sep">${esc(active.name)}</div>${chips('density', 'Text and rows', DENSITY)}${chips('header', 'Header', HEADER)}${chips('insights', 'Insights', INSIGHTS)}
        <div class="pm-a">${act('arrange', 'Arrange cards')}${act('rename', 'Rename')}${act('duplicate', 'Duplicate')}${act('export', 'Export')}${isBuiltin(active.id) ? act('reset', 'Reset') : act('delete', 'Delete')}</div>`
        : `<div class="pm-a">${act('arrange', 'Arrange cards')}</div>`}
      <div class="pm-sep"></div>
      <div class="pm-a">${act('create', 'New profile')}${act('import', 'Import')}${act('full', isFull() ? 'Exit full screen' : 'Full screen')}</div>
      <p class="hint pm-n">Profiles are shared by all your devices. The one in use is this device's own choice.</p>`;
    if (at) menu.querySelector(`[data-pm="${CSS.escape(at)}"]`)?.focus({ preventScroll: true });
  }
  function open() {
    menu.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    if (!loaded || err) load();
    render();
    menu.querySelector('[aria-checked="true"]')?.focus({ preventScroll: true });
  }
  function close(focus = false) {
    if (menu.hidden) return;
    menu.hidden = true; msg = '';
    btn.setAttribute('aria-expanded', 'false');
    if (focus) btn.focus();
  }
  btn.addEventListener('click', () => (menu.hidden ? open() : close(true)));
  document.addEventListener('pointerdown', (e) => { if (!menu.hidden && !dialog.open && !menu.contains(e.target) && !btn.contains(e.target)) close(); });
  menu.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); return close(true); }
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key], items = [...menu.querySelectorAll('.pm-i')], i = items.indexOf(document.activeElement);
    if (step && i >= 0) { e.preventDefault(); items[(i + step + items.length) % items.length].focus(); }
  });
  menu.addEventListener('click', (e) => {
    const b = e.target.closest('[data-pm]');
    if (!b) return;
    const [kind, k, v] = b.dataset.pm.split(':');
    msg = '';
    if (kind === 'close') close(true);
    else if (kind === 'view') { if (active) use(''); setViewMode(k); render(); }
    else if (kind === 'use') use(k);
    else if (kind === 'opt') { active = { ...active, options: { ...active.options, [k]: v } }; onChange(); render(); put(active); }
    else if (kind === 'act') acts[k]();
  });
  render();

  return {
    load, use,
    active: () => active,
    changed(r) { if (r !== rev) load(); },
    // While arranging, changes stay here until Done.
    grid: (narrow) => (draft || active.layout)[narrow ? 'narrow' : 'wide'],
    begin() { draft = active ? clone(active.layout) : null; began = JSON.stringify(active?.layout); },
    setGrid(narrow, g) { if (!draft) draft = clone(active.layout); draft[narrow ? 'narrow' : 'wide'] = g; },
    fresh: (narrow) => (builtinProfile(active.base) || builtinProfile('custom')).layout[narrow ? 'narrow' : 'wide'],
    async end(save) {
      const d = draft;
      draft = null;
      if (!active || !d) return;
      if (!save || JSON.stringify(d) === began) return onChange();
      // Another device may have saved this profile while it was being arranged here.
      const now = active, moved = JSON.stringify(now.layout) !== began;
      active = { ...now, layout: d };
      onChange();
      if (moved) await conflict(active, now); else await put(active);
    },
  };
}
