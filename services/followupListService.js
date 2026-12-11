// services/followupListService.js
//
/**
 * Follow-ups F4 — the read model (ref/FOLLOWUPS_DESIGN.md §6, §13 "As built — F4").
 *
 * ONE function, listFollowups, returns the list the page (routes/api.followups.js,
 * public/followups.html) AND the digest (F3) render, so the two cannot disagree
 * (design §6: "rendering shares the page's read model"). Read-only: it writes
 * nothing, takes no lock, and never calls the model.
 *
 * DECIDED HERE AND NOWHERE ELSE (every consumer takes them from the row):
 *   effective state  effectiveState(): a snoozed item whose snooze_until has
 *                    passed reads 'open' (snooze_ended: true) — in the filters,
 *                    the counts and the digest alike. Nothing flips the stored
 *                    state; a new inbound re-opens it for real (the sweep). Such
 *                    an item is not re-triaged until then (triage reads stored
 *                    state 'open' only — ref/plans.md).
 *   group            groupOf(): 'main' | 'unknown_calls' | 'dropped' | 'closed'.
 *                    unknown_calls = an active item, category 'unknown', a phone
 *                    party, whose LATEST 'triaged' event's detail.kept is a marker
 *                    in GROUP_MARKERS: 'bare_call' (F2: nothing the model read
 *                    shows what the party wanted) and 'no_message' (T5: the model
 *                    and code's own facts agree the calls hold only silence, a
 *                    hang-up, a bare greeting, hold music — followupTriageService
 *                    nothingSaidWhy). Never derived here from channels or from
 *                    text: a call-only unknown can carry real content (manager
 *                    ruling, 2026-12-10). A marker is one entry in GROUP_MARKERS.
 *                    A fold holds only while it is FRESH (T5 re-review M1 / M2,
 *                    latestKept): its event is not older than last_inbound_at,
 *                    and no inbound / reopened event and no person's event
 *                    (actor user:<id> or cta) came after it — otherwise the
 *                    item is in Waiting at once, with no model call (a re-triage
 *                    may be deferred, capped or failing).
 *   priority         effective_priority = followupTriageService.effectivePriority
 *                    (the "event within 3 days" raise is the clock: read time).
 *   days open        firm-local calendar days from opened_at to `now`.
 *   personal         want / suggested_action are null for category 'personal',
 *                    whatever the row holds (F2 stores none; this is the floor).
 *   flagged          { task_id, reviewer: {user_id, name} } while a task a 'flagged'
 *                    event made (Follow-ups F4b, services/followupFlagService.js)
 *                    is still open (taskService.OPEN_TASK_STATUSES), the newest
 *                    such flag; else null. The reviewer completing, cancelling
 *                    or deleting the task clears it; nothing done to the item
 *                    does. `reviewer`
 *                    is the task's CURRENT assignee (a task can be transferred).
 *                    Not named `to`: the sync bus reads an object with a `to` key
 *                    as a {from, to} diff (public/js/yc-sync.js normalize).
 *
 * VIEWS
 *   dropped: true    items triage closed: state 'dismissed', or 'done' with
 *                    close_reason 'no_reply_needed' and closed_by NULL (the
 *                    system's). Closed within the last `days` (default 14).
 *   state 'active'   (default) open + snoozed; 'open' = stored open + expired
 *                    snoozes; 'snoozed' = snoozes still running; 'closed' = done
 *                    items that are not dropped, closed within `days`; 'all' =
 *                    active + closed + dropped (closed ones within `days`).
 *   owner            'all' (default) | 'mine' (needs userId) | 'unowned' | a
 *                    users.user. includeUnowned adds unowned items to 'mine' / a
 *                    user (the digest: "the open items they own plus unowned").
 *   category         one of followupTriageService.CATEGORIES, or 'untriaged'
 *                    (category NULL); omitted = every category.
 *
 * Row shape — see shapeRow(). `counts` is the active set under the same owner
 * and category filters, by effective state: { open, snoozed }.
 *
 * Times: the pool runs UTC; every DATETIME here is UTC; events.event_date is a
 * firm-local DATE.
 */

