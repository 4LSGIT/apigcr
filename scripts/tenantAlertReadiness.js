#!/usr/bin/env node
// scripts/tenantAlertReadiness.js
//
/**
 * Can this tenant deliver alert mail? (tenancy R2b) — READ-ONLY, always.
 *
 * One question per thing lib/alerting.js needs before a failure digest leaves
 * a tenant's database, each answered yes or no from that tenant's own rows,
 * and ONE last line: GO "can deliver alert mail" or NO-GO naming what is
 * missing. It is the gate before the operator's alerts are moved to a tenant
 * (the platform tenant: ref/TENANCY_RUNBOOK.md, "Alert mail on the platform
 * tenant"). SELECTs only; there is no --apply.
 *
 * WHAT IS ASKED (✓ / ✗ are required for GO; `note` lines never decide it)
 *   the tables            scheduled_jobs, app_settings, system_alerts,
 *                         alert_state, email_credentials, email_log
 *   the sweep is scheduled exactly one recurring job that is the internal
 *                         function run_error_sweep (scripts/
 *                         tenantAlertSweepSeed.js reads it the same way),
 *                         active, pending or running, and not overdue by more
 *                         than an hour — i.e. the job pass reaches this tenant
 *   the sweep is healthy  alert_last_sweep_at within the last 45 minutes. The
 *                         sweep writes it only after a run in which every scan
 *                         worked and no digest failed or was held, so a stale
 *                         one is also what a failing send looks like
 *   recipients            alert_recipients names at least one address, and
 *                         every entry is shaped like one
 *   the sender is named   alert_from_email, else email_automations — FROM A
 *                         ROW. The environment's AUTO_EMAIL answers for the
 *                         environment-wired tenant only and is not counted
 *                         here: this check is for a tenant that stands alone
 *   the sender can send   one email_credentials row under that address: plain
 *                         SMTP (the alert path must not depend on Connections
 *                         — lib/alerting.js header), not a marketing (bulk)
 *                         sender, with host, port, user, a display name and a
 *                         password stored ENCRYPTED. Yes or no — the password
 *                         is never read out of the database by this script
 *   a send was accepted   the latest outgoing row of that sender in email_log
 *                         is a send the relay accepted, not a FAILED one: the
 *                         Test button on the sender proves the login works
 *   the time zone         firm_timezone is a zone this runtime knows. Without
 *                         it a tenant other than the wired one has its digest
 *                         HELD (lib/alerting.js closedNow)
 *   notes                 app_url (the links in the mail), an enabled
 *                         superuser (the Acknowledge / Resolve buttons), the
 *                         SMS fallback, what is waiting to be digested
 *
 * WHAT IS PRINTED. Never a secret, and no whole address: an address is shown
 * as its first letter and its domain (a***@example.test).
 *
 * WHAT IT CANNOT KNOW: that the mail arrived. A relay's "accepted" is a
 * handoff (services/adapters/email/smtp.js); the inbox is the operator's eyes.
 *
 * USAGE (root through the Auth Proxy, or any account that reads the schema):
 *   node scripts/tenantAlertReadiness.js --database <schema> [--master <registry schema>]
 * Without --database it reads env `database`; the port is env `port`. The
 * registry is asked only for the tenant's id and slug, to name it in the last
 * line; when it cannot be read the schema's name stands in.
 */
'use strict';

const path = require('path');

const DEFAULT_MASTER = 'yc_master';
const NAME_RE = /^[A-Za-z0-9_]{1,64}$/;
const STATEMENT_MS = 30_000;
const TABLES = Object.freeze(['scheduled_jobs', 'app_settings', 'system_alerts', 'alert_state', 'email_credentials', 'email_log']);
const SETTINGS = Object.freeze(['alert_recipients', 'alert_from_email', 'email_automations', 'alert_critical_sms_to', 'sms_staff_from', 'sms_default_from', 'alert_last_sweep_at', 'firm_timezone', 'app_url']);
const HEARTBEAT_MAX_MIN = 45;        // three of the sweep's 15-minute ticks
const OVERDUE_MAX_MIN = 60;          // a due sweep nobody has run for this long: the job pass is not reaching the tenant
const ADDRESS_RE = /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/;
const ENCRYPTED_PREFIX = 'ENCv1:';   // lib/credentialCrypto.js — the prefix is all this script looks at

