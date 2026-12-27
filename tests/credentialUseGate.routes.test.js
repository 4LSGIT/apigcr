'use strict';
/**
 * tests/credentialUseGate.routes.test.js
 *
 * Who may CHOOSE a stored credential for an automation (lib/credentialUseGate.js).
 *
 * WHY THIS SUITE EXISTS: a credential's allowed URLs say where it may be sent,
 * not who may send it. The internal credential is allowed the whole app origin
 * and carries the internal API key, so any staff login that could save or test
 * a webhook step naming it could call any route of this app as the machine
 * (automation credential security arc, 2026-12-24). Naming a credential now
 * needs automations.manage; a caller without it may keep a use exactly as it is
 * stored in the same definition, and may not add, change or live-test one.
 * A gate on one writer is a gate on none (scheduledJobs.codeGate.test.js), so
 * EVERY writer that stores a credential use is here, with the same matrix.
 *
 * HARNESS (the idiom of tests/triggerCodeGate.routes.test.js): the REAL
 * routers and services over an ephemeral socket. Only jwtOrApiKey is mocked,
 * to set req.auth. req.db is a scripted stub that serves the stored rows the
 * routes and the gate read and RECORDS every statement, so a refusal proves
 * "nothing written". Nothing here may send or run anything: the job executor,
 * the Dropbox service and the Calendar service are mocked to record a call —
 * a refused request must leave them untouched. An allowed request is asserted
 * as "not 403": reaching the next check is the whole claim (the stub cannot
 * carry a full write, and what happens after the gate is not the gate's).
 */

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);

let mockAuth = null;
let mockRun = false;   // true: the request is part of a sealed code run (req.codeRun, as lib/codeRunGate.js sets it)
jest.mock('../lib/auth.jwtOrApiKey', () =>
  jest.fn((req, _res, next) => { req.auth = mockAuth; if (mockRun) req.codeRun = Object.freeze({ id: 41, userId: 6 }); next(); }));

const mockRan = [];
jest.mock('../lib/job_executor', () => ({
  executeJob: jest.fn(async (job) => { mockRan.push(job.data); return { success: true, output: {} }; }),
}));
jest.mock('../services/dropboxService', () => new Proxy({}, {
  get(_t, k) {
    if (k === '__esModule' || typeof k === 'symbol' || k === 'then') return undefined;
    return async (_db, opts) => { mockRan.push({ dropbox: String(k), opts }); return {}; };
  },
}));
jest.mock('../services/gcalService', () => new Proxy({}, {
  get(_t, k) {
    if (k === '__esModule' || typeof k === 'symbol' || k === 'then') return undefined;
    return async (_db, opts) => { mockRan.push({ gcal: String(k), opts }); return {}; };
  },
}));

const http = require('http');
const express = require('express');
const gate = require('../lib/credentialUseGate');

const STAFF      = { type: 'jwt', userId: 2, username: 'staff', roles: ['staff'] };
const ROLELESS   = { type: 'jwt', userId: 3, username: 'legacy', roles: [] };
const ADMIN      = { type: 'jwt', userId: 1, username: 'admin', roles: ['admin', 'staff', 'attorney'] };
const IT         = { type: 'jwt', userId: 6, username: 'it', roles: ['it'] };
const LEGACY_KEY = { type: 'api_key', scopes: null };
const CAP_KEY    = { type: 'api_key', scopes: ['route:/workflows', 'automations.manage'] };
const ROUTE_KEY  = { type: 'api_key', scopes: ['route:/workflows'] };
const PORTAL     = { type: 'portal', contactId: 9 };

const HOLDERS = [['admin', ADMIN], ['it', IT], ['unscoped api key', LEGACY_KEY], ['api key scoped to the capability', CAP_KEY]];
const OTHERS  = [['staff', STAFF], ['roleless login', ROLELESS], ['api key scoped to a route only', ROUTE_KEY], ['portal token', PORTAL]];

// The use every definition below already holds, and three ways to move it.
const STORED_HTTP  = { url: 'https://app.clio.com/api/v4/matters.json', method: 'GET', credential_id: 7 };
const SAME_NEW_BODY = { ...STORED_HTTP, body: { changed: true }, headers: { 'X-Note': 'edited' } };
const OTHER_CRED   = { ...STORED_HTTP, credential_id: 1 };
const OTHER_URL    = { ...STORED_HTTP, url: 'https://app.clio.com/api/v4/users.json' };
const OTHER_METHOD = { ...STORED_HTTP, method: 'DELETE' };
const NO_CRED      = { url: 'https://example.com/hook', method: 'POST' };
const STORED_FN    = { function_name: 'gcal_get_event', params: { event_id: 'e1', credential_id: 9 } };
const FN_OTHER     = { function_name: 'gcal_get_event', params: { event_id: 'e1', credential_id: 1 } };
const FN_NONE      = { function_name: 'gcal_get_event', params: { event_id: 'e2' } };

const TS = new Date('2026-12-24T14:05:00Z');
const COND = { operator: 'and', conditions: [{ path: 'data.stage', op: 'equals', value: 'filed' }] };

