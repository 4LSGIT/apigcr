// tests/alertTenant1.delivery.capture.test.js
//
/**
 * Tenancy T8d-3 lane C — with ONE tenant (the implicit one, MASTER_DATABASE
 * unset: production today) lib/alerting.js and lib/alertLastResort.js do what
 * they did before the slice. PROVEN BY CAPTURE, not asserted:
 *
 *   tests/fixtures/alertTenant1.delivery.base.json was RECORDED BY THIS FILE
 *   on the commit before the slice (411b3ce, `T8D3C_CAPTURE_RECORD=1 npx jest
 *   tests/alertTenant1.delivery.capture.test.js`). This suite replays the
 *   same scenarios against the code of the commit it runs on and compares
 *   every scenario whole.
 *
 * Each scenario is run four ways — on the platform's handle and on a handle
 * nobody handed out, each with no ambient tenant and inside the implicit
 * tenant's — and all four must equal the one recording.
 *
 * A SCENARIO is the ordered list of everything the code did at its
 * boundaries: every statement on the handle it was given (text and
 * parameters), every email and text message handed to the senders, every CTA
 * minted, every question to the send gate, every request to the last-resort
 * webhook, every console line — and what the call returned. So "the same
 * rows, the same columns, the same group_key bytes, the same emails, the same
 * order of queries" is one equality per scenario.
 *
 * REAL: lib/alerting, lib/alertLastResort, lib/deepLinks, lib/ctaLinks,
 * lib/firmConfig and lib/publicHosts (reading the implicit tenant's settings
 * through lib/tenantDb, as production does), lib/tenant, lib/tenantDb,
 * lib/tenantDefaults, lib/auth.superuser. RECORDERS at the process boundary:
 * the pool module (startup/db), services/emailService, services/phoneService,
 * services/ctaService (mintCta), services/sendGate (check) and global fetch.
 * The two config caches' own background reads are not part of a scenario
 * (they are timed, not caused by the call).
 *
 * ONE STATEMENT LATER THAN THE RECORDING, declared rather than re-recorded
 * (SINCE below): every sweep that is not a dry run asks whether a mail provider
 * credential is chosen (services/mailProviderWatchService.js). None is here, so
 * that read, at the very end, is all the watch may do. AND ONE MORE after it
 * (SINCE_AUTO, tenancy E2): the sweep reads the firm's own switch
 * alert_auto_send_to_operator. It is not set here, so that read is all the
 * automatic alert report may do: no other statement, no mail.
 *
 * Clock values are masked (<iso>, <ts>, <day>, <date>); a text over 300
 * characters is kept as its length, SHA-256 and first 120 characters. Every name, address
 * and number is invented; the webhook URL is a fake. Nothing here reaches a
 * network or a database; nothing polls.
 *
 * Run: npx jest tests/alertTenant1.delivery.capture.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const FIXTURE = path.join(__dirname, 'fixtures', 'alertTenant1.delivery.base.json');
const RECORD = process.env.T8D3C_CAPTURE_RECORD === '1';
const FAKE_URL = 'https://lr-hook.example.invalid/catch/FAKE';
const FIXED = new Date('2026-01-02T03:04:05Z');

const mockEvents = [];
const mockLabels = new WeakMap();
const mockLabel = (db) => mockLabels.get(db) || '?';
const mockCtl = { emailFails: false, smsFails: false, gate: null, gateRejects: false, mints: 0 };

const MASKS = [
  [/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z/g, '<iso>'],
  [/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d/g, '<ts>'],
  [/\d{4}-\d\d-\d\d/g, '<day>'],
];
function mockMask(v) {
  if (v instanceof Date) return '<date>';
  if (typeof v === 'string') {
    const s = MASKS.reduce((x, [re, to]) => x.replace(re, to), v);
    // a long text (an email's html, a prompt) is kept as its length, its SHA-256 and its first line: equal bytes, a small fixture
    return s.length > 300 ? `<${s.length} chars, sha256 ${require('crypto').createHash('sha256').update(s).digest('hex')}> ${s.slice(0, 120)}` : s;
  }
  if (Array.isArray(v)) return v.map(mockMask);
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== undefined).map(([k, x]) => [k, mockMask(x)]));
  return v === undefined ? null : v;
}
const mockPush = (...e) => mockEvents.push(mockMask(e));

const SETTINGS_CACHE = { email_automations: 'auto@4lsg.com', app_url: 'https://app.4lsg.com', firm_name: 'Firm One' };
const HOSTS = [{ id: 1, hostname: '4lsg.com', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: null }];

/**
 * A recording handle. `script`: [regex, (params) => result] pairs tried in
 * order; `settings`: the single-key reads of lib/alerting's _getSetting.
 * `dead`: every statement throws synchronously (a database that is down).
 */
