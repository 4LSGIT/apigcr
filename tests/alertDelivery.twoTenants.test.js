// tests/alertDelivery.twoTenants.test.js
//
/**
 * Tenancy T8d-3 lane C — lib/alerting.js with TWO tenants in the registry:
 * DELIVERY FOLLOWS THE HANDLE. (One tenant: the capture in
 * tests/alertTenant1.delivery.capture.test.js, recorded before the slice.)
 *
 * The real lib/alerting.js, lib/alertLastResort.js, lib/firmConfig.js,
 * lib/firmTime.js, lib/publicHosts.js, lib/deepLinks.js, lib/platformDb.js
 * and lib/tenant.js. Recorders stand in for the pool, the two senders, the
 * CTA mint, the send gate and fetch — and each recorder notes the AMBIENT
 * tenant at the moment it is called, which is what "delivered as" means: every
 * setting, sender, link and closed-hours answer downstream is read from it.
 *
 * lib/tenantDb is the real module with one seam: the second tenant's handle
 * is a recording object here, since a real one needs a credential and a
 * server (getDb(second) returns it and tenantOf() knows it; everything else,
 * tenantFor included, is the real code).
 *
 * WHAT IS LOCKED
 *   1. a critical on the PLATFORM handle raised from inside tenant 2's
 *      context is delivered as tenant 1 — sender, links, queries; and one on
 *      tenant 2's handle raised from tenant 1's context (or none) as tenant 2;
 *   2. a handle nobody handed out: the ambient tenant's; with two tenants and
 *      no ambient it is REFUSED — the row is still written, nothing is sent as
 *      a guess, the last resort is paged, runErrorSweep rejects
 *      ALERT_HANDLE_UNOWNED before any query;
 *   3. a tenant's undelivered critical spends that tenant's last-resort slot,
 *      never the platform's (and the other way round), and the page's body is
 *      the same content-free body;
 *   4. closed hours: a tenant whose time zone is not known (unset, or its
 *      settings not read yet) has its digest HELD — no email, no text, no
 *      heartbeat, the send gate not asked — and the platform sink is told the
 *      code and the tenant's id; an urgent (critical) digest still goes; a
 *      tenant with a zone is asked through the gate as itself. The implicit
 *      tenant is never asked for a zone here.
 *
 * Every name, address and number is invented; hosts are *.example.test (and
 * the firm's own 4lsg.com for tenant 1); the webhook URL is a fake.
 * Mutation-checked by jest exit code (T8d-3 lane C report).
 *
 * Run: npx jest tests/alertDelivery.twoTenants.test.js
 */
'use strict';

const FAKE_URL = 'https://lr-hook.example.invalid/catch/FAKE';
const FIXED = new Date('2026-01-02T03:04:05Z');

const mockEvents = [];
const mockLabels = new WeakMap();
const mockLabel = (db) => mockLabels.get(db) || '?';
const mockAmbient = () => { const t = require('../lib/tenant').current(); return t ? t.id : null; };
const mockCtl = { emailFails: false, smsFails: false, gate: null, mints: 0 };
const mockCache = {
  platform: { email_automations: 'auto@4lsg.com', app_url: 'https://app.4lsg.com', firm_name: 'Firm One' },
  two: { email_automations: 'auto@second.example.test', app_url: 'https://app.second.example.test', firm_name: 'Firm Two' },
};
const mockState = {
  platform: { script: [], settings: {}, hang: false },
  two: { script: [], settings: {}, hang: false },
};