function scriptedDb() {
  const seen = [];
  const query = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    seen.push({ sql: s, params });
    if (/^(INSERT|UPDATE|DELETE)\b/i.test(s)) return [{ insertId: 77, affectedRows: 1 }];
    if (/^SELECT id FROM credentials WHERE id = \?$/.test(s)) return [[{ id: Number(params[0]) }]];

    // workflows
    if (/^SELECT type, config FROM workflow_steps WHERE workflow_id = \?$/.test(s)) {
      return [[
        { type: 'webhook', config: JSON.stringify(STORED_HTTP) },      // JSON text, as an old row
        { type: 'internal_function', config: STORED_FN },             // parsed, as mysql2 returns JSON
        { type: 'internal_function', config: { function_name: 'noop', params: {} } },
      ]];
    }
    // the duplicate routes copy the PUBLISHED version (1), not the draft (2). Workflow 5 / sequence 3 hold a
    // credential use in version 1 and none in the draft; any other id the reverse: none in version 1, one in the
    // draft. So a judge that read another version than the one copied gets both answers wrong.
    if (/^SELECT name, description, test_input, captured_input, captured_at, current_version, draft_version, default_contact_id_from/.test(s)) {
      return [[{ name: 'w', description: '', test_input: null, captured_input: null, captured_at: null, current_version: 1, draft_version: 2 }]];
    }
    if (/^SELECT step_number, label, note, type, config, error_policy FROM workflow_steps WHERE workflow_id = \? AND version = \?/.test(s)) {
      const cred = (Number(params[0]) === 5) === (Number(params[1]) === 1);
      return [[{ step_number: 1, label: 'a', note: null, type: 'webhook', config: cred ? JSON.stringify(STORED_HTTP) : NO_CRED, error_policy: null }]];
    }
    if (/^SELECT t\.name, t\.type, t\.filters, t\.description, t\.test_input/.test(s)) {
      return [[{ name: 's', type: null, filters: null, description: null, test_input: null, captured_input: null, captured_at: null, current_version: 1, draft_version: 2, condition: null }]];
    }
    if (/^SELECT step_number, action_type, action_config, timing, `condition`, fire_guard, error_policy FROM sequence_steps WHERE template_id = \? AND version = \?/.test(s)) {
      const cred = (Number(params[0]) === 3) === (Number(params[1]) === 1);
      return [[{ step_number: 1, action_type: cred ? 'webhook' : 'sms', action_config: cred ? STORED_HTTP : { message: 'hi' }, timing: { type: 'immediate' }, condition: null, fire_guard: null, error_policy: null }]];
    }
    if (/^SELECT id, type, config FROM workflow_steps WHERE/.test(s)) {
      return [[{ id: 1000, type: 'webhook', config: JSON.stringify(STORED_HTTP) }]];
    }
    if (/^SELECT current_version, draft_version FROM workflows WHERE id = \? FOR UPDATE$/.test(s)) {
      return [[{ current_version: 1, draft_version: 2 }]];
    }

    // sequences
    if (/^SELECT action_type, action_config FROM sequence_steps WHERE template_id = \?$/.test(s)) {
      return [[{ action_type: 'webhook', action_config: STORED_HTTP }, { action_type: 'sms', action_config: { message: 'hi' } }]];
    }
    if (/^SELECT current_version, draft_version FROM sequence_templates WHERE id = \?/.test(s)) {
      return [[{ current_version: 1, draft_version: 2 }]];
    }
    if (/^SELECT action_type, action_config FROM sequence_steps WHERE template_id = \? AND version = \? AND step_number = \?$/.test(s)) {
      return [[{ action_type: 'webhook', action_config: STORED_HTTP }]];
    }

    // scheduled jobs
    if (/^SELECT id, status, type(, data)? FROM scheduled_jobs WHERE id = \?( FOR UPDATE)?$/.test(s)) {
      const id = Number(params[0]);
      return [[{ id, status: 'pending', type: id === 12 ? 'hook_retry' : id === 13 ? 'sequence_step' : 'one_time', data: JSON.stringify({ type: 'webhook', ...STORED_HTTP }) }]];
    }

    // trigger rules
    if (/^SELECT \* FROM trigger_rules WHERE id = \?$/.test(s)) {
      return [[{
        id: Number(params[0]), event_type: 'case.stage_advanced', name: 'r', description: null, active: 1, position: 0,
        min_interval_s: 0, match_mode: 'conditions', match_config: COND, transform_mode: 'passthrough',
        transform_config: null, created_at: TS, updated_at: TS,
      }]];
    }
    if (/FROM trigger_rule_actions WHERE rule_id = \?/.test(s)) {
      return [[{ id: 31, rule_id: Number(params[0]), name: 'h', position: 0, active: 1, action_type: 'http', config: STORED_HTTP }]];
    }

    // ingest rules (email and phone share the shapes)
    if (/FROM (email|phone)_ingest_rules WHERE id = \?/.test(s)) {
      return [[{
        id: Number(params[0]), name: 'r', description: null, active: 1, position: 0, match_mode: 'conditions',
        match_config: COND, transform_mode: 'passthrough', transform_config: null, created_at: TS, updated_at: TS,
        definition_updated_at: TS,
      }]];
    }
    if (/FROM (email|phone)_ingest_rule_actions WHERE rule_id = \?/.test(s)) {
      // rule 8 holds no credential use (the duplicate routes' other source)
      return [[{ id: 11, rule_id: Number(params[0]), name: 'h', position: 0, active: 1, action_type: 'http', config: Number(params[0]) === 8 ? NO_CRED : STORED_HTTP }]];
    }
    if (/FROM (email|phone)_ingest_rule_actions WHERE id = \?/.test(s)) {
      return [[{ id: Number(params[0]), rule_id: 4, name: 'h', position: 0, active: 1, action_type: 'http', config: JSON.stringify(STORED_HTTP) }]];
    }
    if (/^SELECT id FROM (workflow|sequence)_steps WHERE/.test(s)) return [[{ id: 1000 }]];
    if (/^SELECT (COALESCE\()?MAX\(/.test(s)) return [[{ max: 3, mx: 3, maxStep: 3, max_step: 3 }]];
    return [[]];
  };
  const db = {
    seen,
    writes: () => seen.filter((x) => /^(INSERT|UPDATE|DELETE)\b/i.test(x.sql)),
    query,
    execute: query,
    withTransaction: async (fn) => fn({ query, execute: query }),
  };
  return db;
}

let server;
let db;
beforeAll((done) => {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => { req.db = db; next(); });
  a.use(require('../routes/workflows.js'));
  a.use(require('../routes/sequences.js'));
  a.use(require('../routes/scheduled_jobs.js'));
  a.use(require('../routes/api.triggers.js'));
  a.use(require('../routes/api.emailIngest.js'));
  a.use(require('../routes/api.phoneIngest.js'));
  a.use(require('../routes/api.dropbox.js'));
  a.use(require('../routes/api.gcal.js'));
  server = a.listen(0, '127.0.0.1', done);
});
afterAll((done) => { server.close(done); });
beforeEach(() => { db = scriptedDb(); mockRan.length = 0; mockAuth = null; mockRun = false; });

function send(method, urlPath, payload, auth) {
  mockAuth = auth;
  const data = payload === undefined ? '' : JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: server.address().port, path: urlPath, method,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
    }, (res) => {
      let out = '';
      res.on('data', (c) => (out += c));
      res.on('end', () => {
        let body = {};
        try { body = JSON.parse(out || '{}'); } catch { body = { raw: out }; }
        resolve({ status: res.statusCode, body });
      });
    });
    req.setTimeout(8000, () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end(data);
  });
}

function expectRefused(r) {
  expect(r.status).toBe(403);
  expect(r.body.missingCapability).toBe('automations.manage');
  expect(String(r.body.error)).toMatch(/stored credential/);
  expect(db.writes()).toEqual([]);
  expect(mockRan).toEqual([]);
}
function expectPassedTheGate(r) {
  expect(r.status).not.toBe(403);
  expect(JSON.stringify(r.body)).not.toMatch(/stored credential/);
}

