'use strict';
/**
 * tests/createRoutes.idempotency.test.js
 *
 * The optional `Idempotency-Key` on the eight CREATE routes that take one
 * (lib/requestIdempotency.js WIRED ROUTES) — the ROUTE's own handling, through
 * the REAL routers, with the service or the transaction scripted at the
 * boundary the route calls:
 *
 *   POST /api/hooks                       hooks.create               hookService.createHook
 *   POST /scheduled-jobs                  scheduled_jobs.create      db.query INSERT INTO scheduled_jobs
 *   POST /workflows/bulk                  workflows.bulk_create      withTransaction: workflows + steps + versions
 *   POST /workflows/:id/steps             workflows.step_insert      withTransaction: ensureDraft + INSERT
 *   POST /sequences/templates/:id/steps   sequences.step_insert      withTransaction: ensureDraft + INSERT
 *   POST /api/reports                     reports.create             reportService.createReport
 *   POST /api/email-ingest/rules          email_ingest.rules_create  emailIngestRuleService.createRule
 *   POST /api/phone-ingest/rules          phone_ingest.rules_create  phoneIngestRuleService.createRule
 *
 * Why (Casey v2 S6d-2, 2026-11-30): every Casey v2 card step sends
 * `Idempotency-Key: casey:<card>:<step>`, so each route's key handling is the
 * card's double-apply protection — and until this suite only the library +
 * the six record creates (tests/requestIdempotency.test.js), the two sends,
 * workflow start, sequence enroll and mail.schedule had route-level tests; the
 * v1 end-to-end suites that covered the rest went with v1 at S6 (ref/plans.md,
 * "Casey v2 S6 follow-ups" (3)).
 *
 * WHAT IS LOCKED, per route (one describe.each table; every route gets the
 * no-key, replay, in-claim-refusal, lost-ack and malformed-key cases; the
 * pre-claim refusal is each route's own gate — the ROUTES table says which:
 * a body the route refuses itself, or an API-key caller the route's gate
 * turns away):
 *   no key     the old behaviour — two posts, two creates, ZERO idempotency
 *              statements on the pool;
 *   key        the repeat replays the FIRST create's response (same ids,
 *              `replayed: true`), the service / INSERT runs ONCE, the claim row
 *              carries the route's server-chosen SCOPE and the acting user;
 *   refusal    a refusal INSIDE the claim (the service's 4xx, a 404 from the
 *              transaction) releases it — the key is reusable by a corrected
 *              retry; a refusal BEFORE the claim (the route's own gate: a 400
 *              on the body, a 403 for a caller it turns away) never claims at all;
 *   throw      a connection loss after the write went out (a lost commit
 *              acknowledgement: PROTOCOL_CONNECTION_LOST and kin) KEEPS the
 *              claim (S6d-3, lib/requestIdempotency.js CREATES): the row may
 *              exist, so the same key reads 409 in_flight — never a second
 *              create — and a NEW key is the way to retry after checking the
 *              record. (Until S6d-3 the claim was released here and a card's
 *              retry could double the create — found by this suite at S6d-2.)
 *              Every OTHER failure still releases (the in-claim refusal case);
 *   replay     a replayed request runs NO side effect of the first: the
 *              ingest routes' admin audit is written once, not twice;
 *   malformed  a key outside the 8–100 safe characters is 400 with no write
 *              and no claim; a doubled header is 400 too.
 *
 * Nothing here reaches a database, a provider or the network: the pool is a
 * fake that knows the four idempotency statements and each route's own
 * statements (anything else THROWS), services are stubbed where the route
 * calls them, audits and the Cloud Tasks doorbell are recorders.
 *
 *   npx jest tests/createRoutes.idempotency.test.js
 */

const express = require('express');
const http = require('http');

