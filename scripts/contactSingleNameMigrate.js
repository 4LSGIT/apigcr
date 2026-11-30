#!/usr/bin/env node
// scripts/contactSingleNameMigrate.js
//
/**
 * Single-name contacts — the contact_name_insert / contact_name_update
 * triggers' person branch (ref/migrations/2026-11-30_contact_name_single_name.sql,
 * read from the file so the file and the applied triggers can never differ).
 *
 * DEPLOY ORDER:
 *   1. node scripts/contactSingleNameMigrate.js            # CHECK — read-only
 *   2. node scripts/contactSingleNameMigrate.js --apply    # swap, re-derive, verify
 *   3. the backend deploy (intake / contacts accept a blank last name)
 *   4. regenerate ref/database.sql (POST /admin/db/schema/save-to-ref)
 * 1–2 before 3: the new code lets a blank last name in, and the OLD triggers
 * are what turn it into "Sharron " / ", Sharron".
 *
 * CHECK (default), read-only: each trigger is the OLD body (to do) or the NEW
 * one (done), and lists the person rows whose stored derived names differ from
 * what the new body computes (expected live: contacts 1309, 1405). Anything
 * else — a third body, a stray temporary trigger, more than MAX_FIX rows to
 * re-derive — is NO-GO, nothing changed.
 *
 * --apply, per trigger, with NO window in which contacts writes go
 * un-derived: CREATE `<name>_sn_tmp` (new body) FOLLOWS `<name>` — which also
 * proves the CREATE privilege before anything is dropped — DROP `<name>`,
 * CREATE `<name>` (new body) PRECEDES the temporary, DROP the temporary. Each
 * CREATE runs under the trigger's OWN saved sql_mode (they differ per trigger,
 * CLAUDE.md). Every step is resumable: re-run --apply after any failure. Then
 * the listed rows are re-derived by an UPDATE that fires the new update
 * trigger (contacts' after-update trigger logs one row each), and the end
 * state is verified.
 */

'use strict';

const fs = require('fs');
const path = require('path');

const MIGRATION = path.join(__dirname, '..', 'ref', 'migrations', '2026-11-30_contact_name_single_name.sql');
const TRIGGERS = Object.freeze({ contact_name_insert: 'INSERT', contact_name_update: 'UPDATE' });
const TMP = (name) => `${name}_sn_tmp`;
const MAX_FIX = 10;

// The body both triggers carried before this migration (ref/database.sql,
// 2026-11-30), verbatim — CHECK recognises it to know the work is still to do.
const OLD_BODY = `SET
  NEW.contact_name = IF(NEW.contact_kind = 'org',
      TRIM(COALESCE(NEW.contact_org_name, '')),
      REPLACE(CONCAT_WS(' ',
        NEW.contact_fname,
        COALESCE(NEW.contact_mname, ''),
        COALESCE(NEW.contact_lname, '')
      ), CONCAT(' ', ' '), ' ')),
  NEW.contact_lfm_name = IF(NEW.contact_kind = 'org',
      TRIM(COALESCE(NEW.contact_org_name, '')),
      REPLACE(TRIM(CONCAT(
        COALESCE(NEW.contact_lname, ''),
        ', ',
        NEW.contact_fname, ' ',
        COALESCE(NEW.contact_mname, '')
      )), CONCAT(' ', ' '), ' ')),
  NEW.contact_rname = IF(NEW.contact_kind = 'org',
      TRIM(COALESCE(NEW.contact_org_name, '')),
      REPLACE(TRIM(CONCAT_WS(' ',
        COALESCE(NEW.contact_mname, ''),
        COALESCE(NEW.contact_lname, '')
      )), CONCAT(' ', ' '), ' '))`;

// The new person-branch expressions over stored columns (NEW.x → x), for the
// rows-to-re-derive query. Same text as the file's bodies.
const NEW_NAME = `TRIM(REPLACE(CONCAT_WS(' ', contact_fname, COALESCE(contact_mname, ''), COALESCE(contact_lname, '')), CONCAT(' ', ' '), ' '))`;
const NEW_LFM = `IF(TRIM(COALESCE(contact_lname, '')) = '',
  TRIM(REPLACE(CONCAT(COALESCE(contact_fname, ''), ' ', COALESCE(contact_mname, '')), CONCAT(' ', ' '), ' ')),
  REPLACE(TRIM(CONCAT(COALESCE(contact_lname, ''), ', ', contact_fname, ' ', COALESCE(contact_mname, ''))), CONCAT(' ', ' '), ' '))`;