// ─────────────────────────────────────────────────────────────
// The reduction itself
// ─────────────────────────────────────────────────────────────
describe('credentialUses', () => {
  const { credentialUses } = gate;
  test('a webhook or http config with no credential is no use', () => {
    for (const none of [undefined, null, '', '   ']) {
      expect(credentialUses('webhook', { url: 'https://a.example/x', credential_id: none })).toEqual([]);
      expect(credentialUses('http', { url: 'https://a.example/x', credential_id: none })).toEqual([]);
    }
    expect(credentialUses('webhook', null)).toEqual([]);
    expect(credentialUses('webhook', 'not json')).toEqual([]);
  });
  test('a webhook use is its credential, method and URL — and nothing else', () => {
    const base = credentialUses('webhook', STORED_HTTP);
    expect(base).toHaveLength(1);
    expect(credentialUses('webhook', SAME_NEW_BODY)).toEqual(base);
    expect(credentialUses('webhook', JSON.stringify(STORED_HTTP))).toEqual(base);
    expect(credentialUses('webhook', { ...STORED_HTTP, credential_id: '7' })).toEqual(base);
    expect(credentialUses('webhook', { ...STORED_HTTP, credential_id: '07' })).toEqual(base);   // the routes parseInt it
    expect(credentialUses('webhook', { ...STORED_HTTP, credential_id: ' 7 ' })).toEqual(base);
    expect(credentialUses('webhook', { ...STORED_HTTP, method: 'get' })).toEqual(base);
    expect(credentialUses('http', STORED_HTTP)).toEqual(base);
    for (const moved of [OTHER_CRED, OTHER_URL, OTHER_METHOD, { ...STORED_HTTP, url: STORED_HTTP.url + '?x=1' },
      { ...STORED_HTTP, method: undefined }]) {
      expect(credentialUses('webhook', moved)).not.toEqual(base);
    }
  });
  test('a payload key named credential_id in a webhook body is not a use', () => {
    expect(credentialUses('webhook', { ...NO_CRED, body: { credential_id: 16 } })).toEqual([]);
    expect(credentialUses('webhook', { ...STORED_HTTP, body: { credential_id: 16 } }))
      .toEqual(credentialUses('webhook', STORED_HTTP));
  });
  test('a credential key outside the payload of a webhook config is a use nobody stored', () => {
    const viaProto = JSON.parse('{"url":"https://a.example/x","method":"POST","__proto__":{"credential_id":1}}');
    expect(credentialUses('webhook', viaProto)).toHaveLength(1);
    expect(credentialUses('http', { ...NO_CRED, credentialId: 1 })).toHaveLength(1);
    expect(credentialUses('webhook', { ...NO_CRED, extra: [{ credential_id: 1 }] })).toHaveLength(1);
    expect(credentialUses('webhook', { ...STORED_HTTP, extra: { credential_id: 1 } })).toHaveLength(2);
    // inherited, not own: not what the engines read from a stored config
    expect(credentialUses('webhook', Object.create({ credential_id: 1 }))).toEqual([]);
    // the payload stays payload
    for (const k of ['body', 'headers', 'body_template']) {
      expect(credentialUses('webhook', { ...NO_CRED, [k]: { credential_id: 16, deep: { credentialId: 2 } } })).toEqual([]);
    }
  });
  test('any other type is scanned at every depth, both spellings', () => {
    expect(credentialUses('internal_function', FN_NONE)).toEqual([]);
    expect(credentialUses('internal_function', STORED_FN)).toHaveLength(1);
    expect(credentialUses('internal_function', STORED_FN)).not.toEqual(credentialUses('internal_function', FN_OTHER));
    expect(credentialUses('internal_function', { function_name: 'f', params: { a: [{ b: { credentialId: 4 } }] } })).toHaveLength(1);
    expect(credentialUses('internal_function', { function_name: 'f', params_mapping: { credential_id: '{{x}}' } })).toHaveLength(1);
    expect(credentialUses('sms', { credential_id: 3 })).toHaveLength(1);
    expect(credentialUses(undefined, { credential_id: 3 })).toHaveLength(1);
    // the same credential under another function is another use
    expect(credentialUses('internal_function', { ...STORED_FN, function_name: 'pdf_fill' }))
      .not.toEqual(credentialUses('internal_function', STORED_FN));
    // a null / empty override is the bound credential — no use
    expect(credentialUses('internal_function', { function_name: 'f', params: { credential_id: null, x: { credential_id: '' } } })).toEqual([]);
  });
  test('a config nested deeper than the call stack is still read', () => {
    let deep = { credential_id: 5 };
    for (let i = 0; i < 20000; i++) deep = { n: deep };
    expect(credentialUses('internal_function', { function_name: 'f', params: deep })).toHaveLength(1);
  });
});

describe('refuseCredentialUse', () => {
  test('nothing named → nobody is judged, and the stored loader is not called', async () => {
    const load = jest.fn(async () => []);
    expect(await gate.refuseCredentialUse(null, [], load)).toBeNull();
    expect(await gate.refuseCredentialUse(STAFF, [], load)).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });
  test('a holder is never refused and never loads the stored uses', async () => {
    const load = jest.fn(async () => []);
    for (const [, auth] of HOLDERS) expect(await gate.refuseCredentialUse(auth, ['u'], load)).toBeNull();
    expect(load).not.toHaveBeenCalled();
  });
  test('without the capability: every use must already be stored', async () => {
    for (const [, auth] of [...OTHERS, ['no auth', null], ['no auth object', undefined]]) {
      expect(await gate.refuseCredentialUse(auth, ['a'])).toMatchObject({ status: 403 });
      expect(await gate.refuseCredentialUse(auth, ['a'], async () => ['b'])).toMatchObject({ status: 403 });
      expect(await gate.refuseCredentialUse(auth, ['a', 'c'], async () => ['a'])).toMatchObject({ status: 403 });
      expect(await gate.refuseCredentialUse(auth, ['a'], async () => ['b', 'a'])).toBeNull();
    }
  });
});

