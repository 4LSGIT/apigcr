#!/usr/bin/env node
// scripts/tenantNoticeReadiness.js
//
/**
 * Can this tenant send the operator's notices? (tenancy R3) — READ-ONLY, always.
 *
 * The gate before env OPERATOR_NOTICES=platform is set on the service
 * (ref/TENANCY_RUNBOOK.md, "Moving the operator's notices to the platform
 * tenant"). From then on a session's alert (POST /api/alert/it), a connected
 * AI app's alert, an issue report and a feature request of EVERY tenant are
 * sent as the tenant of this schema (lib/operatorNotice.js): to its mailbox,
 * from its senders, and — a critical alert — as a text from its phone line.
 * One question per thing those sends read, each answered yes or no from the
 * tenant's own rows, and ONE last line: GO or NO-GO naming what is missing.
 * SELECTs only; there is no --apply.
 *
 * A sibling of scripts/tenantAlertReadiness.js, not a section of it: that
 * one answers for the alert DIGEST (the sweep, alert_recipients) and gates
 * env ALERT_SINK; this one answers for the notices and gates a switch that is
 * set on another day. The sender questions are that script's own functions
 * (senderState, acceptedState), asked here too.
 *
 * WHAT IS ASKED (✓ / ✗ are required for GO; `note` lines never decide it)
 *   the tables            app_settings, email_credentials, email_log,
 *                         phone_lines, credentials
 *   the recipient         email_it names at least one address and every entry
 *                         is shaped like one. FROM A ROW: the environment's
 *                         IT_EMAIL and the first firm's literal answer the
 *                         environment-wired tenant only
 *   the sender is named   email_automations, from a row — what an issue
 *                         report and a feature request are sent from, and an
 *                         alert when alert_from_email is blank
 *   the sender can send   that address's email_credentials row (the alert
 *                         script's reading: plain SMTP, not a marketing
 *                         sender, password stored encrypted — yes or no, the
 *                         password is never read). Stricter than the mail
 *                         service asks of a notice: a notice about a broken
 *                         connection must not need one
 *   a send was accepted   the latest outgoing row of that sender in email_log
 *   the alert sender      alert_from_email, when it is set to another address:
 *                         the same three questions of it
 *   the time zone         firm_timezone is a zone this runtime knows. A notice
 *                         that can wait asks whether THIS tenant is open;
 *                         without a zone it is held and asked again for ever
 *   texts                 a critical alert is mailed AND texted. Asked: at
 *                         least one number in alert_critical_sms_to, every
 *                         entry shaped like one; a line to text from
 *                         (sms_staff_from, else sms_default_from) that is a
 *                         phone_lines row of this tenant, active, with a
 *                         credential that exists. Missing is a NO-GO named in
 *                         the last line — not a note: today a critical alert
 *                         texts, and once this tenant is the operator it
 *                         would be mailed only
 *   notes                 where a held notice waits
 *
 * WHAT IS PRINTED. Never a secret, no whole address and no whole number: an
 * address is its first letter and its domain (a***@example.test), a number
 * its last two digits.
 *
 * WHAT IT CANNOT KNOW: that a mail or a text arrived, that the phone
 * provider's login still works (the Test button on the line), and that this
 * tenant's settings are loaded in the running service (lib/operatorNotice.js
 * falls back to the wired tenant, and alerts, while they are not).
 *
 * USAGE (root through the Auth Proxy, or any account that reads the schema):
 *   node scripts/tenantNoticeReadiness.js --database <schema> [--master <registry schema>]
 * Without --database it reads env `database`; the port is env `port`. The
 * registry is asked only for the tenant's id and slug, to name it in the last
 * line; when it cannot be read the schema's name stands in.
 */
'use strict';

const path = require('path');
const { mask, zoneKnown, senderState, acceptedState, ADDRESS_RE, NAME_RE, STATEMENT_MS, DEFAULT_MASTER } = require('./tenantAlertReadiness');