jest.mock('../lib/auth.jwtOrApiKey', () =>
  jest.fn((req, _res, next) => {
    // `x-test-auth: apikey` = a machine caller holding only sql.ro (no automations.manage), else a staff JWT
    req.auth = req.headers['x-test-auth'] === 'apikey'
      ? { type: 'api_key', keyId: 1, scopes: ['sql.ro'] }
      : { type: 'jwt', userId: 6, username: 'IT', roles: ['staff'] };
    next();
  }));
jest.mock('../lib/auth.requireAuth', () => jest.fn((opts) => Object.assign(
  (req, _res, next) => { req.auth = { type: 'jwt', userId: 6, username: 'IT', roles: ['staff'] }; next(); }, { gateOpts: opts })));
jest.mock('../lib/auth.superuser', () => {
  const actual = jest.requireActual('../lib/auth.superuser');
  return { ...actual, auditAdminAction: jest.fn(async () => {}) };
});
jest.mock('../lib/taskQueue', () => {
  const actual = jest.requireActual('../lib/taskQueue');
  return { ...actual, enqueueJobDispatch: jest.fn(async () => {}) };
});
jest.mock('../services/hookService', () => {
  const actual = jest.requireActual('../services/hookService');
  return { ...actual, createHook: jest.fn(), createTarget: jest.fn() };
});
jest.mock('../services/reportService', () => {
  const actual = jest.requireActual('../services/reportService');
  return { ...actual, createReport: jest.fn() };
});
jest.mock('../services/emailIngestRuleService', () => {
  const actual = jest.requireActual('../services/emailIngestRuleService');
  return { ...actual, createRule: jest.fn() };
});
jest.mock('../services/phoneIngestRuleService', () => {
  const actual = jest.requireActual('../services/phoneIngestRuleService');
  return { ...actual, createRule: jest.fn() };
});

const { SQL } = require('../lib/requestIdempotency');
const { auditAdminAction } = require('../lib/auth.superuser');
const hookService = require('../services/hookService');
const reportService = require('../services/reportService');
const emailRules = require('../services/emailIngestRuleService');
const phoneRules = require('../services/phoneIngestRuleService');
const { enqueueJobDispatch } = require('../lib/taskQueue');

const norm = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const KEY = 'casey:hook-draft-1a2b3c4d:step-1';

// ── The fake pool: the four idempotency statements + a route's own ──────────
// `script(sql, params, state)` answers the route's statements (pool-level
// `db.query` AND transaction-level `conn.query` alike); undefined = unknown → THROW.
function pool(script) {
  const state = { claims: [], nextClaim: 1, idemQueries: 0, writes: 0, loseCommitAck: false, txn: 0 };
  const answer = async (sql, params) => {
    const out = await script(norm(sql), params || [], state);
    if (out === undefined) throw new Error(`unscripted statement: ${norm(sql).slice(0, 120)}`);
    return out;
  };
  const conn = { query: answer };
  const db = {
    state,
    getConnection: async () => { throw new Error('the fake pool hands out no connections'); },
    withTransaction: async (fn) => {
      state.txn++;
      const out = await fn(conn);
      if (state.loseCommitAck) throw Object.assign(new Error('Connection lost: The server closed the connection.'), { code: 'PROTOCOL_CONNECTION_LOST' });
      return out;
    },
    async query(sql, p = []) {
      if (sql === SQL.claim) {
        state.idemQueries++;
        const [user_id, scope, idem_key] = p;
        if (state.claims.some((r) => r.user_id === user_id && r.scope === scope && r.idem_key === idem_key)) {
          throw Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' });
        }
        const row = { id: state.nextClaim++, user_id, scope, idem_key, status: 'in_flight', result: null };
        state.claims.push(row);
        return [{ insertId: row.id, affectedRows: 1 }];
      }
      if (sql === SQL.read) {
        state.idemQueries++;
        const row = state.claims.find((r) => r.user_id === p[0] && r.scope === p[1] && r.idem_key === p[2]);
        return [row ? [{ id: row.id, status: row.status, result: row.result, age_s: 0 }] : []];
      }
      if (sql === SQL.settle) {
        state.idemQueries++;
        const row = state.claims.find((r) => r.id === p[1] && r.status === 'in_flight');
        if (!row) return [{ affectedRows: 0 }];
        row.status = 'applied'; row.result = JSON.parse(p[0]);
        return [{ affectedRows: 1 }];
      }
      if (sql === SQL.release) {
        state.idemQueries++;
        const i = state.claims.findIndex((r) => r.id === p[0] && r.status === 'in_flight');
        if (i >= 0) state.claims.splice(i, 1);
        return [{ affectedRows: i >= 0 ? 1 : 0 }];
      }
      return answer(sql, p);
    },
  };
  return db;
}

