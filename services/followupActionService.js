// services/followupActionService.js
//
/**
 * Follow-ups F4 — a person's actions on an item, and one item's detail
 * (ref/FOLLOWUPS_DESIGN.md §6 "Page", §13 "As built — F4"). The routes are
 * routes/api.followups.js; the list is services/followupListService.js.
 *
 * ACTIONS: done, snooze, not_needed, reassign, task, restore. Each one:
 *   - runs in ONE withTransaction (retries:0). An ACTIVE item is locked the way the
 *     sweep locks it — a plain read of its open_uniq (on the pool, outside the span,
 *     so the span's snapshot starts after the lock), then SELECT … WHERE open_uniq = ?
 *     FOR UPDATE, then the id and state re-checked under the lock: while the key is
 *     unchanged a click takes the same index first as the sweep's lockOpen (open_uniq,
 *     then PRIMARY). A closed item is locked by id, and so is one whose key changed in
 *     between (rekey pass, merge winner, another click's restore) — an active row
 *     locked that way is PRIMARY-first and can deadlock lockOpen. Triage's writeVerdict
 *     (PRIMARY, then open_uniq) can deadlock a click too, and any span can wait out a
 *     lock: so every action re-runs its whole span
 *     ONCE on ER_LOCK_DEADLOCK / ER_LOCK_WAIT_TIMEOUT (the span rolled back, a created
 *     task with it), and a second failure is 409 code 'busy' — never a 500;
 *   - is guarded on the item's CURRENT state: a second click, or a click that lost
 *     the race to the sweep (replied) or to triage, writes nothing and answers
 *     { changed: false, message } — never an error;
 *   - takes expect_last_inbound_at (the value the page showed): when the sweep has
 *     added an inbound since, the action refuses with 409 code 'changed', so Done
 *     never swallows a message the person did not see (manager ruling 2026-12-10);
 *   - writes ONE followup_events row, actor 'user:<users.user>' — the format F2's
 *     --retriage (latest event actor = 'system' only) and the eval (closed_by set)
 *     already read as a person — and sets closed_by on every close;
 *   - a DIGEST BUTTON (F3b: the followup_digest_action internal function behind a
 *     CTA link) acts through the same spans with actor 'cta' and detail
 *     { for_user, digest_id, via: 'digest' } added, closed_by = the recipient the
 *     link was minted for: still a person's close, never "dropped", never re-opened.
 *     Only done / snooze / not_needed, and only through act()'s `cta` OPTION — the
 *     routes never pass it, and a request body's actor / as / detail keys are
 *     overwritten, never read;
 *   - answers { changed, item (the list's row shape), changes (the field diff the
 *     sync bus carries) }.
 *
 * A person's close is never undone by the machine: a closed item's open_uniq is
 * NULL, so a new inbound opens a FRESH item (followupSweepService applyInbound),
 * triage reads stored state 'open' only, and --retriage reopens only an item whose
 * latest event is the system's dismissed / no_reply_needed.
 *
 * RESTORE (the Dropped view: state dismissed, or done/no_reply_needed with
 * closed_by NULL). It writes the 'restored' event F2 reads (followupTriageService
 * loadRestored: a restored party is never auto-dropped again). It re-opens the item
 * only when no OPEN item holds any of the party's identifiers (its key, its
 * contact, the contact's active phones and addresses — triage's partyIdents); when
 * one does, the dropped item stays closed, the event still records the restore
 * (so the party is remembered) and the answer names merged_into. A sweep insert
 * racing the re-open (ER_DUP_ENTRY, or a deadlock on uk_followup_open's gap) re-runs
 * the whole span once — the same span, which merges when an open item now exists and
 * re-opens when none does; a second collision is 409 'busy' ("try again"), never an
 * answer that claims a restore it did not make.
 * Restore keeps the verdict fields and triage_hash: no forced re-triage.
 *
 * MAKE TASK creates the task with taskService.createTask INSIDE the transaction,
 * with send_assignment_email false and schedule_reminders false, through a handle
 * that follows the transaction: createTask's own setImmediate (only its getTask,
 * now) runs on the transaction's connection while the span is open and on the pool
 * once the span is over, never on a released connection. Nothing is scheduled from
 * inside the span. After COMMIT only, fire-and-forget, each with its own catch: the
 * due reminder (scheduleDueReminder) and the assignment email (notifyAssignment); a
 * failure there leaves the task and the closed item as committed. A rolled-back
 * span leaves no task, no scheduled_jobs row and sends nothing.
 *
 * User ids: owner_user_id, closed_by and users.user are signed TINYINT, so an id
 * is 1..USER_ID_MAX (127); anything else is refused before any write — the acting
 * user 403 no_user, a target (reassign, task to) 400 unless it is an existing
 * active staff user.
 *
 * DETAIL: the event history never carries the model's free text — an earlier
 * verdict's want / suggested_action is stripped from every event's detail
 * (a personal item would otherwise show what an earlier verdict said).
 */

