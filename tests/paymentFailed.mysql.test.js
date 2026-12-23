/**
 * Payment failed (Clio) on the REAL workflow engine and MySQL: the actual
 * console script (ref/migrations/2026-12-23_payment_failed.console.js) installs
 * itself through the real routes, then clients are walked through the five days.
 * Clio and Hebcal are a stub `fetch`; the SMS and email senders are captured.
 *
 * GATED ON YC_TEST_MYSQL_URL — its OWN fresh *_test database, loaded from
 * ref/database.sql with the named time zones (see logCommDate.mysql.test.js):
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_payfail_test npx jest --runInBand tests/paymentFailed.mysql.test.js
 */
'use strict';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'payment-failed-mysql-secret';

jest.mock('../lib/auth.jwtOrApiKey', () => {
  const pass = (req, _res, next) => { req.auth = { type: 'jwt', userId: 6, user_auth: 'authorized', is_su: true }; next(); };
  return Object.assign(pass, { jwtOrApiKey: pass });
});
jest.mock('../lib/taskQueue', () => ({ ...jest.requireActual('../lib/taskQueue'), enqueueJobDispatch: jest.fn(async () => {}) }));
jest.mock('../lib/credentialInjection', () => ({ ...jest.requireActual('../lib/credentialInjection'), buildHeadersForCredential: jest.fn(async () => ({})) }));

