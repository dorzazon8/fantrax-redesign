// Players page, one scroll for the whole page:
//  1. Fantrax snaps the page with a smooth window.scrollTo as soon as you start scrolling, jumping past the
//     filters straight to the list. Those programmatic smooth scrolls are dropped here so the page scrolls continuously.
//  2. The list used to scroll on its own inside the page. It is pinned (CSS) and its own vertical scrolling is off; the
//     page scroll is mapped onto it instead, and the page is made as tall as the full list so a single scroll drives both.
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
  let queued = false;

  const sync = () => {
    queued = false;
    const pane = document.querySelector(`${ROOT} league-warriors-stats-table`);
    const table = pane?.querySelector('.i-table');
    const screen = pane?.parentElement;
    const prev = pane?.previousElementSibling;
    if (!table || !screen || !prev) return;
    const scrollable = Math.max(0, table.scrollHeight - table.clientHeight);
    const pad = `${Math.round(scrollable + 24)}px`;
    if (screen.style.getPropertyValue('--fx-list-pad') !== pad) screen.style.setProperty('--fx-list-pad', pad);
    // Page position at which the list reaches the top of the screen and gets pinned
    const gap = parseFloat(getComputedStyle(screen).rowGap) || 0;
    const pinnedAt = prev.getBoundingClientRect().bottom + window.scrollY + gap;
    const top = Math.min(scrollable, Math.max(0, window.scrollY - pinnedAt));
    if (Math.abs(table.scrollTop - top) > 0.5) table.scrollTop = top;
  };

  const schedule = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(sync);
  };

  addEventListener('scroll', schedule, { passive: true });
  addEventListener('resize', schedule);
  new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
})();
