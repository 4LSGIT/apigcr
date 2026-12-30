// tests/alertSinkOwner.alerting.test.js
//
// Tenancy R2a — the real lib/alerting.js when the operator's alert sink is
// owned by a tenant that is NOT the environment-wired one. The three things in
// that file that are the operator's follow lib/platformDb.js sinkOwner():
//
//   1. the platform's last-resort slot is the sink owner's; the wired tenant's
//      undelivered critical then spends the wired tenant's own slot;
//   2. the notice that a tenant's digest is held is written on the sink, and
//      on no other database;
//   3. the schema drift watch runs on the sink owner's sweep alone, and is
//      handed TWO handles: `sink` (that sweep's own) and `reference`, the
//      WIRED tenant's, whoever owns the sink. The tenants compared are the
//      active ones other than the wired tenant — the sink's owner among them.
// And one thing that is the environment's and does NOT follow it: the wired
// tenant is never asked for a zone, so its digest is never held for one.
// With the seam off every one of these is what it was (the same assertions,
// the other way round, in each block).
//
// The world is production's shape: env IMPLICIT_TENANT_ID=3 (the wired tenant
// is 3), tenant 1 is `platform`, tenant 2 another firm. Recorders stand in
// for the pools, the two senders, the CTA mint, the send gate, fetch and the
// drift watch (its own rules, the two handles apart: tests/schemaDriftWatch.test.js).
// Every name, address and number is invented; the webhook address is a fake.
// Mutation-checked by jest exit code (R2a report).
//
// Run: npx jest tests/alertSinkOwner.alerting.test.js
'use strict';

process.env.IMPLICIT_TENANT_ID = '3';   // read once, when lib/tenant.js loads below; this file's own process.env

const FAKE_URL = 'https://app.4lsg.com/never-called/FAKE';
const FIXED = new Date('2026-01-02T03:04:05Z');

const mockEvents = [];
const mockLabels = new WeakMap();
const mockLabel = (db) => mockLabels.get(db) || '?';
const mockAmbient = () => { const t = require('../lib/tenant').current(); return t ? t.id : null; };
const mockCtl = { emailFails: false, smsFails: false, gate: null, mints: 0 };
const mockCache = {};
const mockState = {
  wired: { script: [], settings: {}, hang: false },
  plat: { script: [], settings: {}, hang: false },
  demo: { script: [], settings: {}, hang: false },
};

function mockMakeDb(label, stateKey = label) {
  const db = {
    query(sql, params = []) {
      const st = mockState[stateKey];
      const text = String(sql).replace(/\s+/g, ' ').trim();
      if (/FROM app_settings WHERE `key` IN/.test(text)) {
        if (st.hang) return new Promise(() => {});
        return Promise.resolve([Object.entries(mockCache[stateKey]).map(([key, value]) => ({ key, value })), []]);
      }
      if (/FROM hosts\b/.test(text)) return Promise.resolve([[], []]);
      mockEvents.push({ ev: 'q', label, amb: mockAmbient(), text, params });
      for (const [re, fn] of st.script) if (re.test(text)) return Promise.resolve().then(() => fn(params, text));
      if (/SELECT `value` FROM app_settings WHERE `key` = \?/.test(text)) {
        const v = st.settings[params[0]];
        return Promise.resolve([v == null ? [] : [{ value: v }]]);
      }
      if (/^(INSERT|UPDATE|DELETE)/i.test(text)) return Promise.resolve([{ affectedRows: 1, insertId: 77 }]);
      return Promise.resolve([[]]);
    },
  };
  mockLabels.set(db, label);
  return db;
}
const mockWiredDb = mockMakeDb('wired');
const mockPlatDb = mockMakeDb('plat');
const mockDemoDb = mockMakeDb('demo');

