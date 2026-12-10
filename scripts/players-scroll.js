// Players page, one scroll for the whole page:
//  1. Fantrax snaps the page with a smooth window.scrollTo as soon as you start scrolling, jumping past the
//     filters straight to the list. Those programmatic smooth scrolls are dropped here so the page scrolls continuously.
//  2. The list used to scroll on its own inside the page. It is pinned (CSS) and its own vertical scrolling is off; the
//     page scroll is mapped onto it instead, and the page is made as tall as the full list so a single scroll drives both.
// The scroll handler only does a subtraction and one scrollTop write: the measurements are cached and refreshed when the
// list or the window changes size, so scrolling never forces a layout by itself.
(() => {
  if (window.__fxPlayersScroll) return;
  window.__fxPlayersScroll = true;

  const nativeScrollTo = window.scrollTo.bind(window);
  window.scrollTo = (...args) => {
    const opts = args[0];
    if (opts && typeof opts === 'object' && opts.behavior === 'smooth' && document.querySelector(':is(app-league-players, app-league-warriors)')) return;
    nativeScrollTo(...args);
  };

  const ROOT = 'app-league-warriors';
  let table = null;
  let body = null;
  let pinnedAt = 0;
  let scrollable = 0;
  let measureQueued = false;
  let lastTop = -1; // reading scrollTop would force a layout on every scroll event

  // Layout reads: where the list gets pinned and how far it can scroll
  const measure = () => {
    measureQueued = false;
    const pane = document.querySelector(`${ROOT} league-warriors-stats-table`);
    const t = pane?.querySelector('.i-table');
    const screen = pane?.parentElement;
    const prev = pane?.previousElementSibling;
    if (!t || !screen || !prev) return;
    if (t !== table) {
      table = t;
      lastTop = -1;
      body = t.querySelector('.i-table__body');
      if (body) resizeObserver.observe(body);
    }
    scrollable = Math.max(0, t.scrollHeight - t.clientHeight);
    const pad = `${Math.round(scrollable + 24)}px`;
    if (screen.style.getPropertyValue('--fx-list-pad') !== pad) screen.style.setProperty('--fx-list-pad', pad);
    const gap = parseFloat(getComputedStyle(screen).rowGap) || 0;
    pinnedAt = prev.getBoundingClientRect().bottom + window.scrollY + gap;
    follow();
  };

  const queueMeasure = () => {
    if (measureQueued) return;
    measureQueued = true;
    requestAnimationFrame(measure);
  };

  const resizeObserver = new ResizeObserver(queueMeasure);

  // Page scroll -> list scroll
  const follow = () => {
    if (!table || !table.isConnected) return;
    const top = Math.min(scrollable, Math.max(0, window.scrollY - pinnedAt));
    if (top !== lastTop) {
      lastTop = top;
      table.scrollTop = top;
    }
  };

  addEventListener('scroll', follow, { passive: true });
  addEventListener('resize', queueMeasure);
  // Picks the list up when the page is entered or re-created, and re-measures after filters or tabs change the layout
  setInterval(() => {
    if (!document.querySelector(ROOT)) return (table = null);
    if (!table || !table.isConnected) queueMeasure();
  }, 500);
  queueMeasure();
})();
