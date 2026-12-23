/**
 * The block at sending on the REAL engines, job runner and MySQL: a sequence
 * step, a workflow step, a stored message, a campaign and the failure alerts,
 * each carried across a closed stretch. Only the phone / mail adapters and the
 * clock are fakes; the closures are rows of firm_blocks.
 *
 * GATED ON YC_TEST_MYSQL_URL — its OWN fresh *_test database, loaded from
 * ref/database.sql with the named time zones (see logCommDate.mysql.test.js):
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_sendgate_test npx jest --runInBand tests/sendGate.mysql.test.js
 */
'use strict';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'send-gate-mysql-secret';
const mockOut = [];
let mockAfter = null;   // the provider took it, then answered this
jest.mock('../services/adapters/phone/ringcentral', () => ({ capabilities: { sms: true, mms: true }, sendSms: async (_d, m) => { mockOut.push(`sms ${m.message}`); if (mockAfter) throw mockAfter; return { id: 1 }; } }));
jest.mock('../services/adapters/email/smtp', () => ({ sendEmail: async (_d, m) => { mockOut.push(`email ${m.subject}`); return { messageId: 'm' }; } }));
jest.mock('../lib/taskQueue', () => ({ ...jest.requireActual('../lib/taskQueue'), enqueueJobDispatch: jest.fn(async () => {}) }));
jest.mock('../lib/credentialInjection', () => ({ ...jest.requireActual('../lib/credentialInjection'), loadCredential: async () => ({ id: 7, type: 'oauth2' }) }));