function mockMakeDb(label, { script = [], settings = {}, dead = false } = {}) {
  const db = {
    query(sql, params = []) {
      const text = String(sql).replace(/\s+/g, ' ').trim();
      // the config caches' own reads: answered, never recorded
      if (/FROM app_settings WHERE `key` IN/.test(text)) return Promise.resolve([Object.entries(SETTINGS_CACHE).map(([key, value]) => ({ key, value })), []]);
      if (/FROM hosts\b/.test(text)) return Promise.resolve([HOSTS.map((h) => ({ ...h })), []]);
      mockPush('q', label, text, params);
      if (dead) throw new Error('connect ECONNREFUSED (invented)');
      for (const [re, fn] of script) if (re.test(text)) return Promise.resolve().then(() => fn(params, text));
      if (/SELECT `value` FROM app_settings WHERE `key` = \?/.test(text)) {
        const v = settings[params[0]];
        return Promise.resolve([v == null ? [] : [{ value: v }]]);
      }
      if (/^(INSERT|UPDATE|DELETE)/i.test(text)) return Promise.resolve([{ affectedRows: 1, insertId: 77 }]);
      return Promise.resolve([[]]);
    },
  };
  mockLabels.set(db, label);
  return db;
}

// The implicit tenant's main pool: what lib/tenantDb.getDb(implicit) — and so
// lib/platformDb — hands out. Its script is swapped per scenario.
const mockPlatform = { script: [], settings: {}, dead: false };
const mockPlatformDb = (() => {
  const inner = () => mockMakeDb('platform', mockPlatform);
  const db = { query: (sql, params) => inner().query(sql, params) };
  mockLabels.set(db, 'platform');
  return db;
})();

jest.mock('../startup/db', () => mockPlatformDb);
jest.mock('../startup/dbReadonly', () => ({ __pool: 'never used' }));
jest.mock('../startup/dbReport', () => ({ __pool: 'never used' }));
jest.mock('../services/emailService', () => ({
  sendEmail: jest.fn(async (db, msg) => {
    mockPush('email', mockLabel(db), msg);
    if (mockCtl.emailFails) throw new Error('connect ETIMEDOUT (invented relay)');
    return {};
  }),
}));
jest.mock('../services/phoneService', () => ({
  sendSms: jest.fn(async (db, from, to, body, opts) => {
    mockPush('sms', mockLabel(db), from, to, body, opts);
    if (mockCtl.smsFails) throw new Error('provider 503 (invented)');
    return { id: 'sms1' };
  }),
}));
jest.mock('../services/ctaService', () => ({
  mintCta: jest.fn(async (db, spec) => {
    mockPush('mint', mockLabel(db), spec);
    mockCtl.mints += 1;
    return { token: `TOKEN${mockCtl.mints}`, options: spec.options };
  }),
}));
jest.mock('../services/sendGate', () => ({
  check: jest.fn(async (db, opts) => {
    mockPush('gate', mockLabel(db), opts);
    if (mockCtl.gateRejects) throw new Error('the closed-day question failed (invented)');
    return mockCtl.gate;
  }),
}));

const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const publicHosts = require('../lib/publicHosts');
const alerting = require('../lib/alerting');
const lastResort = require('../lib/alertLastResort');
const { platformDb } = require('../lib/platformDb');

const T1 = tenant.implicit();
const SU_ROW = { user: 6, user_auth: 'authorized', roles: 'su' };
const WM = JSON.stringify({ wf_step_id: 10, job_result_id: 20, seq_log_id: 30, hook_exec_id: 40, email_ingest_id: 50, phone_ingest_id: 60, campaign_sent_at: '2026-01-01 00:00:00' });
const SETTINGS = { alert_recipients: 'it@4lsg.com', alert_from_email: 'alerts@4lsg.com', alert_critical_sms_to: '+12485550100, +12485550101', sms_staff_from: '+12485550199', error_sweep_state: WM };