const SQL = Object.freeze({
  triggers: `SELECT TRIGGER_NAME AS name, EVENT_MANIPULATION AS event, ACTION_TIMING AS timing,
                    ACTION_STATEMENT AS body, SQL_MODE AS sql_mode
               FROM information_schema.TRIGGERS
              WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE = 'contacts'`,
  // BINARY: the column collation is PAD SPACE, so a plain <> ignores exactly
  // the trailing space this migration removes.
  mismatches: `SELECT contact_id, contact_name, contact_lfm_name,
                      ${NEW_NAME} AS new_name, ${NEW_LFM} AS new_lfm
                 FROM contacts
                WHERE COALESCE(contact_kind, 'person') <> 'org'
                  AND (BINARY contact_name <> BINARY ${NEW_NAME}
                       OR BINARY contact_lfm_name <> BINARY ${NEW_LFM})
                ORDER BY contact_id`,
});

const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

/** The file's two CREATE TRIGGER statements → { name: body } (body starts at SET). */
function fileBodies() {
  const text = fs.readFileSync(MIGRATION, 'utf8').split('\n').filter((l) => !/^\s*--/.test(l)).join('\n');
  const out = {};
  for (const stmt of text.split(/;\s*$/m).map((s) => s.trim()).filter(Boolean)) {
    const m = /^CREATE TRIGGER `(\w+)` BEFORE (INSERT|UPDATE) ON `contacts` FOR EACH ROW (SET[\s\S]*)$/.exec(stmt);
    if (m && TRIGGERS[m[1]] === m[2]) out[m[1]] = m[3];
  }
  return out;
}

function createSql(name, event, body, order) {
  return `CREATE TRIGGER \`${name}\` BEFORE ${event} ON \`contacts\` FOR EACH ROW ${order} ${body}`;
}

/**
 * → { triggers: { name: { main, tmp, sqlMode } }, rows: [...], problems: [] }
 *   main/tmp: 'old' | 'new' | 'absent' | 'other'
 */
async function state(conn) {
  const problems = [];
  const bodies = fileBodies();
  for (const name of Object.keys(TRIGGERS)) {
    if (!bodies[name]) problems.push(`${path.basename(MIGRATION)} has no CREATE TRIGGER \`${name}\``);
  }
  const [rows] = await conn.query(SQL.triggers);
  const byName = new Map(rows.map((r) => [r.name, r]));
  const kind = (r, name) => {
    if (!r) return 'absent';
    if (bodies[name] && norm(r.body) === norm(bodies[name])) return 'new';
    if (norm(r.body) === norm(OLD_BODY)) return 'old';
    return 'other';
  };
  const triggers = {};
  for (const [name, event] of Object.entries(TRIGGERS)) {
    const main = byName.get(name);
    const tmp = byName.get(TMP(name));
    for (const [r, label] of [[main, name], [tmp, TMP(name)]]) {
      if (r && (r.event !== event || r.timing !== 'BEFORE')) problems.push(`${label} is ${r.timing} ${r.event}, expected BEFORE ${event}`);
    }
    const t = { main: kind(main, name), tmp: kind(tmp, name), sqlMode: (main || tmp || {}).sql_mode };
    if (t.main === 'other') problems.push(`${name} has a body that is neither the old one nor the migration file's`);
    if (t.tmp === 'other' || t.tmp === 'old') problems.push(`${TMP(name)} exists with an unexpected body — drop it by hand, then re-run`);
    if (t.main === 'absent' && t.tmp === 'absent') problems.push(`${name} is MISSING (and no ${TMP(name)}) — contacts are not being named`);
    triggers[name] = t;
  }
  const [mis] = await conn.query(SQL.mismatches);
  if (mis.length > MAX_FIX) problems.push(`${mis.length} person rows would be re-derived (expected at most ${MAX_FIX}) — not the state this script was written against`);
  return { triggers, rows: mis, problems };
}

