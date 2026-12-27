'use strict';
/**
 * tests/credentialUseGate.codeRun.test.js
 *
 * A sealed code run and stored credentials (lib/credentialUseGate.js).
 *
 * WHY: a step, action or target that names a credential which authenticates to this app calls it as the machine,
 * with no run tag. A run that could save one would reach every route the run itself is refused — the never list
 * and the settings of lib/codeRunSettings.js included. So the gate judges a run more strictly than a caller
 * without automations.manage, whoever runs it: a run saves a credentialed step, action, job or target only when
 * the WHOLE of it equals one stored in the same definition, copies no definition that holds a credential use
 * (anyone else copies as before),
 * and changes no hook's own filter, transform, auth, slug or active flag while a target of it holds one.
 *
 * HERE: (1) callerOf and the judges; (2) the hook writers, whose callers all hold the capability, so
 * a run is the only caller the gate refuses there; (3) a sweep: every call of the gate in routes/ passes
 * callerOf(req), never req.auth — a call site that passed req.auth would not see the run. The other seventeen
 * writers are in tests/credentialUseGate.routes.test.js ("a sealed run — …").
 *
 * HARNESS for (2): the REAL router, requireAuth, capabilities, hookService and gate on an in-process express app,
 * a staff token of a superuser. The run mark (req.codeRun) is set by a middleware before the router, as
 * lib/codeRunGate.js would. req.db is a scripted stub that serves the stored targets and records every statement.
 */

process.env.JWT_SECRET = 'credential-use-gate-code-run-test-secret';
process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'x'.repeat(64);

const fs = require('fs');
const path = require('path');
const express = require('express');
const jwt = require('jsonwebtoken');
const gate = require('../lib/credentialUseGate');

jest.setTimeout(20000);

const RUN_MESSAGE = 'Code that is running cannot add or change a stored login in an automation.';
const ADMIN = { type: 'jwt', userId: 1, username: 'admin', roles: ['admin', 'staff'] };
const STAFF = { type: 'jwt', userId: 2, username: 'staff', roles: ['staff'] };
const USE = gate.credentialUses('webhook', { url: 'https://api.example.com/a', method: 'POST', credential_id: 7 });

