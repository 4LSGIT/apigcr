// services/aiInbox.js
//
// "From your AI", slice A — what a person's connected AI apps filed for them
// and is still WAITING: filed snippets (mcp_snippets) and message drafts
// (mcp_drafts), in one list, with what this person was told and said about
// each (the table mcp_item_notices, made by scripts/mcpItemNoticesMigrate.js;
// ref/MCP_OAUTH_DESIGN.md §16). The routes are routes/api.aiInbox.js.
//
// NOTHING here hands out a snippet's code, the AI's account of it, a draft's
// text or a recipient: a row of the list is a kind, an id, a title, the
// filing app's name and times. Opening an item is the item's own route.
//
//   - WAITING, for a snippet: it OPENS for the caller by the one rule the
//     snippet routes use (services/mcpSnippets.js openFor — its owner; for
//     code an AI user's connection filed, the superuser who approved that
//     connection; the people either of them named), and it is not withdrawn.
//     This file writes no second rule. Candidates are found by one statement
//     (the caller's own, and those openScopeFor points at — it says where to
//     look and decides nothing) and EVERY one is then asked of openFor, one
//     by one. A candidate openFor refuses is left out.
//   - WAITING, for a draft: the caller's own (user_id), neither sent nor
//     discarded — the test the cap on drafts held uses (services/mcpDrafts.js
//     heldBy).
//   - A KIND WHOSE SETTING IS OFF contributes nothing and is not mentioned:
//     mcp_snippets_enabled / mcp_drafts_enabled, each exactly '1', read on
//     every call (the two services' own enabled()). The same for a kind whose
//     table is not there.
//   - THE PERSON is the caller's own id, a number, handed in by the route
//     (never a value from a request). Every id and word that reaches a
//     statement is a type this file names first.
//   - NOTICED is written ONCE per person and item (noticed_at keeps its first
//     value), and only for an item that is waiting for that person at that
//     moment. An id that is not is skipped without a word.
//   - A FLAG is written ONCE per person and item, by one conditional UPDATE:
//     of two calls at once exactly one writes, and only that one is told so.
//     In the SAME transaction the item is discarded by its own service
//     function (mcpSnippets.withdrawOwned, mcpDrafts.discardOwned) where this
//     person may discard it: their own draft, their own snippet, an AI
//     user's snippet they approved. A person the owner named may flag and
//     cannot discard (routes/api.codeBox.js: discarding is the owner's
//     alone); the item stays in their list, marked flagged.
//   - THE ALERT OF A FLAG is the route's to raise; this file keeps whether it
//     was (alerted_at). A flag whose alert was not raised, or failed, is asked
//     for again by the SAME person flagging the same item: flag() then answers
//     `repeated` from that person's own notice row — whether or not the item
//     still waits, and only while the kind is switched on — and the route
//     looks for the stored alert, raises it if it is not there, and looks
//     again. Nobody else's call ever reads that row. "Raised" means its row
//     is in system_alerts (alertStored, by the dedup key): the helper's call
//     answers the same when the row was not written, and its unique key makes
//     calls at once one row. alerted_at is written only after that row was
//     seen (markAlerted); nothing else writes it.
//   - A SNIPPET WHOSE CONNECTION IS NO LONGER LIVE still waits and is listed,
//     with `runnable` false — the word and the verdict of the snippet's own
//     view, handed in by the route (runnableOf), not judged here — and is
//     never offered as "new".
//   - WITHOUT THE TABLE mcp_item_notices (the migration has not run) nothing
//     is remembered: the list answers with nothing noticed or flagged, "new"
//     answers nothing (it could never be told that a notice was seen),
//     noticed writes nothing, and a flag throws NOT_SET_UP.
//   - No row is ever deleted, here or in the two item tables.
'use strict';

const TABLE = 'mcp_item_notices';
const KINDS = Object.freeze(['snippet', 'draft']);
const REASONS = Object.freeze(['not_asked', 'wrong', 'other']);   // I did not ask for this | it is wrong or misleading | other
const LIST_MAX = 100;        // rows one list answers
const NEW_MAX = 20;          // rows "new" answers
const NOTICED_MAX = 50;      // items one "noticed" call names
const SCAN_FACTOR = 3;       // snippet candidates read per row wanted (a candidate openFor refuses is left out)
const TEXT_TITLE = 'Text message';   // a text has no subject

