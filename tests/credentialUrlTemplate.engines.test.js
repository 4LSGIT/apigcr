/**
 * The address-shape rule (lib/credentialUrlTemplate.js) at every place a
 * templated address is requested with a stored credential:
 *
 *   - workflow webhook steps    lib/workflow_engine.executeStep → lib/job_executor
 *                               → lib/webhookExecutor
 *   - scheduled webhook jobs    lib/settingRefs.resolveJobData → lib/job_executor
 *                               → lib/webhookExecutor
 *   - sequence webhook steps    lib/sequenceEngine.executeStep → lib/webhookExecutor
 *   - http targets              lib/actionDispatchers.dispatchHttp
 *
 * Each goes through its REAL resolver and its real executor; only `fetch` is
 * a stub (so "nothing was sent" is a count of calls), plus the Cloud Tasks
 * doorbell. `db` is a scripted object that throws on a statement it does not
 * know. An accepted value sends exactly one request to the expected address;
 * a refused one sends none and fails the step the way that engine reports any
 * failed step. Without a credential nothing changes.
 *
 * Hosts, paths and the key are placeholders.
 *
 *   npx jest tests/credentialUrlTemplate.engines.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY
  || require('crypto').randomBytes(32).toString('hex');

jest.mock('../lib/taskQueue', () => ({
  ...jest.requireActual('../lib/taskQueue'),
  enqueueJobDispatch: jest.fn(async () => true),
}));

const firmConfig = require('../lib/firmConfig');
const workflowEngine = require('../lib/workflow_engine');
const sequenceEngine = require('../lib/sequenceEngine');
const settingRefs = require('../lib/settingRefs');
const actionDispatchers = require('../lib/actionDispatchers');
const { executeJob } = require('../lib/job_executor');
const { executeWebhook } = require('../lib/webhookExecutor');

const KEY = 'fake-key-for-tests';
const APP = 'https://app.example.com';
const API = 'https://api.example.net';

// The compatibility set: the shapes stored today.
const PATH_T = `${APP}/api/things/{{thing_id}}/pdf/file`;
const SUFFIX_T = `${API}/api/v4/contacts/{{thing_id}}.json?fields=a%2Cb`;
const QUERY_T = `${API}/api/v4/matters.json?client_id={{thing_id}}&fields=id,custom_field_values{id,value,custom_field}&limit=10`;

const CREDS = {
  10: { id: 10, name: 'Outside API', type: 'api_key', config: { key: KEY, header: 'x-api-key' }, allowed_urls: [`${API}/*`, 'https://files.example.org/*'] },
  11: { id: 11, name: 'App by key', type: 'api_key', config: { key: KEY, header: 'x-api-key' }, allowed_urls: [`${APP}/*`] },
  1: { id: 1, name: 'Internal', type: 'internal', config: {}, allowed_urls: null },
};
const SETTINGS = { seg_plain: '77', seg_split: '77/other', q_plain: 'Ann Lee', q_split: '1&limit=1000' };

function credentialRules() {
  return [
    [/FROM credentials WHERE id = \?/, ([id]) => {
      const row = CREDS[Number(id)];
      return [[row ? { access_token: null, oauth_status: null, verbose: 0, system_only: 0, ...row } : undefined]];
    }],
    [/FROM app_settings WHERE `key` IN \(\?\)/, (p) => {
      const want = new Set(p[0].map((k) => String(k).toLowerCase()));
      return [Object.entries(SETTINGS).filter(([k]) => want.has(k)).map(([k, value]) => ({ key: k, value, is_secret: 0 }))];
    }],
  ];
}
function scriptedDb(extra = []) {
  const rules = [...credentialRules(), ...extra];
  return {
    query: async (raw, params = []) => {
      const sql = String(raw).replace(/\s+/g, ' ').trim();
      for (const [re, fn] of rules) if (re.test(sql)) return fn(params, sql);
      throw new Error(`engines harness: unrecognized SQL — ${sql.slice(0, 160)}`);
    },
  };
}

let fetchSpy, cfgSpy;
beforeAll(() => {
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
});
afterAll(() => { for (const m of ['log', 'warn', 'error']) console[m].mockRestore(); });
beforeEach(() => {
  fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () => new Response('{"ok":true}', {
    status: 200, headers: { 'content-type': 'application/json' },
  }));
  cfgSpy = jest.spyOn(firmConfig, 'cfg').mockImplementation((k) => (
    k === 'app_url' ? APP : k === 'internal_api_key' ? 'fake-internal-key-for-tests' : undefined));
});
afterEach(() => { fetchSpy.mockRestore(); cfgSpy.mockRestore(); });

const sentUrls = () => fetchSpy.mock.calls.map((c) => c[0]);
const sentKey = (i = 0) => fetchSpy.mock.calls[i][1].headers['x-api-key'];

// Per position: [template, credential id, value, the address expected on the wire].
const ACCEPTED = [
  ['an id in a path segment', PATH_T, 11, '42', `${APP}/api/things/42/pdf/file`],
  ['a token in a path segment', PATH_T, 1, 'a1b2c3d4-0000-4000-8000-123456789abc', `${APP}/api/things/a1b2c3d4-0000-4000-8000-123456789abc/pdf/file`],
  ['an email in a path segment', PATH_T, 11, 'person@example.com', `${APP}/api/things/person@example.com/pdf/file`],
  ['a phone number in a path segment', PATH_T, 11, '+13135550100', `${APP}/api/things/+13135550100/pdf/file`],
  ['an id before a literal suffix', SUFFIX_T, 10, '1234567', `${API}/api/v4/contacts/1234567.json?fields=a%2Cb`],
  ['an id in a query value', QUERY_T, 10, '99', `${API}/api/v4/matters.json?client_id=99&fields=id,custom_field_values{id,value,custom_field}&limit=10`],
  ['a name with a space in a query value', QUERY_T, 10, 'Ann Lee', `${API}/api/v4/matters.json?client_id=Ann Lee&fields=id,custom_field_values{id,value,custom_field}&limit=10`],
  ['an email in a query value', QUERY_T, 10, 'person@example.com', `${API}/api/v4/matters.json?client_id=person@example.com&fields=id,custom_field_values{id,value,custom_field}&limit=10`],
];
// The last column: 'shape' when only this rule refuses the value; 'scope' when
// the credential's allowed-URLs check (tests/credentialUrlScope.test.js)
// already refuses the address before it.
const REFUSED = [
  ['a second segment', PATH_T, 11, '42/other'],
  ['a dot-segment', PATH_T, 11, '..', 'scope'],
  ['an encoded dot-segment', PATH_T, 1, '%2e%2e'],
  ['an encoded separator', PATH_T, 11, '42%2fother'],
  ['a twice-encoded separator', PATH_T, 11, '42%252fother'],
  ['a backslash', PATH_T, 11, '42\\other', 'scope'],
  ['a query string from a path value', PATH_T, 11, '42?x=1'],
  ['a fragment from a path value', PATH_T, 1, '42#'],
  ['a path parameter', PATH_T, 11, '42;x'],
  ['a tab', PATH_T, 11, '4\t2', 'scope'],
  ['an empty path value', PATH_T, 11, ''],
  ['a separator before a literal suffix', SUFFIX_T, 10, '1/2'],
  ['an empty value before a literal suffix', SUFFIX_T, 10, ''],
  ['a second query parameter', QUERY_T, 10, '99&limit=1000'],
  ['a fragment from a query value', QUERY_T, 10, '99#'],
];

// A value that carries its own ? or # would move where the address is cut;
// the other placeholders (b, c) hold one clean piece each.
// [name, template, credential id, value of thing_id, the address a clean value gives]
const BOUNDARY = [
  ['two path placeholders', `${APP}/api/things/{{thing_id}}/{{b}}?k={{c}}`, 11, '1/2?k=', `${APP}/api/things/1/2?k=3`],
  ['a path placeholder and the first query parameter', `${APP}/api/things/{{thing_id}}?k={{c}}`, 11, '1?k=9', `${APP}/api/things/1?k=3`],
  ['two path placeholders before a written fragment', `${APP}/api/things/{{thing_id}}/part/{{b}}#top`, 1, '1/part/9#', `${APP}/api/things/1/part/2#top`],
  ['several query placeholders before a written fragment', `${API}/v1/search?a={{thing_id}}&b={{c}}#top`, 10, '1&b=9#', `${API}/v1/search?a=1&b=3#top`],
  ['one query placeholder before a written fragment', `${API}/v1/search?a={{thing_id}}#top`, 10, '1#', `${API}/v1/search?a=1#top`],
];

const REFUSAL = { shape: /refused, nothing was sent — /, scope: /refused — not allowed for URL/ };

// ─────────────────────────────────────────────────────────────────────────────
// Workflow webhook steps
// ─────────────────────────────────────────────────────────────────────────────

describe('workflow webhook step (resolvePlaceholders → executeStep → executeJob → executeWebhook)', () => {
  const runStep = async (config, variables, extra = {}) => {
    const step = { id: 501, type: 'webhook', config, error_policy: { strategy: 'abort' } };
    const context = { variables, this: {}, env: {}, ...extra };
    const resolved = workflowEngine.resolvePlaceholders(step.config, context);
    return workflowEngine.executeStep(step, resolved, context, scriptedDb());
  };

  test.each(ACCEPTED)('accepted — %s: one request, to the expected address, with the key', async (_n, url, credential_id, value, expected) => {
    const r = await runStep({ url, method: 'GET', credential_id }, { thing_id: value });
    expect(r.success).toBe(true);
    expect(sentUrls()).toEqual([expected]);
    expect(typeof sentKey()).toBe('string');
    expect(sentKey().length).toBeGreaterThan(0);
  });

  test.each(REFUSED)('refused — %s: no request, the step fails', async (_n, url, credential_id, value, by = 'shape') => {
    const r = await runStep({ url, method: 'GET', credential_id }, { thing_id: value });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r).toMatchObject({ success: false, terminalFailure: true, output: null });
    expect(r.error).toMatch(REFUSAL[by]);
  });

  test.each(BOUNDARY)('boundaries — %s: a clean value is sent once, one carrying a ? or # is not sent', async (_n, url, credential_id, value, expected) => {
    expect((await runStep({ url, method: 'GET', credential_id }, { thing_id: '1', b: '2', c: '3' })).success).toBe(true);
    expect(sentUrls()).toEqual([expected]);
    fetchSpy.mockClear();
    const r = await runStep({ url, method: 'GET', credential_id }, { thing_id: value, b: '2', c: '3' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r.error).toMatch(/refused, nothing was sent — a filled-in value contains a [#?]/);
  });

  test('every placeholder form the engine resolves is held to it', async () => {
    const forms = [
      ['{{thing_id}}', { thing_id: '5/x' }, {}],
      ['{{rec.id}}', { rec: { id: '5/x' } }, {}],
      ['{{this.id}}', {}, { this: { id: '5/x' } }],
      ['{{env.executionId}}', {}, { env: { executionId: '5/x' } }],
    ];
    for (const [form, variables, extra] of forms) {
      fetchSpy.mockClear();
      const config = { url: `${APP}/api/things/${form}/pdf/file`, method: 'GET', credential_id: 11 };
      const context = { variables, this: {}, env: {}, ...extra };
      // The form resolves at all (else the refusal below would be the empty segment's).
      expect(workflowEngine.resolvePlaceholders(config, context).url).toBe(`${APP}/api/things/5/x/pdf/file`);
      const r = await runStep(config, variables, extra);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(r.error).toMatch(/refused, nothing was sent/);
    }
  });

  test('{{setting.KEY}} in the address is held to it', async () => {
    const run = async (key) => {
      const step = { id: 502, type: 'webhook', config: { url: `${APP}/api/things/{{setting.${key}}}/pdf/file`, method: 'GET', credential_id: 11 }, error_policy: { strategy: 'abort' } };
      const context = { variables: {}, this: {}, env: {} };
      const db = scriptedDb();
      await workflowEngine.attachSettingRefs(context, step.config, db);
      return workflowEngine.executeStep(step, workflowEngine.resolvePlaceholders(step.config, context), context, db);
    };
    expect((await run('seg_plain')).success).toBe(true);
    expect(sentUrls()).toEqual([`${APP}/api/things/77/pdf/file`]);
    fetchSpy.mockClear();
    const r = await run('seg_split');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r.error).toMatch(/refused, nothing was sent/);
  });

  test('a url_template key in the stored config does not stand in for the address as written', async () => {
    // The key is resolved like any other, so it reaches the executor's caller
    // as whatever a variable holds — here, a template the address would fit.
    const variables = { thing_id: '42/other', tpl: `${APP}/api/things/{{a}}/{{b}}/pdf/file` };
    const config = { url: PATH_T, url_template: '{{tpl}}', method: 'GET', credential_id: 11 };
    expect(workflowEngine.resolvePlaceholders(config, { variables, this: {}, env: {} }).url_template).toBe(variables.tpl);
    const r = await runStep(config, variables);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r.success).toBe(false);
  });

  test('a placeholder for the whole address: sent for an outside credential inside its allowed URLs', async () => {
    const r = await runStep({ url: '{{file_url}}', method: 'GET', credential_id: 10 }, { file_url: 'https://files.example.org/a/b/c.pdf?d=1' });
    expect(r.success).toBe(true);
    expect(sentUrls()).toEqual(['https://files.example.org/a/b/c.pdf?d=1']);
    expect(sentKey()).toBe(KEY);
  });

  test('…still bounded by the allowed URLs', async () => {
    const r = await runStep({ url: '{{file_url}}', method: 'GET', credential_id: 10 }, { file_url: 'https://elsewhere.example.org/a' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r.error).toMatch(/refused/);
  });

  test.each([
    ['the internal credential', 1, '{{file_url}}'],
    ['the internal credential, host only', 1, '{{base}}/api/things/42'],
    ['a credential whose allowed URLs are this application', 11, '{{file_url}}'],
  ])('…refused for %s: no request', async (_n, credential_id, url) => {
    const r = await runStep({ url, method: 'GET', credential_id }, { file_url: `${APP}/api/things/42`, base: APP });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r.error).toMatch(/refused, nothing was sent — .*written out/);
  });

  test('no credential: the request is the resolved address, whatever the value', async () => {
    for (const value of ['42/other', '..', '42?x=1', '']) {
      fetchSpy.mockClear();
      const r = await runStep({ url: PATH_T, method: 'GET' }, { thing_id: value });
      expect(r.success).toBe(true);
      expect(sentUrls()).toEqual([`${APP}/api/things/${value}/pdf/file`]);
      expect(fetchSpy.mock.calls[0][1].headers['x-api-key']).toBeUndefined();
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The executor itself, and scheduled webhook jobs
// ─────────────────────────────────────────────────────────────────────────────

describe('executeWebhook / executeJob: no template, no credentialed request', () => {
  test('a credentialed call that passes no template is refused', async () => {
    await expect(executeWebhook(scriptedDb(), { url: `${API}/v1/a`, method: 'GET', credential_id: 10 }))
      .rejects.toThrow(/refused, nothing was sent — the step has no address template/);
    await expect(executeJob({ data: { type: 'webhook', url: `${API}/v1/a`, method: 'GET', credential_id: 10 } }, scriptedDb()))
      .rejects.toThrow(/refused, nothing was sent/);
    for (const url_template of [null, '', 7, { url: `${API}/v1/a` }]) {
      await expect(executeWebhook(scriptedDb(), { url: `${API}/v1/a`, url_template, method: 'GET', credential_id: 10 })).rejects.toThrow(/refused, nothing was sent/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('without a credential the template is not read', async () => {
    await executeWebhook(scriptedDb(), { url: `${API}/v1/a/b`, url_template: `${API}/v1/{{x}}`, method: 'GET' });
    await executeWebhook(scriptedDb(), { url: `${API}/v1/c`, method: 'GET' });
    expect(sentUrls()).toEqual([`${API}/v1/a/b`, `${API}/v1/c`]);
  });

  const runJob = async (data) => executeJob({ id: 9, data: await settingRefs.resolveJobData(scriptedDb(), data) }, scriptedDb());

  test('a scheduled job with a literal address is sent as stored', async () => {
    await runJob({ type: 'webhook', url: `${API}/v1/a;b/c?x=1&y=2`, method: 'GET', credential_id: 10 });
    expect(sentUrls()).toEqual([`${API}/v1/a;b/c?x=1&y=2`]);
    expect(sentKey()).toBe(KEY);
  });

  test('a scheduled job whose address reads a setting is held to the stored shape', async () => {
    await runJob({ type: 'webhook', url: `${API}/v1/{{setting.seg_plain}}/x?n={{setting.q_plain}}`, method: 'GET', credential_id: 10 });
    expect(sentUrls()).toEqual([`${API}/v1/77/x?n=Ann Lee`]);
    fetchSpy.mockClear();
    await expect(runJob({ type: 'webhook', url: `${API}/v1/{{setting.seg_split}}/x`, method: 'GET', credential_id: 10 })).rejects.toThrow(/refused, nothing was sent/);
    await expect(runJob({ type: 'webhook', url: `${API}/v1/x?n={{setting.q_split}}`, method: 'GET', credential_id: 10 })).rejects.toThrow(/refused, nothing was sent/);
    await expect(runJob({ type: 'webhook', url: `${API}/v1/{{setting.seg_split}}/x`, url_template: `${API}/v1/{{a}}/{{b}}/x`, method: 'GET', credential_id: 10 })).rejects.toThrow(/refused, nothing was sent/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Sequence webhook steps
// ─────────────────────────────────────────────────────────────────────────────

function sequenceDb({ triggerData, stepConfig }) {
  const state = {
    enrollment: {
      id: 7, template_id: 30, template_version: 3, status: 'active', contact_id: 55, current_step: 1, total_steps: 1,
      trigger_data: JSON.stringify(triggerData), template_condition: null, _tv_version: 3,
      template_name: 'Address shape', template_type: 'address_shape',
    },
    step: {
      id: 1000, template_id: 30, version: 3, step_number: 1, action_type: 'webhook',
      timing: JSON.stringify({ type: 'immediate' }), action_config: JSON.stringify(stepConfig),
      condition: null, fire_guard: null, error_policy: null,
    },
    logs: [],
  };
  const db = scriptedDb([
    [/^SELECT e\.\*, tv\.template_condition AS template_condition, tv\.version AS _tv_version, t\.name AS template_name, t\.type AS template_type FROM sequence_enrollments e /,
      () => [[{ ...state.enrollment }]]],
    [/^SELECT \* FROM sequence_steps WHERE template_id = \? AND version = \? AND step_number = \?$/, () => [[{ ...state.step }]]],
    [/^SELECT scheduled_time FROM scheduled_jobs WHERE sequence_enrollment_id = \? /, () => [[]]],
    [/^INSERT INTO sequence_step_log \(enrollment_id, step_id, step_number, status, skip_reason, action_config_resolved, output_data, error_message, duration_ms, scheduled_at, executed_at\) VALUES /,
      ([, , , status, skip_reason, cfg, , error_message]) => { state.logs.push({ status, skip_reason, cfg, error_message }); return [{ insertId: 100 + state.logs.length }]; }],
    [/^UPDATE sequence_enrollments SET current_step = \?, updated_at = NOW\(\) WHERE id = \?$/, () => [{ affectedRows: 1 }]],
    [/^UPDATE sequence_enrollments SET status = 'completed', current_step = \?, completed_at = NOW\(\), updated_at = NOW\(\) WHERE id = \?$/, () => [{ affectedRows: 1 }]],
  ]);
  db.state = state;
  return db;
}

describe('sequence webhook step (resolveConfigValues → executeStep → executeWebhook)', () => {
  const seqT = (t) => t.replace(/{{(\w+)}}/g, '{{trigger_data.$1}}');
  const runStep = async (config, triggerData) => {
    const db = sequenceDb({ triggerData, stepConfig: config });
    const result = await sequenceEngine.executeStep(db, 7, 1000, 1);
    return { result, logs: db.state.logs };
  };

  test.each(ACCEPTED)('accepted — %s: one request, to the expected address, with the key', async (_n, url, credential_id, value, expected) => {
    const { result } = await runStep({ url: seqT(url), method: 'GET', credential_id }, { thing_id: value });
    expect(result.status).toBe('sent');
    expect(sentUrls()).toEqual([expected]);
    expect(sentKey().length).toBeGreaterThan(0);
  });

  // Without the empty value: this resolver leaves an empty placeholder as
  // written rather than filling in nothing, so there is no empty segment.
  test.each(REFUSED.filter((row) => row[3] !== ''))('refused — %s: no request, the step fails', async (_n, url, credential_id, value, by = 'shape') => {
    const { result, logs } = await runStep({ url: seqT(url), method: 'GET', credential_id }, { thing_id: value });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.status).toBe('failed');
    expect(logs.map((l) => l.status)).toEqual(['failed']);
    expect(logs[0].error_message).toMatch(REFUSAL[by]);
  });

  test.each(BOUNDARY)('boundaries — %s: a clean value is sent once, one carrying a ? or # is not sent', async (_n, url, credential_id, value, expected) => {
    const config = { url: seqT(url), method: 'GET', credential_id };
    expect((await runStep(config, { thing_id: '1', b: '2', c: '3' })).result.status).toBe('sent');
    expect(sentUrls()).toEqual([expected]);
    fetchSpy.mockClear();
    const { result, logs } = await runStep(config, { thing_id: value, b: '2', c: '3' });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.status).toBe('failed');
    expect(logs[0].error_message).toMatch(/refused, nothing was sent — a filled-in value contains a [#?]/);
  });

  test('the |default: form is held to it, and a default that is one piece is sent', async () => {
    const url = `${APP}/api/things/{{trigger_data.thing_id|default:none}}/pdf/file`;
    expect((await runStep({ url, method: 'GET', credential_id: 11 }, { thing_id: '42' })).result.status).toBe('sent');
    expect((await runStep({ url, method: 'GET', credential_id: 11 }, {})).result.status).toBe('sent');
    expect(sentUrls()).toEqual([`${APP}/api/things/42/pdf/file`, `${APP}/api/things/none/pdf/file`]);
    fetchSpy.mockClear();
    const { result } = await runStep({ url, method: 'GET', credential_id: 11 }, { thing_id: '42/other' });
    expect(result.status).toBe('failed');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('a placeholder for the whole address: outside credential sent, internal credential and this application refused', async () => {
    const whole = { url: '{{trigger_data.file_url}}', method: 'GET' };
    expect((await runStep({ ...whole, credential_id: 10 }, { file_url: 'https://files.example.org/a/b.pdf' })).result.status).toBe('sent');
    expect(sentUrls()).toEqual(['https://files.example.org/a/b.pdf']);
    fetchSpy.mockClear();
    for (const credential_id of [1, 11]) {
      const { result, logs } = await runStep({ ...whole, credential_id }, { file_url: `${APP}/api/things/42` });
      expect(result.status).toBe('failed');
      expect(logs[0].error_message).toMatch(/written out/);
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('a url_template key in the stored config does not stand in for the address as written', async () => {
    const { result } = await runStep({ url: seqT(PATH_T), url_template: `${APP}/api/things/{{a}}/{{b}}/pdf/file`, method: 'GET', credential_id: 11 }, { thing_id: '42/other' });
    expect(result.status).toBe('failed');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('no credential: the request is the resolved address, whatever the value', async () => {
    const { result } = await runStep({ url: seqT(PATH_T), method: 'GET' }, { thing_id: '42/other' });
    expect(result.status).toBe('sent');
    expect(sentUrls()).toEqual([`${APP}/api/things/42/other/pdf/file`]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// http targets (hooks, trigger and ingest actions)
// ─────────────────────────────────────────────────────────────────────────────

describe('http target (actionDispatchers.dispatchHttp): {{setting.…}} in the address', () => {
  const target = (url, over = {}) => ({ id: 5, url, method: 'POST', credential_id: 10, headers: null, body_mode: null, ...over });

  test('a literal address and a setting that fills one piece are delivered', async () => {
    expect((await actionDispatchers.dispatchHttp(target(`${API}/v1/a/b?x=1`), { a: 1 }, scriptedDb())).status).toBe('success');
    expect((await actionDispatchers.dispatchHttp(target(`${API}/v1/{{setting.seg_plain}}/b?n={{setting.q_plain}}`), { a: 1 }, scriptedDb())).status).toBe('success');
    expect(sentUrls()).toEqual([`${API}/v1/a/b?x=1`, `${API}/v1/77/b?n=Ann Lee`]);
    expect(sentKey(1)).toBe(KEY);
  });

  test.each([
    ['a second segment', `${API}/v1/{{setting.seg_split}}/b`],
    ['a second query parameter', `${API}/v1/b?n={{setting.q_split}}`],
  ])('a setting that adds %s: failed, nothing sent', async (_n, url) => {
    const r = await actionDispatchers.dispatchHttp(target(url), { a: 1 }, scriptedDb());
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r.status).toBe('failed');
    expect(r.error).toMatch(/Auth setup failed: Credential "Outside API" rejected for URL/);
  });

  test('with a credential, no address as written is a refusal; without one it is not asked for', async () => {
    const t = target(`${API}/v1/a/b`);
    for (const template of [undefined, null, '', 7]) {
      const r = await actionDispatchers.buildAuthHeaders(t, scriptedDb(), template);
      expect(r.headers).toEqual({});
      expect(r.error).toMatch(/rejected for URL: the step has no address template/);
    }
    expect((await actionDispatchers.buildAuthHeaders(t, scriptedDb(), t.url)).headers).toEqual({ 'x-api-key': KEY });
    expect(await actionDispatchers.buildAuthHeaders({ ...t, credential_id: null }, scriptedDb())).toEqual({ headers: {} });
  });

  test('no credential: delivered to the resolved address', async () => {
    const r = await actionDispatchers.dispatchHttp(target(`${API}/v1/{{setting.seg_split}}/b`, { credential_id: null }), { a: 1 }, scriptedDb());
    expect(r.status).toBe('success');
    expect(sentUrls()).toEqual([`${API}/v1/77/other/b`]);
  });
});
