/**
 * A request that no stored credential bounds does not reach a private or
 * internal address (lib/guardedFetch.js) — at every place such a request is
 * sent:
 *
 *   - workflow webhook steps    lib/workflow_engine.executeStep → lib/job_executor
 *                               → lib/webhookExecutor
 *   - scheduled webhook jobs    lib/settingRefs.resolveJobData → lib/job_executor
 *                               → lib/webhookExecutor
 *   - sequence webhook steps    lib/sequenceEngine.executeStep → lib/webhookExecutor
 *   - the workflow test-step route   routes/workflows.js → lib/job_executor
 *   - http targets              lib/actionDispatchers.dispatchHttp
 *   - a picture-message attachment   services/adapters/phone/ringcentral.sendMms
 *   - an email attachment by address services/adapters/email/gmail.sendEmail
 *
 * WHICH SUITE PROVES WHAT. This file proves that each of these sends through
 * guardedFetch and reports a refusal the way that engine reports any failed
 * step: each goes through its real resolver and executor, on jest's stand-in
 * transport — the host is judged by the production code against a lookup this
 * file scripts, and `fetch` is a stub, so "nothing was sent" is a count of
 * calls. It proves nothing about a real connection; that the address judged is
 * the address connected, and that a redirect is judged again on the wire, is
 * tests/guardedFetch.transport.test.js.
 *
 * A request WITH a credential is not judged here at all: its allowed URLs
 * bound it (tests/credentialUrlScope.test.js).
 *
 * Hosts, paths and the key are placeholders. No resolver is asked.
 *
 *   npx jest tests/guardedFetch.engines.test.js
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY
  || require('crypto').randomBytes(32).toString('hex');

jest.mock('../lib/taskQueue', () => ({
  ...jest.requireActual('../lib/taskQueue'),
  enqueueJobDispatch: jest.fn(async () => true),
}));
let mockAuth = null;
jest.mock('../lib/auth.jwtOrApiKey', () => jest.fn((req, _res, next) => { req.auth = mockAuth; next(); }));

const http = require('http');
const express = require('express');
const firmConfig = require('../lib/firmConfig');
const workflowEngine = require('../lib/workflow_engine');
const sequenceEngine = require('../lib/sequenceEngine');
const settingRefs = require('../lib/settingRefs');
const actionDispatchers = require('../lib/actionDispatchers');
const { executeJob } = require('../lib/job_executor');
const { executeWebhook } = require('../lib/webhookExecutor');
const ringcentral = require('../services/adapters/phone/ringcentral');
const gmail = require('../services/adapters/email/gmail');
const gf = require('../lib/guardedFetch');

const { REFUSED_MESSAGE, REFUSED_CODE } = gf;
const KEY = 'fake-key-for-tests';
const APP = 'https://app.example.com';
const API = 'https://api.example.net';
const PUBLIC = { address: '198.51.100.7', family: 4 };

// name → what it answers. A name not listed does not resolve.
const NAMES = {
  'api.jotform.com': [PUBLIC],
  'webhook.site': [PUBLIC],
  'www.randomnumberapi.com': [PUBLIC],
  'hooks.example.org': [PUBLIC, { address: '2001:db8::7', family: 6 }],
  'files.example.org': [PUBLIC],
  // A public name, an inside answer.
  'inside.example.org': [{ address: '10.0.0.8', family: 4 }],
  'mixed.example.org': [PUBLIC, { address: '192.168.4.4', family: 4 }],
  'meta.example.org': [{ address: '169.254.169.254', family: 4 }],
  'six.example.org': [{ address: 'fd00::8', family: 6 }],
  'mapped.example.org': [{ address: '::ffff:10.0.0.8', family: 6 }],
  localhost: [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }],
  // With a credential these are sent all the same: the judge is not asked.
  'api.example.net': [{ address: '10.0.0.9', family: 4 }],
  'app.example.com': [{ address: '10.0.0.10', family: 4 }],
};
let lookups;
const lookup = async (hostname) => {
  lookups.push(hostname);
  const row = NAMES[String(hostname).toLowerCase().replace(/\.$/, '')];
  if (!row) { const e = new Error(`getaddrinfo ENOTFOUND ${hostname}`); e.code = 'ENOTFOUND'; throw e; }
  return row;
};

// Every one is refused: [what, address].
const REFUSED = [
  ['private 10/8', 'http://10.0.0.8/hook'],
  ['private 172.16/12', 'https://172.16.5.5/hook'],
  ['private 192.168/16', 'http://192.168.1.20:8443/hook'],
  ['loopback', 'http://127.0.0.1:8080/api/x'],
  ['loopback by name', 'http://localhost:8080/api/x'],
  ['loopback by name, trailing dot', 'http://localhost.:8080/api/x'],
  ['link-local', 'http://169.254.169.254/latest/meta-data/'],
  ['carrier-grade NAT', 'http://100.64.1.1/hook'],
  ['unspecified', 'http://0.0.0.0:8080/hook'],
  ['IPv6 loopback', 'http://[::1]:8080/hook'],
  ['IPv6 unique-local', 'http://[fd00::8]/hook'],
  ['IPv6 link-local', 'http://[fe80::1]/hook'],
  ['IPv4-mapped IPv6', 'http://[::ffff:10.0.0.8]/hook'],
  ['IPv4-mapped IPv6, hex', 'http://[::ffff:a00:8]/hook'],
  ['NAT64 form', 'http://[64:ff9b::a00:8]/hook'],
  ['6to4 form', 'http://[2002:a00:8::1]/hook'],
  ['a decimal number', 'http://2130706433/hook'],
  ['a hex number', 'http://0x7f000001/hook'],
  ['an octal number', 'http://017700000001/hook'],
  ['a short form', 'http://127.1/hook'],
  ['a dotted address with a trailing dot', 'http://10.0.0.8./hook'],
  ['a public name that answers a private address', 'https://inside.example.org/hook'],
  ['a name with one private answer among public ones', 'https://mixed.example.org/hook'],
  ['a name that answers a link-local address', 'https://meta.example.org/hook'],
  ['a name that answers a unique-local address', 'https://six.example.org/hook'],
  ['a name that answers an IPv4-mapped private address', 'https://mapped.example.org/hook'],
];
// Every one is sent once: the shapes stored today.
const ALLOWED = [
  'https://api.jotform.com/form/123/submissions?limit=1',
  'https://webhook.site/00000000-0000-4000-8000-000000000000',
  'https://www.randomnumberapi.com/api/v1.0/random?min=1&max=10',
  'https://hooks.example.org/in',
  'http://hooks.example.org/in',            // plain http to a public host is allowed, as before
  'https://hooks.example.org:8443/in',
  'https://203.0.113.20/in',                // a public address written out
];

function scriptedDb(extra = []) {
  const CREDS = {
    10: { id: 10, name: 'Outside API', type: 'api_key', config: { key: KEY, header: 'x-api-key' }, allowed_urls: [`${API}/*`] },
    1: { id: 1, name: 'Internal', type: 'internal', config: {}, allowed_urls: null },
    2: { id: 2, name: 'Internal, by port', type: 'internal', config: {}, allowed_urls: ['http://localhost:8080/*'] },
  };
  const SETTINGS = { hook_host: 'hooks.example.org', inner_host: '10.0.0.8' };
  const rules = [
    [/FROM credentials WHERE id = \?/, ([id]) => {
      const row = CREDS[Number(id)];
      return [[row ? { access_token: null, oauth_status: null, verbose: 0, system_only: 0, ...row } : undefined]];
    }],
    [/FROM app_settings WHERE `key` IN \(\?\)/, (p) => {
      const want = new Set(p[0].map((k) => String(k).toLowerCase()));
      return [Object.entries(SETTINGS).filter(([k]) => want.has(k)).map(([k, value]) => ({ key: k, value, is_secret: 0 }))];
    }],
    ...extra,
  ];
  return {
    query: async (raw, params = []) => {
      const sql = String(raw).replace(/\s+/g, ' ').trim();
      for (const [re, fn] of rules) if (re.test(sql)) return fn(params, sql);
      throw new Error(`engines harness: unrecognized SQL — ${sql.slice(0, 160)}`);
    },
  };
}

let fetchSpy, cfgSpy;
const answer = () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
const redirectTo = (location, status = 302) => new Response(null, { status, headers: { location } });

beforeAll(() => {
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  gf._setLookupForTests(lookup);
});
afterAll(() => {
  for (const m of ['log', 'warn', 'error']) console[m].mockRestore();
  gf._resetForTests();
});
beforeEach(() => {
  lookups = [];
  fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async () => answer());
  cfgSpy = jest.spyOn(firmConfig, 'cfg').mockImplementation((k) => (
    k === 'app_url' ? APP : k === 'internal_api_key' ? 'fake-internal-key-for-tests' : undefined));
});
afterEach(() => { fetchSpy.mockRestore(); cfgSpy.mockRestore(); });

const sentUrls = () => fetchSpy.mock.calls.map((c) => c[0]);

// ─────────────────────────────────────────────────────────────────────────────
// Each place a request is sent, as [name, send(url, { method, variables })]
// → { failed: bool, error: string|null }. `variables` fill {{name}} in the
// address where that engine resolves placeholders.
// ─────────────────────────────────────────────────────────────────────────────

function sequenceDb({ triggerData, stepConfig }) {
  const state = {
    enrollment: {
      id: 7, template_id: 30, template_version: 3, status: 'active', contact_id: 55, current_step: 1, total_steps: 1,
      trigger_data: JSON.stringify(triggerData), template_condition: null, _tv_version: 3,
      template_name: 'Guarded', template_type: 'guarded',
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

let routeServer;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = scriptedDb(); next(); });
  app.use(require('../routes/workflows'));
  routeServer = app.listen(0, '127.0.0.1', done);
});
afterAll((done) => { routeServer.close(done); });
// The test's own request goes out on node's http, so the fetch stub sees only what the step sends.
function testStep(config, variables) {
  mockAuth = { type: 'jwt', userId: 1, username: 'admin', roles: ['admin', 'staff', 'attorney'] };
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({ step: { type: 'webhook', config }, variables });
    const req = http.request({ host: '127.0.0.1', port: routeServer.address().port, path: '/workflows/test-step', method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, (res) => {
      let data = '';
      res.on('data', (c) => (data += c));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data || '{}') }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

const thrown = (p) => p.then(() => ({ failed: false, error: null }), (e) => ({ failed: true, error: e.message, code: e.code }));

const SENDERS = [
  ['workflow webhook step', async (url, { method = 'POST', variables = {}, credential_id } = {}) => {
    const step = { id: 501, type: 'webhook', config: { url, method, ...(credential_id ? { credential_id } : {}) }, error_policy: { strategy: 'abort' } };
    const context = { variables, this: {}, env: {} };
    const r = await workflowEngine.executeStep(step, workflowEngine.resolvePlaceholders(step.config, context), context, scriptedDb());
    return { failed: !r.success, error: r.error || null };
  }, { placeholders: (name) => `{{${name}}}` }],
  ['scheduled webhook job', async (url, { method = 'POST', credential_id } = {}) => {
    const db = scriptedDb();
    return thrown(settingRefs.resolveJobData(db, { type: 'webhook', url, method, ...(credential_id ? { credential_id } : {}) })
      .then((data) => executeJob({ id: 9, data }, db)));
  }, { settings: true }],
  ['sequence webhook step', async (url, { method = 'POST', variables = {}, credential_id } = {}) => {
    const db = sequenceDb({ triggerData: variables, stepConfig: { url, method, ...(credential_id ? { credential_id } : {}) } });
    const result = await sequenceEngine.executeStep(db, 7, 1000, 1);
    return { failed: result.status === 'failed', error: db.state.logs[0] ? db.state.logs[0].error_message : null, status: result.status };
  }, { placeholders: (name) => `{{trigger_data.${name}}}` }],
  ['workflow test-step route', async (url, { method = 'POST', variables = {}, credential_id } = {}) => {
    const r = await testStep({ url, method, ...(credential_id ? { credential_id } : {}) }, variables);
    return { failed: r.body.success !== true, error: r.body.error || null };
  }, { placeholders: (name) => `{{${name}}}` }],
  ['http target', async (url, { method = 'POST', credential_id = null } = {}) => {
    const r = await actionDispatchers.dispatchHttp({ id: 5, url, method, credential_id, headers: null, body_mode: null }, { a: 1 }, scriptedDb());
    return { failed: r.status === 'failed', error: r.error || null, log: r };
  }, { settings: true }],
  ['executeWebhook', async (url, { method = 'POST', credential_id } = {}) => thrown(
    executeWebhook(scriptedDb(), { url, url_template: url, method, body: { a: 1 }, ...(credential_id ? { credential_id } : {}) })), {}],
];

describe.each(SENDERS)('%s, no credential', (_name, send, can) => {
  test.each(REFUSED)('%s — refused: nothing is sent and the step fails with the plain reason', async (_what, url) => {
    const r = await send(url);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r).toMatchObject({ failed: true, error: REFUSED_MESSAGE });
  });

  test.each(ALLOWED)('%s — sent once, to that address', async (url) => {
    const r = await send(url);
    expect(r).toMatchObject({ failed: false });
    expect(sentUrls()).toEqual([url]);
  });

  test('GET and DELETE are judged like the rest', async () => {
    for (const method of ['GET', 'DELETE', 'PUT', 'PATCH']) {
      expect(await send('http://10.0.0.8/hook', { method })).toMatchObject({ failed: true, error: REFUSED_MESSAGE });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('a redirect from a public address to a refused one: the first request only, and the step fails', async () => {
    for (const location of ['http://10.0.0.8/inner', 'http://localhost:8080/api/x', 'https://inside.example.org/inner', 'http://[::1]/x', 'http://2130706433/x']) {
      fetchSpy.mockClear();
      fetchSpy.mockImplementationOnce(async () => redirectTo(location, 307));
      const r = await send('https://hooks.example.org/start', { method: 'GET' });
      expect([location, r.failed, r.error]).toEqual([location, true, REFUSED_MESSAGE]);
      expect(sentUrls()).toEqual(['https://hooks.example.org/start']);
    }
  });

  test('a redirect from a public address to a public one is followed', async () => {
    fetchSpy.mockImplementationOnce(async () => redirectTo('https://files.example.org/landed'));
    const r = await send('https://hooks.example.org/start', { method: 'GET' });
    expect(r.failed).toBe(false);
    expect(sentUrls()).toEqual(['https://hooks.example.org/start', 'https://files.example.org/landed']);
    expect(lookups).toEqual(['hooks.example.org', 'files.example.org']);
  });

  test('a name that does not resolve is an ordinary failure, not this refusal', async () => {
    const r = await send('https://no-such-host.example.org/hook');
    expect(r.failed).toBe(true);
    expect(r.error).toMatch(/fetch failed/);
    expect(r.error).not.toMatch(/not allowed/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  if (can.placeholders) {
    test('a value that fills in the host, or the whole address, is judged after it is filled in', async () => {
      const ph = can.placeholders;
      const rows = [
        [`https://${ph('host')}/hook`, { host: '10.0.0.8' }],
        [`https://${ph('host')}/hook`, { host: 'localhost:8080' }],
        [`https://${ph('host')}/hook`, { host: 'inside.example.org' }],
        [`http://${ph('host')}/latest`, { host: '169.254.169.254' }],
        [ph('webhook_url'), { webhook_url: 'http://127.0.0.1:8080/api/x' }],
        [ph('webhook_url'), { webhook_url: 'https://inside.example.org/x' }],
        [ph('webhook_url'), { webhook_url: 'http://[fd00::8]/x' }],
      ];
      for (const [url, variables] of rows) {
        const r = await send(url, { variables });
        expect([url, variables, r.failed, r.error]).toEqual([url, variables, true, REFUSED_MESSAGE]);
      }
      expect(fetchSpy).not.toHaveBeenCalled();

      const ok = await send(ph('webhook_url'), { variables: { webhook_url: 'https://hooks.example.org/in?x=1' } });
      expect(ok.failed).toBe(false);
      expect(sentUrls()).toEqual(['https://hooks.example.org/in?x=1']);
    });
  }

  if (can.settings) {
    test('a setting that fills in the host is judged after it is filled in', async () => {
      const refused = await send('https://{{setting.inner_host}}/hook');
      expect(refused).toMatchObject({ failed: true, error: REFUSED_MESSAGE });
      expect(fetchSpy).not.toHaveBeenCalled();
      const ok = await send('https://{{setting.hook_host}}/in');
      expect(ok.failed).toBe(false);
      expect(sentUrls()).toEqual(['https://hooks.example.org/in']);
    });
  }
});

describe.each(SENDERS)('%s, with a credential: sent as before, never judged', (_name, send) => {
  test('an outside credential inside its allowed URLs, whatever the name answers', async () => {
    const r = await send(`${API}/v1/things?limit=1`, { method: 'GET', credential_id: 10 });
    expect(r.failed).toBe(false);
    expect(sentUrls()).toEqual([`${API}/v1/things?limit=1`]);
    expect(fetchSpy.mock.calls[0][1].headers['x-api-key']).toBe(KEY);
    expect(lookups).toEqual([]);
  });

  test('the internal credential to this application, at its address and on its own port', async () => {
    expect((await send(`${APP}/api/contacts?limit=1`, { method: 'GET', credential_id: 1 })).failed).toBe(false);
    expect((await send('http://localhost:8080/api/contacts?limit=1', { method: 'GET', credential_id: 2 })).failed).toBe(false);
    expect(sentUrls()).toEqual([`${APP}/api/contacts?limit=1`, 'http://localhost:8080/api/contacts?limit=1']);
    expect(lookups).toEqual([]);
  });
});

describe('http target: what the delivery records', () => {
  test('a refused delivery is a failed row with no response, and the reason as its error', async () => {
    const r = await actionDispatchers.dispatchHttp({ id: 5, url: 'http://10.0.0.8/hook', method: 'POST', credential_id: null, headers: null, body_mode: null }, { a: 1 }, scriptedDb());
    expect(r).toMatchObject({ target_id: 5, request_url: 'http://10.0.0.8/hook', status: 'failed', response_status: null, response_body: null, error: REFUSED_MESSAGE });
  });
});

describe('attachments fetched by address', () => {
  const mms = (attachmentUrl) => ringcentral.sendMms(scriptedDb(), { from: '2485550001', to: '3135550102', text: 't', attachmentUrl, credential: { id: 10, name: 'Outside API' } });
  const mail = (url) => gmail.sendEmail({ query: async () => [{}] }, {
    from: 'office@example.com', to: 'person@example.com', subject: 's', text: 't', attachmentUrls: [url],
    credential: { id: 77, type: 'oauth2', name: 'Mail' }, emailRow: { id: 1, email: 'office@example.com' },
  });

  test.each(REFUSED)('picture message, %s — refused, nothing fetched', async (_what, url) => {
    const r = await thrown(mms(url));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r).toEqual({ failed: true, error: REFUSED_MESSAGE, code: REFUSED_CODE });
  });

  test.each(REFUSED)('email attachment, %s — refused, nothing fetched', async (_what, url) => {
    const r = await thrown(mail(url));
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(r.failed).toBe(true);
    expect(r.error).toBe(`Attachment fetch network error for ${url}: ${REFUSED_MESSAGE}`);
  });

  test('a redirect to a refused address is refused for both', async () => {
    for (const fetchIt of [mms, mail]) {
      fetchSpy.mockClear();
      fetchSpy.mockImplementationOnce(async () => redirectTo('http://169.254.169.254/latest'));
      const r = await thrown(fetchIt('https://files.example.org/a.png'));
      expect(r.error).toContain(REFUSED_MESSAGE);
      expect(sentUrls()).toEqual(['https://files.example.org/a.png']);
    }
  });

  test('both fetches carry a time limit', async () => {
    for (const fetchIt of [mms, mail]) {
      fetchSpy.mockClear();
      await thrown(fetchIt('https://files.example.org/a.png'));
      expect(fetchSpy.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    }
  });

  test('a public address is fetched once, and what follows is the adapter\'s own business', async () => {
    for (const fetchIt of [mms, mail]) {
      fetchSpy.mockClear();
      fetchSpy.mockImplementation(async () => new Response(Buffer.from('png-bytes'), { status: 200, headers: { 'content-type': 'image/png' } }));
      const r = await thrown(fetchIt('https://files.example.org/a.png'));
      expect(sentUrls()[0]).toBe('https://files.example.org/a.png');
      expect(String(r.error)).not.toContain('not allowed');
    }
  });
});