jest.mock('../startup/db', () => mockWiredDb);
jest.mock('../startup/dbReadonly', () => ({ __pool: 'never used' }));
jest.mock('../startup/dbReport', () => ({ __pool: 'never used' }));
jest.mock('../lib/tenantDb', () => {
  const real = jest.requireActual('../lib/tenantDb');
  const byId = (id) => require('../lib/tenant').byId(id);
  return Object.freeze({
    ...real,
    getDb: (t) => (t && t === byId(1) ? mockPlatDb : t && t === byId(2) ? mockDemoDb : real.getDb(t)),
    tenantOf: (h) => (h === mockPlatDb ? byId(1) : h === mockDemoDb ? byId(2) : real.tenantOf(h)),
  });
});
const mockDriftRuns = [];
jest.mock('../services/platform/schemaDriftWatch', () => ({
  run: async (handles, o) => { mockDriftRuns.push({ handles, o }); return { ran: true, checked: o.tenants.length, behind: 0, raised: 0, unread: 0 }; },
}));
jest.mock('../services/emailService', () => ({
  sendEmail: jest.fn(async (db, msg) => {
    mockEvents.push({ ev: 'email', label: mockLabel(db), amb: mockAmbient(), msg });
    if (mockCtl.emailFails) throw new Error('connect ETIMEDOUT (invented relay)');
    return {};
  }),
}));
jest.mock('../services/phoneService', () => ({
  sendSms: jest.fn(async (db, from, to, body) => {
    mockEvents.push({ ev: 'sms', label: mockLabel(db), amb: mockAmbient(), from, to, body });
    if (mockCtl.smsFails) throw new Error('provider 503 (invented)');
    return { id: 'sms1' };
  }),
}));
jest.mock('../services/ctaService', () => ({
  mintCta: jest.fn(async (db, spec) => { mockCtl.mints += 1; return { token: `TOKEN${mockCtl.mints}`, options: spec.options }; }),
}));
jest.mock('../services/sendGate', () => ({
  check: jest.fn(async (db, opts) => {
    mockEvents.push({ ev: 'gate', label: mockLabel(db), amb: mockAmbient(), opts });
    return mockCtl.gate;
  }),
}));

const tenant = require('../lib/tenant');
const tenantDb = require('../lib/tenantDb');
const firmConfig = require('../lib/firmConfig');
const publicHosts = require('../lib/publicHosts');
const alerting = require('../lib/alerting');
const lastResort = require('../lib/alertLastResort');
const platform = require('../lib/platformDb');

const W = tenant.implicit();
const P = tenant._test({ add: { id: 1, slug: 'platform' } });
const D = tenant._test({ add: { id: 2, slug: 'birch-firm' } });
const KEY = new Map([[W, 'wired'], [P, 'plat'], [D, 'demo']]);
const SU_ROW = { user: 6, user_auth: 'authorized', roles: 'su' };
const WM = JSON.stringify({ wf_step_id: 10, job_result_id: 20, seq_log_id: 30, hook_exec_id: 40, email_ingest_id: 50, phone_ingest_id: 60, campaign_sent_at: '2026-01-01 00:00:00' });
const settingsOf = (n) => ({ alert_recipients: `it${n}@4lsg.com`, alert_critical_sms_to: `+1248555010${n}`, sms_staff_from: `+1248555019${n}`, error_sweep_state: WM });
const alertScript = () => [
  [/INTO system_alerts/, () => [{ affectedRows: 1, insertId: 77 }]],
  [/SELECT last_alerted_at FROM alert_state/, () => [[{ last_alerted_at: null }]]],
  [/SELECT created_at FROM system_alerts WHERE id/, () => [[{ created_at: FIXED }]]],
  [/SELECT `user`, user_auth, roles FROM users/, () => [[SU_ROW]]],
];
const sweepScript = () => [
  [/SELECT MAX\(id\) AS m FROM/, () => [[{ m: null }]]],
  [/FROM system_alerts a LEFT JOIN alert_state/, () => [[
    { id: 502, source: 'workflow', kind: 'step_failed', group_key: 'workflow:12', severity: 'error', title: 'Workflow 12 (Invented flow) step 3 failed',
      message: 'client PLUM-ORCHARD', ref_table: 'workflow_execution_steps', ref_id: 900, context: { workflow_id: 12, execution_id: 345 }, created_at: FIXED,
      first_seen: FIXED, last_alerted_at: null, occurrence_count: 1 },
  ]]],
  [/SELECT `user`, user_auth, roles FROM users/, () => [[SU_ROW]]],
];
const CRIT = { source: 'workflow', kind: 'runaway_loop', group_key: 'workflow:12', severity: 'critical', title: 'Workflow 12 looped',
  message: 'Invented client PLUM-ORCHARD — 480 steps', context: { workflow_id: 12, execution_id: 345 }, ref_table: 'workflow_executions', ref_id: 345 };

