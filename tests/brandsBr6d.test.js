/**
 * Brands BR6d — a workflow run knows its case and appointment (no database).
 *
 * The SQL and the real resolver are proven on the engine by
 * tests/brandsBr6dEngine.mysql.test.js (gated). This suite runs everywhere and
 * pins the parts that need no engine: the link rule (resolveExecutionLinks),
 * the token grammar and its place in the engine's lookup order
 * (lib/workflowBrandRefs.js, resolveSingle), and the two routes over a real
 * express app with a scripted database that throws on any statement it was
 * not told about — POST /workflows/:id/start (what is stamped, the 400s) and
 * PUT /workflows/:id (the three default_*_id_from keys).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');

jest.mock('../lib/auth.jwtOrApiKey', () => (req, _res, next) => { req.auth = { type: 'jwt', userId: 6, user_auth: 'authorized - su' }; next(); });
jest.mock('../lib/workflow_engine', () => ({ ...jest.requireActual('../lib/workflow_engine'), advanceWorkflow: jest.fn(async () => ({})) }));

const engine = require('../lib/workflow_engine');
const brandRefs = require('../lib/workflowBrandRefs');
const { resolveExecutionLinks: links, InvalidExecutionLinkError, resolveSingle, resolvePlaceholders, attachSettingRefs } = engine;

const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

describe('resolveExecutionLinks — the run\'s case and appointment', () => {
  test('nothing said: no links, as every run before', () => {
    expect(links()).toEqual({ caseId: null, apptId: null });
    expect(links({ initData: { case_id: 'AbC12xyz', appt_id: 7 } })).toEqual({ caseId: null, apptId: null });
  });

  test('the workflow\'s keys read init_data; ids are trimmed, a numeric case id becomes its string', () => {
    expect(links({ initData: { matter: ' AbC12xyz ', appt: '4040' }, caseKey: 'matter', apptKey: 'appt' })).toEqual({ caseId: 'AbC12xyz', apptId: 4040 });
    expect(links({ initData: { matter: 12345, appt: 4040 }, caseKey: 'matter', apptKey: 'appt' })).toEqual({ caseId: '12345', apptId: 4040 });
  });

  test.each([
    ['an object', { id: 1 }], ['an array', ['A']], ['true', true], ['empty', ''], ['null', null], ['blank', '   '],
    ['21 characters', 'X'.repeat(21)], ['inner whitespace', 'AB CD'],
  ])('a case value that is not a case id (%s) is skipped, not an error', (_n, v) => {
    expect(links({ initData: { k: v }, caseKey: 'k' }).caseId).toBeNull();
  });
  test('a 20-character case id is the longest kept', () => {
    expect(links({ initData: { k: 'X'.repeat(20) }, caseKey: 'k' }).caseId).toBe('X'.repeat(20));
  });

  test.each([
    ['zero', 0], ['negative', -3], ['a fraction', 4.5], ['a fraction string', '4.5'], ['words', 'soon'], ['hex', '0x10'],
    ['exponent', '1e3'], ['past int', 2147483648], ['an object', {}], ['true', true], ['empty', ''],
  ])('an appointment value that is not an id (%s) is skipped, not an error', (_n, v) => {
    expect(links({ initData: { k: v }, apptKey: 'k' }).apptId).toBeNull();
  });
  test('2147483647 is the largest appointment id kept', () => {
    expect(links({ initData: { k: '2147483647' }, apptKey: 'k' }).apptId).toBe(2147483647);
  });

  test('an explicit value wins over the key — and a bad one throws, naming its field', () => {
    const init = { matter: 'FROMINIT', appt: 1 };
    expect(links({ explicitCaseId: 'EXPLICIT', explicitApptId: '9', initData: init, caseKey: 'matter', apptKey: 'appt' })).toEqual({ caseId: 'EXPLICIT', apptId: 9 });
    for (const [args, field] of [[{ explicitCaseId: { a: 1 } }, 'case_id'], [{ explicitCaseId: 'X'.repeat(21) }, 'case_id'],
      [{ explicitApptId: 'soon' }, 'appt_id'], [{ explicitApptId: 0 }, 'appt_id'], [{ explicitApptId: -1 }, 'appt_id']]) {
      let err;
      try { links({ ...args, initData: init, caseKey: 'matter', apptKey: 'appt' }); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(InvalidExecutionLinkError);
      expect(err.field).toBe(field);
    }
    // '' / null / undefined are "not given": the key still answers
    for (const v of ['', null, undefined]) {
      expect(links({ explicitCaseId: v, explicitApptId: v, initData: init, caseKey: 'matter', apptKey: 'appt' })).toEqual({ caseId: 'FROMINIT', apptId: 1 });
    }
  });

  test('the fallback appointment (a sequence\'s enrollment) answers last, and only as an id', () => {
    expect(links({ fallbackApptId: 55 }).apptId).toBe(55);
    expect(links({ fallbackApptId: 55, initData: { a: 7 }, apptKey: 'a' }).apptId).toBe(7);
    expect(links({ fallbackApptId: 55, initData: { a: 'soon' }, apptKey: 'a' }).apptId).toBe(55);
    expect(links({ fallbackApptId: 55, explicitApptId: 8 }).apptId).toBe(8);
    for (const v of [null, undefined, 0, 'x', {}]) expect(links({ fallbackApptId: v }).apptId).toBeNull();
    expect(links({ fallbackApptId: 55 }).caseId).toBeNull();
  });

  test('the sequence step passes its enrollment\'s appointment as that fallback; the other three sites pass none', () => {
    expect(read('lib/sequenceEngine.js')).toMatch(/resolveExecutionLinks\(\{\s*initData, caseKey: wfRow\.default_case_id_from, apptKey: wfRow\.default_appt_id_from,\s*fallbackApptId: enrollment\.appt_id,\s*\}\)/);
    for (const f of ['routes/workflows.js', 'lib/actionDispatchers.js', 'lib/internal_functions/composition.js']) {
      expect(read(f)).toMatch(/resolveExecutionLinks\(/);
      expect(read(f)).not.toMatch(/fallbackApptId/);
    }
  });

  test('every INSERT of a run names both columns, with one placeholder per column', () => {
    let n = 0;
    for (const f of ['routes/workflows.js', 'lib/actionDispatchers.js', 'lib/internal_functions/composition.js', 'lib/sequenceEngine.js']) {
      for (const m of read(f).matchAll(/INSERT INTO workflow_executions\s*\(([^)]*)\)\s*VALUES \(([^)]*)\)/g)) {
        n++;
        const cols = m[1].split(',').map((s) => s.trim());
        expect(cols.slice(0, 4)).toEqual(['workflow_id', 'contact_id', 'case_id', 'appt_id']);
        expect(m[2].split(',').length).toBe(cols.length);
      }
    }
    expect(n).toBe(4);
  });
});

describe('the token grammar and its place in the lookup order', () => {
  test('a bare firm. / brand. / staff. token with one field — nothing else', () => {
    for (const ok of ['firm.name', 'brand.phone', 'staff.fname', ' firm.public_url ', 'firm._x1']) expect(brandRefs.isToken(ok)).toBe(true);
    for (const no of ['firm.constructor', 'staff.toString', 'brand.__proto__', 'firm.hasOwnProperty', 'firm', 'firm.', 'firms.name', 'Firm.name', 'firm.name|phone', 'firm.name.first', 'firm.1x', 'setting.firm.name', 'user(firm.name).id', 'this.firm.name', '', null]) {
      expect(brandRefs.isToken(no)).toBe(false);
    }
  });

  test('collect walks strings, arrays and objects and returns each token once', () => {
    const got = brandRefs.collect({ a: 'Hi {{ firm.name }} and {{firm.name}}', b: ['{{staff.fname}}', { c: '{{brand.phone|phone}} {{x.y}} {{firm}}' }], d: 5, e: null });
    expect([...got].sort()).toEqual(['firm.name', 'staff.fname']);
    expect(brandRefs.collect('no tokens').size).toBe(0);
  });

  test('refsOf: the run\'s links as resolver refs, appointment first key appt_id, case first key case_id', () => {
    expect(brandRefs.refsOf({ appt_id: 4040, case_id: 'AbC' })).toEqual({ appts: { appt_id: 4040 }, cases: { case_id: 'AbC' } });
    expect(brandRefs.refsOf({ appt_id: null, case_id: null })).toEqual({});
    expect(brandRefs.refsOf(undefined)).toEqual({});
    expect(brandRefs.refsOf({ appt_id: 'x', case_id: '  ' })).toEqual({});
  });

  test('load asks nothing of the database when there is no token', async () => {
    const db = { query: async () => { throw new Error('no query expected'); } };
    expect((await brandRefs.load(db, new Set(), { appt_id: 1 })).size).toBe(0);
    expect((await brandRefs.load(db, ['x.y', 'firm.name|phone'], { appt_id: 1 })).size).toBe(0);
  });

  const ctx = (variables, map) => ({ variables, this: { firm: { name: 'ThisOut' } }, env: {}, brandRefs: map });
  test('after the variables: a key, then a nested variable, then the run\'s brand values', () => {
    const map = new Map([['firm.name', 'Brand Co'], ['staff.fname', 'Fred'], ['brand.name', null]]);
    expect(resolveSingle('firm.name', ctx({}, map))).toBe('Brand Co');
    expect(resolveSingle('firm.name', ctx({ 'firm.name': 'Keyed' }, map))).toBe('Keyed');
    expect(resolveSingle('firm.name', ctx({ firm: { name: 'Nested' } }, map))).toBe('Nested');
    // a run that has the variable at all keeps its own answer — empty when the field is not there
    for (const v of [{ other: 1 }, {}, 7, 'x', null, { name: null }]) expect(resolveSingle('firm.name', ctx({ firm: v }, map))).toBeNull();
    expect(resolveSingle('staff.fname', ctx({ firm: { other: 1 } }, map))).toBe('Fred');   // another family's variable does not shadow this one
    expect(resolveSingle('brand.name', ctx({}, map))).toBeNull();
    expect(resolveSingle('staff.lname', ctx({}, map))).toBeNull();        // not loaded = empty
    expect(resolvePlaceholders('[{{brand.name}}] {{staff.fname}}', ctx({}, map))).toBe('[] Fred');
  });

  test('a caller that attached nothing keeps the lookup it had', () => {
    expect(resolveSingle('firm.name', { variables: {}, this: {}, env: {} })).toBeNull();
    expect(resolveSingle('firm.name', { variables: {}, this: {}, env: {}, brandRefs: null })).toBeNull();
    expect(resolveSingle('this.firm.name', ctx({}, new Map([['firm.name', 'X']])))).toBe('ThisOut');
  });

  test('attachSettingRefs: no token → nothing loaded; a database error → the step\'s settingsError, no values', async () => {
    const quiet = { query: async () => { throw new Error('no query expected'); } };
    const none = await attachSettingRefs({ variables: {}, this: {}, env: {}, links: { appt_id: 1 } }, { params: { a: '{{x}}' } }, quiet);
    expect(none.brandRefs).toBeNull();
    expect(none.settingsError).toBeUndefined();

    const broken = { query: async () => { throw new Error('db is down'); } };
    const c = await attachSettingRefs({ variables: {}, this: {}, env: {}, links: { appt_id: 1 } }, { params: { a: '{{brand.name}}' } }, broken);
    expect(c.settingsError && c.settingsError.message).toBe('db is down');
    expect(c.brandRefs).toBeNull();
  });
});

describe('the step tester', () => {
  const { buildStepPreview } = require('../services/stepPreviewService');
  test('values the caller loaded resolve in the preview and are not reported unresolved', () => {
    const config = { function_name: 'noop', params: { a: '{{firm.name}} / {{staff.fname}}', b: '{{brand.name}}', c: '{{missing}}' } };
    const { resolvedConfig, preview } = buildStepPreview({ step: { type: 'internal_function' }, config, variables: {},
      brandRefs: new Map([['firm.name', 'Brand Co'], ['staff.fname', 'Fred'], ['brand.name', null]]) });
    expect(resolvedConfig.params).toEqual({ a: 'Brand Co / Fred', b: '', c: '' });
    expect(preview.unresolved_placeholders.sort()).toEqual(['{{brand.name}}', '{{missing}}']);
    // without them (an older caller): exactly the preview it had
    const old = buildStepPreview({ step: { type: 'internal_function' }, config, variables: {} });
    expect(old.resolvedConfig.params).toEqual({ a: ' / ', b: '', c: '' });
  });

  test('POST /workflows/test-step hands the caller\'s links to the loader and the loaded values to the preview', () => {
    const src = read('routes/workflows.js');
    expect(src).toMatch(/links: \{ case_id: bodyLinks\.case_id \?\? null, appt_id: bodyLinks\.appt_id \?\? null \} \};/);
    expect(src).toMatch(/buildStepPreview\(\{ step, config, variables, env, settings, users: refCtx\.users, brandRefs: refCtx\.brandRefs, settingsError \}\)/);
  });
});

// ── the routes ──────────────────────────────────────────────────────────────
function send(db, request) {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => { req.db = db; next(); });
  a.use(require('../routes/workflows.js'));
  const data = JSON.stringify(request.body);
  return new Promise((resolve, reject) => {
    const server = a.listen(0, () => {
      const req = http.request({ port: server.address().port, path: request.path, method: request.method,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } }, (res) => {
        let out = '';
        res.on('data', (c) => (out += c));
        res.on('end', () => { server.close(); resolve({ status: res.statusCode, body: JSON.parse(out || '{}') }); });
      });
      req.on('error', (e) => { server.close(); reject(e); });
      req.write(data); req.end();
    });
  });
}

/** The start route's two statements. The INSERT is read BY COLUMN NAME, so a column/placeholder slip shows. */
function startDb(wf = {}) {
  const runs = [];
  const row = { id: 5, active: 1, default_contact_id_from: null, default_case_id_from: null, default_appt_id_from: null, capture_mode: 'off', current_version: 3, draft_version: null, ...wf };
  const conn = {
    async query(sql, params = []) {
      if (/^\s*SELECT id, active, default_contact_id_from, default_case_id_from, default_appt_id_from, capture_mode, current_version, draft_version FROM workflows WHERE id = \?\s*$/.test(sql)) return [[{ ...row }]];
      const m = /INSERT INTO workflow_executions\s*\(([^)]*)\)\s*VALUES \(([^)]*)\)/.exec(sql);
      if (m) {
        const cols = m[1].split(',').map((s) => s.trim());
        const vals = m[2].split(',').map((s) => s.trim());
        const rec = {}; let p = 0;
        cols.forEach((c, i) => { rec[c] = vals[i] === '?' ? params[p++] : vals[i]; });
        if (p !== params.length) throw new Error('placeholder / parameter count mismatch');
        runs.push(rec);
        return [{ insertId: 900 + runs.length, affectedRows: 1 }];
      }
      throw new Error(`unscripted query: ${sql}`);
    },
  };
  return { runs, db: { withTransaction: async (fn) => fn(conn), query: async (sql) => { throw new Error(`unscripted pool query: ${sql}`); } } };
}
const start = (db, body) => send(db, { path: '/workflows/5/start', method: 'POST', body });

