// Cloudflare Worker + SQLite Durable Object for exact-time scheduled Fantrax transactions.
// Free tier compatible (`new_sqlite_classes` in wrangler.toml).
//
// Secrets (set once via `npx wrangler secret put <NAME>`):
//   AUTH_TOKEN - shared bearer token used by the app/userscript UI
//   FX_RM      - Fantrax `FX_RM` session cookie value (1-year HttpOnly cookie)

import { DurableObject } from 'cloudflare:workers';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
};

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS },
  });

const RETRY_DELAY_MS = 60000;
const PREWAKE_MS = 2200; // Wake ~2.2s before runAt to resolve slot via getClaimDropConfirmInfo, then fire on the dot.

async function fantraxRpc(leagueId, tz, fxRm, msgs) {
  const cookieHeader = /^FX_RM=/.test(fxRm) ? fxRm : `FX_RM=${fxRm}`;
  const res = await fetch(`https://www.fantrax.com/fxpa/req?leagueId=${encodeURIComponent(leagueId)}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'text/plain',
      Accept: 'application/json',
      Cookie: cookieHeader,
      'User-Agent': 'FantraxRedesignApp',
    },
    body: JSON.stringify({
      uiv: 3,
      refUrl: `https://www.fantrax.com/fantasy/league/${leagueId}/team/roster`,
      dt: 2,
      at: 0,
      tz: tz || 'Asia/Jerusalem',
      v: '189.0.2',
      msgs,
    }),
  });
  if (!res.ok) throw new Error(`Fantrax HTTP ${res.status}`);
  const body = await res.json();
  if (body.pageError) throw new Error(body.pageError.title || body.pageError.code || 'Fantrax auth/page error');
  return body;
}

const stripHtml = (s) => String(s ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

// Same rule as the app's injury badge (scripts/injury-badge.js): the injury icon's tooltip is
// "<injury> - <status> - Expected return <date>"; news icons start with a date ("Dec 3, 3:11 AM: ...") and are ignored.
const NEWS_TIP = /^[A-Z][a-z]{2} \d{1,2}, \d{1,2}:\d{2}/;
const injuryOf = (icons = []) => {
  for (const ic of icons) {
    const tip = String(ic.tooltip || '');
    if (!tip || NEWS_TIP.test(tip)) continue;
    const status = tip.split(/\s+-\s+/)[1] ?? tip;
    if (/game[-\s]?time/i.test(status)) return { code: 'GTD', tip };
    if (/questionable/i.test(status)) return { code: 'Q', tip };
    if (/doubtful/i.test(status)) return { code: 'D', tip };
    if (/probable/i.test(status)) return { code: 'P', tip };
    if (/day[-\s]?to[-\s]?day/i.test(status)) return { code: 'DTD', tip };
    if (/\bout\b|season[-\s]?ending|injured (reserve|list)|\bIL\b/i.test(status) || ic.typeId === '30') return { code: 'O', tip };
  }
  return null;
};

const hhmm = (ms, tz) =>
  new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: tz || 'Asia/Jerusalem' }).format(ms);

async function loadRoster(leagueId, teamId, tz, fxRm) {
  const body = await fantraxRpc(leagueId, tz, fxRm, [{ method: 'getTeamRosterInfo', data: { leagueId, teamId } }]);
  const d = body.responses?.[0]?.data;
  if (!d?.tables) throw new Error('Could not load roster');
  const rows = d.tables.flatMap((t) => t.rows).filter((r) => r.scorer?.scorerId && !r.secondary);
  return {
    rows,
    period: d.displayedSelections?.displayedPeriod,
    showConfirmWindow: Boolean(d.miscData?.showConfirmWindow),
  };
}