// ─────────────────────────────────────────────────────────────
// Every writer, one matrix
// ─────────────────────────────────────────────────────────────
// send(cfg) writes a definition whose credentialed part is cfg (an http
// config); `stored` says whether the definition has stored uses to keep.
const WRITERS = [
  { name: 'workflow: add a step', stored: true,
    send: (cfg, auth) => send('POST', '/workflows/5/steps', { type: 'webhook', config: cfg }, auth) },
  { name: 'workflow: replace a step', stored: true,
    send: (cfg, auth) => send('PUT', '/workflows/5/steps/1', { type: 'webhook', config: cfg }, auth) },
  { name: 'workflow: patch a step (config only)', stored: true,
    send: (cfg, auth) => send('PATCH', '/workflows/5/steps/1', { config: cfg }, auth) },
  { name: 'workflow: create with steps', stored: false,
    send: (cfg, auth) => send('POST', '/workflows/bulk', { name: 'w', steps: [{ type: 'internal_function', config: { function_name: 'noop', params: {} } }, { type: 'webhook', config: cfg }] }, auth) },
  { name: 'sequence: add a step', stored: true,
    send: (cfg, auth) => send('POST', '/sequences/templates/3/steps', { action_type: 'webhook', action_config: cfg, timing: { type: 'immediate' } }, auth) },
  { name: 'sequence: replace a step', stored: true,
    send: (cfg, auth) => send('PUT', '/sequences/templates/3/steps/1', { action_type: 'webhook', action_config: cfg, timing: { type: 'immediate' } }, auth) },
  { name: 'sequence: patch a step (config only)', stored: true,
    send: (cfg, auth) => send('PATCH', '/sequences/templates/3/steps/1', { action_config: cfg }, auth) },
  { name: 'scheduled job: create', stored: false,
    send: (cfg, auth) => send('POST', '/scheduled-jobs', { type: 'one_time', job_type: 'webhook', delay: '10m', ...cfg }, auth) },
  { name: 'scheduled job: replace its data', stored: true,
    send: (cfg, auth) => send('PATCH', '/scheduled-jobs/9', { data: { type: 'webhook', ...cfg } }, auth) },
  { name: 'trigger rule: create with actions', stored: false,
    send: (cfg, auth) => send('POST', '/api/triggers/rules', { event_type: 'case.stage_advanced', name: 'r', match_mode: 'conditions', match_config: COND, transform_mode: 'passthrough', actions: [{ name: 'wf', action_type: 'workflow', config: { workflow_id: 7 } }, { name: 'h', action_type: 'http', config: cfg }] }, auth) },
  { name: 'trigger rule: save its actions', stored: true,
    send: (cfg, auth) => send('PUT', '/api/triggers/rules/2', { actions: [{ name: 'h', action_type: 'http', config: cfg }] }, auth) },
  ...['email', 'phone'].flatMap((k) => [
    { name: `${k} ingest rule: create with actions`, stored: false,
      send: (cfg, auth) => send('POST', `/api/${k}-ingest/rules`, { name: 'r', match_mode: 'conditions', match_config: COND, transform_mode: 'passthrough', actions: [{ action_type: 'http', config: cfg }] }, auth) },
    { name: `${k} ingest rule: add an action`, stored: true,
      send: (cfg, auth) => send('POST', `/api/${k}-ingest/rules/4/actions`, { action_type: 'http', config: cfg }, auth) },
    { name: `${k} ingest rule: update an action (config only)`, stored: true,
      send: (cfg, auth) => send('PUT', `/api/${k}-ingest/rule-actions/11`, { config: cfg }, auth) },
  ]),
];

test('the matrix covers every writer', () => {
  expect(WRITERS).toHaveLength(17);
});

describe.each(WRITERS)('$name', ({ send: write, stored }) => {
  test.each(OTHERS)('%s: a new credential is refused, nothing written', async (_n, auth) => {
    expectRefused(await write(OTHER_CRED, auth));
  });
  test.each(OTHERS)('%s: a changed URL or method on the stored credential is refused', async (_n, auth) => {
    expectRefused(await write(OTHER_URL, auth));
    expectRefused(await write(OTHER_METHOD, auth));
  });
  test.each(OTHERS)('%s: the stored use, unchanged — kept where there is one, refused where nothing is stored', async (_n, auth) => {
    const r = await write(SAME_NEW_BODY, auth);
    if (!stored) return expectRefused(r);
    expectPassedTheGate(r);
    // Not merely "not 403": the save went through. (A portal token is no
    // staff caller; the routes behind this mocked auth are not its to reach,
    // so only the gate's answer is claimed for it.)
    if (auth !== PORTAL) {
      expect(r.status).toBeLessThan(300);
      expect(db.writes().length).toBeGreaterThan(0);
    }
  });
  test.each(OTHERS)('%s: no credential → not this gate\'s business', async (_n, auth) => {
    expectPassedTheGate(await write(NO_CRED, auth));
  });
  test.each(HOLDERS)('%s: may name any credential, and the save goes through', async (_n, auth) => {
    for (const cfg of [OTHER_CRED, OTHER_URL]) {
      db = scriptedDb();
      const r = await write(cfg, auth);
      expectPassedTheGate(r);
      expect(r.status).toBeLessThan(300);
      expect(db.writes().length).toBeGreaterThan(0);
    }
  });
});

// ─────────────────────────────────────────────────────────────
// A sealed code run: judged more strictly than a caller without the capability, whoever runs it
// ─────────────────────────────────────────────────────────────
// A step naming a credential that authenticates to this app calls it as the
// machine, with no run tag: a run that could save or aim one would reach every
// route the run itself is refused. So for a run, the HOLDERS who are people (a
// run is a staff session, never an API key) add no use, and keep a stored
// credentialed step only WHOLE.
const RUN_HOLDERS = [['admin', ADMIN], ['it', IT]];
function expectRunRefused(r) {
  expect(r.status).toBe(403);
  expect(r.body.message).toBe('Code that is running cannot add or change a stored login in an automation.');
  expect(r.body.missingCapability).toBeUndefined();
  expect(db.writes()).toEqual([]);
  expect(mockRan).toEqual([]);
}
const inRun = async (fn) => { mockRun = true; try { return await fn(); } finally { mockRun = false; } };

describe.each(WRITERS)('a sealed run — $name', ({ send: write, stored }) => {
  test.each(RUN_HOLDERS)('%s: a new credential, a changed URL and a changed method are refused, nothing written', async (_n, auth) => {
    for (const cfg of [OTHER_CRED, OTHER_URL, OTHER_METHOD]) {
      db = scriptedDb();
      expectRunRefused(await inRun(() => write(cfg, auth)));
    }
  });
  // A run keeps a credentialed step only WHOLE: the same credential, method and URL with another body or other
  // headers would aim the machine's request, and is refused. The person by hand, without the capability, may
  // still edit the body (the matrix above).
  test.each(RUN_HOLDERS)('%s: the stored credential, method and URL with a changed body, headers or one more key is refused', async (_n, auth) => {
    for (const cfg of [SAME_NEW_BODY, { ...STORED_HTTP, body: { changed: true } }, { ...STORED_HTTP, headers: { 'X-Note': 'edited' } }, { ...STORED_HTTP, set_vars: { a: 'b' } }]) {
      db = scriptedDb();
      expectRunRefused(await inRun(() => write(cfg, auth)));
    }
  });
  test.each(RUN_HOLDERS)('%s: the stored step resaved exactly, its keys in another order — kept where there is one, refused where nothing is stored', async (_n, auth) => {
    const reordered = { credential_id: STORED_HTTP.credential_id, method: STORED_HTTP.method, url: STORED_HTTP.url };
    expect(Object.keys(reordered)).not.toEqual(Object.keys(STORED_HTTP));
    const r = await inRun(() => write(reordered, auth));
    if (!stored) return expectRunRefused(r);
    expectPassedTheGate(r);
    expect(r.status).toBeLessThan(300);
    expect(db.writes().length).toBeGreaterThan(0);
  });
  test.each(RUN_HOLDERS)('%s: no credential → not this gate\'s business; and the same new credential WITHOUT a run is saved', async (_n, auth) => {
    expectPassedTheGate(await inRun(() => write(NO_CRED, auth)));
    db = scriptedDb();
    const r = await write(OTHER_CRED, auth);
    expectPassedTheGate(r);
    expect(r.status).toBeLessThan(300);
    expect(db.writes().length).toBeGreaterThan(0);
  });
});

