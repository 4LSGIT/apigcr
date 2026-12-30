// tests/alertSinkOwner.watch.test.js
//
// Tenancy R2c — the real lib/alerting.js with the REAL lib/platformDb.js
// sinkOwner() (env ALERT_SINK, no seam), in production's shape: the wired
// tenant is 3, tenant 1 is `platform`, tenant 2 another firm.
//
// WHAT IS LOCKED
//   1. THE SINK WATCHDOG. While the platform tenant owns the sink, the WIRED
//      tenant's sweep reads ONE row of the sink — its sweep heartbeat, with a
//      time limit — and raises alert_sink_stale on ITS OWN store when that is
//      older than SINK_STALE_MS, never written, not a time, or cannot be read
//      (a refusal, or no answer inside the limit). A warning the first time;
//      an error when a sweep of this hour or the hour before found it too, or
//      when that cannot be asked. Fresh raises nothing. It is not run by any
//      other tenant's sweep, by a dry run, with the switch unset, or while
//      the sink has fallen back to the wired tenant; it never throws into
//      the sweep, whose own heartbeat and digest go as before.
//   2. A DRIFT WATCH THAT COULD NOT RUN is a row on the sink
//      (schema_drift_not_run), not only a log line: when the watch answers
//      `error` (a bad pair of handles among them) and when the reference
//      handle cannot be had. A warning, unless no check has FINISHED for more
//      than a day past the day it was due (the watch's own state row on the
//      sink, `at`): a failure that a good run follows is never an error, the
//      next day or any other. Where no check ever finished, a warning the
//      first day and an error when the day before has a not-run row; a state
//      that cannot be read is an error. A watch that ran, was not due, or is
//      switched off raises nothing and reads nothing.
//   4. A WATCHDOG THAT COULD NOT ASK (the sink's handle threw inside it)
//      does not stop the sweep, and the sweep's answer says so.
//   3. With the switch unset, the wired tenant's sweep is what it was: it
//      runs the drift watch with its one handle and asks the platform
//      tenant's database nothing.
//
// Recorders stand in for the pools, the two senders, the CTA mint, the send
// gate, fetch and the drift watch (its own rules:
// tests/schemaDriftWatch.test.js). Every name, address and number is
// invented. Mutation-checked by jest exit code (R2c report).
//
// Run: npx jest tests/alertSinkOwner.watch.test.js
'use strict';

process.env.IMPLICIT_TENANT_ID = '3';   // read once, when lib/tenant.js loads below; this file's own process.env

const FAKE_URL = 'https://app.4lsg.com/never-called/FAKE';
const FIXED = new Date('2026-01-02T03:04:05Z');

const mockEvents = [];
const mockLabels = new WeakMap();
const mockLabel = (db) => mockLabels.get(db) || '?';
const mockAmbient = () => { const t = require('../lib/tenant').current(); return t ? t.id : null; };
const mockCtl = { emailFails: false, smsFails: false, gate: null, mints: 0, drift: null, platGone: null, wiredGone: null };
const mockCache = {};
const mockState = {
  wired: { script: [], settings: {}, hang: false },
  plat: { script: [], settings: {}, hang: false },
  demo: { script: [], settings: {}, hang: false },
};

