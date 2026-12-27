// tests/promotionalSendGate.routes.test.js
//
/**
 * BG1 — the promotional-send gate judges what the engine runs, through the real
 * routers, services and executor:
 *
 *   - POST /workflows/test-step (live): a promotional send_email hidden behind a
 *     name or params the gate could not read as written is refused, and nothing
 *     is sent; with campaigns.bulk it runs; a dry run answers as it always did.
 *   - every writer that stores an internal-function step, action, target or job
 *     refuses a function_name that is not text, and the shapes that carried a
 *     promotional send (or a standard code step) past its gate.
 *
 * Stubs: who the caller is, the database (stored rows; every write recorded),
 * and the two senders. The gate itself: tests/promotionalSendGate.test.js.
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);

let mockAuth = null;
jest.mock('../lib/auth.jwtOrApiKey', () => jest.fn((req, _res, next) => { req.auth = mockAuth; next(); }));
jest.mock('../lib/auth.requireAuth', () => jest.fn((opts) => (req, res, next) => {
  req.auth = mockAuth;
  if (opts && opts.can && !require('../lib/capabilities').can(mockAuth, opts.can)) return res.status(403).json({ error: 'capability' });
  return next();
}));

const express = require('express');
const { answerOptout } = require('./helpers/optoutFake');
const { answerSenderGate } = require('./helpers/effectiveGrants');
const campaignService = require('../services/campaignService');
const emailService = require('../services/emailService');
const sendGate = require('../services/sendGate');

const STAFF = { type: 'jwt', userId: 2, username: 'staff', roles: ['staff'] };
const ADMIN = { type: 'jwt', userId: 1, username: 'admin', roles: ['admin', 'staff'] };
const MACHINE = { type: 'api_key', scopes: null };
const AUTOMATIONS_KEY = { type: 'api_key', scopes: ['automations.manage'] }; // may write hooks, may not send marketing

const TS = new Date('2026-12-24T14:05:00Z');
const COND = { operator: 'and', conditions: [{ path: 'data.stage', op: 'equals', value: 'filed' }] };
const MAIL = { from: 'ops@firm.test', to: 'x@y.test', subject: 'S', html: '<p>x</p>' };
const PROMO = { ...MAIL, promotional: true, topic: 'newsletter', contact_id: 2 };
const OBJ = { toString: 1, valueOf: 1 }; // JSON that has no text at all: String() throws

const SENDERS = { users: [], mailboxes: [], channel_grants: [], email_credentials: [{ id: 1, email: MAIL.from, from_name: 'Ops', bulk_ok: 0 }] }; // an address no mailbox has: open to all
let writes; let seen; let sent; let hookTarget;
async function query(sql, params = []) {
  const s = String(sql).replace(/\s+/g, ' ').trim();
  seen.push(s);
  const o = answerSenderGate(s, params, SENDERS) || answerOptout(sql, params, {});
  if (o) return o;
  if (/^(INSERT|UPDATE|DELETE)\b/i.test(s)) { writes.push({ sql: s, params }); return [{ insertId: 77, affectedRows: 1 }]; }
  const rule = { id: Number(params[0]), name: 'r', description: null, active: 1, position: 0, match_mode: 'conditions', match_config: COND, transform_mode: 'passthrough', transform_config: null, created_at: TS, updated_at: TS, definition_updated_at: TS };
  if (/^SELECT id, type, config FROM workflow_steps WHERE/.test(s)) return [[{ id: 1000, type: 'internal_function', config: { function_name: 'noop', params: {} } }]];
  if (/^SELECT current_version, draft_version FROM (workflows|sequence_templates) WHERE id = \?/.test(s)) return [[{ current_version: 1, draft_version: 2 }]];
  if (/^SELECT action_type, action_config FROM sequence_steps WHERE template_id = \? AND version = \?/.test(s)) return [[{ action_type: 'email', action_config: { function_name: 'send_email', params: MAIL } }]];
  if (/^SELECT id, status, type(, data)? FROM scheduled_jobs WHERE id = \?( FOR UPDATE)?$/.test(s)) return [[{ id: 9, status: 'pending', type: 'one_time', data: { type: 'internal_function', function_name: 'noop', params: {} } }]];
  if (/^SELECT \* FROM trigger_rules WHERE id = \?$/.test(s)) return [[{ ...rule, event_type: 'case.stage_advanced', min_interval_s: 0 }]];
  if (/FROM (email|phone)_ingest_rules WHERE id = \?/.test(s)) return [[rule]];
  if (/FROM (email|phone)_ingest_rule_actions WHERE id = \?/.test(s)) return [[{ id: Number(params[0]), rule_id: 4, name: 'h', position: 0, active: 1, action_type: 'internal_function', config: { function_name: 'noop', params_mapping: {} } }]];
  if (/^SELECT target_type, config FROM hook_targets WHERE id = \?$/.test(s)) return [[hookTarget]];
  if (/^SELECT id FROM (workflow|sequence)_steps WHERE/.test(s)) return [[{ id: 1000 }]];
  if (/MAX\(/.test(s)) return [[{ max: 3, mx: 3, maxStep: 3, max_step: 3 }]];
  return [[]];
}
const db = { query, execute: query, withTransaction: async (fn) => fn({ query, execute: query }) };

let server; let base;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; next(); });
  for (const r of ['workflows', 'sequences', 'scheduled_jobs', 'api.triggers', 'api.emailIngest', 'api.phoneIngest', 'api.hooks']) app.use(require(`../routes/${r}`));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => { await new Promise((r) => server.close(r)); });
beforeEach(() => {
  writes = []; seen = []; sent = [];
  hookTarget = { target_type: 'internal_function', config: { function_name: 'noop', params_mapping: {} } };
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  jest.spyOn(sendGate, 'holdCall').mockImplementation(async () => null);
  jest.spyOn(campaignService, 'sendPromotional').mockImplementation(async (_db, o) => { sent.push(['marketing', o.to]); return { sent: true }; });
  jest.spyOn(emailService, 'sendEmail').mockImplementation(async (_db, o) => { sent.push(['email', o.to]); return { messageId: '<m>' }; });
});
afterEach(() => jest.restoreAllMocks());

async function call(method, url, who, body) {
  mockAuth = who;
  const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body), signal: AbortSignal.timeout(4000) });
  return { status: r.status, json: await r.json() };
}

describe('POST /workflows/test-step', () => {
  const run = (config, variables, who, over = {}) => call('POST', '/workflows/test-step', who, { step: { type: 'internal_function', config }, variables, ...over });
  const HIDDEN = [
    ['a list for the name', { function_name: ['send_email'], params: PROMO }, {}],
    ['a list in a list', { function_name: [['send_email']], params: PROMO }, {}],
    ['a placeholder for the name', { function_name: '{{f}}', params: PROMO }, { f: 'send_email' }],
    ['a placeholder that is part of the name', { function_name: 'send_{{f}}', params: PROMO }, { f: 'email' }],
    ['a placeholder that brings a list', { function_name: '{{f}}', params: PROMO }, { f: ['send_email'] }],
    ['a placeholder in a list', { function_name: ['{{f}}'], params: PROMO }, { f: 'send_email' }],
    ['a placeholder for the params', { function_name: 'send_email', params: '{{p}}' }, { p: PROMO }],
    ['a placeholder for the whole config', '"{{c}}"', { c: { function_name: 'send_email', params: PROMO } }],
  ];
  test.each(HIDDEN)('%s: refused to staff, nothing sent; runs with campaigns.bulk, and for a machine key', async (_n, config, variables) => {
    const no = await run(config, variables, STAFF);
    expect([no.status, no.json.error]).toEqual([403, 'promotional send_email steps require the campaigns.bulk capability']);
    expect([sent, writes]).toEqual([[], []]);
    for (const who of [ADMIN, MACHINE]) expect((await run(config, variables, who)).json).toMatchObject({ success: true, output: { success: true } });
    expect(sent).toEqual([['marketing', MAIL.to], ['marketing', MAIL.to]]);
  });
  test.each(HIDDEN)('%s: a dry run answers as before and sends nothing', async (_n, config, variables) => {
    expect(await run(config, variables, STAFF, { dry_run: true })).toMatchObject({ status: 200, json: { success: true, dry_run: true } });
    expect(sent).toEqual([]);
  });
  test('the plain spelling is refused as before, a placeholder in promotional too, live and dry', async () => {
    for (const promotional of [true, '{{v}}']) for (const over of [{}, { dry_run: true }]) expect((await run({ function_name: 'send_email', params: { ...PROMO, promotional } }, { v: '' }, STAFF, over)).status).toBe(403);
    expect(sent).toEqual([]);
  });
  test('an operational send is staff\'s to test, through a placeholder too; so is another function beside a promotional', async () => {
    for (const [config, variables] of [[{ function_name: 'send_email', params: MAIL }, {}], [{ function_name: 'send_email', params: '{{p}}' }, { p: MAIL }], [{ function_name: '{{f}}', params: MAIL }, { f: 'send_email' }], [{ function_name: ['send_email'], params: MAIL }, {}]]) {
      const { json } = await run(config, variables, STAFF);
      expect([config, json.error, json.success]).toEqual([config, undefined, true]);
    }
    expect(sent).toEqual(Array(4).fill(['email', MAIL.to]));
    expect((await run({ function_name: '{{f}}', params: { promotional: true } }, { f: 'noop' }, STAFF)).json).toMatchObject({ success: true });
  });
  test('a name with no text at all is answered, not left hanging', async () => {
    for (const over of [{}, { dry_run: true }]) expect((await run({ function_name: OBJ, params: MAIL }, {}, STAFF, over)).status).toBe(200);
    expect(sent).toEqual([]);
  });
});

// ── The writers ──────────────────────────────────────────────
const TIMING = { type: 'immediate' };
const rule = (actions) => ({ name: 'r', event_type: 'case.stage_advanced', match_mode: 'conditions', match_config: COND, transform_mode: 'passthrough', actions });
const stepCfg = (function_name, promo) => ({ function_name, params: promo ? PROMO : MAIL });
const mapCfg = (function_name, promo) => ({ function_name, params_mapping: promo ? { to: 'to', promotional: "'true'" } : { to: 'to' } });
const action = (c) => ({ action_type: 'internal_function', config: c });
const target = (c) => ({ name: 't', target_type: 'internal_function', config: c });
const UNKNOWN = /^(Step 1: )?Unknown function_name "/;
// writer, its request for a config, how the config carries promotional, who has no campaigns.bulk here, its 400
const WRITERS = [
  ['workflow step POST', 'POST', '/workflows/5/steps', (c) => ({ type: 'internal_function', config: c }), stepCfg, STAFF, UNKNOWN],
  ['workflow bulk POST', 'POST', '/workflows/bulk', (c) => ({ name: 'w', steps: [{ type: 'internal_function', config: c }] }), stepCfg, STAFF, UNKNOWN],
  ['workflow step PUT', 'PUT', '/workflows/5/steps/1', (c) => ({ type: 'internal_function', config: c }), stepCfg, STAFF, UNKNOWN],
  ['workflow step PATCH', 'PATCH', '/workflows/5/steps/1', (c) => ({ config: c }), stepCfg, STAFF, UNKNOWN],
  ['sequence step POST', 'POST', '/sequences/templates/5/steps', (c) => ({ action_type: 'email', action_config: c, timing: TIMING }), stepCfg, STAFF, /^action_config\.function_name is required/],
  ['sequence step PUT', 'PUT', '/sequences/templates/5/steps/1', (c) => ({ action_type: 'internal_function', action_config: c, timing: TIMING }), stepCfg, STAFF, /^action_config\.function_name is required/],
  ['sequence step PATCH', 'PATCH', '/sequences/templates/5/steps/1', (c) => ({ action_config: c }), stepCfg, STAFF, /^action_config\.function_name is required/],
  ['scheduled job POST', 'POST', '/scheduled-jobs', (c) => ({ type: 'one_time', job_type: 'internal_function', delay: '2h', ...c }), stepCfg, STAFF, /^function_name is required \(non-empty string\)$/],
  ['scheduled job PATCH', 'PATCH', '/scheduled-jobs/9', (c) => ({ data: { type: 'internal_function', ...c } }), stepCfg, STAFF, /^internal_function job: function_name is required \(non-empty string\)$/],
  ['trigger rule POST', 'POST', '/api/triggers/rules', (c) => rule([action(c)]), mapCfg, STAFF, /^actions\[0\]: function_name must be text/],
  ['trigger rule PUT', 'PUT', '/api/triggers/rules/4', (c) => ({ actions: [action(c)] }), mapCfg, STAFF, /^actions\[0\]: function_name must be text/],
  ...['email', 'phone'].flatMap((k) => [
    [`${k} ingest rule POST`, 'POST', `/api/${k}-ingest/rules`, (c) => rule([action(c)]), mapCfg, STAFF, /non-empty string required/],
    [`${k} ingest action POST`, 'POST', `/api/${k}-ingest/rules/4/actions`, (c) => action(c), mapCfg, STAFF, /non-empty string required/],
    [`${k} ingest action PUT`, 'PUT', `/api/${k}-ingest/rule-actions/11`, (c) => ({ config: c }), mapCfg, STAFF, /non-empty string required/],
  ]),
  ['hook POST, inline target', 'POST', '/api/hooks', (c) => ({ name: 'h', targets: [target(c)] }), mapCfg, AUTOMATIONS_KEY, /^targets\[0\]: config\.function_name must be text/],
  ['hook target POST', 'POST', '/api/hooks/3/targets', (c) => target(c), mapCfg, AUTOMATIONS_KEY, /^config\.function_name must be text/],
  ['hook target PUT', 'PUT', '/api/hooks/targets/8', (c) => target(c), mapCfg, AUTOMATIONS_KEY, /^config\.function_name must be text/],
  ['hook target PUT, no target_type', 'PUT', '/api/hooks/targets/8', (c) => ({ config: c }), mapCfg, AUTOMATIONS_KEY, /^config\.function_name must be text/],
];
const words = (j) => [j.error, j.message, ...(j.errors || []).map((e) => e.message), ...(j.details || []).map((e) => e.message)].filter((x) => typeof x === 'string');

describe.each(WRITERS)('%s', (_n, method, url, wrap, cfg, who, refusal) => {
  test('a function_name that is not text → 400 in its words, for any caller, nothing written', async () => {
    for (const w of [who, ADMIN]) for (const name of [['send_email'], [['send_email']], { a: 1 }, OBJ, 7, true]) {
      const r = await call(method, url, w, wrap(cfg(name, false)));
      expect([name, r.status]).toEqual([name, 400]);
      expect(words(r.json)).toEqual(expect.arrayContaining([expect.stringMatching(refusal)]));
    }
    expect(writes).toEqual([]);
  });
  test('the same with promotional: the capability or the 400, and nothing written; the plain name with campaigns.bulk is stored as before', async () => {
    for (const name of [['send_email'], 'send_email', '{{f}}']) {
      const r = await call(method, url, who, wrap(cfg(name, true)));
      // the job and hook writers ask for text before they ask the gate
      expect([name, r.status]).toEqual([name, Array.isArray(name) && /job|hook/.test(_n) ? 400 : 403]);
      expect(writes).toEqual([]);
    }
    expect((await call(method, url, ADMIN, wrap(cfg(['send_email'], true)))).status).toBe(400);
    expect(writes).toEqual([]);
    const ok = await call(method, url, ADMIN, wrap(cfg('send_email', true)));
    expect([ok.status < 300, writes.length > 0]).toEqual([true, true]);
  });
  test('an operational send_email by a caller without campaigns.bulk is stored as before', async () => {
    const ok = await call(method, url, who, wrap(cfg('send_email', false)));
    expect([ok.json, ok.status < 300, writes.length > 0]).toEqual([ok.json, true, true]);
  });
  if (cfg === mapCfg) {
    test('a mapping under an own __proto__ key → 403, nothing written', async () => {
      const raw = JSON.stringify(wrap({ function_name: 'send_email', params_mapping: { zz: { promotional: true } } })).replace('"zz"', '"__proto__"');
      expect(raw).toContain('"__proto__"');
      expect((await call(method, url, who, raw)).status).toBe(403);
      expect(writes).toEqual([]);
    });
  }
});

describe('a stored shape no gate had read', () => {
  const PATCH = (who, body) => call('PATCH', '/workflows/5/steps/1', who, body);
  test('workflow step PATCH: a config sent as JSON text (the engine parses it) → 400, as POST and PUT answer', async () => {
    for (const config of [JSON.stringify(stepCfg('send_email', true)), 'x', null, 0]) for (const who of [STAFF, ADMIN]) {
      expect([config, await PATCH(who, { config })]).toEqual([config, { status: 400, json: { error: 'config object is required' } }]);
    }
    expect(seen).toEqual([]);
  });
  test('workflow step PATCH: another spelling of a type the ENUM takes → 400: a standard code step stays automations.manage\'s', async () => {
    const code = { code: 'return 1;' };
    for (const type of ['Custom_Code', 'CUSTOM_CODE', 'custom_code ', ['custom_code'], 'Internal_Function', '', null]) expect([type, await PATCH(STAFF, { type, config: code })]).toEqual([type, { status: 400, json: { error: 'Invalid step type' } }]);
    expect(seen).toEqual([]);
    expect((await PATCH(STAFF, { type: 'custom_code', config: code })).status).toBe(403);
    expect(writes).toEqual([]);
    expect((await PATCH(ADMIN, { type: 'custom_code', config: code })).status).toBe(200);
    expect((await PATCH(STAFF, { label: 'only a label' })).status).toBe(200);
  });
  test('scheduled job PATCH: a held call → 400 (every engine type: tests/scheduledJobs.engineData.test.js)', async () => {
    expect(await call('PATCH', '/scheduled-jobs/9', STAFF, { data: { type: 'held_call', function_name: 'send_email', params: MAIL } })).toEqual({ status: 400, json: { error: 'data.type must be webhook, internal_function or custom_code' } });
    expect(writes).toEqual([]);
  });
  test('hook target PUT: a config sent as JSON text (parsed at delivery) → 400', async () => {
    for (const body of [{ config: JSON.stringify(mapCfg('send_email', true)) }, { target_type: 'internal_function', config: '{}' }]) {
      expect(await call('PUT', '/api/hooks/targets/8', AUTOMATIONS_KEY, body)).toEqual({ status: 400, json: { status: 'error', message: 'config must be a JSON object' } });
    }
    expect(writes).toEqual([]);
  });
  test('hook target PUT: a stored list for a name is judged when the type or config is written, not when a label is', async () => {
    hookTarget = { target_type: 'workflow', config: JSON.stringify(mapCfg(['send_email'], true)) };
    expect((await call('PUT', '/api/hooks/targets/8', AUTOMATIONS_KEY, { target_type: 'internal_function' })).status).toBe(400);
    expect(writes).toEqual([]);
    hookTarget = { target_type: 'internal_function', config: mapCfg(['noop'], false) };
    expect((await call('PUT', '/api/hooks/targets/8', AUTOMATIONS_KEY, { name: 'new' })).status).toBe(200);
    expect(writes).toHaveLength(1);
  });
});
