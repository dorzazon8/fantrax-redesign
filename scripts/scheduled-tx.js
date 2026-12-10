// Scheduled transactions:
//  1. Injects a "Schedule" button into Fantrax's claim/drop toast (`player-tx-toast`) alongside "Submit"
//     AND into `app-league-transaction-dialog` ("Submit Claim/Drop"), so you can pick a player from the Players
//     pool (+), pick who to drop on Roster (tap row), and tap "Schedule" instead of executing right now.
//  1b. "If OUT" tab: a conditional lineup swap. Pick a starter and one bench player. The Worker starts checking (5 minutes by default,
//     or at a time you choose) before the starter's tip-off and re-checks every minute until tip-off: OUT tag -> bench him and start the
//     replacement; P tag or no tag -> he plays, nothing changes; Q / D -> keep checking until tip-off.
//  1c. "IR" tab: a roster view you tap through. Tap the IR player the move depends on, tap the player to drop, then tap
//     players to move them (open slot / swap / bench / IR); every tap is recorded and the roster shows the result. A
//     summary page then asks for the time. At that time, if the IR player has no injury tag or P, the Worker drops the
//     player, moves the IR player to the bench and applies the moves. Otherwise nothing at all is dropped or moved.
//  2. Adds a compact "Scheduled" pill in the Roster page header showing the pending count (and opening
//     the queue + Worker connection settings).
//  3. Supports local Demo Mode out of the box (no backend needed to test the UI) + live Cloudflare Worker mode
//     (with an optional "Dry-run" toggle that runs the exact 7:00 AM alarm + Fantrax confirm check without mutating).
(() => {
  if (window.__fxScheduledTx) return;
  window.__fxScheduledTx = true;

  const CFG_KEY = 'fx-sched-cfg';
  const DEMO_KEY = 'fx-sched-demo-jobs';
  const TEAM_CACHE_KEY = 'fx-sched-team:';

  const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  const state = {
    open: false,
    tab: 'queue', // 'compose' | 'queue' | 'settings'
    draft: null, // { leagueId, teamId, add: {id,name,meta,photo}, drop: {id,name,meta,photo}|null }
    whenDate: '', // YYYY-MM-DD
    whenTime: '07:00:00', // HH:MM:SS
    retry: true,
    dryRun: false, // tick "Safe Dry-Run" to test the exact timing without submitting
    jobs: [],
    loading: false,
    saving: false,
    testing: false,
    previewMsg: '',
    error: '',
    notice: '',
    lineup: { loading: false, err: '', roster: null, watch: null, sub: null, lead: 5, atTime: '' },
    act: { view: 'build', sel: null, ir: null, drop: null, moves: [], date: '', time: '12:00' },
  };

  let backdrop = null;
  let myTeamMemo = new Map(); // leagueId -> teamId
  const waiverMemo = new Map(); // `${leagueId}:${scorerId}` -> true (on waivers) | false (free agent) | 'pending'

  const loadCfg = () => {
    try {
      return JSON.parse(localStorage.getItem(CFG_KEY) || '{}');
    } catch {
      return {};
    }
  };

  const saveCfg = (cfg) => {
    localStorage.setItem(CFG_KEY, JSON.stringify({ url: (cfg.url || '').trim().replace(/\/+$/, ''), token: (cfg.token || '').trim() }));
  };

  const isLiveConfigured = () => {
    const c = loadCfg();
    return Boolean(c.url && c.token);
  };

  const loadDemoJobs = () => {
    try {
      return JSON.parse(localStorage.getItem(DEMO_KEY) || '[]');
    } catch {
      return [];
    }
  };

  const saveDemoJobs = (jobs) => {
    localStorage.setItem(DEMO_KEY, JSON.stringify(jobs));
  };

  const leagueId = () => location.pathname.match(/league\/(\w+)/)?.[1] || null;
  const tz = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Jerusalem';

  const pad = (n) => String(n).padStart(2, '0');
  const toLocalInput = (ms) => {
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  };

  const tomorrowAt = (hour, min = 0) => {
    const d = new Date();
    d.setDate(d.getDate() + 1);
    d.setHours(hour, min, 0, 0);
    return d.getTime();
  };

  const fmtWhen = (ms) => {
    const d = new Date(ms);
    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const targetStart = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const diffDays = Math.round((targetStart - todayStart) / 86400000);
    const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    if (diffDays === 0) return `Today ${time}`;
    if (diffDays === 1) return `Tomorrow ${time}`;
    return `${WEEKDAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()}, ${time}`;
  };

  const resolveRunAt = () => {
    const m = state.whenTime.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
    if (!state.whenDate || !m || +m[1] > 23 || +m[2] > 59 || +(m[3] ?? 0) > 59) return NaN;
    const [y, mo, d] = state.whenDate.split('-').map(Number);
    return new Date(y, mo - 1, d, +m[1], +m[2], +(m[3] ?? 0), 0).getTime();
  };

  // Personal feature: it only appears for the Fantrax account that owns the Worker
  const OWNER_ID = '13r179d2msz2q7jo';
  const OWNER_KEY = 'fx-sched-owner';
  let ownerChecked = false;
  const ownerOnly = () => {
    if (!ownerChecked) {
      ownerChecked = true;
      fetch('/fxpa/req', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: JSON.stringify({ uiv: 3, refUrl: location.href, msgs: [{ method: 'login', data: {} }] }) })
        .then((r) => r.json())
        .then((j) => {
          const id = j.responses?.[0]?.data?.userInfo?.userId;
          if (id) localStorage.setItem(OWNER_KEY, id === OWNER_ID ? '1' : '0');
          scheduleSync();
        })
        .catch(() => {});
    }
    return localStorage.getItem(OWNER_KEY) === '1';
  };

  const resolveMyTeamId = async (lgId) => {
    if (!lgId) return null;
    const urlMatch = location.href.match(/teamId=(\w+)/);
    if (urlMatch) {
      localStorage.setItem(TEAM_CACHE_KEY + lgId, urlMatch[1]);
      return urlMatch[1];
    }
    if (myTeamMemo.has(lgId)) return myTeamMemo.get(lgId);
    const cached = localStorage.getItem(TEAM_CACHE_KEY + lgId);
    if (cached) {
      myTeamMemo.set(lgId, cached);
      return cached;
    }
    try {
      const res = await fetch(`/fxpa/req?leagueId=${lgId}`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: JSON.stringify({ uiv: 3, refUrl: location.href, msgs: [{ method: 'login', data: {} }] }),
      });
      const json = await res.json();
      const leagues = json.responses?.[0]?.data?.leagues || [];
      for (const g of leagues) {
        for (const lt of g.leaguesTeams || []) {
          if (lt.leagueId === lgId && lt.teamId) {
            myTeamMemo.set(lgId, lt.teamId);
            localStorage.setItem(TEAM_CACHE_KEY + lgId, lt.teamId);
            return lt.teamId;
          }
        }
      }
    } catch {}
    return null;
  };

  const parseScorerEl = (scorerEl) => {
    if (!scorerEl) return null;
    const fig = scorerEl.querySelector('.scorer__image');
    const bg = fig?.style?.backgroundImage || '';
    const photoUrl = bg.match(/url\(["']?([^"')]+)["']?\)/)?.[1] || '';
    const id = photoUrl.match(/\/hs(\w+?)_/)?.[1] || '';
    const name = scorerEl.querySelector('.scorer__info__name')?.textContent?.trim() || '';
    const meta = scorerEl.querySelector('.scorer__info__positions')?.textContent?.replace(/\s+/g, ' ')?.trim() || '';
    if (!id && !name) return null;
    return { id, name, meta, photo: photoUrl };
  };

  const extractDraftFromToastOrDialog = () => {
    const dlg = document.querySelector('app-league-transaction-dialog');
    if (dlg) {
      const addScorer = parseScorerEl(dlg.querySelector('alert[icon="add_circle"] scorer'));
      const dropScorer = parseScorerEl(dlg.querySelector('alert[icon="remove_circle"] scorer'));
      if (addScorer?.id) return { add: addScorer, drop: dropScorer };
    }
    const toast = document.querySelector('player-tx-toast');
    if (toast) {
      let add = null;
      let drop = null;
      for (const row of toast.querySelectorAll('.tx-toast__table__row')) {
        const icon = row.querySelector('mat-icon')?.textContent?.trim();
        const sc = parseScorerEl(row.querySelector('scorer'));
        if (!sc?.id) continue;
        if (icon === 'add') add = sc;
        else if (icon === 'remove') drop = sc;
      }
      if (add) return { add, drop };
    }
    return null;
  };

  const clearFantraxSelection = () => {
    document.querySelector('app-league-transaction-dialog button[mat-dialog-close]')?.click();
    setTimeout(() => {
      document.querySelector('player-tx-toast .tx-toast__button--CANCEL')?.click();
    }, 120);
  };

  // ---- API / Demo storage ----

  const workerFetch = async (path, opts = {}) => {
    const { url, token } = loadCfg();
    const res = await fetch(`${url}${path}`, {
      ...opts,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(opts.headers || {}),
      },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Worker HTTP ${res.status}`);
    return data;
  };

  const refreshJobs = async () => {
    const lgId = leagueId();
    if (!isLiveConfigured()) {
      // Tick any due demo jobs so Demo Mode feels realistic
      const now = Date.now();
      let changed = false;
      const all = loadDemoJobs().map((j) => {
        if (j.status === 'pending' && j.runAt <= now) {
          changed = true;
          return {
            ...j,
            status: j.dryRun ? 'dry_run_ok' : 'executed',
            resultCode: j.dryRun ? 'DEMO_DRY_RUN' : 'DEMO',
            resultMsg: 'Demo mode (connect Worker in Settings for real 7:00 AM execution)',
            executedAt: now,
          };
        }
        return j;
      });
      if (changed) saveDemoJobs(all);
      state.jobs = lgId ? all.filter((j) => j.leagueId === lgId) : all;
      syncEntryBadges();
      if (state.open) renderModal();
      return;
    }

    state.loading = true;
    if (state.open) renderModal();
    try {
      const data = await workerFetch(`/jobs${lgId ? `?leagueId=${encodeURIComponent(lgId)}` : ''}`);
      state.jobs = data.jobs || [];
      state.error = '';
    } catch (err) {
      state.error = err.message || String(err);
    } finally {
      state.loading = false;
      syncEntryBadges();
      if (state.open) renderModal();
    }
  };

  const runPreviewCheck = async () => {
    if (!state.draft?.add?.id) return;
    state.previewMsg = 'Checking slot & eligibility with Fantrax…';
    renderModal();
    try {
      const lgId = state.draft.leagueId;
      const teamId = state.draft.teamId || (await resolveMyTeamId(lgId));
      state.draft.teamId = teamId;
      const txs = [{ type: 'CLAIM', scorerId: state.draft.add.id, teamId }];
      if (state.draft.drop?.id) txs.push({ type: 'DROP', scorerId: state.draft.drop.id, teamId });

      const res = await fetch(`/fxpa/req?leagueId=${lgId}`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: JSON.stringify({
          uiv: 3,
          refUrl: location.href,
          tz: tz(),
          msgs: [{ method: 'getClaimDropConfirmInfo', data: { transactionSets: [{ transactions: txs }] } }],
        }),
      });
      const body = await res.json();
      const d = body.responses?.[0]?.data || {};
      const cr = d.confirmResponses?.[0];
      const clean = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
      if (cr) {
        const slot = cr.defaultStatusId === '1' ? 'Active lineup' : 'Bench';
        state.previewMsg = d.warningMsg ? 'This player is on waivers: waiver claims are already queued by Fantrax, so there is nothing to schedule.' : `${clean(cr.claimEffectiveDateMsg)} → ${slot}`;
      } else {
        const err = d.txResponses?.[0];
        state.previewMsg = clean(err?.genericMessage) || 'Could not validate this pair';
      }
    } catch {
      state.previewMsg = '';
    }
    if (state.open) renderModal();
  };

  const submitSchedule = async () => {
    if (!state.draft || state.saving) return;
    state.error = '';
    state.notice = '';
    const runAt = resolveRunAt();
    if (!Number.isFinite(runAt)) {
      state.error = 'Enter a valid date and time as HH:MM:SS (24-hour).';
      renderModal();
      return;
    }
    if (runAt <= Date.now() + 3000) {
      state.error = 'Pick a time in the future.';
      renderModal();
      return;
    }

    state.saving = true;
    renderModal();
    try {
      const lgId = state.draft.leagueId;
      const teamId = state.draft.teamId || (await resolveMyTeamId(lgId));
      if (!lgId || !teamId) throw new Error('Could not resolve leagueId / teamId.');

      const payload = {
        leagueId: lgId,
        teamId,
        add: state.draft.add,
        drop: state.draft.drop,
        runAt,
        tz: tz(),
        dryRun: state.dryRun,
        retry: state.retry,
      };

      if (isLiveConfigured()) {
        await workerFetch('/jobs', { method: 'POST', body: JSON.stringify(payload) });
      } else {
        const demo = loadDemoJobs();
        demo.unshift({
          id: Math.random().toString(36).slice(2, 9),
          ...payload,
          status: 'pending',
          createdAt: Date.now(),
        });
        saveDemoJobs(demo);
      }

      clearFantraxSelection();
      state.draft = null;
      state.tab = 'queue';
      state.notice = `Scheduled for ${fmtWhen(runAt)}${state.dryRun ? ' (Dry-run)' : ''}`;
      await refreshJobs();
    } catch (err) {
      state.error = err.message || String(err);
    } finally {
      state.saving = false;
      renderModal();
    }
  };

  const cancelJob = async (id) => {
    state.error = '';
    try {
      if (isLiveConfigured()) {
        await workerFetch(`/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' });
      } else {
        saveDemoJobs(loadDemoJobs().filter((j) => j.id !== id));
      }
      await refreshJobs();
    } catch (err) {
      state.error = err.message || String(err);
      renderModal();
    }
  };

  // ---- DOM helpers ----

  const h = (tag, attrs, ...kids) => {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
        else if (v === true) el.setAttribute(k, '');
        else el.setAttribute(k, String(v));
      }
    }
    for (const kid of kids.flat(Infinity)) {
      if (kid == null || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  };

  const openComposerFromCurrentSelection = async () => {
    const pair = extractDraftFromToastOrDialog();
    const lgId = leagueId();
    if (!pair || !lgId) return;
    state.error = '';
    state.notice = '';
    state.previewMsg = '';
    state.whenDate = toLocalInput(tomorrowAt(7, 0)).slice(0, 10);
    state.whenTime = '07:00:00';
    state.dryRun = false;
    state.draft = { leagueId: lgId, teamId: await resolveMyTeamId(lgId), ...pair };
    state.tab = 'compose';
    state.open = true;
    renderModal();
    runPreviewCheck();
    refreshJobs();
  };

  const openQueue = () => {
    state.error = '';
    state.notice = '';
    state.tab = state.draft ? 'compose' : 'queue';
    state.open = true;
    renderModal();
    refreshJobs();
  };

  const closeModal = () => {
    state.open = false;
    backdrop?.remove();
    backdrop = null;
  };

  // ---- Modal views ----

  const playerRowCard = (kind, p) => {
    if (!p) {
      return h(
        'div',
        { class: 'fx-sc__pcard is-empty' },
        h('span', { class: 'fx-sc__pbadge', 'data-k': 'none' }, '—'),
        h('div', { class: 'fx-sc__pinfo' }, h('b', null, 'No player dropped'), h('small', null, 'Open roster spot (claim only)')),
      );
    }
    return h(
      'div',
      { class: 'fx-sc__pcard' },
      h('span', { class: 'fx-sc__pbadge', 'data-k': kind }, kind === 'add' ? '+' : '−'),
      p.photo ? h('img', { class: 'fx-sc__pimg', src: p.photo, alt: '' }) : h('div', { class: 'fx-sc__pimg' }),
      h('div', { class: 'fx-sc__pinfo' }, h('b', null, p.name), p.meta && h('small', null, p.meta)),
    );
  };

  const composeView = () => {
    if (!state.draft) {
      return h(
        'div',
        { class: 'fx-sc__empty' },
        h('p', null, 'To schedule a swap:'),
        h('ol', null,
          h('li', null, 'Tap + on any player in the Players pool.'),
          h('li', null, 'Tap "Continue to Drop" and pick who to drop on your Roster.'),
          h('li', null, 'Tap the new "Schedule" button on the bottom bar!'),
        ),
      );
    }

    const runAt = resolveRunAt();
    return h(
      'div',
      { class: 'fx-sc__body' },
      h('div', { class: 'fx-sc__pair' }, playerRowCard('add', state.draft.add), playerRowCard('drop', state.draft.drop)),
      state.previewMsg && h('div', { class: 'fx-sc__preview' }, state.previewMsg),
      h('label', { class: 'fx-sc__lbl' }, 'When to execute (date + 24h time with seconds)'),
      h(
        'div',
        { class: 'fx-sc__dtrow' },
        h('input', { type: 'date', class: 'fx-sc__dt', value: state.whenDate, onchange: (e) => ((state.whenDate = e.target.value), renderModal()) }),
        h('input', {
          type: 'text',
          inputmode: 'numeric',
          class: 'fx-sc__dt fx-sc__tm',
          placeholder: 'HH:MM:SS',
          value: state.whenTime,
          'aria-label': 'Time, 24-hour HH:MM:SS',
          onchange: (e) => ((state.whenTime = e.target.value), renderModal()),
        }),
      ),
      h(
        'div',
        { class: 'fx-sc__toggles' },
        h(
          'label',
          { class: 'fx-sc__chk' },
          h('input', {
            type: 'checkbox',
            checked: state.retry,
            onchange: (e) => {
              state.retry = e.target.checked;
            },
          }),
          h('span', null, h('b', null, 'Retry once after 1 min'), h('small', null, 'If the first attempt fails (e.g. the new period has not started yet)')),
        ),
        h(
          'label',
          { class: 'fx-sc__chk' },
          h('input', {
            type: 'checkbox',
            checked: state.dryRun,
            onchange: (e) => {
              state.dryRun = e.target.checked;
              renderModal();
            },
          }),
          h('span', null, h('b', null, 'Safe Dry-Run (Test Mode)'), h('small', null, 'Wakes at exact time & checks Fantrax, without submitting')),
        ),
      ),
      !isLiveConfigured() &&
        h(
          'div',
          { class: 'fx-sc__banner' },
          'Demo Mode (saved locally in browser). Connect your free Cloudflare Worker in ',
          h(
            'button',
            {
              type: 'button',
              class: 'fx-sc__link',
              onclick: () => {
                state.tab = 'settings';
                renderModal();
              },
            },
            'Settings',
          ),
          ' for real 7:00 AM background execution.',
        ),
      h(
        'button',
        {
          type: 'button',
          class: 'fx-sc__cta',
          disabled: state.saving,
          onclick: submitSchedule,
        },
        state.saving
          ? 'Scheduling…'
          : `${state.dryRun ? 'Schedule Dry-Run' : 'Schedule Swap'} · ${Number.isFinite(runAt) ? fmtWhen(runAt) : 'set a valid time'}`,
      ),
    );
  };

  const queueView = () => {
    const pending = state.jobs.filter((j) => j.status === 'pending' || j.status === 'running');
    const history = state.jobs.filter((j) => j.status !== 'pending' && j.status !== 'running');

    const jobCard = (j) =>
      h(
        'div',
        { class: `fx-sc__job is-${j.status}` },
        h(
          'div',
          { class: 'fx-sc__jobtop' },
          h('span', { class: 'fx-sc__when' }, fmtWhen(j.runAt)),
          h(
            'span',
            { class: 'fx-sc__status', 'data-st': j.status },
            j.status === 'pending'
              ? j.dryRun
                ? 'Scheduled (Dry)'
                : 'Scheduled'
              : j.status === 'dry_run_ok'
                ? 'Dry-Run OK'
                : j.status === 'skipped'
                  ? 'Not out'
                  : j.status,
          ),
        ),
        j.kind === 'activate'
          ? h(
              'div',
              { class: 'fx-sc__jobplayers' },
              h('span', { class: 'is-add' }, `+ ${j.cond?.ir?.name || j.add?.name} (from IR)`),
              h('span', { class: 'is-drop' }, `− ${j.cond?.drop?.name || j.drop?.name}`),
            )
          : j.kind === 'lineup'
          ? h(
              'div',
              { class: 'fx-sc__jobplayers' },
              h('span', { class: 'is-drop' }, `If ${j.cond?.watch?.name || j.drop?.name} is OUT`),
              h('span', { class: 'is-add' }, `start ${j.cond?.sub?.name || j.add?.name}`),
            )
          : h(
              'div',
              { class: 'fx-sc__jobplayers' },
              h('span', { class: 'is-add' }, `+ ${j.add?.name || j.add?.id}`),
              j.drop?.name ? h('span', { class: 'is-drop' }, `− ${j.drop.name}`) : h('span', { class: 'is-muted' }, '(no drop)'),
            ),
        j.kind === 'activate' && h('div', { class: 'fx-sc__jobmsg' }, `Only if ${j.cond?.ir?.name || j.add?.name} has no injury tag or is P`),
        j.kind === 'activate' &&
          h(
            'div',
            { class: 'fx-sc__jobmsg' },
            'Roster changes:',
            h('ol', { class: 'fx-sc__jobmoves' }, (j.cond?.final || (j.cond?.moves || []).map((m) => `${m.player?.name} → ${m.label || m.to}`)).map((t) => h('li', null, t))),
          ),
        j.kind === 'lineup' && j.status === 'pending' && j.cond?.tipoff && h('div', { class: 'fx-sc__jobmsg' }, `Checks every minute until tip-off ${fmtWhen(j.cond.tipoff)}`),
        j.resultMsg && h('div', { class: 'fx-sc__jobmsg' }, j.resultMsg),
        h(
          'div',
          { class: 'fx-sc__jobact' },
          h(
            'button',
            { type: 'button', class: 'fx-sc__del', onclick: () => cancelJob(j.id) },
            j.status === 'pending' ? 'Cancel' : 'Remove',
          ),
        ),
      );

    return h(
      'div',
      { class: 'fx-sc__body' },
      state.notice && h('div', { class: 'fx-sc__ok' }, state.notice),
      !isLiveConfigured() &&
        h(
          'div',
          { class: 'fx-sc__banner' },
          'Running in UI Demo Mode. Set Worker URL & Token in Settings when ready.',
        ),
      state.loading && !state.jobs.length && h('p', { class: 'fx-sc__muted' }, 'Loading scheduled moves…'),
      !state.loading &&
        !state.jobs.length &&
        h(
          'div',
          { class: 'fx-sc__empty' },
          h('p', null, 'No scheduled transactions yet.'),
          h('small', null, 'Pick a player (+) on the Players page, pick a drop on Roster, then tap Schedule on the bottom toast.'),
        ),
      pending.length > 0 && h('div', { class: 'fx-sc__sec' }, h('h4', null, `Upcoming (${pending.length})`), ...pending.map(jobCard)),
      history.length > 0 && h('div', { class: 'fx-sc__sec' }, h('h4', null, 'Recent History'), ...history.map(jobCard)),
    );
  };

  const settingsView = () => {
    const cfg = loadCfg();
    let codeInput;
    let urlInput;
    let tokInput;
    let cookieInput;

    const onSave = async () => {
      state.error = '';
      state.notice = '';
      const [codeUrl, codeToken] = codeInput.value.trim().split('|');
      saveCfg(codeUrl && codeToken ? { url: codeUrl, token: codeToken } : { url: urlInput.value, token: tokInput.value });
      if (!isLiveConfigured()) {
        state.notice = 'Cleared Worker config — back in local Demo Mode.';
        await refreshJobs();
        return;
      }
      state.testing = true;
      renderModal();
      try {
        if (cookieInput.value.trim()) {
          await workerFetch('/cookie', { method: 'POST', body: JSON.stringify({ fxRm: cookieInput.value.trim() }) });
          cookieInput.value = '';
        }
        const health = await workerFetch('/health');
        state.notice = health.ok
          ? `Connected! Authenticated as Fantrax user ${health.userId}`
          : 'Worker reachable, but FX_RM cookie is missing or expired.';
        await refreshJobs();
      } catch (err) {
        state.error = err.message || String(err);
      } finally {
        state.testing = false;
        renderModal();
      }
    };

    return h(
      'div',
      { class: 'fx-sc__body' },
      state.notice && h('div', { class: 'fx-sc__ok' }, state.notice),
      h('label', { class: 'fx-sc__lbl' }, 'Setup code (paste once: url|token)'),
      (codeInput = h('input', { type: 'password', class: 'fx-sc__in', placeholder: 'https://…workers.dev|token' })),
      h('label', { class: 'fx-sc__lbl' }, 'Or enter separately: Worker URL'),
      (urlInput = h('input', {
        type: 'url',
        class: 'fx-sc__in',
        placeholder: 'https://fantrax-scheduler.<your-subdomain>.workers.dev',
        value: cfg.url || '',
      })),
      h('label', { class: 'fx-sc__lbl' }, 'Auth Token (AUTH_TOKEN secret)'),
      (tokInput = h('input', {
        type: 'password',
        class: 'fx-sc__in',
        placeholder: 'Bearer secret token',
        value: cfg.token || '',
      })),
      h('label', { class: 'fx-sc__lbl' }, 'Update FX_RM Cookie (optional — if not set via wrangler secret)'),
      (cookieInput = h('input', {
        type: 'password',
        class: 'fx-sc__in',
        placeholder: 'Paste FX_RM cookie value to update Worker',
      })),
      h(
        'button',
        { type: 'button', class: 'fx-sc__cta', disabled: state.testing, onclick: onSave },
        state.testing ? 'Testing connection…' : 'Save & Test Connection',
      ),
    );
  };

  // ---- Conditional lineup swap ("If OUT") ----

  const NEWS_TIP = /^[A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2}/;
  // Same rule as scripts/injury-badge.js: "<injury> - <status> - Expected return <date>"; news icons start with a date
  const injuryOf = (icons = []) => {
    for (const ic of icons) {
      const tip = String(ic.tooltip || '');
      if (!tip || NEWS_TIP.test(tip)) continue;
      const status = tip.split(/\s+-\s+/)[1] ?? tip;
      if (/game[-\s]?time/i.test(status)) return 'GTD';
      if (/questionable/i.test(status)) return 'Q';
      if (/doubtful/i.test(status)) return 'D';
      if (/probable/i.test(status)) return 'P';
      if (/day[-\s]?to[-\s]?day/i.test(status)) return 'DTD';
      if (/\bout\b|season[-\s]?ending|injured (reserve|list)|\bIL\b/i.test(status) || ic.typeId === '30') return 'O';
    }
    return null;
  };

  // "PHI<br/>Sat 2:00AM" (viewer's time zone) -> timestamp of that game, null when the cell has no time
  const gameStartOf = (text) => {
    const m = String(text || '').match(/(Sun|Mon|Tue|Wed|Thu|Fri|Sat)\w*\s+(\d{1,2}):(\d{2})\s*(AM|PM)/i);
    if (!m) return null;
    const now = new Date();
    for (let off = -1; off <= 6; off++) {
      const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + off);
      if (WEEKDAYS[d.getDay()].toLowerCase() !== m[1].toLowerCase()) continue;
      d.setHours((+m[2] % 12) + (/pm/i.test(m[4]) ? 12 : 0), +m[3], 0, 0);
      if (d.getTime() > Date.now() - 3 * 3600000) return d.getTime();
    }
    return null;
  };

  // The roster is the current scoring period, so any opponent in the Opp cell means a game today. "@BKN<br/>Fri 2:30AM"
  // -> "@BKN 2:30AM": the opponent as on the Roster page plus the start time (viewer's time zone)
  const todayOppOf = (text) => {
    const first = String(text || '').split(/<br\s*\/?>/i)[0];
    const opp = stripTags(first).replace(/(Sun|Mon|Tue|Wed|Thu|Fri|Sat)\w*\s+\d{1,2}:\d{2}\s*(AM|PM)/i, '').trim();
    if (!opp || /^[-–—]+$/.test(opp)) return null;
    const time = stripTags(text).match(/\d{1,2}:\d{2}\s*(?:AM|PM)/i)?.[0].replace(/\s+/g, '');
    return time ? `${opp} ${time}` : opp;
  };

  const loadLineupRoster = async () => {
    const L = state.lineup;
    const lgId = leagueId();
    if (!lgId || L.loading) return;
    L.loading = true;
    L.err = '';
    renderModal();
    try {
      const teamId = await resolveMyTeamId(lgId);
      const res = await fetch(`/fxpa/req?leagueId=${lgId}`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain' },
        body: JSON.stringify({ uiv: 3, refUrl: location.href, msgs: [{ method: 'getTeamRosterInfo', data: { leagueId: lgId, teamId } }] }),
      });
      const d = (await res.json()).responses?.[0]?.data;
      if (!d?.tables) throw new Error('Could not load the roster');
      const table = d.tables[0];
      const oppIdx = table.header.cells.findIndex((c) => c.key === 'opponent');
      const players = d.tables
        .flatMap((t) => t.rows)
        .filter((r) => r.scorer?.scorerId && !r.secondary)
        .map((r) => ({
          id: r.scorer.scorerId,
          name: r.scorer.shortName || r.scorer.name,
          meta: `${r.scorer.posShortNames || ''} - ${r.scorer.teamShortName || ''}`,
          photo: r.scorer.headshotUrl || '',
          posId: r.posId,
          statusId: r.statusId,
          elig: r.eligiblePosIds || [],
          eligSt: r.eligibleStatusIds || [],
          inj: injuryOf(r.scorer.icons),
          game: oppIdx >= 0 ? gameStartOf(r.cells?.[oppIdx]?.content) : null,
          gameText: oppIdx >= 0 ? stripTags(r.cells?.[oppIdx]?.content) : '',
          today: oppIdx >= 0 ? todayOppOf(r.cells?.[oppIdx]?.content) : null,
        }));
      // Slot names from the players' own positions (posIdsNoFlex lines up with posShortNames); the extra slot is the flex spot
      const posNames = { 307: 'Util' };
      for (const r of d.tables.flatMap((t) => t.rows)) {
        const ids = r.scorer?.posIdsNoFlex || [];
        const names = String(r.scorer?.posShortNames || '').split(',');
        if (ids.length === names.length) ids.forEach((id, i) => (posNames[id] = names[i].trim()));
      }
      L.roster = { teamId, players, posNames };
      if (L.watch && !players.some((p) => p.id === L.watch.id)) L.watch = null;
    } catch (err) {
      L.err = err.message || String(err);
    } finally {
      L.loading = false;
      renderModal();
    }
  };

  const stripTags = (s) => String(s || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

  const LEAD_OPTIONS = [5, 10, 15, 30, 60, 120];

  // Checks start `lead` minutes before the starter's tip-off, or at a chosen clock time (the latest such time before tip-off),
  // at once when that is already past, and repeat every minute until tip-off
  const lineupTimes = () => {
    const { watch, lead, atTime } = state.lineup;
    const tipoff = watch?.game ?? null;
    if (!tipoff) return { tipoff, runAt: null };
    let start = tipoff - lead * 60000;
    const m = atTime.match(/^(\d{1,2}):(\d{2})$/);
    if (m && +m[1] <= 23 && +m[2] <= 59) {
      const d = new Date(tipoff);
      d.setHours(+m[1], +m[2], 0, 0);
      if (d.getTime() >= tipoff) d.setDate(d.getDate() - 1);
      start = d.getTime();
    }
    return { tipoff, runAt: Math.max(start, Date.now() + 5000) };
  };

  const parseWhen = (date, time) => {
    const m = time.trim().match(/^(\d{1,2}):(\d{2})$/);
    if (!date || !m || +m[1] > 23 || +m[2] > 59) return NaN;
    const [y, mo, d] = date.split('-').map(Number);
    return new Date(y, mo - 1, d, +m[1], +m[2], 0, 0).getTime();
  };

  // Slot simulation for the IR tab (the Worker re-runs the same rules on the live roster). Each move is
  // { id, dest }: dest is 'bench' | 'ir' | 'pos:<posId>' (an open active slot) | 'swap:<playerId>' (take that active
  // player's slot, he goes to the bench). The dropped player's active slot opens up.
  const slotLabel = (stId) => ({ '1': 'active', '2': 'bench', '3': 'IR' })[stId] || '';
  const posNameOf = (posId) => state.lineup.roster?.posNames?.[posId] || `Slot ${posId}`;

  // Where a player can go from a given simulated state: open slots he can play, swaps with active players, bench / IR
  const destOptions = (p, st, free) => {
    const cur = st.get(p.id);
    const out = [];
    if (!cur) return out;
    const players = state.lineup.roster.players;
    // An active player can also shift into an open slot (it frees the one he leaves, e.g. Util -> C)
    if (p.eligSt.includes('1')) {
      for (const x of [...new Set(free)]) if (p.elig.includes(x) && !(cur.stId === '1' && x === cur.posId)) out.push({ dest: `pos:${x}`, label: `${cur.stId === '1' ? 'Shift to' : 'Open'} ${posNameOf(x)} slot` });
    }
    if (cur.stId !== '1' && p.eligSt.includes('1')) {
      for (const o of players) {
        const os = st.get(o.id);
        if (o.id !== p.id && os?.stId === '1' && o.eligSt.includes('2') && p.elig.includes(os.posId)) out.push({ dest: `swap:${o.id}`, label: `Swap with ${o.name} (${posNameOf(os.posId)})` });
      }
    }
    if (cur.stId !== '2' && p.eligSt.includes('2')) out.push({ dest: 'bench', label: 'To the bench' });
    if (cur.stId !== '3' && p.eligSt.includes('3')) out.push({ dest: 'ir', label: 'To IR' });
    return out;
  };

  const planMoves = (players, dropId, moves) => {
    const st = new Map(players.map((p) => [p.id, { posId: p.posId, stId: p.statusId }]));
    const free = [];
    const dropped = st.get(dropId);
    if (dropped?.stId === '1') free.push(dropped.posId);
    st.delete(dropId);
    const errs = [];
    const before = [];
    moves.forEach((m, i) => {
      before.push({ st: new Map(st), free: [...free] });
      const p = players.find((x) => x.id === m.id);
      const cur = st.get(m.id);
      if (!p || !cur) return (errs[i] = 'Pick a player');
      if (!destOptions(p, st, free).some((o) => o.dest === m.dest)) return (errs[i] = m.dest ? 'This move is not possible at this point' : 'Pick where to move him');
      const [kind, arg] = m.dest.split(':');
      if (kind === 'pos') {
        free.splice(free.indexOf(arg), 1);
        if (cur.stId === '1') free.push(cur.posId);
        st.set(m.id, { posId: arg, stId: '1' });
      } else if (kind === 'swap') {
        const o = st.get(arg);
        st.set(arg, { posId: o.posId, stId: '2' });
        st.set(m.id, { posId: o.posId, stId: '1' });
      } else {
        const want = kind === 'ir' ? '3' : '2';
        if (cur.stId === '1') free.push(cur.posId);
        st.set(m.id, { posId: p.elig.includes(cur.posId) ? cur.posId : p.elig[0] || cur.posId, stId: want });
      }
    });
    return { errs, state: st, free, before };
  };

  // The move as sent to the Worker
  const moveForWorker = (m, players) => {
    const [kind, arg] = m.dest.split(':');
    const player = (({ id, name, meta, photo }) => ({ id, name, meta, photo }))(players.find((p) => p.id === m.id));
    if (kind === 'pos') return { player, to: 'active', posId: arg, label: `${posNameOf(arg)} slot` };
    if (kind === 'swap') {
      const o = players.find((p) => p.id === arg);
      return { player, to: 'active', swap: { id: o.id, name: o.name }, label: `swap with ${o.name}` };
    }
    return { player, to: kind, label: kind === 'ir' ? 'IR' : 'bench' };
  };

  // The net result of the recorded moves: every player whose slot ends up different, as "name → slot" (first moved first)
  const netChanges = (players, dropId, moves) => {
    const { state: st } = planMoves(players, dropId, moves);
    const ids = [];
    for (const m of moves) for (const id of [m.id, m.dest.startsWith('swap:') ? m.dest.slice(5) : null]) if (id && !ids.includes(id)) ids.push(id);
    return ids
      .map((id) => ({ p: players.find((x) => x.id === id), f: st.get(id) }))
      .filter(({ p, f }) => p && f && (f.stId !== p.statusId || f.posId !== p.posId))
      .map(({ p, f }) => `${p.name} → ${f.stId === '1' ? posNameOf(f.posId) : f.stId === '2' ? 'bench' : 'IR'}`);
  };

  const slotName = slotLabel;

  // The IR player always goes to the bench first; the chained moves follow
  const fullMoves = () => [{ id: state.act.ir.id, dest: 'bench' }, ...state.act.moves];

  const submitActivate = async () => {
    const A = state.act;
    const runAt = parseWhen(A.date, A.time);
    if (!A.ir || !A.drop || state.saving) return;
    state.error = '';
    state.notice = '';
    if (!Number.isFinite(runAt)) {
      state.error = 'Enter a valid date and a 24-hour time (HH:MM).';
      renderModal();
      return;
    }
    if (runAt <= Date.now() + 3000) {
      state.error = 'Pick a time in the future.';
      renderModal();
      return;
    }
    state.saving = true;
    renderModal();
    try {
      const lgId = leagueId();
      const teamId = state.lineup.roster?.teamId || (await resolveMyTeamId(lgId));
      if (!lgId || !teamId) throw new Error('Could not resolve leagueId / teamId.');
      const pick = ({ id, name, meta, photo }) => ({ id, name, meta, photo });
      const players = state.lineup.roster.players;
      const moves = fullMoves().map((m) => moveForWorker(m, players));
      const payload = {
        kind: 'activate',
        leagueId: lgId,
        teamId,
        add: pick(A.ir),
        drop: pick(A.drop),
        cond: { ir: pick(A.ir), drop: pick(A.drop), moves, final: netChanges(players, A.drop.id, fullMoves()) },
        runAt,
        tz: tz(),
        retry: false,
        dryRun: state.dryRun,
      };
      if (isLiveConfigured()) {
        const res = await workerFetch('/jobs', { method: 'POST', body: JSON.stringify(payload) });
        // A Worker without this feature stores it as a plain claim: remove that job so it can never run
        if (res.job?.kind !== 'activate') {
          if (res.job?.id) await workerFetch(`/jobs/${encodeURIComponent(res.job.id)}`, { method: 'DELETE' }).catch(() => {});
          throw new Error('Your Worker is out of date and does not support this move. Deploy the latest worker first. Nothing was scheduled.');
        }
      } else {
        const demo = loadDemoJobs();
        demo.unshift({ id: Math.random().toString(36).slice(2, 9), ...payload, status: 'pending', createdAt: Date.now() });
        saveDemoJobs(demo);
      }
      state.notice = `Scheduled for ${fmtWhen(runAt)}${state.dryRun ? ' (Dry-run, nothing will be dropped)' : ''}`;
      A.view = 'build';
      A.timeTouched = false;
      A.sel = null;
      A.ir = null;
      A.drop = null;
      A.moves = [];
      state.tab = 'queue';
      await refreshJobs();
    } catch (err) {
      state.error = err.message || String(err);
    } finally {
      state.saving = false;
      renderModal();
    }
  };

  const submitLineup = async () => {
    const L = state.lineup;
    const { tipoff, runAt } = lineupTimes();
    if (!L.watch || !L.sub || !tipoff || state.saving) return;
    state.error = '';
    state.notice = '';
    state.saving = true;
    renderModal();
    try {
      const lgId = leagueId();
      const teamId = L.roster?.teamId || (await resolveMyTeamId(lgId));
      if (!lgId || !teamId) throw new Error('Could not resolve leagueId / teamId.');
      const pick = ({ id, name, meta, photo }) => ({ id, name, meta, photo });
      const payload = {
        kind: 'lineup',
        leagueId: lgId,
        teamId,
        add: pick(L.sub),
        drop: pick(L.watch),
        cond: { watch: pick(L.watch), sub: pick(L.sub), tipoff },
        runAt,
        tz: tz(),
        faOnly: false,
        dryRun: state.dryRun,
      };
      if (isLiveConfigured()) {
        await workerFetch('/jobs', { method: 'POST', body: JSON.stringify(payload) });
      } else {
        const demo = loadDemoJobs();
        demo.unshift({ id: Math.random().toString(36).slice(2, 9), ...payload, status: 'pending', createdAt: Date.now() });
        saveDemoJobs(demo);
      }
      state.notice = `Will watch ${L.watch.name} from ${fmtWhen(runAt)} until tip-off ${fmtWhen(tipoff)}${state.dryRun ? ' (Dry-run)' : ''}`;
      L.watch = null;
      L.sub = null;
      state.tab = 'queue';
      await refreshJobs();
    } catch (err) {
      state.error = err.message || String(err);
    } finally {
      state.saving = false;
      renderModal();
    }
  };

  const injChip = (code) => code && h('span', { class: 'fx-sc__inj', 'data-status': code === 'GTD' || code === 'DTD' ? 'Q' : code }, code);

  const todayChip = (p) => p?.today && h('span', { class: 'fx-sc__today', title: `Plays today ${p.today}` }, p.today);

  const pickRow = (p, { selected, disabled, onclick, note }) =>
    h(
      'button',
      { type: 'button', class: `fx-sc__prow${selected ? ' is-on' : ''}`, disabled, onclick },
      p.photo ? h('img', { class: 'fx-sc__pimg', src: p.photo, alt: '' }) : h('div', { class: 'fx-sc__pimg' }),
      h('div', { class: 'fx-sc__pinfo' }, h('b', null, p.name, todayChip(p)), h('small', null, [p.meta, note].filter(Boolean).join(' · '))),
      injChip(p.inj),
      selected ? h('span', { class: 'fx-sc__ord' }, '✓') : null,
    );

  // Native-looking segmented control (a row of buttons) instead of a dropdown
  const segmented = (options, value, onpick, label) =>
    h(
      'div',
      { class: 'fx-sc__seg', role: 'group', 'aria-label': label },
      options.map(([v, t]) => h('button', { type: 'button', class: 'fx-sc__segb', 'aria-pressed': String(v === value), onclick: () => onpick(v) }, t)),
    );

  const lineupView = () => {
    const L = state.lineup;
    if (L.loading && !L.roster) return h('div', { class: 'fx-sc__body' }, h('p', { class: 'fx-sc__muted' }, 'Loading your roster…'));
    if (!L.roster) {
      return h('div', { class: 'fx-sc__body' }, L.err && h('div', { class: 'fx-sc__err' }, L.err), h('button', { type: 'button', class: 'fx-sc__cta', onclick: loadLineupRoster }, 'Load my roster'));
    }
    const { players } = L.roster;
    const upcoming = (p) => p.game && p.game > Date.now() + 15000;
    const starters = players
      .filter((p) => p.statusId === '1')
      .sort((a, b) => (upcoming(b) ? 1 : 0) - (upcoming(a) ? 1 : 0) || (b.inj ? 1 : 0) - (a.inj ? 1 : 0));
    const bench = L.watch ? players.filter((p) => p.statusId === '2' && p.elig.includes(L.watch.posId)) : [];
    const { tipoff, runAt } = lineupTimes();

    return h(
      'div',
      { class: 'fx-sc__body' },
      L.err && h('div', { class: 'fx-sc__err' }, L.err),
      h('label', { class: 'fx-sc__lbl' }, '1 · If this starter gets the OUT tag'),
      h(
        'div',
        { class: 'fx-sc__plist' },
        starters.map((p) =>
          pickRow(p, {
            selected: L.watch?.id === p.id,
            disabled: !upcoming(p),
            note: upcoming(p) ? `tip-off ${fmtWhen(p.game)}` : p.game ? 'game started' : 'no game',
            onclick: () => {
              L.watch = L.watch?.id === p.id ? null : p;
              L.sub = null;
              renderModal();
            },
          }),
        ),
      ),
      L.watch &&
        h(
          'div',
          { class: 'fx-sc__body' },
          h('label', { class: 'fx-sc__lbl' }, '2 · Start this bench player instead'),
          bench.length
            ? h(
                'div',
                { class: 'fx-sc__plist' },
                bench.map((p) =>
                  pickRow(p, {
                    selected: L.sub?.id === p.id,
                    disabled: p.inj === 'O',
                    note: p.inj === 'O' ? 'out' : '',
                    onclick: () => {
                      L.sub = L.sub?.id === p.id ? null : p;
                      renderModal();
                    },
                  }),
                ),
              )
            : h('p', { class: 'fx-sc__muted' }, 'No bench player is eligible for this slot.'),
          h('label', { class: 'fx-sc__lbl' }, '3 · Start checking'),
          segmented(
            LEAD_OPTIONS.map((m) => [m, m >= 60 ? `${m / 60} h` : `${m} min`]),
            L.atTime ? null : L.lead,
            (m) => {
              L.lead = m;
              L.atTime = '';
              renderModal();
            },
            'Minutes before tip-off',
          ),
          h(
            'div',
            { class: 'fx-sc__dtrow' },
            h('input', {
              type: 'text',
              inputmode: 'numeric',
              class: 'fx-sc__dt fx-sc__tm',
              placeholder: 'or HH:MM',
              value: L.atTime,
              'aria-label': 'Start checking at a fixed time, 24-hour HH:MM',
              onchange: (e) => {
                L.atTime = e.target.value.trim();
                renderModal();
              },
            }),
          ),
          h(
            'div',
            { class: 'fx-sc__preview' },
            `Checks every minute from ${fmtWhen(runAt)} until tip-off at ${fmtWhen(tipoff)}. OUT tag: swap. P tag or no tag: he plays, nothing changes. Q / D: keeps checking.`,
          ),
          h(
            'label',
            { class: 'fx-sc__chk' },
            h('input', {
              type: 'checkbox',
              checked: state.dryRun,
              onchange: (e) => {
                state.dryRun = e.target.checked;
                renderModal();
              },
            }),
            h('span', null, h('b', null, 'Safe Dry-Run (Test Mode)'), h('small', null, 'Checks at the exact time and reports what it would do, without changing the lineup')),
          ),
          !isLiveConfigured() &&
            h('div', { class: 'fx-sc__banner' }, 'Demo Mode (saved locally). Connect your Cloudflare Worker in Settings for real background checks.'),
          h(
            'button',
            { type: 'button', class: 'fx-sc__cta', disabled: state.saving || !L.sub, onclick: submitLineup },
            state.saving ? 'Scheduling…' : !L.sub ? 'Pick a bench player' : state.dryRun ? 'Schedule Dry-Run' : 'Schedule Conditional Swap',
          ),
        ),
    );
  };

  const activateView = () => {
    const L = state.lineup;
    const A = state.act;
    if (L.loading && !L.roster) return h('div', { class: 'fx-sc__body' }, h('p', { class: 'fx-sc__muted' }, 'Loading your roster…'));
    if (!L.roster) {
      return h('div', { class: 'fx-sc__body' }, L.err && h('div', { class: 'fx-sc__err' }, L.err), h('button', { type: 'button', class: 'fx-sc__cta', onclick: loadLineupRoster }, 'Load my roster'));
    }
    if (!A.date) A.date = toLocalInput(Date.now()).slice(0, 10);
    const { players } = L.roster;
    const stage = !A.ir ? 0 : !A.drop ? 1 : 2;
    const plan = planMoves(players, A.drop?.id, A.ir ? fullMoves() : []);
    const valid = Boolean(A.ir && A.drop && plan.errs.every((e) => !e));
    const runAt = parseWhen(A.date, A.time);
    const stOf = (p) => plan.state.get(p.id) || { posId: p.posId, stId: p.statusId };
    const redraw = () => renderModal();

    // Default run time: the first game that starts among the players involved (IR player, dropped, moved, swapped with)
    const defaultRunTime = () => {
      if (A.timeTouched) return;
      const ids = new Set([A.ir.id, A.drop.id]);
      for (const m of A.moves) {
        ids.add(m.id);
        if (m.dest.startsWith('swap:')) ids.add(m.dest.slice(5));
      }
      const games = players.filter((p) => ids.has(p.id) && p.game && p.game > Date.now() + 60000).map((p) => p.game);
      if (!games.length) return;
      const first = toLocalInput(Math.min(...games));
      A.date = first.slice(0, 10);
      A.time = first.slice(11, 16);
    };

    // What is recorded so far, in the order the Worker runs it
    const moveText = (m) => `${players.find((p) => p.id === m.id)?.name} → ${moveForWorker(m, players).label}`;
    const lines = [];
    if (A.drop) lines.push(`Drop ${A.drop.name}`);
    if (A.ir) lines.push(`${A.ir.name} → bench`);
    for (const m of A.moves) lines.push(moveText(m));
    const finalLines = valid ? [`Drop ${A.drop.name}`, ...netChanges(players, A.drop.id, fullMoves())] : lines;
    const undo = () => {
      A.sel = null;
      if (A.moves.length) A.moves.pop();
      else if (A.drop) A.drop = null;
      else A.ir = null;
      redraw();
    };

    // Pick a player, then tap where he goes on the roster itself: an empty slot, an active player to swap with, or the
    // Bench / Injured reserve header. Spots he cannot go to are greyed out.
    const selP = stage === 2 && A.sel ? players.find((p) => p.id === A.sel) : null;
    const targets = new Set(selP ? destOptions(selP, plan.state, plan.free).map((o) => o.dest) : []);
    const moveTo = (dest) => {
      A.moves.push({ id: selP.id, dest });
      A.sel = null;
      redraw();
    };

    const rosterRow = (p, slot, { interactive, dest }) => {
      const isSel = Boolean(selP && p?.id === selP.id);
      let tappable = false;
      if (interactive) {
        if (stage === 0) tappable = p?.statusId === '3';
        else if (stage === 1) tappable = Boolean(p) && p.statusId !== '3';
        else tappable = selP ? isSel || Boolean(dest && targets.has(dest)) : Boolean(p);
      }
      const grey = interactive && (stage < 2 ? Boolean(p) && !tappable : Boolean(selP) && !tappable);
      const cls = `fx-sc__rrow${p ? '' : ' is-empty'}${tappable ? ' is-tap' : ''}${grey ? ' is-off' : ''}${isSel ? ' is-sel' : ''}${selP && !isSel && tappable ? ' is-target' : ''}`;
      const inner = [
        h('span', { class: 'fx-sc__rslot' }, slot),
        p?.photo ? h('img', { class: 'fx-sc__pimg', src: p.photo, alt: '' }) : h('div', { class: 'fx-sc__pimg' }),
        h('div', { class: 'fx-sc__pinfo' }, h('b', null, p ? p.name : selP && tappable ? 'Move here' : 'Empty', todayChip(p)), p && h('small', null, p.meta)),
        p && injChip(p.inj),
      ];
      if (!tappable) return h('div', { class: cls }, inner);
      return h(
        'button',
        {
          type: 'button',
          class: cls,
          onclick: () => {
            if (stage === 0) A.ir = p;
            else if (stage === 1) A.drop = p;
            else if (selP) {
              if (isSel) A.sel = null;
              else return moveTo(dest);
            } else A.sel = p.id;
            redraw();
          },
        },
        inner,
      );
    };

    // Roster page layout: active slots in roster order (a slot nobody fills is empty), then bench and injured reserve
    const rosterBlock = ({ interactive }) => {
      const left = players.filter((p) => p.id !== A.drop?.id);
      const active = left.filter((p) => stOf(p).stId === '1');
      const used = new Set();
      const activeRows = players
        .filter((p) => p.statusId === '1')
        .map((slotOwner) => {
          const hit = active.find((p) => !used.has(p.id) && stOf(p).posId === slotOwner.posId);
          if (hit) used.add(hit.id);
          const slot = posNameOf(slotOwner.posId);
          return hit ? rosterRow(hit, slot, { interactive, dest: `swap:${hit.id}` }) : rosterRow(null, slot, { interactive, dest: `pos:${slotOwner.posId}` });
        });
      const inSlot = (stId) => left.filter((p) => stOf(p).stId === stId).sort((a, b) => players.indexOf(a) - players.indexOf(b));
      const head = (title, dest) => {
        if (!(interactive && selP)) return h('div', { class: 'fx-sc__rhead' }, title);
        const ok = targets.has(dest);
        return ok
          ? h('button', { type: 'button', class: 'fx-sc__rhead fx-sc__rhead--target', onclick: () => moveTo(dest) }, `${title} · move here`)
          : h('div', { class: 'fx-sc__rhead is-off' }, title);
      };
      const rowsOf = (stId, slot) => inSlot(stId).map((p) => rosterRow(p, slot, { interactive, dest: null }));
      const irSection = [head('Injured reserve', 'ir'), rowsOf('3', 'IR')];
      return h(
        'div',
        { class: 'fx-sc__roster' },
        interactive && stage === 0 && irSection, // the IR players come first while one has to be picked
        A.drop &&
          h('div', { class: 'fx-sc__rrow is-dropped' }, h('span', { class: 'fx-sc__rslot' }, 'Drop'), A.drop.photo ? h('img', { class: 'fx-sc__pimg', src: A.drop.photo, alt: '' }) : h('div', { class: 'fx-sc__pimg' }), h('div', { class: 'fx-sc__pinfo' }, h('b', null, A.drop.name), h('small', null, 'dropped from the roster'))),
        head('Active', null),
        activeRows,
        head('Bench', 'bench'),
        rowsOf('2', 'Bn'),
        !(interactive && stage === 0) && irSection,
      );
    };

    if (A.view === 'review' && valid) {
      return h(
        'div',
        { class: 'fx-sc__body' },
        L.err && h('div', { class: 'fx-sc__err' }, L.err),
        h('button', { type: 'button', class: 'fx-sc__link', onclick: () => ((A.view = 'build'), redraw()) }, '‹ Back to the roster'),
        h(
          'div',
          { class: 'fx-sc__preview' },
          h('b', null, 'Summary'),
          h('div', null, `${Number.isFinite(runAt) ? fmtWhen(runAt) : 'At the chosen time'}: if ${A.ir.name} has no injury tag or is P:`),
          h('ol', null, finalLines.map((l) => h('li', null, l))),
          h('div', null, 'Any other status (Q, D, OUT…): nothing changes and nobody is dropped.'),
        ),
        h('label', { class: 'fx-sc__lbl' }, 'When to run (date + 24h time)'),
        h(
          'div',
          { class: 'fx-sc__dtrow' },
          h('input', { type: 'date', class: 'fx-sc__dt', value: A.date, onchange: (e) => ((A.date = e.target.value), (A.timeTouched = true), redraw()) }),
          h('input', {
            type: 'text',
            inputmode: 'numeric',
            class: 'fx-sc__dt fx-sc__tm',
            placeholder: 'HH:MM',
            value: A.time,
            'aria-label': 'Time, 24-hour HH:MM',
            onchange: (e) => ((A.time = e.target.value), (A.timeTouched = true), redraw()),
          }),
        ),
        h('label', { class: 'fx-sc__lbl' }, 'Your roster after the moves'),
        rosterBlock({ interactive: false }),
        h(
          'label',
          { class: 'fx-sc__chk' },
          h('input', {
            type: 'checkbox',
            checked: state.dryRun,
            onchange: (e) => {
              state.dryRun = e.target.checked;
              redraw();
            },
          }),
          h('span', null, h('b', null, 'Safe Dry-Run (Test Mode)'), h('small', null, 'Runs every check at the chosen time and reports what it would do. Never drops anyone')),
        ),
        !isLiveConfigured() && h('div', { class: 'fx-sc__banner' }, 'Demo Mode (saved locally). Connect your Cloudflare Worker in Settings for real background checks.'),
        h('div', { class: 'fx-sc__muted' }, 'Everything is checked with Fantrax first; the drop is skipped if the moves would fail.'),
        h('button', { type: 'button', class: 'fx-sc__cta', disabled: state.saving, onclick: submitActivate }, state.saving ? 'Scheduling…' : state.dryRun ? 'Schedule Dry-Run' : 'Approve & Schedule'),
      );
    }

    const hint = [
      '1 · Tap your injured-reserve player. The moves run only once he is healthy (no injury tag or P).',
      `2 · Tap the player to drop if ${A.ir?.name} is healthy.`,
      selP
        ? targets.size
          ? `Tap where ${selP.name} should go: an empty slot, a player to swap with, or the Bench / IR heading. Greyed spots are not possible.`
          : `No move is possible for ${selP.name} right now. Open a slot first (move an active player to the bench), or tap him again to cancel.`
        : '3 · Tap a player to move him. Each move is recorded.',
    ][stage];

    return h(
      'div',
      { class: 'fx-sc__body' },
      L.err && h('div', { class: 'fx-sc__err' }, L.err),
      h('div', { class: 'fx-sc__preview' }, hint),
      lines.length > 0 &&
        h(
          'div',
          { class: 'fx-sc__log' },
          h('div', { class: 'fx-sc__logtop' }, h('b', null, 'Recorded'), h('button', { type: 'button', class: 'fx-sc__del', onclick: undo }, 'Undo')),
          A.ir && h('div', { class: 'fx-sc__muted' }, `Only if ${A.ir.name} has no injury tag or is P`),
          h('ol', null, lines.map((l) => h('li', null, l))),
        ),
      rosterBlock({ interactive: true }),
      valid && h('button', { type: 'button', class: 'fx-sc__cta', onclick: () => ((A.view = 'review'), (A.sel = null), defaultRunTime(), redraw()) }, 'Review & schedule ›'),
    );
  };

  const renderModal = () => {
    if (!state.open) return;
    if (!backdrop) {
      backdrop = h('div', {
        class: 'fx-sc-backdrop',
        onclick: (e) => {
          if (e.target === backdrop) closeModal();
        },
      });
      document.body.append(backdrop);
    }

    const pendingCount = state.jobs.filter((j) => j.status === 'pending').length;
    const sheet = h(
      'div',
      { class: 'fx-sc-sheet', role: 'dialog', 'aria-label': 'Scheduled Transactions' },
      h(
        'div',
        { class: 'fx-sc__head' },
        h('h3', null, 'Scheduled Swaps'),
        h(
          'button',
          { type: 'button', class: 'fx-sc__close', 'aria-label': 'Close', onclick: closeModal },
          h('mat-icon', { class: 'material-icons' }, 'close'),
        ),
      ),
      h(
        'div',
        { class: 'fx-sc__tabs' },
        state.draft &&
          h(
            'button',
            {
              type: 'button',
              'aria-selected': String(state.tab === 'compose'),
              onclick: () => {
                state.tab = 'compose';
                renderModal();
              },
            },
            'New Swap',
          ),
        h(
          'button',
          {
            type: 'button',
            'aria-selected': String(state.tab === 'lineup'),
            onclick: () => {
              state.tab = 'lineup';
              if (!state.lineup.roster) loadLineupRoster();
              else renderModal();
            },
          },
          'If OUT',
        ),
        h(
          'button',
          {
            type: 'button',
            'aria-selected': String(state.tab === 'activate'),
            onclick: () => {
              state.tab = 'activate';
              if (!state.lineup.roster) loadLineupRoster();
              else renderModal();
            },
          },
          'IR',
        ),
        h(
          'button',
          {
            type: 'button',
            'aria-selected': String(state.tab === 'queue'),
            onclick: () => {
              state.tab = 'queue';
              refreshJobs();
            },
          },
          `Queue${pendingCount ? ` (${pendingCount})` : ''}`,
        ),
        h(
          'button',
          {
            type: 'button',
            'aria-selected': String(state.tab === 'settings'),
            onclick: () => {
              state.tab = 'settings';
              renderModal();
            },
          },
          isLiveConfigured() ? 'Worker ●' : 'Settings',
        ),
      ),
      state.error && h('div', { class: 'fx-sc__err' }, state.error),
      state.tab === 'compose' ? composeView() : state.tab === 'settings' ? settingsView() : state.tab === 'lineup' ? lineupView() : state.tab === 'activate' ? activateView() : queueView(),
    );

    const prevSheet = backdrop.querySelector('.fx-sc-sheet');
    const scrollTop = prevSheet && prevSheet.dataset.tab === state.tab ? prevSheet.scrollTop : 0;
    sheet.dataset.tab = state.tab;
    backdrop.replaceChildren(sheet);
    sheet.scrollTop = scrollTop;
  };

  // ---- Injecting UI triggers into Fantrax ----

  // Waiver players are already queued by Fantrax itself, so only free agents can be scheduled. Fantrax adds a
  // warning to the claim preview when the claim would go through waivers.
  const isFreeAgent = (lgId, scorerId) => {
    const key = `${lgId}:${scorerId}`;
    const known = waiverMemo.get(key);
    if (known === 'pending') return false;
    if (known !== undefined) return known === false;
    waiverMemo.set(key, 'pending');
    (async () => {
      let onWaivers = true; // unknown = do not offer scheduling
      try {
        const teamId = await resolveMyTeamId(lgId);
        const res = await fetch(`/fxpa/req?leagueId=${lgId}`, {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: JSON.stringify({
            uiv: 3,
            refUrl: location.href,
            msgs: [{ method: 'getClaimDropConfirmInfo', data: { transactionSets: [{ transactions: [{ type: 'CLAIM', scorerId, teamId }] }] } }],
          }),
        });
        const d = (await res.json()).responses?.[0]?.data;
        onWaivers = !d?.confirmResponses?.[0] || Boolean(d.warningMsg);
      } catch {}
      waiverMemo.set(key, onWaivers);
      scheduleSync();
    })();
    return false;
  };

  const syncToastAndDialogButtons = () => {
    // 1. Inside player-tx-toast: add "Schedule" button right next to "Submit" / "Submit Claim" when a claim is present
    const toastSubmit = document.querySelector('player-tx-toast .tx-toast__button--SUBMIT_TX');
    const toastGroup = toastSubmit?.parentElement;
    const picked = extractDraftFromToastOrDialog();
    if (toastGroup && picked?.add && picked?.drop && isFreeAgent(leagueId(), picked.add.id)) {
      if (!toastGroup.querySelector('.fx-sc-trigger-toast')) {
        const btn = h(
          'button',
          {
            type: 'button',
            class: 'mdc-button mat-mdc-button-base mdc-button--unelevated mat-mdc-unelevated-button fx-sc-trigger-toast',
            onclick: (e) => {
              e.preventDefault();
              e.stopPropagation();
              openComposerFromCurrentSelection();
            },
          },
          h('mat-icon', { class: 'mat-icon notranslate material-icons' }, 'schedule'),
          h('span', { class: 'mdc-button__label' }, 'Schedule'),
        );
        toastSubmit.before(btn);
      }
    } else {
      document.querySelectorAll('.fx-sc-trigger-toast').forEach((b) => b.remove());
    }

    // 2. Inside app-league-transaction-dialog ("Submit Claim/Drop"): add "Schedule…" next to final Submit
    const dlgSubmit = document.querySelector('app-league-transaction-dialog mat-dialog-actions button[loadbutton="createClaimDrop"]');
    const dlgGroup = dlgSubmit?.parentElement;
    const dlgPicked = extractDraftFromToastOrDialog();
    if (dlgGroup && dlgPicked?.drop && isFreeAgent(leagueId(), dlgPicked.add.id) && !document.querySelector('app-league-transaction-dialog alert[icon="done"]')) {
      if (!dlgGroup.querySelector('.fx-sc-trigger-dlg')) {
        const btn = h(
          'button',
          {
            type: 'button',
            class: 'mdc-button mat-mdc-button-base mdc-button--outlined mat-mdc-outlined-button fx-sc-trigger-dlg',
            onclick: (e) => {
              e.preventDefault();
              e.stopPropagation();
              openComposerFromCurrentSelection();
            },
          },
          h('mat-icon', { class: 'mat-icon notranslate material-icons' }, 'schedule'),
          h('span', { class: 'mdc-button__label' }, 'Schedule…'),
        );
        dlgSubmit.before(btn);
      }
    }
  };

  const syncEntryBadges = () => {
    const pendingCount = state.jobs.filter((j) => j.status === 'pending').length;
    document.querySelectorAll(':is(app-league-players, app-league-warriors) .fx-sc-pill').forEach((el) => el.remove());
    // Place a clean clock button right next to the top-right filter icon (`div[tab-icon-group]`) on the Roster page only
    for (const host of document.querySelectorAll('app-league-team-roster div[tab-icon-group]')) {
      let pill = host.querySelector('.fx-sc-pill');
      if (!pill) {
        pill = h(
          'button',
          {
            type: 'button',
            class: 'fx-sc-pill',
            title: 'Scheduled swaps',
            'aria-label': 'Scheduled swaps',
            onclick: (e) => {
              e.preventDefault();
              e.stopPropagation();
              openQueue();
            },
          },
          h('mat-icon', { class: 'material-icons' }, 'schedule'),
          h('span', { class: 'fx-sc-pill__cnt' }, ''),
        );
        host.prepend(pill);
      }
      const cnt = pill.querySelector('.fx-sc-pill__cnt');
      const label = pendingCount > 0 ? String(pendingCount) : '';
      if (cnt.textContent !== label) cnt.textContent = label;
      pill.classList.toggle('has-pending', pendingCount > 0);
    }
  };

  let queued = false;
  const scheduleSync = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      if (!ownerOnly()) {
        document.querySelectorAll('.fx-sc-trigger-toast, .fx-sc-trigger-dlg, .fx-sc-pill').forEach((el) => el.remove());
        return;
      }
      syncToastAndDialogButtons();
      syncEntryBadges();
    });
  };

  new MutationObserver(scheduleSync).observe(document.body, { childList: true, subtree: true });
  setInterval(() => {
    if (document.visibilityState === 'visible' && ownerOnly()) refreshJobs();
  }, 20000);

  scheduleSync();
  refreshJobs();
})();
