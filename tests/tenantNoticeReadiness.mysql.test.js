// tests/tenantNoticeReadiness.mysql.test.js
//
/**
 * scripts/tenantNoticeReadiness.js on REAL MySQL (tenancy R3): a GO from that
 * script is what the operator reads before env OPERATOR_NOTICES is set, so
 * its SQL — the table inventory, the settings read, the two sender questions
 * it borrows from scripts/tenantAlertReadiness.js, and the phone line joined
 * to its credential — is run here by the engine, on the five tables as
 * ref/database.sql defines them. tests/tenantNoticeReadiness.test.js is the
 * same script over scripted rows (every branch); this file is the proof that
 * the statements mean on MySQL what those rows assume.
 *
 * ── GATED ON YC_TEN_R3_MYSQL_URL — SKIPPED OTHERWISE ───────────────────────
 *   YC_TEN_R3_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_ten_r3_notice_test \
 *     npx jest tests/tenantNoticeReadiness.mysql.test.js --runInBand
 * A scratch server only, and a database of this twin's OWN (no other family
 * shares it). The URL is judged ONCE, at module scope, by
 * tests/helpers/twinUrl.js checkTwinUrl(); with any check failing the whole
 * suite is SKIPPED: no hook runs, no connection is opened. The database is
 * created when it is not there and dropped afterwards only when this run
 * created it. beforeAll drops and rebuilds the five tables the script reads
 * (app_settings, email_credentials, email_log, phone_lines, credentials);
 * every test empties them first, so the tests hold in any order. It changes
 * no server global, and every statement and hook carries a time limit.
 *
 * Addresses and numbers are made up (example.test, 555-01xx).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const notices = require('../scripts/tenantNoticeReadiness');
const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEN_R3_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEN_R3_MYSQL_URL) {
  console.warn(`[tenantNoticeReadiness.mysql] YC_TEN_R3_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;

const ER_DB_CREATE_EXISTS = 1007;
const HOOK_MS = 30_000;
const STATEMENT_MS = 10_000;
const TO = 'ops@inbox.example.test';
const AUTO = 'robot@sender.example.test';
const TEXTS = 'texts for a critical alert';
const MAIL = { email_it: TO, email_automations: AUTO, firm_timezone: 'America/Chicago' };
const NUMBERS = { alert_critical_sms_to: '+1 (555) 555-0111, 5555550112' };

d('scripts/tenantNoticeReadiness.js on real MySQL', () => {
  let root = null;
  let conn = null;
  let createdDb = false;
  const database = TWIN.ok ? TWIN.config.database : null;

  const open = async (db) => {
    if (!TWIN.ok) throw new Error('tenantNoticeReadiness.mysql: no vetted URL — refusing to connect');
    const { host, port, user, password } = TWIN.config;
    return mysql.createConnection({ host, port, user, password, database: db || undefined, timezone: 'Z', connectTimeout: STATEMENT_MS });
  };
  const sql = (text, values) => conn.query({ sql: text, values, timeout: STATEMENT_MS });
  const createOf = (table) => {
    const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
    const m = dump.match(new RegExp('CREATE TABLE `' + table + '` \\([\\s\\S]*?\\n\\) ENGINE[^\\n]*;\\n'));
    if (!m) throw new Error(`ref/database.sql has no CREATE TABLE for ${table}`);
    return m[0];
  };
  const settings = async (rows) => {
    for (const [k, v] of Object.entries(rows)) {
      await sql('DELETE FROM app_settings WHERE `key` = ?', [k]);
      await sql('INSERT INTO app_settings (`key`, `value`) VALUES (?, ?)', [k, v]);
    }
  };
  /** Mail that passes: a plain SMTP sender with an encrypted password, and one accepted send. */
  const mailReady = async () => {
    await settings(MAIL);
    await sql("INSERT INTO email_credentials (id, email, provider, bulk_ok, smtp_host, smtp_port, smtp_user, smtp_pass, from_name) VALUES (3, ?, 'smtp', 0, 'smtp.relay.example.test', 465, ?, 'ENCv1:xxxx', 'Robot')", [AUTO, AUTO]);
    await sql("INSERT INTO email_log (id, source, from_email, to_email, message_id, processed_at) VALUES (1, 'outbound-smtp', ?, ?, '<a@relay.example.test>', UTC_TIMESTAMP())", [AUTO, TO]);
  };
  const line = (over = {}) => sql('INSERT INTO phone_lines (id, phone_number, provider, active, credential_id) VALUES (2, ?, ?, ?, ?)', [
    over.number || '5555550113', 'quo', over.active === undefined ? 1 : over.active, over.credential === undefined ? 9 : over.credential,
  ]);
  const credential = () => sql("INSERT INTO credentials (id, name, type) VALUES (9, 'phone', 'bearer')");
  const check = async () => {
    const lines = [];
    const r = await notices.run(conn, { say: (l) => lines.push(l), masterDb: 'no_such_registry_x' });
    return { ...r, lines, failed: r.checks.filter((c) => c.required && !c.ok).map((c) => c.name), texts: (r.checks.find((c) => c.name === TEXTS) || {}).text };
  };

  beforeAll(async () => {
    root = await open(null);
    try {
      await root.query({ sql: `CREATE DATABASE \`${database}\``, timeout: STATEMENT_MS });
      createdDb = true;
    } catch (e) {
      if (e.errno !== ER_DB_CREATE_EXISTS) throw e;
    }
    conn = await open(database);
    for (const t of notices.TABLES) await sql(`DROP TABLE IF EXISTS \`${t}\``);
    for (const t of notices.TABLES) await sql(createOf(t));
  }, HOOK_MS);

  beforeEach(async () => {
    for (const t of notices.TABLES) await sql(`DELETE FROM \`${t}\``);
  }, HOOK_MS);

  afterAll(async () => {
    try {
      if (conn) {
        for (const t of notices.TABLES) await sql(`DROP TABLE IF EXISTS \`${t}\``).catch(() => {});
        await conn.end().catch(() => {});
      }
      if (root) {
        if (createdDb) await root.query({ sql: `DROP DATABASE IF EXISTS \`${database}\``, timeout: STATEMENT_MS }).catch(() => {});
        await root.end().catch(() => {});
      }
    } finally { conn = null; root = null; }
  }, HOOK_MS);

  test('an empty schema: the tables are there and nothing else — NO-GO, texts named in the last line', async () => {
    const r = await check();
    expect(r.ok).toBe(false);
    expect(r.failed).toEqual(['the recipient', 'the sender is named', 'the sender can send', 'the sender: a send was accepted', 'the time zone', TEXTS]);
    expect(r.checks[0]).toEqual({ name: 'the tables', ok: true, required: true, text: '5 of 5 a notice reads are there' });
    expect(r.line).toMatch(/^NO-GO — the tenant of schema [a-z0-9_]+_test cannot send the operator's notices yet: 6 of 7 required checks fail /);
    expect(r.line).toContain('TEXTS: a critical alert texts today and would NOT once this tenant is the operator.');
  }, HOOK_MS);

  test('a table missing, or a view in its place: the inventory sees it and stops', async () => {
    await sql('DROP TABLE `phone_lines`');
    try {
      const r = await check();
      expect(r.ok).toBe(false);
      expect(r.failed).toEqual(['the tables']);
      expect(r.checks[0].text).toBe('this schema has no `phone_lines`');
      // a view of that name is not the table
      await sql('CREATE VIEW `phone_lines` AS SELECT 1 AS id');
      expect((await check()).failed).toEqual(['the tables']);
    } finally {
      await sql('DROP VIEW IF EXISTS `phone_lines`');
      await sql(createOf('phone_lines'));
    }
  }, HOOK_MS);

  test('mail in order and no line to text from: the one failing check is the texts', async () => {
    await mailReady();
    await settings(NUMBERS);
    const r = await check();
    expect(r.failed).toEqual([TEXTS]);
    expect(r.texts).toMatch(/^neither sms_staff_from nor sms_default_from is set — no line to text from\. /);
    await settings({ sms_staff_from: '+15555550113' });
    const named = await check();
    expect(named.failed).toEqual([TEXTS]);
    expect(named.texts).toMatch(/^sms_staff_from \(…13\) is not a phone line of this tenant /);
  }, HOOK_MS);

  test('a line whose credential this tenant does not hold, and one with none', async () => {
    await mailReady();
    await settings({ ...NUMBERS, sms_staff_from: '+15555550113' });
    await line();
    const r = await check();
    expect(r.failed).toEqual([TEXTS]);
    expect(r.texts).toMatch(/^phone line 2 names credential 9, which this tenant does not hold\. /);
    await sql('UPDATE phone_lines SET credential_id = NULL WHERE id = 2');
    expect((await check()).texts).toMatch(/^phone line 2 has no credential\. /);
  }, HOOK_MS);

  test('an inactive line', async () => {
    await mailReady();
    await settings({ ...NUMBERS, sms_staff_from: '+15555550113' });
    await credential();
    await line({ active: 0 });
    const r = await check();
    expect(r.failed).toEqual([TEXTS]);
    expect(r.texts).toMatch(/^phone line 2 is inactive\. /);
  }, HOOK_MS);

  test('a line setting of blank characters is the line the alert takes: NO-GO though sms_default_from names a good line', async () => {
    await mailReady();
    await credential();
    await line();
    await settings({ ...NUMBERS, sms_staff_from: '  ', sms_default_from: '5555550113' });
    // what the alert reads: the stored value, as MySQL hands it back — still blank characters, still truthy
    const [[stored]] = await sql('SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1', ['sms_staff_from']);
    expect(stored.value).toBe('  ');
    const r = await check();
    expect(r.ok).toBe(false);
    expect(r.failed).toEqual([TEXTS]);
    expect(r.texts).toMatch(/^sms_staff_from holds blank characters only — the alert takes that row as its line \(it does not go on to sms_default_from\) and the text fails; /);
    // an EMPTY row is not taken: the alert goes on to sms_default_from, and so does the check
    await settings({ sms_staff_from: '' });
    const next = await check();
    expect(next.ok).toBe(true);
    expect(next.texts).toContain('setting sms_default_from');
  }, HOOK_MS);

  test('everything in place: GO, 7 of 7, and no address or number in full', async () => {
    await mailReady();
    await credential();
    await line();
    await settings({ ...NUMBERS, sms_staff_from: '+15555550113' });
    const r = await check();
    expect(r.failed).toEqual([]);
    expect(r.ok).toBe(true);
    expect(r.line).toMatch(/^GO — the tenant of schema [a-z0-9_]+_test can send the operator's notices, mail and texts: 7 of 7 required checks hold\. Nothing was changed\.$/);
    expect(r.texts).toBe('2 number(s) to text (…11, …12), from line 2 (quo, …13, setting sms_staff_from), active, its credential is there');
    const out = r.lines.join('\n');
    for (const whole of [TO, AUTO, '5555550111', '5555550112', '5555550113', 'ENCv1']) expect(out).not.toContain(whole);
    // read-only: the rows are as they were
    const [[n]] = await sql('SELECT (SELECT COUNT(*) FROM app_settings) AS s, (SELECT COUNT(*) FROM email_log) AS l, (SELECT COUNT(*) FROM phone_lines) AS p');
    expect([Number(n.s), Number(n.l), Number(n.p)]).toEqual([5, 1, 1]);
  }, HOOK_MS);

  test('a sender stored with a plain password, and a latest send that failed: the borrowed questions on the engine', async () => {
    await mailReady();
    await credential();
    await line();
    await settings({ ...NUMBERS, sms_staff_from: '+15555550113' });
    await sql("INSERT INTO email_log (id, source, from_email, to_email, message_id, processed_at) VALUES (2, 'outbound-smtp', ?, ?, 'FAILED-1', UTC_TIMESTAMP())", [AUTO, TO]);
    expect((await check()).failed).toEqual(['the sender: a send was accepted']);
    await sql("UPDATE email_credentials SET smtp_pass = 'plain' WHERE id = 3");
    expect((await check()).failed).toEqual(['the sender can send', 'the sender: a send was accepted']);
  }, HOOK_MS);
});