const TABLES = Object.freeze(['app_settings', 'email_credentials', 'email_log', 'phone_lines', 'credentials']);
const SETTINGS = Object.freeze(['email_it', 'email_automations', 'alert_from_email', 'alert_critical_sms_to', 'sms_staff_from', 'sms_default_from', 'firm_timezone']);
const TEXTS = 'texts for a critical alert';

const q = (name) => '`' + String(name).replace(/`/g, '``') + '`';
const codeOf = (err) => String((err && err.code) || 'ERROR').slice(0, 64);
const digitsOf = (s) => String(s == null ? '' : s).replace(/\D/g, '');

/** A number as its last two digits — never the whole of it. Anything that is not a number: its length only. */
function maskNumber(number) {
  const d = digitsOf(number);
  if (d.length < 10 || d.length > 15) return `(${String(number == null ? '' : number).trim().length} characters, not a number)`;
  return `…${d.slice(-2)}`;
}

/** Is `s` shaped like a number the text service takes (services/phoneService.js normalizeE164)? */
function numberShaped(s) {
  const raw = String(s == null ? '' : s).trim();
  if (!/^\+?[\d\s().-]+$/.test(raw)) return false;
  const d = digitsOf(raw);
  return d.length === 10 || (d.length === 11 && d.startsWith('1')) || (raw.startsWith('+') && d.length >= 8 && d.length <= 15);
}

/** → { ok, line, checks: [{ name, ok, required, text }] } */
async function run(conn, { say = console.log, masterDb = DEFAULT_MASTER } = {}) {
  const checks = [];
  const yes = (name, text) => { checks.push({ name, ok: true, required: true, text }); say(`  ✓ ${name}: ${text}`); };
  const no = (name, text) => { checks.push({ name, ok: false, required: true, text }); say(`  ✗ ${name}: ${text}`); };
  const note = (name, text) => { checks.push({ name, ok: true, required: false, text }); say(`  note — ${name}: ${text}`); };
  const end = (ok, line) => { say(line); return { ok, line, checks }; };
  const send = async (sql, values) => (await conn.query({ sql, values, timeout: STATEMENT_MS }))[0];

  const [who] = await send('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say('\n=== Can this tenant send the operator\'s notices? — CHECK (read-only) ===\n');
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);
  if (!who.db) return end(false, 'NO-GO — no database is selected (--database <schema>, or env `database`). Nothing was read.');

  // Whose schema — asked of the registry only to NAME the tenant. Not being able to read it decides nothing.
  let whose = `the tenant of schema ${who.db}`;
  if (NAME_RE.test(String(masterDb))) {
    try {
      const owners = await send(`SELECT id, slug FROM ${q(masterDb)}.\`tenants\` WHERE db_name = ?`, [who.db]);
      if (owners.length === 1) whose = `tenant ${Number(owners[0].id)} (${String(owners[0].slug).slice(0, 63)})`;
      else say(`the registry ${masterDb} holds ${owners.length} tenants for this schema, not one — it is named by its schema below`);
    } catch (err) {
      say(`the registry ${masterDb} could not be read (${codeOf(err)}) — the tenant is named by its schema below`);
    }
  }
  say(`${whose}\n`);

  const have = new Set((await send("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ? AND table_type = 'BASE TABLE' AND table_name IN (?)", [who.db, TABLES])).map((r) => String(r.t)));
  const lacking = TABLES.filter((t) => !have.has(t));
  if (lacking.length) {
    no('the tables', `this schema has no ${lacking.map((t) => `\`${t}\``).join(', ')}`);
    return end(false, `NO-GO — ${whose} cannot send the operator's notices: its schema lacks a table a notice reads (above) — a missed migration. Nothing else was read.`);
  }
  yes('the tables', `${TABLES.length} of ${TABLES.length} a notice reads are there`);

  const rows = await send('SELECT `key` AS k, `value` AS v FROM app_settings WHERE `key` IN (?)', [SETTINGS]);
  const setting = new Map(rows.map((r) => [String(r.k).toLowerCase(), r.v == null ? '' : String(r.v)]));
  const val = (k) => (setting.get(k) || '').trim();

  // ── the recipient ──
  const to = val('email_it').split(',').map((s) => s.trim()).filter(Boolean);
  const badTo = to.filter((a) => !ADDRESS_RE.test(a));
  if (!to.length) no('the recipient', 'email_it is blank — the environment\'s IT_EMAIL and the first firm\'s own address answer the environment-wired tenant only: every notice would fail for want of a recipient');
  else if (badTo.length) no('the recipient', `${badTo.length} of ${to.length} entries of email_it ${badTo.length === 1 ? 'is' : 'are'} not shaped like an address`);
  else yes('the recipient', `${to.length}: ${to.map(mask).join(', ')} (setting email_it)`);

  // ── a sender: named, can send, a send was accepted ──
  const sender = async (label, key, blank) => {
    const from = val(key);
    if (!from) { no(`${label} is named`, blank); no(`${label} can send`, 'not asked — no sender is named'); no(`${label}: a send was accepted`, 'not asked — the sender cannot send'); return; }
    if (!ADDRESS_RE.test(from)) { no(`${label} is named`, `${key} is not shaped like one address`); no(`${label} can send`, 'not asked — no sender is named'); no(`${label}: a send was accepted`, 'not asked — the sender cannot send'); return; }
    yes(`${label} is named`, `${mask(from)} (setting ${key})`);
    const s = await senderState(send, from);
    (s.ok ? yes : no)(`${label} can send`, s.text);
    if (!s.ok) { no(`${label}: a send was accepted`, 'not asked — the sender cannot send'); return; }
    const a = await acceptedState(send, from);
    (a.ok ? yes : no)(`${label}: a send was accepted`, a.text);
  };
  await sender('the sender', 'email_automations', 'there is no email_automations row — the environment\'s AUTO_EMAIL answers for the environment-wired tenant only: an issue report and a feature request would not be mailed');
  if (val('alert_from_email') && val('alert_from_email').toLowerCase() !== val('email_automations').toLowerCase()) {
    await sender('the alert sender', 'alert_from_email', '');
  } else {
    note('the alert sender', val('alert_from_email') ? 'alert_from_email is the same address as email_automations' : 'alert_from_email is blank — an alert is sent from email_automations, like every other notice');
  }

  // ── the time zone ──
  if (!val('firm_timezone')) no('the time zone', 'firm_timezone is blank — a notice that can wait asks whether this tenant is open, and without a zone it is HELD and asked again every few minutes, for ever');
  else if (!zoneKnown(val('firm_timezone'))) no('the time zone', 'firm_timezone is not a zone this runtime knows');
  else yes('the time zone', val('firm_timezone').slice(0, 64));

  // ── texts for a critical alert ──
  const numbers = val('alert_critical_sms_to').split(',').map((s) => s.trim()).filter(Boolean);
  const badNumbers = numbers.filter((n) => !numberShaped(n));
  // The line is chosen as routes/api.alertIt.js and lib/alerting.js choose it: the first of the two rows that
  // is not empty, UNTRIMMED — a row of blank characters IS taken, and the text then fails; it is judged as taken.
  const stored = (k) => setting.get(k) || '';
  const lineKey = stored('sms_staff_from') ? 'sms_staff_from' : stored('sms_default_from') ? 'sms_default_from' : null;
  const wrong = [];
  if (!numbers.length) wrong.push('alert_critical_sms_to is blank — nobody to text');
  else if (badNumbers.length) wrong.push(`${badNumbers.length} of ${numbers.length} entries of alert_critical_sms_to ${badNumbers.length === 1 ? 'is' : 'are'} not shaped like a number`);
  let lineText = '';
  if (!lineKey) wrong.push('neither sms_staff_from nor sms_default_from is set — no line to text from');
  else {
    const ten = digitsOf(stored(lineKey)).slice(-10);   // services/phoneService.js tenDigit: how a line is looked up
    if (!stored(lineKey).trim()) wrong.push(`${lineKey} holds blank characters only — the alert takes that row as its line${lineKey === 'sms_staff_from' ? ' (it does not go on to sms_default_from)' : ''} and the text fails; clear it or set a number`);
    else if (ten.length !== 10) wrong.push(`${lineKey} is not a ten-digit number`);
    else {
      const lines = await send('SELECT l.id, l.provider, l.active, l.credential_id, (c.id IS NOT NULL) AS has_credential FROM phone_lines l LEFT JOIN credentials c ON c.id = l.credential_id WHERE l.phone_number = ?', [ten]);
      if (lines.length === 0) wrong.push(`${lineKey} (${maskNumber(ten)}) is not a phone line of this tenant (Admin → Channels → Phone lines) — a text fails with "No phone line found"`);
      else if (lines.length > 1) wrong.push(`${lines.length} phone lines are stored under ${maskNumber(ten)}`);
      else {
        const l = lines[0];
        if (Number(l.active) !== 1) wrong.push(`phone line ${l.id} is inactive`);
        if (!(Number(l.credential_id) > 0)) wrong.push(`phone line ${l.id} has no credential`);
        else if (!Number(l.has_credential)) wrong.push(`phone line ${l.id} names credential ${Number(l.credential_id)}, which this tenant does not hold`);
        lineText = `line ${l.id} (${String(l.provider).slice(0, 20)}, ${maskNumber(ten)}, setting ${lineKey})`;
      }
    }
  }
  if (wrong.length) no(TEXTS, `${wrong.join('; ')}. Today a critical alert is mailed AND texted; sent as this tenant it would be mailed only`);
  else yes(TEXTS, `${numbers.length} number(s) to text (${numbers.map(maskNumber).join(', ')}), from ${lineText}, active, its credential is there`);

  // ── notes ──
  note('a notice that waits', 'while this tenant is closed an info or warn alert, an issue report and a feature request wait as a job in THIS tenant\'s scheduled_jobs — its job pass must run (node scripts/tenantAlertReadiness.js asks that of the alert sweep); a critical alert never waits');

  const required = checks.filter((c) => c.required);
  const failed = required.filter((c) => !c.ok);
  const texts = failed.some((c) => c.name === TEXTS) ? ' TEXTS: a critical alert texts today and would NOT once this tenant is the operator.' : '';
  if (failed.length) return end(false, `NO-GO — ${whose} cannot send the operator's notices yet: ${failed.length} of ${required.length} required checks fail (${failed.map((c) => c.name).join('; ')}).${texts} Do not set OPERATOR_NOTICES. Nothing was changed.`);
  return end(true, `GO — ${whose} can send the operator's notices, mail and texts: ${required.length} of ${required.length} required checks hold. Nothing was changed.`);
}

