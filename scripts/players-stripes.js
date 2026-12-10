// Players page: the list is virtual (rows are recycled while scrolling), so :nth-child striping flickers.
// Tags each row with data-fx-alt when its position in the list (from its top offset) is odd, for stable stripes.
(() => {
  if (window.__fxPlayersStripes) return;
  window.__fxPlayersStripes = true;

  const ROOT = ':is(app-league-players, app-league-warriors)';

  const tag = (row) => {
    const top = parseFloat(row.style.top);
    const height = parseFloat(row.style.height);
    if (!(height > 0) || Number.isNaN(top)) return;
    const alt = Math.floor(top / height) % 2 === 1;
    if (row.hasAttribute('data-fx-alt') !== alt) row.toggleAttribute('data-fx-alt', alt);
  };

  // Only the rows that were added or moved are looked at, in a microtask so the stripes are right before the next paint
  const observer = new MutationObserver((records) => {
    for (const r of records) {
      const row = r.type === 'attributes' ? r.target : null;
      if (row?.classList?.contains('i-table__row')) tag(row);
      for (const n of r.addedNodes) {
        if (n.nodeType !== 1) continue;
        if (n.classList.contains('i-table__row')) tag(n);
        else for (const inner of n.querySelectorAll?.('.i-table__row') ?? []) tag(inner);
      }
    }
  });

  let watched = null;
  const attach = () => {
    const body = document.querySelector(`${ROOT} .i-table__body`);
    if (!body || body === watched) return;
    watched = body;
    observer.disconnect();
    observer.observe(body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] });
    for (const row of body.querySelectorAll('.i-table__row')) tag(row);
  };

  // The list is created and replaced by Fantrax's router, so look for it now and then
  setInterval(attach, 500);
  attach();
})();