function send(db, router, { method = 'POST', path, body }, headers = {}) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => { req.db = db; next(); });
  a.use(router);
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const server = a.listen(0, () => {
      const req = http.request({
        port: server.address().port, path, method,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers },
      }, (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => { server.close(); resolve({ status: res.statusCode, body: JSON.parse(out || '{}') }); });
      });
      req.on('error', (e) => { server.close(); reject(e); });
      req.write(data); req.end();
    });
  });
}

// ── The eight routes ────────────────────────────────────────────────────────
// Each: the router, the request, how its world answers, what a create looks
// like (ids come from a counter so the FIRST and the REPLAY are told apart), a
// pre-claim refusal (the route's own gate — a 400 on the body or a 403 for a
// caller it turns away) and an in-claim refusal (a 4xx the service or the
// transaction raises), plus how many writes happened.
const ROUTES = [
  {
    name: 'POST /api/hooks (hooks.create)', scope: 'hooks.create', created: 201,
    router: () => require('../routes/api.hooks'),
    req: { path: '/api/hooks', body: { name: 'inbound', active: false } },
    arm(state) {
      let id = 500;
      hookService.createHook.mockImplementation(async () => { state.writes++; return ++id; });
    },
    writes: (state) => state.writes,
    expectFirst: (b) => expect(b).toEqual({ status: 'success', id: 501, target_ids: [] }),
    preClaimRefusal: { body: { active: false }, status: 400 },                       // name is required
    inClaimRefusal: { arm: () => hookService.createHook.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' })), status: 409 },
    lostAck: (state) => writeThenLose(hookService.createHook, state),
    expectedStatus: 200,
  },
  {
    name: 'POST /api/hooks with inline targets (hooks.create, one transaction)', scope: 'hooks.create',
    router: () => require('../routes/api.hooks'),
    req: { path: '/api/hooks', body: { name: 'inbound', active: false, targets: [{ name: 't1', target_type: 'http', url: 'https://hooks.example.test/out', method: 'POST' }] } },
    arm(state) {
      let id = 600; let tid = 800;
      hookService.createHook.mockImplementation(async () => { state.writes++; return ++id; });
      hookService.createTarget.mockImplementation(async () => ++tid);
    },
    writes: (state) => state.writes,
    expectFirst: (b) => expect(b).toEqual({ status: 'success', id: 601, target_ids: [801] }),
    preClaimRefusal: { body: { name: 'inbound', targets: [{ name: 't1', target_type: 'http' }] }, status: 400 },   // HTTP targets require url
    inClaimRefusal: { arm: () => hookService.createHook.mockRejectedValueOnce(Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' })), status: 409 },
    lostAck: 'txn',
    afterKey: (db) => {
      expect(db.state.txn).toBe(2);                                              // first + the different key; the replay opened no transaction
      expect(hookService.createTarget).toHaveBeenCalledTimes(2);
      // the hook AND its targets are written on the transaction's connection — never on the pool
      // outside it (one idempotent request births the whole thing, or nothing)
      for (const [d] of [...hookService.createHook.mock.calls, ...hookService.createTarget.mock.calls]) {
        expect(d).not.toBe(db);
        expect(typeof d.withTransaction).toBe('undefined');
      }
    },
    expectedStatus: 200,
  },
  {
    name: 'POST /scheduled-jobs (scheduled_jobs.create)', scope: 'scheduled_jobs.create',
    router: () => require('../routes/scheduled_jobs'),
    req: { path: '/scheduled-jobs', body: { type: 'one_time', job_type: 'webhook', url: 'https://hooks.example.test/in', scheduled_time: '2030-01-01T00:00:00Z' } },
    script: (sql, p, state) => {
      if (/^INSERT INTO scheduled_jobs/.test(sql)) {
        if (state.insertFails) { state.insertFails = false; throw Object.assign(new Error('Lock wait timeout exceeded'), { code: 'ER_LOCK_WAIT_TIMEOUT' }); }
        state.writes++;
        if (state.loseCommitAck) throw LOST();
        return [{ insertId: 700 + state.writes, affectedRows: 1 }];
      }
      return undefined;
    },
    writes: (state) => state.writes,
    stored: (b) => b,
    expectFirst: (b) => expect(b).toEqual({ id: 701, message: 'Job created', scheduled_time: '2030-01-01T00:00:00.000Z', type: 'one_time', job_type: 'webhook', max_executions: null, expires_at: null }),
    preClaimRefusal: { body: { type: 'yearly', job_type: 'webhook', url: 'https://x.test' }, status: 400 },
    inClaimRefusal: { arm: (db) => { db.state.insertFails = true; }, status: 500 },   // the INSERT itself fails: a 500, released all the same
    lostAck: 'script',
    expectedStatus: 201,
    after: () => expect(enqueueJobDispatch).not.toHaveBeenCalled(),               // 2030 is outside the accelerator window
  },
  {
    name: 'POST /scheduled-jobs, near-term (scheduled_jobs.create, the Cloud Tasks doorbell)', scope: 'scheduled_jobs.create',
    router: () => require('../routes/scheduled_jobs'),
    req: { path: '/scheduled-jobs', body: { type: 'one_time', job_type: 'webhook', url: 'https://hooks.example.test/in', delay: '10s' } },
    script: (sql, p, state) => {
      if (/^INSERT INTO scheduled_jobs/.test(sql)) {
        if (state.insertFails) { state.insertFails = false; throw Object.assign(new Error('Lock wait timeout exceeded'), { code: 'ER_LOCK_WAIT_TIMEOUT' }); }
        state.writes++;
        if (state.loseCommitAck) throw LOST();
        return [{ insertId: 750 + state.writes, affectedRows: 1 }];
      }
      return undefined;
    },
    writes: (state) => state.writes,
    stored: (b) => b,
    expectFirst: (b) => expect(b).toMatchObject({ id: 751, message: 'Job created', type: 'one_time', job_type: 'webhook' }),
    preClaimRefusal: { body: { type: 'one_time', job_type: 'webhook', delay: '10s' }, status: 400 },   // url is required for webhook
    inClaimRefusal: { arm: (db) => { db.state.insertFails = true; }, status: 500 },
    lostAck: 'script',
    // the doorbell is a side effect INSIDE the claim: rung for the first create and the different key, never for the replay
    afterKey: () => { expect(enqueueJobDispatch).toHaveBeenCalledTimes(2); expect(enqueueJobDispatch.mock.calls.map((c) => c[0])).toEqual([751, 752]); },
    expectedStatus: 201,
  },
  {
    name: 'POST /workflows/bulk (workflows.bulk_create)', scope: 'workflows.bulk_create',
    router: () => require('../routes/workflows'),
    req: { path: '/workflows/bulk', body: { name: 'wf', steps: [{ type: 'webhook', config: { url: 'https://hooks.example.test/in', method: 'POST' } }] } },
    script: (sql, p, state) => {
      if (/^INSERT INTO workflows \(name, description, test_input, current_version, draft_version\)/.test(sql)) {
        if (state.insertFails) { state.insertFails = false; throw Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' }); }
        state.writes++; return [{ insertId: 50 + state.writes, affectedRows: 1 }];
      }
      if (/^INSERT INTO workflow_steps/.test(sql)) return [{ affectedRows: 1 }];
      if (/^INSERT INTO workflow_versions/.test(sql)) return [{ affectedRows: 1 }];
      return undefined;
    },
    writes: (state) => state.writes,
    stored: (b) => b,
    expectFirst: (b) => expect(b).toEqual({ success: true, workflowId: 51, name: 'wf', stepCount: 1 }),
    preClaimRefusal: { body: { name: 'wf', steps: [] }, status: 400 },              // at least one step
    inClaimRefusal: { arm: (db) => { db.state.insertFails = true; }, status: 500 },   // the INSERT fails inside the transaction: 500, released
    lostAck: 'txn',
    expectedStatus: 201,
  },
  {
    name: 'POST /workflows/:id/steps (workflows.step_insert)', scope: 'workflows.step_insert',
    router: () => require('../routes/workflows'),
    req: { path: '/workflows/5/steps', body: { type: 'webhook', config: { url: 'https://hooks.example.test/in', method: 'POST' } } },
    script: (sql, p, state) => {
      if (/^SELECT current_version, draft_version FROM workflows WHERE id = \? FOR UPDATE/.test(sql)) return [p[0] === 5 ? [{ current_version: 1, draft_version: 2 }] : []];
      if (/^SELECT MAX\(step_number\) as max FROM workflow_steps/.test(sql)) return [[{ max: 3 }]];
      if (/^INSERT INTO workflow_steps/.test(sql)) { state.writes++; return [{ insertId: 900 + state.writes, affectedRows: 1 }]; }
      return undefined;
    },
    writes: (state) => state.writes,
    stored: (b) => b,
    expectFirst: (b) => expect(b).toEqual({ success: true, workflowId: 5, stepNumber: 4, type: 'webhook', message: 'Step 4 added to workflow 5' }),
    preClaimRefusal: { body: { type: 'teleport', config: {} }, status: 400 },      // invalid step type
    inClaimRefusal: { path: '/workflows/999/steps', status: 404 },                 // workflow not found, inside the transaction
    lostAck: 'txn',
    expectedStatus: 201,
  },
  {
    name: 'POST /sequences/templates/:id/steps (sequences.step_insert)', scope: 'sequences.step_insert',
    router: () => require('../routes/sequences'),
    req: { path: '/sequences/templates/9/steps', body: { action_type: 'webhook', action_config: { url: 'https://hooks.example.test/in', method: 'POST' }, timing: { type: 'immediate' } } },
    script: (sql, p, state) => {
      if (/^SELECT current_version, draft_version FROM sequence_templates WHERE id = \? FOR UPDATE/.test(sql)) return [p[0] === 9 ? [{ current_version: 1, draft_version: 2 }] : []];
      if (/^SELECT MAX\(step_number\) as max FROM sequence_steps/.test(sql)) return [[{ max: 2 }]];
      if (/^INSERT INTO sequence_steps/.test(sql)) { state.writes++; return [{ insertId: 300 + state.writes, affectedRows: 1 }]; }
      return undefined;
    },
    writes: (state) => state.writes,
    stored: (b) => b,
    expectFirst: (b) => expect(b).toEqual({ success: true, stepId: 301, stepNumber: 3 }),
    preClaimRefusal: { body: { action_type: 'webhook', action_config: { url: 'https://x.test' } }, status: 400 },   // timing is required
    inClaimRefusal: { path: '/sequences/templates/999/steps', status: 404 },
    lostAck: 'txn',
    expectedStatus: 201,
  },
  {
    name: 'POST /api/reports (reports.create)', scope: 'reports.create',
    router: () => require('../routes/api.reports'),
    req: { path: '/api/reports', body: { report_key: 'open_cases', title: 'Open cases', sql_text: 'SELECT case_id FROM cases LIMIT 10' } },
    arm(state) {
      let id = 10;
      reportService.createReport.mockImplementation(async (_db, body) => { state.writes++; return { id: ++id, report_key: body.report_key, title: body.title }; });
    },
    writes: (state) => state.writes,
    stored: (b) => b.report,
    expectFirst: (b) => expect(b).toEqual({ status: 'success', report: { id: 11, report_key: 'open_cases', title: 'Open cases' } }),
    preClaimRefusal: { headers: { 'x-test-auth': 'apikey' }, status: 403 },        // requireUser: a machine key may not write a report
    inClaimRefusal: { arm: () => reportService.createReport.mockRejectedValueOnce(Object.assign(new Error('report_key "open_cases" already exists'), { status: 400 })), status: 400 },
    lostAck: (state) => writeThenLose(reportService.createReport, state),
    expectedStatus: 201,
  },
  {
    name: 'POST /api/email-ingest/rules (email_ingest.rules_create)', scope: 'email_ingest.rules_create',
    router: () => require('../routes/api.emailIngest'),
    req: { path: '/api/email-ingest/rules', body: { name: 'docs', match_mode: 'conditions', match_config: { all: [] } } },
    arm(state) {
      let id = 20;
      emailRules.createRule.mockImplementation(async (_db, payload) => { state.writes++; return { id: ++id, name: payload.name }; });
    },
    writes: (state) => state.writes,
    stored: (b) => b.rule,
    expectFirst: (b) => expect(b).toEqual({ status: 'success', rule: { id: 21, name: 'docs' } }),
    preClaimRefusal: { headers: { 'x-test-auth': 'apikey' }, body: { name: 'docs', match_mode: 'code', match_config: { code: 'return true' } }, status: 403 },   // the ingest code gate: a key without automations.manage
    inClaimRefusal: { arm: () => emailRules.createRule.mockRejectedValueOnce(Object.assign(new Error('validation_failed'), { name: 'ValidationError', validationErrors: [{ field: 'name', message: 'required' }] })), status: 400 },
    lostAck: (state) => writeThenLose(emailRules.createRule, state),
    afterKey: () => expect(auditAdminAction).toHaveBeenCalledTimes(2),            // first + the different key; the REPLAY wrote no audit row
    expectedStatus: 201,
  },
  {
    name: 'POST /api/phone-ingest/rules (phone_ingest.rules_create)', scope: 'phone_ingest.rules_create',
    router: () => require('../routes/api.phoneIngest'),
    req: { path: '/api/phone-ingest/rules', body: { name: 'sms-in', match_mode: 'conditions', match_config: { all: [] } } },
    arm(state) {
      let id = 30;
      phoneRules.createRule.mockImplementation(async (_db, payload) => { state.writes++; return { id: ++id, name: payload.name }; });
    },
    writes: (state) => state.writes,
    stored: (b) => b.rule,
    expectFirst: (b) => expect(b).toEqual({ status: 'success', rule: { id: 31, name: 'sms-in' } }),
    preClaimRefusal: { headers: { 'x-test-auth': 'apikey' }, body: { name: 'sms-in', match_mode: 'code', match_config: { code: 'return true' } }, status: 403 },
    inClaimRefusal: { arm: () => phoneRules.createRule.mockRejectedValueOnce(Object.assign(new Error('validation_failed'), { name: 'ValidationError', validationErrors: [{ field: 'name', message: 'required' }] })), status: 400 },
    lostAck: (state) => writeThenLose(phoneRules.createRule, state),
    afterKey: () => expect(auditAdminAction).toHaveBeenCalledTimes(2),
    expectedStatus: 201,
  },
];

const LOST = () => Object.assign(new Error('Connection lost: The server closed the connection.'), { code: 'PROTOCOL_CONNECTION_LOST' });
/** A service stub that writes and then loses the ack, once. */
const writeThenLose = (fn, state) => fn.mockImplementationOnce(async (...a) => { state.writes++; throw LOST(); });
/** The response minus the route's envelope = what the claim stored. */
const stored = (route, body) => (route.stored ? route.stored(body) : (({ status, replayed, ...rest }) => rest)(body));

function world(route) {
  const db = pool(route.script || (() => undefined));
  if (route.arm) route.arm(db.state);
  return db;
}

describe.each(ROUTES)('$name — optional Idempotency-Key', (route) => {
  let router;
  beforeAll(() => {
    for (const m of ['log', 'error', 'warn']) jest.spyOn(console, m).mockImplementation(() => {});
    router = route.router();
  });
  afterAll(() => jest.restoreAllMocks());
  beforeEach(() => {
    for (const fn of [hookService.createHook, hookService.createTarget, reportService.createReport, emailRules.createRule, phoneRules.createRule, enqueueJobDispatch, auditAdminAction]) fn.mockReset();
    auditAdminAction.mockResolvedValue(undefined);
  });

  test('no key: two posts, two creates, zero idempotency statements', async () => {
    const db = world(route);
    const a = await send(db, router, route.req);
    const b = await send(db, router, route.req);
    expect([a.status, b.status]).toEqual([route.expectedStatus, route.expectedStatus]);
    route.expectFirst(a.body);
    expect(b.body.replayed).toBeUndefined();
    expect(route.writes(db.state)).toBe(2);
    expect(db.state.idemQueries).toBe(0);
    expect(db.state.claims).toEqual([]);
    if (route.after) route.after();
  });

  test('a key: the repeat replays the first create — same response plus replayed:true, ONE write, the claim carries the scope and the user', async () => {
    const db = world(route);
    const a = await send(db, router, route.req, { 'Idempotency-Key': KEY });
    const b = await send(db, router, route.req, { 'Idempotency-Key': KEY });
    expect(a.status).toBe(route.expectedStatus);
    route.expectFirst(a.body);
    expect(b.status).toBe(route.expectedStatus);
    expect(b.body).toEqual({ ...a.body, replayed: true });
    expect(route.writes(db.state)).toBe(1);
    // the claim row: the route's server-chosen scope, the acting user, settled with the VALUE the
    // route stored — the response minus the route's envelope (status / replayed), which the route re-adds
    expect(db.state.claims).toEqual([{ id: 1, user_id: 6, scope: route.scope, idem_key: KEY, status: 'applied', result: stored(route, a.body) }]);
    // a different key is a different request: it creates again
    const c = await send(db, router, route.req, { 'Idempotency-Key': KEY + ':again' });
    expect(c.status).toBe(route.expectedStatus);
    expect(c.body.replayed).toBeUndefined();
    expect(route.writes(db.state)).toBe(2);
    if (route.afterKey) route.afterKey(db);
  });

  if (route.preClaimRefusal) {
    test('a refusal BEFORE the claim (the route\'s own gate) never claims: no row, no write', async () => {
      const db = world(route);
      const pre = route.preClaimRefusal;
      const r = await send(db, router, { ...route.req, body: pre.body || route.req.body }, { 'Idempotency-Key': KEY, ...(pre.headers || {}) });
      expect(r.status).toBe(route.preClaimRefusal.status);
      expect(db.state.claims).toEqual([]);
      expect(db.state.idemQueries).toBe(0);
      expect(route.writes(db.state)).toBe(0);
    });
  }

  if (route.inClaimRefusal) {
    test('a refusal INSIDE the claim releases it: the same key then creates (a corrected retry is not locked out)', async () => {
      const db = world(route);
      if (route.inClaimRefusal.arm) route.inClaimRefusal.arm(db);
      const req = route.inClaimRefusal.path ? { ...route.req, path: route.inClaimRefusal.path } : route.req;
      const r = await send(db, router, req, { 'Idempotency-Key': KEY });
      expect(r.status).toBe(route.inClaimRefusal.status);
      expect(db.state.claims).toEqual([]);                      // claimed, then released
      expect(db.state.idemQueries).toBe(2);                     // claim + release
      const ok = await send(db, router, route.req, { 'Idempotency-Key': KEY });
      expect(ok.status).toBe(route.expectedStatus);
      expect(ok.body.replayed).toBeUndefined();
      expect(db.state.claims.map((c) => c.status)).toEqual(['applied']);
    });
  }

  test('a connection loss AFTER the write went out (a lost commit acknowledgement) KEEPS the claim: the same key is 409 in_flight, never a second create (S6d-3)', async () => {
    const db = world(route);
    if (typeof route.lostAck === 'function') route.lostAck(db.state); else db.state.loseCommitAck = true;
    const r = await send(db, router, route.req, { 'Idempotency-Key': KEY });
    expect(r.status).toBe(500);
    expect(route.writes(db.state)).toBe(1);
    expect(db.state.claims).toEqual([{ id: 1, user_id: 6, scope: route.scope, idem_key: KEY, status: 'in_flight', result: null }]);   // KEPT: the row may exist
    db.state.loseCommitAck = false;
    const again = await send(db, router, route.req, { 'Idempotency-Key': KEY });
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ status: 'error', message: expect.stringMatching(/still being applied/), idempotency: { outcome: 'in_flight' } });
    expect(route.writes(db.state)).toBe(1);                     // never a second create under that key
    // a NEW key, after checking the record, creates
    const fresh = await send(db, router, route.req, { 'Idempotency-Key': KEY + ':after-check' });
    expect(fresh.status).toBe(route.expectedStatus);
    expect(route.writes(db.state)).toBe(2);
  });

  test('a malformed key is 400 with no write and no claim; a doubled header too', async () => {
    const db = world(route);
    const bad = await send(db, router, route.req, { 'Idempotency-Key': 'short' });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ status: 'error', message: expect.stringMatching(/Idempotency-Key must be 8-100 characters/), idempotency: { outcome: 'invalid_key' } });
    const doubled = await send(db, router, route.req, { 'Idempotency-Key': [KEY, KEY] });
    expect(doubled.status).toBe(400);
    expect(doubled.body).toMatchObject({ status: 'error', idempotency: { outcome: 'invalid_key' } });
    expect(route.writes(db.state)).toBe(0);
    expect(db.state.claims).toEqual([]);
    expect(db.state.idemQueries).toBe(0);
  });
});

