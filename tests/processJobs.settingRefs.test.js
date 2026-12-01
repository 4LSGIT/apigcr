// tests/processJobs.settingRefs.test.js
//
/**
 * {{setting.…}} in STANDALONE scheduled jobs — routes/process_jobs fills them
 * (lib/settingRefs.resolveJobData) right before executeJob (2026-12-01).
 *
 * WHAT IS LOCKED
 *   - An internal_function job's params reach executeJob with the setting
 *     values filled; the stored job row is not rewritten.
 *   - A bad reference never reaches executeJob: the job takes its failure path
 *     (max_attempts 1 → failed) with the message recorded.
 *   - A job with no reference reaches executeJob as the SAME object (no
 *     settings query).
 *
 * Run: npx jest tests/processJobs.settingRefs.test.js
 */
'use strict';

process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'yci_test_internal';
const KEY = process.env.INTERNAL_API_KEY;

jest.mock('../lib/workflow_engine', () => ({
  advanceWorkflow: jest.fn(async () => ({ status: 'completed' })),
  scheduleResume: jest.fn(async () => {}),
}));
jest.mock('../lib/job_executor', () => ({ executeJob: jest.fn(async () => ({ ok: true })) }));
jest.mock('../lib/sequenceEngine', () => ({ executeStep: jest.fn(async () => ({ status: 'sent' })) }));

const { executeJob } = require('../lib/job_executor');
const express = require('express');

function makeDb(jobRow) {
  const calls = [];
  async function query(sql, params) {
    calls.push({ sql, params });
    const s = sql.replace(/\s+/g, ' ');
    if (s.includes('FROM scheduled_jobs') && s.includes('FOR UPDATE')) return [[{ ...jobRow }]];
    if (s.startsWith('SELECT id FROM scheduled_jobs')) return [[]];
    if (/FROM app_settings WHERE `key` IN \(\?\)/.test(s)) {
      const rows = { office_alerts_to: '5', email_it: 'it@x.test' };
      return [params[0].filter((k) => k in rows).map((k) => ({ key: k, value: rows[k], is_secret: 0 }))];
    }
    if (/FROM users WHERE user IN \(\?\) AND user_auth LIKE 'authorized%'/.test(s)) {
      return [[{ user: 5, email: 'sb@x.test', phone: '2485550005', user_name: 'Shoshana B' }]];
    }
    if (s.includes('domain_event_queue') || s.includes('hook_executions') || s.includes('client_upload_batches')) {
      return s.startsWith('SELECT') ? [[]] : [{ affectedRows: 0 }];
    }
    if (s.includes('FROM workflow_executions')) return [[]];
    return [{ affectedRows: 1, insertId: 1 }];
  }
  return { calls, query, async withTransaction(fn) { return fn({ query }); } };
}

let server, base, currentDb;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = currentDb; next(); });
  app.use(require('../routes/process_jobs'));
  server = app.listen(0, () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => {
  if (server.closeAllConnections) server.closeAllConnections();
  server.close(done);
});
beforeEach(() => executeJob.mockClear());

const job = (data) => ({
  id: 77, type: 'one_time', status: 'pending', active: 1,
  attempts: 0, max_attempts: 1, execution_count: 0, backoff_seconds: 60,
  data: JSON.stringify(data),
});
const run = () => fetch(`${base}/process-job/77`, { method: 'POST', headers: { 'x-api-key': KEY } });

test('an internal_function job reaches executeJob with its settings filled', async () => {
  const data = { type: 'internal_function', function_name: 'send_email',
    params: { to: '{{setting.office_alerts_to.email}}, {{setting.email_it}}', subject: 'Daily' } };
  currentDb = makeDb(job(data));
  const res = await run();
  expect(res.status).toBe(200);
  expect(executeJob).toHaveBeenCalledTimes(1);
  expect(executeJob.mock.calls[0][0].data).toEqual({ ...data, params: { to: 'sb@x.test, it@x.test', subject: 'Daily' } });
  // the stored row is never rewritten with the values
  expect(currentDb.calls.some((c) => /UPDATE scheduled_jobs SET [^;]*\bdata\s*=/.test(c.sql))).toBe(false);
});

test('a bad reference never reaches executeJob; the job fails with the message', async () => {
  currentDb = makeDb(job({ type: 'internal_function', function_name: 'send_email', params: { to: '{{setting.nope}}' } }));
  await run();
  expect(executeJob).not.toHaveBeenCalled();
  const fail = currentDb.calls.find((c) => c.sql.replace(/\s+/g, ' ').includes("SET status='failed'"));
  expect(fail).toBeTruthy();
  const msg = JSON.stringify(currentDb.calls.map((c) => c.params));
  expect(msg).toMatch(/no setting named \\"nope\\"/);
});

test('no reference → executeJob gets the job as claimed, no settings query', async () => {
  currentDb = makeDb(job({ type: 'internal_function', function_name: 'x', params: { a: 1 } }));
  await run();
  expect(typeof executeJob.mock.calls[0][0].data).toBe('string');      // untouched row
  expect(currentDb.calls.some((c) => /app_settings/.test(c.sql))).toBe(false);
});