describe('POST /workflows/:id/start stamps the run', () => {
  beforeAll(() => { for (const m of ['log', 'error', 'warn']) jest.spyOn(console, m).mockImplementation(() => {}); });
  afterAll(() => jest.restoreAllMocks());

  test('a workflow with no keys, any body: no links (today\'s run), echoed as null', async () => {
    const { db, runs } = startDb();
    const r = await start(db, { case_id: 'AbC12xyz', appt_id: 4040, contact_id: 3 });   // a FLAT body is all init_data
    expect(r.status).toBe(202);
    expect(r.body).toMatchObject({ executionId: 901, contactId: null, caseId: null, apptId: null });
    expect(runs[0]).toMatchObject({ workflow_id: 5, contact_id: null, case_id: null, appt_id: null, status: "'active'", workflow_version: 3 });
    expect(JSON.parse(runs[0].init_data)).toEqual({ case_id: 'AbC12xyz', appt_id: 4040, contact_id: 3 });
  });

  test('the workflow\'s keys read a flat body and a wrapped one', async () => {
    const wf = { default_contact_id_from: 'contact_id', default_case_id_from: 'case_id', default_appt_id_from: 'appt_id' };
    for (const body of [{ case_id: 'AbC12xyz', appt_id: '4040', contact_id: 3 }, { init_data: { case_id: 'AbC12xyz', appt_id: '4040', contact_id: 3 } }]) {
      const { db, runs } = startDb(wf);
      const r = await start(db, body);
      expect(r.body).toMatchObject({ contactId: 3, caseId: 'AbC12xyz', apptId: 4040 });
      expect(runs[0]).toMatchObject({ contact_id: 3, case_id: 'AbC12xyz', appt_id: 4040 });
    }
  });

  test('a wrapped body\'s own case_id / appt_id win over the keys, with or without keys', async () => {
    const { db, runs } = startDb({ default_case_id_from: 'matter', default_appt_id_from: 'appt' });
    const r = await start(db, { init_data: { matter: 'FROMINIT', appt: 1 }, case_id: 'EXPLICIT', appt_id: 9 });
    expect(r.body).toMatchObject({ caseId: 'EXPLICIT', apptId: 9 });
    expect(runs[0]).toMatchObject({ case_id: 'EXPLICIT', appt_id: 9 });
    const plain = startDb();
    await start(plain.db, { init_data: {}, case_id: 'ONLYCASE' });
    expect(plain.runs[0]).toMatchObject({ case_id: 'ONLYCASE', appt_id: null });
  });

  test('a wrapped body with a bad explicit id is a 400 naming the field, and no run', async () => {
    for (const [extra, error] of [[{ appt_id: 'soon' }, 'Invalid appt_id'], [{ case_id: { a: 1 } }, 'Invalid case_id'], [{ case_id: 'X'.repeat(21) }, 'Invalid case_id']]) {
      const { db, runs } = startDb();
      const r = await start(db, { init_data: {}, ...extra });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe(error);
      expect(runs).toEqual([]);
    }
  });

  test('a key whose value is not an id starts the run unlinked — never a refusal', async () => {
    const { db, runs } = startDb({ default_case_id_from: 'matter', default_appt_id_from: 'appt' });
    const r = await start(db, { matter: { nested: true }, appt: 'soon' });
    expect(r.status).toBe(202);
    expect(runs[0]).toMatchObject({ case_id: null, appt_id: null });
  });
});

