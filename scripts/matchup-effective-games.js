// Raw vs effective games per team, shared as window.__fxGames ({ [teamId]: { played, left, leftEff } }).
// A lineup has only so many active slots: with 12 players on court on one day, only the slots' worth of them score.
//   played  = player-games of the whole roster (active + bench) so far this week; Fantrax's own count is what scored
//   left    = player-games still to come for the whole roster
//   leftEff = the most of those that fit the active slots by position (maximum bipartite matching)
// Today, players whose game already started keep their slot; only the other slots can still be filled by players
// whose game has not started yet. Future days assume the lineup gets set optimally.
// Upcoming days come from one "Schedule - Week" call per team (the roster with each player's opponent per day: slots,
// eligibility and who has a game); finished days need one roster call per day, which never changes once the day is over,
// so those results are kept (also across visits).
(() => {
  if (window.__fxEffGames) return;
  window.__fxEffGames = true;
  window.__fxGames = {};

  const REFRESH_MS = 60000;
  const DAY_MS = 86400000;
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  const cache = new Map(); // `${matchupId}|${date}` -> { at, games: { [teamId]: { played, left, leftEff } } }
  const pending = new Set();
  let base = null; // UTC midnight of roster day 1

  const leagueId = () => location.pathname.match(/league\/(\w+)/)?.[1];
  const matchupId = () => new URLSearchParams(location.search).get('matchupId');
  const periodParam = () => location.pathname.match(/;period=(\d+)/)?.[1] ?? '';
  const dateParam = () => location.pathname.match(/;date=([\d-]+)/)?.[1] ?? '';
  const isoDay = (t) => new Date(t).toISOString().slice(0, 10);

  const call = async (msgs) => {
    const res = await fetch(`/fxpa/req?leagueId=${leagueId()}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ msgs, uiv: 3, refUrl: location.href }),
    });
    return (await res.json()).responses?.map((r) => r?.data) ?? [];
  };

  const roster = (teamId, extra) => ({ method: 'getTeamRosterInfo', data: { leagueId: leagueId(), scoringCategoryType: '1', teamId, ...extra } });

  const stats = (id, extra) => ({
    method: 'getLiveScoringStats',
    data: { mobileMatchupView: true, matchupId: id, teamId: 'ALL', layout: 'DETAILED', mainView: 'MATCHUP', mobileView: 'MATCHUPS', newView: true, ...extra },
  });

  const periodBounds = (text) => {
    const m = text?.match(/(\w{3})\s+(\d{1,2}),\s*(\d{4})\s*-\s*(\w{3})\s+(\d{1,2}),\s*(\d{4})/);
    return m ? [Date.UTC(+m[3], MONTHS.indexOf(m[1]), +m[2]), Date.UTC(+m[6], MONTHS.indexOf(m[4]), +m[5])] : null;
  };

  // Largest number of players that can be placed in distinct slots they are eligible for
  const matching = (players, slots) => {
    const owner = new Array(slots.length).fill(-1);
    const place = (p, seen) => {
      for (let s = 0; s < slots.length; s++) {
        if (seen[s] || !players[p].has(slots[s])) continue;
        seen[s] = true;
        if (owner[s] < 0 || place(owner[s], seen)) {
          owner[s] = p;
          return true;
        }
      }
      return false;
    };
    let n = 0;
    for (let p = 0; p < players.length; p++) if (place(p, new Array(slots.length).fill(false))) n++;
    return n;
  };

  // One day of a team's schedule view: dayIdx = the day's column. started: Set of scorer ids whose game is live or over
  // (today only); null on other days
  const effective = (rows, dayIdx, started) => {
    const slots = [];
    const players = [];
    for (const row of rows) {
      const id = row.scorer?.scorerId;
      if (!id) continue;
      if (row.statusId === '1' && !(started && started.has(id))) slots.push(row.posId);
      if ((row.statusId !== '1' && row.statusId !== '2') || (started && started.has(id))) continue;
      if (String(row.cells[dayIdx]?.content ?? '').trim() === '') continue;
      players.push(new Set(row.eligiblePosIds ?? []));
    }
    return { eff: matching(players, slots), raw: players.length };
  };

  // "Thu 12/10" -> UTC midnight of that date; the year is the one that puts it closest to today
  const labelDate = (key, now) => {
    const m = String(key).match(/(\d{1,2})\/(\d{1,2})/);
    if (!m) return null;
    const year = new Date(now).getUTCFullYear();
    const cands = [year - 1, year, year + 1].map((y) => Date.UTC(y, +m[1] - 1, +m[2]));
    return cands.sort((a, b) => Math.abs(a - now) - Math.abs(b - now))[0];
  };

  // Finished days never change: the number of players who played, per team and day, is kept for good
  const PLAYED_KEY = 'fx-played:';
  const playedMemo = new Map();
  const playedKey = (t, n) => `${PLAYED_KEY}${leagueId()}:${t}:${n}`;
  const playedStored = (t, n) => {
    const k = playedKey(t, n);
    if (playedMemo.has(k)) return playedMemo.get(k);
    const v = localStorage.getItem(k);
    return v == null ? null : Number(v);
  };
  const playedStore = (t, n, v) => {
    const k = playedKey(t, n);
    playedMemo.set(k, v);
    try {
      localStorage.setItem(k, String(v));
    } catch {}
  };

  // Roster players (not IR) who played on a day: GP > 0 in that day's stats
  const playedCount = (data) => {
    const header = data?.tables?.[0]?.header?.cells ?? [];
    const gp = header.findIndex((c) => c.shortName === 'GP');
    return (data?.tables?.[0]?.rows ?? []).filter(
      (r) => r.scorer?.scorerId && (r.statusId === '1' || r.statusId === '2') && Number(r.cells[gp - (header.length - r.cells.length)]?.content) > 0,
    ).length;
  };

  const schedule = (teamId) => ({ method: 'getTeamRosterInfo', data: { leagueId: leagueId(), scoringCategoryType: '1', teamId, view: 'SCHEDULE_PERIOD' } });

  const compute = async (id, date, periodNo) => {
    const teamIds = id.split('_');
    const needBase = base == null;
    const [[period], [first], ...sched] = await Promise.all([
      call([stats(id, { sppId: '-1', viewType: '2', ...(date && { date }), ...(periodNo && { period: periodNo }) })]),
      needBase ? call([roster(teamIds[0], { period: '1' })]) : [],
      ...teamIds.map((t) => call([schedule(t)])),
    ]);
    const bounds = periodBounds(period?.displayPeriod);
    if (!bounds) return null;
    if (needBase) {
      const start = first?.displayedSelections?.displayedStartDate;
      if (!start) return null;
      const d = new Date(start);
      base = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
    }
    const today = Number(sched[0]?.[0]?.displayedSelections?.displayedPeriod);
    const dayOf = (t) => Math.round((t - base) / DAY_MS) + 1;
    const todayDate = base + (today - 1) * DAY_MS;

    const games = {};
    teamIds.forEach((t) => (games[t] = { played: 0, left: 0, leftEff: 0 }));
    const past = [];
    for (let n = dayOf(bounds[0]); n <= Math.min(today, dayOf(bounds[1])); n++) if (n === today || teamIds.some((t) => playedStored(t, n) == null)) past.push(n);
    const needToday = today >= dayOf(bounds[0]) && today <= dayOf(bounds[1]);
    const msgs = [];
    if (needToday) msgs.push(stats(id, { sppId: '0', viewType: '1', date: isoDay(todayDate) }));
    for (const n of past) for (const t of teamIds) msgs.push(roster(t, { period: String(n), timeframeTypeCode: 'BY_PERIOD' }));
    const res = msgs.length ? await call(msgs) : [];
    const live = needToday ? res.shift() : null;

    // Remaining games: every column of the schedule that falls in the matchup, from today on
    teamIds.forEach((t, j) => {
      const table = sched[j]?.[0]?.tables?.[0];
      const rows = table?.rows ?? [];
      (table?.header?.cells ?? []).forEach((cell, idx) => {
        const day = labelDate(cell.key || cell.shortName, todayDate);
        if (day == null || day < Math.max(todayDate, bounds[0]) || day > bounds[1]) return;
        let started = null;
        if (day === todayDate) {
          started = new Set();
          const map = live?.statsPerTeam?.allTeamsStats?.[t]?.ACTIVE?.gameStatusMap ?? {};
          for (const [pid, status] of Object.entries(map)) if (status.split('|')[2] !== '1') started.add(pid);
        }
        const { eff, raw } = effective(rows, idx, started);
        games[t].leftEff += eff;
        games[t].left += raw;
      });
    });
    const todayPlayed = {};
    past.forEach((n, i) =>
      teamIds.forEach((t, j) => {
        const v = playedCount(res[i * teamIds.length + j]);
        if (n === today) todayPlayed[t] = v; // today is still changing: never kept
        else playedStore(t, n, v);
      }),
    );
    for (let n = dayOf(bounds[0]); n <= Math.min(today, dayOf(bounds[1])); n++) teamIds.forEach((t) => (games[t].played += n === today ? todayPlayed[t] ?? 0 : playedStored(t, n) ?? 0));
    return { at: Date.now(), games };
  };

  const refresh = async (id, date, period) => {
    const key = `${id}|${date}|${period}`;
    const hit = cache.get(key);
    if (pending.has(key) || (hit && Date.now() - hit.at < REFRESH_MS)) return;
    pending.add(key);
    try {
      const result = await compute(id, date, period);
      cache.set(key, result ?? { at: Date.now(), games: hit?.games ?? {} });
    } catch {
      cache.set(key, { at: Date.now(), games: hit?.games ?? {} });
    } finally {
      pending.delete(key);
      tick();
    }
  };

  const tick = () => {
    const id = matchupId();
    if (!id || !document.querySelector('app-league-livescoring') || document.hidden) return;
    const date = dateParam();
    const period = periodParam();
    const key = `${id}|${date}|${period}`;
    const entry = cache.get(key);
    window.__fxGames = entry?.games ?? {};
    window.__fxEffSettled = entry ? key : null;
    refresh(id, date, period);
  };
  setInterval(tick, 2000);
  tick();
})();