'use strict';

const { DateTime } = require('luxon');

const { firmTz } = require('../lib/firmTime');
const SNIPPET_CHARS = 600;
const EVENTS_MAX = 100;
/**
 * followup_items.owner_user_id / closed_by and users.user are signed TINYINT
 * (ref/database.sql; tests/followupActions.test.js reads the dump and fails when
 * a column's type no longer matches this bound).
 */
const USER_ID_MAX = 127;
const isUserId = (v) => /^\d{1,3}$/.test(String(v)) && Number(v) >= 1 && Number(v) <= USER_ID_MAX;
/** The errors that mean "the span lost a lock" — rolled back whole, safe to re-run once. */
const LOCK_LOST = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);

const list = () => require('./followupListService');        // lazy require (convention)
const tasks = () => require('./taskService');                 // lazy require (convention)
const triage = () => require('./followupTriageService');      // lazy require (convention)

const ACTIONS = Object.freeze(['done', 'snooze', 'not_needed', 'reassign', 'task', 'restore']);

const err = (status, message, code) => Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
/** A Date, an ISO string with a zone, or a naive 'YYYY-MM-DD HH:MM:SS' (UTC, the pool's zone) → Date. */
const toDate = (v) => {
  if (v == null) return null;
  if (v instanceof Date) return v;
  const s = String(v).trim();
  return new Date(/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(s) ? s : `${s.replace(' ', 'T')}Z`);
};
const isoSec = (v) => { const d = toDate(v); return d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 19) : null; };
const actorOf = (userId) => `user:${userId}`;
/** A digest button's actor (F3b); its detail names the recipient (for_user). */
const CTA_ACTOR = 'cta';
const CTA_ACTIONS = new Set(['done', 'snooze', 'not_needed']);
const ACTIVE = new Set(['open', 'snoozed']);

