// Players page: the list is virtual (rows are recycled while scrolling), so :nth-child striping flickers.
// Tags each row with data-fx-alt when its position in the list (from its top offset) is odd, for stable stripes.
(() => {
  if (window.__fxPlayersStripes) return;
  window.__fxPlayersStripes = true;

  const ROOT = ':is(app-league-players, app-league-warriors)';

  const sync = () => {
    for (const row of document.querySelectorAll(`${ROOT} .i-table__body .i-table__row`)) {
      const top = parseFloat(row.style.top);
      const height = parseFloat(row.style.height);
      if (!(height > 0) || Number.isNaN(top)) continue;
      const alt = Math.floor(top / height) % 2 === 1;
      if (row.hasAttribute('data-fx-alt') !== alt) row.toggleAttribute('data-fx-alt', alt);
    }
  };

  // Runs as a microtask so the stripes are right before the next paint
  new MutationObserver(sync).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['style'] });
  sync();
})();