function mockMakeDb(label, stateKey = label) {
  const db = {
    query(sql, params = []) {
      const st = mockState[stateKey];
      const text = String(sql).replace(/\s+/g, ' ').trim();
      if (/FROM app_settings WHERE `key` IN/.test(text)) {
        if (st.hang) return new Promise(() => {});          // settings never read (bounded: nothing awaits it here)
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
const mockPlatformDb = mockMakeDb('platform');
const mockTwoDb = mockMakeDb('two');

jest.mock('../startup/db', () => mockPlatformDb);
jest.mock('../startup/dbReadonly', () => ({ __pool: 'never used' }));
jest.mock('../startup/dbReport', () => ({ __pool: 'never used' }));
jest.mock('../lib/tenantDb', () => {
  const real = jest.requireActual('../lib/tenantDb');
  const isTwo = (t) => !!t && t.id === 2 && require('../lib/tenant').isTenant(t);
  return Object.freeze({
    ...real,
    getDb: (t) => (isTwo(t) ? mockTwoDb : real.getDb(t)),
    tenantOf: (h) => (h === mockTwoDb ? require('../lib/tenant').all().find((t) => t.id === 2) || null : real.tenantOf(h)),
  });
});
// PC2.5: the platform sweep's last step, the schema drift watch — a recorder here (its own rules:
// tests/schemaDriftWatch.test.js). What this suite locks is WHEN the sweep calls it and WHAT it hands it.
const mockDriftRuns = [];
const mockDriftCtl = { fails: false };
jest.mock('../services/platform/schemaDriftWatch', () => ({
  run: async (db, o) => { mockDriftRuns.push({ db, o }); if (mockDriftCtl.fails) throw Object.assign(new Error('a text nobody should print'), { code: 'INVENTED_CODE' }); return { ran: true, checked: o.tenants.length, behind: 0, raised: 0, unread: 0 }; },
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
  mintCta: jest.fn(async (db, spec) => {
    mockEvents.push({ ev: 'mint', label: mockLabel(db), amb: mockAmbient() });
    mockCtl.mints += 1;
    return { token: `TOKEN${mockCtl.mints}`, options: spec.options };
  }),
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
const { platformDb } = require('../lib/platformDb');

const T1 = tenant.implicit();
const T2 = tenant._test({ add: { id: 2, slug: 'second-firm' } });
const SU_ROW = { user: 6, user_auth: 'authorized', roles: 'su' };
const WM = JSON.stringify({ wf_step_id: 10, job_result_id: 20, seq_log_id: 30, hook_exec_id: 40, email_ingest_id: 50, phone_ingest_id: 60, campaign_sent_at: '2026-01-01 00:00:00' });
const SETTINGS = {
  platform: { alert_recipients: 'it@4lsg.com', alert_critical_sms_to: '+12485550100', sms_staff_from: '+12485550199', error_sweep_state: WM },
  two: { alert_recipients: 'it@second.example.test', alert_critical_sms_to: '+13125550100', sms_staff_from: '+13125550199', error_sweep_state: WM },
};
const alertScript = () => [
  [/INTO system_alerts/, () => [{ affectedRows: 1, insertId: 77 }]],
  [/SELECT last_alerted_at FROM alert_state/, () => [[{ last_alerted_at: null }]]],
  [/SELECT created_at FROM system_alerts WHERE id/, () => [[{ created_at: FIXED }]]],
  [/SELECT `user`, user_auth, roles FROM users/, () => [[SU_ROW]]],
];
const sweepScript = ({ severity = 'error' } = {}) => [
  [/SELECT MAX\(id\) AS m FROM/, () => [[{ m: null }]]],
  [/FROM system_alerts a LEFT JOIN alert_state/, () => [[
    { id: 502, source: 'workflow', kind: 'step_failed', group_key: 'workflow:12', severity, title: 'Workflow 12 (Invented flow) step 3 failed',
      message: 'client PLUM-ORCHARD', ref_table: 'workflow_execution_steps', ref_id: 900, context: { workflow_id: 12, execution_id: 345 }, created_at: FIXED,
      first_seen: FIXED, last_alerted_at: null, occurrence_count: 1 },
  ]]],
  [/SELECT `user`, user_auth, roles FROM users/, () => [[SU_ROW]]],
];
const CRIT = { source: 'workflow', kind: 'runaway_loop', group_key: 'workflow:12', severity: 'critical', title: 'Workflow 12 looped',
  message: 'Invented client PLUM-ORCHARD — 480 steps', context: { workflow_id: 12, execution_id: 345 }, ref_table: 'workflow_executions', ref_id: 345 };

let savedUrl;
let lines;
const realFetch = globalThis.fetch;
const settle = () => new Promise((r) => setImmediate(r));
const of = (ev) => mockEvents.filter((e) => e.ev === ev);

async function loadSettings(t, key) {
  firmConfig._test({ tenant: t, resetCache: true });
  mockState[key].hang = false;
  await firmConfig.prime(t);
}

beforeAll(async () => {
  firmConfig._test({ viaTenantDb: true });
  publicHosts._test({ viaTenantDb: true });
  await publicHosts.prime(T1);
  await publicHosts.prime(T2);
});
beforeEach(async () => {
  Object.assign(mockCtl, { emailFails: false, smsFails: false, gate: null, mints: 0 });
  mockCache.two = { email_automations: 'auto@second.example.test', app_url: 'https://app.second.example.test', firm_name: 'Firm Two', firm_timezone: 'America/Chicago' };
  for (const k of ['platform', 'two']) Object.assign(mockState[k], { script: alertScript(), settings: { ...SETTINGS[k] }, hang: false });
  await loadSettings(T1, 'platform');
  await loadSettings(T2, 'two');
  lastResort._resetForTests();
  savedUrl = process.env.ALERT_LAST_RESORT_URL;
  process.env.ALERT_LAST_RESORT_URL = FAKE_URL;   // a fake; the real value is never read here
  global.fetch = jest.fn(async (url, init) => {
    mockEvents.push({ ev: 'fetch', fake: url === FAKE_URL, amb: mockAmbient(), body: JSON.parse(init.body) });
    return { status: 200 };
  });
  lines = [];
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation((...a) => { lines.push(a.map((x) => (x instanceof Error ? x.message : String(x))).join(' ')); });
  mockEvents.length = 0;
});
afterEach(() => {
  if (savedUrl === undefined) delete process.env.ALERT_LAST_RESORT_URL; else process.env.ALERT_LAST_RESORT_URL = savedUrl;
  jest.restoreAllMocks();
});
afterAll(() => { if (realFetch) global.fetch = realFetch; else delete global.fetch; });

test('the harness: two tenants, each handle known as its tenant\'s, an unowned one as nobody\'s', () => {
  expect(tenant.all().map((t) => t.id)).toEqual([1, 2]);
  expect(platformDb()).toBe(mockPlatformDb);
  expect(tenantDb.tenantOf(platformDb())).toBe(T1);
  expect(tenantDb.getDb(T2)).toBe(mockTwoDb);
  expect(tenantDb.tenantOf(mockTwoDb)).toBe(T2);
  expect(tenantDb.tenantOf(mockMakeDb('unowned', 'two'))).toBe(null);
});

// ── 1. delivery follows the handle ──────────────────────────────────────────

describe('a critical is delivered as the tenant that owns the handle', () => {
  const ENTRIES = [
    ['no ambient', (fn) => fn()],
    ['inside tenant 1', (fn) => tenant.run(T1, fn)],
    ['inside tenant 2', (fn) => tenant.run(T2, fn)],
  ];

  test.each(ENTRIES)('the platform handle, %s: tenant 1\'s sender, recipients, link — every read as tenant 1', async (_n, enter) => {
    await enter(() => alerting.alert(platformDb(), CRIT));
    await settle();
    expect(of('email')).toHaveLength(1);
    const { label, amb, msg } = of('email')[0];
    expect([label, amb]).toEqual(['platform', 1]);
    expect(msg.from).toBe('auto@4lsg.com');
    expect(msg.to).toBe('it@4lsg.com');
    expect(msg.html).toContain('https://app.4lsg.com/');
    expect(msg.html).not.toContain('second.example.test');
    expect(of('mint').map((e) => [e.label, e.amb])).toEqual([['platform', 1]]);
    // every statement on the platform handle; those of the delivery, as tenant 1
    expect(new Set(of('q').map((e) => e.label))).toEqual(new Set(['platform']));
    const delivery = of('q').slice(of('q').findIndex((e) => /SELECT created_at FROM system_alerts/.test(e.text)));
    expect(delivery.length).toBeGreaterThan(3);
    expect(new Set(delivery.map((e) => e.amb))).toEqual(new Set([1]));
    expect(of('fetch')).toHaveLength(0);
  });

  test.each(ENTRIES)('tenant 2\'s handle, %s: tenant 2\'s sender, recipients, link — every read as tenant 2', async (_n, enter) => {
    await enter(() => alerting.alert(tenantDb.getDb(T2), CRIT));
    await settle();
    expect(of('email')).toHaveLength(1);
    const { label, amb, msg } = of('email')[0];
    expect([label, amb]).toEqual(['two', 2]);
    expect(msg.from).toBe('auto@second.example.test');
    expect(msg.to).toBe('it@second.example.test');
    expect(msg.html).toContain('https://app.second.example.test/');
    expect(msg.html).not.toContain('4lsg.com');
    expect(of('mint').map((e) => [e.label, e.amb])).toEqual([['two', 2]]);
    expect(new Set(of('q').map((e) => e.label))).toEqual(new Set(['two']));
    const delivery = of('q').slice(of('q').findIndex((e) => /SELECT created_at FROM system_alerts/.test(e.text)));
    expect(new Set(delivery.map((e) => e.amb))).toEqual(new Set([2]));
  });

  test('the caller\'s own context is what it was once alert() returns', async () => {
    await tenant.run(T2, async () => {
      await alerting.alert(platformDb(), CRIT);
      expect(tenant.current()).toBe(T2);
    });
  });

  test('the text fallback is sent as the owner too', async () => {
    mockCtl.emailFails = true;
    await tenant.run(T1, () => alerting.alert(tenantDb.getDb(T2), CRIT));
    expect(of('sms').map((e) => [e.label, e.amb, e.from, e.to])).toEqual([['two', 2, '+13125550199', '+13125550100']]);
  });
});

// ── 2. a handle nobody handed out ──────────────────────────────────────────

describe('a handle nobody handed out', () => {
  test('inside tenant 2: delivered as tenant 2', async () => {
    const db = mockMakeDb('unowned', 'two');
    await tenant.run(T2, () => alerting.alert(db, CRIT));
    expect(of('email').map((e) => [e.label, e.amb, e.msg.from])).toEqual([['unowned', 2, 'auto@second.example.test']]);
    expect(of('fetch')).toHaveLength(0);
  });

  test('no ambient, two tenants, a critical: the row is written, nothing is sent as a guess, the last resort is paged from the platform\'s slot', async () => {
    const db = mockMakeDb('unowned', 'two');
    await expect(alerting.alert(db, CRIT)).resolves.toBeUndefined();
    expect(of('q').filter((e) => /INTO system_alerts/.test(e.text))).toHaveLength(1);
    expect(of('email')).toHaveLength(0);
    expect(of('sms')).toHaveLength(0);
    expect(of('mint')).toHaveLength(0);
    expect(of('q').some((e) => /app_settings/.test(e.text))).toBe(false);          // no setting read as anybody
    expect(of('fetch')).toHaveLength(1);
    expect(of('fetch')[0].fake).toBe(true);
    expect(of('fetch')[0].body.reason).toBe('delivery_path_threw');
    expect(lines.some((l) => /critical-delivery path failed: alerting\.alert: this handle was handed out for no tenant .*refused, not guessed/.test(l))).toBe(true);
    // it was the platform's slot: the platform's own next page waits, a tenant's does not
    expect(await lastResort.fire({ reason: 'email_and_sms_failed' })).toEqual({ sent: false, skipped: 'rate_limited' });
    expect((await lastResort.fire({ reason: 'email_and_sms_failed', tenantId: 2 })).sent).toBe(true);
  });

  test('no ambient, two tenants, an error: the row is written and nobody is asked whose it is', async () => {
    const db = mockMakeDb('unowned', 'two');
    await expect(alerting.alert(db, { ...CRIT, severity: 'error' })).resolves.toBeUndefined();
    expect(of('q').filter((e) => /INTO system_alerts/.test(e.text))).toHaveLength(1);
    expect(of('fetch')).toHaveLength(0);
    expect(lines.filter((l) => /refused/.test(l))).toEqual([]);
  });

  test('runErrorSweep, no ambient, two tenants: rejects ALERT_HANDLE_UNOWNED before any statement', async () => {
    const db = mockMakeDb('unowned', 'two');
    let caught = null;
    try { await alerting.runErrorSweep(db); } catch (e) { caught = e; }
    expect(caught && caught.code).toBe('ALERT_HANDLE_UNOWNED');
    expect(caught.message).toMatch(/^alerting\.runErrorSweep: /);
    expect(mockEvents).toEqual([]);
  });

  test('runErrorSweep inside tenant 2 runs as tenant 2', async () => {
    const db = mockMakeDb('unowned', 'two');
    mockState.two.script = sweepScript();
    const out = await tenant.run(T2, () => alerting.runErrorSweep(db));
    expect(out.email_sent).toBe(true);
    expect(of('gate').map((e) => [e.label, e.amb])).toEqual([['unowned', 2]]);
    expect(of('email').map((e) => [e.label, e.amb, e.msg.from])).toEqual([['unowned', 2, 'auto@second.example.test']]);
  });
});

// ── PC2.5: the schema drift watch rides the PLATFORM's sweep, and no other ──

describe('runErrorSweep and the schema drift watch', () => {
  beforeEach(() => { mockDriftRuns.length = 0; mockDriftCtl.fails = false; });
  afterAll(() => { mockDriftCtl.fails = false; });

  test('a watch that throws does not reject the sweep: a code in the log, the sweep\'s own answer whole', async () => {
    mockDriftCtl.fails = true;
    const out = await alerting.runErrorSweep(platformDb());
    expect(mockDriftRuns).toHaveLength(1);
    expect(out).not.toHaveProperty('schema_drift');
    expect(out.dry_run).toBe(false);
    expect(lines).toContain('[alerting] the schema drift watch did not run: INVENTED_CODE');
    expect(lines.join('\n')).not.toContain('a text nobody should print');
  });

  test('the platform\'s own sweep hands it tenant 1\'s handle, the other ACTIVE tenants by id and slug, and each one\'s own handle', async () => {
    const out = await alerting.runErrorSweep(platformDb());
    expect(mockDriftRuns).toHaveLength(1);
    expect(mockDriftRuns[0].db).toEqual({ reference: platformDb(), sink: platformDb() });
    expect(mockDriftRuns[0].db.reference).toBe(platformDb());
    expect(mockDriftRuns[0].db.sink).toBe(platformDb());
    expect(mockDriftRuns[0].o.tenants).toEqual([{ id: 2, slug: T2.slug }]);
    expect(mockDriftRuns[0].o.poolFor({ id: 2, slug: T2.slug })).toBe(mockTwoDb);
    expect(out.schema_drift).toEqual({ ran: true, checked: 1, behind: 0, raised: 0, unread: 0 });
    // whoever is ambient: the sweep runs as the handle's owner
    await tenant.run(T2, () => alerting.runErrorSweep(platformDb()));
    expect(mockDriftRuns).toHaveLength(2);
  });

  test('another tenant\'s sweep never calls it; neither does a dry run of the platform\'s', async () => {
    const two = await alerting.runErrorSweep(tenantDb.getDb(T2));
    await tenant.run(T1, () => alerting.runErrorSweep(tenantDb.getDb(T2)));
    const dry = await alerting.runErrorSweep(platformDb(), { dry_run: true });
    expect(mockDriftRuns).toEqual([]);
    expect(two).not.toHaveProperty('schema_drift');
    expect(dry).not.toHaveProperty('schema_drift');
  });
});

// ── 3. the last resort ─────────────────────────────────────────────────────

describe('a critical nothing delivered: whose last-resort slot', () => {
  const fail = () => { mockCtl.emailFails = true; mockCtl.smsFails = true; };

  test('tenant 2\'s spends tenant 2\'s — the platform\'s next undelivered critical still pages', async () => {
    fail();
    await alerting.alert(tenantDb.getDb(T2), CRIT);
    await alerting.alert(tenantDb.getDb(T2), { ...CRIT, group_key: 'workflow:13' });   // tenant 2 again: its slot is spent
    expect(of('fetch')).toHaveLength(1);
    await alerting.alert(platformDb(), CRIT);
    expect(of('fetch')).toHaveLength(2);
    await alerting.alert(platformDb(), { ...CRIT, group_key: 'workflow:14' });          // the platform again: its slot is spent
    expect(of('fetch')).toHaveLength(2);
    expect(lines.filter((l) => /^\[alert-last-resort\]/.test(l))).toEqual([
      '[alert-last-resort] email_and_sms_failed (tenant 2): sent status=200',
      '[alert-last-resort] rate limited (one per 15 min per process): email_and_sms_failed (tenant 2)',
      '[alert-last-resort] email_and_sms_failed: sent status=200',
      '[alert-last-resort] rate limited (one per 15 min per process): email_and_sms_failed',
    ]);
  });

  test('the platform\'s spends the platform\'s — tenant 2\'s still pages', async () => {
    fail();
    await alerting.alert(platformDb(), CRIT);
    await alerting.alert(tenantDb.getDb(T2), CRIT);
    expect(of('fetch')).toHaveLength(2);
  });

  test('the page for a tenant is the same content-free body: no tenant, no title, no group', async () => {
    fail();
    await alerting.alert(platformDb(), CRIT);
    await alerting.alert(tenantDb.getDb(T2), CRIT);
    const [a, b] = of('fetch').map((e) => e.body);
    expect(Object.keys(b).sort()).toEqual(Object.keys(a).sort());
    expect({ ...b, at: 0 }).toEqual({ ...a, at: 0 });
    expect(JSON.stringify(b)).not.toMatch(/PLUM-ORCHARD|second|Workflow|workflow:12|tenant/i);
  });

  test('a delivery path that THROWS for tenant 2 spends tenant 2\'s slot too', async () => {
    const context = { workflow_id: 12 }; context.self = context;      // cannot be serialized: the insert fails, then the email's body throws
    await tenant.run(T1, () => alerting.alert(tenantDb.getDb(T2), { ...CRIT, context }));
    expect(of('email')).toEqual([]);
    expect(of('fetch').map((e) => e.body.reason)).toEqual(['delivery_path_threw']);
    expect(lines.filter((l) => /^\[alert-last-resort\]/.test(l))).toEqual(['[alert-last-resort] delivery_path_threw (tenant 2): sent status=200']);
    expect((await lastResort.fire({ reason: 'email_and_sms_failed' })).sent).toBe(true);   // the platform's slot was not spent
  });
});

// ── 4. closed hours for a tenant whose zone is not known ───────────────────

describe('runErrorSweep: the digest and a tenant\'s time zone', () => {
  const heartbeat = () => of('q').filter((e) => /alert_last_sweep_at/.test(JSON.stringify([e.text, e.params])) && /^INSERT/i.test(e.text));
  const heldRows = () => of('q').filter((e) => e.label === 'platform' && /INTO system_alerts/.test(e.text));

  test('tenant 2 with a zone: asked through the gate as tenant 2, and the digest goes', async () => {
    mockState.two.script = sweepScript();
    const out = await alerting.runErrorSweep(tenantDb.getDb(T2));
    expect(of('gate').map((e) => [e.label, e.amb, e.opts])).toEqual([['two', 2, { purpose: 'later' }]]);
    expect(out.email_sent).toBe(true);
    expect(out).not.toHaveProperty('digest_held_reason');
    expect(of('email').map((e) => [e.label, e.amb])).toEqual([['two', 2]]);
    expect(heartbeat()).toHaveLength(1);
    expect(heldRows()).toEqual([]);
  });

  test('tenant 2 with a zone, closed: held until it opens (as for tenant 1)', async () => {
    mockState.two.script = sweepScript();
    mockCtl.gate = { state: 'closed', name: 'Invented day', until: new Date('2026-01-03T12:00:00Z') };
    const out = await alerting.runErrorSweep(tenantDb.getDb(T2));
    expect(out.digest_held_until).toBe('2026-01-03T12:00:00.000Z');
    expect(out).not.toHaveProperty('digest_held_reason');
    expect(of('email')).toEqual([]);
    expect(heartbeat()).toHaveLength(1);
  });

  test.each([
    ['its zone is not set', async () => { delete mockCache.two.firm_timezone; await loadSettings(T2, 'two'); }, 'FIRM_TZ_UNSET', 'error'],
    ['its zone is not a zone', async () => { mockCache.two.firm_timezone = 'Mars/Olympus'; await loadSettings(T2, 'two'); }, 'FIRM_TZ_UNSET', 'error'],
    ['its settings were never read', async () => { firmConfig._test({ tenant: T2, resetCache: true }); mockState.two.hang = true; }, 'FIRM_TZ_NOT_LOADED', 'warning'],
  ])('tenant 2, %s: the digest is HELD, loudly — nothing sent, no heartbeat, the platform told a code', async (_n, arrange, code, severity) => {
    await arrange();
    mockEvents.length = 0;
    mockState.two.script = sweepScript();
    const out = await tenant.run(T1, () => alerting.runErrorSweep(tenantDb.getDb(T2)));

    expect(out.digest_held_reason).toBe(code);
    expect(out.email_sent).toBe(false);
    expect(out).not.toHaveProperty('digest_held_until');
    expect(of('gate')).toEqual([]);                    // the gate would have answered "go"
    expect(of('email')).toEqual([]);
    expect(of('sms')).toEqual([]);
    expect(of('fetch')).toEqual([]);
    expect(heartbeat()).toEqual([]);                   // the firm's own stale-sweep banner
    expect(of('q').filter((e) => e.label === 'two' && /UPDATE system_alerts SET digested_at/.test(e.text))).toEqual([]);
    expect(lines).toContain(`[alerting] tenant 2: the digest is HELD — its time zone is not known (${code}), so neither are its closed hours`);

    // the platform sink: one row, codes and the tenant's id
    const rows = heldRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].text).toMatch(/^INSERT IGNORE INTO system_alerts/);
    const p = JSON.stringify(rows[0].params);
    expect(p).toContain('"tenant_digest_held"');
    expect(p).toContain('"tenant_digest_held:2"');
    expect(p).toContain(`"${severity}"`);
    expect(p).toContain(`tenant_digest_held:2:${code}:${new Date().toISOString().slice(0, 10)}`);
    expect(p).toContain(`code ${code}; tenant 2.`);
    expect(p).not.toMatch(/PLUM-ORCHARD|second-firm|second\.example|Workflow 12|Invented|Firm Two/);
  });

  test('tenant 2, zone not set, but a CRITICAL is waiting in the digest: it goes now (never waits on closed hours)', async () => {
    delete mockCache.two.firm_timezone; await loadSettings(T2, 'two');
    mockEvents.length = 0;
    mockState.two.script = sweepScript({ severity: 'critical' });
    const out = await alerting.runErrorSweep(tenantDb.getDb(T2));
    expect(out.email_sent).toBe(true);
    expect(out).not.toHaveProperty('digest_held_reason');
    expect(of('email').map((e) => [e.label, e.amb])).toEqual([['two', 2]]);
    expect(of('gate')).toEqual([]);
    expect(heldRows()).toEqual([]);
  });

  test('tenant 2, zone not set, a dry run or nothing to send: not held, nobody told', async () => {
    delete mockCache.two.firm_timezone; await loadSettings(T2, 'two');
    mockEvents.length = 0;
    mockState.two.script = sweepScript();
    const dry = await alerting.runErrorSweep(tenantDb.getDb(T2), { dry_run: true });
    expect(dry).not.toHaveProperty('digest_held_reason');
    mockState.two.script = [[/SELECT MAX\(id\) AS m FROM/, () => [[{ m: null }]]]];
    const idle = await alerting.runErrorSweep(tenantDb.getDb(T2));
    expect(idle).not.toHaveProperty('digest_held_reason');
    expect(heldRows()).toEqual([]);
    expect(heartbeat()).toHaveLength(1);              // the idle sweep was healthy
  });

  test('the implicit tenant is never asked for a zone here: with none readable it is still asked through the gate, and a failed question still sends', async () => {
    const firmTime = require('../lib/firmTime');
    const spy = jest.spyOn(firmTime, 'firmTzFor');
    mockState.platform.script = sweepScript();
    const gate = require('../services/sendGate');
    gate.check.mockImplementationOnce(async (db, opts) => { mockEvents.push({ ev: 'gate', label: mockLabel(db), amb: mockAmbient(), opts }); throw new Error('the closed-day question failed (invented)'); });
    const out = await tenant.run(T2, () => alerting.runErrorSweep(platformDb()));
    expect(spy).not.toHaveBeenCalled();
    expect(of('gate').map((e) => [e.label, e.amb])).toEqual([['platform', 1]]);
    expect(out.email_sent).toBe(true);
    expect(of('email').map((e) => [e.label, e.amb, e.msg.from])).toEqual([['platform', 1, 'auto@4lsg.com']]);
    expect(lines).toContain('[alerting] closed-day check failed (sending): the closed-day question failed (invented)');
  });
});
