// services/followupExpiryService.js
//
/**
 * Follow-ups T5 part 2 — EXPIRY: an unknown caller who left no message, and has not called
 * again for N days, is closed into the Dropped view (ref/FOLLOWUPS_DESIGN.md §13 T5).
 *
 * WHERE IT RUNS. Stage three of every followup_sweep tick, after triage, under the same tick
 * lock (one writer of followup_items), never in the backfill and only on a tick whose rounds
 * caught up — the sweep's own rule for triage (services/followupSweepService.js runSweep).
 *
 * WHAT CLOSES — every one of these, read at the moment of the write:
 *   state 'open' (a snoozed item is a person's choice);
 *   a phone: party with no contact_id, category 'unknown';
 *   its latest verdict event (triaged / dismissed / no_reply_needed) is a 'triaged' whose
 *     detail.kept is a group marker (followupListService.GROUP_MARKERS: bare_call, no_message)
 *     AND whose detail.hash is the item's triage_hash AND that is FRESH by the read model's own
 *     test (not older than last_inbound_at, no inbound / reopened / person event after it —
 *     followupListService FOLD_BREAKERS) — exactly the folded group;
 *   the facts hash as it stands now (triage's loadContext, facts pass, no text) equals that
 *     triage_hash: nothing happened since the verdict (a recording the media sweep discovers after
 *     the fold is a new fact, so such a fold never expires before triage reads it again);
 *   no triage_failed event after the fold (a re-send that failed is a question still open);
 *   FOLDED for at least N days, not merely old (followup_unknown_expire_days: absent or blank
 *     = 7, '0' = off, 1–90): the later of last_inbound_at and the fold's start — the `at` of the
 *     earliest folding verdict (a 'triaged' event whose kept is a group marker) after the item's
 *     last verdict that was not one — is at least N days ago. So nothing expires on the tick it
 *     folds (a Quo call held 'unread' for its 7-day voicemail check folds, then waits N days),
 *     and a fold interrupted by any other verdict starts again;
 *   no event on the item by a person (actor user:<id>) or a digest button (actor cta);
 *   the party is not restored (triage's own lookup: a restored party is never expired);
 *   what the hash does not carry (review M1, L1): no voicemail of the number near its calls in
 *     any state but none, read or not (loadContext `elsewhere` — a settled one is no fact, and an
 *     RC voicemail's transcript is no ref), no recording still to be read (`unread`), no row inside
 *     F1's commit lag (`young`).
 * The fold's start also restarts at the latest FOLD_BREAKERS event (review L4: an inbound event
 * for a late-attached older call leaves last_inbound_at alone, and a re-fold after it starts anew).
 * Any doubt keeps the item open: a bad setting stops the stage (nothing expires), says so in the
 * tick result, and the sweep raises one warning a day naming the key; a facts read that fails
 * throws (the tick's catch, graded alert). A failure part-way leaves the closes before it committed
 * (one transaction each): the thrown error carries expiredBefore / expiredIds and the alert says so.
 *
 * THE WRITE. One UPDATE per item that re-states the open / last_inbound_at / triage_hash /
 * no-person / no-newer-verdict / fresh-fold / no-triage_failed conditions in its WHERE (never read-then-write), state 'dismissed',
 * close_reason 'expired', closed_by NULL, closed_at now; and in the same transaction one
 * followup_events row 'expired', actor system, detail {days, kept, last_inbound_at, folded_at}. An UPDATE that matches nothing
 * (a click or an inbound in between) is 'raced' and the item stays open. A span that loses a
 * lock re-runs once, then counts as raced.
 *
 * WHAT IT IS AFTERWARDS. state 'dismissed' puts it in every dropped-set reader unchanged:
 * the page's Dropped view, Restore (whose 'restored' event then keeps the party from expiring
 * again), closedMessage. --retriage never re-opens it (its latest event is 'expired'). A new
 * call from the number opens a fresh item (open_uniq is NULL on a closed row).
 *
 * BOUNDS. At most limits.perTick items a tick (the first run's backlog spreads over ticks); no
 * alert for an expiry — the counts are in the tick result and the job log line.
 */
'use strict';

const { firmTz } = require('../lib/firmTime');

const KEY = 'followup_unknown_expire_days';
const DEFAULT_DAYS = 7;
const limits = { perTick: 25, scan: 200 };
const LOCK_LOST = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);
const PERSON_EVENT = "(e.actor LIKE 'user:%' OR e.actor = 'cta')";
const VERDICTS = "('triaged', 'dismissed', 'no_reply_needed')";
const KEPT = (alias) => `JSON_UNQUOTE(JSON_EXTRACT(${alias}.detail, '$.kept'))`;

