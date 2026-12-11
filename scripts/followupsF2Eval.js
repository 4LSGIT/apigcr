#!/usr/bin/env node
// scripts/followupsF2Eval.js
//
/**
 * Follow-ups F2 — the triage checkpoint (ref/FOLLOWUPS_DESIGN.md §5 "Spam
 * screen": real people dropped must be zero). --reference is READ-ONLY: it
 * reads followup_items and the identities around them and prints a scorecard
 * against a hand-built reference list. --dry writes no item (only aiService's
 * own ai_calls rows); --retriage writes only with --apply.
 *
 *   node scripts/followupsF2Eval.js --reference <path>          # the scorecard
 *   node scripts/followupsF2Eval.js --retriage --since <date>    # CHECK: what a re-triage would touch
 *   node scripts/followupsF2Eval.js --retriage --since <date> --apply
 *   node scripts/followupsF2Eval.js --dry [--ids 1,2] [--limit N] [--model M]
 *   node scripts/followupsF2Eval.js --folds [--ask] [--model M]  # T5: what the no_message marker would fold
 *   node scripts/followupsF2Eval.js --silent-closes             # T5c: no-reply closes code says should have folded
 *   node scripts/followupsF2Eval.js --refold --ids 1,2 [--apply]  # T5c: put those back as folds
 *
 * --retriage (after a prompt change): for items opened on or after <date>
 * (firm-local), clears triage_hash on the OPEN ones (the next tick re-sends
 * them) and RE-OPENS the ones triage itself closed — an item is triage's
 * close only when its LATEST followup_events row is the system's dismissed /
 * no_reply_needed — unless the party has an open item or ANY later item (in
 * any state: a later item closed replied means the party was answered since)
 * under any of its identifiers (its key, its contact — also the contact that
 * now holds a phone:/email: key — and that contact's active identifiers),
 * which is reported and left alone. It never touches an item closed replied,
 * merged or by a person. Under the sweep's tick lock; CHECK by default;
 * --apply writes, then re-reads and asserts the end state.
 * --dry triages open items and PRINTS each verdict and what code would do,
 * writing nothing (aiService still records each call in ai_calls, as spend,
 * under consumer_ref followup_dry:<id>; the daily cap counts it).
 * --folds (T5) reads every OPEN item of an unknown number (category unknown,
 * a phone: party) and prints code's half of the no_message fold for each —
 * allowed, or the first reason it refuses (triage's nothingSaidWhy) — and the
 * items already folded today. READ-ONLY without --ask: no model call, nothing
 * written. With --ask it also dry-triages the items code allows (one model
 * call each, recorded in ai_calls like --dry, nothing else written) and prints
 * "would fold N of M open unknown items" — the two halves agreeing. It also
 * prints, per OLD reason (the whole transcript read, nothing dropped), how many
 * items pass with the caller-side reading and what still refuses the rest, and
 * how many recording_untranscribed refusals are older than a day.
 * --silent-closes (T5c) lists the items a verdict of the CURRENT prompt version closed
 * no_reply_needed (closed_by NULL, that close still the item's latest event) where code's own
 * nothingSaid agrees the caller left nothing — the closes T5c turns into folds — with each one's
 * category, whether the party has an open or later item, and whether its facts changed since.
 * READ-ONLY: no model call, nothing written. Ids and counts only.
 * --refold --ids … (T5c) puts listed closes back as the fold T5c would have made (open, a system
 * 'reopened' then a 'triaged' {kept: 'no_message', refold: true}): expiry's N days start then and
 * the digest follows; no model call. Every guard is read again at write time — still triage's v5
 * no-reply close (closed_by NULL, that close its latest event), category unknown, code's nothingSaid
 * still agrees and nothing unshown, facts unchanged, not a restored party, no open or later item of
 * the party. Under the sweep's tick lock; CHECK by default; --apply writes only when every id passes
 * the CHECK, one transaction per item, then re-reads the end state. Rerun-safe.
 *
 * THE REFERENCE FILE is private client data (names, numbers). It lives in the
 * gitignored local/ folder and is read from the path given; nothing from it is
 * ever written to the repo, a test, a doc or a commit message. Its shape:
 *   { window: { from_local, to_local, tz },
 *     entries: [{ who, ids: ['2485550100' | 'a@b.com', …], expect: 'open' | 'either' | 'closed',
 *                 why?, match_subject?, match_name? }] }
 * `who` is only ever printed back to the terminal it was read on.
 *
 * MATCHING. An entry matches an item when one of the entry's ids is one of the
 * item's identifiers: its party_key's own (phone:<10>, email:<addr>) or, for a
 * contact party, every phone / email the contact has (active or not). An entry
 * with no ids matches by match_name (contained in the contact's name, case
 * ignored) or match_subject (contained in the subject of a mail among the
 * item's source refs, case ignored). Only items with an inbound inside the
 * window (or later) are considered.
 *
 * OUTCOME of an entry, from its matched items (the strongest wins):
 *   open      an open or snoozed item that is not marked needs_reply = 0 —
 *             untriaged items (needs_reply NULL) count as open: the baseline;
 *   replied   closed 'replied' (someone answered outside YisraCase or as staff
 *             through it): counted as FOUND — the sweep saw the person and the
 *             firm answered, whatever the list says;
 *   manual    closed by a person (closed_by set, or close_reason 'manual');
 *   dropped   closed by triage: 'dismissed' or 'no_reply_needed' with no
 *             person behind it — for an `expect: open` entry this is a REAL
 *             PERSON DROPPED, and the checkpoint fails on any;
 *   merged    only merged losers (their winner is matched too, normally);
 *   missing   no item at all — a sweep finding, never a triage one.
 * Recall = (open + replied + manual) / expect-open entries; dropped and missing
 * are listed one per line. `expect: closed` entries left open are noise the
 * list already names. NOISE = open needs-reply items in the window that match
 * no entry, one line each (party kind, category, channels) for a human to judge.
 *
 * FOLDED (T5). An item is folded when the page puts it in the unknown-callers
 * group (followupListService.groupOf over its latest triaged event's `kept`).
 * An `expect: open` entry is FOLDED-REAL when it is found open and every open
 * item it matched is folded: nobody sees it in the main list. It must be zero,
 * or each one explained; it is listed, never a NO-GO by itself (the item is
 * open, one click away). FOLD-ALLOWED is code's half alone, before any model
 * says no_message: the open unknown-number items whose facts would let the
 * marker fold them — an upper bound, and the same count for expect: open
 * entries.
 */