function clip(s, n = SNIPPET_CHARS) {
  if (s == null) return null;
  const t = String(s).replace(/\r\n/g, '\n').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

async function logEvent(conn, itemId, userId, action, detail, as = null) {
  const d = as ? { ...(detail || {}), ...as.detail } : detail;
  await conn.query('INSERT INTO followup_events (item_id, actor, action, detail) VALUES (?, ?, ?, ?)',
    [itemId, as ? CTA_ACTOR : actorOf(userId), action, d ? JSON.stringify(d) : null]);
}

/**
 * Lock the item. An active one in the sweep's order (open_uniq, then PRIMARY): `peek`
 * is a plain read made on the pool before the span, the lock is taken by open_uniq,
 * and the row it returns must still be this item; otherwise (closed, or closed in
 * between) by id.
 */
async function lockItem(conn, id, peek) {
  if (peek && peek.open_uniq != null) {
    const [[row]] = await conn.query('SELECT * FROM followup_items WHERE open_uniq = ? FOR UPDATE', [peek.open_uniq]);
    if (row && Number(row.id) === id && ACTIVE.has(row.state)) return row;
  }
  const [[row]] = await conn.query('SELECT * FROM followup_items WHERE id = ? FOR UPDATE', [id]);
  if (!row) throw err(404, 'Follow-up not found', 'not_found');
  return row;
}

function closedMessage(row) {
  if (row.state === 'dismissed') return 'This follow-up was already dropped.';
  if (row.close_reason === 'replied') return 'This follow-up was already closed: someone replied.';
  if (row.close_reason === 'merged') return 'This follow-up was merged into another one.';
  return 'This follow-up is already closed.';
}

/** The stale guard: the page's last_inbound_at against the row's (to the second, UTC). */
function assertNotChanged(row, expect) {
  if (expect == null || expect === '') return;
  const want = isoSec(expect);
  if (!want) throw err(400, 'expect_last_inbound_at is not a date', 'bad_input');
  if (want !== isoSec(row.last_inbound_at)) {
    throw err(409, 'A new message arrived since this list loaded. Look again before closing it.', 'changed');
  }
}

/** 'YYYY-MM-DD' (firm-local) → the UTC instant that day starts; must be after firm-local today. */
function snoozeUntil(dateStr, now) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) throw err(400, 'until must be a date (YYYY-MM-DD)', 'bad_input');
  const day = DateTime.fromISO(dateStr, { zone: firmTz() });
  if (!day.isValid) throw err(400, 'until is not a real date', 'bad_input');
  const today = DateTime.fromJSDate(now, { zone: 'utc' }).setZone(firmTz()).startOf('day');
  if (day <= today) throw err(400, 'until must be after today', 'bad_input');
  if (day > today.plus({ days: 366 })) throw err(400, 'until must be within a year', 'bad_input');
  return day.startOf('day').toUTC().toJSDate();
}

async function activeStaff(conn, id) {
  if (!isUserId(id)) return null;
  const [[u]] = await conn.query(
    // An AI user counts only when its row says "show as staff" (lib/userKind.js shownSql).
    "SELECT user, user_name FROM users WHERE user = ? AND user_auth LIKE 'authorized%' AND NOT FIND_IN_SET('automation', COALESCE(roles, ''))"
      + ` AND ${require('../lib/userKind').shownSql()}`,   // lazy require (convention)
    [Number(id)]);
  return u || null;
}

/** A transaction handle createTask may keep using after the span: once the span is over, it goes to the pool. */
function followingHandle(conn, db) {
  const h = { over: false };
  h.query = (...a) => (h.over ? db : conn).query(...a);
  return h;
}

async function closeItem(conn, row, userId, reason, action, detail, as = null) {
  const [r] = await conn.query(
    `UPDATE followup_items SET state = 'done', closed_at = UTC_TIMESTAMP(), closed_by = ?, close_reason = ?, snooze_until = NULL
      WHERE id = ? AND state IN ('open', 'snoozed')`, [userId, reason, row.id]);
  if (r.affectedRows !== 1) throw err(409, 'The follow-up changed while closing it', 'changed');
  await logEvent(conn, row.id, userId, action, { from_state: row.state, ...(detail || {}) }, as);
  const [[after]] = await conn.query('SELECT closed_at FROM followup_items WHERE id = ?', [row.id]);
  return { state: 'done', close_reason: reason, closed_by: userId, closed_at: toDate(after.closed_at).toISOString(), snooze_until: null };
}

async function spanDone(conn, row, a, reason, action) {
  if (!ACTIVE.has(row.state)) return { changed: false, message: closedMessage(row) };
  assertNotChanged(row, a.expect_last_inbound_at);
  return { changed: true, changes: await closeItem(conn, row, a.userId, reason, action, null, a.as) };
}