function mockMakeDb(label, stateKey = label) {
  const db = {
    query(arg, given = []) {
      const st = mockState[stateKey];
      const asObject = arg !== null && typeof arg === 'object';
      const params = asObject ? arg.values || [] : given;
      const text = String(asObject ? arg.sql : arg).replace(/\s+/g, ' ').trim();
      if (/FROM app_settings WHERE `key` IN/.test(text)) {
        if (st.hang) return new Promise(() => {});
        return Promise.resolve([Object.entries(mockCache[stateKey]).map(([key, value]) => ({ key, value })), []]);
      }
      if (/FROM hosts\b/.test(text)) return Promise.resolve([[], []]);
      mockEvents.push({ ev: 'q', label, amb: mockAmbient(), text, params, timeout: asObject ? arg.timeout : undefined });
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
    getDb: (t) => {
      if (t && t === byId(1)) { if (mockCtl.platGone) throw mockCtl.platGone; return mockPlatDb; }
      if (t && t === byId(2)) return mockDemoDb;
      if (mockCtl.wiredGone) throw mockCtl.wiredGone;
      return real.getDb(t);
    },
    tenantOf: (h) => (h === mockPlatDb ? byId(1) : h === mockDemoDb ? byId(2) : real.tenantOf(h)),
  });
});
const mockDriftRuns = [];
jest.mock('../services/platform/schemaDriftWatch', () => ({
  ...jest.requireActual('../services/platform/schemaDriftWatch'),   // STATE_KEY and CHECK_EVERY_MS are the real ones
  run: async (handles, o) => {
    mockDriftRuns.push({ handles, o });
    if (mockCtl.drift) return mockCtl.drift();
    return { ran: true, checked: o.tenants.length, behind: 0, raised: 0, unread: 0 };
  },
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

const T0 = Date.parse('2026-12-30T10:20:00.000Z');
const MIN = 60 * 1000;
const savedSink = process.env.ALERT_SINK;
// the REAL sinkOwner(): the switch, not the seam
const flip = (on) => { if (on) process.env.ALERT_SINK = 'platform'; else delete process.env.ALERT_SINK; };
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
  Object.assign(mockCtl, { emailFails: false, smsFails: false, gate: null, mints: 0, drift: null, platGone: null, wiredGone: null });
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
  jest.spyOn(Date, 'now').mockImplementation(() => T0);
  platform._test({ sinkOwner: null, reset: true });
  mockEvents.length = 0;
  mockDriftRuns.length = 0;
});
afterEach(() => {
  flip(false);
  platform._test({ sinkOwner: null, reset: true });
  if (savedUrl === undefined) delete process.env.ALERT_LAST_RESORT_URL; else process.env.ALERT_LAST_RESORT_URL = savedUrl;
  jest.restoreAllMocks();
});
afterAll(() => {
  if (realFetch) global.fetch = realFetch; else delete global.fetch;
  if (savedSink === undefined) delete process.env.ALERT_SINK; else process.env.ALERT_SINK = savedSink;
});

const BEAT = /^SELECT `value` FROM app_settings WHERE `key` = \? LIMIT 1$/;
const EARLIER = /^SELECT COUNT\(\*\) AS n FROM system_alerts WHERE dedup_key IN \(\?, \?, \?, \?\)$/;
const YESTERDAY = /^SELECT COUNT\(\*\) AS n FROM system_alerts WHERE dedup_key IN \(\?, \?\)$/;
const YESTERDAY_KEYS = ['schema_drift:not_run:warning:2026-12-29', 'schema_drift:not_run:error:2026-12-29'];
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
// when the drift watch last finished a check on a store, as its state row says
const finished = (label, msAgo, more = {}) => { mockState[label].settings.schema_drift_watch_state = JSON.stringify({ at: new Date(T0 - msAgo).toISOString(), behind: {}, unread: {}, next: null, ...more }); };
const stateReads = (label) => of('q').filter((e) => e.label === label && BEAT.test(e.text) && e.params[0] === 'schema_drift_watch_state');
const onPlat = () => of('q').filter((e) => e.label === 'plat');
// an alert row as [severity, kind, group_key, dedup_key, context]
const rowOf = (e) => [e.params[3], e.params[1], e.params[2], e.params[9], JSON.parse(e.params[6])];
const rowsOfKind = (label, kind) => rowsOn(label).filter((e) => e.params[1] === kind).map(rowOf);
const beat = (msAgo) => { mockState.plat.settings.alert_last_sweep_at = new Date(T0 - msAgo).toISOString(); };
const HOUR_KEYS = ['alert_sink:stale:warning:2026-12-30T10', 'alert_sink:stale:error:2026-12-30T10', 'alert_sink:stale:warning:2026-12-30T09', 'alert_sink:stale:error:2026-12-30T09'];

test('the world: with the switch set, the real sinkOwner() answers the platform tenant; unset, the wired one', () => {
  expect(tenant.all().map((t) => t.id)).toEqual([1, 2, 3]);
  expect(platform.sinkOwner()).toBe(W);
  flip(true);
  expect(platform.sinkOwner()).toBe(P);
  expect(platform.platformDb()).toBe(mockPlatDb);
  expect(alerting.SINK_STALE_MS).toBe(45 * MIN);
});

describe('the sink watchdog: the wired tenant\'s sweep asks whether the platform tenant\'s sweep is alive', () => {
  test('a fresh heartbeat: ONE read of the sink, with a time limit, and nothing raised', async () => {
    flip(true);
    beat(10 * MIN);
    const out = await alerting.runErrorSweep(mockWiredDb);
    expect(onPlat().map((e) => [e.text, e.params, e.timeout, e.amb])).toEqual([['SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1', ['alert_last_sweep_at'], alerting.SINK_READ_MS, 3]]);
    expect(out).not.toHaveProperty('sink_watch');
    expect(rowsOfKind('wired', 'alert_sink_stale')).toEqual([]);
    expect(rowsOn('plat')).toEqual([]);
    expect(of('q').filter((e) => EARLIER.test(e.text))).toEqual([]);
  });

  test('stale: a warning on the WIRED store the first time — codes and minutes, one row an hour', async () => {
    flip(true);
    beat(46 * MIN);
    const out = await alerting.runErrorSweep(mockWiredDb);
    expect(out.sink_watch).toEqual({ code: 'stale', minutes: 46, severity: 'warning' });
    expect(rowsOfKind('wired', 'alert_sink_stale')).toEqual([['warning', 'alert_sink_stale', 'alert_sink:stale', 'alert_sink:stale:warning:2026-12-30T10', { code: 'stale', minutes: 46 }]]);
    const row = rowsOn('wired').find((e) => e.params[1] === 'alert_sink_stale');
    expect(row.params[0]).toBe('app');
    expect(row.params[4]).toBe('The operator\'s alert sweep is not running on the platform tenant');
    expect(row.params[5]).toBe('stale: it last finished cleanly 46 minutes ago. The operator\'s alerts are written on the platform tenant\'s store, and its sweep heartbeat (alert_last_sweep_at there) is not fresh: until it is, those alerts are recorded there and nobody is mailed. Check: node scripts/tenantAlertReadiness.js --database <the platform tenant\'s schema>');
    expect(row.amb).toBe(3);
    // the earlier rows were asked for on the wired store: this hour and the hour before, both severities
    expect(of('q').filter((e) => EARLIER.test(e.text)).map((e) => [e.label, e.params])).toEqual([['wired', HOUR_KEYS]]);
    expect(rowsOn('plat')).toEqual([]);
    expect(onPlat()).toHaveLength(1);
  });

  test('the edge: exactly SINK_STALE_MS old is fresh, one millisecond more is stale', async () => {
    flip(true);
    beat(alerting.SINK_STALE_MS);
    expect(await alerting.runErrorSweep(mockWiredDb)).not.toHaveProperty('sink_watch');
    beat(alerting.SINK_STALE_MS + 1);
    expect((await alerting.runErrorSweep(mockWiredDb)).sink_watch).toMatchObject({ code: 'stale', minutes: 45 });
  });

  test.each([
    ['never written', () => { delete mockState.plat.settings.alert_last_sweep_at; }, { code: 'no_heartbeat' }],
    ['blank', () => { mockState.plat.settings.alert_last_sweep_at = '  '; }, { code: 'no_heartbeat' }],
    ['not a time', () => { mockState.plat.settings.alert_last_sweep_at = 'soon'; }, { code: 'bad_heartbeat' }],
    ['more than five minutes ahead', () => beat(-6 * MIN), { code: 'bad_heartbeat' }],
    ['the read is refused', () => { mockState.plat.script = [[BEAT, () => { throw Object.assign(new Error('SECRET-TEXT'), { code: 'ECONNREFUSED' }); }]]; }, { code: 'unread:ECONNREFUSED' }],
    ['the read fails with no code', () => { mockState.plat.script = [[BEAT, () => { throw new Error('SECRET-TEXT'); }]]; }, { code: 'unread:error' }],
  ])('%s: raised on the wired store, and the row says what is true of the alerts meanwhile', async (_name, arrange, fault) => {
    flip(true);
    beat(MIN);
    arrange();
    const out = await alerting.runErrorSweep(mockWiredDb);
    expect(out.sink_watch).toEqual({ ...fault, severity: 'warning' });
    // a heartbeat that was READ: the alerts are recorded there, unmailed. A store that did not answer: they may not be recorded at all.
    const text = rowsOn('wired').find((e) => e.params[1] === 'alert_sink_stale').params[5];
    const unread = fault.code.startsWith('unread:');
    expect(/those alerts are recorded there and nobody is mailed/.test(text)).toBe(!unread);
    expect(/could not be read\. While that store does not answer, an alert for the operator may not be recorded at all: it is then in the process log only, and nobody is mailed/.test(text)).toBe(unread);
    expect(/is not fresh/.test(text)).toBe(!unread);
    expect(text.startsWith(`${fault.code}. `)).toBe(true);
    expect(rowsOfKind('wired', 'alert_sink_stale')).toEqual([['warning', 'alert_sink_stale', 'alert_sink:stale', 'alert_sink:stale:warning:2026-12-30T10', fault]]);
    expect(JSON.stringify(rowsOn('wired').map((e) => e.params))).not.toContain('SECRET-TEXT');
    expect(rowsOn('plat')).toEqual([]);
  });

  test('a clock a little ahead is fresh', async () => {
    flip(true);
    beat(-4 * MIN);
    expect(await alerting.runErrorSweep(mockWiredDb)).not.toHaveProperty('sink_watch');
  });

  test('a sink that does not answer: the read is given up after its limit and said (SINK_READ_TIMEOUT); the sweep ends', async () => {
    flip(true);
    mockState.plat.script = [[BEAT, () => new Promise(() => {})]];
    jest.useFakeTimers({ doNotFake: ['Date', 'nextTick', 'setImmediate', 'queueMicrotask', 'performance'] });
    try {
      let out = null;
      const done = alerting.runErrorSweep(mockWiredDb).then((o) => { out = o; });
      for (let i = 0; i < 40 && out === null; i += 1) await jest.advanceTimersByTimeAsync(500);
      await done;
      expect(out.sink_watch).toEqual({ code: 'unread:SINK_READ_TIMEOUT', severity: 'warning' });
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test('a read that answers leaves no timer behind', async () => {
    flip(true);
    beat(MIN);
    const cleared = jest.spyOn(global, 'clearTimeout');
    const set = jest.spyOn(global, 'setTimeout');
    await alerting.runErrorSweep(mockWiredDb);
    const guards = set.mock.results.filter((r, i) => set.mock.calls[i][1] === alerting.SINK_READ_MS + 1000).map((r) => r.value);
    expect(guards).toHaveLength(1);
    expect(cleared.mock.calls.map(([t]) => t)).toContain(guards[0]);
  });

  test.each(HOUR_KEYS.map((k) => [k]))('found again — a row %s is there: an ERROR, with this hour\'s key', async (key) => {
    flip(true);
    beat(60 * MIN);
    mockState.wired.script.push([EARLIER, (params) => [[{ n: params.includes(key) ? 1 : 0 }]]]);
    const out = await alerting.runErrorSweep(mockWiredDb);
    expect(out.sink_watch).toEqual({ code: 'stale', minutes: 60, severity: 'error' });
    expect(rowsOfKind('wired', 'alert_sink_stale').map((r) => [r[0], r[3]])).toEqual([['error', 'alert_sink:stale:error:2026-12-30T10']]);
  });

  test('no earlier row (the count is 0): a warning; the earlier rows cannot be asked for: an error', async () => {
    flip(true);
    beat(60 * MIN);
    mockState.wired.script.push([EARLIER, () => [[{ n: 0 }]]]);
    expect((await alerting.runErrorSweep(mockWiredDb)).sink_watch.severity).toBe('warning');
    mockState.wired.script.pop();
    mockState.wired.script.push([EARLIER, () => { throw Object.assign(new Error('x'), { code: 'ER_LOCK_WAIT_TIMEOUT' }); }]);
    expect((await alerting.runErrorSweep(mockWiredDb)).sink_watch.severity).toBe('error');
    expect(lines).toContain('[alerting] the sink watchdog\'s earlier row could not be asked for: ER_LOCK_WAIT_TIMEOUT');
  });

  test('the wired tenant\'s own sweep goes as before: its digest is mailed as itself and its heartbeat is written', async () => {
    flip(true);
    beat(3 * 60 * MIN);
    mockState.wired.script = sweepScript();
    const out = await alerting.runErrorSweep(mockWiredDb);
    expect(out.email_sent).toBe(true);
    expect(of('email').map((e) => [e.label, e.amb])).toEqual([['wired', 3]]);
    expect(of('q').filter((e) => e.label === 'wired' && /INTO app_settings/.test(e.text) && e.params[0] === 'alert_last_sweep_at')).toHaveLength(1);
    expect(out.sink_watch.code).toBe('stale');
    expect(mockDriftRuns).toEqual([]);
  });

  test('it never throws into the sweep: an alert row that cannot be written, a sink whose query throws at once', async () => {
    flip(true);
    beat(60 * MIN);
    const matchers = mockState.wired.script;   // a list matched by SQL text, not an ordered script: put one matcher first, then put the list back
    mockState.wired.script = [[/INTO system_alerts/, () => { throw Object.assign(new Error('x'), { code: 'ER_LOCK_WAIT_TIMEOUT' }); }], ...matchers];
    await expect(alerting.runErrorSweep(mockWiredDb)).resolves.toMatchObject({ dry_run: false });
    mockState.wired.script = matchers;
    const query = jest.spyOn(mockPlatDb, 'query').mockImplementation(() => { throw Object.assign(new Error('SECRET-TEXT'), { code: 'POOL_CLOSED' }); });
    const out = await alerting.runErrorSweep(mockWiredDb);
    query.mockRestore();
    expect(out.sink_watch).toEqual({ code: 'unread:POOL_CLOSED', severity: 'warning' });
  });

  test('the sink\'s handle itself throws inside the watchdog: the sweep still ends, and its answer says the watchdog did not run', async () => {
    // the sweep asks the owner twice before the watchdog's own handle (is this the owner's sweep; is the sink this store): the third question throws
    let n = 0;
    platform._test({ sinkOwner: () => { n += 1; if (n >= 3) throw Object.assign(new Error('SECRET-TEXT'), { code: 'TENANT_DB_UNAVAILABLE' }); return P; } });
    mockState.wired.script = sweepScript();
    const out = await alerting.runErrorSweep(mockWiredDb);
    expect(n).toBe(3);
    expect(out.sink_watch).toEqual({ code: 'not_run:TENANT_DB_UNAVAILABLE' });
    expect(lines).toContain('[alerting] the sink watchdog did not run: TENANT_DB_UNAVAILABLE');
    // the sweep itself went on: the digest was mailed and the heartbeat written
    expect(out.email_sent).toBe(true);
    expect(of('q').filter((e) => e.label === 'wired' && /INTO app_settings/.test(e.text) && e.params[0] === 'alert_last_sweep_at')).toHaveLength(1);
    expect(rowsOfKind('wired', 'alert_sink_stale')).toEqual([]);
    expect(onPlat()).toEqual([]);
    expect(JSON.stringify(out)).not.toContain('SECRET-TEXT');
  });

  test('the sink falls back to the wired tenant between the sweep\'s question and the watchdog\'s: its own heartbeat is not judged as the platform tenant\'s', async () => {
    // the wired sweep's heartbeat row is absent in this recorder: read as the sink's it would be `no_heartbeat`
    let n = 0;
    platform._test({ sinkOwner: () => { n += 1; return n === 1 ? P : W; } });
    const out = await alerting.runErrorSweep(mockWiredDb);
    expect(n).toBeGreaterThanOrEqual(2);
    expect(out.sink_watch).toBeUndefined();
    expect(rowsOfKind('wired', 'alert_sink_stale')).toEqual([]);
    expect(onPlat()).toEqual([]);
    expect(of('q').filter((e) => EARLIER.test(e.text))).toEqual([]);
  });

  test('not the wired tenant\'s sweep: the platform tenant\'s own and another firm\'s never read the sink\'s heartbeat as a watchdog', async () => {
    flip(true);
    delete mockState.plat.settings.alert_last_sweep_at;
    const a = await alerting.runErrorSweep(mockPlatDb);
    const b = await alerting.runErrorSweep(mockDemoDb);
    expect([a.sink_watch, b.sink_watch]).toEqual([undefined, undefined]);
    expect([...rowsOfKind('wired', 'alert_sink_stale'), ...rowsOfKind('plat', 'alert_sink_stale'), ...rowsOfKind('demo', 'alert_sink_stale')]).toEqual([]);
    expect(of('q').filter((e) => e.label === 'plat' && e.amb !== 1)).toEqual([]);
    // the platform tenant's sweep is the sink owner's: it runs the drift watch
    expect(mockDriftRuns).toHaveLength(1);
    expect(mockDriftRuns[0].handles.sink).toBe(mockPlatDb);
    expect(mockDriftRuns[0].handles.reference).toBe(mockWiredDb);
  });

  test('a dry run of the wired tenant\'s sweep does not ask', async () => {
    flip(true);
    delete mockState.plat.settings.alert_last_sweep_at;
    const out = await alerting.runErrorSweep(mockWiredDb, { dry_run: true });
    expect(out.sink_watch).toBeUndefined();
    expect(onPlat()).toEqual([]);
  });

  test('the switch unset: the wired tenant\'s sweep asks the platform tenant\'s database nothing and runs the drift watch, as before', async () => {
    delete mockState.plat.settings.alert_last_sweep_at;
    const out = await alerting.runErrorSweep(mockWiredDb);
    expect(out.sink_watch).toBeUndefined();
    expect(onPlat()).toEqual([]);
    expect(mockDriftRuns).toHaveLength(1);
    expect(mockDriftRuns[0].handles.sink).toBe(mockWiredDb);
    expect(mockDriftRuns[0].handles.reference).toBe(mockWiredDb);
    expect(rowsOn('wired')).toEqual([]);
    expect(lines.filter((l) => /platformDb|watchdog/.test(l))).toEqual([]);
  });

  test('the sink has fallen back to the wired tenant: no watchdog — the wired sweep is the owner\'s again and runs the drift watch', async () => {
    flip(true);
    mockCtl.platGone = Object.assign(new Error('x'), { code: 'TENANT_DB_UNAVAILABLE', reason: 'bad_credentials' });
    delete mockState.plat.settings.alert_last_sweep_at;
    const out = await alerting.runErrorSweep(mockWiredDb);
    expect(out.sink_watch).toBeUndefined();
    expect(onPlat()).toEqual([]);
    expect(mockDriftRuns).toHaveLength(1);
    expect(mockDriftRuns[0].handles.sink).toBe(mockWiredDb);
    // and the fallback itself is told on the wired store
    expect(rowsOfKind('wired', 'alert_sink_fallback')).toEqual([['warning', 'alert_sink_fallback', 'alert_sink:fallback', 'alert_sink:fallback:warning:2026-12-30', { code: 'bad_credentials' }]]);
  });
});

describe('a drift watch that could not run is a row on the sink', () => {
  const NOT_RUN = (sev, code, last = null) => [[sev, 'schema_drift_not_run', 'schema_drift:not_run', `schema_drift:not_run:${sev}:2026-12-30`, { code, last_finished: last }]];
  const handles = () => { mockCtl.drift = () => ({ ran: false, checked: 0, behind: 0, raised: 0, unread: 0, skipped: 0, reason: 'error', code: 'DRIFT_WATCH_HANDLES' }); };
  const iso = (msAgo) => new Date(T0 - msAgo).toISOString();

  test('the watch answers `error` on a store where no check ever finished: a warning on the platform tenant\'s store the first day, none on the wired one', async () => {
    flip(true);
    handles();
    const out = await alerting.runErrorSweep(mockPlatDb);
    expect(out.schema_drift_not_run).toBe('DRIFT_WATCH_HANDLES');
    expect(out).not.toHaveProperty('schema_drift');
    expect(rowsOfKind('plat', 'schema_drift_not_run')).toEqual(NOT_RUN('warning', 'DRIFT_WATCH_HANDLES'));
    const row = rowsOn('plat').find((e) => e.params[1] === 'schema_drift_not_run');
    expect(row.params[4]).toBe('The schema drift watch could not run: no tenant\'s schema was compared');
    expect(row.params[5]).toBe('DRIFT_WATCH_HANDLES. No check has finished on this store yet. Nothing is concluded from this about any tenant. It is tried again at the next sweep. By hand: node scripts/tenants.js drift');
    expect(rowsOn('wired')).toEqual([]);
    // the watch's state row was read on the sink, then (it has no `at`) yesterday's rows were asked for there, both severities
    expect(stateReads('plat')).toHaveLength(1);
    expect(stateReads('wired')).toEqual([]);
    expect(of('q').filter((e) => YESTERDAY.test(e.text)).map((e) => [e.label, e.params])).toEqual([['plat', YESTERDAY_KEYS]]);
  });

  test('ONE BLIP IS NEVER AN ERROR THE NEXT DAY: yesterday has its not-run row, a check finished since — a warning, and yesterday is not even asked', async () => {
    flip(true);
    handles();
    finished('plat', 2 * HOUR);
    mockState.plat.script.push([YESTERDAY, () => [[{ n: 1 }]]]);   // yesterday's blip left its row
    await alerting.runErrorSweep(mockPlatDb);
    expect(rowsOfKind('plat', 'schema_drift_not_run')).toEqual(NOT_RUN('warning', 'DRIFT_WATCH_HANDLES', iso(2 * HOUR)));
    expect(rowsOn('plat').find((e) => e.params[1] === 'schema_drift_not_run').params[5]).toBe(`DRIFT_WATCH_HANDLES. A check last finished at ${iso(2 * HOUR)}. Nothing is concluded from this about any tenant. It is tried again at the next sweep. By hand: node scripts/tenants.js drift`);
    expect(of('q').filter((e) => YESTERDAY.test(e.text))).toEqual([]);
  });

  test.each([
    ['an hour ago', HOUR, 'warning'],
    ['a day and five minutes ago (the first failure of a check that was due)', DAY + 5 * MIN, 'warning'],
    ['exactly two days ago', 2 * DAY, 'warning'],
    ['two days and a millisecond ago', 2 * DAY + 1, 'error'],
    ['nine days ago', 9 * DAY, 'error'],
    ['four minutes ahead (another instance\'s clock)', -4 * MIN, 'warning'],
  ])('a check last finished %s: %s, whatever yesterday holds', async (_name, msAgo, severity) => {
    flip(true);
    handles();
    finished('plat', msAgo, { lease: iso(-MIN) });
    mockState.plat.script.push([YESTERDAY, () => [[{ n: severity === 'warning' ? 1 : 0 }]]]);
    await alerting.runErrorSweep(mockPlatDb);
    expect(rowsOfKind('plat', 'schema_drift_not_run')).toEqual(NOT_RUN(severity, 'DRIFT_WATCH_HANDLES', iso(msAgo)));
    expect(of('q').filter((e) => YESTERDAY.test(e.text))).toEqual([]);
  });

  test('the edge is the watch\'s own period plus a day', () => {
    expect(jest.requireActual('../services/platform/schemaDriftWatch').CHECK_EVERY_MS + alerting.DRIFT_OVERDUE_MS).toBe(2 * DAY);
  });

  test.each([
    ['no state row', () => {}],
    ['a state row with a turn taken and no finished check', () => { mockState.plat.settings.schema_drift_watch_state = JSON.stringify({ lease: iso(MIN) }); }],
    ['a state row that is not JSON', () => { mockState.plat.settings.schema_drift_watch_state = '{at'; }],
    ['a state row that is JSON null', () => { mockState.plat.settings.schema_drift_watch_state = 'null'; }],
    ['an `at` that is not a time', () => { mockState.plat.settings.schema_drift_watch_state = JSON.stringify({ at: 'soon' }); }],
    ['an `at` that is a number', () => { mockState.plat.settings.schema_drift_watch_state = JSON.stringify({ at: T0 - 9 * DAY }); }],
    ['an `at` six minutes ahead', () => finished('plat', -6 * MIN)],
  ])('no check ever finished here (%s): the day before decides — its row of either severity is an error, none a warning', async (_name, arrange) => {
    flip(true);
    handles();
    arrange();
    for (const [held, severity] of [[null, 'warning'], [YESTERDAY_KEYS[0], 'error'], [YESTERDAY_KEYS[1], 'error']]) {
      mockEvents.length = 0;
      mockState.plat.script.push([YESTERDAY, (params) => [[{ n: params.includes(held) ? 1 : 0 }]]]);
      await alerting.runErrorSweep(mockPlatDb);
      mockState.plat.script.pop();
      expect(rowsOfKind('plat', 'schema_drift_not_run')).toEqual(NOT_RUN(severity, 'DRIFT_WATCH_HANDLES'));
      expect(of('q').filter((e) => YESTERDAY.test(e.text)).map((e) => e.params)).toEqual([YESTERDAY_KEYS]);
    }
  });

  test('the state cannot be read, or yesterday cannot be asked: an error, and the log says which', async () => {
    flip(true);
    handles();
    const refuse = () => { throw Object.assign(new Error('SECRET-TEXT'), { code: 'ER_LOCK_WAIT_TIMEOUT' }); };
    mockState.plat.script.push([BEAT, (params) => (params[0] === 'schema_drift_watch_state' ? refuse() : [[]])]);
    await alerting.runErrorSweep(mockPlatDb);
    expect(rowsOfKind('plat', 'schema_drift_not_run')).toEqual(NOT_RUN('error', 'DRIFT_WATCH_HANDLES'));
    expect(lines).toContain('[alerting] the drift watch\'s state could not be read: ER_LOCK_WAIT_TIMEOUT');
    mockEvents.length = 0;
    lines.length = 0;
    mockState.plat.script.pop();
    mockState.plat.script.push([YESTERDAY, refuse]);
    await alerting.runErrorSweep(mockPlatDb);
    expect(rowsOfKind('plat', 'schema_drift_not_run')).toEqual(NOT_RUN('error', 'DRIFT_WATCH_HANDLES'));
    expect(lines).toContain('[alerting] the drift watch\'s state could not be read: ER_LOCK_WAIT_TIMEOUT');
    expect(JSON.stringify(rowsOn('plat').map((e) => e.params))).not.toContain('SECRET-TEXT');
  });

  test('a run that took its turn and died is said too, with its code; a code that is not one becomes `error`', async () => {
    flip(true);
    mockCtl.drift = () => ({ ran: true, checked: 0, behind: 0, raised: 0, unread: 0, skipped: 0, reason: 'error', code: 'ER_LOCK_WAIT_TIMEOUT' });
    const out = await alerting.runErrorSweep(mockPlatDb);
    expect(out.schema_drift.reason).toBe('error');
    expect(rowsOfKind('plat', 'schema_drift_not_run')).toEqual(NOT_RUN('warning', 'ER_LOCK_WAIT_TIMEOUT'));
    mockEvents.length = 0;
    mockCtl.drift = () => ({ ran: false, reason: 'error', code: 'SECRET TEXT of a firm' });
    await alerting.runErrorSweep(mockPlatDb);
    expect(rowsOfKind('plat', 'schema_drift_not_run')).toEqual(NOT_RUN('warning', 'error'));
    mockEvents.length = 0;
    mockCtl.drift = () => ({ ran: false, reason: 'error' });
    await alerting.runErrorSweep(mockPlatDb);
    expect(rowsOfKind('plat', 'schema_drift_not_run')).toEqual(NOT_RUN('warning', 'error'));
  });

  test('the reference handle cannot be had: the watch is not called, and the sink is told with the code', async () => {
    flip(true);
    mockState.plat.script.push([/INTO app_settings/, (params) => { if (params[0] === 'alert_last_sweep_at') mockCtl.wiredGone = Object.assign(new Error('SECRET-TEXT'), { code: 'TENANT_DB_UNAVAILABLE' }); return [{ affectedRows: 1 }]; }]);
    const out = await alerting.runErrorSweep(mockPlatDb);
    expect(mockCtl.wiredGone).not.toBeNull();
    expect(mockDriftRuns).toEqual([]);
    expect(out.schema_drift_not_run).toBe('TENANT_DB_UNAVAILABLE');
    expect(rowsOfKind('plat', 'schema_drift_not_run')).toEqual(NOT_RUN('warning', 'TENANT_DB_UNAVAILABLE'));
    expect(lines).toContain('[alerting] the schema drift watch did not run: TENANT_DB_UNAVAILABLE');
    expect(JSON.stringify(rowsOn('plat').map((e) => e.params))).not.toContain('SECRET-TEXT');
  });

  test.each([
    ['ran', () => ({ ran: true, checked: 2, behind: 0, raised: 0, unread: 0 })],
    ['not due', () => ({ ran: false, reason: 'not_due' })],
    ['switched off', () => ({ ran: false, reason: 'switched_off' })],
    ['no tenants', () => ({ ran: false, reason: 'no_tenants' })],
  ])('a watch that %s raises nothing', async (_name, answer) => {
    flip(true);
    mockCtl.drift = answer;
    const out = await alerting.runErrorSweep(mockPlatDb);
    expect(out).not.toHaveProperty('schema_drift_not_run');
    expect(rowsOfKind('plat', 'schema_drift_not_run')).toEqual([]);
    expect(of('q').filter((e) => YESTERDAY.test(e.text))).toEqual([]);
    expect(stateReads('plat')).toEqual([]);
  });

  test('the switch unset: the same row, on the wired tenant\'s store', async () => {
    handles();
    const out = await alerting.runErrorSweep(mockWiredDb);
    expect(out.schema_drift_not_run).toBe('DRIFT_WATCH_HANDLES');
    expect(rowsOfKind('wired', 'schema_drift_not_run')).toEqual(NOT_RUN('warning', 'DRIFT_WATCH_HANDLES'));
    expect(onPlat()).toEqual([]);
    // and on the firm's own sweep, a blip the day after a blip is a warning: a check finished in between
    mockEvents.length = 0;
    finished('wired', 3 * HOUR);
    mockState.wired.script.push([YESTERDAY, () => [[{ n: 1 }]]]);
    await alerting.runErrorSweep(mockWiredDb);
    expect(rowsOfKind('wired', 'schema_drift_not_run')).toEqual(NOT_RUN('warning', 'DRIFT_WATCH_HANDLES', iso(3 * HOUR)));
    expect(stateReads('wired')).toHaveLength(1);
  });

  test('a row that cannot be written does not stop the sweep', async () => {
    flip(true);
    handles();
    mockState.plat.script.unshift([/INTO system_alerts/, () => { throw Object.assign(new Error('x'), { code: 'ER_LOCK_WAIT_TIMEOUT' }); }]);
    await expect(alerting.runErrorSweep(mockPlatDb)).resolves.toMatchObject({ dry_run: false });
  });
});
