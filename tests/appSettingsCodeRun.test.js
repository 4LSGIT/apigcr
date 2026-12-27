/**
 * tests/appSettingsCodeRun.test.js
 *
 * The settings routes, for a sealed code run (routes/api.appSettings.js over lib/codeRunSettings.js).
 *
 * A run changes an ordinary setting on its user's own authority. The settings that guard AI connections, Casey
 * and code, and the ones that decide where IT is told, are refused to a run on all three write routes — PUT,
 * restore, and the POST whose key is in the BODY — with one 403, before anything is read or written. The key is
 * judged as MySQL compares it (case and trailing spaces ignored), and a key that is not text is refused. The same
 * requests that are NOT a run are answered exactly as the route answers them without this check.
 *
 * HARNESS: the REAL router, requireAuth, capabilities, registry, lib/codeRunSettings and lib/withTransaction on an
 * in-process express app. The run mark (req.codeRun) is the gate's; a middleware before the router sets it, as
 * the gate would (tests/tasksCodeRunStaffOnly.test.js does the same). req.db is an in-memory app_settings /
 * app_settings_versions world that answers the statements these routes send and matches keys the way the live
 * utf8mb4_general_ci PAD SPACE column does. An unscripted statement throws. Nothing of the route is mocked.
 */
'use strict';

process.env.JWT_SECRET = 'app-settings-code-run-test-secret';

const express = require('express');
const jwt = require('jsonwebtoken');

const router = require('../routes/api.appSettings');
const firmConfig = require('../lib/firmConfig');
const { withTransaction } = require('../lib/withTransaction');

jest.setTimeout(20000);

const REFUSAL = { status: 'error', message: 'Code that is running cannot change this setting.' };
const norm = (s) => String(s).replace(/\s+/g, ' ').trim();
const ci = (k) => String(k).toLowerCase().replace(/ +$/, '');

function world() {
  const st = {
    rows: new Map([
      ['firm_name', { key: 'firm_name', value: 'Acme Law' }],
      ['hook_async_ack', { key: 'hook_async_ack', value: '1' }],
      ['casey_snippet_review', { key: 'casey_snippet_review', value: '1' }],
      ['custom_code_child_process', { key: 'custom_code_child_process', value: '1' }],
      ['alert_recipients', { key: 'alert_recipients', value: 'alerts@example.com' }],
      ['email_it', { key: 'email_it', value: 'tech@example.com' }],
      ['email_domains', { key: 'email_domains', value: '@example.com' }],
      ['mcp_snippets_enabled', { key: 'mcp_snippets_enabled', value: '1' }],
      ['office_note', { key: 'office_note', value: 'a', type: 'string' }],
    ].map(([k, r]) => [k, { is_secret: 0, is_editable: 1, type: null, updated_at: '2026-10-01 00:00:00', ...r }])),
    versions: [
      { id: 1, setting_key: 'firm_name', old_value: 'Old Law', new_value: 'Acme Law' },
      { id: 2, setting_key: 'casey_snippet_review', old_value: '0', new_value: '1' },
      { id: 3, setting_key: 'custom_code_child_process', old_value: '0', new_value: '1' },
      { id: 4, setting_key: 'alert_recipients', old_value: 'elsewhere@example.com', new_value: 'alerts@example.com' },
    ],
    next: 5,
  };
  const calls = [];
  const rowOf = (k) => [...st.rows.values()].find((r) => ci(r.key) === ci(k));
  function exec(sql, params) {
    calls.push(sql);
    if (/^INSERT INTO jwt_api_audit_log/.test(sql)) return [{ affectedRows: 1 }];
    if (/^SELECT `key`, .* is_secret, is_editable, `type`, updated_at FROM app_settings WHERE `key` = \? FOR UPDATE$/.test(sql)) {
      const r = rowOf(params[0]);
      return [r ? [{ key: r.key, value: r.value, is_secret: r.is_secret, is_editable: r.is_editable, type: r.type, updated_at: r.updated_at }] : []];
    }
    if (sql === 'UPDATE app_settings SET `value` = ? WHERE `key` = ?') {
      const r = rowOf(params[1]);
      if (r) r.value = params[0];
      return [{ affectedRows: r ? 1 : 0 }];
    }
    if (/^INSERT INTO app_settings \(`key`, `value`, is_secret, is_editable/.test(sql)) {
      if (rowOf(params[0])) throw Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' });
      st.rows.set(params[0], { key: params[0], value: params[1], is_secret: 0, is_editable: 1, type: params.length > 2 ? params[5] : null, updated_at: '2026-10-18 10:00:00' });
      return [{ affectedRows: 1 }];
    }
    if (/^INSERT INTO app_settings_versions /.test(sql)) {
      st.versions.push({ id: st.next++, setting_key: params[0], old_value: params[1], new_value: params[2], changed_via: params[4] });
      return [{ affectedRows: 1 }];
    }
    if (/^SELECT `key`, `value`, (category, label, description, `type`, sort_order, )?updated_at FROM app_settings WHERE `key` = \?$/.test(sql)) {
      const r = rowOf(params[0]);
      return [r ? [{ key: r.key, value: r.value, updated_at: r.updated_at }] : []];
    }
    if (sql === 'SELECT id, old_value FROM app_settings_versions WHERE id = ? AND setting_key = ?') {
      const v = st.versions.find((x) => x.id === params[0] && ci(x.setting_key) === ci(params[1]));
      return [v ? [{ id: v.id, old_value: v.old_value }] : []];
    }
    throw new Error('unscripted query: ' + sql);
  }
  const pool = {
    st, calls,
    query: async (sql, params = []) => exec(norm(sql), params),
    getConnection: async () => ({
      query: async (sql, params = []) => exec(norm(sql), params),
      beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release: () => {}, destroy: () => {},
    }),
  };
  pool.withTransaction = (fn, opts) => withTransaction(pool, fn, opts);
  return pool;
}

let server; let db; let run;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; if (run) req.codeRun = Object.freeze({ id: 41, userId: 6 }); next(); });
  app.use(router);
  server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});