async function spanSnooze(conn, row, a) {
  const until = snoozeUntil(a.until, a.now);
  if (!ACTIVE.has(row.state)) return { changed: false, message: closedMessage(row) };
  assertNotChanged(row, a.expect_last_inbound_at);
  if (row.state === 'snoozed' && isoSec(row.snooze_until) === isoSec(until)) {
    return { changed: false, message: 'Already snoozed until then.' };
  }
  await conn.query("UPDATE followup_items SET state = 'snoozed', snooze_until = ? WHERE id = ?", [until, row.id]);
  await logEvent(conn, row.id, a.userId, 'snoozed', { from_state: row.state, until: until.toISOString() }, a.as);
  return { changed: true, changes: { state: 'snoozed', snooze_until: until.toISOString() } };
}

async function spanReassign(conn, row, a) {
  const raw = a.owner_user_id;
  let to = null;
  if (raw !== null && raw !== '' && raw !== undefined) {
    const u = await activeStaff(conn, raw);
    if (!u) throw err(400, 'owner_user_id must be an active staff user, or null', 'bad_input');
    to = Number(u.user);
  } else if (raw === undefined) {
    throw err(400, 'owner_user_id is required (null = nobody)', 'bad_input');
  }
  if (!ACTIVE.has(row.state)) return { changed: false, message: closedMessage(row) };
  const from = row.owner_user_id == null ? null : Number(row.owner_user_id);
  if (from === to) return { changed: false, message: 'Already assigned there.' };
  await conn.query('UPDATE followup_items SET owner_user_id = ? WHERE id = ?', [to, row.id]);
  await logEvent(conn, row.id, a.userId, 'reassigned', { from, to });
  return { changed: true, changes: { owner_user_id: to } };
}

function taskTitle(row, given) {
  const t = String(given == null ? '' : given).trim();
  if (t) return t;
  const base = row.want ? String(row.want) : 'Follow up';
  return base.length > 100 ? `${base.slice(0, 99)}…` : base;
}

async function spanTask(conn, row, a, db) {
  if (!ACTIVE.has(row.state)) return { changed: false, message: closedMessage(row) };
  assertNotChanged(row, a.expect_last_inbound_at);
  const to = a.to == null || a.to === '' ? (row.owner_user_id != null ? row.owner_user_id : a.userId) : a.to;
  const u = await activeStaff(conn, to);
  if (!u) throw err(400, 'to must be an active staff user', 'bad_input');
  if (a.due != null && a.due !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(String(a.due))) throw err(400, 'due must be a date (YYYY-MM-DD)', 'bad_input');
  const title = taskTitle(row, a.title);
  if (title.length > 100) throw err(400, 'title exceeds 100 chars', 'bad_input');
  const desc = [row.category === 'personal' ? null : row.want, row.category === 'personal' ? null : row.suggested_action, `From Follow-ups item #${row.id}.`]
    .filter(Boolean).join('\n');
  const link = row.case_id ? { link_type: 'case', link_id: String(row.case_id) }
    : row.contact_id != null ? { link_type: 'contact', link_id: String(row.contact_id) } : { link_type: null, link_id: null };
  const h = followingHandle(conn, db);
  a._handles.push(h);
  const created = await tasks().createTask(h, {
    from: a.userId, actor: a.userId, to: Number(u.user), title, desc: desc.slice(0, 1000), due: a.due || null, ...link, source: 'followups',
    send_assignment_email: false, schedule_reminders: false,
  });
  const changes = await closeItem(conn, row, a.userId, 'manual', 'task_made', { task_id: created.task_id });
  return { changed: true, changes, task_id: created.task_id, after: { taskId: created.task_id, due: a.due || null } };
}

/** The party's identifiers, as triage's restore lookup expands them. */
async function identsOf(conn, row) {
  const m = await triage().partyIdents(conn, [{ id: row.id, party_key: row.party_key, contact_id: row.contact_id }]);
  return [...(m.get(row.id) || { idents: new Set([row.party_key]) }).idents];
}