describe('PUT /workflows/:id saves what a run is about', () => {
  function putDb(exists = true) {
    const updates = [];
    const conn = { async query(sql, params = []) {
      if (/^\s*SELECT id FROM workflows WHERE id = \?\s*$/.test(sql)) return [exists ? [{ id: 5 }] : []];
      if (/^\s*UPDATE workflows\s+SET /.test(sql)) { updates.push({ sql: sql.replace(/\s+/g, ' ').trim(), params }); return [{ affectedRows: 1 }]; }
      throw new Error(`unscripted query: ${sql}`);
    } };
    return { updates, db: { withTransaction: async (fn) => fn(conn) } };
  }
  const put = (db, body) => send(db, { path: '/workflows/5', method: 'PUT', body });
  beforeAll(() => { for (const m of ['log', 'error']) jest.spyOn(console, m).mockImplementation(() => {}); });
  afterAll(() => jest.restoreAllMocks());

  test('the three keys save, trimmed; only the ones sent are written', async () => {
    const { db, updates } = putDb();
    const r = await put(db, { default_case_id_from: ' case_id ', default_appt_id_from: 'apptId', default_contact_id_from: 'contact_id' });
    expect(r.status).toBe(200);
    expect(updates).toEqual([{ sql: 'UPDATE workflows SET default_contact_id_from = ?, default_case_id_from = ?, default_appt_id_from = ?, updated_at = NOW() WHERE id = ?', params: ['contact_id', 'case_id', 'apptId', 5] }]);
    const one = putDb();
    await put(one.db, { default_appt_id_from: 'appt_id' });
    expect(one.updates[0]).toEqual({ sql: 'UPDATE workflows SET default_appt_id_from = ?, updated_at = NOW() WHERE id = ?', params: ['appt_id', 5] });
  });

  test('null or an empty string clears a key', async () => {
    const { db, updates } = putDb();
    await put(db, { default_case_id_from: null, default_appt_id_from: '  ' });
    expect(updates[0].params).toEqual([null, null, 5]);
  });

  test('a value that is not a field name is a 400 naming the key, and nothing is written', async () => {
    for (const [f, v] of [['default_case_id_from', 'case id'], ['default_case_id_from', 'a.b'], ['default_appt_id_from', '1appt'], ['default_appt_id_from', 7],
      ['default_contact_id_from', '{{x}}'], ['default_contact_id_from', 'x'.repeat(101)], ['default_case_id_from', 'a; DROP'], ['default_case_id_from', ['a']]]) {
      const { db, updates } = putDb();
      const r = await put(db, { name: 'Renamed', [f]: v });
      expect(r.status).toBe(400);
      expect(r.body.error).toBe(`Invalid ${f}`);
      expect(updates).toEqual([]);
    }
    const ok = putDb();
    expect((await put(ok.db, { default_case_id_from: 'x'.repeat(100) })).status).toBe(200);
  });

  test('a body with none of the fields is still a 400; name alone saves as before', async () => {
    const { db, updates } = putDb();
    expect((await put(db, { something: 1 })).status).toBe(400);
    expect((await put(db, { name: ' New ' })).status).toBe(200);
    expect(updates).toEqual([{ sql: 'UPDATE workflows SET name = ?, updated_at = NOW() WHERE id = ?', params: ['New', 5] }]);
  });

  test('the list and the single GET both return the three keys (the dialog reads either), and a duplicate carries them', () => {
    const src = read('routes/workflows.js');
    const selects = [...src.matchAll(/current_version, draft_version,\s*default_contact_id_from, default_case_id_from, default_appt_id_from,\s*\(SELECT COUNT\(\*\) FROM workflow_steps/g)];
    expect(selects.length).toBe(2);
    expect(src).toMatch(/default_contact_id_from, default_case_id_from, default_appt_id_from FROM workflows WHERE id = \?`,\s*\[originalId\]/);
    expect(src).toMatch(/original\.default_contact_id_from \?\? null, original\.default_case_id_from \?\? null, original\.default_appt_id_from \?\? null\]/);
    expect(src).toMatch(/INSERT INTO workflows \(name, description, test_input, captured_input, captured_at, default_contact_id_from, default_case_id_from, default_appt_id_from, current_version, draft_version\) VALUES \(\?, \?, \?, \?, \?, \?, \?, \?, 0, 1\)/);
  });
});