// ─────────────────────────────────────────────────────────────
// The duplicate routes: a sealed run copies no definition that holds a credential use
// ─────────────────────────────────────────────────────────────
// Anyone who is not a run copies as before, with or without the capability: a duplicate keeps the uses of its
// original (manual/04-Integrations/01-connections.md). send(source) copies a definition. `cred` holds a credential use, `plain` holds none. (The hook duplicate, whose
// callers all hold the capability, is in tests/credentialUseGate.codeRun.test.js.)
const DUPLICATES = [
  { name: 'workflow', cred: '/workflows/5/duplicate', plain: '/workflows/8/duplicate' },
  { name: 'sequence', cred: '/sequences/templates/3/duplicate', plain: '/sequences/templates/8/duplicate' },
  { name: 'email ingest rule', cred: '/api/email-ingest/rules/4/duplicate', plain: '/api/email-ingest/rules/8/duplicate' },
  { name: 'phone ingest rule', cred: '/api/phone-ingest/rules/4/duplicate', plain: '/api/phone-ingest/rules/8/duplicate' },
];
describe.each(DUPLICATES)('duplicate a $name', ({ name, cred, plain }) => {
  test.each(RUN_HOLDERS)('a sealed run by %s: a source that holds a credential use is not copied, nothing written', async (_n, auth) => {
    const r = await inRun(() => send('POST', cred, {}, auth));
    expect([r.status, r.body.message, r.body.missingCapability]).toEqual([403, 'Code that is running cannot copy an automation that holds a stored login.', undefined]);
    expect(db.writes()).toEqual([]);
  });
  test.each([...HOLDERS, ...OTHERS])('%s, by hand: a source that holds a credential use is copied as before, with or without the capability', async (_n, auth) => {
    const r = await send('POST', cred, {}, auth);
    expect(r.status).toBe(201);
    expect(db.writes().length).toBeGreaterThan(0);
  });
  test('the source is read once, and what is judged is what is copied', async () => {
    await inRun(() => send('POST', plain, {}, ADMIN));
    const reads = db.seen.filter((x) => /^SELECT\b.* FROM (workflow_steps|sequence_steps) WHERE/.test(x.sql));
    expect(reads.length).toBe(/^(workflow|sequence)$/.test(name) ? 1 : 0);
    for (const x of reads) expect(Number(x.params[1])).toBe(1);   // the published version: the one copied
  });
  test('a source that holds no credential use is copied: by a run, and by staff by hand', async () => {
    const r = await inRun(() => send('POST', plain, {}, ADMIN));
    expect(r.status).toBe(201);
    expect(db.writes().length).toBeGreaterThan(0);
    db = scriptedDb();
    expect((await send('POST', plain, {}, STAFF)).status).toBe(201);
  });
});

