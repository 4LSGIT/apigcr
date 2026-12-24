// tests/followupDigest.mysql.test.js
//
/**
 * Follow-ups F3 — the daily digest on a REAL MySQL engine
 * (services/followupDigestService.js; scripts/followupsF3Migrate.js;
 * scripts/followupsF3DryRender.js; POST /api/auth/update-profile;
 * ref/FOLLOWUPS_DESIGN.md §6 "Digest", §13 F3).
 *
 * Tables are lifted from ref/database.sql as they stand; the users columns and
 * followup_digests are built by the F3 migration script itself (--apply), so
 * the engine sees the shipped DDL — the UNIQUE (user_id, digest_date) the
 * once-a-day guarantee rests on, the SET and TIME columns as mysql2 reads them.
 * The sweep's own tables (for "a delivered digest opens and closes nothing")
 * are built by F1's migration script.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Its OWN *_test DB (it drops and rebuilds every table it touches):
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_followups_f3_test npx jest tests/followupDigest.mysql.test.js --runInBand
 * Server: UTC (--default-time-zone=+00:00), production sql_mode (no STRICT).
 *
 * MOCKED: lib/alerting's alert (no mail transport; calls are asserted),
 * lib/auth.jwtOrApiKey (the signed-in user comes from a test header).
 * STUBBED by jest.spyOn, never replaced: emailService.sendEmail (the send seam
 * — never a real send) and Hebcal behind global.fetch (the network;
 * fixed holiday lists). The module under test is not mocked.
 *
 * Fixture data is synthetic: 202-555 numbers, example.com / example.org
 * addresses, made-up names, case ids and docket numbers. No captured row.
 */
'use strict';

process.env.FIRM_TIMEZONE = 'America/Detroit';
jest.mock('../lib/alerting', () => ({ ...jest.requireActual('../lib/alerting'), alert: jest.fn(async () => ({ ok: true })) }));
jest.mock('../lib/auth.jwtOrApiKey', () => jest.fn((req, res, next) => { req.auth = { userId: Number(req.headers['x-test-user']) }; next(); }));