/** The days, or a problem. → { days, problem } — days 0 = off. */
async function readDays(db) {
  const { getSettings } = require('./settingsService'); // lazy require (convention)
  const raw = await getSettings(db, [KEY]);
  const v = raw[KEY] == null ? '' : String(raw[KEY]).trim();
  if (v === '') return { days: DEFAULT_DAYS, problem: null };
  if (/^\d{1,2}$/.test(v) && Number(v) <= 90) return { days: Number(v), problem: null };
  return { days: 0, problem: `${KEY} = ${JSON.stringify(v.slice(0, 20))} is not a whole number 0–90` };
}

/**
 * The items that may expire now, oldest first, with the verdict that folded them.
 * → [{ item, kept }] (at most limits.perTick).
 */
async function candidates(db, { now, days }) {
  const triage = require('./followupTriageService'); // lazy require (convention)
  const { GROUP_MARKERS, FOLD_BREAKERS } = require('./followupListService'); // lazy require (convention)
  const before = new Date(now.getTime() - days * 86400 * 1000);
  // The verdict test is in the SQL, so the scan bound counts folded items only (unfolded old
  // unknown items can never crowd them out).
  const markers = [...GROUP_MARKERS];
  // folded_at: the earliest folding verdict after BOTH the last verdict that did not fold and the last
  // FOLD_BREAKERS event (an inbound / reopened event — a late-attached older call — restarts the run).
  const [rows] = await db.query(
    `SELECT x.* FROM (
       SELECT i.*, ${KEPT('v')} AS verdict_kept, v.id AS verdict_id,
              (SELECT MIN(f.at) FROM followup_events f
                WHERE f.item_id = i.id AND f.action = 'triaged' AND ${KEPT('f')} IN (?)
                  AND f.id > GREATEST(
                        COALESCE((SELECT MAX(n.id) FROM followup_events n WHERE n.item_id = i.id AND n.action IN ${VERDICTS}
                                    AND NOT (n.action = 'triaged' AND COALESCE(${KEPT('n')}, '') IN (?))), 0),
                        COALESCE((SELECT MAX(n.id) FROM followup_events n WHERE n.item_id = i.id AND ${FOLD_BREAKERS}), 0))) AS folded_at
         FROM followup_items i
         JOIN followup_events v ON v.id = (SELECT e.id FROM followup_events e WHERE e.item_id = i.id
                                            AND e.action IN ${VERDICTS} ORDER BY e.id DESC LIMIT 1)
        WHERE i.state = 'open' AND i.party_key LIKE 'phone:%' AND i.contact_id IS NULL AND i.category = 'unknown'
          AND i.triage_hash IS NOT NULL AND i.last_inbound_at IS NOT NULL AND i.last_inbound_at <= ?
          AND v.action = 'triaged' AND ${KEPT('v')} IN (?)
          AND JSON_UNQUOTE(JSON_EXTRACT(v.detail, '$.hash')) = i.triage_hash
          AND v.at >= i.last_inbound_at
          AND NOT EXISTS (SELECT 1 FROM followup_events n WHERE n.item_id = i.id AND n.id > v.id AND ${FOLD_BREAKERS})
          AND NOT EXISTS (SELECT 1 FROM followup_events n WHERE n.item_id = i.id AND n.id > v.id AND n.action = 'triage_failed')
          AND NOT EXISTS (SELECT 1 FROM followup_events e WHERE e.item_id = i.id AND ${PERSON_EVENT})
     ) x WHERE x.folded_at IS NOT NULL AND x.folded_at <= ?
      ORDER BY GREATEST(x.last_inbound_at, x.folded_at), x.id LIMIT ?`, [markers, markers, before, markers, before, limits.scan]);
  if (!rows.length) return [];
  const folded = rows.map((it) => ({ item: it, kept: String(it.verdict_kept) }));
  // Nothing happened since the verdict: the facts hash now is the one the verdict was made on. And
  // what the hash does not carry (review M1, L1): no voicemail of the number near its calls — read or
  // not (a settled RC voicemail is no fact and no ref: phone_event_id NULL) — no recording still to be
  // read, and no row inside F1's commit lag (an inbound the sweep has not applied yet).
  const ctx = await triage.loadContext(db, folded.map((f) => f.item), { now, text: false });
  const restored = await triage.loadRestored(db);
  return folded.filter((f) => {
    const c = ctx.get(f.item.id);
    return c && c.hash === f.item.triage_hash && !triage.isRestored(restored, c)
      && !c.young && !(c.elsewhere || []).length && !(c.unread || []).length;
  }).slice(0, limits.perTick);
}

