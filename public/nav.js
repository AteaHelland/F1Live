// Which view is showing, and its address: #/compare?…, #/strategy, #/history?… and, as before,
// #s=<id> for a saved session on the live screen. The live feed itself has no hash.
export const VIEWS = ['live', 'compare', 'strategy', 'history'];

const params = (text) => new URLSearchParams(text || '');
const decode = (s) => { try { return decodeURIComponent(s); } catch { return s; } };

// '#/compare?a=1' → { view, params, session }. Anything unknown is the live screen.
export function parseRoute(hash) {
  const h = String(hash || '');
  if (h.startsWith('#s=')) return { view: 'live', params: params(''), session: decode(h.slice(3)) || null };
  const m = /^#\/([a-z]+)(?:\?(.*))?$/.exec(h);
  if (!m || !VIEWS.includes(m[1]) || m[1] === 'live') return { view: 'live', params: params(''), session: null };
  const p = params(m[2]);
  // The strategy view follows the session on screen, so its address carries that session.
  return { view: m[1], params: p, session: m[1] === 'strategy' ? p.get('s') || null : null };
}

export function routeHash({ view, params: p, session }) {
  if (view === 'live') return session ? `#s=${encodeURIComponent(session)}` : '';
  const q = new URLSearchParams(p || '');
  if (view === 'strategy') { if (session) q.set('s', session); else q.delete('s'); }
  const text = q.toString();
  return `#/${view}${text ? `?${text}` : ''}`;
}

// `session()` is the saved session on screen (its id, or null). `apply(route, why)` shows a view.
export function createNav({ el, session, apply }) {
  let route = parseRoute(location.hash);
  let last = location.hash;
  const lastParams = {}; // each view comes back the way it was left
  const url = (r) => routeHash(r) || location.pathname + location.search;
  const tabs = [...el.querySelectorAll('[data-view]')];

  function mark() {
    for (const a of tabs) {
      const v = a.dataset.view, on = v === route.view;
      if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
      // A real address, so a view opens in a new tab too.
      a.href = url({ view: v, params: on ? route.params : lastParams[v], session: session() });
    }
  }
  function show(r, why) {
    route = r;
    lastParams[r.view] = r.params;
    last = location.hash;
    apply(r, why);
    mark();
  }
  // Move to a view: a step in the browser's history, unless it's the same address.
  function go(view, { params: p, session: s = session() } = {}) {
    const r = { view, params: new URLSearchParams(p ?? lastParams[view] ?? ''), session: view === 'live' || view === 'strategy' ? s : null };
    if (url(r) !== (location.hash || location.pathname + location.search)) window.history.pushState(null, '', url(r));
    show(r, 'go');
  }
  // The view changed something about itself (a picked driver, another session on screen): the
  // address follows, without a step back for every tap.
  function sync(p) {
    if (p !== undefined) route = { ...route, params: new URLSearchParams(p) };
    route.session = route.view === 'live' || route.view === 'strategy' ? session() : null;
    lastParams[route.view] = route.params;
    window.history.replaceState(null, '', url(route));
    last = location.hash;
    mark();
  }
  el.addEventListener('click', (e) => {
    const a = e.target.closest('[data-view]');
    if (!a || e.metaKey || e.ctrlKey || e.shiftKey || e.button) return;
    e.preventDefault();
    if (a.dataset.view === route.view) { window.scrollTo({ top: 0 }); return; }
    go(a.dataset.view);
    window.scrollTo({ top: 0 });
  });
  const back = () => { if (location.hash !== last) show(parseRoute(location.hash), 'back'); };
  window.addEventListener('popstate', back);
  window.addEventListener('hashchange', back);
  return { go, sync, mark, start: () => show(route, 'start'), session: () => route.session, get view() { return route.view; }, get params() { return route.params; } };
}
