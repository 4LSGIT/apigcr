// tests/settingRefs.test.js
//
/**
 * {{setting.KEY}} references — lib/settingRefs.js and the three resolvers that
 * use it (RG→SB routing arc, 2026-11-30).
 *
 * WHAT IS LOCKED
 *   - The read gate is get_setting's: the key must exist spelled EXACTLY (the
 *     collation is case-insensitive, so the fake below is too), and a secret —
 *     registered OR row-flagged — never resolves.
 *   - User fields (.id/.email/.phone/.name) only on user / user_csv settings;
 *     .id = the FIRST ACTIVE user in the setting's own order, inactive skipped;
 *     the others join every active user's value with ", ".
 *   - Workflow engine: a step's references resolve in params AND set_vars; a bad
 *     reference fails the step BEFORE it runs (the function never sees a
 *     blanked config), no retries, and the step's policy decides abort vs
 *     continue. A context without attached settings resolves exactly as before.
 *   - Sequence resolver: the `setting` pseudo-table — values, user fields,
 *     |default:, json escaping; an unknown key stays unresolved (soft); a secret
 *     fails the resolve as a security error. One settings read per resolve.
 *   - Rule params_mapping: a WHOLE-string reference resolves; an embedded one is
 *     not expanded; a bad one fails the action with the message and the
 *     function is never called; no reference → no query.
 *
 * Run: npx jest tests/settingRefs.test.js
 */
'use strict';

jest.mock('../lib/taskQueue', () => ({
  enqueueJobDispatch: jest.fn(async () => false),
  ACCEL_WINDOW_MS: 90_000,
}));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(async () => {}) }));

const settingRefs = require('../lib/settingRefs');

// ── Fake settings world (MySQL-ish: key match is case-insensitive) ──────────
const SETTINGS = {
  office_alerts_to: { value: '22, 5,6' },          // registered user_csv; 22 inactive here
  default_task_assignee: { value: '5' },           // registered user
  deadline_tasks_to: { value: '' },                // registered user, blank
  email_it: { value: 'it@x.test' },                // registered email (not a user setting)
  internal_api_key: { value: 'sekret' },           // registered SECRET
  my_token: { value: 'tok', is_secret: 1 },        // unregistered, row-flagged secret
  myvar: { value: 'say "hi"' },                    // unregistered automation variable
};
const USERS = {
  5: { user: 5, email: 'sb@x.test', phone: '2485550005', user_name: 'Shoshana B', user_auth: 'authorized' },
  6: { user: 6, email: 'it@x.test', phone: '2485550006', user_name: 'Fred R', user_auth: 'authorized' },
  22: { user: 22, email: 'rg@x.test', phone: '2485550022', user_name: 'Rena G', user_auth: 'disabled' },
};

function settingsRules(counts) {
  return [
    [/FROM app_settings WHERE `key` IN \(\?\)/, (p) => {
      counts.settings++;
      const want = new Set(p[0].map((k) => k.toLowerCase()));
      return [Object.entries(SETTINGS).filter(([k]) => want.has(k.toLowerCase()))
        .map(([k, v]) => ({ key: k, value: v.value, is_secret: v.is_secret || 0 }))];
    }],
    [/FROM users WHERE user IN \(\?\) AND user_auth LIKE 'authorized%'/, (p) => {
      counts.users++;
      return [p[0].map((id) => USERS[id]).filter((u) => u && u.user_auth.startsWith('authorized'))];
    }],
  ];
}
function fakeDb(extra = []) {
  const counts = { settings: 0, users: 0, other: 0 };
  const rules = [...settingsRules(counts), ...extra];
  const db = {
    counts,
    async query(raw, params = []) {
      const sql = raw.replace(/\s+/g, ' ').trim();
      for (const [re, h] of rules) if (re.test(sql)) return h(params, sql);
      throw new Error(`unstubbed query: ${sql.slice(0, 140)}`);
    },
  };
  return db;
}