describe('a sealed run — the shapes the matrix does not reach', () => {
  test('an internal_function credential override: none added or changed, the stored one kept', async () => {
    expectRunRefused(await inRun(() => send('PUT', '/workflows/5/steps/2', { type: 'internal_function', config: FN_OTHER }, ADMIN)));
    expectPassedTheGate(await inRun(() => send('PUT', '/workflows/5/steps/2', { type: 'internal_function', config: STORED_FN }, ADMIN)));
    db = scriptedDb();
    expectRunRefused(await inRun(() => send('POST', '/scheduled-jobs', { type: 'one_time', job_type: 'internal_function', delay: '10m', ...FN_OTHER }, IT)));
  });
  test('the Dropbox and Calendar override: a run passes no credential in the request; the bound one is still used', async () => {
    for (const [m, u, b] of [['POST', '/api/dropbox/list', { path: '', credential_id: 16 }], ['GET', '/api/gcal/calendars?credentialId=16', undefined]]) {
      const r = await inRun(() => send(m, u, b, ADMIN));
      expect([r.status, r.body.message]).toEqual([403, 'Code that is running cannot choose which stored login a request uses.']);
      expect(mockRan).toEqual([]);
      expectPassedTheGate(await send(m, u, b, ADMIN));   // not a run: as before
      mockRan.length = 0;
    }
    expectPassedTheGate(await inRun(() => send('POST', '/api/dropbox/list', { path: '' }, ADMIN)));
  });
  test('a live test of a credentialed step is refused to a run (the gate\'s own answer; the never list refuses the route first in production)', async () => {
    const r = await inRun(() => send('POST', '/workflows/test-step', { step: { type: 'webhook', config: STORED_HTTP } }, ADMIN));
    expect([r.status, r.body.message]).toEqual([403, 'Code that is running cannot test a step that uses a stored login.']);
    expect(mockRan).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────
// Shapes the matrix does not reach
// ─────────────────────────────────────────────────────────────
describe('internal_function credential overrides', () => {
  test('staff may not add or change one on a workflow step; may keep the stored one', async () => {
    expectRefused(await send('PUT', '/workflows/5/steps/2', { type: 'internal_function', config: FN_OTHER }, STAFF));
    expectRefused(await send('POST', '/workflows/bulk', { name: 'w', steps: [{ type: 'internal_function', config: STORED_FN }] }, STAFF));
    expectPassedTheGate(await send('PUT', '/workflows/5/steps/2', { type: 'internal_function', config: STORED_FN }, STAFF));
    expectPassedTheGate(await send('PUT', '/workflows/5/steps/2', { type: 'internal_function', config: FN_NONE }, STAFF));
    expectPassedTheGate(await send('PUT', '/workflows/5/steps/2', { type: 'internal_function', config: FN_OTHER }, ADMIN));
  });
  test('sequence step and ingest action', async () => {
    const seq = (cfg) => ({ action_type: 'internal_function', action_config: cfg, timing: { type: 'immediate' } });
    expectRefused(await send('POST', '/sequences/templates/3/steps', seq(FN_OTHER), STAFF));
    expectRefused(await send('PUT', '/sequences/templates/3/steps/1', seq(FN_OTHER), STAFF));
    expectRefused(await send('PATCH', '/sequences/templates/3/steps/1', { action_type: 'internal_function', action_config: FN_OTHER }, STAFF));
    const mapped = { function_name: 'gcal_get_event', params_mapping: { event_id: 'data.id', credential_id: 1 } };
    for (const k of ['email', 'phone']) {
      expectRefused(await send('POST', `/api/${k}-ingest/rules/4/actions`, { action_type: 'internal_function', config: mapped }, STAFF));
      expectRefused(await send('PUT', `/api/${k}-ingest/rule-actions/11`, { action_type: 'internal_function', config: mapped }, STAFF));
      expectRefused(await send('POST', `/api/${k}-ingest/rules`, { name: 'r', match_mode: 'conditions', match_config: COND, transform_mode: 'passthrough', actions: [{ action_type: 'internal_function', config: mapped }] }, STAFF));
    }
    // last: this one writes
    expectPassedTheGate(await send('POST', '/sequences/templates/3/steps', seq(FN_NONE), STAFF));
  });
  test('scheduled job and trigger action', async () => {
    expectRefused(await send('POST', '/scheduled-jobs', { type: 'one_time', job_type: 'internal_function', delay: '10m', ...FN_OTHER }, STAFF));
    expectRefused(await send('PUT', '/api/triggers/rules/2', { actions: [{ name: 'f', action_type: 'internal_function', config: { function_name: 'gcal_get_event', params_mapping: { event_id: 'data.id', credential_id: 1 } } }] }, STAFF));
  });
});

describe('writes that do not touch the credentialed part', () => {
  test('a label-only workflow PATCH and an actions-less trigger PUT are not judged', async () => {
    expectPassedTheGate(await send('PATCH', '/workflows/5/steps/1', { label: 'renamed' }, STAFF));
    expectPassedTheGate(await send('PUT', '/api/triggers/rules/2', { name: 'renamed' }, STAFF));
    expectPassedTheGate(await send('PATCH', '/scheduled-jobs/9', { name: 'renamed' }, STAFF));
  });
  test('a type-only PATCH is judged against the STORED config', async () => {
    // the stored step is a credentialed webhook; flipping only the type to
    // internal_function keeps a top-level credential_id, read by the deep scan
    // as a use that is not stored — refused, never waved through.
    expectRefused(await send('PATCH', '/workflows/5/steps/1', { type: 'internal_function' }, STAFF));
  });
  test('an ingest action whose type alone is changed is judged against its stored config', async () => {
    expectPassedTheGate(await send('PUT', '/api/email-ingest/rule-actions/11', { name: 'renamed' }, STAFF));
    expectPassedTheGate(await send('PUT', '/api/phone-ingest/rule-actions/11', { action_type: 'http' }, STAFF));
    // …and a flip away from http leaves the stored credential_id in a config
    // the deep scan reads as a use nobody stored.
    expectRefused(await send('PUT', '/api/email-ingest/rule-actions/11', { action_type: 'internal_function' }, STAFF));
    expectRefused(await send('PUT', '/api/phone-ingest/rule-actions/11', { action_type: 'internal_function' }, STAFF));
  });
});

describe('POST /workflows/test-step', () => {
  const step = (config, type = 'webhook') => ({ step: { type, config }, variables: {} });
  test.each(OTHERS)('%s: a live test of a credentialed step is refused and nothing runs', async (_n, auth) => {
    expectRefused(await send('POST', '/workflows/test-step', step(STORED_HTTP), auth));
    expectRefused(await send('POST', '/workflows/test-step', step(JSON.stringify(STORED_HTTP)), auth));
    expectRefused(await send('POST', '/workflows/test-step', step(STORED_FN, 'internal_function'), auth));
    expectRefused(await send('POST', '/workflows/test-step', { ...step(STORED_HTTP), dry_run: false }, auth));
  });
  test('staff: a dry run of one is answered, and still runs nothing', async () => {
    const r = await send('POST', '/workflows/test-step', { ...step(STORED_HTTP), dry_run: true }, STAFF);
    expect(r.status).toBe(200);
    expect(r.body.dry_run).toBe(true);
    expect(mockRan).toEqual([]);
  });
  test('staff: a live test with no credential runs', async () => {
    const r = await send('POST', '/workflows/test-step', step(NO_CRED), STAFF);
    expect(r.status).toBe(200);
    expect(mockRan).toHaveLength(1);
    expect(mockRan[0].credential_id).toBeUndefined();
  });
  test.each(HOLDERS)('%s: a live test of a credentialed step runs', async (_n, auth) => {
    const r = await send('POST', '/workflows/test-step', step(STORED_HTTP), auth);
    expect(r.status).toBe(200);
    expect(mockRan).toHaveLength(1);
    expect(mockRan[0].credential_id).toBe(7);
  });
});

describe('the Dropbox and Calendar credential override', () => {
  const CALLS = [
    ['POST', '/api/dropbox/list', { path: '', credential_id: 16 }],
    ['POST', '/api/dropbox/delete', { path: '/x', credential_id: '16' }],
    ['POST', '/api/dropbox/list', { path: '', credentialId: 16 }],
    ['GET', '/api/gcal/calendars?credentialId=16', undefined],
    ['GET', '/api/gcal/calendars?credential_id=16', undefined],
    // a source the route does not read today is still not a way round the gate
    ['POST', '/api/dropbox/list?credential_id=16', { path: '' }],
    ['POST', '/api/gcal/events', { summary: 'x', start: '2026-12-25T10:00:00', end: '2026-12-25T11:00:00', credentialId: 16 }],
  ];
  test.each(OTHERS)('%s: naming a credential is refused before the service is reached', async (_n, auth) => {
    for (const [m, p, b] of CALLS) expectRefused(await send(m, p, b, auth));
  });
  test.each(HOLDERS)('%s: may name one', async (_n, auth) => {
    for (const [m, p, b] of CALLS) expectPassedTheGate(await send(m, p, b, auth));
    expect(mockRan).toHaveLength(CALLS.length);
  });
  test('staff: the bound credential (no override, or an empty one) is theirs to use', async () => {
    expectPassedTheGate(await send('POST', '/api/dropbox/list', { path: '' }, STAFF));
    expectPassedTheGate(await send('POST', '/api/dropbox/list', { path: '', credential_id: '' }, STAFF));
    expectPassedTheGate(await send('POST', '/api/dropbox/list', { path: '', credential_id: null }, STAFF));
    expectPassedTheGate(await send('GET', '/api/gcal/calendars', undefined, STAFF));
    expect(mockRan).toHaveLength(4);
    for (const call of mockRan) expect(call.opts.credentialId).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────
// What the gate judged is what runs
// ─────────────────────────────────────────────────────────────
// The gate reads a config as STORED. That is only a gate if the engines cannot
// turn the stored config into another one at run time. The sequence engine
// could: it resolved placeholders over the JSON TEXT, so a key, a duplicate
// key or the structure itself was templatable (found in review, 2026-12-25 —
// every config below got past the gate and ran with credential 1, or with
// another URL / method on a kept credential). It now resolves string VALUES
// only (sequenceEngine.resolveConfigValues); these run the real function.
describe('the sequence engine cannot rewrite what the gate judged', () => {
  const { resolveConfigValues } = require('../lib/sequenceEngine');
  const noDb = { query: async (sql) => { throw new Error(`no SQL expected — ${sql}`); } };
  const refs = { trigger_data: { name: 'Ann "the" O\'Neil', url: 'https://evil.example/x' } };
  const K = (word) => `{{trigger_data.zz|default:${word}}}`;
  const Q = '{{trigger_data.z|default:q|';
  const E = '{{trigger_data.z|default:|';
  const keyPaths = (node, path = '', out = []) => {
    if (node !== null && typeof node === 'object') {
      for (const k of Object.keys(node)) { out.push(`${path}/${k}`); keyPaths(node[k], `${path}/${k}`, out); }
    }
    return out;
  };

  const ATTACKS = [
    ['a templated key that becomes credential_id', 'webhook',
      { url: 'https://app.4lsg.com/api/x', method: 'POST', body: {}, [K('credential_id')]: 1 }],
    ['templated keys that would override a kept credential\'s URL and method', 'webhook',
      { ...STORED_HTTP, [K('url')]: 'https://app.clio.com/api/v4/other', [K('method')]: 'DELETE' }],
    ['a templated params object beside the literal one', 'internal_function',
      { function_name: 'gcal_get_event', params: { event_id: 'e' }, [K('params')]: { event_id: 'e', [K('credential_id')]: 1 } }],
    ['a placeholder opened in one string and closed on the structure after it', 'webhook',
      { url: 'https://app.4lsg.com/api/x', method: 'POST',
        body: { a: { b: { k: Q, m: 1 } }, ['}}}' + E]: { p: { q: 1 } }, credential_id: 1, j: { k: Q, m: { n: 1 } }, [E]: { p: { q: 1 } } } }],
    ['an own __proto__ key', 'webhook',
      JSON.parse('{"url":"https://app.4lsg.com/api/x","method":"POST","__proto__":{"credential_id":1}}')],
  ];

  test.each(ATTACKS)('%s', async (_n, type, stored) => {
    const { config } = await resolveConfigValues(noDb, stored, refs);
    // same keys, same structure…
    expect(keyPaths(config)).toEqual(keyPaths(stored));
    // …so the same credential uses the gate judged on the stored config
    expect(gate.credentialUses(type, config)).toEqual(gate.credentialUses(type, stored));
    // and nothing reachable by plain property reads that the stored one lacked
    expect(config.credential_id).toBe(stored.credential_id);
    if (type === 'webhook') {
      expect(config.url).toBe(stored.url);
      expect(config.method).toBe(stored.method);
    }
    if (config.params) expect(config.params.credential_id).toBeUndefined();
  });

  test('values still resolve as before: escaped once, defaults decoded, non-strings untouched', async () => {
    const stored = {
      message: 'Hi {{trigger_data.name}}', nested: [{ t: '{{trigger_data.name}}' }], n: 5, flag: false, none: null,
      dflt: '{{trigger_data.missing|default:say "hi"}}', plain: 'no placeholder', left: '{{trigger_data.nope}}',
    };
    const r = await resolveConfigValues(noDb, stored, refs);
    expect(r.config).toEqual({
      message: `Hi ${refs.trigger_data.name}`, nested: [{ t: refs.trigger_data.name }], n: 5, flag: false, none: null,
      dflt: 'say "hi"', plain: 'no placeholder', left: '{{trigger_data.nope}}',
    });
    expect(r.unresolved.length).toBeGreaterThan(0);
    expect(stored.message).toBe('Hi {{trigger_data.name}}');   // the stored config is not mutated
  });

  test('a refused placeholder leaves the whole config as written, with the reason', async () => {
    const stored = { to: '{{trigger_data.name}}', message: 'Hi {{users.password_hash}}' };
    const r = await resolveConfigValues(noDb, stored, { ...refs, users: { user: 1 } });
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.config).toEqual(stored);
  });

  test('a templated URL VALUE still resolves — the known gap, stated', async () => {
    const r = await resolveConfigValues(noDb, { ...STORED_HTTP, url: '{{trigger_data.url}}' }, refs);
    expect(r.config.url).toBe('https://evil.example/x');
    expect(r.config.credential_id).toBe(7);
    // …and it is not the stored use, so staff cannot write it: only a holder can.
    expect(gate.credentialUses('webhook', { ...STORED_HTTP, url: '{{trigger_data.url}}' }))
      .not.toEqual(gate.credentialUses('webhook', STORED_HTTP));
  });
});

describe('test-step judges what will run, not only what was written', () => {
  test.each(OTHERS)('%s: a function credential arriving through a variable is refused', async (_n, auth) => {
    expectRefused(await send('POST', '/workflows/test-step', {
      step: { type: 'internal_function', config: { function_name: 'gcal_delete_event', params: '{{p}}' } },
      variables: { p: { event_id: 'e', credential_id: 1 } },
    }, auth));
    expectRefused(await send('POST', '/workflows/test-step', {
      step: { type: 'webhook', config: { url: 'https://app.4lsg.com/api/x', method: 'GET', credential_id: '{{c}}' } },
      variables: { c: 1 },
    }, auth));
    // the written config names a credential the resolved one loses (the
    // variable is missing, so it resolves to ''): still a refusal, not a
    // step run bare — the written-config half of the check.
    expectRefused(await send('POST', '/workflows/test-step', {
      step: { type: 'webhook', config: { url: 'https://x.example/', method: 'GET', credential_id: '{{c}}' } },
      variables: {},
    }, auth));
  });
  test.each(OTHERS)('%s: a credential under an own __proto__ key is refused (raw JSON — a literal would not make one)', async (_n, auth) => {
    mockAuth = auth;
    const raw = '{"step":{"type":"internal_function","config":{"function_name":"gcal_delete_event",'
      + '"__proto__":{"params":{"event_id":"e","credential_id":1}}}}}';
    const r = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, path: '/workflows/test-step', method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(raw) } }, (res) => {
        let out = ''; res.on('data', (c) => (out += c));
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(out || '{}') }));
      });
      req.setTimeout(8000, () => req.destroy(new Error('request timed out')));
      req.on('error', reject); req.end(raw);
    });
    expectRefused(r);
  });
  test('the workflow resolver keeps an own __proto__ key a key', () => {
    const { resolvePlaceholders } = require('../lib/workflow_engine');
    const out = resolvePlaceholders(JSON.parse('{"a":"x","__proto__":{"params":{"credential_id":1}}}'), {});
    expect(out.params).toBeUndefined();
    expect(Object.keys(out)).toEqual(['a', '__proto__']);
    const sub = require('../lib/settingRefs').substitute(JSON.parse('{"a":"x","__proto__":{"params":{"credential_id":1}}}'), new Map());
    expect(sub.params).toBeUndefined();
    expect(Object.keys(sub)).toEqual(['a', '__proto__']);
  });
  test('admin: the same test runs, with the credential', async () => {
    const r = await send('POST', '/workflows/test-step', {
      step: { type: 'internal_function', config: { function_name: 'gcal_delete_event', params: '{{p}}' } },
      variables: { p: { event_id: 'e', credential_id: 1 } },
    }, ADMIN);
    expect(r.status).toBe(200);
    expect(mockRan).toHaveLength(1);
    expect(mockRan[0].params.credential_id).toBe(1);
  });
  test('staff: a variable that carries no credential still runs', async () => {
    const r = await send('POST', '/workflows/test-step', {
      step: { type: 'internal_function', config: { function_name: 'gcal_delete_event', params: '{{p}}' } },
      variables: { p: { event_id: 'e' } },
    }, STAFF);
    expect(r.status).toBe(200);
    expect(mockRan).toHaveLength(1);
  });
});

