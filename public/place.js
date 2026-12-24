// Keeps the reader's place while a view redraws. New data makes panels above it taller or shorter,
// and a page that gets shorter pulls the reader up without ever putting them back. Chrome makes up for
// some of that by itself, Safari doesn't: so it's done here, the same everywhere.
let pointer = null, touching = false, scrolledAt = 0, held = 0;

const HEADER = 110; // px at the top that the page's header may cover

export function watchPlace(win = window) {
  const on = (type, fn) => win.addEventListener(type, fn, { passive: true, capture: true });
  on('pointermove', (e) => { pointer = { x: e.clientX, y: e.clientY, mouse: e.pointerType === 'mouse' }; });
  on('pointerdown', (e) => { pointer = { x: e.clientX, y: e.clientY, mouse: e.pointerType === 'mouse' }; });
  on('touchstart', () => { touching = true; });
  for (const t of ['touchend', 'touchcancel']) on(t, (e) => { touching = e.touches.length > 0; });
  on('scroll', () => { scrolledAt = Date.now(); });
}

// While a finger or its momentum moves the page, a redraw would stop or shake it: wait, but not for ever.
export function scrolling(now = Date.now()) {
  if (!(touching || now - scrolledAt < 200)) { held = 0; return false; }
  held ||= now;
  if (now - held < 5000) return true;
  held = 0;
  return false;
}

// The panel being read: under the mouse, or in the middle of the screen in the column last touched.
function reading(root) {
  const x = pointer?.x ?? innerWidth / 2;
  const ys = [innerHeight * 0.45, innerHeight * 0.3, innerHeight * 0.7, HEADER + 10];
  if (pointer?.mouse && pointer.y > HEADER) ys.unshift(pointer.y);
  for (const y of ys) {
    const el = document.elementFromPoint(Math.min(Math.max(x, 1), innerWidth - 2), y)?.closest('section, .card');
    if (el && el !== root && root.contains(el)) return el;
  }
  return null;
}

// Run `draw` and leave what's being read where it was on the screen.
export function keepPlace(root, draw) {
  const y = scrollY;
  if (root.hidden || y <= 8 || !root.firstElementChild) { root.style.minHeight = ''; draw(); return; }
  const el = reading(root), before = el?.getBoundingClientRect().top;
  // It can't get shorter halfway, or the browser cuts the scroll position to fit.
  root.style.minHeight = `${root.offsetHeight}px`;
  draw();
  if (root.hidden) { root.style.minHeight = ''; return; }
  const moved = el?.isConnected && el.offsetHeight ? Math.round(el.getBoundingClientRect().top - before) : 0;
  const to = Math.max(0, scrollY + moved);
  // Room below for as long as the page is too short for where the reader is, and no longer.
  const content = root.firstElementChild.getBoundingClientRect().bottom - root.getBoundingClientRect().top + (parseFloat(getComputedStyle(root).paddingBottom) || 0);
  const needed = to + innerHeight - (document.documentElement.scrollHeight - root.offsetHeight);
  root.style.minHeight = needed > content + 1 ? `${Math.ceil(needed)}px` : '';
  if (moved) scrollTo({ top: to, behavior: 'instant' });
}
