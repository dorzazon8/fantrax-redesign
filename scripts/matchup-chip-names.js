// Matchup chips (the horizontal "other matchups" strip): the chips only show the team icons and records, so the
// team abbreviation is added above each record. The names come from the same getLiveScoringStats call Fantrax uses;
// its `matchups` list is in the same order as the chips.
(() => {
  if (window.__fxChipNames) return;
  window.__fxChipNames = true;

  const ITEMS = '.livescoring-swipe-matchups__item:not(:has(> .livescoring-swipe-matchups__team > h2))';
  const leagueId = () => location.pathname.match(/league\/(\w+)/)?.[1];
  const dateParam = () => location.pathname.match(/;date=([\d-]+)/)?.[1] ?? '';
  const periodParam = () => location.pathname.match(/;period=(\d+)/)?.[1] ?? '';
  const cache = new Map(); // `${matchupId}|${date}` -> [[away, home], ...] of team names, or 'loading'

  const load = async (matchupId, date, period) => {
    const key = `${matchupId}|${date}|${period}`;
    cache.set(key, 'loading');
    try {
      const res = await fetch(`/fxpa/req?leagueId=${leagueId()}`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: JSON.stringify({
          msgs: [{ method: 'getLiveScoringStats', data: { mobileMatchupView: true, matchupId, teamId: 'ALL', layout: 'DETAILED', mainView: 'SUMMARY', mobileView: 'MATCHUPS', newView: true, sppId: '-1', viewType: '2', ...(date && { date }), ...(period && { period }) } }],
          uiv: 3,
          refUrl: location.href,
        }),
      });
      const data = (await res.json()).responses?.[0]?.data;
      const names = Object.fromEntries((data?.fantasyTeams ?? []).map((t) => [t.id, t.shortName || t.name]));
      cache.set(key, (data?.matchups ?? []).map((m) => m.split('_').map((id) => names[id] ?? '')));
    } catch {
      cache.delete(key);
    }
    sync();
  };

  const sync = () => {
    const items = [...document.querySelectorAll(ITEMS)].filter((item) => item.querySelector(':scope > .livescoring-swipe-matchups__team'));
    if (!items.length) return;
    const matchupId = new URLSearchParams(location.search).get('matchupId');
    if (!matchupId) return;
    const date = dateParam();
    const period = periodParam();
    const pairs = cache.get(`${matchupId}|${date}|${period}`);
    if (!pairs) {
      load(matchupId, date, period);
      return;
    }
    if (pairs === 'loading') return;
    items.forEach((item, i) => {
      item.querySelectorAll(':scope > .livescoring-swipe-matchups__team').forEach((team, side) => {
        const name = pairs[i]?.[side];
        const header = team.querySelector('header');
        if (!name || !header) return;
        let abb = header.querySelector(':scope > .fx-chip-abb');
        if (!abb) {
          abb = document.createElement('span');
          abb.className = 'fx-chip-abb';
          header.prepend(abb);
        }
        if (abb.textContent !== name) abb.textContent = name;
      });
    });
  };

  let queued = false;
  const schedule = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      sync();
    });
  };

  new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
  setInterval(schedule, 1500);
  sync();
})();