'use strict';

const path = require('path');

const OPEN_STATES = new Set(['open', 'snoozed']);
const TRIAGE_CLOSES = new Set(['dismissed', 'no_reply_needed', 'expired']);   // expired: T5's system close of a folded unknown caller
const RANK = { open: 5, replied: 4, manual: 3, dropped: 2, merged: 1 };

const norm = (s) => String(s || '').trim().toLowerCase();
const digits10 = (s) => {
  const d = String(s || '').replace(/\D/g, '');
  return d.length === 11 && d.startsWith('1') ? d.slice(1) : d;
};
/** An entry id → the identifier form items carry ('2485550100' or 'a@b.com'). */
function idForm(raw) {
  const s = String(raw || '').trim();
  if (s.includes('@')) return norm(s);
  const d = digits10(s);
  return d.length === 10 ? d : null;
}

/** One item's outcome, from its row alone. */
function outcomeOf(it) {
  if (OPEN_STATES.has(it.state)) return Number(it.needs_reply) === 0 && it.needs_reply !== null ? 'dropped' : 'open';
  if (it.close_reason === 'replied') return 'replied';
  if (it.close_reason === 'merged') return 'merged';
  if (it.closed_by != null || it.close_reason === 'manual') return 'manual';
  if (TRIAGE_CLOSES.has(it.close_reason)) return 'dropped';
  return 'manual';
}

function itemMatches(entry, it) {
  const ids = (entry.ids || []).map(idForm).filter(Boolean);
  if (ids.length) return ids.some((id) => it.idents.has(id));
  if (entry.match_name) {
    const n = norm(entry.match_name);
    return (it.names || []).some((x) => norm(x).includes(n));
  }
  if (entry.match_subject) {
    const s = norm(entry.match_subject);
    return (it.subjects || []).some((x) => norm(x).includes(s));
  }
  return false;
}

/**
 * The scorecard. items: [{ id, party_key, state, close_reason, closed_by, category, needs_reply,
 * last_inbound_at: Date, channels, idents: Set<string>, names: string[], subjects: string[] }],
 * already limited to the window by the caller.
 */
function evaluate({ entries, items }) {
  const matchedItemIds = new Set();
  const rows = entries.map((e) => {
    const hits = items.filter((it) => itemMatches(e, it));
    for (const h of hits) matchedItemIds.add(h.id);
    let outcome = 'missing', item = null;
    for (const h of hits) {
      const o = outcomeOf(h);
      if (outcome === 'missing' || RANK[o] > RANK[outcome]) { outcome = o; item = h; }
    }
    return { entry: e, outcome, item, hits: hits.length };
  });
  const expOpen = rows.filter((r) => r.entry.expect === 'open');
  const found = expOpen.filter((r) => ['open', 'replied', 'manual'].includes(r.outcome));
  const noise = items.filter((it) => !matchedItemIds.has(it.id) && outcomeOf(it) === 'open');
  const openHits = (r) => items.filter((it) => itemMatches(r.entry, it) && outcomeOf(it) === 'open');
  const allOpen = (r, fn) => r.outcome === 'open' && openHits(r).every(fn);
  const isFolded = (it) => it.group === 'unknown_calls';
  const openItems = items.filter((it) => outcomeOf(it) === 'open');
  return {
    expect_open: expOpen.length,
    found: found.length,
    found_by: countBy(found, (r) => r.outcome),
    dropped_real: expOpen.filter((r) => r.outcome === 'dropped'),
    missing: expOpen.filter((r) => r.outcome === 'missing'),
    closed_left_open: rows.filter((r) => r.entry.expect === 'closed' && r.outcome === 'open'),
    noise,
    folded: openItems.filter(isFolded),
    folded_by: countBy(openItems.filter(isFolded), (it) => it.kept || '?'),
    folded_real: expOpen.filter((r) => allOpen(r, isFolded)),
    fold_allowed: openItems.filter((it) => it.fold_allowed === true),
    fold_allowed_real: expOpen.filter((r) => allOpen(r, (it) => it.fold_allowed === true || isFolded(it))),
    rows,
  };
}

function countBy(list, fn) {
  const o = {};
  for (const x of list) { const k = fn(x); o[k] = (o[k] || 0) + 1; }
  return o;
}

const kindOf = (pk) => String(pk || '').split(':')[0] || '?';