const asPlatform = () => platform._test({ sinkOwner: () => tenant.platform() });
const asToday = () => platform._test({ sinkOwner: null });
let savedUrl;
let lines;
const realFetch = globalThis.fetch;
const of = (ev) => mockEvents.filter((e) => e.ev === ev);
const rowsOn = (label) => of('q').filter((e) => e.label === label && /INTO system_alerts/.test(e.text));

async function loadSettings(t) {
  firmConfig._test({ tenant: t, resetCache: true });
  mockState[KEY.get(t)].hang = false;
  await firmConfig.prime(t);
}

beforeAll(async () => {
  firmConfig._test({ viaTenantDb: true });
  publicHosts._test({ viaTenantDb: true });
  for (const t of [W, P, D]) await publicHosts.prime(t);
});
beforeEach(async () => {
  Object.assign(mockCtl, { emailFails: false, smsFails: false, gate: null, mints: 0 });
  mockCache.wired = { email_automations: 'auto@4lsg.com', app_url: 'https://app.4lsg.com', firm_name: 'Firm Three' };
  mockCache.plat = { email_automations: 'auto@4lsg.yisracase.com', app_url: 'https://4lsg.yisracase.com', firm_name: 'The Operator', firm_timezone: 'America/Chicago' };
  mockCache.demo = { email_automations: 'auto@www.4lsg.com', app_url: 'https://www.4lsg.com', firm_name: 'Firm Two', firm_timezone: 'America/Chicago' };
  for (const [t, k] of KEY) { Object.assign(mockState[k], { script: alertScript(), settings: settingsOf(t.id), hang: false }); await loadSettings(t); }
  lastResort._resetForTests();
  savedUrl = process.env.ALERT_LAST_RESORT_URL;
  process.env.ALERT_LAST_RESORT_URL = FAKE_URL;   // a fake; the real value is never read here
  global.fetch = jest.fn(async (url, init) => {
    mockEvents.push({ ev: 'fetch', fake: url === FAKE_URL, body: JSON.parse(init.body) });
    return { status: 200 };
  });
  lines = [];
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation((...a) => { lines.push(a.map((x) => (x instanceof Error ? x.message : String(x))).join(' ')); });
  mockEvents.length = 0;
  mockDriftRuns.length = 0;
});
afterEach(() => {
  asToday();
  if (savedUrl === undefined) delete process.env.ALERT_LAST_RESORT_URL; else process.env.ALERT_LAST_RESORT_URL = savedUrl;
  jest.restoreAllMocks();
});
afterAll(() => { if (realFetch) global.fetch = realFetch; else delete global.fetch; });

test('the world: wired tenant 3, platform tenant 1, another firm 2 — each handle known as its tenant\'s', () => {
  expect(tenant.all().map((t) => t.id)).toEqual([1, 2, 3]);
  expect(tenant.platform()).toBe(P);
  expect([mockWiredDb, mockPlatDb, mockDemoDb].map((h) => tenantDb.tenantOf(h))).toEqual([W, P, D]);
  expect(platform.platformDb()).toBe(mockWiredDb);
  asPlatform();
  expect(platform.platformDb()).toBe(mockPlatDb);
});

