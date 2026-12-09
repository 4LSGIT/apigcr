#!/usr/bin/env node
// scripts/followupsF2Migrate.js
//
/**
 * Follow-ups F2 — the SQL step of triage (ref/FOLLOWUPS_DESIGN.md §5, §13 F2):
 * seed the triage settings and bring two column comments up to date. The keys
 * are registered in lib/settingsRegistry.js (Config → Firm → Follow-ups, and
 * the switch under System → Switches) and read per tick by
 * services/followupTriageService.js. Run BEFORE the F2 backend deploys: the
 * switch row must read '0' before the code that obeys it is live (an absent
 * row means ON). Registration is checked against THIS checkout's registry.
 *
 *   node scripts/followupsF2Migrate.js           # CHECK — read-only
 *   node scripts/followupsF2Migrate.js --apply   # insert the missing rows, refresh the comments
 *
 * --apply inserts only MISSING rows; a row already there is the firm's choice
 * and is never changed (the run prints where it differs). Values:
 *   followup_triage_enabled            '0' — triage starts dark
 *   followup_firm_context              the firm's comms_summary_firm_context (if
 *                                      set) + TRIAGE_CONTEXT below — a first
 *                                      draft for SS to edit
 *   followup_triage_model              claude-haiku-5-5 (what the summaries run)
 *   followup_triage_batch / _budget_s / _daily_cap   8 / 30 / 600
 *   followup_triage_drop_categories    spam,personal,vendor_pitch,automated_notice
 *   followup_owner_intake              ← lead_followup_assignee
 *   followup_owner_billing             ← billing_tasks_to
 *   followup_owner_default             ← default_task_assignee
 *   followup_owner_attorney, followup_owner_case   blank: no existing setting
 *                                      names those people — SS sets them
 * A copied owner is the source setting's value at --apply time (data, not
 * code); a blank source seeds blank. Refused: a row whose key is spelled
 * differently (app_settings.key ignores case), a row flagged is_secret, a value
 * the registry would refuse.
 *
 * COMMENTS: followup_items.category and followup_events.action name F2's
 * values (F1 wrote them before the categories were settled). Comment-only
 * MODIFY, ALGORITHM=INPLACE, LOCK=NONE (metadata only); refused unless the
 * live column is exactly the definition restated (type, collation, NULL,
 * default), so the MODIFY can change nothing but the comment, and re-read.
 *
 * Rerunnable; ends on ONE GO / NO-GO. One connection, lock_wait_timeout 5.
 */
'use strict';

const path = require('path');
const registry = require('../lib/settingsRegistry');

const CMD = 'node scripts/followupsF2Migrate.js';
const FIRM_CONTEXT_MAX = 4000;
/** What triage needs beyond the call-summary context. Generic: no names (they come from users). */
const TRIAGE_CONTEXT = [
  'The follow-ups list holds people waiting on an answer from the office. Clients, leads, courts, trustees and other attorneys writing about a case matter and need an answer.',
  'Court and trustee mail about a specific case matters. Bulletins and newsletters do not — including court and government mailing lists (for example updates.uscourts.gov), bar association news and continuing-education mail.',
  'Vendors the office uses (software, payments, filing services) may need an answer; sales pitches, SEO and marketing offers do not.',
  'Clients often reply "ok", "thanks" or an emoji to confirm something; that needs no answer.',
].join('\n');
const STATIC = Object.freeze({
  followup_triage_enabled: '0',
  followup_triage_model: 'claude-haiku-5-5',
  followup_triage_batch: '8',
  followup_triage_budget_s: '30',
  followup_triage_daily_cap: '600',
  followup_triage_drop_categories: 'spam,personal,vendor_pitch,automated_notice',
  followup_owner_attorney: '',
  followup_owner_case: '',
});
/** Owner keys copied from an existing routing setting. */
const COPIED = Object.freeze({
  followup_owner_intake: 'lead_followup_assignee',
  followup_owner_billing: 'billing_tasks_to',
  followup_owner_default: 'default_task_assignee',
});
const KEYS = Object.freeze([...Object.keys(STATIC), ...Object.keys(COPIED), 'followup_firm_context']);
/** Comment-only refreshes: the live column must match type / collation / nullable / default exactly. */
const COMMENTS = Object.freeze([
  { table: 'followup_items', column: 'category', def: 'varchar(20) COLLATE utf8mb4_general_ci DEFAULT NULL',
    type: 'varchar(20)', nullable: 'YES', dflt: null,
    comment: 'F2 triage: client | lead | counsel | court_trustee | staff | vendor | vendor_pitch | automated_notice | spam | personal | unknown (services/followupTriageService.js CATEGORIES — app-validated). NULL = not triaged' },
  { table: 'followup_events', column: 'action', def: 'varchar(24) COLLATE utf8mb4_general_ci NOT NULL',
    type: 'varchar(24)', nullable: 'NO', dflt: null,
    comment: 'opened | inbound | reopened | replied | marked | rekeyed | merged | absorbed (F1) | triaged | dismissed | no_reply_needed | triage_failed (F2 triage) | restored (F4) — services/followupSweepService.js EVENT_ACTIONS, app-validated' },
]);

