// tests/followupActions.mysql.test.js
//
/**
 * Follow-ups F4 — the actions and the item detail, driven over HTTP through the
 * real routes/api.followups.js (real requireAuth, real capabilities) on a REAL
 * MySQL engine (services/followupActionService.js; ref/FOLLOWUPS_DESIGN.md §6,
 * §13 "As built — F4").
 *
 * Covers: every action's state guard (a second click; a click that lost the race
 * to the sweep's own close, with the row lock really held), the stale guard
 * (expect_last_inbound_at → 409), the events written (actor user:<id>), snooze
 * dates in the firm zone, reassign, make-task (commit → one task + one
 * post-commit notification; rollback → no task, no reminder, no mail), restore
 * → the real triage service never auto-drops the party again, restore meeting
 * uk_followup_open (an open item already there → merged_into, never a 500;
 * an uncommitted racing insert waits and takes the same path), the capability
 * gates per route, and the detail's snippets (clipped, as data, personal
 * textless, restricted withheld).
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Its OWN *_test DB (it drops and rebuilds every table it touches):
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_followups_f4_test npx jest tests/followupActions.mysql.test.js --runInBand
 * Server: UTC (--default-time-zone=+00:00), production sql_mode, named time
 * zones loaded (logService's CONVERT_TZ to EST5EDT).
 *
 * MOCKED: services/aiService (the triage model seam — never a live call) and
 * lib/alerting (no mail transport); taskService.notifyAssignment is SPIED (it
 * would send mail) — everything else runs: createTask, the log row, the
 * scheduled_jobs reminder, triage's decide and its restored-party lookup.
 *
 * Fixture data is synthetic: 202-555 numbers, example.com addresses, made-up
 * names and case ids. No captured row.
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-followups-f4';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-internal-key-f4';

jest.mock('../lib/alerting', () => ({ ...jest.requireActual('../lib/alerting'), alert: jest.fn(async () => ({ ok: true })) }));
jest.mock('../services/aiService', () => ({ call: jest.fn() }));

const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const mysql = require('mysql2/promise');
const { DateTime } = require('luxon');
const { schemaFor } = require('./helpers/commsArchiveSchema');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[followupActions.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
jest.setTimeout(30_000);

const TABLES = ['followup_items', 'followup_events', 'followup_cursors', 'mail_messages', 'phone_event_log', 'comms_transcripts',
  'comms_media', 'contacts', 'contact_phones', 'contact_emails', 'mailboxes', 'phone_lines', 'rc_messages_log', 'email_log',
  'app_settings', 'scheduled_jobs', 'cases', 'users', 'ai_calls', 'case_relate', 'events', 'tasks', 'system_alerts', 'log',
  'jwt_api_audit_log', 'api_keys'];
const SETTINGS = {
  email_domains: '@4lsg.com', email_automations: 'automations@4lsg.com',
  followup_triage_enabled: '1', followup_triage_model: 'claude-haiku-5-5', followup_triage_batch: '8', followup_triage_budget_s: '30',
  followup_triage_daily_cap: '600', followup_triage_drop_categories: 'spam,personal,vendor_pitch,automated_notice',
  followup_firm_context: 'A small consumer bankruptcy office.', followup_owner_attorney: '1', followup_owner_case: '5',
  followup_owner_intake: '', followup_owner_billing: '', followup_owner_default: '6',
  followup_sweep_enabled: '1', followup_mailbox_ids: '2', followup_excluded_lines: '', followup_drop_labels: '[]',
  followup_drop_senders: '[]', followup_reply_call_min_s: '60',
};
const T = '2026-12-08 15:00:00';
const FIRM_TZ = 'America/Detroit';

let pool, server, base, taskService, triage, firmConfig, aiService, apiKeys, actSvc, sweep;
const q = async (sql, p) => (await pool.query(sql, p))[0];

// ── HTTP ─────────────────────────────────────────────────────────────────────
const tok = (roles, sub = 5, username = 'cs') => ({ authorization: 'Bearer ' + jwt.sign(
  { sub, username, user_type: 1, user_auth: 'authorized', roles, aud: 'staff', ver: 1 }, process.env.JWT_SECRET, { expiresIn: '5m' }) });
const STAFF = tok(['staff']);
async function call(method, path, { body, headers = STAFF } = {}) {
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  let json = {}; try { json = JSON.parse(text); } catch (_) { /* text */ }
  return { status: r.status, body: json };
}
const post = (id, seg, body, headers) => call('POST', `/api/followups/${id}/${seg}`, { body: body || {}, headers });

// ── Rows ─────────────────────────────────────────────────────────────────────
async function item({ party, contact = null, kase = null, state = 'open', last = T, channels = 'email', category = 'client',
  want = 'Wants a call back about the hearing.', action = 'Call back.', owner = null, refs = [], closeReason = null, closedBy = null }) {
  const r = await q(
    `INSERT INTO followup_items (party_key, contact_id, case_id, state, opened_at, last_inbound_at, channels, inbound_count, category,
       want, suggested_action, priority, owner_user_id, source_refs, closed_at, close_reason, closed_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'normal', ?, ?, IF(? IN ('open','snoozed'), NULL, ?), ?, ?)`,
    [party, contact, kase, state, last, last, channels, Math.max(1, refs.length), category, want, action, owner,
      JSON.stringify(refs.map(([t, id]) => ({ t, id, at: `${last.replace(' ', 'T')}Z` }))), state, last, closeReason, closedBy]);
  return r.insertId;
}
const row = async (id) => (await q('SELECT * FROM followup_items WHERE id = ?', [id]))[0];
const evs = (id) => q('SELECT action, actor, detail FROM followup_events WHERE item_id = ? ORDER BY id', [id]);
async function mailIn({ from = 'Pat Doe <pat@example.com>', subject = 'Question', body = 'Can you call me about my case?', at = T } = {}) {
  const r = await q(
    `INSERT INTO mail_messages (mailbox_id, folder, from_addr, to_addrs, gmail_labels, date, ingested_at, subject, body_text)
     VALUES (2, '[Gmail]/All Mail', ?, 'stuart@4lsg.com', ?, ?, ?, ?, ?)`, [from, JSON.stringify(['\\Inbox']), at, at, subject, body]);
  return r.insertId;
}
async function phoneEv({ type = 'sms', other = '2025550150', body = 'hi', at = T, extra = {} }) {
  const r = await q(
    `INSERT INTO phone_event_log (provider, event_type, direction, from_number, to_number, other_party, body, raw_extra, processed_at)
     VALUES ('ringcentral', ?, 'incoming', ?, '2485592400', ?, ?, ?, ?)`,
    [type, other, other, body, JSON.stringify({ line: '2485592400', provider: 'ringcentral', ...extra }), at]);
  return r.insertId;
}
/** The real-clock firm-local date `n` days from today, 'YYYY-MM-DD'. */
const firmDay = (n) => DateTime.now().setZone(FIRM_TZ).startOf('day').plus({ days: n }).toISODate();
const flush = () => new Promise((r) => setTimeout(r, 50));