const snippets = () => require('./mcpSnippets');   // lazy require (convention)
const drafts = () => require('./mcpDrafts');       // lazy require (convention)

const isId = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
const isKind = (v) => typeof v === 'string' && KINDS.includes(v);
const isReason = (v) => typeof v === 'string' && REASONS.includes(v);

/** The table is not there (scripts/mcpItemNoticesMigrate.js has not run). */
const tableMissing = (e) => !!e && e.code === 'ER_NO_SUCH_TABLE' && String(e.sqlMessage || e.message).includes(TABLE);
const NOT_SET_UP = 'AI_INBOX_NOT_SET_UP';
const notSetUp = () => Object.assign(new Error(`${TABLE} is not there`), { code: NOT_SET_UP });

/** Which kinds are switched on NOW → { snippet, draft }. */
async function kindsOn(db) {
  return { snippet: await snippets().enabled(db), draft: await drafts().enabled(db) };
}

// The join that brings this person's notice row beside an item row aliased `a`. `kind` is one of KINDS (this file's
// own word, never a caller's text).
const noticeJoin = (kind, a) => `LEFT JOIN ${TABLE} n ON n.user_id = ? AND n.kind = '${kind}' AND n.item_id = ${a}.id`;

/**
 * Run `read(withNotices)`: with the notice table joined, and — when that table is not there — again without it.
 * `unnoticedOnly` cannot be answered without the table: null.
 */
async function withOrWithoutNotices(read, unnoticedOnly) {
  try {
    return await read(true);
  } catch (e) {
    if (!tableMissing(e)) throw e;
    return unnoticedOnly ? null : read(false);
  }
}

/**
 * The snippets waiting for `userId`, newest first, at most `limit` → { rows, more } | null (unnoticedOnly, no table).
 * rows: [{ kind, id, title, app, at, noticed, flagged, may_discard, runnable }]
 */
async function waitingSnippets(db, userId, { limit, unnoticedOnly = false, runnableOf }) {
  const S = snippets();
  const scope = await S.openScopeFor(db, userId);
  const scan = limit * SCAN_FACTOR + 1;
  const found = await withOrWithoutNotices(async (withNotices) => {
    const whose = ['s.user_id = ?'];
    const params = [];
    if (withNotices) params.push(userId);
    params.push(userId);
    if (scope.owners.length) { whose.push('s.user_id IN (?)'); params.push(scope.owners); }
    if (scope.grants.length) { whose.push('s.grant_id IN (?)'); params.push(scope.grants); }
    params.push(scan);
    const [rows] = await db.query(
      `SELECT s.id, s.user_id, s.client_name, s.title, s.created_at${withNotices ? ', n.noticed_at, n.flagged_at' : ''}
         FROM ${S.TABLE} s ${withNotices ? noticeJoin('snippet', 's') : ''}
        WHERE s.withdrawn_at IS NULL AND (${whose.join(' OR ')})${unnoticedOnly ? ' AND n.noticed_at IS NULL' : ''}
        ORDER BY s.id DESC LIMIT ?`, params);
    return rows;
  }, unnoticedOnly);
  if (found === null) return null;
  const rows = [];
  let more = false;
  for (const r of found) {
    if (rows.length >= limit) { more = true; break; }
    const id = Number(r.id);
    // Whether it opens, and as whom, is openFor's to say, asked now for every candidate.
    const o = await S.openFor(db, id, userId, { columns: S.LIST_COLUMNS });
    if (!o || o.row.withdrawn_at != null) continue;
    // Whether the connection that filed it is still live is the snippet view's own verdict (the route hands it in).
    // With no verdict it is not runnable, and nothing that is not runnable is offered as new.
    const runnable = typeof runnableOf === 'function' ? (await runnableOf(o)) === true : false;
    if (unnoticedOnly && !runnable) continue;
    rows.push({
      kind: 'snippet', id, title: String(r.title), app: r.client_name == null ? null : String(r.client_name), at: r.created_at,
      noticed: r.noticed_at != null, flagged: r.flagged_at != null, may_discard: o.as === 'owner' || o.as === 'approver', runnable,
    });
  }
  return { rows, more: more || found.length >= scan };
}

// A draft that waits: the caller's own, neither sent nor discarded (services/mcpDrafts.js heldBy's own test).
const DRAFT_WAITS = 'd.user_id = ? AND d.sent_at IS NULL AND d.discarded_at IS NULL';

