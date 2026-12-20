// tests/followupFlag.mysql.test.js
//
/**
 * Follow-ups F4b — Flag for review and Report a problem, driven over HTTP through
 * the real routes/api.followups.js (real requireAuth, real capabilities) on a REAL
 * MySQL engine (services/followupFlagService.js; the Flagged chip in
 * services/followupListService.js; ref/FOLLOWUPS_DESIGN.md §6, §13 "As built — F4b").
 *
 * Covers: a flag creates ONE task for the reviewer (the note, who flagged, the item
 * id and its deep link — never the item's want or message text; no due, no link)
 * and ONE followup_events row ('flagged', actor user:<id>, detail {task_id, to}) and
 * leaves the item row byte-for-byte as it was, on an open, a closed and a dropped
 * item; a missing item is 404 with nothing written; the reviewer (setting, its
 * fallback, an explicit `to`, none → 400 no_reviewer); the note's bounds; the chip
 * rule (an open flag task → flagged; completed / deleted → not; the newest open one;
 * a transferred task names its current assignee; a person's later action on the item
 * does not clear it) in the row, the list and the action answer; a span that fails
 * after createTask leaves no task, no task log, no event and sends nothing; a span
 * that loses a lock re-runs once (one task), twice → 409 busy (none); Report a
 * problem → a task only, no event; the routes' gates for a view key / no user.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Its OWN *_test DB (it drops and rebuilds every table it touches):
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_followups_f4b_test npx jest tests/followupFlag.mysql.test.js --runInBand
 * Server: UTC (--default-time-zone=+00:00), production sql_mode, named time zones
 * loaded (logService's CONVERT_TZ).
 *
 * MOCKED: lib/alerting (no transport), services/emailService and
 * services/phoneService (the assignment email / text would send) — everything else
 * runs: createTask, the task log row, notifyAssignment up to the send.
 *
 * Fixture data is synthetic: 202-555 numbers, example.com addresses, made-up names.
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-followups-f4b';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-internal-key-f4b';
process.env.APP_URL = 'https://app.example.com';   // app_url is an env-backed setting (lib/firmConfig): the task's deep link

jest.mock('../lib/alerting', () => ({ ...jest.requireActual('../lib/alerting'), alert: jest.fn(async () => ({ ok: true })) }));
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({ ok: true })) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({ ok: true })) }));

const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const mysql = require('mysql2/promise');
const { schemaFor } = require('./helpers/commsArchiveSchema');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[followupFlag.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
jest.setTimeout(30_000);

const TABLES = ['followup_items', 'followup_events', 'contacts', 'cases', 'users', 'events', 'tasks', 'app_settings', 'scheduled_jobs',
  'log', 'system_alerts', 'jwt_api_audit_log', 'api_keys', 'email_log', 'mail_messages'];   // mail_messages: getTask joins it (an email-linked task)
const SETTINGS = { email_automations: 'automations@4lsg.com', followup_review_user: '6', followup_owner_default: '1' };
const T = '2026-12-08 15:00:00';
const WANT = 'Wants to know the date of the meeting of creditors.';
const ACTION = 'Reply with the 341 date.';

let pool, server, base, emailService, taskService;
const q = async (sql, p) => (await pool.query(sql, p))[0];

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
const flag = (id, body, headers) => call('POST', `/api/followups/${id}/flag`, { body: body || {}, headers });
const report = (body, headers) => call('POST', '/api/followups/report', { body: body || {}, headers });

async function item({ party = 'contact:101', contact = 101, state = 'open', closeReason = null, closedBy = null, owner = 5 } = {}) {
  const r = await q(
    `INSERT INTO followup_items (party_key, contact_id, case_id, state, opened_at, last_inbound_at, channels, inbound_count, category,
       want, suggested_action, priority, owner_user_id, source_refs, closed_at, close_reason, closed_by)
     VALUES (?, ?, NULL, ?, ?, ?, 'email', 1, 'client', ?, ?, 'normal', ?, '[]', IF(? IN ('open','snoozed'), NULL, ?), ?, ?)`,
    [party, contact, state, T, T, WANT, ACTION, owner, state, T, closeReason, closedBy]);
  return r.insertId;
}
const row = async (id) => (await q('SELECT * FROM followup_items WHERE id = ?', [id]))[0];
const evs = (id) => q('SELECT action, actor, detail FROM followup_events WHERE item_id = ? ORDER BY id', [id]);
const allTasks = () => q('SELECT * FROM tasks ORDER BY task_id');
const flush = () => new Promise((r) => setTimeout(r, 60));
const setSetting = (k, v) => q('UPDATE app_settings SET `value` = ? WHERE `key` = ?', [v, k]);

d('Follow-ups Flag / Report a problem over HTTP (real MySQL)', () => {
  beforeAll(async () => {
    const dbName = TWIN.config.database;
    const root = await mysql.createConnection({ host: TWIN.config.host, port: TWIN.config.port, user: TWIN.config.user,
      password: TWIN.config.password });
    await root.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\``);
    await root.end();
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 10 });
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    const { creates, alters } = schemaFor(TABLES);
    if (creates.length !== TABLES.length) throw new Error(`schemaFor found ${creates.length} of ${TABLES.length} tables`);
    for (const s of creates) await q(s);
    for (const s of alters) await q(s);
    require('../lib/firmConfig')._test({ db: pool, resetCache: true });
    emailService = require('../services/emailService');
    taskService = require('../services/taskService');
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
    for (const [k, v] of Object.entries(SETTINGS)) await q('INSERT INTO app_settings (`key`, `value`) VALUES (?, ?)', [k, v]);
    require('../lib/firmConfig')._test({ resetCache: true });
    await q("INSERT INTO contacts (contact_id, contact_name, contact_type) VALUES (101, 'Pat Doe', 'Client')");
    emailService.sendEmail.mockClear();
    jest.restoreAllMocks();
  });

  describe('a flag', () => {
    test.each([
      ['an open item', {}],
      ['a closed item (a person\'s Done)', { state: 'done', closeReason: 'manual', closedBy: 5 }],
      ['a dropped item (triage dismissed it)', { state: 'dismissed', closeReason: 'dismissed' }],
    ])('on %s: one task for the reviewer, one flagged event, the item row untouched', async (_l, over) => {
      const id = await item(over);
      const before = await row(id);
      const r = await flag(id, { note: '  This is a lead, not spam.\r\nPlease check the rule.  ' });
      expect(r.status).toBe(200);
      const [t] = await allTasks();
      expect(await allTasks()).toHaveLength(1);
      expect(t).toMatchObject({ task_from: 5, task_to: 6, task_title: `Follow-up #${id} flagged for review`, task_source: 'followups',
        task_due: null, task_status: 'Pending', task_link_type: null, task_link_id: null });
      expect(t.task_desc).toBe(`This is a lead, not spam.\nPlease check the rule.\n\nFlagged by Casey Staff on Follow-ups item #${id}.\n`
        + `https://app.example.com/?open=tabFollowups~item-${id}`);
      expect(t.task_desc).not.toContain(WANT);
      expect(t.task_desc).not.toContain(ACTION);
      expect(await evs(id)).toEqual([{ action: 'flagged', actor: 'user:5', detail: { task_id: t.task_id, to: 6 } }]);
      expect(await row(id)).toEqual(before);
      const flagged = { task_id: t.task_id, reviewer: { user_id: 6, name: 'Indigo' } };
      expect(r.body).toMatchObject({ status: 'success', changed: true, task_id: t.task_id, changes: { flagged } });
      expect(r.body.item).toMatchObject({ id, state: before.state, flagged });
      await flush();
      expect(emailService.sendEmail).toHaveBeenCalledTimes(1);   // the assignment email, after commit
      expect(emailService.sendEmail.mock.calls[0][1]).toMatchObject({ to: 'it@example.com' });
    });

    test('a missing item → 404, nothing written', async () => {
      const r = await flag(999999, { note: 'Where is it?' });
      expect([r.status, r.body.code]).toEqual([404, 'not_found']);
      expect(await allTasks()).toEqual([]);
      expect(await q('SELECT * FROM followup_events')).toEqual([]);
    });

    test('the note is required and bounded; control characters are dropped', async () => {
      const id = await item();
      for (const note of [undefined, '', '   ', 'x'.repeat(701), 12]) {
        const r = await flag(id, note === undefined ? {} : { note });
        const label = String(JSON.stringify(note)).slice(0, 20);
        expect([label, r.status, r.body.code]).toEqual([label, 400, 'bad_input']);
      }
      expect(await allTasks()).toEqual([]);
      expect((await flag(id, { note: 'x'.repeat(700) })).status).toBe(200);
      expect((await flag(id, { note: 'bell\u0007 tab\t end\u001b' })).status).toBe(200);
      const ts = await allTasks();
      expect(ts.map((t) => t.task_desc.split('\n\n')[0])).toEqual(['x'.repeat(700), 'bell tab end']);
      expect(Math.max(...ts.map((t) => t.task_desc.length))).toBeLessThanOrEqual(1000);
    });

    test('the reviewer: an explicit `to` wins; a bad one is 400; the setting, else the default owner; neither → 400 no_reviewer', async () => {
      const id = await item();
      expect((await flag(id, { note: 'a', to: 1 })).status).toBe(200);
      for (const to of [9, 12, 128, 'x']) {
        const r = await flag(id, { note: 'b', to });
        expect([to, r.status, r.body.code]).toEqual([to, 400, 'bad_input']);
      }
      await setSetting('followup_review_user', '12');            // an inactive reviewer falls through to the default owner
      expect((await flag(id, { note: 'c' })).status).toBe(200);
      await setSetting('followup_review_user', '');
      expect((await flag(id, { note: 'd' })).status).toBe(200);
      expect((await allTasks()).map((t) => t.task_to)).toEqual([1, 1, 1]);
      expect((await call('GET', '/api/followups')).body.review_user_id).toBe(1);
      await setSetting('followup_owner_default', '');
      const r = await flag(id, { note: 'e' });
      expect([r.status, r.body.code]).toEqual([400, 'no_reviewer']);
      expect((await call('GET', '/api/followups')).body.review_user_id).toBeNull();
      expect(await allTasks()).toHaveLength(3);
      expect(await evs(id)).toHaveLength(3);
    });
  });

  describe('the Flagged chip (the read model)', () => {
    const flaggedOf = async (id) => (await call('GET', `/api/followups/${id}`)).body.item.flagged;

    test('flagged while the flag\'s task is open; completed or deleted clears it; a person\'s action on the item does not', async () => {
      const id = await item();
      expect(await flaggedOf(id)).toBeNull();
      const a = (await flag(id, { note: 'first' })).body.task_id;
      expect(await flaggedOf(id)).toEqual({ task_id: a, reviewer: { user_id: 6, name: 'Indigo' } });
      // the person snoozes the item: the flag stays (the reviewer has not looked)
      const tomorrow = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
      expect((await call('POST', `/api/followups/${id}/snooze`, { body: { until: tomorrow } })).body.changed).toBe(true);
      expect((await flaggedOf(id)).task_id).toBe(a);
      // the list shows it too
      const list = await call('GET', '/api/followups?state=all');
      expect(list.body.rows.find((x) => x.id === id).flagged).toMatchObject({ task_id: a });
      await taskService.completeTask(pool, a, 6);
      expect(await flaggedOf(id)).toBeNull();
      const b = (await flag(id, { note: 'second' })).body.task_id;
      await taskService.deleteTask(pool, b, 6);
      expect(await flaggedOf(id)).toBeNull();
    });

    test('the newest open flag wins; a transferred task names its current assignee; Overdue and Due Today are open', async () => {
      const id = await item();
      const a = (await flag(id, { note: 'one', to: 1 })).body.task_id;
      const b = (await flag(id, { note: 'two', to: 6 })).body.task_id;
      expect((await call('GET', `/api/followups/${id}`)).body.item.flagged).toEqual({ task_id: b, reviewer: { user_id: 6, name: 'Indigo' } });
      await taskService.completeTask(pool, b, 6);
      expect((await call('GET', `/api/followups/${id}`)).body.item.flagged.task_id).toBe(a);
      await taskService.transferTask(pool, a, 5, 1);
      expect((await call('GET', `/api/followups/${id}`)).body.item.flagged).toEqual({ task_id: a, reviewer: { user_id: 5, name: 'Casey Staff' } });
      for (const st of ['Overdue', 'Due Today', 'Canceled', 'Pending']) {
        await q('UPDATE tasks SET task_status = ? WHERE task_id = ?', [st, a]);
        expect([st, (await call('GET', `/api/followups/${id}`)).body.item.flagged?.task_id ?? null]).toEqual([st, st === 'Canceled' ? null : a]);
      }
    });

    test('an item never flagged, and one whose flag event names no task, read flagged: null', async () => {
      const id = await item();
      await q("INSERT INTO followup_events (item_id, actor, action, detail) VALUES (?, 'user:5', 'flagged', '{}')", [id]);
      expect((await call('GET', `/api/followups/${id}`)).body.item.flagged).toBeNull();
    });
  });

  describe('the span', () => {
    /** Make the event INSERT of the flag fail on its connection with `code`, `times` times. */
    function failEventInsert(times, code) {
      let left = times;
      const proto = Object.getPrototypeOf(pool);
      return jest.spyOn(pool, 'getConnection').mockImplementation(async function () {
        const conn = await proto.getConnection.call(pool);
        const q0 = conn.query.bind(conn);
        conn.query = async (sql, ...rest) => {
          if (/^INSERT INTO followup_events/.test(String(sql)) && left > 0) {
            left--;
            throw Object.assign(new Error(`forced ${code}`), { code });
          }
          return q0(sql, ...rest);
        };
        const rel = conn.release.bind(conn);
        conn.release = () => { conn.query = q0; rel(); };
        return conn;
      });
    }

    test('a span failing after createTask leaves no task, no task log, no event, and sends nothing', async () => {
      const id = await item();
      const spy = failEventInsert(1, 'ER_BAD_NULL_ERROR');
      let r;
      try { r = await flag(id, { note: 'boom' }); } finally { spy.mockRestore(); }
      expect(r.status).toBe(500);
      await flush();
      expect(await allTasks()).toEqual([]);
      expect(await q("SELECT * FROM log WHERE log_type LIKE '%task%' OR log_data LIKE '%boom%'")).toEqual([]);
      expect(await evs(id)).toEqual([]);
      expect(emailService.sendEmail).not.toHaveBeenCalled();
    });

    test('a span that loses a lock once re-runs: one task, one event', async () => {
      const id = await item();
      const spy = failEventInsert(1, 'ER_LOCK_DEADLOCK');
      let r;
      try { r = await flag(id, { note: 'retry me' }); } finally { spy.mockRestore(); }
      expect(r.status).toBe(200);
      expect(await allTasks()).toHaveLength(1);
      expect(await evs(id)).toHaveLength(1);
      expect(r.body.task_id).toBe((await allTasks())[0].task_id);
    });

    test('a span that loses a lock twice → 409 busy, nothing written, nothing sent', async () => {
      const id = await item();
      const spy = failEventInsert(2, 'ER_LOCK_WAIT_TIMEOUT');
      let r;
      try { r = await flag(id, { note: 'busy' }); } finally { spy.mockRestore(); }
      expect([r.status, r.body.code]).toEqual([409, 'busy']);
      await flush();
      expect(await allTasks()).toEqual([]);
      expect(await evs(id)).toEqual([]);
      expect(emailService.sendEmail).not.toHaveBeenCalled();
    });
  });

  describe('Report a problem', () => {
    test('a task for the reviewer with the page link; no follow-up row or event; the assignment email goes', async () => {
      const id = await item();
      const before = await row(id);
      const r = await report({ note: 'Pat Roe called twice and is not on the list.' });
      expect(r.status).toBe(200);
      const [t] = await allTasks();
      expect(r.body).toEqual({ status: 'success', task_id: t.task_id });
      expect(t).toMatchObject({ task_from: 5, task_to: 6, task_title: 'Follow-ups: a problem reported', task_source: 'followups', task_link_type: null });
      expect(t.task_desc).toBe('Pat Roe called twice and is not on the list.\n\nReported by Casey Staff from the Follow-ups page.\nhttps://app.example.com/?open=tabFollowups');
      expect(await q('SELECT * FROM followup_events')).toEqual([]);
      expect(await row(id)).toEqual(before);
      await flush();
      expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    });

    test('no note → 400; a bad `to` → 400; no reviewer and no `to` → 400 no_reviewer; nothing written', async () => {
      expect((await report({})).body.code).toBe('bad_input');
      expect((await report({ note: 'x', to: 9 })).body.code).toBe('bad_input');
      await setSetting('followup_review_user', ''); await setSetting('followup_owner_default', '');
      expect((await report({ note: 'x' })).body.code).toBe('no_reviewer');
      expect(await allTasks()).toEqual([]);
      expect((await report({ note: 'x', to: 5 })).status).toBe(200);
    });
  });

  describe('gates', () => {
    test('a view-only key cannot flag or report; the internal key reads but has no user to record', async () => {
      const id = await item();
      const n = { 'x-api-key': process.env.INTERNAL_API_KEY };
      for (const p of [`/api/followups/${id}/flag`, '/api/followups/report']) {
        const r = await call('POST', p, { body: { note: 'x', to: 6 }, headers: n });
        expect([p, r.status, r.body.code]).toEqual([p, 403, 'no_user']);
        expect((await call('POST', p, { body: { note: 'x', to: 6 }, headers: tok(['form_dev']) })).status).toBe(403);
      }
      expect(await allTasks()).toEqual([]);
    });
  });
});