d('Follow-ups actions + detail over HTTP (real MySQL)', () => {
  beforeAll(async () => {
    const dbName = TWIN.config.database;
    const root = await mysql.createConnection({ host: TWIN.config.host, port: TWIN.config.port, user: TWIN.config.user,
      password: TWIN.config.password });
    await root.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\``);
    await root.end();
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 10 });
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of [...TABLES, 'followup_events_off']) await q(`DROP TABLE IF EXISTS \`${t}\``);
    const { creates, alters } = schemaFor(TABLES);
    if (creates.length !== TABLES.length) throw new Error(`schemaFor found ${creates.length} of ${TABLES.length} tables`);
    for (const s of creates) await q(s);
    for (const s of alters) await q(s);

    aiService = require('../services/aiService');
    firmConfig = require('../lib/firmConfig');
    firmConfig._test({ db: pool, resetCache: true });
    taskService = require('../services/taskService');
    triage = require('../services/followupTriageService');
    sweep = require('../services/followupSweepService');
    apiKeys = require('../lib/apiKeys');
    actSvc = require('../services/followupActionService');
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = pool; next(); });
    app.use(require('../routes/api.followups'));
    server = http.createServer(app);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (pool) await pool.end();
  });
  beforeEach(async () => {
    for (const t of TABLES) await q(`TRUNCATE TABLE \`${t}\``);
    await q(`INSERT INTO users (user, username, user_name, user_fname, user_lname, user_initials, user_auth, roles, ringcentral, email) VALUES
      (1, 'att', 'Avery Attorney', 'Avery', 'Attorney', 'AA', 'authorized', 'admin,staff,attorney', 0, 'avery@example.com'),
      (5, 'cs', 'Casey Staff', 'Casey', 'Staff', 'CS', 'authorized', 'staff', 0, 'casey@example.com'),
      (6, 'it', 'Indigo', 'Indigo', 'Tech', 'IT', 'authorized', 'it,admin,su', 0, 'it@example.com'),
      (9, 'bot', 'Robot', 'Robot', 'Bot', 'RB', 'authorized', 'automation', 0, NULL),
      (12, 'gone', 'Former', 'Former', 'Staff', 'FS', 'unauthorized', 'staff', 0, NULL)`);
    await q(`INSERT INTO mailboxes (id, address, domain, imap_host, imap_user, alias_of) VALUES (2, 'stuart@4lsg.com', '4lsg.com', 'h', 'u', NULL)`);
    await q(`INSERT INTO phone_lines (id, phone_number, provider, credential_id) VALUES (1, '2485592400', 'ringcentral', 1)`);
    for (const [k, v] of Object.entries(SETTINGS)) await q('INSERT INTO app_settings (`key`, `value`) VALUES (?, ?)', [k, v]);
    firmConfig._test({ resetCache: true });
    await q("INSERT INTO contacts (contact_id, contact_name, contact_type) VALUES (101, 'Pat Doe', 'Client')");
    await q(`INSERT INTO cases (case_id, case_number_full, case_caption, case_type, case_stage, case_status, case_rec)
             VALUES ('CASEAAAA', '2:26-bk-40001', 'In re Pat Doe', 'Chapter 7', 'Filed', '', '')`);
    aiService.call.mockReset();
    jest.restoreAllMocks();
  });

  // ── Done / Not needed ──────────────────────────────────────────────────────
  describe('done and not needed', () => {
    test('Done closes the item as the person, writes one event; a second click changes nothing and says so', async () => {
      const id = await item({ party: 'contact:101', contact: 101 });
      const r = await post(id, 'done');
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ status: 'success', changed: true,
        changes: { state: 'done', close_reason: 'manual', closed_by: 5, snooze_until: null } });
      expect(r.body.changes.closed_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(r.body.item).toMatchObject({ id, state: 'done', close_reason: 'manual', closed_by: 5, group: 'closed' });
      expect(await row(id)).toMatchObject({ state: 'done', close_reason: 'manual', closed_by: 5, open_uniq: null });
      expect(await evs(id)).toEqual([{ action: 'done', actor: 'user:5', detail: { from_state: 'open' } }]);
      const again = await post(id, 'done');
      expect(again.status).toBe(200);
      expect(again.body).toMatchObject({ changed: false, changes: {}, message: 'This follow-up is already closed.' });
      expect(await evs(id)).toHaveLength(1);
    });

    test('Not needed: done / no_reply_needed with closed_by — a person\'s close, never in the Dropped view', async () => {
      const id = await item({ party: 'phone:2025550101' });
      const r = await post(id, 'not-needed');
      expect(r.body).toMatchObject({ changed: true, changes: { state: 'done', close_reason: 'no_reply_needed', closed_by: 5 } });
      expect(r.body.item.group).toBe('closed');
      expect((await evs(id)).map((e) => [e.action, e.actor])).toEqual([['not_needed', 'user:5']]);
      const dropped = await call('GET', '/api/followups?dropped=true');
      expect(dropped.body.rows.map((x) => x.id)).not.toContain(id);
      const closed = await call('GET', '/api/followups?state=closed');
      expect(closed.body.rows.map((x) => x.id)).toContain(id);
    });

    test('a snoozed item can be closed; a dismissed one cannot (no write)', async () => {
      const s = await item({ party: 'phone:2025550102', state: 'snoozed' });
      expect((await post(s, 'done')).body).toMatchObject({ changed: true, changes: { state: 'done' } });
      expect((await evs(s))[0].detail).toEqual({ from_state: 'snoozed' });
      const x = await item({ party: 'phone:2025550103', state: 'dismissed', category: 'spam', closeReason: 'dismissed' });
      expect((await post(x, 'done')).body).toMatchObject({ changed: false, message: 'This follow-up was already dropped.' });
      expect(await evs(x)).toEqual([]);
    });

    test('a click racing the sweep\'s own close waits on the row lock, then changes nothing', async () => {
      const id = await item({ party: 'phone:2025550104' });
      const sweepConn = await pool.getConnection();
      try {
        await sweepConn.beginTransaction();
        // The sweep's applyOutbound: lock by open_uniq (the same row), close replied.
        await sweepConn.query('SELECT * FROM followup_items WHERE open_uniq = ? FOR UPDATE', ['phone:2025550104']);
        const click = post(id, 'done');
        await flush(); await flush();
        await sweepConn.query("UPDATE followup_items SET state = 'done', closed_at = UTC_TIMESTAMP(), close_reason = 'replied' WHERE id = ?", [id]);
        await sweepConn.query("INSERT INTO followup_events (item_id, actor, action) VALUES (?, 'system', 'replied')", [id]);
        await sweepConn.commit();
        const r = await click;
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({ changed: false, message: 'This follow-up was already closed: someone replied.' });
      } finally { sweepConn.release(); }
      expect(await row(id)).toMatchObject({ state: 'done', close_reason: 'replied', closed_by: null });
      expect((await evs(id)).map((e) => e.action)).toEqual(['replied']);
    });

    // The sweep's lockOpen takes uk_followup_open, then PRIMARY, inside ONE statement; it is split in two here
    // (a shared lock on the covering index — the secondary record only — then PRIMARY) so the window between
    // the two locks can be held open. A click that locked PRIMARY first would close the cycle: a deadlock.
    test.each(['done', 'not-needed', 'task'])('%s locks in the sweep\'s order: no deadlock with the sweep mid-lock on the same party', async (seg) => {
      jest.spyOn(taskService, 'notifyAssignment').mockResolvedValue(undefined);
      const id = await item({ party: 'phone:2025550107', owner: 1 });
      const sweepConn = await pool.getConnection();
      let click;
      try {
        await sweepConn.beginTransaction();
        await sweepConn.query('SELECT open_uniq FROM followup_items WHERE open_uniq = ? FOR SHARE', ['phone:2025550107']);
        click = post(id, seg);
        await flush(); await flush();
        // the sweep's second lock and its close: neither may be refused as a deadlock
        await sweepConn.query('SELECT * FROM followup_items WHERE id = ? FOR UPDATE', [id]);
        await sweepConn.query("UPDATE followup_items SET state = 'done', closed_at = UTC_TIMESTAMP(), close_reason = 'replied' WHERE id = ?", [id]);
        await sweepConn.query("INSERT INTO followup_events (item_id, actor, action) VALUES (?, 'system', 'replied')", [id]);
        await sweepConn.commit();
      } finally { sweepConn.release(); }
      const r = await click;
      expect([r.status, r.body.changed, r.body.message]).toEqual([200, false, 'This follow-up was already closed: someone replied.']);
      expect(await row(id)).toMatchObject({ state: 'done', close_reason: 'replied', closed_by: null });
      expect(await q('SELECT COUNT(*) AS n FROM tasks')).toEqual([{ n: 0 }]);
    });

    test('the key moved under the click: the sweep closed the item and opened a new one with the same key — the click never touches the new one', async () => {
      const id = await item({ party: 'phone:2025550106' });
      const sweepConn = await pool.getConnection();
      let click, fresh;
      try {
        await sweepConn.beginTransaction();
        await sweepConn.query('SELECT open_uniq FROM followup_items WHERE open_uniq = ? FOR SHARE', ['phone:2025550106']);
        click = post(id, 'done');                       // has peeked open_uniq; waits for its lock on that key
        await flush(); await flush();
        await sweepConn.query("UPDATE followup_items SET state = 'done', closed_at = UTC_TIMESTAMP(), close_reason = 'replied' WHERE id = ?", [id]);
        const [ins] = await sweepConn.query(
          "INSERT INTO followup_items (party_key, state, opened_at, last_inbound_at, channels, inbound_count) VALUES ('phone:2025550106', 'open', ?, ?, 'sms', 1)",
          [T, T]);
        fresh = ins.insertId;
        await sweepConn.commit();
      } finally { sweepConn.release(); }
      const r = await click;
      expect([r.status, r.body.changed, r.body.message]).toEqual([200, false, 'This follow-up was already closed: someone replied.']);
      expect(await row(fresh)).toMatchObject({ state: 'open', closed_by: null, open_uniq: 'phone:2025550106' });
      expect(await evs(fresh)).toEqual([]);
    });

    // Triage's writeVerdict updates by id: PRIMARY, then uk_followup_open. Against a click (open_uniq, then
    // PRIMARY) that is a real deadlock; the click — the lighter transaction — is the victim, re-runs its span
    // once and answers. The triage side is made heavier (event rows first) so InnoDB picks the click.
    test('a click that is a deadlock victim re-runs its span once and answers — never a 500', async () => {
      const id = await item({ party: 'phone:2025550108' });
      const triConn = await pool.getConnection();
      let click;
      try {
        await triConn.beginTransaction();
        for (let i = 0; i < 4; i++) await triConn.query("INSERT INTO followup_events (item_id, actor, action) VALUES (?, 'system', 'triage_failed')", [id]);
        await triConn.query('SELECT * FROM followup_items WHERE id = ? FOR UPDATE', [id]);
        click = post(id, 'done');
        await flush(); await flush();
        await triConn.query("UPDATE followup_items SET state = 'dismissed', closed_at = UTC_TIMESTAMP(), close_reason = 'dismissed' WHERE id = ?", [id]);
        await triConn.query("INSERT INTO followup_events (item_id, actor, action) VALUES (?, 'system', 'dismissed')", [id]);
        await triConn.commit();
      } finally { triConn.release(); }
      const r = await click;
      expect([r.status, r.body.changed, r.body.message]).toEqual([200, false, 'This follow-up was already dropped.']);
      expect((await evs(id)).filter((e) => e.actor === 'user:5')).toEqual([]);
    });

    test('a span that loses its lock twice is 409 busy "try again" — not a 500', async () => {
      const id = await item({ party: 'phone:2025550109' });
      // every span's first lock fails as a lost lock (the pool's own reads still work)
      const spy = jest.spyOn(pool, 'getConnection').mockImplementation(async function () {
        const conn = await Object.getPrototypeOf(pool).getConnection.call(pool);
        const q0 = conn.query.bind(conn);
        conn.query = async (sql, ...rest) => {
          if (/FOR UPDATE/.test(String(sql))) throw Object.assign(new Error('Lock wait timeout exceeded'), { code: 'ER_LOCK_WAIT_TIMEOUT' });
          return q0(sql, ...rest);
        };
        const rel = conn.release.bind(conn);
        conn.release = () => { conn.query = q0; rel(); };
        return conn;
      });
      let r;
      try { r = await post(id, 'done'); } finally { spy.mockRestore(); }
      expect([r.status, r.body.code]).toEqual([409, 'busy']);
      expect(r.body.message).toMatch(/try again/i);
      expect(await row(id)).toMatchObject({ state: 'open', closed_by: null });
      expect(await evs(id)).toEqual([]);
    });

    test('expect_last_inbound_at: a new inbound since the page loaded → 409 changed, nothing written; the current value passes', async () => {
      const id = await item({ party: 'phone:2025550105', last: '2026-12-08 15:00:00' });
      await q("UPDATE followup_items SET last_inbound_at = '2026-12-08 16:30:00', inbound_count = 2 WHERE id = ?", [id]);
      for (const seg of ['done', 'not-needed', 'task']) {
        const r = await post(id, seg, { expect_last_inbound_at: '2026-12-08T15:00:00.000Z' });
        expect([seg, r.status, r.body.code]).toEqual([seg, 409, 'changed']);
      }
      const snz = await post(id, 'snooze', { until: firmDay(2), expect_last_inbound_at: '2026-12-08T15:00:00.000Z' });
      expect([snz.status, snz.body.code]).toEqual([409, 'changed']);
      expect(await row(id)).toMatchObject({ state: 'open' });
      expect(await evs(id)).toEqual([]);
      expect(await q('SELECT COUNT(*) AS n FROM tasks')).toEqual([{ n: 0 }]);
      const ok = await post(id, 'done', { expect_last_inbound_at: '2026-12-08T16:30:00.000Z' });
      expect(ok.body.changed).toBe(true);
      expect((await post(id, 'done', { expect_last_inbound_at: 'not a date' })).body.changed).toBe(false); // closed first: the second click
    });

    test('a malformed expect_last_inbound_at is a 400 on an open item', async () => {
      const id = await item({ party: 'phone:2025550106' });
      const r = await post(id, 'done', { expect_last_inbound_at: 'yesterday' });
      expect([r.status, r.body.code]).toEqual([400, 'bad_input']);
    });

    test('unknown item → 404', async () => {
      expect((await post(999, 'done')).status).toBe(404);
      expect((await call('GET', '/api/followups/999')).status).toBe(404);
    });
  });

  // ── Snooze ─────────────────────────────────────────────────────────────────
  describe('snooze', () => {
    test('until = the start of that firm-local day in UTC; re-snoozing to the same day changes nothing; a new day does', async () => {
      const id = await item({ party: 'phone:2025550110' });
      const day = firmDay(3);
      const start = DateTime.fromISO(day, { zone: FIRM_TZ }).toUTC().toISO({ suppressMilliseconds: false });
      const r = await post(id, 'snooze', { until: day });
      expect(r.body).toMatchObject({ changed: true, changes: { state: 'snoozed', snooze_until: new Date(start).toISOString() } });
      expect(r.body.item).toMatchObject({ state: 'snoozed', snooze_ended: false });
      expect((await row(id)).snooze_until.toISOString()).toBe(new Date(start).toISOString());
      expect(await evs(id)).toEqual([{ action: 'snoozed', actor: 'user:5', detail: { from_state: 'open', until: new Date(start).toISOString() } }]);
      expect((await post(id, 'snooze', { until: day })).body).toMatchObject({ changed: false, message: 'Already snoozed until then.' });
      const r2 = await post(id, 'snooze', { until: firmDay(5) });
      expect(r2.body.changed).toBe(true);
      expect((await evs(id))[1].detail.from_state).toBe('snoozed');
    });

    test('today, the past, a non-date and a non-real date are refused; nothing written', async () => {
      const id = await item({ party: 'phone:2025550111' });
      for (const until of [firmDay(0), firmDay(-1), 'tomorrow', '2026-02-30', firmDay(400), undefined]) {
        const r = await post(id, 'snooze', { until });
        expect([String(until), r.status]).toEqual([String(until), 400]);
      }
      expect(await row(id)).toMatchObject({ state: 'open', snooze_until: null });
      expect(await evs(id)).toEqual([]);
    });

    test('a closed item is not snoozed (no write)', async () => {
      const id = await item({ party: 'phone:2025550113', state: 'done', closeReason: 'manual', closedBy: 5 });
      expect((await post(id, 'snooze', { until: firmDay(2) })).body).toMatchObject({ changed: false });
      expect(await row(id)).toMatchObject({ state: 'done', snooze_until: null });
      expect(await evs(id)).toEqual([]);
    });

    test('a new inbound re-opens a snoozed item (the sweep) — the snooze set here is the sweep\'s to clear', async () => {
      const id = await item({ party: 'phone:2025550112' });
      await post(id, 'snooze', { until: firmDay(2) });
      expect((await row(id)).open_uniq).toBe('phone:2025550112'); // still the party's one open item
    });
  });

  // ── Reassign ───────────────────────────────────────────────────────────────
  describe('reassign', () => {
    test('to a staff user, to nobody, no-op when unchanged; refuses automation / disabled / missing', async () => {
      const id = await item({ party: 'phone:2025550120', owner: 5 });
      const r = await post(id, 'reassign', { owner_user_id: 1 });
      expect(r.body).toMatchObject({ changed: true, changes: { owner_user_id: 1 } });
      expect(r.body.item.owner).toEqual({ user_id: 1, name: 'Avery Attorney' });
      expect((await post(id, 'reassign', { owner_user_id: 1 })).body).toMatchObject({ changed: false, message: 'Already assigned there.' });
      expect((await post(id, 'reassign', { owner_user_id: null })).body).toMatchObject({ changed: true, changes: { owner_user_id: null } });
      for (const bad of [9, 12, 0, 77, 'x']) {
        expect([bad, (await post(id, 'reassign', { owner_user_id: bad })).status]).toEqual([bad, 400]);
      }
      expect((await post(id, 'reassign', {})).status).toBe(400);
      expect((await evs(id)).map((e) => [e.action, e.actor, e.detail])).toEqual([
        ['reassigned', 'user:5', { from: 5, to: 1 }], ['reassigned', 'user:5', { from: 1, to: null }]]);
    });

    test('a closed item is not reassigned', async () => {
      const id = await item({ party: 'phone:2025550121', state: 'done', closeReason: 'replied' });
      expect((await post(id, 'reassign', { owner_user_id: 1 })).body.changed).toBe(false);
      expect(await evs(id)).toEqual([]);
    });
  });

  // ── Make task ──────────────────────────────────────────────────────────────
  describe('make task', () => {
    test('creates one linked task, closes the item, notifies after commit only', async () => {
      const notify = jest.spyOn(taskService, 'notifyAssignment').mockResolvedValue(undefined);
      const create = jest.spyOn(taskService, 'createTask');
      const remind = jest.spyOn(taskService, 'scheduleDueReminder');
      const id = await item({ party: 'contact:101', contact: 101, kase: 'CASEAAAA', owner: 1 });
      const r = await post(id, 'task', { due: firmDay(4) });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ changed: true, changes: { state: 'done', close_reason: 'manual', closed_by: 5 } });
      const [t] = await q('SELECT * FROM tasks');
      expect(r.body.task_id).toBe(t.task_id);
      expect(t).toMatchObject({ task_from: 5, task_to: 1, task_title: 'Wants a call back about the hearing.', task_source: 'followups',
        task_link_type: 'case', task_link_id: 'CASEAAAA' });
      expect(t.task_desc).toBe(`Wants a call back about the hearing.\nCall back.\nFrom Follow-ups item #${id}.`);
      expect(String(t.task_due instanceof Date ? t.task_due.toISOString() : t.task_due).slice(0, 10)).toBe(firmDay(4));
      expect((await evs(id)).map((e) => [e.action, e.actor, e.detail])).toEqual([['task_made', 'user:5', { from_state: 'open', task_id: t.task_id }]]);
      await flush();
      expect(notify).toHaveBeenCalledTimes(1);
      expect(notify.mock.calls[0][1]).toMatchObject({ id: t.task_id });
      // createTask schedules nothing; the reminder is scheduled by followups after the commit, on the pool.
      expect(create.mock.calls[0][1]).toMatchObject({ send_assignment_email: false, schedule_reminders: false });
      expect(remind).toHaveBeenCalledTimes(1);
      expect(remind.mock.calls[0][0]).toBe(pool);
      expect(remind.mock.calls[0].slice(1)).toEqual([t.task_id, firmDay(4)]);
      const jobs = await q("SELECT data FROM scheduled_jobs WHERE name LIKE 'Task due reminder%'");
      expect(jobs).toHaveLength(1);
      expect((await q('SELECT task_due_job_id FROM tasks'))[0].task_due_job_id).not.toBeNull();
      // Second click: nothing more.
      expect((await post(id, 'task')).body.changed).toBe(false);
      expect(await q('SELECT COUNT(*) AS n FROM tasks')).toEqual([{ n: 1 }]);
    });

    test('link: the contact when there is no case, none for an unknown party; to = owner, else the clicker; title given', async () => {
      jest.spyOn(taskService, 'notifyAssignment').mockResolvedValue(undefined);
      const a = await item({ party: 'contact:101', contact: 101 });
      await post(a, 'task', { title: 'Call Pat' });
      const b = await item({ party: 'phone:2025550130', want: null });
      await post(b, 'task', { to: 6 });
      const c = await item({ party: 'email:x@example.com', category: 'personal', want: 'never in a task', action: 'nor this' });
      await post(c, 'task');
      const ts = await q('SELECT task_to, task_title, task_link_type, task_link_id, task_desc FROM tasks ORDER BY task_id');
      expect(ts).toEqual([
        { task_to: 5, task_title: 'Call Pat', task_link_type: 'contact', task_link_id: '101', task_desc: `Wants a call back about the hearing.\nCall back.\nFrom Follow-ups item #${a}.` },
        { task_to: 6, task_title: 'Follow up', task_link_type: null, task_link_id: null, task_desc: `Call back.\nFrom Follow-ups item #${b}.` },
        { task_to: 5, task_title: 'never in a task', task_link_type: null, task_link_id: null, task_desc: `From Follow-ups item #${c}.` },
      ]);
    });

    test('to an automation / disabled user, a bad due or an over-long title → 400; no task, item open', async () => {
      const notify = jest.spyOn(taskService, 'notifyAssignment').mockResolvedValue(undefined);
      const id = await item({ party: 'phone:2025550131' });
      for (const body of [{ to: 9 }, { to: 12 }, { due: 'friday' }, { title: 'x'.repeat(101) }]) {
        expect([JSON.stringify(body), (await post(id, 'task', body)).status]).toEqual([JSON.stringify(body), 400]);
      }
      expect(await q('SELECT COUNT(*) AS n FROM tasks')).toEqual([{ n: 0 }]);
      expect((await row(id)).state).toBe('open');
      await flush();
      expect(notify).not.toHaveBeenCalled();
    });

    test('a span failing after createTask leaves no task, no reminder, no log row, and sends nothing', async () => {
      const notify = jest.spyOn(taskService, 'notifyAssignment').mockResolvedValue(undefined);
      const remind = jest.spyOn(taskService, 'scheduleDueReminder');
      const id = await item({ party: 'contact:101', contact: 101, owner: 1 });
      await q('RENAME TABLE followup_events TO followup_events_off'); // the task_made event INSERT fails after createTask
      let r;
      try { r = await post(id, 'task', { due: firmDay(4) }); } finally { await q('RENAME TABLE followup_events_off TO followup_events'); }
      expect(r.status).toBe(500);
      await flush(); await flush();
      expect(await q('SELECT COUNT(*) AS n FROM tasks')).toEqual([{ n: 0 }]);
      expect(await q('SELECT COUNT(*) AS n FROM scheduled_jobs')).toEqual([{ n: 0 }]);
      expect(await q("SELECT COUNT(*) AS n FROM log WHERE log_type = 'task'")).toEqual([{ n: 0 }]);
      expect(notify).not.toHaveBeenCalled();
      expect(remind).not.toHaveBeenCalled();
      expect(await row(id)).toMatchObject({ state: 'open', closed_by: null });
    });

    test('a post-commit reminder that fails leaves the task and the closed item as committed; the email still goes', async () => {
      const notify = jest.spyOn(taskService, 'notifyAssignment').mockResolvedValue(undefined);
      jest.spyOn(taskService, 'scheduleDueReminder').mockRejectedValue(new Error('scheduler down'));
      const errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
      const id = await item({ party: 'contact:101', contact: 101, owner: 1 });
      const r = await post(id, 'task', { due: firmDay(4) });
      await flush(); await flush();
      expect([r.status, r.body.changed]).toEqual([200, true]);
      expect(await q('SELECT COUNT(*) AS n FROM tasks')).toEqual([{ n: 1 }]);
      expect(await q('SELECT COUNT(*) AS n FROM scheduled_jobs')).toEqual([{ n: 0 }]);
      expect(await row(id)).toMatchObject({ state: 'done', closed_by: 5 });
      expect(notify).toHaveBeenCalledTimes(1);
      expect(errSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/due reminder failed: scheduler down/);
    });

    test('no due date → no reminder scheduled at all', async () => {
      jest.spyOn(taskService, 'notifyAssignment').mockResolvedValue(undefined);
      const remind = jest.spyOn(taskService, 'scheduleDueReminder');
      const id = await item({ party: 'contact:101', contact: 101, owner: 1 });
      expect((await post(id, 'task')).body.changed).toBe(true);
      await flush();
      expect(remind).not.toHaveBeenCalled();
      expect(await q('SELECT COUNT(*) AS n FROM scheduled_jobs')).toEqual([{ n: 0 }]);
    });

    test('the transaction-following handle: the connection while the span is open, the pool after', async () => {
      const conn = { query: jest.fn(async () => ['conn']) }, db = { query: jest.fn(async () => ['db']) };
      const h = actSvc._test.followingHandle(conn, db);
      expect(await h.query('x')).toEqual(['conn']);
      h.over = true;
      expect(await h.query('y')).toEqual(['db']);
    });
  });

  // ── Restore ────────────────────────────────────────────────────────────────
  describe('restore', () => {
    const spam = () => aiService.call.mockImplementation(async (db, o) => {
      const [r] = await db.query("INSERT INTO ai_calls (prompt_key, model, status, consumer_ref, created_at) VALUES (?, ?, 'ok', ?, UTC_TIMESTAMP())",
        [o.promptKey, o.model, o.consumerRef]);
      return { callId: r.insertId, ok: true, json: { category: 'spam', needs_reply: false, handled_live: false, want: 'Sells SEO.',
        suggested_action: 'Ignore.', priority: 'low', owner_role: 'office', ack_eligible: false, no_message: false } };
    });

    test('a dismissed item re-opens; the real triage then never auto-drops the party — this item or a later one', async () => {
      spam();
      const m = await mailIn({ from: 'Sam Roe <sam@example.com>', body: 'Hi, I need help with a garnishment.' });
      const id = await item({ party: 'email:sam@example.com', state: 'dismissed', category: 'spam', closeReason: 'dismissed',
        refs: [['mail_messages', m]] });
      const r = await post(id, 'restore');
      expect(r.body).toMatchObject({ changed: true, changes: { state: 'open', closed_at: null, closed_by: null, close_reason: null } });
      expect(r.body.item).toMatchObject({ state: 'open', group: 'main', category: 'spam' }); // the verdict fields are kept
      expect(await row(id)).toMatchObject({ state: 'open', open_uniq: 'email:sam@example.com' });
      expect((await evs(id)).map((e) => [e.action, e.actor, e.detail])).toEqual([
        ['restored', 'user:5', { from_state: 'dismissed', close_reason: 'dismissed', merged_into: null }]]);
      // Triage runs (hash cleared, as a new inbound would): the model says spam again; the restored party stays open.
      await q('UPDATE followup_items SET triage_hash = NULL WHERE id = ?', [id]);
      const out = await triage.runTriage(pool, { now: new Date('2026-12-08T20:00:00Z') });
      expect(out).toMatchObject({ called: 1, dismissed: 0, kept_restored: 1 });
      expect(await row(id)).toMatchObject({ state: 'open' });
      // A later item of the same party (after a close) is protected too.
      await q("UPDATE followup_items SET state = 'done', closed_at = UTC_TIMESTAMP(), close_reason = 'manual', closed_by = 5 WHERE id = ?", [id]);
      const m2 = await mailIn({ from: 'sam@example.com', body: 'Following up.', at: '2026-12-09 15:00:00' });
      const id2 = await item({ party: 'email:sam@example.com', last: '2026-12-09 15:00:00', category: null, refs: [['mail_messages', m2]] });
      const out2 = await triage.runTriage(pool, { now: new Date('2026-12-09T20:00:00Z') });
      expect(out2).toMatchObject({ dismissed: 0, kept_restored: 1 });
      expect(await row(id2)).toMatchObject({ state: 'open' });
    });

    test('control: without the restore the same answer dismisses (the test above is not vacuous)', async () => {
      spam();
      const m = await mailIn({ from: 'sam@example.com', body: 'Hi, I need help with a garnishment.' });
      const id = await item({ party: 'email:sam@example.com', category: null, refs: [['mail_messages', m]] });
      const out = await triage.runTriage(pool, { now: new Date('2026-12-08T20:00:00Z') });
      expect(out).toMatchObject({ dismissed: 1 });
      expect((await row(id)).state).toBe('dismissed');
    });

    test('a triage-closed no_reply_needed item restores too; a person-closed or open one does not', async () => {
      const a = await item({ party: 'phone:2025550140', state: 'done', closeReason: 'no_reply_needed' });
      expect((await post(a, 'restore')).body).toMatchObject({ changed: true, changes: { state: 'open' } });
      const b = await item({ party: 'phone:2025550141', state: 'done', closeReason: 'no_reply_needed', closedBy: 5 });
      expect((await post(b, 'restore')).body).toMatchObject({ changed: false, message: 'Only a dropped follow-up can be restored.' });
      const c = await item({ party: 'phone:2025550142' });
      expect((await post(c, 'restore')).body).toMatchObject({ changed: false, message: 'This follow-up is already open.' });
      expect([...(await evs(b)), ...(await evs(c))]).toEqual([]);
    });

    test('the party already has an open item → merged_into, the dropped one stays closed, the restore is remembered; a second click is a no-op', async () => {
      const dropped = await item({ party: 'phone:2025550143', state: 'dismissed', category: 'spam', closeReason: 'dismissed' });
      const open = await item({ party: 'phone:2025550143', last: '2026-12-09 10:00:00' });
      const r = await post(dropped, 'restore');
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ changed: true, changes: {}, merged_into: open });
      expect(r.body.message).toContain(`#${open}`);
      expect(await row(dropped)).toMatchObject({ state: 'dismissed' });
      expect((await evs(dropped)).map((e) => [e.action, e.detail])).toEqual([
        ['restored', { from_state: 'dismissed', close_reason: 'dismissed', merged_into: open }]]);
      expect((await evs(open)).map((e) => [e.action, e.actor, e.detail])).toEqual([['restored', 'user:5', { restored_from: dropped }]]);
      expect((await post(dropped, 'restore')).body).toMatchObject({ changed: false, message: 'Already restored.' });
      expect(await evs(dropped)).toHaveLength(1);
      expect(await evs(open)).toHaveLength(1);
      // Triage's restored lookup sees it.
      const restored = await pool.query(
        "SELECT DISTINCT i.party_key FROM followup_events e JOIN followup_items i ON i.id = e.item_id WHERE e.action = 'restored'");
      expect(restored[0].map((x) => x.party_key)).toEqual(['phone:2025550143']);
    });

    test('identity: a dropped phone item whose number now belongs to a contact with an open item → merged into the contact\'s', async () => {
      await q("INSERT INTO contact_phones (contact_id, phone) VALUES (101, '2025550144')");
      const dropped = await item({ party: 'phone:2025550144', state: 'dismissed', category: 'spam', closeReason: 'dismissed' });
      const open = await item({ party: 'contact:101', contact: 101 });
      const r = await post(dropped, 'restore');
      expect(r.body).toMatchObject({ changed: true, merged_into: open });
      expect((await row(dropped)).state).toBe('dismissed');
      // the protection rides with the contact's own item: end-date the number and the contact is still restored
      await q("UPDATE contact_phones SET end_date = '2026-12-01' WHERE phone = '2025550144'");
      const restored = await pool.query(
        "SELECT DISTINCT i.party_key FROM followup_events e JOIN followup_items i ON i.id = e.item_id WHERE e.action = 'restored'");
      expect(restored[0].map((x) => x.party_key).sort()).toEqual(['contact:101', 'phone:2025550144']);
    });

    test('an uncommitted racing insert of the party\'s open item: the restore waits, then takes merged_into — never a 500', async () => {
      const dropped = await item({ party: 'phone:2025550145', state: 'dismissed', category: 'spam', closeReason: 'dismissed' });
      const sweepConn = await pool.getConnection();
      let insertId;
      try {
        await sweepConn.beginTransaction();
        const [ins] = await sweepConn.query(
          "INSERT INTO followup_items (party_key, state, opened_at, last_inbound_at, channels, inbound_count) VALUES ('phone:2025550145', 'open', ?, ?, 'sms', 1)",
          [T, T]);
        insertId = ins.insertId;
        const click = post(dropped, 'restore');
        await flush(); await flush();
        await sweepConn.commit();
        const r = await click;
        expect(r.status).toBe(200);
        expect(r.body).toMatchObject({ changed: true, merged_into: insertId });
      } finally { sweepConn.release(); }
      expect((await row(dropped)).state).toBe('dismissed');
      expect(await q("SELECT COUNT(*) AS n FROM followup_items WHERE open_uniq = 'phone:2025550145'")).toEqual([{ n: 1 }]);
    });

    // Review item 1, on the real engine. A restore that finds no open item holds a GAP lock on uk_followup_open;
    // a sweep holding the same gap (its lockOpen of a DIFFERENT party's key, no row) then inserting that key
    // deadlocks with the restore's re-open. The restore — the lighter side — is the victim. Its re-run is the
    // same span: this party still has no open item, so it re-opens, for real. (The old 'merge' re-run answered
    // "Restored." and re-opened nothing.)
    test('a different party\'s sweep insert in the same index gap: the restore is the deadlock victim, re-runs, and really re-opens', async () => {
      const dropped = await item({ party: 'phone:2025550150', state: 'dismissed', category: 'spam', closeReason: 'dismissed' });
      const other = await item({ party: 'phone:2025550101' });   // weight for the sweep side: rows it has written
      const sweepConn = await pool.getConnection();
      let click;
      try {
        await sweepConn.beginTransaction();
        for (let i = 0; i < 4; i++) await sweepConn.query("INSERT INTO followup_events (item_id, actor, action) VALUES (?, 'system', 'opened')", [other]);
        expect((await sweepConn.query('SELECT * FROM followup_items WHERE open_uniq = ? FOR UPDATE', ['phone:2025550160']))[0]).toEqual([]);
        click = post(dropped, 'restore');
        await flush(); await flush();
        await sweepConn.query(
          "INSERT INTO followup_items (party_key, state, opened_at, last_inbound_at, channels, inbound_count) VALUES ('phone:2025550160', 'open', ?, ?, 'sms', 1)",
          [T, T]);
        await flush();
        await sweepConn.commit();
      } finally { sweepConn.release(); }
      const r = await click;
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ changed: true, changes: { state: 'open' } });
      expect(r.body.merged_into).toBeUndefined();
      expect(await row(dropped)).toMatchObject({ state: 'open', open_uniq: 'phone:2025550150', closed_at: null });
      expect((await evs(dropped)).map((e) => [e.action, e.detail.merged_into])).toEqual([['restored', null]]);
      expect(await q("SELECT COUNT(*) AS n FROM followup_items WHERE open_uniq = 'phone:2025550160'")).toEqual([{ n: 1 }]);
    });
  });

  // ── Gates ──────────────────────────────────────────────────────────────────
  describe('capability gates per route', () => {
    const KEY_VIEW = 'yck_' + 'v'.repeat(22);   // secret-scan: allow
    const KEY_OTHER = 'yck_' + 'o'.repeat(22);  // secret-scan: allow
    beforeEach(async () => {
      await q("INSERT INTO api_keys (id, label, key_hash, scopes) VALUES (21, 'view-bot', ?, ?), (22, 'other-bot', ?, ?)",
        [apiKeys.hashKey(KEY_VIEW), JSON.stringify(['followups.view']), apiKeys.hashKey(KEY_OTHER), JSON.stringify(['firm.lists'])]);
      apiKeys._resetCache && apiKeys._resetCache();
    });
    const SEGS = ['done', 'snooze', 'not-needed', 'reassign', 'task', 'restore'];

    test('no credentials → 401 everywhere', async () => {
      const id = await item({ party: 'phone:2025550150' });
      expect((await call('GET', '/api/followups', { headers: {} })).status).toBe(401);
      expect((await call('GET', `/api/followups/${id}`, { headers: {} })).status).toBe(401);
      for (const s of SEGS) expect([s, (await post(id, s, {}, {})).status]).toEqual([s, 401]);
    });

    test('roles: staff / attorney / admin / it / su pass; automation, form_dev, none → 403 on every route', async () => {
      const id = await item({ party: 'phone:2025550151' });
      for (const roles of [['staff'], ['attorney'], ['admin'], ['it'], ['su']]) {
        expect([roles, (await call('GET', '/api/followups', { headers: tok(roles) })).status]).toEqual([roles, 200]);
      }
      for (const roles of [['automation'], ['form_dev'], []]) {
        const h = tok(roles);
        expect([roles, (await call('GET', '/api/followups', { headers: h })).status]).toEqual([roles, 403]);
        expect([roles, (await call('GET', `/api/followups/${id}`, { headers: h })).status]).toEqual([roles, 403]);
        for (const s of SEGS) expect([roles, s, (await post(id, s, {}, h)).status]).toEqual([roles, s, 403]);
      }
      expect(await evs(id)).toEqual([]);
    });

    test('API keys: a view-scoped key reads but cannot act; another scope is refused; a NULL-scope key reads and cannot act (no user)', async () => {
      const id = await item({ party: 'phone:2025550152' });
      const v = { 'x-api-key': KEY_VIEW }, o = { 'x-api-key': KEY_OTHER }, n = { 'x-api-key': process.env.INTERNAL_API_KEY };
      expect((await call('GET', '/api/followups', { headers: v })).status).toBe(200);
      expect((await call('GET', `/api/followups/${id}`, { headers: v })).status).toBe(200);
      for (const s of SEGS) {
        const r = await post(id, s, {}, v);
        expect([s, r.status, r.body.missingCapability]).toEqual([s, 403, 'followups.manage']);
      }
      expect((await call('GET', '/api/followups', { headers: o })).status).toBe(403);
      expect((await call('GET', '/api/followups', { headers: n })).status).toBe(200);
      const r = await post(id, 'done', {}, n);
      expect([r.status, r.body.code]).toEqual([403, 'no_user']);
      expect((await row(id)).state).toBe('open');
      expect(await evs(id)).toEqual([]);
    });

    test('list filters reach the read model (mine = the JWT\'s user); a bad filter is a 400', async () => {
      const mine = await item({ party: 'phone:2025550153', owner: 5 });
      await item({ party: 'phone:2025550154', owner: 1 });
      const r = await call('GET', '/api/followups?owner=mine');
      expect(r.body.rows.map((x) => x.id)).toEqual([mine]);
      expect(r.body.counts).toEqual({ open: 1, snoozed: 0 });
      expect((await call('GET', '/api/followups?state=bogus')).status).toBe(400);
      expect((await call('GET', '/api/followups?owner=mine', { headers: { 'x-api-key': process.env.INTERNAL_API_KEY } })).status).toBe(400);
    });
  });

  // ── Detail ─────────────────────────────────────────────────────────────────
  describe('GET /api/followups/:id', () => {
    test('row + events (newest first, names) + snippets: mail clipped and unquoted, sms, call with its summary, restricted withheld', async () => {
      const long = 'Please call me. '.repeat(60) + '\n\nOn Mon, Dec 7, 2026 at 9:00 AM Stuart wrote:\n> quoted old text';
      const m = await mailIn({ body: long, subject: '<b>Help</b>' });
      const s = await phoneEv({ body: '<script>alert(1)</script> are you open?', at: '2026-12-08 16:00:00' });
      const c = await phoneEv({ type: 'call', body: null, at: '2026-12-08 17:00:00',
        extra: { provider_status: 'Accepted', started_at: '2026-12-08T17:00:00.000Z', ended_at: '2026-12-08T17:01:30.000Z' } });
      const media = await q("INSERT INTO comms_media (channel, kind, source_table, source_id, restricted) VALUES ('phone', 'call_recording', 'phone_event_log', ?, 0)", [c]);
      await q("INSERT INTO comms_transcripts (media_id, phone_event_id, state, summary_text) VALUES (?, ?, 'summarized', 'Caller asks about the 341 date.')", [media.insertId, c]);
      const c2 = await phoneEv({ type: 'call', body: null, at: '2026-12-08 18:00:00', extra: { provider_status: 'Accepted' } });
      const media2 = await q("INSERT INTO comms_media (channel, kind, source_table, source_id, restricted) VALUES ('phone', 'voicemail', 'phone_event_log', ?, 1)", [c2]);
      await q("INSERT INTO comms_transcripts (media_id, phone_event_id, state, summary_text) VALUES (?, ?, 'summarized', 'SECRET restricted words')", [media2.insertId, c2]);
      const id = await item({ party: 'contact:101', contact: 101, refs: [['phone_event_log', c2], ['phone_event_log', c], ['phone_event_log', s], ['mail_messages', m]] });
      await q("INSERT INTO followup_events (item_id, actor, action, detail) VALUES (?, 'system', 'opened', NULL), (?, 'user:1', 'reassigned', '{\"from\":null,\"to\":1}')", [id, id]);

      const r = await call('GET', `/api/followups/${id}`);
      expect(r.status).toBe(200);
      expect(r.body.item).toMatchObject({ id, who: { display: 'Pat Doe' } });
      expect(r.body.events.map((e) => [e.action, e.actor_name])).toEqual([['reassigned', 'Avery Attorney'], ['opened', 'System']]);
      const sn = r.body.snippets;
      expect(sn.map((x) => x.kind)).toEqual(['voicemail', 'call', 'sms', 'email']);
      expect(sn[0]).toMatchObject({ withheld: true, text: null });
      expect(JSON.stringify(r.body)).not.toContain('SECRET restricted');
      expect(sn[1]).toMatchObject({ direction: 'incoming', status: 'Accepted', seconds: 90, text: 'Caller asks about the 341 date.', withheld: false });
      expect(sn[2].text).toBe('<script>alert(1)</script> are you open?'); // data, verbatim: the page renders text
      expect(sn[3].subject).toBe('<b>Help</b>');
      expect(sn[3].text.length).toBe(actSvc.SNIPPET_CHARS);
      expect(sn[3].text.endsWith('…')).toBe(true);
      expect(sn[3].text).not.toContain('quoted old text');
    });

    test('an email snippet drops the quoted reply below it', async () => {
      const m = await mailIn({ body: 'Yes, Tuesday works for me.\n\nOn Mon, Dec 7, 2026 at 9:00 AM Stuart wrote:\n> Can you come in Tuesday?' });
      const id = await item({ party: 'contact:101', contact: 101, refs: [['mail_messages', m]] });
      const r = await call('GET', `/api/followups/${id}`);
      expect(r.body.snippets[0].text).toBe('Yes, Tuesday works for me.');
    });

    test('a personal item: metadata only — no want, no subject, no text', async () => {
      const m = await mailIn({ body: 'private family matter', subject: 'family' });
      const s = await phoneEv({ body: 'private text', at: '2026-12-08 16:00:00' });
      const id = await item({ party: 'contact:101', contact: 101, category: 'personal', want: 'x', action: 'y',
        refs: [['phone_event_log', s], ['mail_messages', m]] });
      const r = await call('GET', `/api/followups/${id}`);
      expect(r.body.item).toMatchObject({ want: null, suggested_action: null });
      expect(r.body.snippets.map((x) => [x.kind, x.text, x.subject ?? null])).toEqual([['sms', null, null], ['email', null, null]]);
      expect(JSON.stringify(r.body)).not.toMatch(/private/);
    });
  });

  test('the history never carries the model\'s text: a personal item\'s earlier non-personal verdict loses want / suggested_action', async () => {
    const id = await item({ party: 'contact:101', contact: 101, category: 'personal', want: null, action: null });
    const v = (o) => JSON.stringify({ verdict: { category: 'client', needs_reply: true, handled_live: false, want: 'EARLIER want text',
      suggested_action: 'EARLIER action text', priority: 'high', owner_role: 'case', ack_eligible: false, ...o }, hash: 'h1', kept: null, model: 'm' });
    await q("INSERT INTO followup_events (item_id, actor, action, detail) VALUES (?, 'system', 'triaged', ?), (?, 'system', 'triaged', ?)",
      [id, v({}), id, v({ category: 'personal', want: null, suggested_action: null, priority: 'normal' })]);
    const r = await call('GET', `/api/followups/${id}`);
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body)).not.toMatch(/EARLIER/);
    const [latest, earlier] = r.body.events;
    expect(earlier.detail).toEqual({ verdict: { category: 'client', needs_reply: true, handled_live: false, priority: 'high', owner_role: 'case',
      ack_eligible: false }, hash: 'h1', kept: null, model: 'm' });
    expect(latest.detail.verdict).toMatchObject({ category: 'personal', priority: 'normal' });
    expect('want' in latest.detail.verdict).toBe(false);
  });

  test('every event action this slice writes is in the sweep\'s EVENT_ACTIONS', async () => {
    jest.spyOn(taskService, 'notifyAssignment').mockResolvedValue(undefined);
    const a = await item({ party: 'phone:2025550160' });
    await post(a, 'snooze', { until: firmDay(2) });
    await post(a, 'reassign', { owner_user_id: 1 });
    await post(a, 'done');
    const b = await item({ party: 'phone:2025550161' });
    await post(b, 'not-needed');
    const c = await item({ party: 'phone:2025550162' });
    await post(c, 'task');
    const e = await item({ party: 'phone:2025550163', state: 'dismissed', closeReason: 'dismissed' });
    await post(e, 'restore');
    const acts = (await q("SELECT DISTINCT action FROM followup_events WHERE actor LIKE 'user:%'")).map((x) => x.action).sort();
    expect(acts).toEqual(['done', 'not_needed', 'reassigned', 'restored', 'snoozed', 'task_made']);
    for (const x of acts) expect(sweep.EVENT_ACTIONS).toContain(x);
    for (const x of acts) expect(x.length).toBeLessThanOrEqual(24);
  });
});