beforeEach(() => {
  db = world();
  run = true;
  jest.spyOn(firmConfig, 'invalidate').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

// A superuser: holds firm.settings and system.settings, so only the run check can be what refuses.
const SU = 'Bearer ' + jwt.sign({ sub: 6, username: 'it', user_type: 1, user_auth: 'authorized', roles: ['su'], aud: 'staff', ver: 1 },
  process.env.JWT_SECRET, { expiresIn: '5m' });

async function send(method, url, body) {
  const r = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
    method, headers: { 'content-type': 'application/json', authorization: SU },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await r.json();
  await new Promise((res) => setImmediate(res));
  return { status: r.status, json };
}
const settingsSql = () => db.calls.filter((c) => /app_settings/.test(c));
const value = (k) => (db.st.rows.has(k) ? db.st.rows.get(k).value : undefined);

// [name, the key as sent in the path]
const REFUSED_PUT = [
  ['where a code step runs', 'custom_code_child_process'],
  ['Casey reading filed code', 'casey_snippet_review'],
  ['who gets system alerts', 'alert_recipients'],
  ['the IT address', 'email_it'],
  ['the firm\'s own domains', 'email_domains'],
  ['the line a critical alert is texted from', 'sms_staff_from'],
  ['the app\'s own address (console only as well)', 'app_url'],
  ['the snippet switch (console only as well)', 'mcp_snippets_enabled'],
  ['a protected key with no row', 'casey_web_lookup'],
  ['a key that is not registered, under a protected prefix', 'casey_made_up'],
  ['upper case', 'CASEY_SNIPPET_REVIEW'],
  ['mixed case', 'Mcp_Snippets_Enabled'],
  ['a trailing space', 'casey_snippet_review%20'],
  ['an escaped letter', 'c%61sey_snippet_review'],
  ['an escaped underscore, upper case', 'CUSTOM%5FCODE_CHILD_PROCESS'],
  ['a key that is not a plain key', 'c%C3%A1sey_snippet_review'],
];

describe('a sealed run and the settings it may not change', () => {
  test.each(REFUSED_PUT)('PUT %s: 403, nothing read, nothing written', async (_n, key) => {
    const before = JSON.stringify([...db.st.rows]);
    expect(await send('PUT', `/api/app-settings/${key}`, { value: '0' })).toEqual({ status: 403, json: REFUSAL });
    expect(settingsSql()).toEqual([]);
    expect(JSON.stringify([...db.st.rows])).toBe(before);
    expect(firmConfig.invalidate).not.toHaveBeenCalled();
  });

  test.each([
    ['Casey reading filed code', 'casey_snippet_review', 2],
    ['where a code step runs', 'custom_code_child_process', 3],
    ['who gets system alerts', 'alert_recipients', 4],
    ['upper case', 'CUSTOM_CODE_CHILD_PROCESS', 3],
    ['a trailing space', 'alert_recipients%20', 4],
  ])('restore %s: 403, the value stays', async (_n, key, version_id) => {
    const before = JSON.stringify([...db.st.rows]);
    expect(await send('POST', `/api/app-settings/${key}/restore`, { version_id })).toEqual({ status: 403, json: REFUSAL });
    expect(settingsSql()).toEqual([]);
    expect(JSON.stringify([...db.st.rows])).toBe(before);
    expect(db.st.versions).toHaveLength(4);
  });

  // The run check comes BEFORE the route's own per-key decision (authorize): the answer is the run's, not the
  // console-only 403 or the permission 403 the route would give the same person by hand. A key with no version
  // row would be a 404 further on still.
  test.each([
    ['PUT', '/api/app-settings/mcp_snippets_enabled', { value: '0' }],
    ['POST', '/api/app-settings/mcp_snippets_enabled/restore', { version_id: 1 }],
    ['POST', '/api/app-settings/app_url/restore', { version_id: 1 }],
    ['POST', '/api/app-settings/front_door_secret/restore', { version_id: 1 }],
    ['POST', '/api/app-settings/casey_v2_enabled/restore', { version_id: 1 }],
    ['POST', '/api/app-settings/casey_snippet_review/restore', {}],
  ])('%s %s: the run is answered before the route decides anything else about the key', async (method, url, body) => {
    expect(await send(method, url, body)).toEqual({ status: 403, json: REFUSAL });
    expect(settingsSql()).toEqual([]);
    run = false;
    const byHand = await send(method, url, body);
    expect(byHand.json.message).not.toBe(REFUSAL.message);
    expect([400, 403]).toContain(byHand.status);
  });

  test.each([
    ['a new key under a protected prefix', 'casey_new_switch'],
    ['the same, upper case', 'MCP_extra'],
    ['a registered protected key', 'casey_snippet_review'],
    ['a registered protected key in another case', 'Casey_Snippet_Review'],
    ['a listed key in another case', 'Email_Domains'],
    ['a list holding a key', ['casey_new_switch']],
    ['a list holding an ordinary key', ['run_note']],
    ['a number', 7],
    ['no key', undefined],
  ])('POST with the key in the body (%s): 403, no row made', async (_n, key) => {
    expect(await send('POST', '/api/app-settings', { key, value: '0' })).toEqual({ status: 403, json: REFUSAL });
    expect(settingsSql()).toEqual([]);
    expect(db.st.rows.size).toBe(9);
  });

  test('an ordinary setting: set, restored and created by a run, as by hand', async () => {
    expect(await send('PUT', '/api/app-settings/firm_name', { value: 'New Law' })).toMatchObject({ status: 200, json: { status: 'success', setting: { key: 'firm_name', value: 'New Law' } } });
    expect(value('firm_name')).toBe('New Law');
    expect(await send('POST', '/api/app-settings/firm_name/restore', { version_id: 1 })).toMatchObject({ status: 200, json: { setting: { key: 'firm_name', value: 'Old Law' } } });
    expect(value('firm_name')).toBe('Old Law');
    // an operational switch of the System tab is not on the list
    expect((await send('PUT', '/api/app-settings/hook_async_ack', { value: '0' })).status).toBe(200);
    expect(value('hook_async_ack')).toBe('0');
    // an automation variable: changed, and a new one created
    expect((await send('PUT', '/api/app-settings/office_note', { value: 'b' })).status).toBe(200);
    expect(await send('POST', '/api/app-settings', { key: 'run_note', value: 'x' })).toMatchObject({ status: 201, json: { setting: { key: 'run_note', value: 'x' } } });
    expect(value('run_note')).toBe('x');
    // and the route's own refusals still answer a run: a key in another spelling, a registered key on POST
    expect((await send('PUT', '/api/app-settings/FIRM_NAME', { value: 'x' })).status).toBe(404);
    expect((await send('POST', '/api/app-settings', { key: 'firm_name' })).status).toBe(409);
  });
});

describe('not a run: the same requests are answered as before', () => {
  beforeEach(() => { run = false; });

  test('PUT and restore of a setting a person may change in the app', async () => {
    expect(await send('PUT', '/api/app-settings/casey_snippet_review', { value: '0' })).toMatchObject({ status: 200, json: { setting: { key: 'casey_snippet_review', value: '0' } } });
    expect(value('casey_snippet_review')).toBe('0');
    expect((await send('PUT', '/api/app-settings/custom_code_child_process', { value: '0' })).status).toBe(200);
    expect((await send('PUT', '/api/app-settings/alert_recipients', { value: 'other@example.com' })).status).toBe(200);
    expect((await send('PUT', '/api/app-settings/email_it', { value: 'other@example.com' })).status).toBe(200);
    expect((await send('PUT', '/api/app-settings/email_domains', { value: '@example.org' })).status).toBe(200);
    expect(await send('POST', '/api/app-settings/alert_recipients/restore', { version_id: 4 })).toMatchObject({ status: 200, json: { setting: { value: 'elsewhere@example.com' } } });
    expect(await send('POST', '/api/app-settings/casey_snippet_review/restore', { version_id: 2 })).toMatchObject({ status: 200, json: { setting: { value: '0' } } });
  });

  test('the route\'s own refusals, in its own words', async () => {
    const console403 = await send('PUT', '/api/app-settings/mcp_snippets_enabled', { value: '0' });
    expect(console403.status).toBe(403);
    expect(console403.json.message).toMatch(/is changed from the SU db console only$/);
    expect(await send('PUT', '/api/app-settings/CASEY_SNIPPET_REVIEW', { value: '0' })).toEqual({ status: 404, json: { status: 'error', message: 'Setting not found' } });
    expect(await send('PUT', '/api/app-settings/casey_snippet_review%20', { value: '0' })).toEqual({ status: 404, json: { status: 'error', message: 'Setting not found' } });
    expect((await send('POST', '/api/app-settings/CUSTOM_CODE_CHILD_PROCESS/restore', { version_id: 3 })).status).toBe(404);
    expect(value('casey_snippet_review')).toBe('1');
    expect(value('custom_code_child_process')).toBe('1');
  });

  test('POST: the key shape and the registered-key rules decide, as before', async () => {
    expect((await send('POST', '/api/app-settings', { key: ['casey_new_switch'], value: '0' })).status).toBe(400);
    expect((await send('POST', '/api/app-settings', { value: '0' })).status).toBe(400);
    expect((await send('POST', '/api/app-settings', { key: 'casey_snippet_review' })).status).toBe(409);
    expect((await send('POST', '/api/app-settings', { key: 'Casey_Snippet_Review' })).status).toBe(409);
    // a key nothing reads, created by a person by hand: the route allows it today
    expect((await send('POST', '/api/app-settings', { key: 'casey_new_switch', value: '0' })).status).toBe(201);
    expect(value('casey_new_switch')).toBe('0');
  });
});
