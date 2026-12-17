// Players page, one scroll for the whole page, kept native so it stays smooth:
//  - The player list body (.i-table__body) is the only scroller and fills the screen (CSS, "Players page: one scroll").
//    The filters and Trending sit on top of it and slide up with the first part of the scroll (--fx-collapse = how far
//    it has scrolled, up to their height); the body keeps that much room (--fx-hdr, plus the column titles' --fx-hh)
//    at its start and moves its rows down by it.
//  - Fantrax works out which rows to draw from the body's scrollTop, so that value is reported without the room for the
//    filters and titles (the rows are moved down by exactly that amount), and the page-level smooth scroll Fantrax
//    triggers is dropped.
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
  const scrollTopOf = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop');
  let table = null; // the scrolling list body
  let screen = null;
  let hdr = 0;
  let room = 0; // hdr + the column titles: where the first row starts
  let lastCollapse = -1;
  let queued = false;

  const rawTop = () => scrollTopOf.get.call(table);

  // Layout reads, only when the layout changes: the height of the filters + Trending and where the screen starts
  const measure = () => {
    queued = false;
    const pane = document.querySelector(`${ROOT} league-warriors-stats-table`);
    const t = pane?.querySelector('.i-table__body');
    const sc = pane?.parentElement;
    if (!t || !sc) return;
    if (!document.documentElement.hasAttribute('data-fx-players')) {
      document.documentElement.setAttribute('data-fx-players', '');
      nativeScrollTo(0, 0);
    }
    if (t !== table) {
      table = t;
      screen = sc;
      hdr = 0; // a freshly drawn page has none of the variables yet
      room = 0;
      lastCollapse = -1;
      // Fantrax sees the list scrolled by (real - room), so the rows it draws match the rows moved down by room
      Object.defineProperty(t, 'scrollTop', {
        configurable: true,
        get: () => Math.max(0, rawTop() - room),
        set: (v) => scrollTopOf.set.call(t, v > 0 ? v + room : 0),
      });
      t.addEventListener('scroll', follow, { passive: true });
      resizeObserver.observe(sc);
      childObserver.disconnect();
      childObserver.observe(sc, { childList: true }); // Trending is added after the page is drawn
    }
    for (const el of sc.children) if (el !== pane) resizeObserver.observe(el);
    let h = 0;
    for (const el of sc.children) if (el !== pane) h = Math.max(h, el.offsetTop + el.offsetHeight);
    h = h ? h + (parseFloat(getComputedStyle(sc).rowGap) || 0) : 0;
    const titles = Math.round(table.parentElement.querySelector(':scope > .i-table__header')?.offsetHeight ?? 0);
    if (h !== hdr || titles + h !== room) {
      const wasTop = rawTop();
      hdr = h;
      room = h + titles;
      sc.style.setProperty('--fx-hdr', `${h}px`);
      sc.style.setProperty('--fx-hh', `${titles}px`);
      if (wasTop < room) scrollTopOf.set.call(t, 0);
    }
    // The page does not scroll, so the screen starts where it is now
    const top = Math.round(sc.getBoundingClientRect().top + window.scrollY);
    if (sc.style.getPropertyValue('--fx-screen-top') !== `${top}px` && top > 0) sc.style.setProperty('--fx-screen-top', `${top}px`);
    follow();
  };

  const queueMeasure = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(measure);
  };

  const resizeObserver = new ResizeObserver(queueMeasure);
  const childObserver = new MutationObserver(queueMeasure);

  // How far the filters have slid away: the list's scroll distance, up to their height
  const follow = () => {
    if (!table || !screen) return;
    const c = Math.min(hdr, rawTop());
    if (c !== lastCollapse) {
      lastCollapse = c;
      screen.style.setProperty('--fx-collapse', String(c));
    }
  };

  addEventListener('resize', queueMeasure);
  // Picks the page up when it is entered or re-created
  setInterval(() => {
    const present = document.querySelector(ROOT);
    if (!present) {
      document.documentElement.removeAttribute('data-fx-players');
      table = null;
      return;
    }
    if (!table || !table.isConnected || !table.parentElement?.isConnected) queueMeasure();
  }, 500);
  queueMeasure();
})();