async function spanRestore(conn, row, a) {
  if (!list().isDroppedRow(row)) {
    return { changed: false, message: ACTIVE.has(row.state) ? 'This follow-up is already open.' : 'Only a dropped follow-up can be restored.' };
  }
  // A dropped item whose latest event is already a restore took the merged_into path before: a second click.
  const [[last]] = await conn.query('SELECT action FROM followup_events WHERE item_id = ? ORDER BY id DESC LIMIT 1', [row.id]);
  if (last && last.action === 'restored') return { changed: false, message: 'Already restored.' };
  const idents = await identsOf(conn, row);
  const [open] = await conn.query('SELECT id FROM followup_items WHERE open_uniq IN (?) ORDER BY id LIMIT 1 FOR UPDATE', [idents]);
  if (open.length) {
    const into = Number(open[0].id);
    await logEvent(conn, row.id, a.userId, 'restored', { from_state: row.state, close_reason: row.close_reason, merged_into: into });
    // The restore is ALSO recorded on the open item it folds into, so triage's restored-party
    // lookup holds through that item's own key (contact:<id>) — not only through the dropped
    // item's phone:X / email:x key, which stops naming the contact once X is end-dated.
    await logEvent(conn, into, a.userId, 'restored', { restored_from: row.id });
    return { changed: true, changes: {}, merged_into: into,
      message: `This person already has an open follow-up (#${into}); it will not be dropped again.` };
  }
  await conn.query(
    "UPDATE followup_items SET state = 'open', closed_at = NULL, closed_by = NULL, close_reason = NULL, snooze_until = NULL WHERE id = ?",
    [row.id]);
  await logEvent(conn, row.id, a.userId, 'restored', { from_state: row.state, close_reason: row.close_reason, merged_into: null });
  return { changed: true, changes: { state: 'open', closed_at: null, closed_by: null, close_reason: null } };
}

/**
 * Apply one action. → { changed, item, changes, message?, merged_into?, task_id? }
 * Throws { status, code } — 400 bad_input, 404 not_found, 409 changed.
 */
async function act(db, id, action, body = {}, { userId, now = new Date(), cta = null } = {}) {
  if (!ACTIONS.includes(action)) throw err(400, 'unknown action', 'bad_input');
  if (!/^\d{1,10}$/.test(String(id))) throw err(404, 'Follow-up not found', 'not_found');
  if (userId == null || !isUserId(userId)) {
    throw err(403, 'Follow-up actions are a staff member\'s; this caller has no user', 'no_user');
  }
  // A digest button (F3b): the option only — never the body.
  let as = null;
  if (cta != null) {
    if (!CTA_ACTIONS.has(action)) throw err(400, 'a digest button only marks done, snoozes or marks not needed', 'bad_input');
    if (!/^\d{1,10}$/.test(String(cta.digest_id)) || Number(cta.digest_id) < 1) throw err(400, 'digest_id must be a positive integer', 'bad_input');
    as = { detail: { for_user: Number(userId), digest_id: Number(cta.digest_id), via: 'digest' } };
  }
  const { withTransaction } = require('../lib/withTransaction'); // lazy require (convention)
  const a = { ...body, userId: Number(userId), now, _handles: [], as };
  let out;
  for (let attempt = 1; ; attempt++) {
    try {
      // The plain read of the lock key, on the pool: never inside the span (its snapshot would start before the lock).
      const [[peek]] = await db.query('SELECT id, open_uniq FROM followup_items WHERE id = ?', [Number(id)]);
      if (!peek) throw err(404, 'Follow-up not found', 'not_found');
      out = await withTransaction(db, async (conn) => {
        const row = await lockItem(conn, Number(id), peek);
        switch (action) {
          case 'done': return spanDone(conn, row, a, 'manual', 'done');
          case 'not_needed': return spanDone(conn, row, a, 'no_reply_needed', 'not_needed');
          case 'snooze': return spanSnooze(conn, row, a);
          case 'reassign': return spanReassign(conn, row, a);
          case 'task': return spanTask(conn, row, a, db);
          case 'restore': return spanRestore(conn, row, a);
          default: throw err(400, 'unknown action', 'bad_input');
        }
      }, { retries: 0 });
      break;
    } catch (e) {
      // A lost lock (any action) or restore's unique-key race: the span rolled back whole — re-run it once.
      const race = e && (LOCK_LOST.has(e.code) || (action === 'restore' && e.code === 'ER_DUP_ENTRY'));
      if (race && attempt < 2) continue;
      if (race) throw err(409, 'Someone else is changing this follow-up right now. Try again.', 'busy');
      throw e;
    } finally {
      for (const h of a._handles) h.over = true;
    }
  }
  if (out.after) {
    const { taskId, due } = out.after;
    // Post-commit only, fire-and-forget, each with its own catch (CLAUDE.md: side effects after
    // commit): a failure leaves the committed task and the closed item as they are.
    const t = tasks();
    if (due) {
      Promise.resolve().then(() => t.scheduleDueReminder(db, taskId, due))
        .catch((e) => console.error(`[followups] task #${taskId} due reminder failed:`, e.message));
    }
    (async () => {
      const task = await t.getTask(db, taskId);
      if (task) await t.notifyAssignment(db, task);
    })().catch((e) => console.error(`[followups] task #${taskId} assignment email failed:`, e.message));
  }
  const item = await list().rowById(db, Number(id), { now });
  const res = { changed: out.changed, item, changes: out.changed ? out.changes : {} };
  if (out.message) res.message = out.message;
  if (out.merged_into !== undefined) res.merged_into = out.merged_into;
  if (out.task_id !== undefined) res.task_id = out.task_id;
  return res;
}