const mysql = require('mysql2/promise');
const express = require('express');
const { schemaFor } = require('./helpers/commsArchiveSchema');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[followupDigest.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
jest.setTimeout(30_000);

const LIST_TABLES = ['firm_blocks', 'followup_items', 'followup_events', 'contacts', 'cases', 'users', 'user_secrets', 'events', 'app_settings', 'scheduled_jobs',
  'email_credentials', 'system_alerts'];
const SWEEP_TABLES = ['mail_messages', 'phone_event_log', 'comms_transcripts', 'comms_media', 'contact_phones', 'contact_emails',
  'mailboxes', 'phone_lines', 'rc_messages_log', 'email_log', 'ai_calls', 'case_relate', 'tasks'];
const { FIRM, calendarData } = require('./helpers/closedDayRules');
const SETTINGS = {
  followup_digest_enabled: '1',
  followup_digest_subject: 'Follow-ups',
  followup_digest_default_days: 'Sunday,Monday,Tuesday,Wednesday,Thursday',
  followup_digest_default_time: '18:00',
  email_automations: 'automations@4lsg.com',
  email_domains: '@4lsg.com',
  app_url: 'https://app.example.com',
  firm_closed_days: JSON.stringify(FIRM),
};

let pool, svc, migrate, firmConfig, alerting, emailService, cal, sendSpy, hebcalSpy, holidays;
const q = async (sql, p) => (await pool.query(sql, p))[0];
const at = (iso) => new Date(iso);
const tick = (iso, deps = {}) => svc.runTick(pool, { now: at(iso), ...deps });
const ledger = () => q('SELECT user_id, DATE_FORMAT(digest_date, "%Y-%m-%d") AS d, state, attempts, error, shown, as_of, alerted_at FROM followup_digests ORDER BY id');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const failedAlerts = () => alerting.alert.mock.calls.filter((c) => c[1].kind === 'followup_digest_failed').map((c) => c[1]);

async function setSettings(over = {}) {
  const all = { ...SETTINGS, ...over };
  for (const [k, v] of Object.entries(all)) {
    if (v === null) await q('DELETE FROM app_settings WHERE `key` = ?', [k]);
    else await q('INSERT INTO app_settings (`key`, `value`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)', [k, v]);
  }
  firmConfig._test({ resetCache: true });
}

async function user(id, { on = 1, days = null, time = null, email = `u${id}@4lsg.com`, fname = `User${id}` } = {}) {
  await q(`INSERT INTO users (user, username, user_name, user_fname, user_lname, user_initials, user_auth, roles, ringcentral, email,
             followup_digest_on, followup_digest_days, followup_digest_time)
           VALUES (?, ?, ?, ?, 'Test', 'UT', 'authorized', 'staff', 0, ?, ?, ?, ?)`,
  [id, `u${id}`, `${fname} Test`, fname, email, on, days, time]);
}

async function item({ party = 'phone:2025550100', contact = null, kase = null, state = 'open', opened = '2026-12-01 15:00:00',
  channels = 'sms', category = 'client', want = 'Wants a call back.', priority = 'normal', owner = null, snooze = null }) {
  const r = await q(
    `INSERT INTO followup_items (party_key, contact_id, case_id, state, opened_at, last_inbound_at, channels, inbound_count,
       category, want, suggested_action, priority, owner_user_id, snooze_until)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 'Call back.', ?, ?, ?)`,
    [party, contact, kase, state, opened, opened, channels, category, want, priority, owner, snooze]);
  return r.insertId;
}
const bareCall = async (o) => {
  const id = await item({ category: 'unknown', want: null, channels: 'call', ...o });
  await q("INSERT INTO followup_events (item_id, actor, action, detail) VALUES (?, 'system', 'triaged', JSON_OBJECT('kept', 'bare_call'))", [id]);
  return id;
};

async function reset(over = {}) {
  for (const t of ['followup_items', 'followup_events', 'contacts', 'cases', 'users', 'events', 'followup_digests', 'system_alerts',
    ...SWEEP_TABLES.filter((t) => !['mailboxes', 'phone_lines'].includes(t))]) await q(`TRUNCATE TABLE \`${t}\``);
  await setSettings(over);
  sendSpy.mockReset().mockImplementation(async () => ({ ok: true }));
  alerting.alert.mockClear();
  holidays = [];
}

d('followup digest — real engine', () => {
  beforeAll(async () => {
    const dbName = TWIN.config.database;
    const root = await mysql.createConnection({ host: TWIN.config.host, port: TWIN.config.port, user: TWIN.config.user,
      password: TWIN.config.password });
    await root.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\``);
    await root.end();
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 10 });
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of [...LIST_TABLES, ...SWEEP_TABLES, 'followup_cursors', 'followup_digests']) await q(`DROP TABLE IF EXISTS \`${t}\``);
    const all = [...LIST_TABLES.filter((t) => !t.startsWith('followup_')), ...SWEEP_TABLES];
    const { creates, alters } = schemaFor(all);
    if (creates.length !== all.length) throw new Error(`schemaFor found ${creates.length} of ${all.length} tables`);
    for (const s of creates) await q(s);
    for (const s of alters) await q(s);
    // The dump is regenerated from the live schema, which has carried F3's users columns since the
    // migration ran (2026-12-10): drop them, so --apply below still builds them from the pre-F3 shape.
    for (const c of ['followup_digest_on', 'followup_digest_days', 'followup_digest_time']) {
      if ((await q("SELECT COUNT(*) n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = ?", [c]))[0].n) {
        await q(`ALTER TABLE users DROP COLUMN \`${c}\``);
      }
    }
    await q(`INSERT INTO mailboxes (id, address, domain, imap_host, imap_user, alias_of) VALUES (2, 'stuart@4lsg.com', '4lsg.com', 'h', 'u', NULL)`);
    firmConfig = require('../lib/firmConfig');
    firmConfig._test({ db: pool, resetCache: true });
    // The follow-up tables as F1 built them, then F3's columns, table and settings.
    const conn = await pool.getConnection();
    try {
      await require('../scripts/followupsF1Migrate').run(conn, { apply: true, log: () => {} });
      migrate = require('../scripts/followupsF3Migrate');
      const out = [];
      await migrate.run(conn, { apply: false, log: (l) => out.push(l) });
      expect(out[out.length - 1]).toMatch(/^\nGO — CHECK passed, nothing written\. --apply does 8 thing\(s\)/);
      expect((await q("SELECT COUNT(*) n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME LIKE 'followup\\_digest\\_%'"))[0].n).toBe(0);
      await migrate.run(conn, { apply: true, log: () => {} });
    } finally { conn.release(); }
    svc = require('../services/followupDigestService');
    alerting = require('../lib/alerting');
    emailService = require('../services/emailService');
    sendSpy = jest.spyOn(emailService, 'sendEmail');
    cal = require('../services/calendarService');
    hebcalSpy = jest.fn(async () => holidays);
    const realFetch = global.fetch;
    global.fetch = async (url, o) => (/hebcal/.test(String(url)) ? { ok: true, json: async () => ({ items: await hebcalSpy() }) } : realFetch(url, o));
  });
  afterAll(async () => { if (pool) await pool.end(); });

  // ── The migration ──────────────────────────────────────────────────────────
  describe('migration script', () => {
    test('--apply built the columns dark, the ledger with its UNIQUE key, and seeded the switch "0"; a rerun has nothing to do', async () => {
      const cols = Object.fromEntries((await q(
        "SELECT COLUMN_NAME n, COLUMN_TYPE t, IS_NULLABLE nl, COLUMN_DEFAULT df FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME LIKE 'followup\\_digest\\_%'"))
        .map((r) => [r.n, `${r.t}|${r.nl}|${r.df}`]));
      expect(cols).toEqual({
        followup_digest_on: 'tinyint(1)|NO|0',
        followup_digest_days: "set('Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday')|YES|null",
        followup_digest_time: 'time|YES|null',
      });
      const set = Object.fromEntries((await q("SELECT `key`, `value` FROM app_settings WHERE `key` LIKE 'followup\\_digest\\_%'")).map((r) => [r.key, r.value]));
      expect(set).toEqual(migrate.SEED);
      expect(set.followup_digest_enabled).toBe('0');
      const conn = await pool.getConnection();
      try {
        await q("INSERT INTO app_settings (`key`, `value`) VALUES ('followup_digest_subject', 'Our own') ON DUPLICATE KEY UPDATE `value` = 'Our own'");
        const out = [];
        await migrate.run(conn, { apply: true, log: (l) => out.push(l) });
        expect(out[out.length - 1]).toMatch(/^\nGO — the F3 schema and all 4 settings are in place \(0 inserted\).*runs BEFORE the backend/);
        expect((await q("SELECT `value` FROM app_settings WHERE `key` = 'followup_digest_subject'"))[0].value).toBe('Our own');   // kept
        // A second row for the same person and day is refused by the engine.
        await q("INSERT INTO followup_digests (user_id, digest_date, state, claimed_at) VALUES (1, '2026-12-10', 'sent', UTC_TIMESTAMP())");
        await expect(q("INSERT INTO followup_digests (user_id, digest_date, state, claimed_at) VALUES (1, '2026-12-10', 'claimed', UTC_TIMESTAMP())"))
          .rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
        await q('TRUNCATE TABLE followup_digests');
      } finally { conn.release(); }
    });

    test('--job: refuses while the switch is not "0", then adds the */5 row once (backend check stubbed)', async () => {
      const conn = await pool.getConnection();
      const ok = async () => ({ commit: 'a'.repeat(40) });
      try {
        await setSettings({ followup_digest_enabled: '1' });
        const e = await migrate.addJob(conn, { log: () => {}, backendCheck: ok }).catch((x) => x);
        expect(e.message).toMatch(/followup_digest_enabled reads "1", not "0"/);
        expect((await q("SELECT COUNT(*) n FROM scheduled_jobs WHERE idempotency_key = 'followup_digest'"))[0].n).toBe(0);
        await setSettings({ followup_digest_enabled: '0' });
        let calls = 0;
        const refuse = async () => { calls++; throw Object.assign(new Error('the live backend does not register followup_digest'), { next: 'x' }); };
        await expect(migrate.addJob(conn, { log: () => {}, backendCheck: refuse })).rejects.toThrow(/does not register followup_digest/);
        expect(calls).toBe(1);
        expect((await q("SELECT COUNT(*) n FROM scheduled_jobs WHERE idempotency_key = 'followup_digest'"))[0].n).toBe(0);
        const r = await migrate.addJob(conn, { log: () => {}, backendCheck: ok });
        const [job] = await q("SELECT type, recurrence_rule, active, max_attempts, data FROM scheduled_jobs WHERE idempotency_key = 'followup_digest'");
        expect(job).toMatchObject({ type: 'recurring', recurrence_rule: '*/5 * * * *', active: 1, max_attempts: 1 });
        expect(job.data).toEqual({ type: 'internal_function', params: {}, function_name: 'followup_digest' });
        const again = await migrate.addJob(conn, { log: () => {}, backendCheck: ok });
        expect(again.id).toBe(r.id);
        expect((await q("SELECT COUNT(*) n FROM scheduled_jobs WHERE idempotency_key = 'followup_digest'"))[0].n).toBe(1);
      } finally {
        await q("DELETE FROM scheduled_jobs WHERE idempotency_key = 'followup_digest'");
        conn.release();
      }
    });
  });

  // ── Who is due ─────────────────────────────────────────────────────────────
  describe('who is due (days, time, office calendar, firm zone, DST)', () => {
    beforeEach(() => reset());
    const sentTo = () => sendSpy.mock.calls.map((c) => c[1].to).sort();

    test('Thursday 6 PM EST: not before the slot, at it, and a late tick the same office day; once only', async () => {
      await user(1);   // firm defaults: Sun–Thu 18:00
      await item({ owner: 1 });
      expect((await tick('2026-12-10T22:55:00Z')).due).toBe(0);           // 17:55 Detroit
      expect(sendSpy).not.toHaveBeenCalled();
      const r = await tick('2026-12-10T23:00:00Z');                       // 18:00 Detroit
      expect(r).toMatchObject({ due: 1, sent: 1 });
      expect(sentTo()).toEqual(['u1@4lsg.com']);
      expect((await tick('2026-12-11T04:55:00Z')).skipped).toBe(1);       // 23:55 Detroit, same office day: already sent
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect((await ledger()).map((l) => [l.user_id, l.d, l.state])).toEqual([[1, '2026-12-10', 'sent']]);
    });

    test('a late tick still sends that office day; after office midnight the day is gone', async () => {
      await user(1, { days: 'Thursday' });
      await item({ owner: 1 });
      expect((await tick('2026-12-11T05:05:00Z')).due).toBe(0);           // 00:05 Friday Detroit: Thursday is over
      expect((await tick('2026-12-11T04:55:00Z')).sent).toBe(1);          // 23:55 Thursday Detroit
    });

    test('fixed hours, not candle-lighting: Friday 5 PM is open, Friday 6 PM and all of Saturday are closed; Sunday is open', async () => {
      await user(1, { days: 'Friday', time: '17:00' });
      await user(2, { days: 'Friday', time: '18:00' });
      await user(3, { days: 'Saturday', time: '12:00' });
      await user(4, { days: 'Saturday', time: '22:30' });   // after the old 10 PM window: Saturday is closed all day
      await user(5, { days: 'Sunday', time: '09:00' });
      await item({ owner: null });
      await tick('2026-12-11T22:30:00Z');    // Fri 17:30
      expect(sentTo()).toEqual(['u1@4lsg.com']);
      await tick('2026-12-12T00:00:00Z');    // Fri 19:00
      expect(sentTo()).toEqual(['u1@4lsg.com']);
      await tick('2026-12-13T04:00:00Z');    // Sat 23:00
      expect(sentTo()).toEqual(['u1@4lsg.com']);
      await tick('2026-12-13T15:00:00Z');    // Sun 10:00
      expect(sentTo()).toEqual(['u1@4lsg.com', 'u5@4lsg.com']);
      // a slot that came while the office was closed is on the record: the day is lost, nothing was sent
      expect((await ledger()).map((l) => [l.user_id, l.state, l.error])).toEqual([
        [1, 'sent', null], [2, 'closed', 'office_closed'], [3, 'closed', 'office_closed'], [4, 'closed', 'office_closed'], [5, 'sent', null]]);
      expect(sendSpy).toHaveBeenCalledTimes(2);
    });

    test('nothing is sent while the office is closed, even late: a Friday 17:00 slot sends at 17:05, not at 18:05; a failed 17:55 send is not retried at 18:00', async () => {
      await user(1, { days: 'Friday', time: '17:00' });
      await item({ owner: null });
      expect((await tick('2026-12-11T22:05:00Z')).sent).toBe(1);            // Fri 17:05
      await reset();
      await user(1, { days: 'Friday', time: '17:00' });
      await item({ owner: null });
      expect(await tick('2026-12-11T23:05:00Z')).toMatchObject({ due: 0, sent: 0, closed: 1 });   // Fri 18:05: the slot was open, now is not
      expect(sendSpy).not.toHaveBeenCalled();
      expect((await ledger()).map((l) => [l.state, l.error, l.attempts])).toEqual([['closed', 'office_closed', 0]]);
      expect((await tick('2026-12-11T23:10:00Z')).closed).toBe(0);         // recorded once
      expect(failedAlerts()).toEqual([]);                                   // nothing failed: no alert
      // a send that failed before the provider at 17:55 is not retried at 18:00; it alerts once
      await reset();
      await user(2, { days: 'Friday', time: '17:55' });
      await item({ owner: null });
      sendSpy.mockImplementation(async () => { throw new Error('No credentials found for sender: automations@4lsg.com'); });
      await tick('2026-12-11T22:55:00Z');                                   // Fri 17:55
      expect((await ledger()).map((l) => [l.state, l.attempts])).toEqual([['failed', 1]]);
      await tick('2026-12-11T23:00:00Z');                                   // Fri 18:00
      await tick('2026-12-11T23:05:00Z');
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect((await ledger())[0]).toMatchObject({ state: 'closed', attempts: 1, error: 'Error' });
      const failed = failedAlerts();
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({ severity: 'error', dedup_key: expect.stringMatching(/^followup_digest_failed:\d+$/) });   // not transient
      expect(failed[0].message).toMatch(/user 2 for 2026-12-11 was not sent: the send failed \(Error\) and the office closed/);
      expect(failed[0].message).not.toMatch(/@/);
    });

    test('people already done today are skipped before any calendar read; a retryable failure is still checked', async () => {
      await user(1);
      await item({ owner: 1 });
      await tick('2026-12-10T23:00:00Z');
      hebcalSpy.mockClear(); cal._reset();
      expect(await tick('2026-12-10T23:05:00Z')).toMatchObject({ due: 0, skipped: 1 });
      expect(hebcalSpy).not.toHaveBeenCalled();
      await q("UPDATE followup_digests SET state = 'failed', attempts = 1");
      expect((await tick('2026-12-10T23:10:00Z')).sent).toBe(1);
      expect(hebcalSpy).toHaveBeenCalled();
    });

    test('a disabled login, the automation role, user 0 and a user with no role get nothing, whatever their switch', async () => {
      await user(1);
      await user(2);
      await user(3);
      await user(4);
      await user(5);
      await q("UPDATE users SET user_auth = 'disabled' WHERE user = 2");
      await q("UPDATE users SET roles = 'automation' WHERE user = 3");
      await q('UPDATE users SET user = 0 WHERE user = 4');                 // the automations user, with a staff role
      await q("UPDATE users SET roles = '' WHERE user = 5");
      await item({ owner: null });
      expect(await tick('2026-12-10T23:00:00Z')).toMatchObject({ due: 1, sent: 1 });
      expect(sentTo()).toEqual(['u1@4lsg.com']);
      expect((await ledger()).map((l) => l.user_id)).toEqual([1]);
    });

    test('Yom Tov (from Hebcal): erev from 6 PM office time, the day itself closed; a Hebcal outage reads the stored dates, and without them sends nothing', async () => {
      cal._reset(); holidays = [{ date: '2027-04-22', category: 'holiday', title: 'Pesach I' }, { date: '2027-04-21', category: 'holiday', title: 'Erev Pesach' }];
      await user(1, { days: 'Wednesday', time: '17:00' });
      await user(2, { days: 'Wednesday', time: '18:00' });
      await user(3, { days: 'Thursday', time: '10:00' });
      await item({ owner: null });
      await tick('2027-04-21T21:05:00Z');    // Wed 17:05 EDT, erev: open until 6 PM
      expect(sentTo()).toEqual(['u1@4lsg.com']);
      await tick('2027-04-22T03:00:00Z');    // Wed 23:00 EDT: u2's 18:00 slot fell in erev
      await tick('2027-04-22T20:00:00Z');    // Thu 16:00 EDT: Yom Tov
      expect(sentTo()).toEqual(['u1@4lsg.com']);
      expect((await ledger()).map((l) => [l.user_id, l.d, l.state])).toEqual([
        [1, '2027-04-21', 'sent'], [2, '2027-04-21', 'closed'], [3, '2027-04-22', 'closed']]);
      hebcalSpy.mockImplementation(async () => { throw new Error('down'); }); cal._reset();
      try {
        await q('TRUNCATE TABLE followup_digests');
        sendSpy.mockClear();
        await expect(tick('2027-04-22T20:00:00Z')).rejects.toMatchObject({ code: 'CLOSED_DAYS_UNKNOWN' });
        expect(await ledger()).toEqual([]);     // nothing recorded: the next tick asks again
        await q("INSERT INTO app_settings (`key`, `value`) VALUES ('firm_calendar_data', ?)", [calendarData({ from: '2027-04-01', to: '2027-06-30', holidays: [['2027-04-22', 'Pesach I'], ['2027-04-23', 'Pesach II']] })]);
        firmConfig.invalidate(); await firmConfig.ensureLoaded();
        require('../services/closedHours')._reset();
        await tick('2027-04-22T20:00:00Z');
        expect((await ledger()).map((l) => [l.user_id, l.state])).toEqual([[3, 'closed']]);
        expect(sentTo()).toEqual([]);
      } finally { hebcalSpy.mockImplementation(async () => holidays); cal._reset(); require('../services/closedHours')._reset(); }
    });

    test('DST spring forward (2027-03-14): 6 PM is 22:00Z; a 02:30 slot (skipped hour) moves to 03:30 EDT', async () => {
      await user(1, { days: 'Sunday', time: '18:00' });
      await user(2, { days: 'Sunday', time: '02:30' });
      await item({ owner: null });
      await tick('2027-03-14T07:15:00Z');    // 03:15 EDT: 02:30 does not exist; the slot is 03:30
      expect(sentTo()).toEqual([]);
      await tick('2027-03-14T07:30:00Z');    // 03:30 EDT
      expect(sentTo()).toEqual(['u2@4lsg.com']);
      await tick('2027-03-14T21:55:00Z');    // 17:55 EDT
      expect(sentTo()).toEqual(['u2@4lsg.com']);
      await tick('2027-03-14T22:00:00Z');    // 18:00 EDT
      expect(sentTo()).toEqual(['u1@4lsg.com', 'u2@4lsg.com']);
    });

    test('DST fall back (2026-11-01): 6 PM is 23:00Z; a 01:30 slot is the SECOND 01:30 (Luxon: EST), sent once', async () => {
      await user(1, { days: 'Sunday', time: '18:00' });
      await user(2, { days: 'Sunday', time: '01:30' });
      await item({ owner: null });
      await tick('2026-11-01T05:30:00Z');    // 01:30 EDT (the first): not yet
      expect(sentTo()).toEqual([]);
      await tick('2026-11-01T06:30:00Z');    // 01:30 EST (the second)
      expect(sentTo()).toEqual(['u2@4lsg.com']);
      const r = await tick('2026-11-01T06:35:00Z');
      expect(r.skipped).toBe(1);
      expect(sentTo()).toEqual(['u2@4lsg.com']);
      await tick('2026-11-01T22:55:00Z');    // 17:55 EST
      expect(sentTo()).toEqual(['u2@4lsg.com']);
      await tick('2026-11-01T23:00:00Z');    // 18:00 EST
      expect(sentTo()).toEqual(['u1@4lsg.com', 'u2@4lsg.com']);
    });

    test('switched off, no email, the global switch "0", an empty day list: nothing is sent and nothing claimed', async () => {
      await user(1, { on: 0 });
      await user(2, { email: '' });
      await user(3, { days: '' });           // '' = no day (not the default)
      await item({ owner: null });
      expect(await tick('2026-12-10T23:00:00Z')).toMatchObject({ due: 0, sent: 0 });
      await user(4);
      await setSettings({ followup_digest_enabled: '0' });
      const r = await tick('2026-12-10T23:00:00Z');
      expect(r).toMatchObject({ enabled: false, due: 0, sent: 0 });
      expect(sendSpy).not.toHaveBeenCalled();
      expect(await ledger()).toEqual([]);
      await setSettings({ followup_digest_enabled: null });     // absent = ON
      expect((await tick('2026-12-10T23:00:00Z')).sent).toBe(1);
      expect(sendSpy.mock.calls[0][1].to).toBe('u4@4lsg.com');
    });

    test('a bad setting stops the tick with one error alert a day', async () => {
      await user(1);
      await item({ owner: null });
      await setSettings({ followup_digest_default_time: '6 PM' });
      const r = await tick('2026-12-10T23:00:00Z');
      expect(r.stop).toBe('config');
      expect(sendSpy).not.toHaveBeenCalled();
      expect(alerting.alert).toHaveBeenCalledWith(pool, expect.objectContaining({
        kind: 'followup_digest_config', severity: 'error', dedup_key: 'followup_digest_config:2026-12-10' }));
    });
  });

  // ── Once per person per day ────────────────────────────────────────────────
  describe('the ledger: once per person per day', () => {
    beforeEach(() => reset());

    test('two overlapping ticks and a redelivered one send exactly once', async () => {
      await user(1);
      await item({ owner: 1 });
      sendSpy.mockImplementation(async () => { await sleep(80); return { ok: true }; });
      const [a, b] = await Promise.all([tick('2026-12-10T23:00:00Z'), tick('2026-12-10T23:00:00Z')]);
      expect(a.sent + b.sent).toBe(1);
      expect(a.skipped + b.skipped).toBe(1);
      await tick('2026-12-10T23:00:00Z');
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect((await ledger()).map((l) => [l.state, l.attempts])).toEqual([['sent', 1]]);
    });

    test('a send that fails BEFORE the provider is "failed" with a code (never the message), retried that day, at most 3 attempts, then ONE alert', async () => {
      await user(1);
      await item({ owner: 1 });
      sendSpy.mockImplementation(async () => {
        throw Object.assign(new Error('bulk_sender_refused: automations@4lsg.com is a marketing transport'), { code: 'bulk_sender_refused' });
      });
      await tick('2026-12-10T23:00:00Z');
      let [l] = await ledger();
      expect(l).toMatchObject({ state: 'failed', attempts: 1, error: 'Error:bulk_sender_refused' });
      expect(l.error).not.toMatch(/@|marketing/);
      expect(failedAlerts()).toEqual([]);
      await tick('2026-12-10T23:05:00Z');
      await tick('2026-12-10T23:10:00Z');
      await tick('2026-12-10T23:15:00Z');
      expect(sendSpy).toHaveBeenCalledTimes(3);
      [l] = await ledger();
      expect(l).toMatchObject({ state: 'failed', attempts: 3 });
      const failed = failedAlerts();
      expect(failed).toHaveLength(1);
      expect(failed[0]).toMatchObject({ severity: 'error', ref_table: 'followup_digests' });   // a refused sender is not transient
      expect(failed[0].message).toMatch(/user 1 for 2026-12-10 was not sent: the send failed 3 times/);
      expect(failed[0].message).not.toMatch(/@|marketing/);
      // an error with no safe code stores the class only
      expect(svc.errorCode(new Error('to bob@example.com'))).toBe('Error');
      expect(svc.errorCode(Object.assign(new TypeError('x'), { code: 'has space@x' }))).toBe('TypeError');
    });

    test('a pre-send failure succeeds on retry: "sent", attempts 2, error cleared, no alert', async () => {
      await user(1);
      await item({ owner: 1 });
      sendSpy.mockImplementationOnce(async () => { throw new Error('Gmail adapter: could not obtain access token for credential 9 (Firm Gmail). Check Connections UI'); });
      await tick('2026-12-10T23:00:00Z');
      expect((await ledger())[0]).toMatchObject({ state: 'failed', attempts: 1 });
      await tick('2026-12-10T23:05:00Z');
      const [l] = await ledger();
      expect(l).toMatchObject({ state: 'sent', attempts: 2, error: null });
      expect(failedAlerts()).toEqual([]);
    });

    test('a send that may have reached the provider is "unsure": ONE provider call across ticks, one alert', async () => {
      await user(1);
      await item({ owner: 1 });
      let provider = 0;
      sendSpy.mockImplementation(async () => { provider++; throw Object.assign(new Error('Timeout after handing u1@4lsg.com to the relay'), { code: 'ETIMEDOUT' }); });
      expect(await tick('2026-12-10T23:00:00Z')).toMatchObject({ unsure: 1, failed: 0, sent: 0 });
      expect(await tick('2026-12-10T23:05:00Z')).toMatchObject({ due: 0, skipped: 1 });
      expect(provider).toBe(1);
      expect((await ledger())[0]).toMatchObject({ state: 'unsure', attempts: 1, error: 'Error:ETIMEDOUT' });
      let failed = failedAlerts();
      expect(failed).toHaveLength(1);
      expect(failed[0].severity).toBe('warning');                          // transient, first in 7 days
      expect(failed[0].message).toMatch(/user 1 for 2026-12-10 was not sent: the send failed in a way that may have reached the mail provider \(Error:ETIMEDOUT\)/);
      expect(failed[0].message).not.toMatch(/@|relay/);
      // a Gmail HTTP refusal is no proof the mail did not go either: unsure; not transient → error
      await reset();
      await user(1);
      await item({ owner: 1 });
      sendSpy.mockImplementation(async () => { throw Object.assign(new Error('Gmail API 400: Invalid To header'), { status: 400 }); });
      await tick('2026-12-10T23:00:00Z');
      await tick('2026-12-10T23:05:00Z');
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect((await ledger())[0]).toMatchObject({ state: 'unsure' });
      failed = failedAlerts();
      expect(failed.map((a) => a.severity)).toEqual(['error']);
    });

    test('a re-claim is a new episode: a stuck alert on attempt 1 never silences a later terminal alert or a later stuck claim', async () => {
      await user(1);
      await item({ owner: 1 });
      const preSendErr = () => new Error('No credentials found for sender: automations@4lsg.com');
      // attempt 1 stalls past 15 minutes before the provider call (the stuck alert fires), then fails pre-send
      sendSpy.mockImplementationOnce(async () => { expect(await svc.alertStuck(pool, at('2026-12-10T23:20:00Z'))).toBe(1); throw preSendErr(); });
      sendSpy.mockImplementation(async () => { throw preSendErr(); });
      await tick('2026-12-10T23:00:00Z');
      expect((await ledger())[0]).toMatchObject({ state: 'failed', attempts: 1 });
      expect((await ledger())[0].alerted_at).not.toBeNull();
      await tick('2026-12-10T23:25:00Z');
      await tick('2026-12-10T23:30:00Z');
      expect((await ledger())[0]).toMatchObject({ state: 'failed', attempts: 3 });
      expect(failedAlerts()).toHaveLength(1);
      // a retry that dies mid-send (left 'claimed') still gets its own stuck alert
      await reset();
      await user(1);
      await q("INSERT INTO followup_digests (user_id, digest_date, state, attempts, claimed_at, error, alerted_at) VALUES (1, '2026-12-10', 'failed', 1, '2026-12-10 23:00:00', 'Error', '2026-12-10 23:20:00')");
      expect(await svc.claim(pool, 1, '2026-12-10', at('2026-12-10T23:25:00Z'))).toMatchObject({ attempts: 2, retry: true });
      expect(await svc.alertStuck(pool, at('2026-12-10T23:45:00Z'))).toBe(1);
    });

    test('an empty digest whose row another tick finished is not counted', async () => {
      await user(1);
      const r = await tick('2026-12-10T23:00:00Z', { loadLines: async () => { await q("UPDATE followup_digests SET state = 'sent'"); return []; } });
      expect(r).toMatchObject({ empty: 0, skipped: 1 });
    });

    test('a list that cannot be read is retried like a pre-send failure; transient → warning, a repeat within 7 days → error', async () => {
      await user(1);
      const boom = async () => { throw Object.assign(new Error('read timed out'), { code: 'ETIMEDOUT' }); };
      for (const t of ['23:00', '23:05', '23:10', '23:15']) await tick(`2026-12-10T${t}:00Z`, { loadLines: boom });
      expect((await ledger())[0]).toMatchObject({ state: 'failed', attempts: 3, error: 'Error:ETIMEDOUT' });
      expect(failedAlerts().map((a) => a.severity)).toEqual(['warning']);
      for (const t of ['23:00', '23:05', '23:10']) await tick(`2026-12-13T${t}:00Z`, { loadLines: boom });   // Sunday 18:00
      expect(failedAlerts().map((a) => a.severity)).toEqual(['warning', 'error']);
      expect(sendSpy).not.toHaveBeenCalled();
    });

    test('a claim left by a dead process is never re-sent; one alert per row (warning first, error when it repeats)', async () => {
      await user(1);
      await item({ owner: 1 });
      await q("INSERT INTO followup_digests (user_id, digest_date, state, attempts, claimed_at) VALUES (1, '2026-12-10', 'claimed', 1, '2026-12-10 23:00:00')");
      await tick('2026-12-10T23:10:00Z');    // 10 min: not yet stuck
      expect(alerting.alert).not.toHaveBeenCalled();
      await tick('2026-12-10T23:20:00Z');
      await tick('2026-12-10T23:25:00Z');
      await tick('2026-12-10T23:30:00Z');
      expect(sendSpy).not.toHaveBeenCalled();
      const stuck = alerting.alert.mock.calls.filter((c) => c[1].kind === 'followup_digest_stuck');
      expect(stuck).toHaveLength(1);
      expect(stuck[0][1]).toMatchObject({ severity: 'warning', ref_table: 'followup_digests' });
      const [l] = await ledger();
      expect(l).toMatchObject({ state: 'claimed', error: 'stuck_claim' });
      expect(l.alerted_at).not.toBeNull();
      // the next day, the same person stuck again → error
      await q("INSERT INTO followup_digests (user_id, digest_date, state, attempts, claimed_at) VALUES (1, '2026-12-11', 'claimed', 1, '2026-12-11 22:00:00')");
      await tick('2026-12-11T23:00:00Z');
      const later = alerting.alert.mock.calls.filter((c) => c[1].kind === 'followup_digest_stuck');
      expect(later).toHaveLength(2);
      expect(later[1][1].severity).toBe('error');
    });

    test('the guards hold under a race: a second finish of one claim is refused; two stuck sweeps alert once', async () => {
      const now = new Date('2026-12-10T23:00:00Z');
      const c = await svc.claim(pool, 1, '2026-12-10', now);
      expect(await svc.finish(pool, c, { state: 'sent', sent_at: now })).toBe(true);
      expect(await svc.finish(pool, c, { state: 'failed', error: 'late' })).toBe(false);   // the claim is spent
      expect((await ledger()).map((l) => [l.state, l.error])).toEqual([['sent', null]]);
      // a sweep whose SELECT read the row just before a sibling alerted it: its UPDATE finds nothing to claim
      await q("INSERT INTO followup_digests (user_id, digest_date, state, attempts, claimed_at) VALUES (2, '2026-12-10', 'claimed', 1, '2026-12-10 22:00:00')");
      const before = alerting.alert.mock.calls.length;
      let raced = false;
      const racing = { query: async (sql, params) => {
        const r = await pool.query(sql, params);
        if (!raced && /^SELECT id, user_id, digest_date FROM followup_digests/.test(sql)) {
          raced = true;
          expect(await svc.alertStuck(pool, now)).toBe(1);   // the sibling wins
        }
        return r;
      } };
      expect(await svc.alertStuck(racing, now)).toBe(0);
      expect(raced).toBe(true);
      expect(alerting.alert.mock.calls.length - before).toBe(1);
    });

    test('a slow send outlives its stuck alert (sent clears the error); a finish another tick beat is not counted; alertFailed alerts once per row', async () => {
      await user(1);
      await item({ owner: 1 });
      sendSpy.mockImplementationOnce(async () => { expect(await svc.alertStuck(pool, at('2026-12-10T23:20:00Z'))).toBe(1); return { ok: true }; });
      expect((await tick('2026-12-10T23:00:00Z')).sent).toBe(1);
      expect((await ledger())[0]).toMatchObject({ state: 'sent', error: null });
      await reset();
      await user(1);
      await item({ owner: 1 });
      sendSpy.mockImplementationOnce(async () => { await q("UPDATE followup_digests SET state = 'sent'"); return { ok: true }; });   // another tick finished it
      expect(await tick('2026-12-10T23:00:00Z')).toMatchObject({ sent: 0, skipped: 1 });
      const [{ id }] = await q('SELECT id FROM followup_digests');
      const args = [{ id, user_id: 1, date: '2026-12-10' }, at('2026-12-10T23:30:00Z'), { why: 'unsure', code: 'Error', transient: true }];
      expect(await svc.alertFailed(pool, ...args)).toBe(true);
      expect(await svc.alertFailed(pool, ...args)).toBe(false);
      expect(failedAlerts()).toHaveLength(1);
    });
  });

  // ── Content ────────────────────────────────────────────────────────────────
  describe('content (from the shared read model)', () => {
    beforeEach(() => reset());
    const NOW = '2026-12-10T23:00:00Z';   // Thu 18:00 Detroit
    const mailOf = () => sendSpy.mock.calls[0][1];

    test('groups, order, the collapsed unknown-caller line, owner scope, personal and running snoozes excluded', async () => {
      await user(1, { fname: 'Avery' });
      await q("INSERT INTO contacts (contact_id, contact_name, contact_type) VALUES (101, 'Pat Doe', 'Client'), (102, 'Lee Roe', 'Client')");
      await q(`INSERT INTO cases (case_id, case_number, case_number_full, case_caption, case_type, case_stage, case_status, case_rec)
               VALUES ('CASEAAAA', '26-40001', '2:26-bk-40001', 'In re Pat Doe', 'Chapter 7', 'Filed', '', '')`);
      await q("INSERT INTO events (event_link_type, event_link_id, event_title, event_date, event_status) VALUES ('case', 'CASEAAAA', 'Meeting of creditors', '2026-12-12', 'Scheduled')");
      const due = await item({ party: 'contact:101', contact: 101, kase: 'CASEAAAA', owner: 1, opened: '2026-12-08 15:00:00' });
      const urgent = await item({ party: 'contact:102', contact: 102, owner: 1, priority: 'high', opened: '2026-12-09 15:00:00' });
      const fresh = await item({ party: 'phone:2025550111', category: 'lead', want: 'New inquiry.', opened: '2026-12-10 20:00:00' });
      const freshUnknown = await item({ party: 'phone:2025550112', category: 'unknown', want: 'Asked for a call.', opened: '2026-12-10 21:00:00' });
      const freshCourt = await item({ party: 'email:clerk@example.org', category: 'court_trustee', want: 'Clerk needs a form.', opened: '2026-12-10 19:00:00' });
      const old = await item({ party: 'email:a@example.com', owner: 1, opened: '2026-11-20 15:00:00' });
      const older = await item({ party: 'email:b@example.com', opened: '2026-11-10 15:00:00' });
      await item({ party: 'phone:2025550113', category: 'personal', want: null, owner: 1 });
      await item({ party: 'phone:2025550114', owner: 9, want: 'Belongs to someone else.' });
      await item({ party: 'phone:2025550115', owner: 1, state: 'snoozed', snooze: '2026-12-12 00:00:00', want: 'Snoozed still.' });
      const expired = await item({ party: 'phone:2025550116', owner: 1, state: 'snoozed', snooze: '2026-12-09 00:00:00', want: 'Snooze ended.', opened: '2026-11-25 15:00:00' });
      await item({ party: 'phone:2025550117', state: 'done', want: 'Closed already.' });
      const b1 = await bareCall({ party: 'phone:2025550118' });
      const b2 = await bareCall({ party: 'phone:2025550119', owner: 1 });
      await bareCall({ party: 'phone:2025550120', owner: 9 });            // someone else's: not counted

      const r = await tick(NOW);
      expect(r.sent).toBe(1);
      const [l] = await ledger();
      const shown = l.shown;
      expect(shown.due_soon).toEqual([due, urgent]);           // both clients, both effectively high (due's event is 2 days off) → the one with the event first
      expect(shown.new).toEqual([freshCourt, fresh, freshUnknown]);   // court, lead, then unknown
      expect(shown.open).toEqual([older, old, expired]);       // oldest first (all category client)
      expect(shown.unknown_no_message).toEqual({ count: 2, ids: expect.arrayContaining([b1, b2]) });
      const m = mailOf();
      expect(m.from).toBe('automations@4lsg.com');
      expect(m.sent_by).toBe(0);
      expect(m.subject).toBe('Follow-ups — Thursday, December 10');
      expect(m.text).toMatch(/^Hi Avery, 8 people are waiting on the office, and 2 unknown callers left no message\./);
      expect(m.text).toMatch(/DUE SOON \(2\)[\s\S]*NEW SINCE YOUR LAST DIGEST \(3\)[\s\S]*STILL OPEN \(3\)/);
      expect(m.text).toContain('2 unknown callers left no message — see them on the Follow-ups page: https://app.example.com/?open=tabFollowups');
      expect(m.text).toContain(`https://app.example.com/?open=tabFollowups~item-${due}`);
      expect(m.text).toContain('2:26-bk-40001 — next: Meeting of creditors Sat Dec 12');
      expect(m.html).toMatch(/<a href="https:\/\/app\.example\.com\/\?files=c[A-Za-z0-9_-]+&amp;open=file:0" style="[^"]*">2:26-bk-40001<\/a> — next: Meeting of creditors Sat Dec 12<\/div>/);
      for (const absent of ['Belongs to someone else', 'Snoozed still', 'Closed already', '2025550113', '(202) 555-0113', '(202) 555-0118']) {
        expect(m.text).not.toContain(absent);
        expect(m.html).not.toContain(absent);
      }
      expect(m.html).toContain(`<div data-item="${due}"`);
      expect((m.html.match(/<div data-item="/g) || []).length).toBe(8);
    });

    test('"new since your last digest" starts at the last SENT digest\'s as_of', async () => {
      await user(1);
      await q("INSERT INTO followup_digests (user_id, digest_date, state, claimed_at, as_of) VALUES (1, '2026-12-08', 'sent', '2026-12-08 23:00:00', '2026-12-08 23:00:00')");
      await q("INSERT INTO followup_digests (user_id, digest_date, state, claimed_at, as_of) VALUES (1, '2026-12-09', 'empty', '2026-12-09 23:00:00', '2026-12-09 23:00:00')");
      const before = await item({ party: 'email:a@example.com', owner: 1, opened: '2026-12-08 22:00:00' });
      const after = await item({ party: 'email:b@example.com', owner: 1, opened: '2026-12-09 01:00:00' });   // before the empty day: still new
      await tick(NOW);
      const l = (await ledger()).find((x) => x.d === '2026-12-10');
      expect(l.shown.new).toEqual([after]);
      expect(l.shown.open).toEqual([before]);
    });

    test('first digest: "new" is the last 24 hours', async () => {
      await user(1);
      const a = await item({ party: 'email:a@example.com', owner: 1, opened: '2026-12-09 22:59:00' });
      const b = await item({ party: 'email:b@example.com', owner: 1, opened: '2026-12-09 23:01:00' });
      await tick(NOW);
      const [l] = await ledger();
      expect(l.shown).toMatchObject({ new: [b], open: [a] });
    });

    test('nothing to show: no mail, an "empty" row; only collapsed callers still send', async () => {
      await user(1);
      await user(2, { days: 'Thursday', time: '18:00' });
      await item({ party: 'phone:2025550113', category: 'personal', want: null, owner: 1 });
      await item({ party: 'phone:2025550114', owner: 9 });
      await bareCall({ party: 'phone:2025550121', owner: 2 });
      const r = await tick(NOW);
      expect(r).toMatchObject({ sent: 1, empty: 1 });
      expect(sendSpy.mock.calls.map((c) => c[1].to)).toEqual(['u2@4lsg.com']);
      expect(sendSpy.mock.calls[0][1].text).toMatch(/^Hi User2, 1 unknown caller left no message\./);
      const rows = await ledger();
      expect(rows.find((x) => x.user_id === 1)).toMatchObject({ state: 'empty' });
      expect(rows.find((x) => x.user_id === 1).shown).toEqual({ due_soon: [], new: [], open: [], open_folded: { count: 0, ids: [] }, unknown_no_message: { count: 0, ids: [] }, expired: { count: 0, ids: [] } });
    });

    test('hostile content is inert: want, name and docket are escaped in the HTML; links carry ids only', async () => {
      await user(1, { fname: '<i>Av</i>' });
      await q(`INSERT INTO contacts (contact_id, contact_name, contact_type) VALUES (101, '"><img src=x onerror=alert(1)>', 'Client')`);
      await q(`INSERT INTO cases (case_id, case_number, case_number_full, case_caption, case_type, case_stage, case_status, case_rec)
               VALUES ('CASEBBBB', '26-1', '<b>26-1</b>', 'x', 'Chapter 7', 'Filed', '', '')`);
      await item({ party: 'contact:101', contact: 101, kase: 'CASEBBBB', owner: 1,
        want: '<script>alert("x")</script> & <a href="javascript:alert(1)">click</a>\r\nBcc: evil@example.com' });
      await tick(NOW);
      const m = mailOf();
      expect(m.html).not.toMatch(/<script|<img|<a href="javascript|<b>26-1|<i>Av/i);
      expect(m.html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &lt;a href=&quot;javascript:alert(1)&quot;&gt;click&lt;/a&gt; Bcc: evil@example.com');
      expect(m.html).toContain('&quot;&gt;&lt;img src=x onerror=alert(1)&gt;');
      const hrefs = [...m.html.matchAll(/href="([^"]*)"/g)].map((x) => x[1]);
      for (const h of hrefs) expect(h).toMatch(/^https:\/\/app\.example\.com\/(\?open=tabFollowups(~item-\d+)?|\?files=(p\d+|c[A-Za-z0-9_-]+)&amp;open=file:0)$/);
      expect(hrefs).toEqual(expect.arrayContaining(['https://app.example.com/?files=p101&amp;open=file:0', 'https://app.example.com/?files=cCASEBBBB&amp;open=file:0']));
      expect(m.text).not.toMatch(/\r|\nBcc:/);    // one line per field in the text part
      expect(m.subject).not.toMatch(/[\r\n]/);
    });

    test('a party with no contact but a case leads with the case', async () => {
      await user(1);
      await q(`INSERT INTO cases (case_id, case_number, case_number_full, case_caption, case_type, case_stage, case_status, case_rec)
               VALUES ('CASECCCC', '26-2', '2:26-bk-2', 'In re Lee Roe', 'Chapter 13', 'Filed', '', '')`);
      await item({ party: 'phone:2025550130', kase: 'CASECCCC', owner: 1 });
      await item({ party: 'phone:2025550131', owner: 1 });
      await tick(NOW);
      expect(mailOf().text).toContain('- In re Lee Roe · (202) 555-0130 (text)');
      expect(mailOf().text).toContain('- (202) 555-0131 (text)');
    });

    test('links from the read model: a contact\'s name opens the contact file, the matter the case file; a number keeps its item link', async () => {
      await user(1);
      await q(`INSERT INTO contacts (contact_id, contact_name, contact_type) VALUES (101, 'Pat Doe', 'Client'), (102, 'Sam Poe', 'Client')`);
      await q(`INSERT INTO cases (case_id, case_number, case_number_full, case_caption, case_type, case_stage, case_status, case_rec)
               VALUES ('CASEDDDD', '26-3', '2:26-bk-3', 'In re Pat Doe', 'Chapter 7', 'Filed', '', '')`);
      const withCase = await item({ party: 'contact:101', contact: 101, kase: 'CASEDDDD', owner: 1, opened: '2026-12-01 15:00:00' });
      const noCase = await item({ party: 'contact:102', contact: 102, owner: 1, opened: '2026-12-02 15:00:00' });
      const phoneCase = await item({ party: 'phone:2025550140', kase: 'CASEDDDD', owner: 1, opened: '2026-12-03 15:00:00' });
      const phone = await item({ party: 'email:x@example.com', owner: 1, opened: '2026-12-04 15:00:00' });
      await tick(NOW);
      const m = mailOf();
      const block = (id) => { const b = m.html.split('<div data-item="').find((x) => x.startsWith(`${id}"`)); return b.slice(0, b.indexOf('</div></div>')); };
      const B = 'https://app.example.com';
      const first = (id) => /<div><a href="([^"]*)"/.exec(block(id))[1];
      const links = (id) => [...block(id).matchAll(/href="([^"]*)"/g)].map((x) => x[1]);
      expect(first(withCase)).toBe(`${B}/?files=p101&amp;open=file:0`);
      expect(first(noCase)).toBe(`${B}/?files=p102&amp;open=file:0`);
      expect(first(phoneCase)).toBe(`${B}/?open=tabFollowups~item-${phoneCase}`);
      expect(first(phone)).toBe(`${B}/?open=tabFollowups~item-${phone}`);
      expect(block(withCase)).toContain(`<a href="${B}/?files=cCASEDDDD&amp;open=file:0" style="color:#1a5fb4;text-decoration:none">2:26-bk-3</a>`);
      expect(block(phoneCase)).toContain(`<a href="${B}/?files=cCASEDDDD&amp;open=file:0"`);
      expect(links(withCase)).toEqual([`${B}/?files=p101&amp;open=file:0`, `${B}/?files=cCASEDDDD&amp;open=file:0`, `${B}/?open=tabFollowups~item-${withCase}`]);
      expect(links(noCase)).toEqual([`${B}/?files=p102&amp;open=file:0`, `${B}/?open=tabFollowups~item-${noCase}`]);
      expect(links(phone)).toEqual([`${B}/?open=tabFollowups~item-${phone}`, `${B}/?open=tabFollowups~item-${phone}`]);
      // every item keeps its item link, in the action row under it
      for (const id of [withCase, noCase, phoneCase, phone]) expect(block(id)).toContain(`<div data-actions style="margin-top:2px;font-size:12px"><a href="${B}/?open=tabFollowups~item-${id}"`);
      // the plain-text part: the item link only
      expect(m.text).not.toContain('?files=');
      for (const id of [withCase, noCase, phoneCase, phone]) expect(m.text).toContain(`  ${B}/?open=tabFollowups~item-${id}`);
    });
  });

  // ── The dry render ─────────────────────────────────────────────────────────
  describe('dry render script', () => {
    beforeEach(() => reset());
    test('renders what the tick would send, writes files only, touches no table and sends nothing', async () => {
      await user(1, { on: 0 });          // ignores the person's own switch
      await setSettings({ followup_digest_enabled: '0' });   // and the global one
      await item({ party: 'email:a@example.com', owner: 1, want: 'Needs the plan.' });
      const files = {};
      const { dryRender } = require('../scripts/followupsF3DryRender');
      const r = await dryRender(pool, { user: '1', at: NOW_ISO(), out: '/x/out' }, { log: () => {}, writeFile: (f, c) => { files[f] = c; } });
      expect(Object.keys(files).sort()).toEqual(['/x/out.html', '/x/out.json', '/x/out.txt']);
      expect(files['/x/out.txt']).toMatch(/^Subject: Follow-ups — Thursday, December 10\n\nHi User1, one person is waiting/);
      expect(JSON.parse(files['/x/out.json']).shown.open).toHaveLength(1);
      expect(r.built.mail.html).toContain('Needs the plan.');
      expect(sendSpy).not.toHaveBeenCalled();
      expect(await ledger()).toEqual([]);
    });
  });

  // ── update-profile ─────────────────────────────────────────────────────────
  describe('POST /api/auth/update-profile', () => {
    let server, base;
    beforeAll(async () => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { req.db = pool; next(); });
      app.use(require('../routes/auth.profile'));
      await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
      base = `http://127.0.0.1:${server.address().port}`;
    });
    afterAll(() => new Promise((r) => server.close(r)));
    beforeEach(() => reset());
    const post = (uid, body) => fetch(`${base}/api/auth/update-profile`, { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': String(uid) },
      body: JSON.stringify({ user_fname: 'User1', user_lname: 'Test', username: `u${uid}`, email: `u${uid}@4lsg.com`, ...body }) });
    const row = async (id) => (await q("SELECT followup_digest_on o, followup_digest_days d, DATE_FORMAT(followup_digest_time, '%H:%i') t FROM users WHERE user = ?", [id]))[0];

    test('writes the three columns; validates days and time; another user untouched; absent keys untouched', async () => {
      await user(1, { on: 0 });
      await user(2, { on: 1, days: 'Monday', time: '07:00' });
      let res = await post(1, { followup_digest_on: 1, followup_digest_days: 'Thursday,Sunday', followup_digest_time: '17:45' });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.user).toMatchObject({ followup_digest_on: 1, followup_digest_days: 'Sunday,Thursday', followup_digest_time: '17:45:00' });
      expect(await row(1)).toEqual({ o: 1, d: 'Sunday,Thursday', t: '17:45' });
      expect(await row(2)).toEqual({ o: 1, d: 'Monday', t: '07:00' });
      for (const [bad, msg] of [
        [{ followup_digest_time: '25:00' }, /Digest time must be HH:MM/],
        [{ followup_digest_time: '6pm' }, /Digest time must be HH:MM/],
        [{ followup_digest_days: 'Thursday,Funday' }, /unknown day "Funday"/],
        [{ followup_digest_on: 'yes' }, /Digest on\/off must be 0 or 1/],
        [{ followup_digest_time: '23:58' }, /on the 5-minute grid, 00:00 to 23:50/],
        [{ followup_digest_time: '23:55' }, /on the 5-minute grid/],
        [{ followup_digest_time: '17:47' }, /on the 5-minute grid/],
      ]) {
        res = await post(1, bad);
        expect(res.status).toBe(400);
        expect((await res.json()).error).toMatch(msg);
      }
      expect(await row(1)).toEqual({ o: 1, d: 'Sunday,Thursday', t: '17:45' });   // a refused body writes nothing
      res = await post(1, {});                                                   // an old client: the digest is left alone
      expect(res.status).toBe(200);
      expect(await row(1)).toEqual({ o: 1, d: 'Sunday,Thursday', t: '17:45' });
      res = await post(1, { followup_digest_on: 0, followup_digest_days: null, followup_digest_time: null });
      expect(await row(1)).toEqual({ o: 0, d: null, t: null });                  // null = the office default
      expect(await row(2)).toEqual({ o: 1, d: 'Monday', t: '07:00' });
      res = await post(1, { followup_digest_time: '23:50' });                  // the last slot a tick can reach
      expect(res.status).toBe(200);
      expect((await row(1)).t).toBe('23:50');
    });
  });

  // ── The sweep never reads a delivered digest as a person ───────────────────
  describe('a delivered digest opens no item and closes none', () => {
    beforeEach(() => reset({ followup_sweep_enabled: '1', followup_triage_enabled: '0', followup_mailbox_ids: '2',
      followup_excluded_lines: '', followup_drop_labels: '[]', followup_drop_senders: '[]', followup_reply_call_min_s: '60' }));

    test('the digest in a staff inbox, and one even addressed to a waiting party, leave the list as it was', async () => {
      const sweep = require('../services/followupSweepService');
      await q('UPDATE followup_cursors SET last_id = 0, last_ts = NULL');
      const waiting = await item({ party: 'email:pat@example.com', opened: '2026-12-01 15:00:00' });
      await q("UPDATE followup_items SET last_inbound_at = UTC_TIMESTAMP() - INTERVAL 2 HOUR WHERE id = ?", [waiting]);
      const ins = (from, to, labels) => q(
        `INSERT INTO mail_messages (mailbox_id, folder, from_addr, to_addrs, gmail_labels, date, ingested_at, subject, body_text)
         VALUES (2, '[Gmail]/All Mail', ?, ?, ?, UTC_TIMESTAMP() - INTERVAL 10 MINUTE, UTC_TIMESTAMP() - INTERVAL 10 MINUTE, 'Follow-ups — today', 'digest')`,
        [from, to, JSON.stringify(labels)]);
      await ins('Follow-ups <automations@4lsg.com>', 'stuart@4lsg.com', ['\\Inbox']);
      await ins('automations@4lsg.com', 'pat@example.com', ['\\Sent']);
      const before = await q('SELECT id, state, party_key FROM followup_items ORDER BY id');
      const out = await sweep.runSweep(pool);
      expect(out.read.mail_messages).toBe(2);
      expect(out).toMatchObject({ opened: 0, replied: 0 });
      expect(await q('SELECT id, state, party_key FROM followup_items ORDER BY id')).toEqual(before);
      expect((await q('SELECT state FROM followup_items WHERE id = ?', [waiting]))[0].state).toBe('open');
    });
  });
});

function NOW_ISO() { return '2026-12-10T23:00:00Z'; }