'use strict';

const { DateTime } = require('luxon');

const FIRM_TZ = process.env.FIRM_TIMEZONE || 'America/Detroit';
const DEFAULT_DAYS = 14;
const MAX_ROWS = 1000;

/** detail.kept values of a 'triaged' event that put an item in the unknown_calls group. */
const GROUP_MARKERS = Object.freeze(new Set(['bare_call', 'no_message']));

const GROUPS = Object.freeze([
  { key: 'main', label: 'Waiting' },
  { key: 'unknown_calls', label: 'Unknown callers, no message' },
  { key: 'closed', label: 'Closed' },
  { key: 'dropped', label: 'Dropped' },
]);

const OWNER_WORDS = new Set(['all', 'mine', 'unowned']);
const STATES = new Set(['active', 'open', 'snoozed', 'closed', 'all']);
const PRIORITY_RANK = { high: 0, normal: 1, low: 2 };

const triage = () => require('./followupTriageService'); // lazy require (convention)

const badInput = (message) => Object.assign(new Error(message), { status: 400 });

/** A Date, an ISO string with a zone, or a naive 'YYYY-MM-DD HH:MM:SS' (UTC, the pool's zone) → Date. */
const toDate = (v) => {
  if (v == null) return null;
  if (v instanceof Date) return v;
  const s = String(v).trim();
  return new Date(/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(s) ? s : `${s.replace(' ', 'T')}Z`);
};
const iso = (v) => { const d = toDate(v); return d && !Number.isNaN(d.getTime()) ? d.toISOString() : null; };
const asJson = (v) => { if (v == null || typeof v === 'object') return v; try { return JSON.parse(v); } catch { return null; } };
/** A DATE column (mysql2 → Date at UTC midnight on a 'Z' pool, or a string) → 'YYYY-MM-DD'. */
const dateOnly = (v) => (v == null ? null : v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10));

function isDroppedRow(r) {
  return r.state === 'dismissed' || (r.state === 'done' && r.close_reason === 'no_reply_needed' && r.closed_by == null);
}

/** The state every consumer shows: an expired snooze is open. */
function effectiveState(r, now = new Date()) {
  if (r.state === 'snoozed') {
    const until = toDate(r.snooze_until);
    if (!until || until.getTime() <= now.getTime()) return 'open';
  }
  return r.state;
}

/**
 * The group a row renders under. `kept` = detail.kept of the item's latest 'triaged'
 * event (null when it has none).
 */
function groupOf(r, kept, now = new Date()) {
  if (isDroppedRow(r)) return 'dropped';
  const st = effectiveState(r, now);
  if (st !== 'open' && st !== 'snoozed') return 'closed';
  if (r.category === 'unknown' && String(r.party_key).startsWith('phone:') && kept != null && GROUP_MARKERS.has(String(kept))) {
    return 'unknown_calls';
  }
  return 'main';
}

/** Firm-local calendar days from `from` to `now` (0 = opened today, firm time). */
function daysOpen(from, now = new Date()) {
  const f = toDate(from);
  if (!f) return null;
  const a = DateTime.fromJSDate(f, { zone: 'utc' }).setZone(FIRM_TZ).startOf('day');
  const b = DateTime.fromJSDate(now, { zone: 'utc' }).setZone(FIRM_TZ).startOf('day');
  return Math.max(0, Math.round(b.diff(a, 'days').days));
}

function formatPhone(d) {
  const s = String(d || '');
  return /^\d{10}$/.test(s) ? `(${s.slice(0, 3)}) ${s.slice(3, 6)}-${s.slice(6)}` : s;
}

function who(r) {
  const pk = String(r.party_key || '');
  if (pk.startsWith('contact:')) {
    const name = (r.contact_name || [r.contact_fname, r.contact_lname].filter(Boolean).join(' ')).trim();
    const cid = r.contact_id != null ? Number(r.contact_id) : Number(pk.slice(8));
    return { kind: 'contact', contact_id: cid, name: name || null, display: name || `Contact #${cid}` };
  }
  if (pk.startsWith('phone:')) return { kind: 'phone', contact_id: null, name: null, display: formatPhone(pk.slice(6)) };
  if (pk.startsWith('email:')) return { kind: 'email', contact_id: null, name: null, display: pk.slice(6) };
  return { kind: 'unknown', contact_id: null, name: null, display: pk };
}