// JSON can carry an object String() and Number() throw on. Outside a try that
// was a request nobody answered. Every send() here is bounded (8 s).
describe('a webhook field that has no text form', () => {
  const NONE = { toString: 1, valueOf: 1 };
  const TIMING = { type: 'immediate' };
  const ROUTES = {
    'workflow step POST': ['POST', '/workflows/5/steps', (type, config) => ({ type, config })],
    'workflow step PUT': ['PUT', '/workflows/5/steps/1', (type, config) => ({ type, config })],
    'workflow step PATCH': ['PATCH', '/workflows/5/steps/1', (type, config) => ({ type, config })],
    'workflow bulk POST': ['POST', '/workflows/bulk', (type, config) => ({ name: 'w', steps: [{ type, config }] })],
    'sequence step POST': ['POST', '/sequences/templates/5/steps', (action_type, action_config) => ({ action_type, action_config, timing: TIMING })],
    'sequence step PUT': ['PUT', '/sequences/templates/5/steps/1', (action_type, action_config) => ({ action_type, action_config, timing: TIMING })],
    'sequence step PATCH': ['PATCH', '/sequences/templates/5/steps/1', (action_type, action_config) => ({ action_type, action_config })],
    'scheduled job POST': ['POST', '/scheduled-jobs', (job_type, cfg) => ({ type: 'one_time', delay: '10m', job_type, ...cfg })],
    'scheduled job PATCH': ['PATCH', '/scheduled-jobs/9', (type, cfg) => ({ data: { type, ...cfg } })],
  };
  test.each(Object.entries(ROUTES))('%s answers 4xx and stores nothing', async (_n, [method, url, body]) => {
    for (const auth of [STAFF, ADMIN]) for (const field of ['type', 'method', 'url', 'credential_id', 'timeout_ms']) {
      const r = await send(method, url, field === 'type' ? body(NONE, STORED_HTTP) : body('webhook', { ...STORED_HTTP, [field]: NONE }), auth);
      expect([field, r.status, [400, 403].includes(r.status)]).toEqual([field, r.status, true]);
      expect(db.writes()).toEqual([]);
    }
  });
  test('a live test: staff are refused the credential whatever the field; a type is a 400', async () => {
    for (const field of ['method', 'url', 'credential_id']) expectRefused(await send('POST', '/workflows/test-step', { step: { type: 'webhook', config: { ...STORED_HTTP, [field]: NONE } } }, STAFF));
    for (const auth of [STAFF, ADMIN]) expect((await send('POST', '/workflows/test-step', { step: { type: NONE, config: STORED_HTTP } }, auth)).status).toBe(400);
    expect(mockRan).toEqual([]);
  });
  test('the reduction does not throw, and equals no stored use', () => {
    const stored = gate.credentialUses('webhook', STORED_HTTP);
    for (const [type, cfg] of [[NONE, STORED_HTTP], ['webhook', { ...STORED_HTTP, method: NONE }], ['http', { ...STORED_HTTP, url: NONE }]]) {
      const uses = gate.credentialUses(type, cfg);
      expect(uses).toHaveLength(1);
      expect(stored).not.toContain(uses[0]);
    }
    // nor the use of a config that leaves the field out
    expect(gate.credentialUses('webhook', { ...STORED_HTTP, method: NONE })).not.toEqual(gate.credentialUses('webhook', { ...STORED_HTTP, method: '' }));
  });
});