/**
 * The drafts waiting for `userId`, newest first, at most `limit` → { rows, more } | null (unnoticedOnly, no table).
 * rows: [{ kind, id, title, app, at, channel, noticed, flagged, may_discard }]
 */
async function waitingDrafts(db, userId, { limit, unnoticedOnly = false }) {
  const D = drafts();
  const found = await withOrWithoutNotices(async (withNotices) => {
    const [rows] = await db.query(
      `SELECT d.id, d.grant_id, d.channel, d.subject, d.created_at${withNotices ? ', n.noticed_at, n.flagged_at' : ''}
         FROM ${D.TABLE} d ${withNotices ? noticeJoin('draft', 'd') : ''}
        WHERE ${DRAFT_WAITS}${unnoticedOnly ? ' AND n.noticed_at IS NULL' : ''}
        ORDER BY d.created_at DESC, d.id DESC LIMIT ?`, withNotices ? [userId, userId, limit + 1] : [userId, limit + 1]);
    return rows;
  }, unnoticedOnly);
  if (found === null) return null;
  const names = new Map();   // grant id → the filing app's name, asked once per connection
  const rows = [];
  for (const r of found.slice(0, limit)) {
    const grantId = Number(r.grant_id);
    if (!names.has(grantId)) names.set(grantId, await D.clientNameOf(db, grantId));
    rows.push({
      kind: 'draft', id: Number(r.id), title: r.channel === 'email' && r.subject != null && String(r.subject) !== '' ? String(r.subject) : TEXT_TITLE,
      app: names.get(grantId), at: r.created_at, channel: String(r.channel),
      noticed: r.noticed_at != null, flagged: r.flagged_at != null, may_discard: true,
    });
  }
  return { rows, more: found.length > limit };
}

const timeOf = (v) => (v instanceof Date ? v.getTime() : Date.parse(String(v))) || 0;

/**
 * Both kinds that are switched on and there, newest first, at most `limit` → { rows, more } | null.
 * Null only for unnoticedOnly with the notice table missing.
 */
async function waiting(db, userId, { limit, unnoticedOnly = false, runnableOf }) {
  if (!isId(userId)) return { rows: [], more: false };
  const on = await kindsOn(db);
  const parts = [];
  for (const [kind, read, service] of [['snippet', waitingSnippets, snippets], ['draft', waitingDrafts, drafts]]) {
    if (!on[kind]) continue;
    try {
      const part = await read(db, userId, { limit, unnoticedOnly, runnableOf });
      if (part === null) return null;
      parts.push(part);
    } catch (e) {
      if (!service().tableMissing(e)) throw e;   // the kind's own table is not there: it contributes nothing
    }
  }
  const all = parts.flatMap((p) => p.rows).sort((a, b) => timeOf(b.at) - timeOf(a.at) || (a.kind === b.kind ? b.id - a.id : a.kind < b.kind ? -1 : 1));
  return { rows: all.slice(0, limit), more: all.length > limit || parts.some((p) => p.more) };
}

const iso = (v) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));

/**
 * The list → { items, more }. `reviewStatusOf(state)` turns a snippet's review columns into the one word its own
 * view shows (the route hands over routes/api.codeBox.js shownReview's status); a snippet has none while Casey's
 * read is off or its columns are not there.
 * `runnableOf(o)` answers, for openFor's answer `o`, whether the snippet's own view calls it runnable.
 * items: [{ kind, id, title, app, filed_at, channel, review_status, runnable, noticed, flagged, may_discard }]
 * (`runnable` is true or false for a snippet, null for a draft.)
 */
async function list(db, userId, { reviewStatusOf, runnableOf } = {}) {
  const got = await waiting(db, userId, { limit: LIST_MAX, runnableOf });
  const ids = got.rows.filter((r) => r.kind === 'snippet').map((r) => r.id);
  const review = new Map();
  if (ids.length && typeof reviewStatusOf === 'function' && await require('../lib/snippetReview').enabled(db)) {   // lazy require (convention)
    try {
      const [rows] = await db.query(`SELECT id, review_status, review_json, reviewed_at FROM ${snippets().TABLE} WHERE id IN (?)`, [ids]);
      for (const r of rows) review.set(Number(r.id), reviewStatusOf(r));
    } catch (e) {
      if (!snippets().reviewColumnsMissing(e)) throw e;
    }
  }
  return {
    items: got.rows.map((r) => ({
      kind: r.kind, id: r.id, title: r.title, app: r.app, filed_at: iso(r.at),
      channel: r.kind === 'draft' ? r.channel : null,
      review_status: r.kind === 'snippet' ? (review.get(r.id) || null) : null,
      runnable: r.kind === 'snippet' ? r.runnable : null,
      noticed: r.noticed, flagged: r.flagged, may_discard: r.may_discard,
    })),
    more: got.more,
  };
}