export class TxScheduler extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        league_id TEXT NOT NULL,
        team_id TEXT NOT NULL,
        add_id TEXT NOT NULL,
        add_name TEXT NOT NULL,
        add_meta TEXT DEFAULT '',
        add_photo TEXT DEFAULT '',
        drop_id TEXT DEFAULT '',
        drop_name TEXT DEFAULT '',
        drop_meta TEXT DEFAULT '',
        drop_photo TEXT DEFAULT '',
        run_at INTEGER NOT NULL,
        tz TEXT DEFAULT 'Asia/Jerusalem',
        dry_run INTEGER DEFAULT 0,
        retry INTEGER DEFAULT 1,
        attempts INTEGER DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        result_code TEXT DEFAULT '',
        result_msg TEXT DEFAULT '',
        created_at INTEGER NOT NULL,
        executed_at INTEGER DEFAULT 0
      )
    `);
    const cols = [...this.sql.exec(`PRAGMA table_info(jobs)`)].map((c) => c.name);
    if (!cols.includes('kind')) this.sql.exec(`ALTER TABLE jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'claim'`);
    if (!cols.includes('cond')) this.sql.exec(`ALTER TABLE jobs ADD COLUMN cond TEXT NOT NULL DEFAULT ''`);
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS config (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      )
    `);
  }

  getFxRm() {
    const row = [...this.sql.exec(`SELECT v FROM config WHERE k = 'fx_rm'`)][0];
    return row?.v || this.env.FX_RM || '';
  }

  async syncNextAlarm() {
    const next = [...this.sql.exec(`SELECT MIN(run_at) AS t FROM jobs WHERE status = 'pending'`)][0]?.t;
    if (next != null) {
      const wakeAt = Math.max(Date.now() + 100, Number(next) - PREWAKE_MS);
      await this.ctx.storage.setAlarm(wakeAt);
    } else {
      await this.ctx.storage.deleteAlarm();
    }
  }

  rowToJob(r) {
    return {
      id: r.id,
      kind: r.kind || 'claim',
      cond: r.cond ? JSON.parse(r.cond) : null,
      leagueId: r.league_id,
      teamId: r.team_id,
      add: { id: r.add_id, name: r.add_name, meta: r.add_meta, photo: r.add_photo },
      drop: r.drop_id ? { id: r.drop_id, name: r.drop_name, meta: r.drop_meta, photo: r.drop_photo } : null,
      runAt: Number(r.run_at),
      tz: r.tz,
      dryRun: Boolean(r.dry_run),
      retry: Boolean(r.retry),
      attempts: Number(r.attempts || 0),
      status: r.status,
      resultCode: r.result_code || null,
      resultMsg: r.result_msg || null,
      createdAt: Number(r.created_at),
      executedAt: r.executed_at ? Number(r.executed_at) : null,
    };
  }

  listJobs(leagueId) {
    const rows = leagueId
      ? [...this.sql.exec(`SELECT * FROM jobs WHERE league_id = ? ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, run_at ASC, created_at DESC LIMIT 40`, leagueId)]
      : [...this.sql.exec(`SELECT * FROM jobs ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, run_at ASC, created_at DESC LIMIT 40`)];
    return rows.map((r) => this.rowToJob(r));
  }

  async createJob(body) {
    const { leagueId, teamId, runAt, tz, dryRun = false, retry = true, kind = 'claim', cond = null } = body || {};
    let { add, drop } = body || {};
    if (kind === 'activate') {
      // "When <ir> (on IR) is healthy, drop <drop>, then apply <moves> (to active | bench | ir) in order": <ir> is stored as `add`
      const okMoves = Array.isArray(cond?.moves) && cond.moves.length > 0 && cond.moves.every((m) => m?.player?.id && ['active', 'bench', 'ir'].includes(m.to));
      if (!cond?.drop?.id || !okMoves) return json({ error: 'Missing cond.drop or cond.moves [{player, to: active | bench | ir}]' }, 400);
      add = cond.ir?.id ? cond.ir : cond.moves[0].player;
      drop = cond.drop;
    }
    if (kind === 'lineup') {
      // "If <watch> gets the OUT tag, start <sub> in his slot": watch is stored as `drop`, sub as `add`
      if (!cond?.watch?.id || !cond.sub?.id || !cond.tipoff) return json({ error: 'Missing cond.watch, cond.sub or cond.tipoff' }, 400);
      add = cond.sub;
      drop = cond.watch;
    }
    if (!leagueId || !teamId || !add?.id || !runAt) {
      return json({ error: 'Missing leagueId, teamId, add.id, or runAt' }, 400);
    }
    const fxRm = this.getFxRm();
    if (!fxRm) return json({ error: 'Worker FX_RM cookie is not configured yet' }, 400);

    const id = crypto.randomUUID().slice(0, 8);
    const now = Date.now();
    this.sql.exec(
      `INSERT INTO jobs (
        id, league_id, team_id, add_id, add_name, add_meta, add_photo,
        drop_id, drop_name, drop_meta, drop_photo,
        run_at, tz, dry_run, retry, status, created_at, kind, cond
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`,
      id,
      String(leagueId),
      String(teamId),
      String(add.id),
      String(add.name || add.id),
      String(add.meta || ''),
      String(add.photo || ''),
      drop?.id ? String(drop.id) : '',
      drop?.name ? String(drop.name) : '',
      drop?.meta ? String(drop.meta) : '',
      drop?.photo ? String(drop.photo) : '',
      Number(runAt),
      String(tz || 'Asia/Jerusalem'),
      dryRun ? 1 : 0,
      retry && kind !== 'activate' ? 1 : 0, // a drop is never re-run automatically
      now,
      kind === 'lineup' || kind === 'activate' ? kind : 'claim',
      kind === 'lineup' || kind === 'activate' ? JSON.stringify(cond) : '',
    );
    await this.syncNextAlarm();
    const saved = [...this.sql.exec(`SELECT * FROM jobs WHERE id = ?`, id)][0];
    return json({ job: this.rowToJob(saved) });
  }

  async deleteJob(id) {
    this.sql.exec(`DELETE FROM jobs WHERE id = ?`, id);
    await this.syncNextAlarm();
    return json({ ok: true });
  }

  async previewJob(body) {
    const fxRm = this.getFxRm();
    if (!fxRm) return json({ error: 'FX_RM cookie is not configured on Worker' }, 400);
    const { leagueId, teamId, addId, dropId, tz } = body || {};
    if (!leagueId || !teamId || !addId) return json({ error: 'Missing leagueId, teamId, or addId' }, 400);
    const txs = [{ type: 'CLAIM', scorerId: addId, teamId }];
    if (dropId) txs.push({ type: 'DROP', scorerId: dropId, teamId });
    const res = await fantraxRpc(leagueId, tz, fxRm, [
      { method: 'getClaimDropConfirmInfo', data: { transactionSets: [{ transactions: txs }] } },
    ]);
    const data = res.responses?.[0]?.data || {};
    const cr = data.confirmResponses?.[0];
    return json({
      ok: Boolean(cr),
      claimEffective: stripHtml(cr?.claimEffectiveDateMsg),
      dropEffective: stripHtml(cr?.dropEffectiveDateMsg),
      defaultPosId: cr?.defaultPosId,
      defaultStatusId: cr?.defaultStatusId,
      warningMsg: stripHtml(data.warningMsg),
      txResponses: data.txResponses || null,
    });
  }

  executeSingleJob(r) {
    if (r.kind === 'activate') return this.executeActivateJob(r);
    return r.kind === 'lineup' ? this.executeLineupJob(r) : this.executeClaimJob(r);
  }

  // Drop one player, then reorganise the roster with chained moves (to active / bench / IR). Players coming off IR must
  // be healthy (no injury tag or P) or nothing happens. Everything is validated first (the slot plan, then Fantrax's
  // own roster check and drop confirmation); the drop is only sent when the whole plan is expected to succeed.
  // Dry-run never sends the drop.
  async executeActivateJob(r) {
    const fxRm = this.getFxRm();
    if (!fxRm) throw new Error('Missing FX_RM cookie');
    const cond = JSON.parse(r.cond || '{}');
    const now = Date.now();
    const roster = await loadRoster(r.league_id, r.team_id, r.tz, fxRm);
    const nothing = 'Nothing was dropped';
    const find = (rows, id) => rows.find((x) => x.scorer.scorerId === id);
    const nameOf = (row, fallback) => row?.scorer?.shortName || row?.scorer?.name || fallback;

    const drop = find(roster.rows, cond.drop.id);
    if (!drop) return { status: 'failed', code: 'DROP_GONE', msg: `${cond.drop.name} is no longer on the roster. ${nothing}` };

    for (const m of cond.moves) {
      if (!find(roster.rows, m.player.id)) return { status: 'failed', code: 'NOT_ON_ROSTER', msg: `${m.player.name} is no longer on the roster. ${nothing}` };
    }
    // The condition: the IR player must still be on IR and healthy (no injury tag or P)
    if (cond.ir?.id) {
      const irRow = find(roster.rows, cond.ir.id);
      if (!irRow) return { status: 'failed', code: 'NOT_ON_ROSTER', msg: `${cond.ir.name} is no longer on the roster. ${nothing}` };
      if (irRow.statusId !== '3') return { status: 'skipped', code: 'NOT_ON_IR', msg: `${cond.ir.name} is not on injured reserve anymore. ${nothing}` };
      const inj = injuryOf(irRow.scorer.icons);
      if (inj && inj.code !== 'P') return { status: 'skipped', code: 'STILL_INJURED', msg: `${hhmm(now, r.tz)} ${cond.ir.name} is still ${inj.code}: no moves, ${nothing.toLowerCase()}` };
    }

    // Slot plan: the dropped player's active slot opens up, "to active" takes an open slot the player is eligible for,
    // "to bench" / "to IR" free the slot he leaves (same rules as the app)
    const slots = new Map(roster.rows.map((x) => [x.scorer.scorerId, { posId: x.posId, stId: x.statusId }]));
    const free = drop.statusId === '1' ? [drop.posId] : [];
    slots.delete(cond.drop.id);
    const want = { active: '1', bench: '2', ir: '3' };
    const bad = (code, msg) => ({ status: 'failed', code, msg: `${msg}. ${nothing}` });
    for (const m of cond.moves) {
      const row = find(roster.rows, m.player.id);
      const cur = slots.get(m.player.id);
      const to = want[m.to];
      if (!cur) return bad('BAD_PLAN', `${m.player.name} cannot be moved after being dropped`);
      if (!row.eligibleStatusIds?.includes(to)) return bad('CANNOT_MOVE', `${m.player.name} cannot be moved to ${m.to}`);
      if (m.swap) {
        // Swap with an active player: he takes that slot, the other player goes to the bench
        const other = slots.get(m.swap.id);
        const otherRow = find(roster.rows, m.swap.id);
        if (!other || other.stId !== '1') return bad('BAD_PLAN', `${m.swap.name} is not in the active lineup at that point`);
        if (!row.eligiblePosIds?.includes(other.posId)) return bad('NOT_ELIGIBLE', `${m.player.name} is not eligible for ${m.swap.name}'s slot`);
        if (!otherRow.eligibleStatusIds?.includes('2')) return bad('CANNOT_MOVE', `${m.swap.name} cannot be moved to the bench`);
        slots.set(m.swap.id, { posId: other.posId, stId: '2' });
        slots.set(m.player.id, { posId: other.posId, stId: '1' });
        continue;
      }
      if (cur.stId === to && !m.posId) return bad('BAD_PLAN', `${m.player.name} is already ${m.to === 'ir' ? 'on IR' : m.to === 'bench' ? 'on the bench' : 'active'} at that point`);
      let posId = cur.posId;
      if (to === '1') {
        const at = free.findIndex((f) => (m.posId ? f === m.posId : row.eligiblePosIds?.includes(f)) && row.eligiblePosIds?.includes(f));
        if (at < 0) return bad('NO_SLOT', `No open active slot ${m.player.name} can play`);
        posId = free.splice(at, 1)[0];
        if (cur.stId === '1') free.push(cur.posId);
      } else {
        if (cur.stId === '1') free.push(cur.posId);
        if (!row.eligiblePosIds?.includes(posId)) posId = row.eligiblePosIds?.[0] || posId;
      }
      slots.set(m.player.id, { posId, stId: to });
    }
    const fieldMap = Object.fromEntries([...slots].map(([id, v]) => [id, v]));
    const rosterCall = (map, period, extra) => ({
      method: 'confirmOrExecuteTeamRosterChanges',
      data: { rosterLimitPeriod: period, fantasyTeamId: r.team_id, daily: false, adminMode: false, fieldMap: map, applyToFuturePeriods: true, ...extra },
    });

    // Read-only checks first: Fantrax validates the resulting roster, and confirms the drop on its own
    const pre = await fantraxRpc(r.league_id, r.tz, fxRm, [rosterCall(fieldMap, roster.period, { confirm: true })]);
    const illegal = pre.responses?.[0]?.data?.fantasyResponse?.illegalRosterMsgs;
    if (illegal?.length) return { status: 'failed', code: 'ILLEGAL_ROSTER', msg: `${illegal.map(stripHtml).join(' — ')}. ${nothing}` };
    const dropCheck = await fantraxRpc(r.league_id, r.tz, fxRm, [
      { method: 'getClaimDropConfirmInfo', data: { transactionSets: [{ transactions: [{ type: 'DROP', scorerId: cond.drop.id, teamId: r.team_id }] }] } },
    ]);
    const dd = dropCheck.responses?.[0]?.data || {};
    if (!dd.confirmResponses?.[0]) {
      const e = dd.txResponses?.[0];
      const msg = [e?.genericMessage, ...(e?.detailMessages || [])].map(stripHtml).filter(Boolean).join(' — ');
      return { status: 'failed', code: e?.code || 'DROP_REJECTED', msg: `${msg || 'Fantrax would not confirm the drop'}. ${nothing}` };
    }

    const plan = `drop ${cond.drop.name}, then ${cond.moves.map((m) => `${m.player.name} → ${m.label || m.to}`).join(', ')}`;
    if (r.dry_run) return { status: 'dry_run_ok', code: 'DRY_RUN', msg: `Dry-run ${hhmm(now, r.tz)}: would ${plan}. All checks passed. Nothing sent.` };

    const dropRes = await fantraxRpc(r.league_id, r.tz, fxRm, [
      { method: 'createClaimDrop', data: { transactionSets: [{ transactions: [{ type: 'DROP', scorerId: cond.drop.id, teamId: r.team_id, doConfirm: true }] }] } },
    ]);
    const tx = dropRes.responses?.[0]?.data?.txResponses?.[0];
    if (tx?.code !== 'EXECUTED') {
      const msg = [tx?.genericMessage, ...(tx?.detailMessages || [])].map(stripHtml).filter(Boolean).join(' — ');
      return { status: 'failed', code: tx?.code || 'DROP_FAILED', msg: `${msg || 'Drop was not executed'}. No moves were made` };
    }

    let lastMsg = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await new Promise((resolve) => setTimeout(resolve, 2000));
      try {
        const fresh = await loadRoster(r.league_id, r.team_id, r.tz, fxRm);
        const map = Object.fromEntries(fresh.rows.map((x) => [x.scorer.scorerId, { posId: x.posId, stId: x.statusId }]));
        for (const [id, v] of Object.entries(fieldMap)) if (map[id]) map[id] = v;
        const exec = await fantraxRpc(r.league_id, r.tz, fxRm, [rosterCall(map, fresh.period, {})]);
        const data = exec.responses?.[0]?.data || {};
        const done = Number(data.lineupChangesExecuted) > 0 || (data.fantasyResponse && !data.fantasyResponse.showConfirmWindow && !data.fantasyResponse.illegalRosterMsgs?.length);
        if (done) return { status: 'executed', code: 'EXECUTED', msg: stripHtml(data.lineupChangesExecutedText) || `Done: ${plan}` };
        lastMsg = data.fantasyResponse?.illegalRosterMsgs?.map(stripHtml).join(' — ') || 'Fantrax did not apply the moves';
      } catch (err) {
        lastMsg = String(err?.message || err);
      }
    }
    return { status: 'failed', code: 'MOVE_FAILED', msg: `${nameOf(drop, cond.drop.name)} WAS dropped but the roster moves failed (${lastMsg}). Set the lineup manually` };
  }

  // Conditional lineup swap, checked every minute from 5 min before the watched starter's tip-off until tip-off:
  //   OUT tag -> bench him and start cond.sub; P tag or no tag -> he plays, done; Q / D / game-time -> keep checking.
  async executeLineupJob(r) {
    const fxRm = this.getFxRm();
    if (!fxRm) throw new Error('Missing FX_RM cookie');
    const cond = JSON.parse(r.cond || '{}');
    const now = Date.now();
    const tipoff = Number(cond.tipoff);
    const roster = await loadRoster(r.league_id, r.team_id, r.tz, fxRm);
    const watch = roster.rows.find((x) => x.scorer.scorerId === cond.watch.id);
    if (!watch) return { status: 'failed', code: 'NOT_ON_ROSTER', msg: `${cond.watch.name} is no longer on the roster` };
    if (watch.statusId !== '1') return { status: 'skipped', code: 'NOT_ACTIVE', msg: `${cond.watch.name} is not in the active lineup anymore` };

    const inj = injuryOf(watch.scorer.icons);
    if (inj?.code !== 'O') {
      if (!inj || inj.code === 'P') {
        return { status: 'skipped', code: 'WILL_PLAY', msg: `${hhmm(now, r.tz)} ${cond.watch.name} ${inj ? 'is probable (P)' : 'has no injury tag'}: he plays, no swap` };
      }
      if (tipoff - now > 15000) {
        return { status: 'recheck', nextAt: Math.min(now + 60000, tipoff - 10000), code: 'WAITING', msg: `${hhmm(now, r.tz)} ${cond.watch.name} is ${inj.code}. Checking every minute until tip-off ${hhmm(tipoff, r.tz)}` };
      }
      return { status: 'skipped', code: 'NOT_OUT', msg: `${cond.watch.name} was still ${inj.code} at tip-off (${hhmm(now, r.tz)}): no swap` };
    }

    const subRow = roster.rows.find((x) => x.scorer.scorerId === cond.sub.id);
    if (!subRow || subRow.statusId !== '2') return { status: 'failed', code: 'NO_SUB', msg: `${cond.sub.name} is not on the bench anymore` };
    if (!subRow.eligiblePosIds?.includes(watch.posId)) return { status: 'failed', code: 'NO_SUB', msg: `${cond.sub.name} is not eligible for ${cond.watch.name}'s slot` };
    if (injuryOf(subRow.scorer.icons)?.code === 'O') return { status: 'failed', code: 'NO_SUB', msg: `${cond.watch.name} is OUT but ${cond.sub.name} is OUT too` };
    if (!watch.eligibleStatusIds?.includes('2')) return { status: 'failed', code: 'CANNOT_BENCH', msg: `${cond.watch.name} cannot be moved to the bench` };
    const sub = subRow;

    const swapText = `${cond.watch.name} (OUT) → bench, ${sub.scorer.shortName || sub.scorer.name} → active`;
    if (r.dry_run) return { status: 'dry_run_ok', code: 'DRY_RUN', msg: `Dry-run ${hhmm(now, r.tz)}: would swap ${swapText}. Nothing sent.` };

    // Same field map the app builds: every rostered player's slot; the two swap slots (position and status)
    const fieldMap = {};
    for (const row of roster.rows) fieldMap[row.scorer.scorerId] = { posId: row.posId, stId: row.statusId };
    fieldMap[sub.scorer.scorerId] = { posId: watch.posId, stId: '1' };
    fieldMap[watch.scorer.scorerId] = { posId: sub.posId, stId: '2' };
    const base = {
      rosterLimitPeriod: roster.period,
      fantasyTeamId: r.team_id,
      daily: false,
      adminMode: false,
      fieldMap,
      applyToFuturePeriods: true, // like every roster change the app saves
    };

    if (roster.showConfirmWindow) {
      const pre = await fantraxRpc(r.league_id, r.tz, fxRm, [{ method: 'confirmOrExecuteTeamRosterChanges', data: { ...base, confirm: true } }]);
      const fr = pre.responses?.[0]?.data?.fantasyResponse;
      if (fr?.illegalRosterMsgs?.length) return { status: 'failed', code: 'ILLEGAL_ROSTER', msg: fr.illegalRosterMsgs.map(stripHtml).join(' — ') };
    }
    const exec = await fantraxRpc(r.league_id, r.tz, fxRm, [{ method: 'confirmOrExecuteTeamRosterChanges', data: base }]);
    const data = exec.responses?.[0]?.data || {};
    const done = Number(data.lineupChangesExecuted) > 0 || (data.fantasyResponse && !data.fantasyResponse.showConfirmWindow && !data.fantasyResponse.illegalRosterMsgs?.length);
    return {
      status: done ? 'executed' : 'failed',
      code: done ? 'EXECUTED' : 'NOT_APPLIED',
      msg: stripHtml(data.lineupChangesExecutedText) || (done ? `Swapped ${swapText}` : 'Fantrax did not apply the lineup change'),
    };
  }

  async executeClaimJob(r) {
    const fxRm = this.getFxRm();
    if (!fxRm) throw new Error('Missing FX_RM cookie');

    // Step 1: Resolve legal slot & check FA/Waiver status via read-only getClaimDropConfirmInfo (pre-warmed ~2s before run_at)
    const previewTxs = [{ type: 'CLAIM', scorerId: r.add_id, teamId: r.team_id }];
    if (r.drop_id) previewTxs.push({ type: 'DROP', scorerId: r.drop_id, teamId: r.team_id });

    const confirmBody = await fantraxRpc(r.league_id, r.tz, fxRm, [
      { method: 'getClaimDropConfirmInfo', data: { transactionSets: [{ transactions: previewTxs }] } },
    ]);
    const confirmData = confirmBody.responses?.[0]?.data || {};
    const cr = confirmData.confirmResponses?.[0];
    if (!cr) {
      const errTx = confirmData.txResponses?.[0];
      const msg = [errTx?.genericMessage, ...(errTx?.detailMessages || [])].map(stripHtml).filter(Boolean).join(' — ');
      return { status: 'failed', code: errTx?.code || 'INVALID', msg: msg || 'Confirm check rejected transaction' };
    }

    // Wait remaining milliseconds so createClaimDrop lands right at (or just after) run_at
    const waitMs = Number(r.run_at) - Date.now();
    if (waitMs > 0 && waitMs <= 5000) {
      await new Promise((resolve) => setTimeout(resolve, waitMs + 40));
    }

    // Only free agents are scheduled. If Fantrax now routes the claim through waivers (warningMsg), skip instead of queuing a waiver claim.
    let activeCr = cr;
    if (confirmData.warningMsg) {
      const recheck = await fantraxRpc(r.league_id, r.tz, fxRm, [
        { method: 'getClaimDropConfirmInfo', data: { transactionSets: [{ transactions: previewTxs }] } },
      ]);
      const reData = recheck.responses?.[0]?.data || {};
      if (reData.confirmResponses?.[0]) activeCr = reData.confirmResponses[0];
      if (reData.warningMsg) {
        return {
          status: 'skipped',
          code: 'ON_WAIVERS',
          msg: `Skipped: player is on waivers (${stripHtml(activeCr.claimEffectiveDateMsg)})`,
        };
      }
    }

    const execTxs = [
      {
        type: 'CLAIM',
        scorerId: activeCr.claimScorer.scorerId,
        teamId: activeCr.fantasyTeamId,
        positionId: activeCr.defaultPosId,
        claimToStatusId: activeCr.defaultStatusId,
        claimRosterActionId: activeCr.defaultClaimRosterActionId || '1',
        doConfirm: true,
      },
    ];
    if (activeCr.dropScorer) {
      execTxs.push({
        type: 'DROP',
        scorerId: activeCr.dropScorer.scorerId,
        teamId: activeCr.fantasyTeamId,
      });
    }
    if (activeCr.moveScorer) {
      execTxs.push({
        type: 'LINEUP_CHANGE',
        scorerId: activeCr.moveScorer.scorerId,
        teamId: activeCr.fantasyTeamId,
        toStatusId: activeCr.toStatusId,
        toPositionId: activeCr.toPositionId,
      });
    }

    if (r.dry_run) {
      return {
        status: 'dry_run_ok',
        code: 'DRY_RUN',
        msg: `Dry-run verified at ${new Date().toISOString()} — ${stripHtml(activeCr.claimEffectiveDateMsg)} (pos ${activeCr.defaultPosId}, status ${activeCr.defaultStatusId}). No mutation sent.`,
      };
    }

    // Step 2: Execute createClaimDrop
    const execBody = await fantraxRpc(r.league_id, r.tz, fxRm, [
      {
        method: 'createClaimDrop',
        data: { transactionSets: [{ transactions: execTxs }] },
      },
    ]);
    const txRes = execBody.responses?.[0]?.data?.txResponses?.[0];
    const code = txRes?.code || 'UNKNOWN';
    const msg = [txRes?.genericMessage, ...(txRes?.detailMessages || [])].map(stripHtml).filter(Boolean).join(' — ');
    const ok = code === 'EXECUTED' || code === 'ACCEPTED_WAITING_FOR_CLAIM_RESOLUTION';
    return {
      status: ok ? 'executed' : 'failed',
      code,
      msg: msg || code,
    };
  }

  async alarm() {
    const cutoff = Date.now() + PREWAKE_MS + 300;
    const due = [...this.sql.exec(`SELECT * FROM jobs WHERE status = 'pending' AND run_at <= ? ORDER BY run_at ASC`, cutoff)];
    for (const r of due) {
      this.sql.exec(`UPDATE jobs SET status = 'running' WHERE id = ?`, r.id);
      let res;
      try {
        res = await this.executeSingleJob(r);
      } catch (err) {
        res = { status: 'failed', code: 'EXCEPTION', msg: String(err?.message || err) };
      }
      // Conditional lineup swap: not resolved yet (Q / D / game-time), look again a minute later
      if (res.status === 'recheck') {
        this.sql.exec(`UPDATE jobs SET status = 'pending', run_at = ?, result_code = ?, result_msg = ? WHERE id = ?`, res.nextAt, res.code, res.msg, r.id);
        continue;
      }
      // One automatic retry a minute later (e.g. the new scoring period has not started yet, or Fantrax hiccuped)
      if (res.status === 'failed' && r.retry && Number(r.attempts || 0) === 0) {
        this.sql.exec(
          `UPDATE jobs SET status = 'pending', attempts = 1, run_at = ?, result_code = ?, result_msg = ? WHERE id = ?`,
          Date.now() + RETRY_DELAY_MS,
          res.code,
          `Attempt 1 failed (${res.msg}). Retrying in 1 min.`,
          r.id,
        );
        continue;
      }
      this.sql.exec(
        `UPDATE jobs SET status = ?, result_code = ?, result_msg = ?, executed_at = ? WHERE id = ?`,
        res.status,
        res.code,
        Number(r.attempts || 0) > 0 ? `After retry: ${res.msg}` : res.msg,
        Date.now(),
        r.id,
      );
    }
    await this.syncNextAlarm();
  }

  async fetch(request) {
    const url = new URL(request.url);
    try {
      if (request.method === 'GET' && url.pathname === '/health') {
        const fxRm = this.getFxRm();
        if (!fxRm) return json({ ok: false, reason: 'missing_fx_rm' });
        const loginRes = await fantraxRpc('nqdv8epumt8jbcgt', 'Asia/Jerusalem', fxRm, [{ method: 'login', data: {} }]);
        const u = loginRes.responses?.[0]?.data?.userInfo;
        return json({ ok: Boolean(u), userId: u?.userId || null, timezone: u?.timezone || null });
      }
      if (request.method === 'POST' && url.pathname === '/cookie') {
        const { fxRm } = await request.json();
        if (!fxRm) return json({ error: 'Missing fxRm' }, 400);
        this.sql.exec(`INSERT OR REPLACE INTO config (k, v) VALUES ('fx_rm', ?)`, String(fxRm).trim());
        return json({ ok: true });
      }
      if (request.method === 'GET' && url.pathname === '/jobs') {
        return json({ jobs: this.listJobs(url.searchParams.get('leagueId')) });
      }
      if (request.method === 'POST' && url.pathname === '/jobs') {
        return await this.createJob(await request.json());
      }
      if (request.method === 'POST' && url.pathname === '/preview') {
        return await this.previewJob(await request.json());
      }
      if (request.method === 'DELETE' && url.pathname.startsWith('/jobs/')) {
        return await this.deleteJob(url.pathname.slice('/jobs/'.length));
      }
      return json({ error: 'Not found' }, 404);
    } catch (err) {
      return json({ error: String(err?.message || err) }, 500);
    }
  }
}

export default {
  async fetch(request, env) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    const expected = env.AUTH_TOKEN;
    const auth = request.headers.get('Authorization') || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
    if (!expected || token !== expected) {
      return json({ error: 'Unauthorized' }, 401);
    }

    const id = env.SCHEDULER.idFromName('default');
    return env.SCHEDULER.get(id).fetch(request);
  },
};