describe('callerOf and the judges', () => {
  test('callerOf: req.auth itself for an ordinary request, a frozen marker holding it for a run', () => {
    expect(gate.callerOf({ auth: ADMIN })).toBe(ADMIN);
    expect(gate.callerOf({ auth: ADMIN, codeRun: undefined })).toBe(ADMIN);
    const c = gate.callerOf({ auth: ADMIN, codeRun: Object.freeze({ id: 1, userId: 1 }) });
    expect(c).not.toBe(ADMIN);
    expect(c.auth).toBe(ADMIN);
    expect(Object.isFrozen(c)).toBe(true);
    expect(gate.callerOf(undefined)).toBeUndefined();
    expect(gate.RUN_MESSAGE).toBe(RUN_MESSAGE);
  });

  test('a run by a holder: a new use is refused in the run\'s words, a stored one kept, none is no business of the gate', async () => {
    const run = gate.callerOf({ auth: ADMIN, codeRun: { id: 1 } });
    expect(await gate.refuseCredentialUse(run, USE)).toEqual({ status: 403, error: 'code that is running cannot choose a stored credential', message: RUN_MESSAGE });
    expect(await gate.refuseCredentialUse(run, USE, async () => [])).toMatchObject({ status: 403, message: RUN_MESSAGE });
    expect(await gate.refuseCredentialUse(run, USE, async () => USE)).toBeNull();
    expect(await gate.refuseCredentialUse(run, [])).toBeNull();
    // the same person, not in a run: never refused
    expect(await gate.refuseCredentialUse(ADMIN, USE)).toBeNull();
  });

  test('a run by someone without the capability is refused in the run\'s words too; not a run, in the old ones', async () => {
    expect((await gate.refuseCredentialUse(gate.callerOf({ auth: STAFF, codeRun: { id: 1 } }), USE)).message).toBe(RUN_MESSAGE);
    expect((await gate.refuseCredentialUse(STAFF, USE)).missingCapability).toBe('automations.manage');
  });

  // What a run keeps is the WHOLE item, not its credential, method and URL alone.
  test('a run keeps a credentialed item only whole: any other key changed, added or dropped is refused; key order is not a change', async () => {
    const run = gate.callerOf({ auth: ADMIN, codeRun: { id: 1 } });
    const cfg = { url: 'https://api.example.com/a', method: 'POST', credential_id: 7, body: { a: 1, b: [1, { c: 2, d: 3 }] }, headers: { 'X-A': '1' } };
    const stored = async () => gate.usesOfRows([{ type: 'task', config: {} }, { type: 'webhook', config: JSON.stringify(cfg) }], 'type', 'config');
    const judge = (type, config) => gate.refuseCredentialUse(run, gate.credentialUses(type, config), stored);
    expect(await judge('webhook', cfg)).toBeNull();
    expect(await judge('webhook', JSON.stringify(cfg))).toBeNull();
    expect(await judge('webhook', { headers: { 'X-A': '1' }, body: { b: [1, { d: 3, c: 2 }], a: 1 }, credential_id: 7, method: 'POST', url: cfg.url })).toBeNull();
    for (const changed of [
      { ...cfg, body: { a: 2, b: [1, { c: 2, d: 3 }] } },
      { ...cfg, body: { a: 1, b: [{ c: 2, d: 3 }, 1] } },       // an array's order IS a change
      { ...cfg, headers: { 'X-A': '1', 'X-B': '2' } },
      { ...cfg, headers: undefined },
      { ...cfg, set_vars: { x: 'y' } },
      { ...cfg, credential_id: '7' },                           // another spelling is not the stored one
    ]) {
      expect(await judge('webhook', changed)).toMatchObject({ status: 403, message: RUN_MESSAGE });
      // the same person without the capability, by hand: credential, method and URL are what is kept — as before
      expect(await gate.refuseCredentialUse(STAFF, gate.credentialUses('webhook', changed), stored)).toBeNull();
    }
    expect(await judge('http', cfg)).toMatchObject({ status: 403 });   // another type is another item
  });

  test('a run and uses whose whole item is not known: refused, never waved through', async () => {
    const run = gate.callerOf({ auth: ADMIN, codeRun: { id: 1 } });
    const bare = [...USE];                                     // the same use strings, no item behind them
    expect(await gate.refuseCredentialUse(run, bare, async () => USE)).toMatchObject({ status: 403, message: RUN_MESSAGE });
    expect(await gate.refuseCredentialUse(run, USE, async () => bare)).toMatchObject({ status: 403, message: RUN_MESSAGE });
    expect(await gate.refuseCredentialUse(run, gate.mergeUses([USE, bare]), async () => USE)).toMatchObject({ status: 403 });
    expect(await gate.refuseCredentialUse(run, gate.mergeUses([USE, []]), async () => gate.mergeUses([[], USE]))).toBeNull();
    expect(await gate.refuseCredentialUse(run, gate.asItem([...USE], { a: 1, b: 2 }), async () => gate.asItem([...USE], { b: 2, a: 1 }))).toBeNull();
    expect(await gate.refuseCredentialUse(run, gate.asItem([...USE], { a: 1, b: 2 }), async () => gate.asItem([...USE], { a: 1, b: 3 }))).toMatchObject({ status: 403 });
    // not a run: the strings alone decide, as before
    expect(await gate.refuseCredentialUse(STAFF, bare, async () => USE)).toBeNull();
  });

  test('refuseRunEdit: a run, while the definition holds a credential use; nobody else, and not a definition that holds none', async () => {
    const run = gate.callerOf({ auth: ADMIN, codeRun: { id: 1 } });
    expect(await gate.refuseRunEdit(run, async () => USE)).toEqual({ status: 403, error: 'code that is running cannot choose a stored credential', message: RUN_MESSAGE });
    expect(await gate.refuseRunEdit(run, async () => [])).toBeNull();
    expect(await gate.refuseRunEdit(run, async () => undefined)).toMatchObject({ status: 403 });   // not told: refused
    expect(await gate.refuseRunEdit(ADMIN, async () => USE)).toBeNull();
    expect(await gate.refuseRunEdit(STAFF, async () => USE)).toBeNull();
  });

  test('refuseRunCopy: a run copies no definition that holds a credential use; anyone else copies, with or without the capability', () => {
    const run = gate.callerOf({ auth: ADMIN, codeRun: { id: 1 } });
    expect(gate.refuseRunCopy(run, USE)).toEqual({ status: 403, error: 'code that is running cannot choose a stored credential', message: 'Code that is running cannot copy an automation that holds a stored login.' });
    expect(gate.RUN_COPY_MESSAGE).toBe('Code that is running cannot copy an automation that holds a stored login.');
    expect(gate.refuseRunCopy(run, [])).toBeNull();
    expect(gate.refuseRunCopy(run, undefined)).toMatchObject({ status: 403 });   // not told: refused
    expect(gate.refuseRunCopy(ADMIN, USE)).toBeNull();
    expect(gate.refuseRunCopy(STAFF, USE)).toBeNull();
  });

  test('a run tests no credentialed step and overrides no credential', () => {
    const run = gate.callerOf({ auth: ADMIN, codeRun: { id: 1 } });
    expect(gate.refuseCredentialTest(run, USE)).toMatchObject({ status: 403, message: 'Code that is running cannot test a step that uses a stored login.' });
    expect(gate.refuseCredentialTest(run, [])).toBeNull();
    expect(gate.refuseCredentialTest(ADMIN, USE)).toBeNull();
    expect(gate.refuseCredentialOverride(run, { credential_id: 3 })).toMatchObject({ status: 403, message: 'Code that is running cannot choose which stored login a request uses.' });
    expect(gate.refuseCredentialOverride(run, { path: '/' }, {})).toBeNull();
    expect(gate.refuseCredentialOverride(ADMIN, { credential_id: 3 })).toBeNull();
  });
});