/** The statements alert() makes on its handle, answered. */
const alertScript = ({ affectedRows = 1, lastAlertedAt = null, su = true, insertThrows = false } = {}) => [
  [/INTO system_alerts/, () => { if (insertThrows) throw new Error('system_alerts is locked (invented)'); return [{ affectedRows, insertId: affectedRows ? 77 : 0 }]; }],
  [/SELECT last_alerted_at FROM alert_state/, () => [[{ last_alerted_at: lastAlertedAt }]]],
  [/SELECT created_at FROM system_alerts WHERE id/, () => [[{ created_at: FIXED }]]],
  [/SELECT `user`, user_auth, roles FROM users/, () => [su ? [{ user: 3, user_auth: 'authorized', roles: 'staff' }, SU_ROW] : []]],
];

/** runErrorSweep's statements: one failed hook execution scanned, two open groups to digest. */
const sweepScript = ({ scanThrows = false } = {}) => [
  [/FROM hook_executions/, () => { if (scanThrows) throw new Error('hook_executions is gone (invented)'); return [[{ id: 41, hook_id: 3, slug: 'intake-form', status: 'failed', error: 'target 2: HTTP 500', created_at: FIXED }]]; }],
  [/SELECT MAX\(id\) AS m FROM/, () => [[{ m: null }]]],
  [/INSERT IGNORE INTO system_alerts/, () => [{ affectedRows: 1, insertId: 501 }]],
  [/FROM system_alerts a LEFT JOIN alert_state/, () => [[
    { id: 501, source: 'hook', kind: 'delivery_failed', group_key: 'hook:intake-form', severity: 'error', title: "Hook 'intake-form' delivery failed",
      message: 'target 2: HTTP 500', ref_table: 'hook_executions', ref_id: 41, context: { hook_id: 3, slug: 'intake-form', status: 'failed' }, created_at: FIXED,
      first_seen: FIXED, last_alerted_at: null, occurrence_count: 4 },
    { id: 502, source: 'workflow', kind: 'step_failed', group_key: 'workflow:12', severity: 'error', title: 'Workflow 12 (Invented flow) step 3 failed',
      message: 'boom <b>', ref_table: 'workflow_execution_steps', ref_id: 900, context: JSON.stringify({ workflow_id: 12, execution_id: 345 }), created_at: FIXED,
      first_seen: FIXED, last_alerted_at: null, occurrence_count: 1 },
    { id: 503, source: 'app', kind: 'guest_code_saturated', group_key: 'guest_code_saturated:hooks', severity: 'warning', title: 'Code sandbox hooks lane saturated',
      message: 'one call could not get a slot', ref_table: null, ref_id: null, context: null, created_at: FIXED,
      first_seen: FIXED, last_alerted_at: null, occurrence_count: 1 },
    { id: 504, source: 'app', kind: 'route_500', group_key: 'route_500:/api/cases/:id', severity: 'error', title: '500 on GET /api/cases/:id',
      message: 'held by cooldown', ref_table: null, ref_id: null, context: null, created_at: FIXED,
      first_seen: FIXED, last_alerted_at: new Date(), occurrence_count: 9 },
  ]]],
  [/SELECT `user`, user_auth, roles FROM users/, () => [[SU_ROW]]],
];

const CRIT = { source: 'workflow', kind: 'runaway_loop', group_key: 'workflow:12', severity: 'critical', title: 'Workflow 12 looped <fast>',
  message: 'Invented client "Jane Roe" — 480 steps', context: { workflow_id: 12, execution_id: 345 }, ref_table: 'workflow_executions', ref_id: 345 };
const ERR = { source: 'app', kind: 'route_500', group_key: 'route_500:/api/cases/:id', severity: 'error', title: '500 on GET /api/cases/:id',
  message: 'Error: boom\n    at handler', context: { method: 'GET', path: '/api/cases/7', status: 500, user: 'jdoe', tenant: { id: 1, slug: '4lsg' } } };

const fixture = RECORD || !fs.existsSync(FIXTURE) ? {} : JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
const recorded = {};
let savedUrl;
const realFetch = globalThis.fetch;