/** Lines for the terminal (the `who` names stay on this machine). */
function format(r) {
  const L = [];
  L.push(`expect:open ${r.expect_open} · found ${r.found} (${Object.entries(r.found_by).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'})`);
  L.push(`\nREAL PEOPLE DROPPED BY TRIAGE (must be zero): ${r.dropped_real.length}`);
  for (const x of r.dropped_real) L.push(`  ✗ ${x.entry.who} — item ${x.item.id} ${x.item.close_reason || x.item.state} · category ${x.item.category || '-'}`);
  L.push(`\nMISSING (no item at all — a sweep finding): ${r.missing.length}`);
  for (const x of r.missing) L.push(`  ? ${x.entry.who}${x.entry.why ? ` — ${x.entry.why}` : ''}`);
  L.push(`\nexpect:closed LEFT OPEN: ${r.closed_left_open.length}`);
  for (const x of r.closed_left_open) L.push(`  · ${x.entry.who} — item ${x.item.id} · category ${x.item.category || '-'}`);
  L.push(`\nNOISE (open, needs a reply, on no list): ${r.noise.length}`);
  const byKind = countBy(r.noise, (it) => `${kindOf(it.party_key)}/${it.category || 'untriaged'}`);
  L.push(`  by party kind / category: ${Object.entries(byKind).sort().map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);
  for (const it of r.noise) L.push(`  - item ${it.id} ${kindOf(it.party_key)} · ${it.category || 'untriaged'} · ${it.channels || '-'}${it.want ? ` · ${it.want}` : ''}`);
  L.push(`\nFOLDED into unknown callers (open): ${r.folded.length} (${Object.entries(r.folded_by).sort().map(([k, v]) => `${k} ${v}`).join(', ') || 'none'})`);
  L.push(`expect:open FOLDED (must be zero, or each explained): ${r.folded_real.length}`);
  for (const x of r.folded_real) L.push(`  ↓ ${x.entry.who} — item ${x.item.id} · kept ${x.item.kept || '-'}`);
  L.push(`FOLD-ALLOWED by code (an upper bound, before the model): ${r.fold_allowed.length} open item(s) · expect:open ${r.fold_allowed_real.length}`);
  for (const x of r.fold_allowed_real) L.push(`  ~ ${x.entry.who} — item ${x.item.id}`);
  L.push(`\nSUMMARY recall ${r.found}/${r.expect_open} · dropped-real ${r.dropped_real.length} · missing ${r.missing.length} · closed-left-open ${r.closed_left_open.length} · noise ${r.noise.length} · folded-real ${r.folded_real.length}`);
  return L;
}

// ─────────────────────────────────────────────────────────────
// Database side (read-only, except --retriage --apply)
// ─────────────────────────────────────────────────────────────

const FIRM_TZ = process.env.FIRM_TIMEZONE || 'America/Detroit';
const localStartUtc = (date, tz = FIRM_TZ) => {
  const { DateTime } = require('luxon');
  const d = DateTime.fromISO(String(date), { zone: tz });
  if (!d.isValid || !/^\d{4}-\d{2}-\d{2}$/.test(String(date))) throw new Error(`${JSON.stringify(date)} is not a date (YYYY-MM-DD)`);
  return d.startOf('day').toUTC().toJSDate();
};
const asJson = (v) => { if (v == null || typeof v !== 'string') return v; try { return JSON.parse(v); } catch (_) { return null; } };

/** Items with an inbound on or after `since` (UTC), with the identities the matcher needs. */
async function loadEvalItems(db, since) {
  const { groupOf, latestKept } = require('../services/followupListService');
  const [items] = await db.query(
    `SELECT i.id, i.party_key, i.contact_id, i.state, i.close_reason, i.closed_by, i.category, i.needs_reply, i.want, i.channels,
            i.last_inbound_at, i.opened_at, i.source_refs, i.snooze_until,
            (SELECT JSON_UNQUOTE(JSON_EXTRACT(e.detail, '$.kept')) FROM followup_events e
              WHERE e.item_id = i.id AND e.action = 'triaged' ORDER BY e.id DESC LIMIT 1) AS kept
       FROM followup_items i WHERE i.last_inbound_at >= ? ORDER BY i.id`, [since]);
  const now = new Date();
  const fresh = await latestKept(db, items.map((it) => it.id));   // the read model's own fold test
  for (const it of items) {
    if (it.kept === 'null') it.kept = null;
    it.group = groupOf(it, fresh.has(it.id) ? fresh.get(it.id) : null, now);
  }
  const cids = [...new Set(items.map((i) => i.contact_id).filter((x) => x != null))];
  const q = async (sql, ids) => (ids.length ? (await db.query(sql, [ids]))[0] : []);
  const names = await q('SELECT contact_id, contact_name, contact_fname, contact_lname FROM contacts WHERE contact_id IN (?)', cids);
  const phones = await q('SELECT contact_id, phone FROM contact_phones WHERE contact_id IN (?)', cids);
  const emails = await q('SELECT contact_id, email FROM contact_emails WHERE contact_id IN (?)', cids);
  const mailIds = [...new Set(items.flatMap((i) => (asJson(i.source_refs) || []).filter((r) => r.t === 'mail_messages').map((r) => Number(r.id))))];
  const subj = new Map((await q('SELECT id, subject FROM mail_messages WHERE id IN (?)', mailIds)).map((r) => [Number(r.id), r.subject]));
  return items.map((it) => {
    const idents = new Set();
    const pk = String(it.party_key);
    if (pk.startsWith('phone:')) idents.add(pk.slice(6));
    if (pk.startsWith('email:')) idents.add(pk.slice(6).toLowerCase());
    const cid = it.contact_id;
    const nm = [];
    if (cid != null) {
      for (const p of phones) if (p.contact_id === cid) { const d = idForm(p.phone); if (d) idents.add(d); }
      for (const e of emails) if (e.contact_id === cid && e.email) idents.add(String(e.email).trim().toLowerCase());
      for (const n of names) if (n.contact_id === cid) nm.push(n.contact_name || '', [n.contact_fname, n.contact_lname].filter(Boolean).join(' '));
    }
    const subjects = (asJson(it.source_refs) || []).filter((r) => r.t === 'mail_messages').map((r) => subj.get(Number(r.id))).filter(Boolean);
    return { ...it, idents, names: nm.filter(Boolean), subjects };
  });
}

// The party is every identifier of it (the restore lookup's expansion): an open item, or ANY later
// item, under any of them — e.g. a later contact:7 item closed replied for a phone:X now on contact 7.
async function blockers(conn, r, ids) {
  const { idents, contacts } = ids;
  const cs = contacts.size ? [...contacts] : [-1];
  const [[o]] = await conn.query(
    'SELECT MIN(id) AS id FROM followup_items WHERE open_uniq IS NOT NULL AND id <> ? AND (open_uniq IN (?) OR contact_id IN (?))', [r.id, [...idents], cs]);
  const [[l]] = await conn.query('SELECT MIN(id) AS id FROM followup_items WHERE id > ? AND (party_key IN (?) OR contact_id IN (?))', [r.id, [...idents], cs]);
  return { open_id: o.id, later_id: l.id };
}

// A triage close: closed dismissed / no_reply_needed, and the item's LATEST
// event is the system's close (a person's later action, or a reopen, makes it not).
const LATEST_EVENT_SQL = '(SELECT MAX(e2.id) FROM followup_events e2 WHERE e2.item_id = i.id)';

/** What --retriage would do / does. CHECK unless apply. Run it under the sweep's lock. */
async function retriage(db, since, { apply = false, log = console.log } = {}) {
  const { partyIdents } = require('../services/followupTriageService');
  const [[open]] = await db.query("SELECT COUNT(*) AS n FROM followup_items WHERE state = 'open' AND opened_at >= ? AND triage_hash IS NOT NULL", [since]);
  const [closed] = await db.query(
    `SELECT i.id, i.party_key, i.contact_id, e.id AS event_id
       FROM followup_items i
       JOIN followup_events e ON e.id = ${LATEST_EVENT_SQL}
      WHERE i.state IN ('done', 'dismissed') AND i.close_reason IN ('dismissed', 'no_reply_needed') AND i.opened_at >= ?
        AND e.actor = 'system' AND e.action IN ('dismissed', 'no_reply_needed')
      ORDER BY i.id`, [since]);
  const ids = await partyIdents(db, closed);
  for (const r of closed) Object.assign(r, await blockers(db, r, ids.get(r.id)));
  const why = (r) => (r.open_id != null ? `open item ${r.open_id}` : r.later_id != null ? `a later item ${r.later_id} of the same party` : null);
  const reopenOne = closed.filter((r) => !why(r));
  const blocked = closed.filter((r) => why(r));
  log(`open items with a triage hash: ${open.n} (hash cleared → re-sent next tick)`);
  log(`closed by triage: ${closed.length} — re-open ${reopenOne.length}, left closed ${blocked.length} (the party has an open or a later item)`);
  for (const b of blocked) log(`  · item ${b.id}: left closed — ${why(b)}`);
  if (!apply) return { ok: true, cleared: Number(open.n), reopened: reopenOne.length, blocked: blocked.length, applied: false };
  const { withTransaction } = require('../lib/withTransaction');
  await withTransaction(db, async (conn) => {
    await conn.query("UPDATE followup_items SET triage_hash = NULL WHERE state = 'open' AND opened_at >= ?", [since]);
    const fresh = await partyIdents(conn, reopenOne);
    for (const r of reopenOne) {
      const b = await blockers(conn, r, fresh.get(r.id));
      if (b.open_id != null || b.later_id != null) throw new Error(`item ${r.id} has an open or a later item now — nothing was written`);
      const [u] = await conn.query(
        `UPDATE followup_items i SET i.state = 'open', i.closed_at = NULL, i.close_reason = NULL, i.triage_hash = NULL
          WHERE i.id = ? AND i.state IN ('done', 'dismissed') AND i.close_reason IN ('dismissed', 'no_reply_needed')
            AND ${LATEST_EVENT_SQL} = ?`, [r.id, r.event_id]);
      if (u.affectedRows !== 1) throw new Error(`item ${r.id} changed under the run — nothing was written`);
      await conn.query("INSERT INTO followup_events (item_id, actor, action, detail) VALUES (?, 'system', 'reopened', ?)", [r.id, JSON.stringify({ by: 'retriage' })]);
    }
  }, { retries: 0 });
  const [[left]] = await db.query("SELECT COUNT(*) AS n FROM followup_items WHERE state = 'open' AND opened_at >= ? AND triage_hash IS NOT NULL", [since]);
  const ids2 = reopenOne.map((r) => r.id);
  const [back] = ids2.length ? await db.query("SELECT id FROM followup_items WHERE id IN (?) AND state = 'open' AND triage_hash IS NULL", [ids2]) : [[]];
  if (Number(left.n) !== 0 || back.length !== ids2.length) throw new Error(`end state wrong: ${left.n} open items still hashed, ${back.length} of ${ids2.length} re-opened`);
  return { ok: true, cleared: Number(open.n), reopened: ids2.length, blocked: blocked.length, applied: true };
}

/**
 * T5: code's half of the no_message fold for every OPEN item of an unknown number (category
 * unknown, a phone: party) — triage's own loadContext, so the same reasons in the same order.
 * Read-only. → [{ id, veto (null = code allows), bare_call, kept, group }], by id.
 */
async function foldChecks(db, { now = new Date(), ids } = {}) {
  const { loadContext } = require('../services/followupTriageService');
  const { groupOf, latestKept } = require('../services/followupListService');
  const [items] = await db.query(
    `SELECT i.*, (SELECT JSON_UNQUOTE(JSON_EXTRACT(e.detail, '$.kept')) FROM followup_events e
                   WHERE e.item_id = i.id AND e.action = 'triaged' ORDER BY e.id DESC LIMIT 1) AS kept
       FROM followup_items i
      WHERE i.state = 'open' AND i.category = 'unknown' AND i.party_key LIKE 'phone:%'${ids ? ' AND i.id IN (?)' : ''}
      ORDER BY i.id`, ids ? [ids] : []);
  if (!items.length) return [];
  const fresh = await latestKept(db, items.map((it) => it.id));   // the read model's own fold test
  const out = [];
  for (let k = 0; k < items.length; k += 25) {             // the render pass reads text: in slices, never all at once
    const part = items.slice(k, k + 25);
    const ctx = await loadContext(db, part, { now, text: true, rawVeto: true });
    for (const it of part) {
      const c = ctx.get(it.id);
      const kept = it.kept === 'null' ? null : it.kept;
      out.push({ id: it.id, veto: c.foldVeto, raw_veto: c.foldVetoRaw, call: c.foldCall, bare_call: !!c.bareCall, kept, group: groupOf(it, fresh.has(it.id) ? fresh.get(it.id) : null, now),
        unheard: c.unheard, elsewhere: c.elsewhere.length, lost: (c.elsewhereClose || []).length, close_hold: c.unseen || null });
    }
  }
  // When the call that refused was logged (processed_at, UTC): how old an untranscribed recording is.
  const calls = [...new Set(out.filter((c) => c.call != null).map((c) => c.call))];
  const at = new Map(calls.length ? (await db.query('SELECT id, processed_at FROM phone_event_log WHERE id IN (?)', [calls]))[0]
    .map((r) => [Number(r.id), r.processed_at]) : []);
  for (const c of out) c.call_at = c.call != null ? (at.get(c.call) || null) : null;
  return out;
}

/**
 * T5c (b): the items a CURRENT-prompt verdict closed no_reply_needed although code's own facts say
 * the caller left nothing (nothingSaid agrees: foldVeto null) — the closes T5c now turns into folds.
 * An item is one when it is closed done / no_reply_needed with closed_by NULL and its LATEST event is
 * the system's no_reply_needed carrying this prompt version (a person's later act, a reopen or a
 * restore makes it not); then triage's own loadContext decides, the same reasons in the same order.
 * Read-only. → { found: [{ id, category, hash_same, open_id, later_id }], refused: [{ id, why }], scanned }.
 * hash_same: the facts hash now equals triage_hash (false → a re-fold would be re-sent next tick).
 */
async function silentCloses(db, { now = new Date(), ids } = {}) {
  const { loadContext, partyIdents, loadRestored, isRestored } = require('../services/followupTriageService');
  const version = require('../lib/aiPrompts/followupTriage').version;
  const restored = await loadRestored(db);
  const [items] = await db.query(
    `SELECT i.*, e.id AS event_id
       FROM followup_items i
       JOIN followup_events e ON e.id = ${LATEST_EVENT_SQL}
      WHERE i.state = 'done' AND i.close_reason = 'no_reply_needed' AND i.closed_by IS NULL
        AND e.actor = 'system' AND e.action = 'no_reply_needed'
        AND JSON_UNQUOTE(JSON_EXTRACT(e.detail, '$.prompt_version')) = ?${ids ? ' AND i.id IN (?)' : ''}
      ORDER BY i.id`, ids ? [version, ids] : [version]);
  const found = [];
  const refused = [];
  for (let k = 0; k < items.length; k += 25) {             // the render pass reads text: in slices
    const part = items.slice(k, k + 25);
    const ctx = await loadContext(db, part, { now, text: true });
    for (const it of part) {
      const c = ctx.get(it.id);
      if (c.foldVeto !== null) { refused.push({ id: it.id, why: c.foldVeto }); continue; }
      found.push({ id: it.id, category: it.category, hash_same: c.hash === it.triage_hash, restored: isRestored(restored, c), event_id: it.event_id, party_key: it.party_key, contact_id: it.contact_id });
    }
  }
  const pids = found.length ? await partyIdents(db, found) : new Map();
  for (const f of found) Object.assign(f, await blockers(db, f, pids.get(f.id)));
  return { scanned: items.length, found: found.map(({ id, category, hash_same, restored: rs, open_id, later_id }) => ({ id, category, hash_same, restored: rs, open_id, later_id })), refused, version };
}

/**
 * T5c (b): one item's re-fold check, every guard read NOW (in the write's transaction when conn is
 * one). → { ok, item, verdict } | { done: true } (already re-folded: a rerun) | { why }.
 */
async function refoldState(db, id, { now, version }) {
  const { loadContext, partyIdents, loadRestored, isRestored } = require('../services/followupTriageService');
  const [[it]] = await db.query(
    `SELECT i.*, e.id AS event_id, e.actor AS ev_actor, e.action AS ev_action, e.detail AS ev_detail
       FROM followup_items i LEFT JOIN followup_events e ON e.id = ${LATEST_EVENT_SQL} WHERE i.id = ?`, [id]);
  if (!it) return { why: 'no such item' };
  const d = asJson(it.ev_detail) || {};
  if (it.state === 'open' && it.ev_actor === 'system' && it.ev_action === 'triaged' && d.refold === true) return { done: true };
  if (it.state !== 'done' || it.close_reason !== 'no_reply_needed') return { why: `not a no-reply close (${it.state} / ${it.close_reason || '-'})` };
  if (it.closed_by != null) return { why: 'closed by a person' };
  if (it.ev_actor !== 'system' || it.ev_action !== 'no_reply_needed') return { why: 'its latest event is not triage\'s close' };
  if (d.prompt_version !== version) return { why: `closed under prompt ${d.prompt_version || 'unknown'}, not ${version}` };
  if (it.category !== 'unknown') return { why: `category ${it.category || 'none'}` };
  const c = (await loadContext(db, [it], { now, text: true })).get(id);
  if (c.foldVeto !== null) return { why: `code refuses the fold now: ${c.foldVeto}` };
  if (c.unseen != null) return { why: `the model was not shown everything: ${c.unseen}` };
  if (c.hash !== it.triage_hash) return { why: 'its facts changed since the verdict' };
  if (isRestored(await loadRestored(db), c)) return { why: 'a restored party' };
  const b = await blockers(db, it, (await partyIdents(db, [it])).get(id));
  if (b.open_id != null) return { why: `the party has open item ${b.open_id}` };
  if (b.later_id != null) return { why: `the party has a later item ${b.later_id}` };
  return { ok: true, item: it, verdict: d.verdict || null };
}

/**
 * T5c (b): --refold. Puts a pre-T5c no-reply close back as the fold T5c would have made: state
 * open, then a system 'reopened' {by:'refold'} and a system 'triaged' {verdict, hash: triage_hash,
 * kept:'no_message', refold:true, prompt_version, closed_event} — a FRESH fold (the reopened event
 * comes first, so it breaks nothing), so the read model folds it and expiry counts its N days from
 * the re-fold; no model call, nothing re-sent (the hash is unchanged). Not a person's Restore.
 * CHECK unless apply; apply only when every id passes the CHECK (or is re-folded already), then one
 * transaction per item re-reading every guard; afterwards the end state is re-read and asserted.
 * Run it under the sweep's tick lock. Rerun-safe: a re-folded item reads `done`.
 */
async function refold(db, idsIn, { apply = false, now = new Date(), log = console.log } = {}) {
  const ids = [...new Set(idsIn)];
  const version = require('../lib/aiPrompts/followupTriage').version;
  const checked = [];
  for (const id of ids) checked.push({ id, ...(await refoldState(db, id, { now, version })) });
  const ready = checked.filter((r) => r.ok).map((r) => r.id);
  const done = checked.filter((r) => r.done).map((r) => r.id);
  const refused = checked.filter((r) => r.why).map((r) => ({ id: r.id, why: r.why }));
  await log(`asked ${ids.length}: re-fold ${ready.length}${ready.length ? ` (${ready.join(', ')})` : ''} · re-folded already ${done.length}${done.length ? ` (${done.join(', ')})` : ''} · refused ${refused.length}`);
  for (const r of refused) log(`  · item ${r.id}: refused — ${r.why}`);
  const out = { ready, done, refused, written: [], raced: [], failed: null, not_written: [], applied: false };
  if (!apply || refused.length || !ready.length) return out;
  const { withTransaction } = require('../lib/withTransaction');
  for (const [k, id] of ready.entries()) {
    let why;
    try {
      why = await withTransaction(db, async (conn) => {
        await conn.query('SELECT id FROM followup_items WHERE id = ? FOR UPDATE', [id]);
        const st = await refoldState(conn, id, { now, version });
        if (!st.ok) return st.done ? 're-folded meanwhile' : st.why;
        const [u] = await conn.query(
          `UPDATE followup_items i SET i.state = 'open', i.closed_at = NULL, i.close_reason = NULL
            WHERE i.id = ? AND i.state = 'done' AND i.close_reason = 'no_reply_needed' AND i.closed_by IS NULL
              AND i.triage_hash <=> ? AND ${LATEST_EVENT_SQL} = ?`, [id, st.item.triage_hash, st.item.event_id]);
        if (u.affectedRows !== 1) return 'changed under the run';
        await conn.query("INSERT INTO followup_events (item_id, actor, action, detail) VALUES (?, 'system', 'reopened', ?)", [id, JSON.stringify({ by: 'refold' })]);
        await conn.query("INSERT INTO followup_events (item_id, actor, action, detail) VALUES (?, 'system', 'triaged', ?)", [id, JSON.stringify({
          verdict: st.verdict, hash: st.item.triage_hash, kept: 'no_message', refold: true, prompt_version: version, closed_event: st.item.event_id })]);
        return null;
      }, { retries: 0 });
    } catch (err) {
      // A deadlock against a page click, ER_DUP_ENTRY on uk_followup_open (a person restored another item
      // of the party after the blockers read), a dropped connection: this item rolled back; stop here.
      out.failed = { id, code: err.code || null, message: String(err.message || err) };
      out.not_written = ready.slice(k);
      break;
    }
    if (why) out.raced.push({ id, why }); else out.written.push(id);
  }
  out.applied = true;
  // The end state: open, the latest event the re-fold, and the read model folding it.
  if (out.written.length) {
    const { latestKept, groupOf } = require('../services/followupListService');
    let kept;
    let rows;
    try {
      kept = await latestKept(db, out.written);
      [rows] = await db.query(`SELECT i.*, e.action AS ev_action, e.detail AS ev_detail FROM followup_items i
                                     JOIN followup_events e ON e.id = ${LATEST_EVENT_SQL} WHERE i.id IN (?)`, [out.written]);
    } catch (err) {
      throw new Error(`the end state could not be read (${err.message}); written: ${out.written.join(', ')} — check them`);
    }
    const bad = out.written.filter((id) => {
      const r = rows.find((x) => Number(x.id) === id);
      return !r || r.state !== 'open' || r.ev_action !== 'triaged' || (asJson(r.ev_detail) || {}).refold !== true
        || groupOf(r, kept.has(id) ? kept.get(id) : null, now) !== 'unknown_calls';
    });
    if (bad.length) throw new Error(`end state wrong for item(s) ${bad.join(', ')} (written: ${out.written.join(', ')})`);
  }
  return out;
}

/** The --silent-closes lines: ids and counts only. */
function formatSilentCloses(r) {
  const L = [];
  const why = (f) => (f.open_id != null ? `open item ${f.open_id}` : f.later_id != null ? `a later item ${f.later_id}` : null);
  const unknown = r.found.filter((f) => f.category === 'unknown');
  const ready = unknown.filter((f) => !why(f) && f.hash_same && !f.restored);   // exactly what --refold accepts
  L.push(`closed no_reply_needed by a ${r.version} verdict, latest event that close: ${r.scanned}`);
  L.push(`code's nothingSaid agrees (T5c would have folded): ${r.found.length} — ${r.found.map((f) => f.id).join(', ') || 'none'}`);
  L.push(`  by category: ${Object.entries(countBy(r.found, (f) => f.category || 'none')).sort().map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);
  L.push(`code refuses (the close stands): ${r.refused.length} — ${Object.entries(countBy(r.refused, (f) => f.why)).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);
  for (const f of r.found) {
    const b = why(f);
    if (f.category !== 'unknown') L.push(`  · item ${f.id}: category ${f.category || 'none'} — a re-fold keeps it in Waiting, never expires`);
    else if (b) L.push(`  · item ${f.id}: the party has ${b} — leave it`);
    else if (f.restored) L.push(`  · item ${f.id}: a restored party — leave it`);
    else if (!f.hash_same) L.push(`  · item ${f.id}: facts changed since the verdict — a re-fold would be re-sent`);
  }
  L.push(`\nre-foldable as they stand (unknown, no open or later item, facts unchanged, not restored): ${ready.length} — ${ready.map((f) => f.id).join(', ') || 'none'}`);
  return L;
}

const UNHEARD_MAX_S = () => require('../services/followupTriageService').limits.unheardMaxS;
/** The --folds lines. checks: foldChecks's answer; dry: runTriage's dry answer over the allowed ids, or null. */
function formatFolds(checks, dry, { now = new Date() } = {}) {
  const L = [];
  const allowed = checks.filter((c) => c.veto === null);
  const already = checks.filter((c) => c.group === 'unknown_calls');
  L.push(`open unknown-number items: ${checks.length} · folded already ${already.length} (${Object.entries(countBy(already, (c) => c.kept || '?')).sort().map(([k, v]) => `${k} ${v}`).join(', ') || 'none'})`);
  L.push(`triage's last marker: ${Object.entries(countBy(checks, (c) => c.kept || 'none')).sort().map(([k, v]) => `${k} ${v}`).join(', ')}`);
  L.push(`code allows the no_message fold: ${allowed.length} · refuses ${checks.length - allowed.length}`);
  L.push(`  refused, by first reason: ${Object.entries(countBy(checks.filter((c) => c.veto !== null), (c) => c.veto)).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`);
  L.push(`  allowed: ${allowed.map((c) => c.id).join(', ') || 'none'}`);
  // Before / after the caller-side reading (T5 review): each OLD reason (the whole transcript, nothing dropped),
  // how many of its items pass now, and what still refuses the rest.
  const byRaw = new Map();
  for (const c of checks) if (c.raw_veto != null) {
    if (!byRaw.has(c.raw_veto)) byRaw.set(c.raw_veto, []);
    byRaw.get(c.raw_veto).push(c);
  }
  L.push(`cue spans cut (vs the whole transcript): ${checks.filter((c) => c.raw_veto === null).length} allowed before, ${allowed.length} now`);
  for (const [why, list] of [...byRaw].sort((a, b) => b[1].length - a[1].length)) {
    const pass = list.filter((c) => c.veto === null).length;
    const still = Object.entries(countBy(list.filter((c) => c.veto !== null), (c) => c.veto)).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(', ');
    L.push(`  was ${why} ${list.length} → passes now ${pass}${still ? ` · still refused: ${still}` : ''}`);
  }
  const untx = checks.filter((c) => c.veto === 'recording_untranscribed');
  const day = now.getTime() - 24 * 3600 * 1000;
  const old = untx.filter((c) => c.call_at && new Date(c.call_at).getTime() < day);
  L.push(`recording_untranscribed ${untx.length}: older than a day ${old.length}${old.length ? ` (items ${old.map((c) => c.id).join(', ')})` : ''}`);
  // unheard_remainder's measure (recording length − last segment end), over every item with a measurable transcript
  const measured = checks.filter((c) => c.unheard != null);
  const over = measured.filter((c) => c.unheard > UNHEARD_MAX_S());
  L.push(`recording not covered by its transcript: ${measured.length} items measured, most ${measured.length ? Math.max(...measured.map((c) => c.unheard)).toFixed(1) : '-'} s; over ${UNHEARD_MAX_S()} s ${over.length}${over.length ? ` (items ${over.map((c) => c.id).join(', ')})` : ''}`);
  const vm = checks.filter((c) => c.elsewhere > 0);
  L.push(`a voicemail of the number near its calls, not shown: ${vm.length}${vm.length ? ` (items ${vm.map((c) => c.id).join(', ')})` : ''}`);
  // T5c ruling B: a close is held for a person by what the model was not shown; a nearby voicemail with content for good
  const held = checks.filter((c) => c.close_hold != null);
  L.push(`a close held for a person (not shown): ${held.length}${held.length ? ` — ${Object.entries(countBy(held, (c) => c.close_hold)).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([k, v]) => `${k} ${v}`).join(', ')}` : ''}`);
  const lost = checks.filter((c) => c.lost > 0);
  L.push(`  of which a nearby voicemail with content the model is never shown (held until a person acts): ${lost.length}${lost.length ? ` (items ${lost.map((c) => c.id).join(', ')})` : ''}`);
  if (dry) {
    const folded = new Set([...(dry.folded || []), ...already.map((c) => c.id)]);
    L.push(`model asked about ${dry.called} (failed ${dry.failed || 0}${dry.capped ? ', stopped at the daily cap' : ''}): no_message folds ${(dry.folded || []).length} — ${(dry.folded || []).join(', ') || 'none'}${dry.kept_no_message_unfolded ? ` · kept no_message under another category (stays in Waiting) ${dry.kept_no_message_unfolded}` : ''}`);
    L.push(`\nwould fold ${folded.size} of ${checks.length} open unknown items`);
  } else {
    L.push(`\nat most ${new Set([...allowed.map((c) => c.id), ...already.map((c) => c.id)]).size} of ${checks.length} open unknown items could fold (code alone; --ask asks the model)`);
  }
  return L;
}

module.exports = { evaluate, format, outcomeOf, itemMatches, idForm, loadEvalItems, retriage, localStartUtc, foldChecks, formatFolds, silentCloses, formatSilentCloses, refold };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const fs = require('fs');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const argv = process.argv.slice(2);
  const val = (flag) => { const i = argv.indexOf(flag); return i >= 0 ? argv[i + 1] : undefined; };
  (async () => {
    let pool;
    try {
      const modes = ['--reference', '--retriage', '--dry', '--folds', '--silent-closes', '--refold'].filter((m) => argv.includes(m));
      if (modes.length !== 1) throw new Error('give exactly one of --reference <path>, --retriage --since <date> [--apply], --dry, --folds [--ask], --silent-closes, --refold --ids <a,b> [--apply]');
      const proxy = await ensureSqlProxy();
      if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      for (const k of ['host', 'user', 'password', 'database']) if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
      pool = mysql.createPool({ host: process.env.host, user: process.env.user, password: process.env.password,
        database: process.env.database, timezone: 'Z', connectTimeout: 15_000, connectionLimit: 3 }).promise();
      if (modes[0] === '--reference') {
        const ref = JSON.parse(fs.readFileSync(path.resolve(val('--reference')), 'utf8'));
        const since = localStartUtc(ref.window.from_local, ref.window.tz || FIRM_TZ);
        const items = await loadEvalItems(pool, since);
        const veto = new Map((await foldChecks(pool)).map((c) => [c.id, c.veto]));
        for (const it of items) if (veto.has(it.id)) it.fold_allowed = veto.get(it.id) === null;
        const r = evaluate({ entries: ref.entries, items });
        for (const l of format(r)) console.log(l);
        console.log(r.dropped_real.length === 0 ? '\nGO — no real person dropped.' : `\nNO-GO — ${r.dropped_real.length} real person(s) dropped by triage.`);
        process.exitCode = r.dropped_real.length === 0 ? 0 : 1;
      } else if (modes[0] === '--retriage') {
        const since = localStartUtc(val('--since'));
        const apply = argv.includes('--apply');
        const common = require('../services/commsArchiveCommon');
        const { LOCK_EXPR } = require('../services/followupSweepService');
        const lock = await common.acquireLock(pool, LOCK_EXPR, 30);
        if (!lock) throw new Error('a sweep tick holds the lock for more than 30 s — nothing was written; rerun');
        try {
          const r = await retriage(pool, since, { apply });
          console.log(apply ? `\nGO — re-triage applied: ${r.cleared} hash(es) cleared, ${r.reopened} item(s) re-opened. The next ticks re-send them.`
            : `\nGO — CHECK, nothing written. Next: node scripts/followupsF2Eval.js --retriage --since ${val('--since')} --apply`);
        } finally { await lock.release(); }
      } else if (modes[0] === '--refold') {
        const raw = val('--ids') || '';
        const ids = raw.split(',').map((x) => x.trim()).filter(Boolean).map(Number);
        if (!ids.length || ids.some((x) => !Number.isInteger(x) || x <= 0)) throw new Error('--refold needs --ids <id,id,…> (positive integers)');
        const apply = argv.includes('--apply');
        const common = require('../services/commsArchiveCommon');
        const { LOCK_EXPR } = require('../services/followupSweepService');
        const lock = await common.acquireLock(pool, LOCK_EXPR, 30);
        if (!lock) throw new Error('a sweep tick holds the lock for more than 30 s — nothing was written; rerun');
        try {
          const r = await refold(pool, ids, { apply });
          const okIds = [...r.ready, ...r.done];
          if (r.failed) {
            console.log(`\nNO-GO — stopped on item ${r.failed.id}: ${r.failed.code ? `${r.failed.code} ` : ''}${r.failed.message}. Written: ${r.written.join(', ') || 'none'}; not written: ${r.not_written.join(', ')}${r.raced.length ? `; refused at write time: ${r.raced.map((x) => `${x.id} (${x.why})`).join(', ')}` : ''}. A rerun is safe: it checks again.`);
            process.exitCode = 1;
          } else if (r.refused.length) {
            console.log(`\nNO-GO — ${r.refused.length} refused, nothing written${apply ? '' : ' (CHECK)'}.${okIds.length ? ` Next, without them: node scripts/followupsF2Eval.js --refold --ids ${okIds.join(',')}` : ''}`);
            process.exitCode = 1;
          } else if (!apply) {
            console.log(r.ready.length ? `\nGO — CHECK, nothing written: ${r.ready.length} to re-fold. Next: node scripts/followupsF2Eval.js --refold --ids ${[...new Set(ids)].join(',')} --apply`
              : `\nGO — nothing to do: all ${r.done.length} re-folded already.`);
          } else if (r.raced.length) {
            console.log(`\nNO-GO — re-folded ${r.written.length}${r.written.length ? ` (${r.written.join(', ')})` : ''}; not written: ${r.raced.map((x) => `${x.id} (${x.why})`).join(', ')}. A rerun is safe: it checks again.`);
            process.exitCode = 1;
          } else {
            console.log(`\nGO — re-folded ${r.written.length} (${r.written.join(', ') || 'none'})${r.done.length ? `, ${r.done.length} already` : ''}; each open, folded, its N days counted from now.`);
          }
        } finally { await lock.release(); }
      } else if (modes[0] === '--silent-closes') {
        for (const l of formatSilentCloses(await silentCloses(pool))) console.log(l);
        console.log('\nGO — read-only: no model call, nothing written.');
      } else if (modes[0] === '--folds') {
        const checks = await foldChecks(pool);
        let dry = null;
        const allowed = checks.filter((c) => c.veto === null && c.group !== 'unknown_calls').map((c) => c.id);
        if (argv.includes('--ask') && allowed.length) {
          require('../lib/firmConfig')._test({ db: pool, resetCache: true });
          dry = await require('../services/followupTriageService').runTriage(pool, {
            dryRun: true, ids: allowed, limit: allowed.length, model: val('--model'), log: () => {} });
          if (dry.stop) throw new Error(`triage would not run: ${dry.stop}${dry.problems ? ` — ${dry.problems.join('; ')}` : ''}`);
        } else if (argv.includes('--ask')) dry = { called: 0, failed: 0, folded: [] };
        for (const l of formatFolds(checks, dry)) console.log(l);
        console.log(dry ? '\nGO — dry: nothing written but the model calls in ai_calls.' : '\nGO — read-only: no model call, nothing written.');
      } else {
        require('../lib/firmConfig')._test({ db: pool, resetCache: true });
        const ids = val('--ids') ? val('--ids').split(',').map((x) => Number(x.trim())).filter(Boolean) : undefined;
        const r = await require('../services/followupTriageService').runTriage(pool, {
          dryRun: true, ids, limit: val('--limit') ? Number(val('--limit')) : 20, model: val('--model'), log: console.log });
        console.log(`\nDRY — nothing written: ${JSON.stringify(r)}`);
      }
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — stopped.`);
      process.exitCode = 1;
    } finally {
      if (pool) await pool.end().catch(() => {});
      process.exit();
    }
  })();
}