const q = (name) => '`' + String(name).replace(/`/g, '``') + '`';
const codeOf = (err) => String((err && err.code) || 'ERROR').slice(0, 64);

/** a***@domain — never the whole address. Anything that is not an address: its length only. */
function mask(address) {
  const s = String(address == null ? '' : address).trim();
  const at = s.lastIndexOf('@');
  if (at < 1 || at === s.length - 1 || /[\s,<>]/.test(s)) return `(${s.length} characters, not an address)`;
  return `${s[0]}***@${s.slice(at + 1)}`;
}

function zoneKnown(zone) {
  if (typeof zone !== 'string' || zone.trim() === '') return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; } catch (_) { return false; }
}

/**
 * Can the sender stored under `from` send? → { ok, text }. One SELECT; the
 * password column is never selected: the engine answers the two questions
 * asked of it. Shared with scripts/tenantNoticeReadiness.js (the operator's
 * notices leave through the same kind of sender).
 */
async function senderState(send, from) {
  const senders = await send(
    `SELECT id, provider, bulk_ok, smtp_host, smtp_port, smtp_user, from_name,
              (smtp_pass IS NOT NULL AND smtp_pass <> '') AS has_pass, (LEFT(smtp_pass, ?) = ?) AS pass_encrypted
         FROM email_credentials WHERE email = ?`, [ENCRYPTED_PREFIX.length, ENCRYPTED_PREFIX, from]);
  if (senders.length === 0) return { ok: false, text: `no sender is stored under ${mask(from)} (Admin → Channels → Senders) — a send fails with "No credentials found for sender"` };
  if (senders.length > 1) return { ok: false, text: `${senders.length} senders are stored under ${mask(from)}` };
  const s = senders[0];
  const wrong = [];
  if (Number(s.bulk_ok) !== 0) wrong.push('it is a marketing (bulk) sender, which no alert may leave through');
  if (String(s.provider) !== 'smtp') wrong.push(`its provider is ${String(s.provider).slice(0, 20)}, not smtp — the alert path must not depend on Connections`);
  else {
    if (!String(s.smtp_host || '').trim()) wrong.push('no SMTP host');
    if (!(Number(s.smtp_port) > 0)) wrong.push('no SMTP port');
    if (!String(s.smtp_user || '').trim()) wrong.push('no SMTP user');
    if (!Number(s.has_pass)) wrong.push('no password is stored');
    else if (!Number(s.pass_encrypted)) wrong.push('its password is not stored encrypted (the sender refuses to send)');
  }
  if (!String(s.from_name || '').trim()) wrong.push('no display name');
  if (wrong.length) return { ok: false, text: `sender ${s.id}: ${wrong.join('; ')}` };
  return { ok: true, text: `sender ${s.id}: plain SMTP, host, port, user and display name set, password stored encrypted` };
}

/** Was the latest send from `from` accepted by the relay? → { ok, text }. One SELECT. */
async function acceptedState(send, from) {
  const sent = await send("SELECT message_id, to_email, processed_at FROM email_log WHERE source = 'outbound-smtp' AND from_email = ? ORDER BY id DESC LIMIT 1", [from]);
  if (!sent.length) return { ok: false, text: `nothing has been sent from ${mask(from)} yet — press Test on the sender (Admin → Channels → Senders)` };
  if (/^FAILED-/.test(String(sent[0].message_id))) return { ok: false, text: `the latest send from ${mask(from)} FAILED — the reason is in that email_log row's delivery_info; press Test on the sender after fixing it` };
  return { ok: true, text: `the relay accepted the latest send from ${mask(from)} (to ${String(sent[0].to_email || '').split(',').map((a) => mask(a)).join(', ')})` };
}

/**
 * → { ok, line, checks: [{ name, ok, required, text }] }
 * `now`: the moment the heartbeat and the job's due time are measured from.
 */