describe('a critical nothing delivered: the platform\'s last-resort slot is the sink owner\'s', () => {
  const fail = () => { mockCtl.emailFails = true; mockCtl.smsFails = true; };
  const pages = () => lines.filter((l) => /^\[alert-last-resort\]/.test(l));

  test('another owner: the owner\'s critical spends the platform\'s slot; the wired tenant\'s spends tenant 3\'s own', async () => {
    asPlatform();
    fail();
    await alerting.alert(mockPlatDb, CRIT);
    await alerting.alert(mockWiredDb, CRIT);
    expect(of('fetch')).toHaveLength(2);
    expect(pages()).toEqual([
      '[alert-last-resort] email_and_sms_failed: sent status=200',
      '[alert-last-resort] email_and_sms_failed (tenant 3): sent status=200',
    ]);
    // each slot is spent, and only its own
    expect(await lastResort.fire({ reason: 'email_and_sms_failed' })).toEqual({ sent: false, skipped: 'rate_limited' });
    expect(await lastResort.fire({ reason: 'email_and_sms_failed', tenantId: 3 })).toEqual({ sent: false, skipped: 'rate_limited' });
    expect((await lastResort.fire({ reason: 'email_and_sms_failed', tenantId: 1 })).sent).toBe(true);
  });

  test('another owner: the wired tenant\'s storm of undelivered criticals cannot spend the operator\'s page', async () => {
    asPlatform();
    fail();
    await alerting.alert(mockWiredDb, CRIT);
    await alerting.alert(mockWiredDb, { ...CRIT, group_key: 'workflow:13' });
    expect(of('fetch')).toHaveLength(1);
    await alerting.alert(mockPlatDb, CRIT);
    expect(of('fetch')).toHaveLength(2);
  });

  test('today: the wired tenant\'s critical spends the platform\'s slot, the platform tenant\'s its own', async () => {
    fail();
    await alerting.alert(mockWiredDb, CRIT);
    await alerting.alert(mockPlatDb, CRIT);
    expect(pages()).toEqual([
      '[alert-last-resort] email_and_sms_failed: sent status=200',
      '[alert-last-resort] email_and_sms_failed (tenant 1): sent status=200',
    ]);
  });

  test('another owner: a delivery path that THROWS on the wired handle spends tenant 3\'s slot too', async () => {
    asPlatform();
    const context = { workflow_id: 12 }; context.self = context;      // cannot be serialized
    await alerting.alert(mockWiredDb, { ...CRIT, context });
    expect(pages()).toEqual(['[alert-last-resort] delivery_path_threw (tenant 3): sent status=200']);
    expect((await lastResort.fire({ reason: 'email_and_sms_failed' })).sent).toBe(true);
  });
});

describe('a tenant\'s digest is held for an unknown zone: the notice goes to the sink', () => {
  async function demoHeld() {
    delete mockCache.demo.firm_timezone;
    await loadSettings(D);
    mockEvents.length = 0;
    mockState.demo.script = sweepScript();
    return alerting.runErrorSweep(mockDemoDb);
  }

  test('another owner: one coded row on the platform tenant\'s database, none on the wired tenant\'s', async () => {
    asPlatform();
    const out = await demoHeld();
    expect(out.digest_held_reason).toBe('FIRM_TZ_UNSET');
    expect(rowsOn('plat')).toHaveLength(1);
    expect(JSON.stringify(rowsOn('plat')[0].params)).toContain('"tenant_digest_held:2"');
    expect(JSON.stringify(rowsOn('plat')[0].params)).not.toMatch(/PLUM|birch|Firm Two/);
    expect(rowsOn('wired')).toEqual([]);
    expect(of('q').filter((e) => e.label === 'wired')).toEqual([]);
  });

  test('today: the row is on the wired tenant\'s database, none on the platform tenant\'s', async () => {
    await demoHeld();
    expect(rowsOn('wired')).toHaveLength(1);
    expect(JSON.stringify(rowsOn('wired')[0].params)).toContain('"tenant_digest_held:2"');
    expect(rowsOn('plat')).toEqual([]);
  });

  test('the wired tenant is never asked for a zone, whoever owns the sink: its digest goes', async () => {
    asPlatform();
    expect(mockCache.wired.firm_timezone).toBeUndefined();
    mockState.wired.script = sweepScript();
    const out = await alerting.runErrorSweep(mockWiredDb);
    expect(out).not.toHaveProperty('digest_held_reason');
    expect(out.email_sent).toBe(true);
    expect(of('email').map((e) => [e.label, e.amb])).toEqual([['wired', 3]]);
    expect(rowsOn('plat')).toEqual([]);
  });

  // What R2b has to give tenant 1 before R2c: an owner without a zone has its OWN digest held.
  test('an owner whose own zone is not set has its own digest held, and the notice is on its own database', async () => {
    asPlatform();
    delete mockCache.plat.firm_timezone;
    await loadSettings(P);
    mockEvents.length = 0;
    mockState.plat.script = sweepScript();
    const out = await alerting.runErrorSweep(mockPlatDb);
    expect(out.digest_held_reason).toBe('FIRM_TZ_UNSET');
    expect(of('email')).toEqual([]);
    expect(JSON.stringify(rowsOn('plat').map((r) => r.params))).toContain('"tenant_digest_held:1"');
    expect(rowsOn('wired')).toEqual([]);
  });
});