function shapeRow(r, { kept, nextEvent, flagged = null, now }) {
  const st = effectiveState(r, now);
  const personal = r.category === 'personal';
  const ne = nextEvent || null;
  return {
    id: Number(r.id),
    party_key: r.party_key,
    who: who(r),
    channels: String(r.channels || '').split(',').filter(Boolean),
    category: r.category || null,
    needs_reply: r.needs_reply == null ? null : !!r.needs_reply,
    want: personal ? null : (r.want || null),
    suggested_action: personal ? null : (r.suggested_action || null),
    priority: r.priority || null,
    effective_priority: triage().effectivePriority(r.priority || null, ne ? [ne.date] : [], now),
    case: r.case_id
      ? { case_id: r.case_id, number: r.case_number_full || r.case_number || null, caption: r.case_caption || null,
        type: r.case_type || null, stage: r.case_stage || null }
      : null,
    next_event: ne,
    owner: r.owner_user_id != null ? { user_id: Number(r.owner_user_id), name: r.owner_name || null } : null,
    opened_at: iso(r.opened_at),
    last_inbound_at: iso(r.last_inbound_at),
    last_outbound_at: iso(r.last_outbound_at),
    days_open: daysOpen(r.opened_at, now),
    inbound_count: Number(r.inbound_count || 0),
    state: st,
    stored_state: r.state,
    snooze_until: iso(r.snooze_until),
    snooze_ended: r.state === 'snoozed' && st === 'open',
    closed_at: iso(r.closed_at),
    close_reason: r.close_reason || null,
    closed_by: r.closed_by != null ? Number(r.closed_by) : null,
    group: groupOf(r, kept, now),
    flagged: flagged || null,
  };
}

function normalize(opts) {
  const o = { ...(opts || {}) };
  const now = o.now instanceof Date ? o.now : new Date();
  let owner = o.owner == null || o.owner === '' ? 'all' : o.owner;
  if (!OWNER_WORDS.has(owner)) {
    if (!/^\d{1,4}$/.test(String(owner))) throw badInput('owner must be all, mine, unowned or a user id');
    owner = Number(owner);
  }
  let userId = null;
  if (owner === 'mine') {
    if (o.userId == null || !/^\d{1,4}$/.test(String(o.userId))) throw badInput("owner 'mine' needs a signed-in user");
    userId = Number(o.userId);
  }
  const state = o.state == null || o.state === '' ? 'active' : String(o.state);
  if (!STATES.has(state)) throw badInput(`state must be one of ${[...STATES].join(', ')}`);
  let category = o.category == null || o.category === '' ? null : String(o.category);
  if (category && category !== 'untriaged' && !triage().CATEGORIES.includes(category)) throw badInput('unknown category');
  const days = o.days == null || o.days === '' ? DEFAULT_DAYS : Number(o.days);
  if (!Number.isInteger(days) || days < 1 || days > 365) throw badInput('days must be 1–365');
  const dropped = o.dropped === true || o.dropped === 'true' || o.dropped === '1' || o.dropped === 1;
  return { now, owner, userId, includeUnowned: !!(o.includeUnowned === true || o.includeUnowned === 'true' || o.includeUnowned === '1'),
    state, category, days, dropped };
}

/** WHERE parts for owner + category (shared by the view and the counts). */
function ownerCategoryWhere(n) {
  const w = [], p = [];
  if (n.owner === 'unowned') w.push('i.owner_user_id IS NULL');
  else if (n.owner !== 'all') {
    const uid = n.owner === 'mine' ? n.userId : n.owner;
    w.push(n.includeUnowned ? '(i.owner_user_id = ? OR i.owner_user_id IS NULL)' : 'i.owner_user_id = ?');
    p.push(uid);
  }
  if (n.category === 'untriaged') w.push('i.category IS NULL');
  else if (n.category) { w.push('i.category = ?'); p.push(n.category); }
  return { w, p };
}