/**
 * What is waiting and was never noticed → { count, items: [{ kind, id, title, app }], more }. No notice table: nothing.
 * A snippet that is not runnable (runnableOf, as for list) is never in it.
 */
async function fresh(db, userId, { runnableOf } = {}) {
  const got = await waiting(db, userId, { limit: NEW_MAX, unnoticedOnly: true, runnableOf });
  if (got === null) return { count: 0, items: [], more: false };
  const items = got.rows.map((r) => ({ kind: r.kind, id: r.id, title: r.title, app: r.app }));
  return { count: items.length, items, more: got.more };
}

/**
 * ONE item, if it is waiting for `userId` NOW → { kind, id, grantId, rowUserId, mayDiscard[, app] } | null.
 * Null is every "no": the kind switched off or its table not there, no such item, another person's, a snippet
 * that does not open for this person, one withdrawn, a draft sent or discarded.
 */
async function waitingItem(db, userId, kind, id) {
  if (!isId(userId) || !isKind(kind) || !isId(id)) return null;
  const service = kind === 'snippet' ? snippets() : drafts();
  try {
    if (!(await service.enabled(db))) return null;
    if (kind === 'snippet') {
      const o = await service.openFor(db, id, userId, { columns: service.LIST_COLUMNS });
      if (!o || o.row.withdrawn_at != null) return null;
      return {
        kind, id, grantId: Number(o.row.grant_id), rowUserId: Number(o.row.user_id), mayDiscard: o.as === 'owner' || o.as === 'approver',
        app: o.row.client_name == null ? null : String(o.row.client_name),
      };
    }
    const [[row]] = await db.query(`SELECT d.id, d.grant_id FROM ${service.TABLE} d WHERE d.id = ? AND ${DRAFT_WAITS} LIMIT 1`, [id, userId]);
    return row ? { kind, id, grantId: Number(row.grant_id), rowUserId: userId, mayDiscard: true } : null;
  } catch (e) {
    if (service.tableMissing(e)) return null;
    throw e;
  }
}

/**
 * Is `items` a list this file takes: 1 to NOTICED_MAX of { kind, id }, each kind one of KINDS as text and each id a
 * whole number above zero given as a number. A JSON body can make it anything, so each test is on the type first.
 */
function validItems(items) {
  return Array.isArray(items) && items.length >= 1 && items.length <= NOTICED_MAX
    && items.every((x) => x !== null && typeof x === 'object' && !Array.isArray(x) && isKind(x.kind) && isId(x.id));
}

/**
 * Write noticed_at for every one of `items` that is waiting for `userId` now → how many were (each of them is
 * noticed afterwards; one noticed before keeps its first time). Anything else in the list is skipped. `items`
 * passes validItems, or this throws before any statement. No notice table: 0.
 */
async function markNoticed(db, userId, items) {
  if (!isId(userId)) return 0;
  if (!validItems(items)) throw new Error(`${TABLE}: the items are not a list of { kind, id }`);
  const seen = new Set();
  const rows = [];
  for (const { kind, id } of items) {
    const k = `${kind}:${id}`;
    if (seen.has(k)) continue;
    seen.add(k);
    if (await waitingItem(db, userId, kind, id)) rows.push([userId, kind, id]);
  }
  if (!rows.length) return 0;
  try {
    await db.query(
      `INSERT INTO ${TABLE} (user_id, kind, item_id, noticed_at, created_at) VALUES ${rows.map(() => '(?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())').join(', ')}
       ON DUPLICATE KEY UPDATE noticed_at = COALESCE(noticed_at, UTC_TIMESTAMP())`, rows.flat());
  } catch (e) {
    if (tableMissing(e)) return 0;
    throw e;
  }
  return rows.length;
}