async function run(conn, { say = console.log, masterDb = DEFAULT_MASTER, now = new Date() } = {}) {
  const sweep = require('./tenantAlertSweepSeed');   // lazy: the same reading of "the sweep's job", and no app module
  const checks = [];
  const yes = (name, text) => { checks.push({ name, ok: true, required: true, text }); say(`  ✓ ${name}: ${text}`); };
  const no = (name, text) => { checks.push({ name, ok: false, required: true, text }); say(`  ✗ ${name}: ${text}`); };
  const note = (name, text) => { checks.push({ name, ok: true, required: false, text }); say(`  note — ${name}: ${text}`); };
  const end = (ok, line) => { say(line); return { ok, line, checks }; };
  const send = async (sql, values) => (await conn.query({ sql, values, timeout: STATEMENT_MS }))[0];

  const [who] = await send('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say('\n=== Can this tenant deliver alert mail? — CHECK (read-only) ===\n');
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
    return end(false, `NO-GO — ${whose} cannot deliver alert mail: its schema lacks a table the alert path reads (above) — a missed migration. Nothing else was read.`);
  }
  yes('the tables', `${TABLES.length} of ${TABLES.length} the alert path reads are there`);

  const rows = await send('SELECT `key` AS k, `value` AS v FROM app_settings WHERE `key` IN (?)', [SETTINGS]);
  const setting = new Map(rows.map((r) => [String(r.k).toLowerCase(), r.v == null ? '' : String(r.v)]));
  const val = (k) => (setting.get(k) || '').trim();

  // ── the sweep is scheduled ──
  const st = await sweep.sweepState(send);
  if (st.strange.length) no('the sweep is scheduled', `${st.strange.length} recurring job(s) name the sweep in a shape that is not understood (job ${st.strange.map((r) => r.id).join(', ')})`);
  else if (st.sweeps.length === 0) no('the sweep is scheduled', 'no recurring job runs run_error_sweep — seed it: node scripts/tenants.js migrate scripts/tenantAlertSweepSeed.js --apply');
  else if (st.sweeps.length > 1) no('the sweep is scheduled', `${st.sweeps.length} recurring jobs run run_error_sweep (jobs ${st.sweeps.map((r) => r.id).join(', ')}) — every digest would be built twice`);
  else {
    const j = st.sweeps[0];
    const stopped = [];
    if (Number(j.active) !== 1) stopped.push('paused');
    if (!sweep.LIVE_STATUS.includes(String(j.status))) stopped.push(`status ${String(j.status).slice(0, 20)}`);
    const due = j.scheduled_time instanceof Date ? j.scheduled_time.getTime() : Date.parse(`${String(j.scheduled_time).replace(' ', 'T')}Z`);
    const overdueMin = Number.isFinite(due) ? Math.floor((now.getTime() - due) / 60000) : NaN;
    if (stopped.length) no('the sweep is scheduled', `job ${j.id} is ${stopped.join(', ')} — it does not run`);
    else if (!Number.isFinite(overdueMin)) no('the sweep is scheduled', `job ${j.id} has no readable due time`);
    else if (overdueMin > OVERDUE_MAX_MIN) no('the sweep is scheduled', `job ${j.id} has been due for ${overdueMin} minutes and nothing ran it — the job pass is not reaching this tenant (is it active?)`);
    else yes('the sweep is scheduled', `job ${j.id}, ${String(j.recurrence_rule).slice(0, 40)}, active, ${overdueMin > 0 ? `due ${overdueMin} min ago` : 'next run ahead'}`);
  }

  // ── the sweep is healthy ──
  const beat = Date.parse(val('alert_last_sweep_at'));
  if (!val('alert_last_sweep_at')) no('the sweep is healthy', 'alert_last_sweep_at was never written — no sweep has finished cleanly on this tenant yet');
  else if (!Number.isFinite(beat)) no('the sweep is healthy', 'alert_last_sweep_at is not a time');
  else {
    const age = Math.floor((now.getTime() - beat) / 60000);
    if (age > HEARTBEAT_MAX_MIN) no('the sweep is healthy', `the last clean sweep was ${age} minutes ago (more than ${HEARTBEAT_MAX_MIN}) — it is not running, a scan fails, or a digest failed or is held`);
    else if (age < -5) no('the sweep is healthy', `alert_last_sweep_at is ${-age} minutes in the future`);
    else yes('the sweep is healthy', `the last clean sweep was ${Math.max(age, 0)} minute(s) ago`);
  }

  // ── recipients ──
  const recipients = val('alert_recipients').split(',').map((s) => s.trim()).filter(Boolean);
  const badTo = recipients.filter((a) => !ADDRESS_RE.test(a));
  if (!recipients.length) no('recipients', 'alert_recipients is blank — alerts are recorded and nobody is mailed');
  else if (badTo.length) no('recipients', `${badTo.length} of ${recipients.length} entries of alert_recipients ${badTo.length === 1 ? 'is' : 'are'} not shaped like an address`);
  else yes('recipients', `${recipients.length}: ${recipients.map(mask).join(', ')}`);

  // ── the sender is named ──
  const fromKey = val('alert_from_email') ? 'alert_from_email' : val('email_automations') ? 'email_automations' : null;
  const from = fromKey ? val(fromKey) : '';
  if (!fromKey) no('the sender is named', 'alert_from_email is blank and there is no email_automations row — the environment\'s AUTO_EMAIL answers for the environment-wired tenant only');
  else if (!ADDRESS_RE.test(from)) no('the sender is named', `${fromKey} is not shaped like one address`);
  else yes('the sender is named', `${mask(from)} (setting ${fromKey})`);

  // ── the sender can send ──
  let senderOk = false;
  if (fromKey && ADDRESS_RE.test(from)) {
    const s = await senderState(send, from);
    senderOk = s.ok;
    (s.ok ? yes : no)('the sender can send', s.text);
  } else {
    no('the sender can send', 'not asked — no sender is named');
  }

  // ── a send was accepted ──
  if (senderOk) {
    const a = await acceptedState(send, from);
    (a.ok ? yes : no)('a send was accepted', a.text);
  } else {
    no('a send was accepted', 'not asked — the sender cannot send');
  }

  // ── the time zone ──
  if (!val('firm_timezone')) no('the time zone', 'firm_timezone is blank — a tenant other than the environment-wired one has its digest HELD without it');
  else if (!zoneKnown(val('firm_timezone'))) no('the time zone', 'firm_timezone is not a zone this runtime knows');
  else yes('the time zone', val('firm_timezone').slice(0, 64));

  // ── notes: what makes the mail better, and what is waiting ──
  note('links', val('app_url') ? 'app_url is set — the mail links to the run and its buttons have a host' : 'app_url is blank — the mail carries no link and no buttons');
  const users = await send("SELECT COUNT(*) AS n FROM users WHERE user_auth LIKE 'authorized%' AND FIND_IN_SET('su', REPLACE(COALESCE(roles, ''), ' ', '')) > 0");
  note('buttons', Number(users[0].n) > 0 ? `${Number(users[0].n)} enabled superuser(s) — Acknowledge / Resolve buttons can be minted` : 'no enabled superuser — the mail goes without Acknowledge / Resolve buttons');
  note('SMS fallback', val('alert_critical_sms_to') && (val('sms_staff_from') || val('sms_default_from')) ? 'a number to text and a line to text from are set' : 'not set up — when the mail fails nothing texts; a critical goes to the last-resort webhook only');
  const [open] = await send("SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM system_alerts WHERE digested_at IS NULL AND acked_at IS NULL AND resolved_at IS NULL AND severity IN ('error', 'critical')");
  note('waiting', Number(open.n) > 0 ? `${Number(open.n)} error/critical alert(s) not mailed yet, the oldest from ${open.oldest instanceof Date ? open.oldest.toISOString() : String(open.oldest)} (a group mailed in the last hours waits out its cooldown)` : 'no error or critical alert is waiting to be mailed');

  const required = checks.filter((c) => c.required);
  const failed = required.filter((c) => !c.ok);
  if (failed.length) return end(false, `NO-GO — ${whose} cannot deliver alert mail yet: ${failed.length} of ${required.length} required checks fail (${failed.map((c) => c.name).join('; ')}). Nothing was changed.`);
  return end(true, `GO — ${whose} can deliver alert mail: ${required.length} of ${required.length} required checks hold. Nothing was changed.`);
}

module.exports = { run, mask, zoneKnown, senderState, acceptedState, ADDRESS_RE, NAME_RE, STATEMENT_MS, TABLES, SETTINGS, HEARTBEAT_MAX_MIN, OVERDUE_MAX_MIN, DEFAULT_MASTER };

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