const DROPPED_SQL = "(i.state = 'dismissed' OR (i.state = 'done' AND i.close_reason = 'no_reply_needed' AND i.closed_by IS NULL))";

const SELECT_ROWS = `
  SELECT i.id, i.party_key, i.contact_id, i.case_id, i.state, i.opened_at, i.last_inbound_at, i.last_outbound_at,
         i.channels, i.inbound_count, i.category, i.needs_reply, i.want, i.suggested_action, i.priority, i.due_at,
         i.owner_user_id, i.snooze_until, i.closed_at, i.closed_by, i.close_reason,
         c.contact_name, c.contact_fname, c.contact_lname,
         k.case_number, k.case_number_full, k.case_caption, k.case_type, k.case_stage,
         u.user_name AS owner_name
    FROM followup_items i
    LEFT JOIN contacts c ON c.contact_id = i.contact_id
    LEFT JOIN cases k ON k.case_id = i.case_id
    LEFT JOIN users u ON u.user = i.owner_user_id`;

/** What makes a fold stale: an event after it that is a new inbound or a person's act (SQL, alias n). */
const FOLD_BREAKERS = "(n.action IN ('inbound', 'reopened') OR n.actor LIKE 'user:%' OR n.actor = 'cta')";
/**
 * detail.kept of each item's latest 'triaged' event → Map id → kept|null. A GROUP marker is
 * returned only while the fold is fresh: its event not older than the item's last_inbound_at and
 * no FOLD_BREAKERS event after it (T5 re-review M1 / M2); a stale one reads null (Waiting).
 */
async function latestKept(db, ids) {
  if (!ids.length) return new Map();
  const [rows] = await db.query(
    `SELECT e.item_id, JSON_UNQUOTE(JSON_EXTRACT(e.detail, '$.kept')) AS kept,
            (e.at < i.last_inbound_at
             OR EXISTS (SELECT 1 FROM followup_events n WHERE n.item_id = e.item_id AND n.id > e.id AND ${FOLD_BREAKERS})) AS stale
       FROM followup_events e
       JOIN (SELECT item_id, MAX(id) AS id FROM followup_events WHERE action = 'triaged' AND item_id IN (?) GROUP BY item_id) m
         ON m.id = e.id
       JOIN followup_items i ON i.id = e.item_id`, [ids]);
  const out = new Map();
  for (const r of rows) {
    const kept = r.kept == null || r.kept === 'null' ? null : r.kept;
    out.set(Number(r.item_id), kept != null && GROUP_MARKERS.has(kept) && Number(r.stale) ? null : kept);
  }
  return out;
}

/**
 * Each item's newest flag whose task is still open → Map id → { task_id, reviewer: {user_id, name} }.
 * Two reads, the tasks one only when a flag exists: a reader with no flag never touches tasks.
 */
async function openFlags(db, ids) {
  const out = new Map();
  if (!ids.length) return out;
  const [evs] = await db.query(
    `SELECT item_id, CAST(JSON_UNQUOTE(JSON_EXTRACT(detail, '$.task_id')) AS UNSIGNED) AS task_id
       FROM followup_events WHERE action = 'flagged' AND item_id IN (?) ORDER BY id DESC`, [ids]);
  const taskIds = [...new Set(evs.map((e) => Number(e.task_id)).filter((n) => n > 0))];
  if (!taskIds.length) return out;
  const { OPEN_TASK_STATUSES } = require('./taskService');   // lazy require (convention)
  const [open] = await db.query(
    `SELECT t.task_id, t.task_to, u.user_name FROM tasks t LEFT JOIN users u ON u.user = t.task_to
      WHERE t.task_id IN (?) AND t.task_status IN (?)`, [taskIds, [...OPEN_TASK_STATUSES]]);
  const byTask = new Map(open.map((t) => [Number(t.task_id), t]));
  for (const e of evs) {                       // newest first: the first open one per item wins
    const id = Number(e.item_id);
    const t = byTask.get(Number(e.task_id));
    if (!t || out.has(id)) continue;
    out.set(id, { task_id: Number(t.task_id), reviewer: { user_id: Number(t.task_to), name: t.user_name || null } });
  }
  return out;
}