module.exports = { run, maskNumber, numberShaped, TABLES, SETTINGS, TEXTS };

// ─────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const argv = process.argv.slice(2);
  let database = process.env.database;
  let masterDb = DEFAULT_MASTER;
  let bad = null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--database' && argv[i + 1] !== undefined) { database = argv[i + 1]; i += 1; }
    else if (argv[i] === '--master' && argv[i + 1] !== undefined) { masterDb = argv[i + 1]; i += 1; }
    else bad = argv[i];
  }
  if (bad === null && !NAME_RE.test(String(database || ''))) bad = `--database ${database === undefined ? '(none)' : database}`;
  if (bad === null && !NAME_RE.test(String(masterDb))) bad = `--master ${masterDb}`;
  if (bad !== null) {
    console.log(`Unknown or unusable argument: ${bad}\n\nNO-GO — pass --database <schema> (letters, digits, _) and, when the registry is not ${DEFAULT_MASTER}, --master <registry schema>. This script only reads; there is no --apply. Nothing was read.`);
    process.exit(1);
  }
  (async () => {
    let conn;
    try {
      const proxy = await ensureSqlProxy();
      if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      for (const k of ['host', 'user']) {
        if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
      }
      if (process.env.password === undefined) throw new Error('missing env var "password" (is .env present?)');
      conn = mysql.createConnection({
        host: process.env.host, port: process.env.port ? Number(process.env.port) : undefined,
        user: process.env.user, password: process.env.password,
        database, timezone: 'Z', connectTimeout: 15_000,
      }).promise();
      const r = await run(conn, { masterDb });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — could not ${conn ? 'finish' : 'connect'}. This script only reads; nothing was changed.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}