// ─────────────────────────────────────────────────────────────
// Hook targets
// ─────────────────────────────────────────────────────────────
// Stored as MySQL hands them back: JSON columns as text, keys in its own order.
const STORED = { hook_id: 5, target_type: 'http', method: 'POST', url: 'https://api.example.com/in', credential_id: 7, config: null,
  headers: JSON.stringify({ 'X-A': '1', 'X-B': '2' }), body_mode: 'template', body_template: '{"case":"{{case_id}}"}',
  conditions: null, transform_mode: 'none', transform_config: null };
const STORED_FN = { hook_id: 5, target_type: 'internal_function', method: 'POST', url: null, credential_id: null,
  config: JSON.stringify({ function_name: 'gcal_get_event', params_mapping: { event_id: 'id', credential_id: 9 } }),
  headers: null, body_mode: 'json', body_template: null, conditions: null, transform_mode: 'none', transform_config: null };
const HOOK_ROW = { name: 'h', slug: 'in', auth_type: 'none', auth_config: null, filter_mode: 'none', filter_config: null,
  transform_mode: 'passthrough', transform_config: null, dedup_path: null, active: 1 };

const PLAIN_TARGET = { target_type: 'http', method: 'POST', url: 'https://example.com/hook', credential_id: null, config: null,
  headers: null, body_mode: 'json', body_template: null, conditions: null, transform_mode: 'none', transform_config: null };