/** The soonest Scheduled, non-superseded event on each case from firm-local today → Map case_id → event. */
async function nextEvents(db, caseIds, now) {
  if (!caseIds.length) return new Map();
  const today = DateTime.fromJSDate(now, { zone: 'utc' }).setZone(FIRM_TZ).toISODate();
  const [rows] = await db.query(
    `SELECT event_id, event_link_id, event_date, event_title, event_type FROM events
      WHERE event_link_type = 'case' AND event_link_id IN (?) AND event_status = 'Scheduled'
        AND superseded_by_event_id IS NULL AND event_date >= ?
      ORDER BY event_date, event_id`, [caseIds, today]);
  const out = new Map();
  for (const r of rows) {
    const k = String(r.event_link_id);
    if (!out.has(k)) out.set(k, { event_id: Number(r.event_id), date: dateOnly(r.event_date), title: r.event_title || null, type: r.event_type || null });
  }
  return out;
}

/** Raw item rows (SELECT_ROWS) → shaped rows: their latest triaged marker, next event and open flag. */
async function hydrate(db, raw, now) {
  const ids = raw.map((r) => Number(r.id));
  const caseIds = [...new Set(raw.map((r) => r.case_id).filter(Boolean).map(String))];
  const [kept, events, flags] = await Promise.all([latestKept(db, ids), nextEvents(db, caseIds, now), openFlags(db, ids)]);
  return raw.map((r) => shapeRow(r, { kept: kept.get(Number(r.id)) ?? null, nextEvent: r.case_id ? events.get(String(r.case_id)) : null,
    flagged: flags.get(Number(r.id)) || null, now }));
}

/** One item in the list's row shape, whatever its state (the routes answer every action with it); null when none. */
async function rowById(db, id, { now = new Date() } = {}) {
  const [raw] = await db.query(`${SELECT_ROWS} WHERE i.id = ?`, [id]);
  if (!raw.length) return null;
  return (await hydrate(db, raw, now))[0];
}

function sortRows(rows) {
  const active = (r) => r.group === 'main' || r.group === 'unknown_calls';
  return rows.sort((a, b) => {
    const ga = GROUPS.findIndex((g) => g.key === a.group), gb = GROUPS.findIndex((g) => g.key === b.group);
    if (ga !== gb) return ga - gb;
    if (active(a)) {
      const pa = PRIORITY_RANK[a.effective_priority] ?? 3, pb = PRIORITY_RANK[b.effective_priority] ?? 3;
      if (pa !== pb) return pa - pb;
      const la = a.last_inbound_at || '', lb = b.last_inbound_at || '';
      if (la !== lb) return la < lb ? 1 : -1;
    } else {
      const ca = a.closed_at || '', cb = b.closed_at || '';
      if (ca !== cb) return ca < cb ? 1 : -1;
    }
    return b.id - a.id;
  });
}

/**
 * The list. → { rows, groups: [{key, label, count}] (render order, non-empty only), counts: {open, snoozed} }
 * Throws { status: 400 } on a bad filter.
 */