describe('the eight scopes are the WIRED ROUTES the library documents', () => {
  test('every scope above is listed in lib/requestIdempotency.js WIRED_ROUTES, and the routes name exactly these literals', () => {
    const fs = require('fs');
    const path = require('path');
    const { WIRED_ROUTES } = require('../lib/requestIdempotency');
    const wired = JSON.stringify(WIRED_ROUTES);
    for (const r of ROUTES) expect(wired).toContain(r.scope);
    const read = (p) => fs.readFileSync(path.join(__dirname, '..', p), 'utf8');
    expect(read('routes/api.hooks.js')).toContain("idempotentRequest(req, 'hooks.create'");
    expect(read('routes/scheduled_jobs.js')).toContain("idempotentRequest(req, 'scheduled_jobs.create'");
    expect(read('routes/workflows.js')).toContain("idempotentRequest(req, 'workflows.bulk_create'");
    expect(read('routes/workflows.js')).toContain("idempotentRequest(req, 'workflows.step_insert'");
    expect(read('routes/sequences.js')).toContain("idempotentRequest(req, 'sequences.step_insert'");
    expect(read('routes/api.reports.js')).toContain('idempotentRequest(req, "reports.create"');
    expect(read('routes/api.emailIngest.js')).toContain("idempotentRequest(req, 'email_ingest.rules_create'");
    expect(read('routes/api.phoneIngest.js')).toContain("idempotentRequest(req, 'phone_ingest.rules_create'");
  });
});