function scriptedDb() {
  const seen = [];
  const query = async (sql, params = []) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    seen.push(s);
    if (/^(INSERT|UPDATE|DELETE)\b/i.test(s)) return [{ insertId: 77, affectedRows: 1 }];
    // hooks 5 and 6 exist (77 is the id every INSERT answers: a copy read back); 5 holds the two credentialed
    // targets, 6 one target with no credential
    if (/FROM hooks h LEFT JOIN users u/.test(s)) return [[5, 6, 77].includes(Number(params[0])) ? [{ id: Number(params[0]), ...HOOK_ROW }] : []];
    if (/FROM hook_targets ht LEFT JOIN credentials c/.test(s)) {
      return [Number(params[0]) === 5 ? [{ id: 31, ...STORED }, { id: 32, ...STORED_FN }]
        : [{ id: 33, hook_id: 6, ...PLAIN_TARGET }]];
    }
    if (/FROM hook_targets WHERE hook_id = \?$/.test(s)) return [Number(params[0]) === 5 ? [{ ...STORED }, { ...STORED_FN }] : Number(params[0]) === 6 ? [{ ...PLAIN_TARGET }] : []];
    if (/FROM hook_targets WHERE id = \?$/.test(s)) return [Number(params[0]) === 31 ? [{ ...STORED }] : Number(params[0]) === 32 ? [{ ...STORED_FN }] : []];
    return [[]];
  };
  return { seen, query, execute: query, withTransaction: async (fn) => fn({ query, execute: query }),
    writes: () => seen.filter((x) => /^(INSERT|UPDATE|DELETE)\b/i.test(x) && !/jwt_api_audit_log/.test(x)) };
}

