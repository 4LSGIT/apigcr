/**
 * GET /api/system-status: when the shell's banner calls the alert sweep stale.
 *
 * The sweep runs every 15 minutes (the Error Alert Sweep job, the schedule
 * scripts/tenantAlertSweepSeed.js writes and the firm's own job carries) and
 * stamps alert_last_sweep_at only when it finished cleanly. The route called
 * it stale after 150 minutes, a figure from when it ran hourly: ten missed
 * sweeps before anyone saw a banner. It is 45 now, three missed sweeps, the
 * same figure scripts/tenantAlertReadiness.js and the sink watchdog in
 * lib/alerting.js call unhealthy.
 *
 * The real router over a fake pool (the two settings reads and the one count);
 * the auth middleware is the only mock.
 */
'use strict';

jest.mock('../lib/auth.jwtOrApiKey', () => jest.fn((req, res, next) => { req.auth = { userId: 9 }; next(); }));

const express = require('express');
const router = require('../routes/api.systemStatus');

let settings = {};
const pool = {
  query: async (sql, params) => {
    if (/FROM app_settings/.test(sql)) {
      const v = settings[params[0]];
      return [v === undefined ? [] : [{ value: v }]];
    }
    if (/FROM system_alerts/.test(sql)) return [[{ open_criticals: '0', undigested: '0' }]];
    throw new Error('unexpected query: ' + sql);
  },
};

const app = express();
app.use((req, res, next) => { req.db = pool; next(); });
app.use(router);

let server, base;
beforeAll(async () => {
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => { await new Promise((resolve) => server.close(resolve)); });

const minutesAgo = (m) => new Date(Date.now() - m * 60000 - 5000).toISOString();   // 5 s past the minute: the route floors
const status = async () => (await fetch(`${base}/api/system-status`)).json();

test.each([
  [10, false], [44, false], [45, false], [46, true], [150, true], [151, true],
])('a sweep that last finished %i minutes ago: stale = %s', async (age, stale) => {
  settings = { process_jobs_last_heartbeat_at: minutesAgo(1), alert_last_sweep_at: minutesAgo(age) };
  const body = await status();
  expect(body.ok).toBe(true);
  expect([body.error_sweep.age_minutes, body.error_sweep.stale, body.banner]).toEqual([age, stale, stale]);
});

test('no sweep stamp yet (a tenant that has never swept) is not stale, and the job heartbeat keeps its own 30 minutes', async () => {
  settings = { process_jobs_last_heartbeat_at: minutesAgo(30) };
  let body = await status();
  expect([body.error_sweep.stale, body.process_jobs.stale, body.banner]).toEqual([false, false, false]);
  settings = { process_jobs_last_heartbeat_at: minutesAgo(31) };
  body = await status();
  expect([body.error_sweep.stale, body.process_jobs.stale, body.banner]).toEqual([false, true, true]);
});