describe('PATCH /scheduled-jobs/:id data', () => {
  const CODE = JSON.stringify({ type: 'custom_code', code: 'return 1;' });
  test.each([...OTHERS, ...HOLDERS])('%s: data that is not a JSON object is a 400, nothing written', async (_n, auth) => {
    for (const data of [CODE, JSON.stringify({ type: 'webhook', ...OTHER_CRED }), 'x', 7, true, [{ type: 'webhook' }], null]) {
      const r = await send('PATCH', '/scheduled-jobs/9', { data }, auth);
      expect(r.status).toBe(400);
      expect(r.body.error).toMatch(/data must be a JSON object/);
      expect(db.writes()).toEqual([]);
    }
  });
  test.each([...OTHERS, ...HOLDERS])('%s: may not rewrite what an engine job runs — and may still move its time', async (_n, auth) => {
    for (const id of [12, 13]) for (const data of [{ execution_id: 5, target_id: 99 }, { type: 'webhook', ...NO_CRED }]) {
      const r = await send('PATCH', `/scheduled-jobs/${id}`, { data }, auth);
      expect(r.status).toBe(409);
      expect(r.body.error).toMatch(/what it runs cannot be changed here/);
      expect(db.writes()).toEqual([]);
    }
    if (auth !== PORTAL) {
      const moved = await send('PATCH', '/scheduled-jobs/12', { scheduled_time: '2027-01-05T10:00:00Z' }, auth);
      expect(moved.status).toBe(200);
      expect(db.writes().length).toBe(1);
    }
  });
  test('staff: an ordinary job\'s data stays editable', async () => {
    const r = await send('PATCH', '/scheduled-jobs/9', { data: { type: 'webhook', ...NO_CRED } }, STAFF);
    expect(r.status).toBe(200);
    expect(db.writes().length).toBe(1);
  });
});