describe('the hook writers, for a sealed run', () => {
  let server; let db; let run;
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = db; if (run) req.codeRun = Object.freeze({ id: 41, userId: 6 }); next(); });
    app.use(require('../routes/api.hooks'));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  });
  afterAll(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  beforeEach(() => { db = scriptedDb(); run = true; jest.spyOn(console, 'error').mockImplementation(() => {}); });
  afterEach(() => jest.restoreAllMocks());

  const SU = 'Bearer ' + jwt.sign({ sub: 6, username: 'it', user_type: 1, user_auth: 'authorized', roles: ['su'], aud: 'staff', ver: 1 },
    process.env.JWT_SECRET, { expiresIn: '5m' });
  async function send(method, url, body) {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method, headers: { 'content-type': 'application/json', authorization: SU }, body: JSON.stringify(body) });
    const json = await r.json();
    await new Promise((res) => setImmediate(res));
    return { status: r.status, json };
  }
  const expectRunRefused = (r) => {
    expect([r.status, r.json.message]).toEqual([403, RUN_MESSAGE]);
    expect(db.writes()).toEqual([]);
  };
  const expectSaved = (r) => {
    expect(r.status).toBe(200);
    expect(db.writes().length).toBeGreaterThan(0);
  };

  const NEW_HTTP = { name: 't', target_type: 'http', method: 'POST', url: 'https://api.example.com/in', credential_id: 1 };
  const SAME_HTTP = { name: 't', target_type: 'http', method: 'POST', url: 'https://api.example.com/in', credential_id: 7 };
  const NEW_FN = { name: 'f', target_type: 'internal_function', config: { function_name: 'gcal_get_event', params_mapping: { event_id: 'id', credential_id: 1 } } };

  test('add a target: a new credential, a new URL or a new method on the stored one is refused; the stored use is kept; no credential is saved', async () => {
    expectRunRefused(await send('POST', '/api/hooks/5/targets', NEW_HTTP));
    expectRunRefused(await send('POST', '/api/hooks/5/targets', { ...SAME_HTTP, url: 'https://api.example.com/other' }));
    expectRunRefused(await send('POST', '/api/hooks/5/targets', { ...SAME_HTTP, method: 'DELETE' }));
    expectRunRefused(await send('POST', '/api/hooks/5/targets', NEW_FN));
    expectRunRefused(await send('POST', '/api/hooks/6/targets', SAME_HTTP));   // stored on ANOTHER hook: not this one's to keep
    // the stored credential, method and URL with other headers, another body or a transform: not the stored target
    const WHOLE = { ...SAME_HTTP, credential_id: '7', headers: { 'X-B': '2', 'X-A': '1' }, body_mode: 'template', body_template: STORED.body_template, transform_mode: 'none' };
    expectRunRefused(await send('POST', '/api/hooks/5/targets', SAME_HTTP));
    expectRunRefused(await send('POST', '/api/hooks/5/targets', { ...WHOLE, headers: { 'X-A': '1', 'X-B': 'edited' } }));
    expectRunRefused(await send('POST', '/api/hooks/5/targets', { ...WHOLE, body_template: '{"case":"1"}' }));
    expectRunRefused(await send('POST', '/api/hooks/5/targets', { ...WHOLE, transform_mode: 'code', transform_config: { code: 'return input' } }));
    expectRunRefused(await send('POST', '/api/hooks/5/targets', { ...WHOLE, conditions: { all: [] } }));
    expectSaved(await send('POST', '/api/hooks/5/targets', WHOLE));   // the stored target, whole, its header keys in another order
    db = scriptedDb();
    expectSaved(await send('POST', '/api/hooks/5/targets', { name: 't', target_type: 'http', method: 'POST', url: 'https://example.com/hook' }));
  });

  test('change a target that holds a credential: nothing it sends can move; its name, position and active flag can', async () => {
    for (const body of [{ headers: { 'X-Note': 'edited' } }, { headers: null }, { body_template: '{"case":"1"}' }, { body_mode: 'json' },
      { transform_mode: 'code' }, { transform_config: { code: 'return input' } }, { conditions: { all: [] } }, { target_type: 'internal_function' }]) {
      expectRunRefused(await send('PUT', '/api/hooks/targets/31', body));
    }
    expectRunRefused(await send('PUT', '/api/hooks/targets/32', { body_template: 'x' }));
    expectRunRefused(await send('PUT', '/api/hooks/targets/32', { config: { function_name: 'gcal_get_event', params_mapping: { event_id: 'other', credential_id: 9 } } }));
    expectSaved(await send('PUT', '/api/hooks/targets/31', { name: 'renamed', position: 3, active: 0 }));
    db = scriptedDb();
    // resaved whole, as a page would send it back: kept
    expectSaved(await send('PUT', '/api/hooks/targets/31', { headers: { 'X-B': '2', 'X-A': '1' }, body_template: STORED.body_template, credential_id: '7', method: 'POST' }));
    db = scriptedDb();
    expectSaved(await send('PUT', '/api/hooks/targets/32', { config: { params_mapping: { credential_id: 9, event_id: 'id' }, function_name: 'gcal_get_event' } }));
  });

  test('the hook itself: its slug, auth, filter, transform, dedup path and active flag are not changed while a target holds a credential', async () => {
    for (const body of [{ slug: 'moved' }, { auth_type: 'none' }, { auth_config: { key: 'x' } }, { filter_mode: 'code' }, { filter_config: { code: 'return true' } },
      { transform_mode: 'code' }, { transform_config: { code: 'return input' } }, { dedup_path: 'id' }, { dedup_path: null }, { active: 0 }, { name: 'n', active: 1 }]) {
      expectRunRefused(await send('PUT', '/api/hooks/5', body));
    }
    expectSaved(await send('PUT', '/api/hooks/5', { name: 'renamed', description: 'd' }));
    db = scriptedDb();
    // a hook none of whose targets holds a credential: the run changes it like any other
    expectSaved(await send('PUT', '/api/hooks/6', { transform_mode: 'code', transform_config: { code: 'return input' }, active: 0 }));
  });

  test('copy a hook: not one whose target holds a credential; one that holds none is copied', async () => {
    const refused = await send('POST', '/api/hooks/5/duplicate', {});
    expect([refused.status, refused.json.message]).toEqual([403, 'Code that is running cannot copy an automation that holds a stored login.']);
    expect(db.writes()).toEqual([]);
    const r = await send('POST', '/api/hooks/6/duplicate', {});
    expect(r.status).toBe(201);
    expect(db.writes().length).toBeGreaterThan(0);
  });

  test('change a target: the credential, the URL or the method cannot move', async () => {
    expectRunRefused(await send('PUT', '/api/hooks/targets/31', { credential_id: 1 }));
    expectRunRefused(await send('PUT', '/api/hooks/targets/31', { url: 'https://api.example.com/other' }));
    expectRunRefused(await send('PUT', '/api/hooks/targets/31', { method: 'GET' }));
    expectRunRefused(await send('PUT', '/api/hooks/targets/32', { config: NEW_FN.config }));
    expectRunRefused(await send('PUT', '/api/hooks/targets/99', { credential_id: 7, method: 'POST', url: 'https://api.example.com/in' }));   // no such target: nothing stored
    expectSaved(await send('PUT', '/api/hooks/targets/31', { credential_id: null }));   // taking the credential off names none
    db = scriptedDb();
    expectSaved(await send('PUT', '/api/hooks/targets/32', { name: 'renamed' }));
  });

  test('a new hook with targets has nothing stored: a credential in any target is refused, none is saved', async () => {
    const hook = (targets) => ({ slug: 'run-made', name: 'Run made', targets });
    expectRunRefused(await send('POST', '/api/hooks', hook([{ name: 'a', target_type: 'http', method: 'POST', url: 'https://example.com/a' }, SAME_HTTP])));
    expectRunRefused(await send('POST', '/api/hooks', hook([NEW_FN])));
    expectSaved(await send('POST', '/api/hooks', hook([{ name: 'a', target_type: 'http', method: 'POST', url: 'https://example.com/a' }])));
  });

  test('not a run: the same requests are saved, as before', async () => {
    run = false;
    for (const [m, u, b] of [
      ['POST', '/api/hooks/5/targets', NEW_HTTP],
      ['POST', '/api/hooks/5/targets', NEW_FN],
      ['PUT', '/api/hooks/targets/31', { credential_id: 1 }],
      ['PUT', '/api/hooks/targets/31', { url: 'https://api.example.com/other' }],
      ['PUT', '/api/hooks/targets/31', { headers: { 'X-Note': 'edited' }, body_template: '{"case":"1"}' }],
      ['PUT', '/api/hooks/5', { slug: 'moved', transform_mode: 'code', transform_config: { code: 'return input' }, active: 0 }],
      ['POST', '/api/hooks', { slug: 'hand-made', name: 'Hand made', targets: [SAME_HTTP] }],
    ]) {
      db = scriptedDb();
      expectSaved(await send(m, u, b));
    }
    db = scriptedDb();
    expect((await send('POST', '/api/hooks/5/duplicate', {})).status).toBe(201);
    expect(db.writes().length).toBeGreaterThan(0);
  });
});

