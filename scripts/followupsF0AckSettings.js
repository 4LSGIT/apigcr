#!/usr/bin/env node
// scripts/followupsF0AckSettings.js
//
/**
 * Follow-ups F0 — seed the website-acknowledgement settings (ref/FOLLOWUPS_DESIGN.md
 * §7, §13). The keys are registered in lib/settingsRegistry.js (home firm,
 * section acks: Config → Firm → Automated acknowledgements); wf 27 v13 step 52
 * reads every one through {{setting.KEY}}, and a {{setting.KEY}} whose row is
 * missing FAILS the step (lib/settingRefs.js) — so no acknowledgement goes out
 * until these rows exist. Run AFTER the F0 backend is live (the registry knows
 * the keys — a row it does not know shows under Automation variables) and
 * BEFORE the v13 draft / publish snippets. Registration is checked against
 * THIS checkout's lib/settingsRegistry.js, not the live backend: the publish
 * snippet is the live check (it refuses keys the live backend does not register).
 *
 *   node scripts/followupsF0AckSettings.js           # CHECK — read-only
 *   node scripts/followupsF0AckSettings.js --apply   # insert the rows that are missing
 *
 * --apply inserts only MISSING rows, with the default wording (design §7,
 * ruling 10: the default stands unless SS changes it; ruling 14: every detail is
 * a setting). A row that already exists is the firm's choice and is never
 * changed — the run prints where it differs from the default. Refused: a row
 * whose key is spelled differently (app_settings.key ignores case, so it would
 * BE the row), a row flagged is_secret (step 52 could not read it), a default
 * the registry would refuse, and a missing fallback sender (email_automations,
 * sms_default_from — step 52 reads both). Rerunnable; ends on ONE GO / NO-GO.
 * One connection, lock_wait_timeout low.
 */
'use strict';

const path = require('path');
const registry = require('../lib/settingsRegistry');

const CMD = 'node scripts/followupsF0AckSettings.js';
const O = '{' + '{';
const C = '}' + '}';
const t = (name) => O + name + C;

// The default wording (ref/FOLLOWUPS_DESIGN.md §7, "Website, email (F0)" and
// "Website, text (F0)"), with the response time as its own setting.
const SEED = Object.freeze({
  web_ack_email_on: '1',
  web_ack_sms_on: '1',
  web_ack_sites: 'LSG,MDBL',
  web_ack_response_time: 'one business day',
  web_ack_email_subject: 'We received your message',
  web_ack_email_body:
    `Hello ${t('first_name')},\n\n` +
    `Thank you for contacting ${t('firm.name')}. This is an automated message to confirm that your inquiry reached us.\n\n` +
    `Someone from our office will contact you within ${t('response_time')}. If it is urgent, please call us at ${t('firm.phone')}.\n\n` +
    'Please do not reply with confidential details. This message is not legal advice and does not make us your attorneys.\n\n' +
    t('firm.name'),
  web_ack_sms_body:
    `${t('firm.name')}: we received your inquiry and will contact you within ${t('response_time')}. ` +
    `Urgent? Call ${t('firm.phone')}. This is an automated message. Reply STOP to opt out.`,
  web_ack_email_from: '',
  web_ack_sms_from: '',
});
const FALLBACKS = Object.freeze(['email_automations', 'sms_default_from']);

async function readRows(conn, keys) {
  const [rows] = await conn.query(
    'SELECT `key`, `value`, is_secret FROM app_settings WHERE `key` IN (?)', [keys]);
  return rows.map((r) => ({ key: String(r.key), value: r.value == null ? null : String(r.value), is_secret: Number(r.is_secret) }));
}

/** Throws unless every row found is spelled exactly and not secret. → Map key → row. */
function vet(rows, keys) {
  const byKey = new Map();
  for (const r of rows) {
    const want = keys.find((k) => k.toLowerCase() === r.key.toLowerCase().trimEnd());
    if (r.key !== want) throw new Error(`app_settings holds "${r.key}", which is the row of ${want} (the key column ignores case and trailing spaces) — rename or delete it first`);
    if (r.is_secret) throw new Error(`app_settings.${r.key} is flagged is_secret — a {{setting.${r.key}}} never resolves a secret, so step 52 would fail. Clear the flag in the SU console first`);
    byKey.set(r.key, r);
  }
  return byKey;
}

async function run(conn, { apply = false, log = console.log } = {}) {
  for (const [k, v] of Object.entries(SEED)) {
    if (!registry.isRegistered(k)) throw new Error(`${k} is not registered in lib/settingsRegistry.js — this script belongs to the F0 slice that registers it`);
    const ok = registry.validate(k, v);
    if (ok !== true) throw new Error(`the default for ${k} fails its own registry check: ${ok}`);
  }
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const keys = Object.keys(SEED);

  const fb = vet(await readRows(conn, FALLBACKS), FALLBACKS);
  const noFallback = FALLBACKS.filter((k) => !fb.has(k));
  if (noFallback.length) throw new Error(`missing ${noFallback.join(', ')} — step 52 reads it as the default sender; set it in Config → Firm → Senders first`);
  log(`fallback senders: email_automations = ${fb.get('email_automations').value || '(blank)'}, sms_default_from = ${fb.get('sms_default_from').value || '(blank)'}`);

  let have = vet(await readRows(conn, keys), keys);
  const missing = keys.filter((k) => !have.has(k));
  for (const k of keys) {
    if (!have.has(k)) { log(`  · ${k}: missing — --apply inserts the default`); continue; }
    const v = have.get(k).value;
    log(v === SEED[k] ? `  ✓ ${k}: present, the default` : `  ✓ ${k}: present, the firm's own value (kept): ${JSON.stringify(v)}`);
  }

  if (!apply) {
    log(missing.length
      ? `\nGO — CHECK passed, nothing written. --apply inserts ${missing.length} row(s): ${missing.join(', ')}. Next: ${CMD} --apply`
      : '\nGO — CHECK passed: every acknowledgement setting exists; nothing for --apply to do.');
    return { ok: true, missing };
  }

  if (missing.length) {
    await conn.query('START TRANSACTION');
    try {
      for (const k of missing) {
        await conn.query('INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) VALUES (?, ?, 0, 1)', [k, SEED[k]]);
      }
      await conn.query('COMMIT');
    } catch (err) {
      await conn.query('ROLLBACK').catch(() => {});
      throw err;
    }
    for (const k of missing) log(`  ✓ inserted ${k}`);
  }

  // End state, read fresh: every key present, exactly spelled, not secret; the
  // rows this run inserted hold the default byte for byte.
  have = vet(await readRows(conn, keys), keys);
  const still = keys.filter((k) => !have.has(k));
  if (still.length) throw new Error(`after the run, still missing: ${still.join(', ')}`);
  for (const k of missing) {
    if (have.get(k).value !== SEED[k]) throw new Error(`${k} reads back ${JSON.stringify(have.get(k).value)}, not the default`);
  }
  log(`\nGO — all ${keys.length} acknowledgement settings exist (${missing.length} inserted, ${keys.length - missing.length} kept). Next: the wf 27 v13 draft snippet, then the publish snippet.`);
  return { ok: true, missing };
}

module.exports = { run, SEED, FALLBACKS };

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
      for (const k of ['host', 'user', 'password', 'database']) {
        if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
      }
      conn = mysql.createConnection({
        host: process.env.host, user: process.env.user, password: process.env.password,
        database: process.env.database, timezone: 'Z', connectTimeout: 15_000,
      }).promise();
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