beforeAll(async () => {
  firmConfig._test({ viaTenantDb: true });
  publicHosts._test({ viaTenantDb: true });
  await firmConfig.prime(T1);
  await publicHosts.prime(T1);
});
beforeEach(() => {
  mockEvents.length = 0;
  Object.assign(mockCtl, { emailFails: false, smsFails: false, gate: null, gateRejects: false, mints: 0 });
  Object.assign(mockPlatform, { script: [], settings: { ...SETTINGS }, dead: false });
  lastResort._resetForTests();
  savedUrl = process.env.ALERT_LAST_RESORT_URL;
  process.env.ALERT_LAST_RESORT_URL = FAKE_URL;   // a fake; the real value is never read here
  global.fetch = jest.fn(async (url, init) => {
    mockPush('fetch', url === FAKE_URL ? '<the fake url>' : '<another url>', { method: init.method, headers: init.headers, redirect: init.redirect, body: { ...JSON.parse(init.body), revision: '<rev>', commit: '<commit>' } });
    return { status: 200 };
  });
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation((...a) => { mockPush(m, a.map((x) => (x instanceof Error ? x.message : String(x))).join(' ')); });
});
afterEach(() => {
  if (savedUrl === undefined) delete process.env.ALERT_LAST_RESORT_URL; else process.env.ALERT_LAST_RESORT_URL = savedUrl;
  jest.restoreAllMocks();
});
afterAll(() => {
  if (realFetch) global.fetch = realFetch; else delete global.fetch;
  if (RECORD) fs.writeFileSync(FIXTURE, JSON.stringify(recorded, null, 1) + '\n');
});

/** The recording with the statement added since it was made: the last of all, after the digest and the heartbeat. */
const SINCE = "SELECT `value` FROM app_settings WHERE `key` = 'mail_provider_credential_id' LIMIT 1";
const SINCE_AUTO = 'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1';
function withWatch(name, events) {
  if (!name.startsWith('sweep | ') || name.includes('dry run')) return events;
  return [...events, ['q', 'platform', SINCE, []], ['q', 'platform', SINCE_AUTO, ['alert_auto_send_to_operator']]];
}

/**
 * Run one scenario; compare its events with the base's, or record them.
 * `as`: the label the scenario's handle carries. The fixture holds each
 * scenario ONCE, as run on the platform handle; a run on another handle must
 * equal it with that handle's label in place of 'platform' — on the base too
 * (recording compares the later entries with the first).
 */
async function scenario(name, as, run) {
  const out = await run();
  // let anything the call left detached finish (alert() awaits all it does; a bounded turn of the loop)
  await new Promise((r) => setImmediate(r));
  const got = JSON.parse(JSON.stringify({ returned: mockMask(out === undefined ? null : out), events: mockEvents }));
  const base = RECORD ? recorded : fixture;
  if (RECORD && !recorded[name]) { expect(as).toBe('platform'); recorded[name] = got; return; }
  expect(Object.keys(base)).toContain(name);
  const relabel = (e) => (['q', 'email', 'sms', 'mint', 'gate'].includes(e[0]) && e[1] === 'platform' ? [e[0], as, ...e.slice(2)] : e);
  expect(got).toEqual({ returned: base[name].returned, events: withWatch(name, base[name].events).map(relabel) });
}

const HANDLES = [
  // [label, the handle's label in the events, the handle, how the call is entered] — the first is the one recorded
  ['the platform handle, no ambient', 'platform', () => platformDb(), (fn) => fn()],
  ['the platform handle, inside the implicit tenant', 'platform', () => platformDb(), (fn) => tenant.run(T1, fn)],
  ['a handle nobody handed out, inside the implicit tenant', 'unowned', () => mockMakeDb('unowned', mockPlatform), (fn) => tenant.run(T1, fn)],
  ['a handle nobody handed out, no ambient', 'unowned', () => mockMakeDb('unowned', mockPlatform), (fn) => fn()],
];