// Thrown inside the flag's transaction to undo it: the item stopped waiting between the look and the write.
const GONE = Symbol('ai-inbox: no longer waiting');

/**
 * Flag ONE item for `userId`, once, and discard it where this person may →
 *   null                       not waiting for this person now and not flagged by them, or flagged by them and alerted
 *   { kind, id, grantId, app, dismissed, reason, sendStarts, sendStartedAt, repeated: false }
 *                              flagged by THIS call (the caller alerts IT, then markAlerted). For a draft, sendStarts /
 *                              sendStartedAt are the discard's own answer: sends started from it before the flag.
 *   { …the same keys…, repeated: true }
 *                              flagged by this person BEFORE, and the alert of that flag was never recorded as raised
 *                              (unalerted, below): nothing is written; the caller looks for the stored alert and raises it if it is not there.
 * One transaction: the notice row is made if it is not there, ONE conditional UPDATE sets flagged_at and the
 * reason only while flagged_at is NULL (so of two calls at once one writes; the other waits for it and then
 * matches no row), and the item's own discard runs on the same connection. A draft that was sent meanwhile is not
 * discarded: the flag is undone with it and the answer is null. Throws NOT_SET_UP without the notice table.
 * `kind`, `id` and `reason` are types this function names before any statement.
 */
async function flag(db, userId, { kind, id, reason }) {
  if (!isId(userId) || !isKind(kind) || !isId(id)) return null;
  if (!isReason(reason)) throw new Error(`${TABLE}: not a reason`);
  const item = await waitingItem(db, userId, kind, id);
  if (!item) return unalerted(db, userId, kind, id);
  const { withTransaction } = require('../lib/withTransaction');   // lazy require (convention)
  let done;
  try {
    // A pure-DB span: nothing outside the database happens in it, so the one retry of a dead connection is safe.
    done = await withTransaction(db, async (conn) => {
      await conn.query(`INSERT INTO ${TABLE} (user_id, kind, item_id, created_at) VALUES (?, ?, ?, UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE item_id = item_id`, [userId, kind, id]);
      const [r] = await conn.query(
        `UPDATE ${TABLE} SET flagged_at = UTC_TIMESTAMP(), flag_reason = ?, noticed_at = COALESCE(noticed_at, UTC_TIMESTAMP())
          WHERE user_id = ? AND kind = ? AND item_id = ? AND flagged_at IS NULL`, [reason, userId, kind, id]);
      if (!r || r.affectedRows !== 1) return null;                       // flagged before, by this person
      if (!item.mayDiscard) return { dismissed: false };
      if (kind === 'snippet') {
        if (!(await snippets().withdrawOwned(conn, { id, userId: item.rowUserId }))) throw GONE;
        return { dismissed: true };
      }
      const end = await drafts().discardOwned(conn, { id, userId });
      if (!end || end.discarded_at == null) throw GONE;                  // sent meanwhile: not discarded, so not flagged
      return { dismissed: true, sendStarts: end.send_starts, sendStartedAt: end.send_started_at };
    });
  } catch (e) {
    if (e === GONE) return null;
    if (tableMissing(e)) throw notSetUp();
    throw e;
  }
  if (!done) return unalerted(db, userId, kind, id);                     // flagged before, by this person
  // The app's name, for the alert: the snapshot on a snippet's row (read with it), the connection's app for a draft.
  let app = kind === 'snippet' ? item.app : null;
  if (kind === 'draft') {
    try { app = await drafts().clientNameOf(db, item.grantId); } catch (_) { /* the flag is written; the alert goes without the name */ }
  }
  return {
    kind, id, grantId: item.grantId, app, dismissed: done.dismissed, reason,
    sendStarts: kind === 'draft' ? Number(done.sendStarts) : null, sendStartedAt: kind === 'draft' ? (done.sendStartedAt == null ? null : done.sendStartedAt) : null,
    repeated: false,
  };
}

/**
 * A flag of `userId`'s own whose alert was never recorded as raised → what the alert needs, `repeated: true` — or
 * null. The kind's setting is asked first: switched off, nothing is a repeat. Then it is keyed on THIS person's
 * notice row alone (their id, flagged, alerted_at NULL) — the only guard there is — so it answers the same whether
 * or not the item still waits (their own flag usually discarded it) and never for anybody else: a caller with no
 * such row of their own gets null, exactly as when the item does not exist. Writes nothing.
 * `dismissed` is how the item stands for this person NOW: a draft's own row (theirs by user_id); a snippet as
 * openFor answers for them now — true withdrawn, false open, and NULL when it no longer opens for them (the list
 * they were on changed, the approver changed). For such a snippet only the connection's id and the app's name are
 * read by the snippet's id, for the alert's text; nothing of that read is in what the caller is told.
 */