/** One item: the guarded UPDATE + its event, one transaction. → true | false (raced). */
async function expireOne(db, { item, kept }, days) {
  const { withTransaction } = require('../lib/withTransaction'); // lazy require (convention)
  const { FOLD_BREAKERS } = require('./followupListService'); // lazy require (convention)
  const span = () => withTransaction(db, async (conn) => {
    const [u] = await conn.query(
      `UPDATE followup_items
          SET state = 'dismissed', closed_at = UTC_TIMESTAMP(), closed_by = NULL, close_reason = 'expired', snooze_until = NULL
        WHERE id = ? AND state = 'open' AND last_inbound_at <=> ? AND triage_hash <=> ?
          AND NOT EXISTS (SELECT 1 FROM followup_events e WHERE e.item_id = followup_items.id AND ${PERSON_EVENT})
          AND NOT EXISTS (SELECT 1 FROM followup_events e WHERE e.item_id = followup_items.id AND e.action IN ${VERDICTS} AND e.id > ?)
          AND NOT EXISTS (SELECT 1 FROM followup_events n WHERE n.item_id = followup_items.id AND n.id > ? AND ${FOLD_BREAKERS})
          AND NOT EXISTS (SELECT 1 FROM followup_events n WHERE n.item_id = followup_items.id AND n.id > ? AND n.action = 'triage_failed')`,
      [item.id, item.last_inbound_at, item.triage_hash, item.verdict_id, item.verdict_id, item.verdict_id]);
    if (u.affectedRows !== 1) return false;
    const iso = (d) => (d instanceof Date ? d.toISOString() : String(d));
    await conn.query("INSERT INTO followup_events (item_id, actor, action, detail) VALUES (?, 'system', 'expired', ?)",
      [item.id, JSON.stringify({ days, kept, last_inbound_at: iso(item.last_inbound_at), folded_at: iso(item.folded_at) })]);
    return true;
  }, { retries: 0 });
  try {
    return await span();
  } catch (e) {
    if (!LOCK_LOST.has(e && e.code)) throw e;
    try { return await span(); } catch (e2) { if (LOCK_LOST.has(e2 && e2.code)) return false; throw e2; }
  }
}

/** The stage. → { days, considered, expired, raced, ids, stop? }. opts.now (tests). */
async function runExpiry(db, opts = {}) {
  const now = opts.now || new Date();
  const { days, problem } = await readDays(db);
  const out = { days, considered: 0, expired: 0, raced: 0, ids: [] };
  if (problem) return { ...out, stop: 'config', problem };
  if (days === 0) return { ...out, stop: 'off' };
  const list = await candidates(db, { now, days });
  out.considered = list.length;
  try {
    for (const c of list) {
      if (await expireOne(db, c, days)) { out.expired++; out.ids.push(c.item.id); } else out.raced++;
    }
  } catch (e) {
    // the closes before the failure are committed (one transaction each): the caller's alert says how many
    if (e && typeof e === 'object') { e.expiredBefore = out.expired; e.expiredIds = [...out.ids]; }
    throw e;
  }
  return out;
}

const CRASH_GROUP = 'followup_expiry_error';
/** A stage crash's severity (the CLAUDE.md convention): transient AND the first of the firm-local day → warning, else error. */
async function crashGrade(db, err, now = new Date()) {
  const triage = require('./followupTriageService'); // lazy require (convention)
  const { DateTime } = require('luxon');
  const tz = firmTz();
  const local = DateTime.fromJSDate(now, { zone: 'utc' }).setZone(tz);
  const day = local.toISODate();
  try {
    if (!triage.isTransientCrash(err)) return { severity: 'error', day };
    const start = local.startOf('day').toUTC().toJSDate();
    const [[r]] = await db.query('SELECT 1 AS hit FROM system_alerts WHERE group_key = ? AND created_at >= ? LIMIT 1', [CRASH_GROUP, start]);
    return { severity: r ? 'error' : 'warning', day };
  } catch (_) {
    return { severity: 'error', day };
  }
}

module.exports = { runExpiry, readDays, candidates, expireOne, crashGrade, KEY, DEFAULT_DAYS, CRASH_GROUP, limits };