describe('the schema drift watch: on the sink owner\'s sweep, against the WIRED schema', () => {
  test('another owner: its sweep hands the watch its own handle as `sink` and the WIRED tenant\'s as `reference`', async () => {
    asPlatform();
    const out = await alerting.runErrorSweep(mockPlatDb);
    expect(mockDriftRuns).toHaveLength(1);
    const { handles, o } = mockDriftRuns[0];
    expect(Object.keys(handles).sort()).toEqual(['reference', 'sink']);
    expect(handles.sink).toBe(mockPlatDb);
    expect(handles.reference).toBe(mockWiredDb);
    // compared with the reference: every active tenant but the wired one — the sink's owner among them
    expect(o.tenants).toEqual([{ id: 1, slug: 'platform' }, { id: 2, slug: 'birch-firm' }]);
    expect(o.poolFor({ id: 1 })).toBe(mockPlatDb);
    expect(o.poolFor({ id: 2 })).toBe(mockDemoDb);
    expect(out.schema_drift).toEqual({ ran: true, checked: 2, behind: 0, raised: 0, unread: 0 });
  });

  test('another owner: the wired tenant\'s sweep, and any other tenant\'s, never call it; neither does a dry run of the owner\'s', async () => {
    asPlatform();
    await alerting.runErrorSweep(mockWiredDb);
    await alerting.runErrorSweep(mockDemoDb);
    await alerting.runErrorSweep(mockPlatDb, { dry_run: true });
    expect(mockDriftRuns).toEqual([]);
  });

  test('today: the wired tenant\'s sweep hands it the ONE handle as both; the platform tenant\'s sweep never calls it', async () => {
    await alerting.runErrorSweep(mockWiredDb);
    expect(mockDriftRuns).toHaveLength(1);
    expect(mockDriftRuns[0].handles.sink).toBe(mockWiredDb);
    expect(mockDriftRuns[0].handles.reference).toBe(mockWiredDb);
    expect(mockDriftRuns[0].o.tenants).toEqual([{ id: 1, slug: 'platform' }, { id: 2, slug: 'birch-firm' }]);
    mockDriftRuns.length = 0;
    await alerting.runErrorSweep(mockPlatDb);
    expect(mockDriftRuns).toEqual([]);
  });

  test('today, a handle nobody handed out, swept inside the wired tenant: that handle is both — no second lookup', async () => {
    const tx = mockMakeDb('a transaction of the wired tenant', 'wired');
    await tenant.run(W, () => alerting.runErrorSweep(tx));
    expect(mockDriftRuns).toHaveLength(1);
    expect(mockDriftRuns[0].handles.sink).toBe(tx);
    expect(mockDriftRuns[0].handles.reference).toBe(tx);
  });

  test('another owner, a handle nobody handed out, swept inside the owner: the reference is still the wired tenant\'s own handle', async () => {
    asPlatform();
    const tx = mockMakeDb('a transaction of the platform tenant', 'plat');
    await tenant.run(P, () => alerting.runErrorSweep(tx));
    expect(mockDriftRuns).toHaveLength(1);
    expect(mockDriftRuns[0].handles.sink).toBe(tx);
    expect(mockDriftRuns[0].handles.reference).toBe(mockWiredDb);
  });
});