// ─────────────────────────────────────────────────────────────────────────────
describe('lib/settingRefs', () => {
  test('collectRefs walks strings, arrays and objects', () => {
    const refs = settingRefs.collectRefs({
      a: 'x {{setting.email_it}} y {{ setting.office_alerts_to.email }}',
      b: ['{{setting.myvar}}', { c: '{{other.thing}}' }],
      n: 5,
    });
    expect([...refs].sort()).toEqual(['email_it', 'myvar', 'office_alerts_to.email']);
  });

  test('values and user fields — first ACTIVE user, setting order, inactive skipped', async () => {
    const db = fakeDb();
    const map = await settingRefs.load(db, ['office_alerts_to.id', 'office_alerts_to.email',
      'office_alerts_to.phone', 'office_alerts_to.name', 'default_task_assignee.id', 'email_it', 'myvar',
      'deadline_tasks_to.id']);
    const v = (p) => settingRefs.valueFor(map, p);
    expect(v('office_alerts_to')).toEqual({ value: '22, 5,6' });
    expect(v('office_alerts_to.id')).toEqual({ value: '5' });
    expect(v('office_alerts_to.email')).toEqual({ value: 'sb@x.test, it@x.test' });
    expect(v('office_alerts_to.phone')).toEqual({ value: '2485550005, 2485550006' });
    expect(v('office_alerts_to.name')).toEqual({ value: 'Shoshana B, Fred R' });
    expect(v('default_task_assignee.id')).toEqual({ value: '5' });
    expect(v('email_it')).toEqual({ value: 'it@x.test' });
    expect(v('myvar')).toEqual({ value: 'say "hi"' });
    expect(v('deadline_tasks_to.id')).toEqual({ value: '' });     // blank → nothing
    expect(db.counts).toEqual({ settings: 1, users: 1, other: 0 });
  });

  test('the gate: exact spelling, secrets (registered or flagged), unknown keys, bad fields', async () => {
    const map = await settingRefs.load(fakeDb(), ['Office_Alerts_To', 'internal_api_key', 'my_token',
      'nope', 'email_it.email', 'office_alerts_to.fax']);
    expect(settingRefs.valueFor(map, 'Office_Alerts_To').error).toMatch(/did you mean "office_alerts_to"/);
    expect(settingRefs.valueFor(map, 'internal_api_key')).toMatchObject({ secret: true, error: expect.stringMatching(/secret/) });
    expect(settingRefs.valueFor(map, 'my_token')).toMatchObject({ secret: true });
    expect(settingRefs.valueFor(map, 'nope').error).toMatch(/no setting named "nope"/);
    expect(settingRefs.valueFor(map, 'email_it.email').error).toMatch(/needs a user setting/);
    expect(settingRefs.valueFor(map, 'office_alerts_to.fax').error).toMatch(/unknown field "\.fax"/);
    expect(settingRefs.valueFor(map, 'a.b.c').error).toMatch(/malformed/);
  });

  test('prefetch: null without references (no query); throws on the first bad one', async () => {
    const db = fakeDb();
    expect(await settingRefs.prefetch(db, { params: { to: '{{x}}' } })).toBeNull();
    expect(db.counts.settings).toBe(0);
    await expect(settingRefs.prefetch(db, { to: '{{setting.internal_api_key}}' }))
      .rejects.toThrow('{{setting.internal_api_key}}: "internal_api_key" is a secret and cannot be read by automation');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('workflow engine', () => {
  const { advanceWorkflow, resolvePlaceholders, attachSettingRefs } = require('../lib/workflow_engine');
  const EXEC_ID = 901;

  function world(stepDefs) {
    const W = {
      exec: { id: EXEC_ID, workflow_id: 1, contact_id: null, status: 'active', current_step_number: 1,
        steps_executed_count: 1, variables: {}, init_data: {}, workflow_version: 1 },
      steps: new Map(stepDefs.map((d, i) => [i + 1, {
        id: 7000 + i, workflow_id: 1, version: 1, step_number: i + 1, type: 'internal_function',
        label: null, config: JSON.stringify(d.config), error_policy: d.error_policy ? JSON.stringify(d.error_policy) : null,
      }])),
      history: [],
    };
    const engineRules = [
      [/SELECT \* FROM workflow_executions[\s\S]*FOR UPDATE/i, () => [[{ ...W.exec, variables: { ...W.exec.variables } }]]],
      [/UPDATE workflow_executions SET status = 'processing'/i, () => { W.exec.status = 'processing'; return [{ affectedRows: 1 }]; }],
      [/SELECT capture_mode FROM workflows/i, () => [[{ capture_mode: 'off' }]]],
      [/SELECT \* FROM workflow_steps WHERE workflow_id = \? AND version = \? AND step_number = \?/i, (p) => {
        const s = W.steps.get(p[2]); return [s ? [{ ...s }] : []];
      }],
      [/SELECT variables, status FROM workflow_executions WHERE id = \?/i, () => [[{ variables: { ...W.exec.variables }, status: W.exec.status }]]],
      [/SELECT variables FROM workflow_executions WHERE id = \?/i, () => [[{ variables: { ...W.exec.variables } }]]],
      [/UPDATE workflow_executions SET variables = \?/i, (p) => { W.exec.variables = JSON.parse(p[0]); return [{ affectedRows: 1 }]; }],
      [/INSERT INTO workflow_execution_steps/i, (p) => { W.history.push({ step_number: p[1], status: p[3], error: p[5] }); return [{ insertId: 1 }]; }],
      [/SET steps_executed_count = steps_executed_count \+ 1/i, () => [{ affectedRows: 1 }]],
      [/UPDATE workflow_executions SET current_step_number = \?/i, (p) => { W.exec.current_step_number = p[0]; return [{ affectedRows: 1 }]; }],
      [/UPDATE workflow_executions SET status = \?, completed_at = NOW\(\)/i, (p) => { W.exec.status = p[0]; return [{ affectedRows: 1 }]; }],
      [/UPDATE workflow_executions SET status = \?, updated_at = NOW\(\)/i, (p) => { W.exec.status = p[0]; return [{ affectedRows: 1 }]; }],
      [/SELECT COUNT\(\*\) as total/i, () => [[{ total: W.history.length, failed: W.history.filter((h) => h.status === 'failed').length }]]],
      [/SELECT status FROM workflow_executions WHERE id = \?/i, () => [[{ status: W.exec.status }]]],
      [/DELETE FROM scheduled_jobs/i, () => [{ affectedRows: 0 }]],
    ];
    const db = fakeDb(engineRules);
    db.withTransaction = async (fnTx) => fnTx(db);
    return { W, db };
  }
  const setVar = (name, value, extra = {}) => ({ ...extra, config: { function_name: 'set_var', params: { name, value }, ...(extra.config || {}) } });

  test('references resolve in params and in set_vars', async () => {
    const { W, db } = world([
      setVar('assignee', '{{setting.default_task_assignee.id}}',
        { config: { set_vars: { alertsTo: '{{setting.office_alerts_to.email}}' } } }),
    ]);
    await advanceWorkflow(EXEC_ID, db);
    expect(W.exec.variables).toMatchObject({ assignee: '5', alertsTo: 'sb@x.test, it@x.test' });
    expect(W.history.map((h) => h.status)).toEqual(['success']);
  });

  test('a bad reference fails the step before it runs; policy abort ends the run', async () => {
    const setVarFn = require('../lib/internal_functions').set_var;
    const spy = jest.spyOn(require('../lib/internal_functions'), 'set_var');
    const { W, db } = world([
      setVar('x', '{{setting.no_such_key}}', { error_policy: { strategy: 'abort' } }),
      setVar('after', 'ran'),
    ]);
    await advanceWorkflow(EXEC_ID, db);
    expect(spy).not.toHaveBeenCalled();
    expect(W.history).toEqual([{ step_number: 1, status: 'failed', error: '{{setting.no_such_key}}: no setting named "no_such_key"' }]);
    expect(W.exec.status).toBe('failed');
    expect(W.exec.variables).not.toHaveProperty('after');
    spy.mockRestore();
    expect(require('../lib/internal_functions').set_var).toBe(setVarFn);
  });

  test('…policy ignore continues with the next step; a secret is refused the same way', async () => {
    const { W, db } = world([
      setVar('x', '{{setting.internal_api_key}}', { error_policy: { strategy: 'retry_then_ignore', max_retries: 3, backoff_seconds: 30 } }),
      setVar('after', 'ran'),
    ]);
    const t0 = Date.now();
    await advanceWorkflow(EXEC_ID, db);
    expect(Date.now() - t0).toBeLessThan(5000);                 // no retry backoff
    expect(W.history.map((h) => [h.step_number, h.status])).toEqual([[1, 'failed'], [2, 'success']]);
    expect(W.history[0].error).toMatch(/is a secret/);
    expect(W.exec.variables).toEqual({ after: 'ran' });
  });

  test('{{user(PATH).FIELD}}: a variable, a csv, a setting; inactive skipped; empty → empty', async () => {
    const { W, db } = world([
      setVar('a', '{{user(apptWith).email}}', { config: { set_vars: {
        b: '{{user(team).name}}', c: '{{user(setting.office_alerts_to).id}}',
        d: 'Hi {{user( apptWith ).name}} / {{user(gone).email}}|{{user(nobody).id}}|' } } }),
    ]);
    W.exec.variables = { apptWith: 6, team: '22, 5,6', gone: 22 };
    await advanceWorkflow(EXEC_ID, db);
    expect(W.history.map((h) => [h.status, h.error])).toEqual([['success', null]]);
    expect(W.exec.variables).toMatchObject({ a: 'it@x.test', b: 'Shoshana B, Fred R', c: '5', d: 'Hi Fred R / ||' });
    expect(db.counts.users).toBe(2);               // settings' users + one query for every user() token
  });

  test('{{user(…)}} errors fail the step before it runs: not an id, bad field, malformed, this.*', async () => {
    for (const [value, re] of [
      ['{{user(who).email}}', /who holds "Stuart", not a user id/],
      ['{{user(apptWith).fax}}', /unknown field "\.fax"/],
      ['{{user(apptWith)}}', /malformed user lookup/],
      ['{{user(this.output.id).email}}', /cannot look up a user from its own result/],
      ['{{user(setting.internal_api_key).email}}', /secret/],
    ]) {
      const { W, db } = world([setVar('x', value, { error_policy: { strategy: 'abort' } })]);
      W.exec.variables = { who: 'Stuart', apptWith: 6 };
      await advanceWorkflow(EXEC_ID, db);
      expect(W.history[0].status).toBe('failed');
      expect(W.history[0].error).toMatch(re);
      expect(W.exec.variables).not.toHaveProperty('x');
    }
  });

  test('a context with no attached settings resolves exactly as before', async () => {
    const ctx = { variables: { setting: { x: 'from-var' } }, this: {}, env: {} };
    expect(resolvePlaceholders('{{setting.x}}', ctx)).toBe('from-var');
    const db = fakeDb();
    await attachSettingRefs(ctx, { v: '{{setting.myvar}}' }, db);
    expect(resolvePlaceholders('{{setting.myvar}}', ctx)).toBe('say "hi"');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('sequence resolver (services/resolverService)', () => {
  const { resolve, scanExpressionRefs } = require('../services/resolverService');

  test('values, user fields, |default:, json escape — one settings read, no row query', async () => {
    const db = fakeDb();
    const r = await resolve({
      db, escape: 'json',
      text: '{"to":"{{setting.office_alerts_to.email}}, x@y.z","a":"{{setting.default_task_assignee.id}}","v":"{{setting.myvar}}","d":"{{setting.deadline_tasks_to.id|default:none}}"}',
    });
    expect(r.status).toBe('success');
    expect(JSON.parse(r.text)).toEqual({ to: 'sb@x.test, it@x.test, x@y.z', a: '5', v: 'say "hi"', d: 'none' });
    expect(db.counts).toEqual({ settings: 1, users: 1, other: 0 });
  });

  test('alongside a real table: one row query + one settings read', async () => {
    const db = fakeDb([[/FROM `contacts`/, () => [[{ contacts__contact_id: 1, contacts__contact_fname: 'Ann' }]]]]);
    const r = await resolve({ db, text: 'Hi {{contacts.contact_fname}} — {{setting.email_it}}', refs: { contacts: { contact_id: 1 } } });
    expect(r).toMatchObject({ status: 'success', text: 'Hi Ann — it@x.test' });
  });

  test('unknown key / bad field stay unresolved (soft); a secret fails the resolve', async () => {
    const soft = await resolve({ db: fakeDb(), text: '{{setting.nope}} {{setting.email_it.id}}' });
    expect(soft.status).toBe('partial_success');
    expect(soft.unresolved.sort()).toEqual(['{{setting.email_it.id}}', '{{setting.nope}}']);
    const hard = await resolve({ db: fakeDb(), text: 'x {{setting.my_token}}' });
    expect(hard).toMatchObject({ status: 'failed', errorType: 'security', text: 'x {{setting.my_token}}' });
    expect(hard.errors[0]).toMatch(/secret/);
  });

  test('scanExpressionRefs still reports setting.* as a table ref (whitelist validators refuse it)', () => {
    expect(scanExpressionRefs('{{setting.email_it}}').refs).toEqual([{ table: 'setting', column: 'email_it' }]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('rule params_mapping (lib/actionDispatchers)', () => {
  const ad = require('../lib/actionDispatchers');

  test('a whole-string reference resolves; paths and literals unchanged; embedded text is a template (2026-12-01)', async () => {
    const db = fakeDb();
    const params = await ad.resolveParamsMappingWithSettings(db, {
      assigned_to: '{{setting.default_task_assignee.id}}',
      title: 'title',
      source: "'calendar_approaching'",
      assigned_by: 0,
      note: 'see {{setting.email_it}}',
    }, { title: 'T' });
    expect(params).toEqual({ assigned_to: '5', title: 'T', source: 'calendar_approaching', assigned_by: 0, note: 'see it@x.test' });
  });

  test('no reference → no query, same as resolveParamsMapping', async () => {
    const db = fakeDb();
    const m = { title: 'title', n: 3 };
    expect(await ad.resolveParamsMappingWithSettings(db, m, { title: 'T' })).toEqual(ad.resolveParamsMapping(m, { title: 'T' }));
    expect(db.counts.settings).toBe(0);
  });

  test('a bad reference fails the action and never calls the function', async () => {
    const fns = require('../lib/internal_functions');
    const spy = jest.spyOn(fns, 'set_var');
    const log = await ad.dispatchInternalFunction({ id: 1 },
      { function_name: 'set_var', params_mapping: { name: "'x'", value: '{{setting.internal_api_key}}' } }, {}, fakeDb());
    expect(spy).not.toHaveBeenCalled();
    expect(log).toMatchObject({ status: 'failed' });
    expect(log.error).toMatch(/params_mapping\.value \{\{setting\.internal_api_key\}\}: .*secret/);
    spy.mockRestore();
  });

  test('a good reference reaches the function', async () => {
    const fns = require('../lib/internal_functions');
    const spy = jest.spyOn(fns, 'set_var');
    const log = await ad.dispatchInternalFunction({ id: 1 },
      { function_name: 'set_var', params_mapping: { name: "'x'", value: '{{setting.office_alerts_to.id}}' } }, {}, fakeDb());
    expect(log.status).toBe('success');
    expect(spy.mock.calls[0][0]).toEqual({ name: 'x', value: '5' });
    spy.mockRestore();
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// 2026-12-01: templates in rule params_mapping, http targets, scheduled jobs
// ─────────────────────────────────────────────────────────────────────────────
describe('hookMapper templates with settings', () => {
  const { resolveTemplate, resolveBodyTemplate } = require('../services/hookMapper');

  test('{{setting.…}} with |transforms; single token keeps its value; mixed text is a string', async () => {
    const map = await settingRefs.load(fakeDb(), ['office_alerts_to.name', 'default_task_assignee.id']);
    const opts = { settings: map };
    expect(resolveTemplate('{{setting.office_alerts_to.name|uppercase}}', {}, opts)).toBe('SHOSHANA B, FRED R');
    expect(resolveTemplate('{{setting.default_task_assignee.id}}', {}, opts)).toBe('5');
    expect(resolveTemplate('To {{setting.office_alerts_to.name}} re {{name}}', { name: 'Ann' }, opts)).toBe('To Shoshana B, Fred R re Ann');
    expect(resolveBodyTemplate('{"a":"{{setting.default_task_assignee.id}}","n":"{{name}}"}', { name: 'Ann' }, opts)).toBe('{"a":"5","n":"Ann"}');
  });

  test('without settings, setting.* is an ordinary input path (mapper rules unchanged)', () => {
    expect(resolveTemplate('{{setting.x}}', { setting: { x: 'from-input' } })).toBe('from-input');
  });
});

describe('rule params_mapping templates (resolveParamsMappingWithSettings)', () => {
  const ad = require('../lib/actionDispatchers');
  const out = { subject: '  Order entered  ', items: [1, 2], from: 'Clerk', note: '{{setting.default_task_assignee.id}}' };

  test('settings + event fields in one value; single token keeps type; other values unchanged', async () => {
    const db = fakeDb();
    const p = await ad.resolveParamsMappingWithSettings(db, {
      to: '{{setting.office_alerts_to.email}}, stuart@x.test',
      subject: 'Court e-file: {{subject|trim}} (from {{from}})',
      items: '{{items}}',
      title: 'subject',
      source: "'court_efile'",
      n: 3,
    }, out);
    expect(p).toEqual({
      to: 'sb@x.test, it@x.test, stuart@x.test',
      subject: 'Court e-file: Order entered (from Clerk)',
      items: [1, 2],
      title: '  Order entered  ',
      source: 'court_efile',
      n: 3,
    });
    expect(db.counts.settings).toBe(1);
  });

  test('SINGLE PASS: event text that looks like a setting reference is delivered literally', async () => {
    const p = await ad.resolveParamsMappingWithSettings(fakeDb(), { body: 'Note: {{note}}', raw: '{{note}}' }, out);
    expect(p).toEqual({ body: 'Note: {{setting.default_task_assignee.id}}', raw: '{{setting.default_task_assignee.id}}' });
  });

  test('a template with only event fields reads no settings', async () => {
    const db = fakeDb();
    expect(await ad.resolveParamsMappingWithSettings(db, { s: 'Re: {{from}}' }, out)).toEqual({ s: 'Re: Clerk' });
    expect(db.counts.settings).toBe(0);
  });

  test('a token whose transform holds braces (regex quantifier) is still validated and resolved', async () => {
    const ok = await ad.resolveParamsMappingWithSettings(fakeDb(), { d: '{{setting.email_it|regex:(\\w{2})}}' }, out);
    expect(ok).toEqual({ d: 'it' });
    await expect(ad.resolveParamsMappingWithSettings(fakeDb(), { d: 'x {{setting.internal_api_key|regex:(\\w{3})}}' }, out))
      .rejects.toThrow(/secret/);
    await expect(ad.resolveParamsMappingWithSettings(fakeDb(), { d: '{{setting.nope|regex:a{1}}}' }, out))
      .rejects.toThrow(/no setting named "nope"/);
    await expect(ad.resolveParamsMappingWithSettings(fakeDb(), { d: '{{setting.email it}}' }, out))
      .rejects.toThrow(/malformed/);
  });

  test('a bad reference inside a template throws with the param name', async () => {
    await expect(ad.resolveParamsMappingWithSettings(fakeDb(), { to: 'x {{setting.my_token|lowercase}}' }, out))
      .rejects.toThrow(/params_mapping\.to \{\{setting\.my_token\}\}: .*secret/);
  });
});

describe('http targets (deliverHttp)', () => {
  const ad = require('../lib/actionDispatchers');
  let fetchSpy;
  beforeEach(() => {
    fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: true, status: 200, text: async () => 'ok' });
  });
  afterEach(() => fetchSpy.mockRestore());

  test('url, header values and body template read settings', async () => {
    const target = {
      id: 9, method: 'POST', url: 'https://hooks.x.test/{{setting.default_task_assignee.id}}',
      headers: JSON.stringify({ 'X-Notify': '{{setting.office_alerts_to.email}}' }),
      body_mode: 'template', body_template: '{"to":"{{setting.email_it}}","who":"{{name}}"}',
    };
    const log = await ad.dispatchHttp(target, { name: 'Ann' }, fakeDb());
    expect(log.status).toBe('success');
    const [url, opts] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://hooks.x.test/5');
    expect(opts.headers['X-Notify']).toBe('sb@x.test, it@x.test');
    expect(JSON.parse(opts.body)).toEqual({ to: 'it@x.test', who: 'Ann' });
    expect(log.request_url).toBe('https://hooks.x.test/5');
  });

  test('a bad reference fails the delivery before anything is sent', async () => {
    const log = await ad.dispatchHttp({ id: 9, url: 'https://x.test/{{setting.internal_api_key}}', headers: '{}' }, {}, fakeDb());
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(log).toMatchObject({ status: 'failed', error: expect.stringMatching(/Setting reference failed: .*secret/) });
  });

  test('no reference → no settings query, request as before', async () => {
    const db = fakeDb();
    await ad.dispatchHttp({ id: 9, url: 'https://x.test/a', headers: '{}', body_mode: 'template', body_template: '{"n":"{{name}}"}' }, { name: 'Ann' }, db);
    expect(db.counts.settings).toBe(0);
    expect(JSON.parse(fetchSpy.mock.calls[0][1].body)).toEqual({ n: 'Ann' });
  });
});

describe('scheduled jobs (resolveJobData)', () => {
  test('per type: internal_function params, webhook url/headers/body, custom_code input (never its code)', async () => {
    const db = fakeDb();
    const fnJob = { type: 'internal_function', function_name: 'send_email', params: { to: '{{setting.office_alerts_to.email}}' } };
    expect(await settingRefs.resolveJobData(db, fnJob)).toEqual({ ...fnJob, params: { to: 'sb@x.test, it@x.test' } });
    const hook = { type: 'webhook', url: 'https://x.test/{{setting.default_task_assignee.id}}', headers: { a: '{{setting.email_it}}' }, body: { b: 'x {{setting.myvar}}' } };
    expect(await settingRefs.resolveJobData(db, hook)).toEqual({ type: 'webhook', url: 'https://x.test/5', headers: { a: 'it@x.test' }, body: { b: 'x say "hi"' },
      url_template: 'https://x.test/{{setting.default_task_assignee.id}}' });
    const code = { type: 'custom_code', code: 'return "{{setting.email_it}}"', input: { to: '{{setting.email_it}}' } };
    expect(await settingRefs.resolveJobData(db, code)).toEqual({ ...code, input: { to: 'it@x.test' } });
  });

  test('other types and reference-free jobs come back as the same object, no query', async () => {
    const db = fakeDb();
    const a = { type: 'task_due_reminder', task_id: 1, x: '{{setting.email_it}}' };
    const b = { type: 'internal_function', function_name: 'x', params: { y: 1 } };
    expect(await settingRefs.resolveJobData(db, a)).toBe(a);
    expect(await settingRefs.resolveJobData(db, b)).toBe(b);
    expect(db.counts.settings).toBe(0);
  });

  // lib/credentialUrlTemplate.js: the executor compares a credentialed
  // request's url with the one stored, and refuses a job that carries none.
  test('a webhook job always carries its url as stored (url_template), whatever the stored data says', async () => {
    const db = fakeDb();
    const plain = { type: 'webhook', url: 'https://x.test/a', credential_id: 3 };
    expect(await settingRefs.resolveJobData(db, plain)).toEqual({ ...plain, url_template: 'https://x.test/a' });
    expect(db.counts.settings).toBe(0);
    const forged = { type: 'webhook', url: 'https://x.test/{{setting.myvar}}', url_template: 'https://x.test/anything' };
    expect((await settingRefs.resolveJobData(db, forged)).url_template).toBe('https://x.test/{{setting.myvar}}');
    expect((await settingRefs.resolveJobData(db, { ...plain, url_template: 'https://other.test/' })).url_template).toBe('https://x.test/a');
  });

  test('a bad reference throws', async () => {
    await expect(settingRefs.resolveJobData(fakeDb(), { type: 'internal_function', params: { to: '{{setting.nope}}' } }))
      .rejects.toThrow('{{setting.nope}}: no setting named "nope"');
  });
});


describe('sync resolveParamsMapping (previews) and quoted literals', () => {
  const ad = require('../lib/actionDispatchers');
  test('templates resolve event fields synchronously; a quoted literal with {{ stays literal; hookService delegates', async () => {
    const m = { s: 'Re: {{from}}', lit: "'Hello {{from}}'", x: '{{setting.email_it}}' };
    expect(ad.resolveParamsMapping(m, { from: 'Clerk' })).toEqual({ s: 'Re: Clerk', lit: 'Hello {{from}}', x: undefined });
    expect(require('../services/hookService').resolveParamsMapping(m, { from: 'Clerk' })).toEqual(ad.resolveParamsMapping(m, { from: 'Clerk' }));
    const withS = await ad.resolveParamsMappingWithSettings(fakeDb(), m, { from: 'Clerk' });
    expect(withS).toEqual({ s: 'Re: Clerk', lit: 'Hello {{from}}', x: 'it@x.test' });
  });
});

describe('{{user(PATH).FIELD}} in rule params_mapping templates', () => {
  const ad = require('../lib/actionDispatchers');
  const ev = { appt: { appt_with: 6 }, staff: [5, 22], note: 'x', assignees: '5,6' };

  test('event fields, array index, a setting PATH, |transforms; one users query', async () => {
    const db = fakeDb();
    const p = await ad.resolveParamsMappingWithSettings(db, {
      to: '{{user(appt.appt_with).email}}, {{user(setting.office_alerts_to).email}}',
      who: '{{user(staff.0).name|uppercase}}',
      assigned_to: '{{user(assignees).id}}',
      gone: '{{user(staff.1).email}}',
      none: 'x{{user(missing.path).phone}}y',
    }, ev);
    expect(p).toEqual({ to: 'it@x.test, sb@x.test, it@x.test', who: 'SHOSHANA B', assigned_to: '5', gone: '', none: 'xy' });
    expect(db.counts.settings).toBe(1);
  });

  test('a PATH that is not a user id, a bad field and a secret setting PATH fail the mapping', async () => {
    await expect(ad.resolveParamsMappingWithSettings(fakeDb(), { to: '{{user(note).email}}' }, ev)).rejects.toThrow(/params_mapping \{\{user\(note\)\.email\}\}: note holds "x", not a user id/);
    await expect(ad.resolveParamsMappingWithSettings(fakeDb(), { to: '{{user(appt.appt_with).fax}}' }, ev)).rejects.toThrow(/unknown field/);
    await expect(ad.resolveParamsMappingWithSettings(fakeDb(), { to: '{{user(setting.my_token).email}}' }, ev)).rejects.toThrow(/secret/);
  });

  test('a mapping with no user() token runs no users query; {{user.name}} stays an ordinary path', async () => {
    const db = fakeDb();
    expect(await ad.resolveParamsMappingWithSettings(db, { n: 'Hi {{user.name}}' }, { user: { name: 'Ann' } })).toEqual({ n: 'Hi Ann' });
    expect(db.counts.users).toBe(0);
  });
});