async function readColumn(conn, c) {
  const [[r]] = await conn.query(
    `SELECT COLUMN_TYPE AS type, COLLATION_NAME AS coll, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra, COLUMN_COMMENT AS comment
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [c.table, c.column]);
  if (!r) throw new Error(`${c.table}.${c.column} does not exist — run the F1 migration first (node scripts/followupsF1Migrate.js --apply)`);
  const got = { type: String(r.type), coll: r.coll, nullable: r.nullable, dflt: r.dflt, extra: String(r.extra || '') };
  const want = { type: c.type, coll: 'utf8mb4_general_ci', nullable: c.nullable, dflt: c.dflt, extra: '' };
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    throw new Error(`${c.table}.${c.column} is ${JSON.stringify(got)}, not ${JSON.stringify(want)} — a comment-only MODIFY would change it; nothing was altered`);
  }
  return String(r.comment);
}
const SOURCES = Object.freeze([...Object.values(COPIED), 'comms_summary_firm_context']);

async function readRows(conn, keys) {
  const [rows] = await conn.query('SELECT `key`, `value`, is_secret FROM app_settings WHERE `key` IN (?)', [keys]);
  return rows.map((r) => ({ key: String(r.key), value: r.value == null ? null : String(r.value), is_secret: Number(r.is_secret) }));
}

function vet(rows, keys) {
  const byKey = new Map();
  for (const r of rows) {
    const want = keys.find((k) => k.toLowerCase() === r.key.toLowerCase().trimEnd());
    if (r.key !== want) throw new Error(`app_settings holds "${r.key}", which is the row of ${want} (the key column ignores case and trailing spaces) — rename or delete it first`);
    if (r.is_secret) throw new Error(`app_settings.${r.key} is flagged is_secret — triage could not read it. Clear the flag in the SU console first`);
    byKey.set(r.key, r);
  }
  return byKey;
}

/** The value each key would be seeded with, from the live sources. */
function seedValues(sources) {
  const v = { ...STATIC };
  for (const [k, src] of Object.entries(COPIED)) {
    const s = sources.get(src);
    v[k] = s && s.value != null ? String(s.value).trim() : '';
  }
  const ctx = sources.get('comms_summary_firm_context');
  const base = ctx && ctx.value ? String(ctx.value).trim() : '';
  let fc = base ? `${base}\n\n${TRIAGE_CONTEXT}` : TRIAGE_CONTEXT;
  if (fc.length > FIRM_CONTEXT_MAX) fc = TRIAGE_CONTEXT;   // never truncate a sentence: the triage part alone fits
  v.followup_firm_context = fc;
  return v;
}

async function run(conn, { apply = false, log = console.log } = {}) {
  for (const k of KEYS) if (!registry.isRegistered(k)) throw new Error(`${k} is not registered in lib/settingsRegistry.js — this script belongs to the F2 slice that registers it`);
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const sources = vet(await readRows(conn, SOURCES), SOURCES);
  const seed = seedValues(sources);
  for (const [k, val] of Object.entries(seed)) {
    const ok = registry.validate(k, val);
    if (ok !== true) throw new Error(`the seed for ${k} (${JSON.stringify(val.slice(0, 40))}) fails its registry check: ${ok}`);
  }
  for (const [k, src] of Object.entries(COPIED)) log(`  source ${src} = ${seed[k] === '' ? '(blank)' : seed[k]} → ${k}`);

  let have = vet(await readRows(conn, KEYS), KEYS);
  const missing = KEYS.filter((k) => !have.has(k));
  for (const k of KEYS) {
    if (!have.has(k)) { log(`  · ${k}: missing — --apply inserts ${k === 'followup_firm_context' ? `a ${seed[k].length}-character draft` : JSON.stringify(seed[k])}`); continue; }
    const cur = have.get(k).value;
    log(cur === seed[k] ? `  ✓ ${k}: present, the seed value` : `  ✓ ${k}: present, the firm's own value (kept)${k === 'followup_firm_context' ? '' : `: ${JSON.stringify(cur)}`}`);
  }
  const sw = have.get('followup_triage_enabled');
  if (sw && String(sw.value).trim() !== '0') log(`  ! followup_triage_enabled reads ${JSON.stringify(sw.value)}: triage is ON (kept — this script never changes a row)`);
  const stale = [];
  for (const c of COMMENTS) {
    const cur = await readColumn(conn, c);
    if (cur === c.comment) log(`  ✓ ${c.table}.${c.column}: comment current`);
    else { stale.push(c); log(`  · ${c.table}.${c.column}: comment out of date — --apply refreshes it (comment only)`); }
  }

  if (!apply) {
    const todo = [...missing, ...stale.map((c) => `${c.table}.${c.column} comment`)];
    log(todo.length
      ? `\nGO — CHECK passed, nothing written. --apply does ${todo.length} thing(s): ${todo.join(', ')}. Next: ${CMD} --apply`
      : '\nGO — CHECK passed: every triage setting exists and the comments are current; nothing for --apply to do.');
    return { ok: true, missing, stale: stale.map((c) => `${c.table}.${c.column}`), seed };
  }
  if (missing.length) {
    await conn.query('START TRANSACTION');
    try {
      for (const k of missing) await conn.query('INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) VALUES (?, ?, 0, 1)', [k, seed[k]]);
      await conn.query('COMMIT');
    } catch (err) {
      await conn.query('ROLLBACK').catch(() => {});
      throw err;
    }
    for (const k of missing) log(`  ✓ inserted ${k}`);
  }
  for (const c of stale) {
    await conn.query(`ALTER TABLE \`${c.table}\` MODIFY \`${c.column}\` ${c.def} COMMENT ?, ALGORITHM=INPLACE, LOCK=NONE`, [c.comment]);
    log(`  ✓ ${c.table}.${c.column}: comment refreshed`);
  }
  for (const c of COMMENTS) {
    if (await readColumn(conn, c) !== c.comment) throw new Error(`${c.table}.${c.column}: the comment did not take`);
  }
  have = vet(await readRows(conn, KEYS), KEYS);
  const still = KEYS.filter((k) => !have.has(k));
  if (still.length) throw new Error(`after the run, still missing: ${still.join(', ')}`);
  for (const k of missing) if (have.get(k).value !== seed[k]) throw new Error(`${k} reads back ${JSON.stringify(String(have.get(k).value).slice(0, 40))}, not the seed`);
  const blanks = ['followup_owner_attorney', 'followup_owner_case'].filter((k) => !String(have.get(k).value || '').trim());
  log(`\nGO — all ${KEYS.length} triage settings exist (${missing.length} inserted, ${KEYS.length - missing.length} kept), the comments are current; triage is ${String(have.get('followup_triage_enabled').value).trim() === '0' ? 'off' : 'ON'}.` +
    (blanks.length ? ` Still blank: ${blanks.join(', ')} (Config → Firm → Follow-ups).` : '') + ' Next: deploy the F2 backend.');
  return { ok: true, missing, stale: stale.map((c) => `${c.table}.${c.column}`), seed };
}

module.exports = { run, seedValues, STATIC, COPIED, KEYS, COMMENTS, TRIAGE_CONTEXT };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const apply = process.argv.includes('--apply');
  (async () => {
    let conn;
    try {
      const unknown = process.argv.slice(2).filter((a) => a !== '--apply');
      if (unknown.length) throw new Error(`unknown argument ${unknown.join(' ')} — the one stage is --apply`);
      const proxy = await ensureSqlProxy();
      if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      for (const k of ['host', 'user', 'password', 'database']) if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
      conn = mysql.createConnection({ host: process.env.host, user: process.env.user, password: process.env.password,
        database: process.env.database, timezone: 'Z', connectTimeout: 15_000 }).promise();
      const r = await run(conn, { apply });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — stopped. A ✓ inserted above is what landed; rerun to resume.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
      process.exit();
    }
  })();
}