describe.each(HANDLES)('alert() on %s', (_label, as, handle, enter) => {
  const go = (name, setup, o) => test(name, () => scenario(`alert | ${name}`, as, async () => {
    setup();
    return enter(() => alerting.alert(handle(), o));
  }));

  go('an error: a row and its state, nothing sent', () => { mockPlatform.script = alertScript(); }, ERR);
  go('a warning whose dedup_key is already there: nothing more', () => { mockPlatform.script = alertScript({ affectedRows: 0 }); }, { ...ERR, severity: 'warning', dedup_key: 'app:route_500:once' });
  go('a row missing its title: logged, nothing written', () => { mockPlatform.script = alertScript(); }, { ...ERR, title: '' });
  go('a critical: buttons minted, emailed, stamped', () => { mockPlatform.script = alertScript(); }, CRIT);
  go('a critical with no SU: emailed without buttons', () => { mockPlatform.script = alertScript({ su: false }); }, CRIT);
  go('a critical with no alert_from_email: the automations sender', () => { mockPlatform.script = alertScript(); mockPlatform.settings.alert_from_email = ''; }, CRIT);
  go('a critical, email fails: texted', () => { mockPlatform.script = alertScript(); mockCtl.emailFails = true; }, CRIT);
  go('a critical, email and text fail: the last resort', () => { mockPlatform.script = alertScript(); mockCtl.emailFails = true; mockCtl.smsFails = true; }, CRIT);
  go('a critical with no recipients and no number: the last resort', () => { mockPlatform.script = alertScript(); mockPlatform.settings.alert_recipients = ''; mockPlatform.settings.alert_critical_sms_to = ''; }, CRIT);
  go('a critical alerted ten minutes ago: throttled', () => { mockPlatform.script = alertScript({ lastAlertedAt: new Date(Date.now() - 10 * 60 * 1000) }); }, CRIT);
  go('a critical whose dedup_key is already there: nothing sent', () => { mockPlatform.script = alertScript({ affectedRows: 0 }); }, { ...CRIT, dedup_key: 'workflow:runaway:345' });
  go('a critical whose insert throws: still emailed, not stamped', () => { mockPlatform.script = alertScript({ insertThrows: true }); }, CRIT);
  go('a critical on a database that is down: the last resort', () => { mockPlatform.dead = true; }, CRIT);
});

describe.each(HANDLES)('runErrorSweep() on %s', (_label, as, handle, enter) => {
  const go = (name, setup, params) => test(name, () => scenario(`sweep | ${name}`, as, async () => {
    setup();
    return enter(() => alerting.runErrorSweep(handle(), params));
  }));

  go('scan, record, digest, stamp, heartbeat', () => { mockPlatform.script = sweepScript(); });
  go('the digest email fails: one text, its stamp, no heartbeat', () => { mockPlatform.script = sweepScript(); mockCtl.emailFails = true; });
  go('the digest email fails within the text cooldown: no text', () => {
    mockPlatform.script = sweepScript(); mockCtl.emailFails = true;
    mockPlatform.settings.alert_sms_fallback_last_at = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  });
  go('the firm is closed: the digest is held', () => { mockPlatform.script = sweepScript(); mockCtl.gate = { state: 'closed', name: 'Invented day', until: new Date('2026-01-03T12:00:00Z') }; });
  go('the closed-day question fails: the digest goes', () => { mockPlatform.script = sweepScript(); mockCtl.gateRejects = true; });
  go('a scanner throws: a scan_error row, the rest goes on', () => { mockPlatform.script = sweepScript({ scanThrows: true }); });
  go('a dry run: nothing written, nothing sent', () => { mockPlatform.script = sweepScript(); }, { dry_run: true });
  go('no watermark yet: initialized and persisted', () => {
    mockPlatform.script = [[/SELECT COALESCE\(MAX\(id\), 0\) AS m FROM/, () => [[{ m: 7 }]]], ...sweepScript()];
    mockPlatform.settings.error_sweep_state = null;
  });
});

describe('alertLastResort.fire()', () => {
  test('one slot per 15 minutes; a test fire neither waits for it nor spends it', () => scenario('lastResort | the slot', 'platform', async () => {
    let t = Date.parse('2026-01-02T03:00:00Z');
    const deps = { now: () => t };
    const out = [];
    out.push(await lastResort.fire({ reason: 'email_and_sms_failed' }, deps));
    t += 60 * 1000;
    out.push(await lastResort.fire({ reason: 'delivery_path_threw' }, deps));
    out.push(await lastResort.fire({ reason: 'test' }, deps));
    out.push(await lastResort.fire({ reason: 'made up' }, deps));
    t += 14 * 60 * 1000;
    out.push(await lastResort.fire({ reason: 'delivery_path_threw' }, deps));
    out.push(await lastResort.fire({ reason: 'email_and_sms_failed' }, deps));
    return out;
  }));

  test('unset: inert, said once', () => scenario('lastResort | unset', 'platform', async () => {
    delete process.env.ALERT_LAST_RESORT_URL;
    return [await lastResort.fire({ reason: 'email_and_sms_failed' }), await lastResort.fire({ reason: 'email_and_sms_failed' })];
  }));
});

test('the fixture holds exactly the scenarios this file runs', () => {
  if (RECORD) return;
  expect(Object.keys(fixture).length).toBe(13 + 8 + 2);
});
