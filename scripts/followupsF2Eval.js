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
 */

'use strict';

const path = require('path');

const OPEN_STATES = new Set(['open', 'snoozed']);
const TRIAGE_CLOSES = new Set(['dismissed', 'no_reply_needed']);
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
  return {
    expect_open: expOpen.length,
    found: found.length,
    found_by: countBy(found, (r) => r.outcome),
    dropped_real: expOpen.filter((r) => r.outcome === 'dropped'),
    missing: expOpen.filter((r) => r.outcome === 'missing'),
    closed_left_open: rows.filter((r) => r.entry.expect === 'closed' && r.outcome === 'open'),
    noise,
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
  L.push(`\nSUMMARY recall ${r.found}/${r.expect_open} · dropped-real ${r.dropped_real.length} · missing ${r.missing.length} · closed-left-open ${r.closed_left_open.length} · noise ${r.noise.length}`);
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
  const [items] = await db.query(
    `SELECT id, party_key, contact_id, state, close_reason, closed_by, category, needs_reply, want, channels,
            last_inbound_at, opened_at, source_refs
       FROM followup_items WHERE last_inbound_at >= ? ORDER BY id`, [since]);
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
  // The party is every identifier of it (the restore lookup's expansion): an open item, or ANY later
  // item, under any of them — e.g. a later contact:7 item closed replied for a phone:X now on contact 7.
  const blockers = async (conn, r, ids) => {
    const { idents, contacts } = ids;
    const cs = contacts.size ? [...contacts] : [-1];
    const [[o]] = await conn.query(
      'SELECT MIN(id) AS id FROM followup_items WHERE open_uniq IS NOT NULL AND id <> ? AND (open_uniq IN (?) OR contact_id IN (?))', [r.id, [...idents], cs]);
    const [[l]] = await conn.query('SELECT MIN(id) AS id FROM followup_items WHERE id > ? AND (party_key IN (?) OR contact_id IN (?))', [r.id, [...idents], cs]);
    return { open_id: o.id, later_id: l.id };
  };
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

module.exports = { evaluate, format, outcomeOf, itemMatches, idForm, loadEvalItems, retriage, localStartUtc };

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
      const modes = ['--reference', '--retriage', '--dry'].filter((m) => argv.includes(m));
      if (modes.length !== 1) throw new Error('give exactly one of --reference <path>, --retriage --since <date> [--apply], --dry');
      const proxy = await ensureSqlProxy();
      if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      for (const k of ['host', 'user', 'password', 'database']) if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
      pool = mysql.createPool({ host: process.env.host, user: process.env.user, password: process.env.password,
        database: process.env.database, timezone: 'Z', connectTimeout: 15_000, connectionLimit: 3 }).promise();
      if (modes[0] === '--reference') {
        const ref = JSON.parse(fs.readFileSync(path.resolve(val('--reference')), 'utf8'));
        const since = localStartUtc(ref.window.from_local, ref.window.tz || FIRM_TZ);
        const items = await loadEvalItems(pool, since);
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