async function listFollowups(db, opts = {}) {
  const n = normalize(opts);
  const oc = ownerCategoryWhere(n);
  const since = new Date(n.now.getTime() - n.days * 86_400_000);

  // The view's stored-state predicate (effective state is applied after the read).
  const view = [];
  const vp = [];
  if (n.dropped) {
    view.push(DROPPED_SQL, 'i.closed_at >= ?'); vp.push(since);
  } else if (n.state === 'active' || n.state === 'open' || n.state === 'snoozed') {
    view.push("i.state IN ('open', 'snoozed')");
  } else if (n.state === 'closed') {
    view.push("i.state IN ('done', 'dismissed')", `NOT ${DROPPED_SQL}`, 'i.closed_at >= ?'); vp.push(since);
  } else { // all
    view.push("(i.state IN ('open', 'snoozed') OR i.closed_at >= ?)"); vp.push(since);
  }
  const where = [...view, ...oc.w];
  const [raw] = await db.query(`${SELECT_ROWS} WHERE ${where.join(' AND ')} ORDER BY i.id DESC LIMIT ${MAX_ROWS}`, [...vp, ...oc.p]);

  let rows = await hydrate(db, raw, n.now);
  if (!n.dropped && n.state === 'open') rows = rows.filter((r) => r.state === 'open');
  if (!n.dropped && n.state === 'snoozed') rows = rows.filter((r) => r.state === 'snoozed');
  sortRows(rows);

  // Counts: the active set under the same owner + category, by effective state.
  const [act] = await db.query(
    `SELECT i.state, i.snooze_until FROM followup_items i WHERE i.state IN ('open', 'snoozed')${oc.w.length ? ` AND ${oc.w.join(' AND ')}` : ''}`, oc.p);
  const counts = { open: 0, snoozed: 0 };
  for (const r of act) counts[effectiveState(r, n.now)]++;

  const groups = GROUPS.map((g) => ({ ...g, count: rows.filter((r) => r.group === g.key).length })).filter((g) => g.count > 0);
  return { rows, groups, counts };
}

/**
 * T5 part 2 — the items EXPIRY closed in (since, until] (services/followupExpiryService.js): the
 * digest's "N unknown callers who left no message were closed" line, so a closed caller never just
 * vanishes. An item counts when it has an 'expired' event with since < at <= until AND is still closed
 * by it (state 'dismissed', close_reason 'expired') AND no 'restored' event after it — a restore
 * either re-opens it (back on the list) or, when the party already has an open item, folds into that
 * one and leaves this row dismissed / expired (followupActionService spanRestore's merged path);
 * neither is counted. `until` is compared as CAST(? AS DATETIME): the digest passes its `now`, which
 * it stores as as_of the same way (DATETIME(0), rounded), and the next digest's `since` is that stored
 * as_of — so a close is counted in exactly one sent digest (review L2; an 'unsure' send is not a sent
 * digest, so the next one reads its window again — the safe side). Owner scope as listFollowups
 * (opts.owner / includeUnowned; the digest: theirs plus unowned, by the item's owner now).
 * → { count, ids, days } — ids ascending; days = the distinct detail.days the closes were made with
 * (ascending; the line names one number only when there is one).
 */
async function expiredSince(db, opts = {}) {
  for (const k of ['since', 'until']) {
    if (!(opts[k] instanceof Date) || Number.isNaN(opts[k].getTime())) throw badInput(`${k} must be a Date`);
  }
  const oc = ownerCategoryWhere(normalize({ owner: opts.owner, userId: opts.userId, includeUnowned: opts.includeUnowned }));
  const [rows] = await db.query(
    `SELECT i.id, MAX(CAST(JSON_UNQUOTE(JSON_EXTRACT(e.detail, '$.days')) AS UNSIGNED)) AS days
       FROM followup_events e JOIN followup_items i ON i.id = e.item_id
      WHERE e.action = 'expired' AND e.at > ? AND e.at <= CAST(? AS DATETIME) AND i.state = 'dismissed' AND i.close_reason = 'expired'
        AND NOT EXISTS (SELECT 1 FROM followup_events r WHERE r.item_id = i.id AND r.action = 'restored' AND r.id > e.id)${oc.w.length ? ` AND ${oc.w.join(' AND ')}` : ''}
      GROUP BY i.id ORDER BY i.id`, [opts.since, opts.until, ...oc.p]);
  const days = [...new Set(rows.map((r) => Number(r.days)).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
  return { count: rows.length, ids: rows.map((r) => Number(r.id)), days };
}

module.exports = {
  listFollowups,
  expiredSince,
  rowById,
  effectiveState,
  groupOf,
  daysOpen,
  isDroppedRow,
  formatPhone,
  GROUP_MARKERS,
  latestKept,
  FOLD_BREAKERS,
  GROUPS,
  DEFAULT_DAYS,
  FIRM_TZ,
};