/**
 * An event's detail without the model's free text: a verdict's want / suggested_action
 * never leave the server through the history (category, needs_reply, priority and the
 * rest of the verdict, and `kept`, stay).
 */
function withoutModelText(detail) {
  if (!detail || typeof detail !== 'object' || !detail.verdict || typeof detail.verdict !== 'object') return detail;
  const { want, suggested_action, ...verdict } = detail.verdict;   // eslint-disable-line no-unused-vars
  return { ...detail, verdict };
}

/** Events newest first, with the acting user's name. */
async function eventsOf(db, id) {
  const [rows] = await db.query(
    `SELECT e.id, e.at, e.actor, e.action, e.detail, u.user_name
       FROM followup_events e
       LEFT JOIN users u ON (e.actor LIKE 'user:%' AND u.user = CAST(SUBSTRING(e.actor, 6) AS UNSIGNED))
         OR (e.actor = 'cta' AND u.user = CAST(JSON_UNQUOTE(JSON_EXTRACT(e.detail, '$.for_user')) AS UNSIGNED))
      WHERE e.item_id = ? ORDER BY e.id DESC LIMIT ${EVENTS_MAX}`, [id]);
  return rows.map((r) => {
    let detail = r.detail;
    if (typeof detail === 'string') { try { detail = JSON.parse(detail); } catch { detail = null; } }
    detail = withoutModelText(detail);
    const name = r.actor === 'system' ? 'System'
      : r.actor === CTA_ACTOR ? `${r.user_name || 'Someone'} (email button)` : r.user_name || r.actor;
    return { id: Number(r.id), at: toDate(r.at).toISOString(), actor: r.actor, actor_name: name,
      action: r.action, detail: detail || null };
  });
}

/**
 * The item's source rows (source_refs), clipped, as data. A personal item gets
 * metadata only; a restricted recording's text is withheld.
 */