const { checkTwinUrl } = require('./helpers/twinUrl');
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[sendGate.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

maybe('across a closed stretch, on the real engines', () => {
  const mysql = require('mysql2/promise');
  const { DateTime } = require('luxon');
  const { withTransaction } = require('../lib/withTransaction');
  const { runJobPass } = require('../routes/process_jobs');
  const engine = require('../lib/workflow_engine');
  const phoneService = require('../services/phoneService');
  const alerting = require('../lib/alerting');
  const campaigns = require('../services/campaignService');
  const firmConfig = require('../lib/firmConfig');
  const { FIRM } = require('./helpers/closedDayRules');
  const realFetch = global.fetch;

  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const setClock = (s) => jest.setSystemTime(DateTime.fromISO(s, { zone: 'America/Detroit' }).toJSDate());
  const local = (d) => DateTime.fromJSDate(new Date(d), { zone: 'America/Detroit' }).toFormat("LL-dd'T'HH:mm");
  const pending = async () => (await q("SELECT * FROM scheduled_jobs WHERE status = 'pending' ORDER BY id")).map((j) => ({ id: j.id, type: j.type, when: local(j.scheduled_time), attempts: j.attempts }));
  /** The runner compares with the server's clock: make the job due, keep its row. */
  const run = async (id) => { await q("UPDATE scheduled_jobs SET scheduled_time = '2020-01-01' WHERE id = ?", [id]); return runJobPass(pool, { jobId: id }); };
  const SHABBOS_NOON = '2026-12-26T12:10', XMAS = '2026-12-25T11:00';

  beforeAll(async () => {
    jest.useFakeTimers({ now: new Date('2026-12-26T17:10:00Z'), doNotFake: ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'] });
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 6 });
    pool.pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    pool.withTransaction = (f, o) => withTransaction(pool, f, o);
    for (const n of ['log', 'info', 'warn', 'error']) jest.spyOn(console, n).mockImplementation(() => {});
    global.fetch = async () => { throw new Error('offline'); };
    await q('SET FOREIGN_KEY_CHECKS = 0');
  });
  beforeEach(async () => {
    mockOut.length = 0; mockAfter = null;
    const c = await pool.getConnection();
    try {
      await c.query('SET FOREIGN_KEY_CHECKS = 0');
      for (const t of ['workflow_execution_steps', 'workflow_executions', 'workflow_steps', 'workflows', 'scheduled_jobs', 'job_results', 'sequence_step_log', 'sequence_enrollments', 'sequence_steps', 'sequence_template_versions', 'sequence_templates',
        'firm_blocks', 'phone_lines', 'credentials', 'email_credentials', 'users', 'app_settings', 'request_idempotency', 'system_alerts', 'alert_state', 'campaigns', 'campaign_results', 'contacts']) await c.query(`DELETE FROM ${t}`);
      await c.query("INSERT INTO contacts (contact_id, contact_name, contact_phone) VALUES (9001, 'Dana Q. Sample', '2485550123')");
      await c.query("INSERT INTO credentials (id, name, type) VALUES (7, 'rc', 'oauth2')");
      await c.query("INSERT INTO phone_lines (id, phone_number, provider, display_name, credential_id, active) VALUES (1, '2485550199', 'ringcentral', 'Main', 7, 1)");
      await c.query("INSERT INTO email_credentials (id, email, provider, from_name) VALUES (1, 'office@firm.example', 'smtp', 'Firm')");
      await c.query("INSERT INTO app_settings (`key`, `value`) VALUES ('firm_closed_days', ?), ('alert_recipients', 'it@firm.example'), ('alert_from_email', 'office@firm.example')", [JSON.stringify(FIRM)]);
      await c.query(`INSERT INTO firm_blocks (block_start, block_end, label, source, generated_for) VALUES ('2026-11-06 16:40', '2026-11-07 18:30', 'Shabbos', 'shabbos', '2026-11-06'),
        ('2026-12-25 16:25', '2026-12-26 18:18', 'Shabbos', 'shabbos', '2026-12-25'), ('2028-11-24 16:22', '2028-11-25 18:15', 'Shabbos', 'shabbos', '2028-11-24')`);
    } finally { c.release(); }
    require('../services/closedHours')._reset();
    firmConfig._test({ resetCache: true, db: pool });
    setClock(SHABBOS_NOON);
  });
  afterAll(async () => { firmConfig._test({ db: null, resetCache: true }); jest.useRealTimers(); global.fetch = realFetch; await pool.end(); });

  const sms = (message, more) => JSON.stringify({ function_name: 'send_sms', params: { from: '2485550199', to: '2485550123', message, ...more } });
  async function sequence(type, timing, trigger = {}) {
    await q('INSERT INTO sequence_templates (id, name, type, current_version) VALUES (5, ?, ?, 1)', ['t', type]);
    await q("INSERT INTO sequence_template_versions (template_id, version, published_at) VALUES (5, 1, NOW())");
    for (const n of [1, 2]) await q("INSERT INTO sequence_steps (id, template_id, version, step_number, action_type, action_config, timing) VALUES (?, 5, 1, ?, 'internal_function', ?, ?)", [n, n, sms(`step ${n}`), JSON.stringify(timing)]);
    await q('INSERT INTO sequence_enrollments (id, template_id, contact_id, trigger_data, total_steps, template_version) VALUES (3, 5, 9001, ?, 2, 1)', [JSON.stringify(trigger)]);
    const r = await q("INSERT INTO scheduled_jobs (type, scheduled_time, name, data, sequence_enrollment_id, idempotency_key) VALUES ('sequence_step', NOW(), 's', ?, 3, 'seq-3-step-1')", [JSON.stringify({ enrollmentId: 3, stepId: 1, stepNumber: 1 })]);
    return r.insertId;
  }
  const log = async () => (await q('SELECT step_number n, status s, skip_reason r FROM sequence_step_log ORDER BY id')).map((x) => [x.n, x.s, x.r]);
  const DAY = { type: 'delay', unit: 'days', value: 1 };

  test('a sequence step waits as the SAME job for the next day at its hour; the one after keeps its spacing', async () => {
    const id = await sequence('no_show', DAY);
    await run(id);
    expect(mockOut).toEqual([]); expect(await log()).toEqual([]);
    expect(await pending()).toEqual([{ id, type: 'sequence_step', when: '12-27T12:10', attempts: 0 }]);
    setClock('2026-12-27T12:10');
    await run(id);
    expect(mockOut).toEqual(['sms step 1']); expect(await log()).toEqual([[1, 'sent', null]]);
    expect(await pending()).toMatchObject([{ when: '12-28T12:10' }]);
  });
  test('an enrollment canceled while it waited sends nothing', async () => {
    const id = await sequence('no_show', DAY);
    await run(id);
    await q("UPDATE sequence_enrollments SET status = 'cancelled'");
    setClock('2026-12-27T12:10'); await run(id);
    expect(mockOut).toEqual([]);
  });
  test('an appointment reminder goes on Christmas; a follow-up does not', async () => {
    setClock(XMAS);
    await run(await sequence('pre_appt', DAY, { appt_time: '2026-12-27T15:00:00-05:00' }));
    expect(mockOut).toEqual(['sms step 1']);
  });
  test('a follow-up on Christmas waits for Sunday, over Shabbos', async () => {
    setClock(XMAS);
    await run(await sequence('no_show', DAY));
    expect(mockOut).toEqual([]); expect(await pending()).toMatchObject([{ when: '12-27T11:00' }]);
  });
  test('a reminder whose appointment is over before the firm reopens is passed over', async () => {
    await run(await sequence('pre_appt', DAY, { appt_time: '2026-12-26T12:20:00-05:00' }));
    expect(mockOut).toEqual([]); expect(await log()).toEqual([[1, 'skipped', 'firm_closed']]);
  });

  test('a workflow parks at its message step, unrecorded, and sends once the firm reopens', async () => {
    await q("INSERT INTO workflows (id, name, active, current_version) VALUES (8, 'w', 1, 1)");
    await q("INSERT INTO workflow_steps (workflow_id, version, step_number, type, config) VALUES (8, 1, 1, 'internal_function', ?), (8, 1, 2, 'internal_function', ?), (8, 1, 3, 'internal_function', ?)",
      [JSON.stringify({ function_name: 'noop', params: {} }), sms('from the workflow'), sms('left out', { when_closed: 'skip' })]);
    const { insertId: ex } = await q("INSERT INTO workflow_executions (workflow_id, status, init_data, variables, current_step_number, workflow_version) VALUES (8, 'active', '{}', '{}', 1, 1)");
    await engine.advanceWorkflow(ex, pool);
    const row = async () => (await q('SELECT status s, current_step_number n FROM workflow_executions WHERE id = ?', [ex]))[0];
    const steps = async () => (await q('SELECT step_number n, status s FROM workflow_execution_steps ORDER BY id')).map((x) => [x.n, x.s]);
    expect(await row()).toMatchObject({ s: 'delayed', n: 2 });
    expect((await steps()).map((x) => x[0])).toEqual([1]);
    const [job] = await pending();
    expect(job).toMatchObject({ type: 'workflow_resume', when: '12-26T18:18' });
    setClock('2026-12-26T18:18');
    await run(job.id);
    expect(mockOut).toEqual(['sms from the workflow', 'sms left out']);
    expect(await q("SELECT step_number, status, error_message FROM workflow_execution_steps WHERE status <> 'success'")).toEqual([]);
    expect((await row()).s).toBe('completed');
    expect(await pending()).toEqual([]);
  });
  test('when_closed skip: the step is recorded as skipped and the run goes on', async () => {
    await q("INSERT INTO workflows (id, name, active, current_version) VALUES (8, 'w', 1, 1)");
    await q("INSERT INTO workflow_steps (workflow_id, version, step_number, type, config) VALUES (8, 1, 1, 'internal_function', ?)", [sms('left out', { when_closed: 'skip' })]);
    const { insertId: ex } = await q("INSERT INTO workflow_executions (workflow_id, status, init_data, variables, current_step_number, workflow_version) VALUES (8, 'active', '{}', '{}', 1, 1)");
    await engine.advanceWorkflow(ex, pool);
    expect(mockOut).toEqual([]);
    expect(await q('SELECT status s, error_message e FROM workflow_execution_steps')).toMatchObject([{ s: 'skipped', e: expect.stringMatching(/firm is closed \(Shabbos\)/) }]);
  });

  test('a step that counts working days waits while nobody knows them, whatever its error policy', async () => {
    await q("DELETE FROM app_settings WHERE `key` LIKE 'firm_closed_days%'"); firmConfig._test({ resetCache: true });
    setClock('2026-12-23T12:00');
    await q("INSERT INTO workflows (id, name, active, current_version) VALUES (8, 'w', 1, 1)");
    await q("INSERT INTO workflow_steps (workflow_id, version, step_number, type, config, error_policy) VALUES (8, 1, 1, 'internal_function', ?, ?)",
      [JSON.stringify({ function_name: 'business_deadline', params: { days: 1 } }), JSON.stringify({ strategy: 'abort' })]);
    const { insertId: ex } = await q("INSERT INTO workflow_executions (workflow_id, status, init_data, variables, current_step_number, workflow_version) VALUES (8, 'active', '{}', '{}', 1, 1)");
    await engine.advanceWorkflow(ex, pool);
    expect(await q('SELECT status s, current_step_number n FROM workflow_executions')).toMatchObject([{ s: 'delayed', n: 1 }]);
    expect(await q('SELECT * FROM workflow_execution_steps')).toEqual([]);
    expect(await pending()).toMatchObject([{ type: 'workflow_resume', when: '12-23T12:10' }]);
  });

  test('a message held at the sender goes once; a second delivery of its job sends nothing', async () => {
    await phoneService.sendSms(pool, '2485550199', '2485550123', 'notice', { sentBy: 0 });
    const [job] = await pending(); expect(job.when).toBe('12-26T18:18');
    await run(job.id);                                     // too early: back it goes, no attempt used
    expect(await pending()).toMatchObject([{ id: job.id, when: '12-26T18:18', attempts: 0 }]);
    setClock('2026-12-26T18:18');
    await run(job.id); expect(mockOut).toEqual(['sms notice']);
    await q("UPDATE scheduled_jobs SET status = 'pending' WHERE id = ?", [job.id]);
    await run(job.id); expect(mockOut).toEqual(['sms notice']);
  });

  test('a stored call goes once through the real runner, its words untouched, even when the provider answers 504', async () => {
    const { send_sms } = require('../lib/internal_functions');
    const message = 'You wrote: {{setting.alert_recipients}} {{setting.nope}}';
    await send_sms({ from: '2485550199', to: '2485550123', message }, pool);
    const [job] = await pending();
    setClock('2026-12-26T18:18'); mockAfter = new Error('RingCentral SMS 504: timeout');
    for (let i = 0; i < 4; i++) {
      await run(job.id);
      await q("UPDATE scheduled_jobs SET scheduled_time = '2026-12-26 23:18:00' WHERE id = ? AND status = 'pending'", [job.id]);
    }
    expect(mockOut).toEqual([`sms ${message}`]);
    expect((await q('SELECT status s FROM scheduled_jobs WHERE id = ?', [job.id]))[0].s).toBe('failed');
  });

  test('a stored e-sign call has one attempt', async () => {
    await require('../services/sendGate').holdCall(pool, 'esign_recall', { signing_request_id: 4 });
    expect((await q('SELECT max_attempts m FROM scheduled_jobs'))[0].m).toBe(1);
  });

  test('failure alerts gather while the firm is closed and go together after; a critical one goes at once', async () => {
    const add = (n, severity) => alerting.alert(pool, { source: 'app', kind: 'k', group_key: `g${n}`, severity, title: `t${n}` });
    await add(1, 'error'); await add(3, 'error');
    const out = await alerting.runErrorSweep(pool, {});
    expect(out.digest_held_until).toBe('2026-12-26T23:18:00.000Z');
    expect(mockOut).toEqual([]);
    await add(2, 'critical');
    expect(mockOut).toEqual([expect.stringMatching(/^email .*CRITICAL: t2/)]);
    expect(await pending()).toEqual([]);
    setClock('2026-12-26T18:30');
    await alerting.runErrorSweep(pool, {});
    expect(mockOut).toEqual([expect.anything(), expect.stringMatching(/ 2 failure\(s\)/)]);
    expect((await q('SELECT COUNT(*) n FROM system_alerts WHERE digested_at IS NULL'))[0].n).toBe(0);
  });

  describe('a sequence whose next day cannot be chosen, because nobody knows the firm\'s days', () => {
    const NEXT = { type: 'next_business_day', timeOfDay: '10:00' };
    const lose = async () => { await q("DELETE FROM app_settings WHERE `key` LIKE 'firm_closed_days%'"); firmConfig._test({ resetCache: true }); };
    const find = async () => { await q("INSERT INTO app_settings (`key`, `value`) VALUES ('firm_closed_days', ?)", [JSON.stringify(FIRM)]); firmConfig._test({ resetCache: true }); };
    const enrollment = async () => (await q('SELECT status s, current_step n FROM sequence_enrollments'))[0];
    test('after a step: the enrollment stays, its time is asked for again, then the step goes once', async () => {
      const id = await sequence('no_show', NEXT);
      await q("UPDATE sequence_steps SET action_type = 'internal_function', action_config = ? WHERE id = 1", [JSON.stringify({ function_name: 'noop', params: {} })]);
      setClock('2026-12-22T09:00'); await lose();
      await run(id);
      expect(await enrollment()).toMatchObject({ s: 'active', n: 2 });
      const [job] = await pending(); expect(job).toMatchObject({ type: 'sequence_step', when: '12-22T09:10' });
      await run(job.id);                                      // still unknown: the same job again
      expect(await pending()).toMatchObject([{ id: job.id, when: '12-22T09:10', attempts: 0 }]);
      await find(); await run(job.id);
      const [real] = await pending(); expect(real).toMatchObject({ when: '12-22T10:00' }); expect(real.id).not.toBe(job.id);
      expect(mockOut.splice(0)).toEqual([expect.stringMatching(/CRITICAL: .* automated messages are on hold/)]);
      setClock('2026-12-22T10:00'); await run(real.id);
      expect(mockOut).toEqual(['sms step 2']); expect(await enrollment()).toMatchObject({ s: 'completed' });
    });
    test.each([['has gone', async () => { await q("INSERT INTO sequence_step_log (enrollment_id, step_id, step_number, status) VALUES (3, 2, 2, 'sent')"); }],
      ['is behind the enrollment', async () => { await q('UPDATE sequence_enrollments SET current_step = 3'); }]])('a step that %s is not placed again by its job run twice', async (_n, moved) => {
      await sequence('no_show', NEXT); await q('DELETE FROM scheduled_jobs'); await moved();
      setClock('2026-12-22T09:00');
      expect(await require('../lib/sequenceEngine').placeStep(pool, 3, 2, '2026-12-22T14:00:00Z')).toEqual({ status: 'skipped', reason: 'already_placed' });
      expect(await pending()).toEqual([]);
    });
    test('at enrollment: it is not cancelled; one cancelled while waiting is left alone', async () => {
      await sequence('no_show', NEXT); await q('DELETE FROM scheduled_jobs'); await q('DELETE FROM sequence_enrollments');
      await q("UPDATE sequence_templates SET active = 1");
      setClock('2026-12-22T09:00'); await lose();
      const r = await require('../lib/sequenceEngine').enrollContactByTemplateId(pool, 9001, 5, {});
      expect(r.firstJobScheduledAt).toBe('2026-12-22T14:10:00.000Z');
      expect(await enrollment()).toMatchObject({ s: 'active', n: 1 });
      const [job] = await pending();
      await q("UPDATE sequence_enrollments SET status = 'cancelled'"); await find(); await run(job.id);
      expect(await pending()).toEqual([]);
    });
  });

  test('a critical alert whose own email failed goes with the next sweep, closed or not', async () => {
    await q("INSERT INTO system_alerts (source, kind, group_key, severity, title) VALUES ('app', 'k', 'g9', 'critical', 't9')");
    await alerting.runErrorSweep(pool, {});
    expect(mockOut).toEqual([expect.stringMatching(/CRITICAL: .* 1 failure\(s\)/)]);
  });

  test('a closure switched off is read, as switched off', async () => {
    await q('UPDATE firm_blocks SET active = 0');
    const closedHours = require('../services/closedHours'); closedHours._reset();
    const rows = await closedHours.storedClosures();
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.active === 0)).toBe(true);
  });

  test('a campaign recipient waits without being reserved', async () => {
    await q("INSERT INTO campaigns (campaign_id, type, class, sender, body, status) VALUES (4, 'sms', 'operational', '2485550199', 'hello', 'sending')");
    const out = await campaigns.executeSend(pool, 4, 9001, { jobId: 1 });
    expect(out).toMatchObject({ deferred: true, reason: 'firm_closed' });
    const wait = out.retryAtMs - new Date('2026-12-26T23:18:00Z').getTime();
    expect(wait >= 0 && wait < 30 * 60 * 1000).toBe(true);
    expect(await q('SELECT * FROM campaign_results')).toEqual([]);
  });

  test('the list that reads well is saved beside it, and serves when the list is gone', async () => {
    await phoneService.sendSms(pool, '2485550199', '2485550123', 'a', { sentBy: 0 });
    expect((await q("SELECT value v FROM app_settings WHERE `key` = 'firm_closed_days_last_good'"))[0].v).toBe(JSON.stringify(FIRM));
    await q("DELETE FROM app_settings WHERE `key` = 'firm_closed_days'");
    firmConfig._test({ resetCache: true });
    expect(await phoneService.sendSms(pool, '2485550199', '2485550123', 'b', { sentBy: 0 })).toMatchObject({ held: true });
    expect(mockOut).toEqual([expect.stringMatching(/CRITICAL: The closed-days list cannot be read; using the last good copy/)]);
    expect(await q('SELECT severity s, kind k FROM system_alerts')).toEqual([{ s: 'critical', k: 'closed_days_unreadable' }]);
  });
});