/** CHECK (apply:false) or swap + re-derive + verify (apply:true). → { ok, line, applied } */
async function run(conn, { apply = false, say = console.log } = {}) {
  await conn.query('SET SESSION lock_wait_timeout = 5');
  let st = await state(conn);
  for (const [name, t] of Object.entries(st.triggers)) {
    say(`${name}: ${t.main === 'new' ? 'new body' : t.main === 'old' ? 'old body (to do)' : t.main}` +
        (t.tmp !== 'absent' ? ` — ${TMP(name)} present (${t.tmp}; a previous --apply stopped mid-swap)` : ''));
  }
  say(`person rows to re-derive: ${st.rows.length}`);
  for (const r of st.rows) {
    say(`  #${r.contact_id}: "${r.contact_name}" → "${r.new_name}" | "${r.contact_lfm_name}" → "${r.new_lfm}"`);
  }
  if (st.problems.length) {
    st.problems.forEach((p) => say(`  ✗ ${p}`));
    const line = 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.';
    say(line);
    return { ok: false, line, applied: false };
  }
  const done = () => Object.values(st.triggers).every((t) => t.main === 'new' && t.tmp === 'absent') && st.rows.length === 0;
  if (!apply) {
    const line = done()
      ? 'CHECK OK — both triggers already carry the new body and no row needs re-deriving. GO (nothing to apply).'
      : 'CHECK OK — GO. Next: node scripts/contactSingleNameMigrate.js --apply';
    say(line);
    return { ok: true, line, applied: false };
  }

  const bodies = fileBodies();
  let applied = false;
  const step = async (label, sql, params) => {
    await conn.query(sql, params);
    applied = true;
    say(`  ✓ ${label}`);
  };
  try {
    for (const [name, event] of Object.entries(TRIGGERS)) {
      const t = st.triggers[name];
      if (t.main === 'new' && t.tmp === 'absent') continue;
      // The trigger's own saved sql_mode, so the swap changes the body and nothing else.
      if (t.sqlMode != null) await conn.query('SET SESSION sql_mode = ?', [t.sqlMode]);
      if (t.main === 'old' && t.tmp === 'absent') {
        await step(`${TMP(name)} created (new body, FOLLOWS ${name})`, createSql(TMP(name), event, bodies[name], `FOLLOWS \`${name}\``));
        t.tmp = 'new';
      }
      if (t.main === 'old' && t.tmp === 'new') {
        await step(`${name} (old body) dropped — ${TMP(name)} is naming contacts`, `DROP TRIGGER \`${name}\``);
        t.main = 'absent';
      }
      if (t.main === 'absent' && t.tmp === 'new') {
        await step(`${name} recreated (new body)`, createSql(name, event, bodies[name], `PRECEDES \`${TMP(name)}\``));
        t.main = 'new';
      }
      if (t.main === 'new' && t.tmp === 'new') {
        await step(`${TMP(name)} dropped`, `DROP TRIGGER \`${TMP(name)}\``);
        t.tmp = 'absent';
      }
    }
    st = await state(conn);
    if (st.rows.length) {
      const ids = st.rows.map((r) => r.contact_id);
      // A same-value SET still fires the BEFORE UPDATE trigger, which re-derives
      // the three name columns with the new body.
      await step(`re-derived ${ids.length} row(s): ${ids.join(', ')}`,
        'UPDATE contacts SET contact_fname = contact_fname WHERE contact_id IN (?)', [ids]);
    }
  } catch (err) {
    const line = `NO-GO — ${err.code || ''} ${err.message}. Re-run --apply (every step resumes from where it stopped).`;
    say(line);
    return { ok: false, line, applied };
  }

  st = await state(conn);
  if (st.problems.length || !done()) {
    st.problems.forEach((p) => say(`  ✗ ${p}`));
    for (const [name, t] of Object.entries(st.triggers)) if (t.main !== 'new' || t.tmp !== 'absent') say(`  ✗ ${name}: main ${t.main}, tmp ${t.tmp}`);
    if (st.rows.length) say(`  ✗ ${st.rows.length} row(s) still differ from the new body`);
    const line = 'NO-GO — the result does not verify (above). Paste this output to Claude; do not deploy.';
    say(line);
    return { ok: false, line, applied };
  }
  say('  ✓ verified: both triggers carry the migration file\'s body, no temporary trigger, no person row left to re-derive');
  const line = `${applied ? 'APPLIED' : 'ALREADY IN PLACE'} — single-name contact triggers. GO. Next: the deploy, then regenerate ref/database.sql.`;
  say(line);
  return { ok: true, line, applied };
}

module.exports = { run, state, fileBodies, OLD_BODY, TRIGGERS, TMP, MAX_FIX, SQL, MIGRATION };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const apply = process.argv.includes('--apply');
  (async () => {
    let conn;
    try {
      const proxy = await ensureSqlProxy();
      if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      for (const k of ['host', 'user', 'password', 'database']) if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
      conn = mysql.createConnection({ host: process.env.host, user: process.env.user, password: process.env.password, database: process.env.database, timezone: 'Z', connectTimeout: 15_000 }).promise();
      const r = await run(conn, { apply });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — could not ${conn ? 'finish' : 'connect'}. Nothing was changed unless a line above says ✓.`);
      process.exitCode = 1;
    } finally { if (conn) await conn.end().catch(() => {}); }
  })();
}