// ─────────────────────────────────────────────────────────────
// Every call site hands the gate callerOf(req)
// ─────────────────────────────────────────────────────────────
describe('every call of the gate in routes/', () => {
  const ROUTES = path.join(__dirname, '..', 'routes');
  const files = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(dir, e.name));
      else if (e.name.endsWith('.js')) files.push(path.join(dir, e.name));
    }
  })(ROUTES);
  const CALL = /refuse(?:Credential(?:Use|Test|Override)|RunEdit|RunCopy)\(\s*([^,)]*)/g;
  const calls = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    for (const m of src.matchAll(CALL)) calls.push([path.relative(ROUTES, f), m[1].trim()]);
  }

  test('passes callerOf(req) as the caller, never req.auth: that is how a sealed run reaches the gate', () => {
    expect(files.length).toBeGreaterThan(50);
    for (const [file, first] of calls) expect([file, first.replace(/^credentialUseGate\./, '')]).toEqual([file, 'callerOf(req']);
  });

  test('the call sites, file by file: a new one is counted here', () => {
    const count = {};
    for (const [file] of calls) count[file] = (count[file] || 0) + 1;
    expect(count).toEqual({
      // the five duplicate routes (refuseRunCopy) are one each of workflows, sequences, the two ingest files and
      // hooks; hooks also holds the one refuseRunEdit
      'workflows.js': 6, 'sequences.js': 4, 'scheduled_jobs.js': 2, 'api.triggers.js': 2, 'api.emailIngest.js': 4,
      'api.phoneIngest.js': 4, 'api.hooks.js': 5, 'api.dropbox.js': 1, 'api.gcal.js': 1,
    });
  });
});