async function snippetsOf(db, row) {
  let refs = row.source_refs;
  if (typeof refs === 'string') { try { refs = JSON.parse(refs); } catch { refs = []; } }
  if (!Array.isArray(refs)) refs = [];
  const textless = row.category === 'personal';
  const ids = (t) => refs.filter((r) => r && r.t === t && /^\d+$/.test(String(r.id))).map((r) => Number(r.id));
  const out = [];
  const mailIds = ids('mail_messages');
  if (mailIds.length) {
    const [m] = await db.query('SELECT id, from_addr, subject, body_text, snippet, attachments, COALESCE(date, ingested_at) AS at FROM mail_messages WHERE id IN (?)', [mailIds]);
    for (const r of m) {
      let att = r.attachments; if (typeof att === 'string') { try { att = JSON.parse(att); } catch { att = null; } }
      out.push({ kind: 'email', ref: { t: 'mail_messages', id: Number(r.id) }, at: toDate(r.at).toISOString(),
        from: r.from_addr || null, subject: textless ? null : clip(r.subject, 200),
        text: textless ? null : clip(triage().stripQuoted(r.body_text || r.snippet || '')),
        attachments: Array.isArray(att) ? att.length : 0 });
    }
  }
  const phoneIds = ids('phone_event_log');
  const trIds = ids('comms_transcripts');
  let trByPhone = new Map();
  if (phoneIds.length || trIds.length) {
    const [t] = await db.query(
      `SELECT t.id, t.phone_event_id, t.state, t.summary_text, t.full_text, m.restricted, m.kind AS media_kind
         FROM comms_transcripts t LEFT JOIN comms_media m ON m.id = t.media_id
        WHERE ${phoneIds.length ? 't.phone_event_id IN (?)' : '0'} OR ${trIds.length ? 't.id IN (?)' : '0'}
        ORDER BY t.id DESC`, [...(phoneIds.length ? [phoneIds] : []), ...(trIds.length ? [trIds] : [])]);
    for (const r of t) { const k = Number(r.phone_event_id); if (!trByPhone.has(k)) trByPhone.set(k, r); }
  }
  const allPhone = [...new Set([...phoneIds, ...[...trByPhone.values()].map((r) => Number(r.phone_event_id))])];
  if (allPhone.length) {
    const [p] = await db.query(
      'SELECT id, event_type, direction, body, raw_extra, processed_at FROM phone_event_log WHERE id IN (?)', [allPhone]);
    for (const r of p) {
      let x = r.raw_extra; if (typeof x === 'string') { try { x = JSON.parse(x); } catch { x = {}; } }
      x = x || {};
      if (r.event_type === 'call') {
        const st = x.started_at ? Date.parse(x.started_at) : NaN, en = x.ended_at ? Date.parse(x.ended_at) : NaN;
        const tr = trByPhone.get(Number(r.id));
        let text = null, withheld = false;
        if (tr && Number(tr.restricted) === 1) withheld = true;
        else if (tr && tr.state !== 'purged' && !textless) text = clip(tr.summary_text || tr.full_text);
        out.push({ kind: tr && tr.media_kind === 'voicemail' ? 'voicemail' : 'call', ref: { t: 'phone_event_log', id: Number(r.id) },
          at: toDate(x.started_at || r.processed_at).toISOString(), direction: r.direction || null, status: x.provider_status || null,
          seconds: Number.isFinite(st) && Number.isFinite(en) ? Math.max(0, Math.round((en - st) / 1000)) : null,
          text, withheld });
      } else {
        out.push({ kind: r.event_type === 'mms' ? 'mms' : 'sms', ref: { t: 'phone_event_log', id: Number(r.id) },
          at: toDate(r.processed_at).toISOString(), direction: r.direction || null, text: textless ? null : clip(r.body) });
      }
    }
  }
  out.sort((x, y) => (x.at < y.at ? 1 : x.at > y.at ? -1 : 0));
  return out;
}

/** One item: the list row, its events, its source snippets. null when none. */
async function getDetail(db, id, { now = new Date() } = {}) {
  if (!/^\d{1,10}$/.test(String(id))) return null;
  const item = await list().rowById(db, Number(id), { now });
  if (!item) return null;
  const [[raw]] = await db.query('SELECT id, category, source_refs FROM followup_items WHERE id = ?', [Number(id)]);
  const [events, snippets] = await Promise.all([eventsOf(db, Number(id)), snippetsOf(db, raw)]);
  return { item, events, snippets };
}

module.exports = { act, getDetail, ACTIONS, snoozeUntil, SNIPPET_CHARS, USER_ID_MAX, _test: { followingHandle, clip, withoutModelText, activeStaff } };