async function unalerted(db, userId, kind, id) {
  const service = kind === 'snippet' ? snippets() : drafts();
  let n;
  try {
    if (!(await service.enabled(db))) return null;
    [[n]] = await db.query(`SELECT flag_reason FROM ${TABLE} WHERE user_id = ? AND kind = ? AND item_id = ? AND flagged_at IS NOT NULL AND alerted_at IS NULL LIMIT 1`, [userId, kind, id]);
  } catch (e) {
    if (tableMissing(e) || service.tableMissing(e)) return null;
    throw e;
  }
  if (!n) return null;
  const reason = isReason(n.flag_reason) ? n.flag_reason : 'other';
  try {
    if (kind === 'snippet') {
      const o = await service.openFor(db, id, userId, { columns: service.LIST_COLUMNS });
      if (o) {
        return {
          kind, id, grantId: Number(o.row.grant_id), app: o.row.client_name == null ? null : String(o.row.client_name), dismissed: o.row.withdrawn_at != null, reason,
          sendStarts: null, sendStartedAt: null, repeated: true,
        };
      }
      const [[s]] = await db.query(`SELECT grant_id, client_name FROM ${service.TABLE} WHERE id = ? LIMIT 1`, [id]);
      return {
        kind, id, grantId: s ? Number(s.grant_id) : null, app: s && s.client_name != null ? String(s.client_name) : null, dismissed: null, reason,
        sendStarts: null, sendStartedAt: null, repeated: true,
      };
    }
    const [[d]] = await db.query(`SELECT id, grant_id, send_started_at, send_starts, discarded_at FROM ${service.TABLE} WHERE id = ? AND user_id = ? LIMIT 1`, [id, userId]);
    if (!d) return null;
    let app = null;
    try { app = await service.clientNameOf(db, Number(d.grant_id)); } catch (_) { /* the alert goes without the name */ }
    return {
      kind, id, grantId: Number(d.grant_id), app, dismissed: d.discarded_at != null, reason,
      sendStarts: Number(d.send_starts), sendStartedAt: d.send_started_at == null ? null : d.send_started_at, repeated: true,
    };
  } catch (e) {
    if (service.tableMissing(e)) return null;
    throw e;
  }
}

// The one statement that writes alerted_at. It names the person, the kind and the item, and only a flagged row.
const ALERT_ROW = 'WHERE user_id = ? AND kind = ? AND item_id = ? AND flagged_at IS NOT NULL';
const alertArgs = (userId, kind, id) => (isId(userId) && isKind(kind) && isId(id) ? [userId, kind, id] : null);

/** The alert of this person's flag was SEEN stored: record it, once (the first time is kept). → was a row touched */
async function markAlerted(db, userId, kind, id) {
  const args = alertArgs(userId, kind, id);
  if (!args) return false;
  const [r] = await db.query(`UPDATE ${TABLE} SET alerted_at = COALESCE(alerted_at, UTC_TIMESTAMP()) ${ALERT_ROW}`, args);
  return !!(r && r.affectedRows);
}

/**
 * Is the alert with this dedup key STORED (a row of system_alerts) → true | false. lib/alerting's `alert` answers
 * the same whether or not its row was written, so "the alert was raised" is asked of the table, never of the call.
 * The key is text before the statement. Throws what the statement throws: the caller takes that as not stored.
 */
async function alertStored(db, key) {
  if (typeof key !== 'string' || key === '') return false;
  const [rows] = await db.query('SELECT 1 AS found FROM system_alerts WHERE dedup_key = ? LIMIT 1', [key]);
  return Array.isArray(rows) && rows.length > 0;
}

module.exports = {
  TABLE, KINDS, REASONS, LIST_MAX, NEW_MAX, NOTICED_MAX, SCAN_FACTOR, TEXT_TITLE, NOT_SET_UP, DRAFT_WAITS,
  tableMissing, kindsOn, waiting, list, fresh, waitingItem, validItems, markNoticed, flag, unalerted, markAlerted, alertStored,
};