const { checkTwinUrl } = require('./helpers/twinUrl');
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[paymentFailed.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

maybe('payment failed, on the real engine', () => {
  const express = require('express');
  const mysql = require('mysql2/promise');
  const { withTransaction } = require('../lib/withTransaction');
  const phoneService = require('../services/phoneService');
  const emailService = require('../services/emailService');
  const engine = require('../lib/workflow_engine');
  const { DateTime } = require('luxon');
  const { SRC, definition, email, runScript } = require('./helpers/paymentFailedScript');
  const { SHABBOS, YOM_TOV, CHRISTMAS, useRules, clearRules } = require('./helpers/closedDayRules');

  const realFetch = global.fetch;
  const REAL_DATE_NOW = Date.now;
  const PHONE = '(555) 000-2222', MAIL = 'dana@example.test';
  let pool, server, base, wfId, sent, clio, asInstalled;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const firm = (d) => DateTime.fromJSDate(new Date(d)).setZone('America/Detroit').toFormat('ccc LL-dd HH:mm');

  // ── a small Clio ──
  const resetClio = () => { clio = { down: false, calls: [], tasks: {}, nextId: 500, matters: [{ id: 77001, display_number: '1' }],
    contact: { id: 9000000001, name: 'Dana Q. Sample', first_name: 'Dana', primary_email_address: MAIL, primary_phone_number: PHONE,
      custom_field_values: [{ field_name: 'Something else', value: true }, { field_name: 'Old Delinquent?', value: false }] } }; };
  const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const fakeFetch = async (url, opts = {}) => {
    const u = String(url);
    if (u.startsWith('http://127.0.0.1')) return realFetch(url, opts);
    if (u.includes('hebcal.com')) return reply(200, { items: [] });
    if (!u.startsWith('https://app.clio.com/api/v4/')) throw new Error('unexpected request: ' + u);
    const p = u.slice('https://app.clio.com/api/v4/'.length); const method = opts.method || 'GET';
    clio.calls.push(`${method} ${p.split('?')[0]}`);
    if (clio.down) return reply(503, { error: 'down' });
    if (method === 'GET' && p.startsWith('contacts/')) return reply(200, { data: clio.contact });
    if (method === 'GET' && p.startsWith('matters.json')) return reply(200, { data: clio.matters });
    if (method === 'POST' && p.startsWith('tasks.json')) {
      const id = clio.nextId++; const b = JSON.parse(opts.body).data;
      clio.tasks[id] = { status: 'pending', body: b };
      return reply(201, { data: { id } });
    }
    const m = /^tasks\/(\d+)\.json/.exec(p);
    if (method === 'GET' && m) return clio.tasks[m[1]] ? reply(200, { data: { id: Number(m[1]), status: clio.tasks[m[1]].status } }) : reply(404, { error: 'gone' });
    throw new Error('unexpected Clio call: ' + method + ' ' + p);
  };
  const task = (name) => Object.values(clio.tasks).find((t) => t.body.name === name);

  const apiSend = async (u, method = 'GET', body) => {
    const url = base + u + (method === 'GET' && body ? '?' + new URLSearchParams(body) : '');
    const r = await realFetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'GET' ? undefined : JSON.stringify(body) });
    const j = await r.json();
    if (!r.ok) throw new Error(`${method} ${u} ${r.status} ${JSON.stringify(j).slice(0, 300)}`);
    return j;
  };
  const EDITS = [[/const POS = \[[^\]]*\];/.exec(SRC)[0], 'const POS = [1, 2];'], [/const NEG = \[[^\]]*\];/.exec(SRC)[0], 'const NEG = [3];']];
  const script = (mode, more = []) => runScript({ apiSend, edits: [["const MODE = 'DRY';", `const MODE = '${mode}';`], ...EDITS, ...more] });

  // ── the clock: only Date moves; the engine's own resume jobs say when ──
  const setClock = (iso) => { jest.setSystemTime(new Date(iso)); };
  const execRow = async (id) => (await q('SELECT * FROM workflow_executions WHERE id = ?', [id]))[0];
  const init = { source: 'clio_payment_failed', clioContactId: '9000000001', clientName: 'Dana Q. Sample', amount: '$1,098.00', failedAt: 'Dec 21, 2026 12:06pm EST', failedDay: 'Monday' };
  const begin = async (at, wf = wfId) => {
    setClock(at);
    const [[w]] = await pool.query('SELECT current_version v FROM workflows WHERE id = ?', [wf]);
    const [r] = await pool.query("INSERT INTO workflow_executions (workflow_id, status, init_data, variables, current_step_number, workflow_version) VALUES (?, 'active', ?, ?, 1, ?)",
      [wf, JSON.stringify(init), JSON.stringify(init), w.v]);
    await engine.advanceWorkflow(r.insertId, pool);
    return r.insertId;
  };
  /** Runs the next queued resume at its own time; false when none is left. */
  const step = async (id) => {
    const [job] = await q("SELECT id, scheduled_time, data FROM scheduled_jobs WHERE status = 'pending' AND workflow_execution_id = ? ORDER BY scheduled_time LIMIT 1", [id]);
    if (!job) return false;
    const now = Date.now(); const due = new Date(job.scheduled_time).getTime();
    if (due > now) jest.setSystemTime(new Date(due));
    const d = typeof job.data === 'string' ? JSON.parse(job.data) : job.data;
    await q("UPDATE scheduled_jobs SET status = 'completed' WHERE id = ?", [job.id]);
    await q("UPDATE workflow_executions SET status = 'active', current_step_number = ? WHERE id = ? AND status IN ('delayed','active','processing')", [d.nextStep, id]);
    await engine.advanceWorkflow(id, pool);
    return true;
  };
  const finish = async (id, each = () => {}) => { for (let i = 0; i < 80; i++) { await each(); if (!(await step(id))) return; } throw new Error('never ended'); };
  const kinds = () => sent.map((s) => `${s.kind} ${s.from} → ${s.to}`);

  beforeAll(async () => {
    jest.useFakeTimers({ now: new Date('2026-12-23T14:30:00Z'), doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 6 });
    pool.pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    pool.withTransaction = (f, o) => withTransaction(pool, f, o);
    for (const n of ['log', 'info', 'warn', 'error']) jest.spyOn(console, n).mockImplementation(() => {});
    global.fetch = fakeFetch;
    useRules([SHABBOS, YOM_TOV]);
    jest.spyOn(phoneService, 'sendSms').mockImplementation(async (_db, from, to, message) => { sent.push({ kind: 'sms', from, to, message, at: Date.now() }); return { ok: true }; });
    jest.spyOn(emailService, 'sendEmail').mockImplementation(async (_db, o) => { sent.push({ kind: 'email', from: o.from, to: o.to, subject: o.subject, message: o.html, signed: o.signature === true, at: Date.now() }); return { messageId: 'm' }; });
    const app = express();
    app.use(express.json({ limit: '5mb' }));
    app.use((req, _res, next) => { req.db = pool; next(); });
    app.use(require('../routes/api.emailIngest'));
    app.use(require('../routes/workflows'));
    app.use(express.urlencoded({ extended: false }));
    app.use(require('../routes/decisionActions'));
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;

    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of ['workflow_execution_steps', 'workflow_executions', 'scheduled_jobs', 'workflow_steps', 'workflows', 'email_ingest_rule_actions', 'email_ingest_rules', 'email_ingest_executions', 'email_log', 'credentials', 'phone_event_log', 'phone_lines', 'contact_phones', 'channel_grants', 'decision_requests', 'comms_transcripts', 'comms_media', 'comms_summaries', 'users']) await q(`DELETE FROM ${t}`);
    await q("INSERT INTO credentials (id, name, type, allowed_urls) VALUES (7, 'Clio', 'oauth2', ?)", [JSON.stringify(['https://app.clio.com/*'])]);
    // Shoshana (user 5) may read her own line, not Stuart's; the client has a second number and a former one.
    await q("INSERT INTO phone_lines (id, phone_number, provider, display_name, credential_id) VALUES (1, '2485592400', 'ringcentral', 'Stuart', 7), (2, '2489654574', 'quo', 'Shoshana', 7)");
    await q("INSERT INTO users (user, username, user_name, email, user_auth) VALUES (5, 'sb', 'S B', 'sb@example.test', 'authorized')");
    await q("INSERT INTO channel_grants (user, channel_type, channel_id, can_read, can_send, can_manage, granted_by) VALUES (5, 'phone_line', 2, 1, 1, 0, 5)");
    await q("DELETE FROM contacts WHERE contact_id = 9001");
    await q("INSERT INTO contacts (contact_id, contact_name) VALUES (9001, 'Dana Q. Sample')");
    await q("INSERT INTO contact_phones (contact_id, phone, end_date) VALUES (9001, '5550002222', NULL), (9001, '5550003333', NULL), (9001, '5550004444', '2026-01-01')");
    await q("INSERT INTO workflows (id, name, active, current_version) VALUES (60, 'Payment failed (Clio)', 1, 1)");
    await q("INSERT INTO email_ingest_rules (id, name, active, position, match_mode, match_config, transform_mode, transform_config) VALUES (21, 'clio payment failed', 1, 0, 'conditions', ?, 'code', ?)",
      [JSON.stringify({ operator: 'and', conditions: [{ op: 'equals', path: 'from.email', value: 'notifications@clio.com' }, { op: 'starts_with', path: 'subject', value: '[Attention] Payment plan installment for' }, { op: 'ends_with', path: 'subject', value: 'failed' }] }), JSON.stringify({ code: definition().CODE })]);
    await q("INSERT INTO email_ingest_rule_actions (id, rule_id, position, active, action_type, config) VALUES (24, 21, 0, 1, 'workflow', ?)", [JSON.stringify({ workflow_id: 60 })]);
    const mails = [email(), email({ date: 'Mon Nov 30, 2026 01:04PM EST' }), email({ result: 'submitted' })];
    for (let i = 0; i < mails.length; i++) {
      const m = mails[i];
      await q('INSERT INTO email_log (id, message_id, from_email, to_email, subject, body, processed_at) VALUES (?, ?, ?, ?, ?, ?, NOW())', [i + 1, 'm' + (i + 1), 'notifications@clio.com', 'x@example.test', m.subject, m.text]);
      // Stored as production stores a long one: the start of the JSON, cut off mid-string.
      const full = JSON.stringify({ kind: 'email', from: { email: 'notifications@clio.com' }, subject: m.subject, text: m.text, html: m.html + 'x'.repeat(400) });
      await q("INSERT INTO email_ingest_executions (id, message_id, status, email_log_id, raw_input) VALUES (?, ?, 'logged', ?, ?)", [i + 1, 'm' + (i + 1), i + 1, JSON.stringify({ preview: full.slice(0, -200), _truncated: true, _original_size: full.length })]);
    }
  }, 30000);
  afterAll(async () => {
    global.fetch = realFetch;
    if (server) await new Promise((r) => server.close(r));
    if (pool) await pool.end();
    jest.useRealTimers(); jest.restoreAllMocks();
    expect(Date.now).toBe(REAL_DATE_NOW);
  });
  beforeEach(async () => { sent = []; resetClio(); await q('DELETE FROM phone_event_log'); });

  // ── the script ──
  test('DRY writes nothing; INSTALL publishes a workflow nothing starts; run again it changes nothing', async () => {
    const count = async () => (await q('SELECT (SELECT COUNT(*) FROM workflows) w, (SELECT COUNT(*) FROM workflow_steps) s, (SELECT active FROM email_ingest_rule_actions WHERE id = 24) a'))[0];
    const before = await count();
    expect((await script('DRY')).at(-1)).toMatch(/^GO \(dry run\)/);
    expect(await count()).toEqual(before);
    expect((await script('INSTALL')).at(-1)).toMatch(/^GO — workflow \d+ is installed/);
    [{ id: wfId }] = await q("SELECT id FROM workflows WHERE name = 'Payment failed (Clio) v2'");
    const once = await count();
    expect([once.w, once.a]).toEqual([before.w + 1, 1]);
    expect((await script('INSTALL')).at(-1)).toMatch(/^GO/);
    expect(await count()).toEqual(once);
    expect(sent).toEqual([]);
    expect(clio.calls.filter((c) => c.startsWith('POST'))).toEqual([]);
  }, 60000);

  test('(from here the retries keep their policy but not its real 20-second pauses)', async () => {
    asInstalled = await q('SELECT id, CAST(error_policy AS CHAR) p FROM workflow_steps WHERE workflow_id = ?', [wfId]);
    expect(asInstalled.length).toBeGreaterThan(40);
    await q("UPDATE workflow_steps SET error_policy = JSON_SET(error_policy, '$.backoff_seconds', 0.001) WHERE workflow_id = ? AND error_policy IS NOT NULL", [wfId]);
  });

  test('it refuses: a client whose name in Clio is not the one in the email', async () => {
    clio.contact.name = 'Someone Else';
    expect((await script('DRY')).at(-1)).toMatch(/Clio says "Someone Else"/);
  }, 30000);

  test('TRIAL reaches the tester only, and refuses a contact with another name', async () => {
    const t = (name) => [["const TRIAL = { phone: '', email: '', contact: '', name: '', oldDelinquent: false };", `const TRIAL = { phone: '5550001111', email: 'tester@example.test', contact: '9000000001', name: '${name}', oldDelinquent: false };`]];
    expect((await script('TRIAL', t('Wrong Person'))).at(-1)).toMatch(/is "Dana Q. Sample", not "Wrong Person"/);
    expect(clio.calls.filter((c) => c.startsWith('POST'))).toEqual([]);
    const lines = await script('TRIAL', t('Dana Q. Sample'));
    const run = Number((/trial run (\d+)/.exec(lines.at(-1)) || [])[1]);
    expect(run).toBeGreaterThan(0);
    for (let i = 0; i < 100 && (await execRow(run)).status !== 'delayed'; i++) await new Promise((r) => setTimeout(r, 100));
    const start = Date.now();
    await finish(run);
    expect((await execRow(run)).status).toBe('completed');
    expect(new Set(sent.map((s) => s.to))).toEqual(new Set(['5550001111', 'tester@example.test']));
    expect(sent).toHaveLength(10);
    expect(Date.now() - start).toBeLessThan(40 * 60000);
  }, 60000);

  // ── the walk ──
  test('five workdays from a Monday, every message, in order, at the right hour', async () => {
    const id = await begin('2026-12-21T17:08:00Z');
    await finish(id);
    expect((await execRow(id)).status).toBe('completed');
    const SB = 'shoshana@metrodetroitbankruptcylaw.com';
    expect(kinds()).toEqual([`sms 2489654574 → ${PHONE}`, `email ${SB} → ${MAIL}`, `email automations@4lsg.com → ${SB}`, `sms 2489654574 → ${PHONE}`, `email ${SB} → ${MAIL}`,
      `sms 2489654574 → ${PHONE}`, `email ${SB} → ${MAIL}`, `sms 2485592400 → ${PHONE}`, `email stuart@4lsg.com → ${MAIL}`, `email automations@4lsg.com → ${SB}`]);
    expect(sent.map((s) => firm(s.at).slice(0, 9))).toEqual(['Mon 12-21', 'Mon 12-21', 'Tue 12-22', 'Tue 12-22', 'Wed 12-23', 'Thu 12-24', 'Thu 12-24', 'Fri 12-25', 'Fri 12-25', 'Fri 12-25']);
    const mins = sent.map((s) => { const [h, m] = firm(s.at).slice(10).split(':').map(Number); return h * 60 + m; });
    const within = (i, a, b) => { expect(mins[i]).toBeGreaterThanOrEqual(a); expect(mins[i]).toBeLessThanOrEqual(b); };
    within(0, 12 * 60 + 18, 12 * 60 + 29); expect(mins[1] - mins[0]).toBeGreaterThanOrEqual(42); expect(mins[1] - mins[0]).toBeLessThanOrEqual(43);
    within(2, 9 * 60 + 16, 9 * 60 + 26); expect(mins[3] - mins[2]).toBeGreaterThanOrEqual(360);
    within(4, 9 * 60 + 18, 9 * 60 + 19); within(5, 9 * 60 + 10, 9 * 60 + 30); within(7, 9 * 60 + 10, 9 * 60 + 40);
    expect(sent[0].message).toBe('Hi Dana, This is Shoshana at Mr. Sandweiss’s bankruptcy law office. Your debit card payment of $1,098.00 did not go through. Please contact me and let me know what’s going on. Thank you');
    expect(sent[3].message).toContain('did not go through on Monday.');
    expect(sent.filter((s) => /\{\{|undefined|null/.test(s.message + (s.subject || '')))).toEqual([]);
    expect(sent.filter((s) => s.kind === 'email' && s.to === MAIL).every((s) => s.signed)).toBe(true);
    expect(task('Payment Failed').body).toEqual({ assignee: { id: 347656009, type: 'User' }, description: 'Payment of $1,098.00 failed on Dec 21, 2026 12:06pm EST', matter: { id: 77001 }, name: 'Payment Failed', task_type: { id: 1643599 } });
    expect(task('Late Fee').body.task_type).toEqual({ id: 1889155 });
    expect(Object.keys(clio.tasks)).toHaveLength(2);
  }, 60000);

  test('from a Friday: nothing on Shabbos or Sunday', async () => {
    const id = await begin('2026-12-18T17:05:00Z');
    await finish(id);
    expect([...new Set(sent.map((s) => firm(s.at).slice(0, 9)))]).toEqual(['Fri 12-18', 'Mon 12-21', 'Tue 12-22', 'Wed 12-23', 'Thu 12-24']);
    expect(sent).toHaveLength(10);
  }, 60000);

  test('over a quiet Friday: nothing that day, Shabbos or Sunday, and every message still goes', async () => {
    useRules([SHABBOS, YOM_TOV, CHRISTMAS]);
    try {
      const id = await begin('2026-12-23T17:04:00Z');
      await finish(id);
      expect(sent.map((s) => firm(s.at).slice(0, 9))).toEqual(['Wed 12-23', 'Wed 12-23', 'Thu 12-24', 'Thu 12-24', 'Mon 12-28', 'Tue 12-29', 'Tue 12-29', 'Wed 12-30', 'Wed 12-30', 'Wed 12-30']);
      sent.length = 0;
      const late = await begin('2026-12-25T17:02:00Z');   // a payment that fails on the quiet day itself
      while (!sent.length) if (!(await step(late))) throw new Error('nothing sent');
      expect(firm(sent[0].at)).toMatch(/^Mon 12-28 09:/);
    } finally { useRules([SHABBOS, YOM_TOV]); }
  }, 60000);

  test.each([['Shabbos', '2026-12-19T17:07:00Z'], ['Sunday', '2026-12-13T17:08:00Z']])('a failure on %s starts Monday after 9:00', async (_d, at) => {
    const id = await begin(at);
    while (!sent.length) if (!(await step(id))) throw new Error('nothing sent');
    expect(firm(sent[0].at)).toMatch(/^Mon \d\d-\d\d 09:(1\d|20|21)$/);
  }, 30000);

  // The payment comes in after k messages: not one more goes out.
  test.each([0, 1, 2, 3, 4, 5, 7])('task completed in Clio after %i messages: nothing further', async (k) => {
    const id = await begin('2026-12-21T17:08:00Z');
    const settle = () => { if (sent.length >= k) task('Payment Failed').status = 'complete'; };
    await finish(id, settle);
    expect(sent).toHaveLength(k);
    expect((await execRow(id)).status).toBe('completed');
  }, 60000);

  test('Clio down at a check: nothing goes out, the run fails; resumed there, it carries on once', async () => {
    const id = await begin('2026-12-21T17:08:00Z');
    while (sent.length < 2) await step(id);
    clio.down = true;
    await finish(id);
    const row = await execRow(id);
    expect([row.status, sent.length]).toEqual(['failed', 2]);
    const [bad] = await q("SELECT step_number, error_message FROM workflow_execution_steps WHERE workflow_execution_id = ? AND status = 'failed' ORDER BY id DESC LIMIT 1", [id]);
    expect(bad.error_message).toMatch(/503/);
    clio.down = false;
    await apiSend(`/executions/${id}/resume`, 'POST', { mode: 'resume', step_number: bad.step_number });
    for (let i = 0; i < 100 && ['active', 'processing'].includes((await execRow(id)).status); i++) await new Promise((r) => setTimeout(r, 100));
    await finish(id);
    expect((await execRow(id)).status).toBe('completed_with_errors'); // ended, with the failed check on record
    expect(sent).toHaveLength(10);
    expect(new Set(sent.map((x) => x.kind + x.message)).size).toBe(10); // none twice
  }, 60000);

  test('the Clio task is deleted: treated as unknown, nothing goes out', async () => {
    const id = await begin('2026-12-21T17:08:00Z');
    clio.tasks = {};
    await finish(id);
    expect([(await execRow(id)).status, sent.length]).toEqual(['failed', 0]);
  }, 60000);

  test('a client without a matter in Clio: no task, no message, and the run says why', async () => {
    clio.matters = [];
    const id = await begin('2026-12-21T17:08:00Z');
    expect([(await execRow(id)).status, sent.length, Object.keys(clio.tasks).length]).toEqual(['failed', 0, 0]);
    const [bad] = await q("SELECT error_message FROM workflow_execution_steps WHERE workflow_execution_id = ? AND status = 'failed'", [id]);
    expect(bad.error_message).toMatch(/no matter in Clio/);
  }, 30000);

  test('Clio down at the very start: no task, no message, a failed run', async () => {
    clio.down = true;
    const id = await begin('2026-12-21T17:08:00Z');
    expect([(await execRow(id)).status, sent.length, Object.keys(clio.tasks).length]).toEqual(['failed', 0, 0]);
  }, 30000);

  test.each([['1', '1'], ['true', true]])('old delinquent (%s): one notice to Shoshana, one Late Fee task, nothing to the client', async (_l, value) => {
    clio.contact.custom_field_values = [{ field_name: 'Old Delinquent?', value }];
    const id = await begin('2026-12-21T17:08:00Z');
    await finish(id);
    expect((await execRow(id)).status).toBe('completed');
    expect(kinds()).toEqual(['email automations@4lsg.com → shoshana@metrodetroitbankruptcylaw.com']);
    expect(sent[0].subject).toBe('Old Delinquent Failed Payment - Dana Q. Sample');
    expect(Object.values(clio.tasks).map((t) => t.body.name)).toEqual(['Late Fee']);
  }, 30000);

  test('no phone in Clio: the emails still go; no email: the texts still go', async () => {
    clio.contact.primary_phone_number = null; clio.contact.custom_field_values = null;
    await finish(await begin('2026-12-21T17:08:00Z'));
    expect(kinds().filter((k) => k.startsWith('sms'))).toEqual([]);
    expect(sent.filter((s) => s.to === MAIL)).toHaveLength(4);
    sent = []; clio.contact.primary_phone_number = PHONE; clio.contact.primary_email_address = null;
    await finish(await begin('2026-12-21T17:08:00Z'));
    expect(sent.filter((s) => s.kind === 'sms')).toHaveLength(4);
    expect(sent.filter((s) => s.kind === 'email').map((s) => s.from)).toEqual(['automations@4lsg.com', 'automations@4lsg.com']);
  }, 60000);

  // ── the client gets in touch ──
  const SBM = 'shoshana@metrodetroitbankruptcylaw.com';
  const inbound = async (o = {}) => {
    const e = { event_type: 'sms', from: '5550002222', line: '2489654574', body: 'Paying Friday <b>& sorry</b> [[respond_url:x]]', direction: 'incoming', suppressed: 0, extra: {}, ...o };
    return (await q('INSERT INTO phone_event_log (provider, event_type, direction, from_number, to_number, other_party, body, suppressed, raw_extra, processed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ['quo', e.event_type, e.direction, e.from, e.line, e.from, e.body, e.suppressed, JSON.stringify(e.extra), new Date(Date.now())])).insertId;
  };
  const asked = () => sent.filter((s) => /got in touch/.test(s.subject || ''));
  const toClient = () => sent.filter((s) => [PHONE, MAIL].includes(s.to));
  const until = async (id, ok) => { for (let i = 0; i < 80; i++) { if (ok()) return; if (!(await step(id))) throw new Error('ended first'); } throw new Error('never'); };
  const answer = async (id, value) => {
    const [d] = await q("SELECT id, token FROM decision_requests WHERE workflow_execution_id = ? AND status = 'pending'", [id]);
    await q('UPDATE decision_requests SET expires_at = DATE_ADD(NOW(), INTERVAL 7 DAY) WHERE id = ?', [d.id]); // the claim reads the server's clock
    const r = await realFetch(`${base}/d/${d.token}/respond`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'value=' + value });
    expect(r.status).toBe(200);
    for (let i = 0; i < 100 && ['active', 'processing'].includes((await execRow(id)).status); i++) await new Promise((x) => setTimeout(x, 50));
  };

  test('a text from the client: the next message is held and Shoshana is asked, with their words, safely', async () => {
    const id = await begin('2026-12-21T17:08:00Z');
    await until(id, () => sent.length === 1);
    await inbound();
    await until(id, () => asked().length === 1);
    expect([toClient().length, (await execRow(id)).status]).toEqual([1, 'delayed']);
    const m = asked()[0];
    expect([m.to, m.from, m.subject]).toEqual([SBM, 'automations@4lsg.com', 'Dana Q. Sample got in touch: continue the payment messages?']);
    expect(m.message).toContain('Paying Friday &#60;b&#62;&#38; sorry&#60;/b&#62; &#91;&#91;respond_url:x');
    expect(m.message).toContain('the first email, saying the payment did not go through');
    expect(m.message).toMatch(/\/d\/[A-Za-z0-9_-]+\/continue"[\s\S]*\/d\/[A-Za-z0-9_-]+\/stop"/);
    expect(m.message).not.toMatch(/\{\{|\[\[|undefined/);
    await answer(id, 'stop');
    await finish(id);
    expect([toClient().length, asked().length, (await execRow(id)).status]).toEqual([1, 1, 'completed']);
    expect(task('Payment Failed').status).toBe('pending');
  }, 60000);

  test('"continue" sends the held message and the rest, once each; a new text holds it again', async () => {
    const id = await begin('2026-12-21T17:08:00Z');
    await until(id, () => sent.length === 1);
    await inbound();
    await until(id, () => asked().length === 1);
    await inbound({ body: 'seen by her before she answered' });
    await answer(id, 'continue');
    await until(id, () => toClient().length === 3);
    expect(asked()).toHaveLength(1);
    await inbound({ body: 'second thoughts' });
    await until(id, () => asked().length === 2);
    expect(asked()[1].message).toContain('second thoughts');
    expect(asked()[1].message).not.toContain('Paying Friday');
    await answer(id, 'continue');
    await finish(id);
    expect([toClient().length, new Set(toClient().map((s) => s.kind + s.message)).size, (await execRow(id)).status]).toEqual([8, 8, 'completed']);
  }, 60000);

  test('"continue" pressed on Friday night: the client hears on Monday morning', async () => {
    const id = await begin('2026-12-18T17:05:00Z');
    await until(id, () => sent.length === 1);
    await inbound();
    await until(id, () => asked().length === 1);
    setClock('2026-12-19T01:00:00Z');
    await answer(id, 'continue');
    await until(id, () => toClient().length === 2);
    expect(firm(toClient()[1].at)).toMatch(/^Mon 12-21 09:0/);
  }, 60000);

  test('no answer in 7 days: the messages stop', async () => {
    const id = await begin('2026-12-21T17:08:00Z');
    await until(id, () => sent.length === 1);
    await inbound();
    await until(id, () => asked().length === 1);
    const at = Date.now();
    await finish(id);
    expect([toClient().length, asked().length, (await execRow(id)).status]).toEqual([1, 1, 'completed']);
    expect(Math.round((Date.now() - at) / 86400000)).toBe(7);
  }, 60000);

  test('paid while held: "continue" still sends nothing', async () => {
    const id = await begin('2026-12-21T17:08:00Z');
    await until(id, () => sent.length === 1);
    await inbound();
    await until(id, () => asked().length === 1);
    task('Payment Failed').status = 'complete';
    await answer(id, 'continue');
    await finish(id);
    expect(toClient()).toHaveLength(1);
  }, 60000);

  test.each([0, 1, 2, 3, 4, 5, 6])('held at check %i, "continue" goes back to that very message', async (k) => {
    const id = await begin('2026-12-21T17:08:00Z');
    const want = [0, 1, 2, 3, 4, 5, 7][k]; // messages out when the client writes
    await until(id, () => sent.length === want);
    const before = sent.length;
    await inbound();
    await until(id, () => asked().length === 1);
    expect(sent.length).toBe(before + 1);
    await answer(id, 'continue');
    await finish(id);
    expect(sent).toHaveLength(11);
  }, 60000);

  test('what does not hold it: an old text, ours to them, a suppressed one, a stranger', async () => {
    await inbound({ body: 'last month' });
    const id = await begin('2026-12-21T17:08:00Z');
    await inbound({ direction: 'outgoing' }); await inbound({ suppressed: 1 }); await inbound({ from: '5550009999' });
    await finish(id);
    expect([asked().length, sent.length]).toEqual([0, 10]);
  }, 60000);

  describe('inbound_since: who may read what', () => {
    const run = async (p) => (await require('../lib/internal_functions').inbound_since({ phone: PHONE, since: 0, ...p }, pool)).output;
    test('their line: the words; another line: only that it happened; no reader: no words at all', async () => {
      await inbound({ body: 'to shoshana' }); await inbound({ body: 'to stuart', line: '2485592400' });
      const o = await run({ for_user: 5 });
      expect(o.count).toBe(2);
      expect(o.html).toContain('to shoshana'); expect(o.html).not.toContain('to stuart');
      expect(o.html).toMatch(/text to the Stuart line<\/b><br>What was said is not shown/);
      expect((await run({})).html).not.toMatch(/to shoshana|to stuart/);
    });
    test('their other current number counts, one they gave up does not', async () => {
      await inbound({ from: '5550003333', body: 'other phone' }); await inbound({ from: '5550004444', body: 'gave up' });
      const o = await run({ for_user: 5 });
      expect(o.count).toBe(1); expect(o.html).toContain('other phone');
    });
    test('a call gives its summary, unless restricted, purged or skipped; a missed one says so', async () => {
      const call = async (summary, media = {}, sum = null) => {
        const ev = await inbound({ event_type: 'call', body: null, extra: { started_at: '2026-12-21T17:00:00Z', ended_at: '2026-12-21T17:03:00Z', provider_status: 'Accepted' } });
        const m = (await q("INSERT INTO comms_media (channel, kind, source_table, source_id, state, restricted, purged_at) VALUES ('phone', 'call_recording', 'phone_event_log', ?, 'archived', ?, ?)", [ev, media.restricted || 0, media.purged || null])).insertId;
        const t = (await q("INSERT INTO comms_transcripts (media_id, phone_event_id, state, summary_text) VALUES (?, ?, 'summarized', ?)", [m, ev, summary])).insertId;
        if (sum) await q('INSERT INTO comms_summaries (transcript_id, state) VALUES (?, ?)', [t, sum]);
      };
      await call('Will pay on Friday.', {}, 'done');
      await call('SECRET-R', { restricted: 1 }); await call('SECRET-P', { purged: '2026-12-22' }); await call('SECRET-S', {}, 'skipped');
      await inbound({ event_type: 'call', body: null, extra: { provider_status: 'no-answer', started_at: '2026-12-21T18:00:00Z', ended_at: '2026-12-21T18:00:20Z' } });
      const o = await run({ for_user: 5 });
      expect(o.html).toContain('Mon Dec 21 at 12:00 PM — call to the Shoshana line, about 3 min</b><br>Will pay on Friday.');
      expect(o.html).not.toContain('SECRET'); expect(o.html.match(/No summary of this call yet/g)).toHaveLength(3);
      expect(o.html).toMatch(/missed call to the Shoshana line<\/b><\/li>/);
    });
    test('the mark: blank takes it; a bad one is refused; no usable phone finds nobody', async () => {
      const last = await inbound();
      expect(await run({ since: '' })).toEqual({ count: 0, last_id: last, html: '' });
      expect((await run({ since: String(last) })).count).toBe(0);
      await expect(run({ since: 'x' })).rejects.toThrow(/since must be/);
      expect((await run({ phone: 'null' })).count).toBe(0);
    });
  });

  // ── going live ──
  test('LIVE moves the one rule off the first version, and a matching email starts exactly one run', async () => {
    for (const s of asInstalled) await q('UPDATE workflow_steps SET error_policy = ? WHERE id = ?', [s.p, s.id]);
    const rule = async () => (await apiSend('/api/email-ingest/rules/21')).rule;
    expect((await rule()).actions[0].config).toEqual({ workflow_id: 60 });
    setClock('2026-12-23T14:30:00Z');
    const lines = await script('LIVE');
    expect(lines.at(-1)).toMatch(/^GO — LIVE/);
    const r = await rule();
    expect([Number(r.actions[0].active), r.actions[0].config]).toEqual([1, { workflow_id: wfId }]);
    // The real rule engine, on an email as it arrives.
    const m = email();
    const before = (await q('SELECT COUNT(*) n FROM workflow_executions WHERE workflow_id = ?', [wfId]))[0].n;
    const ev = { kind: 'email', from: { email: 'notifications@clio.com' }, headers: { message_id: 'live-1' }, ...m };
    await require('../services/emailIngestRuleService').evaluateRules(pool, ev, { email_log_id: 1 });
    const runs = await q('SELECT init_data FROM workflow_executions WHERE workflow_id = ? ORDER BY id DESC', [wfId]);
    expect(runs.length - before).toBe(1);
    const d = typeof runs[0].init_data === 'string' ? JSON.parse(runs[0].init_data) : runs[0].init_data;
    expect(d).toMatchObject({ clioContactId: '9000000001', clientName: 'Dana Q. Sample', amount: '$1,098.00', failedDay: 'Monday' });
  }, 60000);
});
