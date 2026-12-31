// tests/alertAutoSend.test.js
//
// Tenancy E2 — the automatic alert report: while a firm's own setting
// alert_auto_send_to_operator is '1', its sweep mails the text of its error
// and critical alerts to the platform operator (lib/alerting.js
// _autoSendToOperator, the last step of runErrorSweep; the mail is
// lib/alertReport.js autoMail).
//
// THE WORLD is tests/systemAlertsSendToOperator.routes.test.js's: three
// tenants in one process, env IMPLICIT_TENANT_ID=3 — the FIRM is the wired
// tenant 3, tenant 1 is `platform`, tenant 2 another firm — each with its own
// database stand-in, settings and alerts.
//
// REAL: lib/alerting.js (the module under test), lib/alertReport.js, the
// operator-notice module (who the operator is, the budget, mark),
// lib/platformDb.js, lib/firmConfig.js, lib/dbLock.js,
// services/commsArchiveCommon.js (the lock helper), lib/appBuild.js.
// STAND-INS: emailService (records what it was handed, through which handle,
// as which tenant), the send gate, the pool modules. The database stand-in
// answers the step's statements BY THEIR EXACT TEXT from an in-memory world
// and throws on any other statement about system_alerts, so a changed
// predicate, order, limit or stamp cannot pass unseen. That MySQL does with
// those texts what the stand-in does is the twin's:
// tests/alertAutoSend.mysql.test.js.
//
// Every name, address and value is made up. Every wait is bounded.
// Only `//` comments in this file.
// Run: npx jest --runTestsByPath tests/alertAutoSend.test.js
'use strict';

process.env.IMPLICIT_TENANT_ID = '3';   // read once, when lib/tenant.js loads below; this file's own process.env
for (const k of ['APP_URL', 'AUTO_EMAIL', 'IT_EMAIL', 'FIRM_EMAIL', 'MASTER_DATABASE', 'OPERATOR_NOTICES', 'ALERT_SINK', 'ALERT_LAST_RESORT_URL']) delete process.env[k];
process.env.ENVIRONMENT = 'test';

const mockFlat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const mockNoColumn = () => Object.assign(new Error("Unknown column 'a.sent_to_operator_at' in 'where clause'"), { code: 'ER_BAD_FIELD_ERROR', errno: 1054 });
const MOCK_NOW = Date.parse('2026-12-31T15:00:00.000Z');
const MOCK_WHERE = "a.severity IN ('error', 'critical') AND a.sent_to_operator_at IS NULL AND a.created_at >= NOW() - INTERVAL 24 HOUR";
const MOCK_SELECT = 'SELECT a.id, a.source, a.kind, a.group_key, a.severity, a.title, a.message, a.context, a.created_at, st.first_seen, st.last_seen, st.occurrence_count ' +
  `FROM system_alerts a LEFT JOIN alert_state st ON st.group_key = a.group_key WHERE ${MOCK_WHERE} ORDER BY a.created_at, a.id LIMIT ?`;
const MOCK_COUNT = `SELECT COUNT(*) AS n FROM system_alerts a WHERE ${MOCK_WHERE}`;
const MOCK_STAMP = 'UPDATE system_alerts SET sent_to_operator_at = UTC_TIMESTAMP(), sent_to_operator_by = NULL WHERE id IN (?) AND sent_to_operator_at IS NULL';
// The write asked BEFORE the mail: the same rows, the same guard, and a value that changes nothing.
const MOCK_PROBE = 'UPDATE system_alerts SET sent_to_operator_by = NULL WHERE id IN (?) AND sent_to_operator_at IS NULL';
const MOCK_LOCK_EXPR = require('../lib/dbLock').literalExpr('alert_auto_send');
const MOCK_GET_LOCK = mockFlat(`SELECT GET_LOCK(${MOCK_LOCK_EXPR}, ?) AS got`);
const MOCK_RELEASE_LOCK = mockFlat(`SELECT RELEASE_LOCK(${MOCK_LOCK_EXPR})`);

// One tenant's database: its settings, its alerts, the lock of its name, and every statement it was sent.
function mockMakeDb(name) {
  const db = {
    name, settings: {}, alerts: new Map(), seen: new Map(), sql: [], digest: [], raised: [],
    columns: true, failStamp: null, failProbe: null, mailsAtProbe: [], failSelect: null, failSetting: null, lockHeld: false, lockTaken: 0, lockReleased: 0, connsOut: 0, beforeStamp: null,
  };
  const waiting = () => [...db.alerts.values()]
    .filter((r) => (r.severity === 'error' || r.severity === 'critical') && r.sent_to_operator_at == null && r.created_at.getTime() >= MOCK_NOW - 24 * 3600 * 1000)
    .sort((a, b) => a.created_at - b.created_at || a.id - b.id);
  db.query = async (sql, params = []) => {
    const f = mockFlat(sql);
    db.sql.push([f, params]);
    if (f.startsWith('SELECT `value` FROM app_settings WHERE `key` = ?')) {
      if (db.failSetting && params[0] === 'alert_auto_send_to_operator') throw db.failSetting;
      return [db.settings[params[0]] != null ? [{ value: db.settings[params[0]] }] : [], []];
    }
    if (f.startsWith('SELECT `key`, `value` FROM app_settings')) return [Object.entries(db.settings).filter(([k, v]) => v != null && params[0].includes(k)).map(([key, value]) => ({ key, value })), []];
    if (f === MOCK_SELECT) {
      if (db.failSelect) throw db.failSelect;
      if (!db.columns) throw mockNoColumn();
      if (params.length !== 1 || !Number.isInteger(params[0])) throw new Error('the limit was not one whole number');
      return [waiting().slice(0, params[0]).map(({ sent_to_operator_at: _a, sent_to_operator_by: _b, severity, ...r }) => {
        const s = db.seen.get(r.group_key) || { first_seen: null, last_seen: null, occurrence_count: null };
        return { ...r, severity, ...s };
      }), []];
    }
    if (f === MOCK_COUNT) { if (params.length) throw new Error('the count takes no parameter'); return [[{ n: waiting().length }], []]; }
    if (f === MOCK_PROBE) {
      if (params.length !== 1 || !Array.isArray(params[0]) || !params[0].length) throw new Error('the probe was handed something other than one list of ids');
      db.mailsAtProbe.push(mockSent.length);
      if (db.failProbe) throw db.failProbe;
      if (!db.columns) throw mockNoColumn();
      return [{ affectedRows: params[0].length, changedRows: 0 }, []];
    }
    if (f === MOCK_STAMP) {
      if (params.length !== 1 || !Array.isArray(params[0]) || !params[0].length) throw new Error('the stamp was handed something other than one list of ids');
      if (db.beforeStamp) db.beforeStamp();
      if (db.failStamp) throw db.failStamp;
      let n = 0;
      for (const id of params[0]) {
        const r = db.alerts.get(id);
        if (r && r.sent_to_operator_at == null) { r.sent_to_operator_at = new Date('2026-12-31T15:00:01.000Z'); r.sent_to_operator_by = null; n += 1; }
      }
      return [{ affectedRows: n }, []];
    }
    // alert() itself (the operator-notice module's word about its fallback, raised on the SINK): recorded, never unseen
    if (f.startsWith('INSERT IGNORE INTO system_alerts (source, kind, group_key, severity, title, message, context, ref_table, ref_id, dedup_key)') && !db.lenient) {
      db.raised.push({ source: params[0], kind: params[1], severity: params[3] });
      return [{ affectedRows: 1, insertId: 900 + db.raised.length }, []];
    }
    if (f.startsWith('INSERT INTO alert_state (group_key, first_seen, last_seen, occurrence_count)') && !db.lenient) return [{ affectedRows: 1 }, []];
    // the rest of a whole sweep (the tests that run one): its digest read, then anything else, answered empty
    if (db.lenient) {
      if (/FROM system_alerts a LEFT JOIN alert_state st ON st\.group_key = a\.group_key WHERE a\.digested_at IS NULL/.test(f)) return [db.digest.map((r) => ({ ...r })), []];
      if (/^(INSERT|UPDATE|DELETE)/i.test(f)) return [{ affectedRows: 1, insertId: 77 }, []];
      return [[], []];
    }
    throw new Error('unscripted statement: ' + f.slice(0, 200));
  };
  // The pinned connection the lock is taken on: the lock is this database's, whoever asks.
  db.getConnection = async () => {
    db.connsOut += 1;
    let released = false;
    return {
      query: async (sql, params = []) => {
        const f = mockFlat(sql);
        db.sql.push([f, params]);
        if (f === MOCK_GET_LOCK) {
          if (params.length !== 1 || params[0] !== 0) throw new Error('the lock must not wait');
          if (db.lockHeld) return [[{ got: 0 }], []];
          db.lockHeld = true; db.lockTaken += 1;
          return [[{ got: 1 }], []];
        }
        if (f === MOCK_RELEASE_LOCK) { db.lockHeld = false; db.lockReleased += 1; return [[{ r: 1 }], []]; }
        throw new Error('unscripted statement on the lock connection: ' + f.slice(0, 200));
      },
      release() { if (!released) { released = true; db.connsOut -= 1; } },
      destroy() { if (!released) { released = true; db.connsOut -= 1; } },
    };
  };
  return db;
}
const mockDbs = { 1: mockMakeDb('platform (1)'), 2: mockMakeDb('birch (2)'), 3: mockMakeDb('the firm (3)') };

jest.mock('../startup/db', () => mockDbs[3]);
jest.mock('../startup/dbReadonly', () => ({ __pool: 'never used' }));
jest.mock('../startup/dbReport', () => ({ __pool: 'never used' }));
jest.mock('../lib/tenantDb', () => {
  const real = jest.requireActual('../lib/tenantDb');
  const idOf = (t) => (t && require('../lib/tenant').isTenant(t) ? t.id : null);
  return Object.freeze({
    ...real,
    getDb: (t) => (idOf(t) === 1 ? mockDbs[1] : idOf(t) === 2 ? mockDbs[2] : real.getDb(t)),
    tenantOf: (h) => (h === mockDbs[1] ? require('../lib/tenant').byId(1) : h === mockDbs[2] ? require('../lib/tenant').byId(2) : h === mockDbs[3] ? require('../lib/tenant').byId(3) : real.tenantOf(h)),
  });
});

const mockSent = [];                            // per mail: the message, the handle it went through, the ambient tenant at the send
const mockMail = { fails: null, held: null, gate: null };

// Every gate a test closes is opened again when the test ends, passed or failed: a request or a step left waiting
// on one would keep the server (and the lock's connection) busy and the jest process from exiting.
const gatesToOpen = [];
afterEach(() => { for (const open of gatesToOpen.splice(0)) open(); });
jest.mock('../services/emailService', () => ({
  sendEmail: jest.fn(async (db, m) => {
    if (!m.from || !m.to || !m.subject) throw new Error('Missing required email fields (from, to, subject)');   // the real service's first line
    if (mockMail.gate) await mockMail.gate;
    if (mockMail.fails) throw new Error(mockMail.fails);
    mockSent.push({ m, db, as: require('../lib/tenant').current() });
    return mockMail.held || {};
  }),
}));
jest.mock('../services/sendGate', () => ({ check: jest.fn(async () => null) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({})) }));

const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const platformDb = require('../lib/platformDb');
const notice = require('../lib/operatorNotice');
const appBuild = require('../lib/appBuild');
const alerting = require('../lib/alerting');
const report = require('../lib/alertReport');

const W = tenant.implicit();
const P = tenant._test({ add: { id: 1, slug: 'platform' } });
const D = tenant._test({ add: { id: 2, slug: 'birch-firm' } });

const KEY = 'alert_auto_send_to_operator';
const FIRM = { email_it: 'tech@firm.example.test', email_automations: 'robot@firm.example.test' };
const BIRCH = { email_it: 'tech@birch.example.test', email_automations: 'robot@birch.example.test' };
const PLAT = { email_it: 'ops@platform.example.test', email_automations: 'robot@platform.example.test' };
const TAG = { 2: '[tenant 2 birch-firm] ', 3: '[tenant 3 4lsg] ' };
const LINE = { 2: 'From tenant 2 (birch-firm).', 3: 'From tenant 3 (4lsg).' };
const HEAD = 'This firm has automatic sending switched on (its setting alert_auto_send_to_operator): the text of its error and critical alerts is sent to the platform operator without anyone asking. Nobody pressed Send.';
const BUILD = () => `App build: ${appBuild.build}${appBuild.commit ? ` (commit ${String(appBuild.commit).slice(0, 12)})` : ''}`;

const all = (v) => JSON.stringify(v);
const settle = () => new Promise((r) => setImmediate(r));
const CONTEXT = { route: 'GET /api/cases/:id', status: 500 };
const AT = (minsAgo) => new Date(MOCK_NOW - minsAgo * 60 * 1000);
const ALERT = (id, over = {}) => ({
  id, source: 'app', kind: 'route_500', group_key: `route_500:${id}`, severity: 'error',
  title: `A request failed (${id})`, message: `TypeError: x is not a function\nfor the client Jo <Sample> ${id}`, context: CONTEXT,
  created_at: AT(60 - id), sent_to_operator_at: null, sent_to_operator_by: null, ...over,
});
const SEEN = { first_seen: new Date('2026-12-29T08:00:00.000Z'), last_seen: new Date('2026-12-31T14:05:06.000Z'), occurrence_count: 12 };

async function has(t, rows) {
  const db = mockDbs[t.id];
  db.settings = { ...rows };
  firmConfig._test({ tenant: t, resetCache: true, db });
  await firmConfig.prime(t);
}
const give = (t, row, seen) => { const db = mockDbs[t.id]; db.alerts.set(row.id, row); if (seen) db.seen.set(row.group_key, seen); return row; };
const on = (t, v = '1') => { mockDbs[t.id].settings[KEY] = v; };
// The step by itself, as the sweep runs it: inside the owner's context, with the sweep's answer object.
async function step(t) {
  const out = {};
  const thrown = await tenant.run(t, () => alerting._autoSendToOperator(mockDbs[t.id], t, out)).then(() => null, (e) => e);
  await settle();
  return { out, thrown };
}
const sqlOf = (t) => mockDbs[t.id].sql.map(([f]) => f);
// Every statement that can change a row. The write probe is left out by its exact text: it sets a NULL to NULL (the
// fake returns changedRows 0 for it and touches no row; the real engine is held to that in the twin).
const writesTo = (t) => mockDbs[t.id].sql.filter(([f]) => /^(INSERT|UPDATE|DELETE|REPLACE)/i.test(f) && f !== MOCK_PROBE).map(([f]) => f);
const stamps = (t) => [...mockDbs[t.id].alerts.values()].map((r) => [r.id, r.sent_to_operator_at == null ? null : r.sent_to_operator_at.toISOString(), r.sent_to_operator_by]);
const STAMPED = '2026-12-31T15:00:01.000Z';
const suspended = async (fn) => {
  tenant._test({ setRecord: [P, { status: 'suspended' }] });
  try { return await fn(); } finally { tenant._test({ setRecord: [P, { status: 'active' }] }); }
};
// Nothing went out and nothing was recorded, on any database.
function nothingLeft(t) {
  expect(mockSent).toEqual([]);
  for (const id of [1, 2, 3]) expect([id, writesTo({ id })]).toEqual([id, []]);
  expect(stamps(t).filter(([, at]) => at === STAMPED)).toEqual([]);
  expect([mockDbs[t.id].lockHeld, mockDbs[t.id].connsOut]).toEqual([false, 0]);
}

let logged;
beforeEach(async () => {
  process.env.OPERATOR_NOTICES = 'platform';
  mockSent.length = 0; mockMail.fails = null; mockMail.held = null; mockMail.gate = null;
  require('../services/emailService').sendEmail.mockClear();
  for (const db of Object.values(mockDbs)) {
    db.sql.length = 0; db.alerts.clear(); db.seen.clear(); db.digest = []; db.raised = []; db.lenient = false;
    db.columns = true; db.failStamp = null; db.failProbe = null; db.mailsAtProbe.length = 0; db.failSelect = null; db.failSetting = null; db.beforeStamp = null;
    db.lockHeld = false; db.lockTaken = 0; db.lockReleased = 0; db.connsOut = 0;
  }
  await has(W, FIRM); await has(D, BIRCH); await has(P, PLAT);
  for (const db of Object.values(mockDbs)) db.sql.length = 0;
  platformDb._test({ sinkOwner: null, reset: true });
  notice._test({ reset: true });
  logged = [];
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation((...a) => { logged.push([m, a.map((x) => (x instanceof Error ? x.message : typeof x === 'string' ? x : all(x))).join(' ')]); });
});
afterEach(() => { jest.restoreAllMocks(); });
afterAll(() => { for (const k of ['OPERATOR_NOTICES', 'ALERT_SINK']) delete process.env[k]; });

test('the world: the firm is the wired tenant 3, tenant 1 is platform, tenant 2 another firm; the platform tenant is the notices\' operator', () => {
  expect(tenant.all().map((t) => [t.id, t.slug])).toEqual([[1, 'platform'], [2, 'birch-firm'], [3, '4lsg']]);
  expect(notice.noticeOwner()).toBe(P);
});

describe('the switch is the firm\'s own setting, and it is OFF unless it is exactly 1', () => {
  test.each([['no row', undefined], ['blank', ''], ['0', '0'], ['true', 'true'], ['on', 'on'], ['yes', 'yes'], ['2', '2'], ['11', '11'], ['1x', '1x'], ['01', '01']])(
    '%s: the step reads the setting and does nothing else — no lock, no read of the alerts, no mail, no stamp, no line, nothing in the sweep\'s answer', async (_n, v) => {
      give(D, ALERT(5));
      if (v !== undefined) on(D, v);
      const { out, thrown } = await step(D);
      expect(thrown).toBeNull();
      expect(out).toEqual({});
      expect(mockDbs[2].sql).toEqual([['SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1', [KEY]]]);
      expect(mockDbs[2].connsOut).toBe(0);
      expect(mockSent).toEqual([]);
      expect(stamps(D)).toEqual([[5, null, null]]);
      expect(logged).toEqual([]);
    });

  test.each([['1', '1'], ['1 with spaces around it', ' 1 ']])('%s: on', async (_n, v) => {
    give(D, ALERT(5));
    on(D, v);
    const { out } = await step(D);
    expect(out.operator_auto.code).toBe('sent');
    expect(mockSent).toHaveLength(1);
  });

  test('the setting is read from the firm\'s own database at each sweep, not from the operator\'s and not from a cache', async () => {
    give(D, ALERT(5));
    on(P); on(W);                                      // on for everyone else
    expect((await step(D)).out).toEqual({});
    on(D);
    expect((await step(D)).out.operator_auto.code).toBe('sent');
    on(D, '0');
    give(D, ALERT(6));
    expect((await step(D)).out).toEqual({});
    expect(mockSent).toHaveLength(1);
  });

  test('it is registered as the firm\'s own setting, off by default, a superuser\'s to switch (posture su), and running code may not change it', () => {
    const reg = require('../lib/settingsRegistry');
    expect(reg.isRegistered(KEY)).toBe(true);
    const s = reg.get(KEY);
    expect([s.kind, s.home, s.section, s.type, s.default, reg.editOf(s)]).toEqual(['firm', 'firm', 'routing', 'bool', '0', 'su']);
    expect(reg.automationMayWrite(KEY, 0).ok).toBe(false);
    expect([reg.get('alert_recipients').kind, reg.get('alert_recipients').home, reg.get('alert_recipients').section]).toEqual(['firm', 'firm', 'routing']);
    expect(s.label).toBe('Send error alerts to YisraCase support automatically');
    for (const part of ['platform operator (YisraCase support)', 'automatically', 'once per alert sweep (every 15 minutes)', 'Only a superuser can switch this, here, signed in as themselves (YisraCase may ask for their password first)', 'switching it on asks first', 'every change is kept in its History', 'may quote names and details from this firm\'s records', 'Warnings are not sent', 'Off is the default']) expect(s.desc).toContain(part);
    expect(reg.defaultOf(KEY)).toBe('0');
    expect(reg.validate(KEY, '1')).toBe(true);
    expect(reg.validate(KEY, 'true')).not.toBe(true);
    expect(require('../lib/codeRunSettings').refused(KEY)).toBe(true);
  });
});

describe('the switch is on', () => {
  test.each([[2, D], [3, W]])('tenant %i: ONE notice to the platform tenant\'s IT mailbox from its automations sender, naming the firm, holding each alert\'s facts, title, message and context; exactly those rows are stamped, with no person', async (id, t) => {
    give(t, ALERT(5), SEEN);
    give(t, ALERT(6, { severity: 'critical', context: null, message: null }));
    on(t);
    const { out, thrown } = await step(t);
    expect(thrown).toBeNull();
    expect(mockSent).toHaveLength(1);
    const { m, db, as } = mockSent[0];
    expect(db).toBe(mockDbs[1]);                       // through the operator's own handle
    expect(as).toBe(P);                                // as the operator
    expect(Object.keys(m).sort()).toEqual(['from', 'purpose', 'sent_by', 'subject', 'text', 'to']);
    expect([m.to, m.from, m.purpose, m.sent_by]).toEqual([PLAT.email_it, PLAT.email_automations, 'later', 0]);
    expect(m.subject).toBe(`${TAG[id]}[YisraCase] Alert report (automatic): 2 alert(s)`);
    expect(m.text).toBe([
      LINE[id],
      '',
      HEAD,
      '',
      'Alerts in this notice: 2',
      BUILD(),
      '',
      '=== 1 of 2: alert #5 ===',
      'Alert: #5',
      'Severity: error',
      'Source: app',
      'Kind: route_500',
      'Group: route_500:5',
      `Created: ${AT(55).toISOString().slice(0, 19).replace('T', ' ')} UTC`,
      'First seen: 2026-12-29 08:00:00 UTC',
      'Last seen: 2026-12-31 14:05:06 UTC',
      'Occurrences: 12',
      '',
      '--- title ---',
      'A request failed (5)',
      '',
      '--- message ---',
      'TypeError: x is not a function',
      'for the client Jo <Sample> 5',
      '',
      '--- context ---',
      JSON.stringify(CONTEXT, null, 2),
      '',
      '=== 2 of 2: alert #6 ===',
      'Alert: #6',
      'Severity: critical',
      'Source: app',
      'Kind: route_500',
      'Group: route_500:6',
      `Created: ${AT(54).toISOString().slice(0, 19).replace('T', ' ')} UTC`,
      '',
      '--- title ---',
      'A request failed (6)',
      '',
      '--- message ---',
      '(none)',
      '',
      '--- context ---',
      '(none)',
    ].join('\n'));
    expect(stamps(t)).toEqual([[5, STAMPED, null], [6, STAMPED, null]]);
    expect(out).toEqual({ operator_auto: { code: 'sent', sent: 2, recorded: 2, waiting: 0 } });
    // the order: the switch, the lock, the read, the count, the write probe over exactly those ids, (the mail),
    // ONE stamp over the same ids, the lock given back
    expect(mockDbs[id].sql).toEqual([
      ['SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1', [KEY]],
      [MOCK_GET_LOCK, [0]],
      [MOCK_SELECT, [20]],
      [MOCK_COUNT, []],
      [MOCK_PROBE, [[5, 6]]],
      [MOCK_STAMP, [[5, 6]]],
      [MOCK_RELEASE_LOCK, []],
    ]);
    expect(mockDbs[id].mailsAtProbe).toEqual([0]);          // asked while nothing had been mailed
    expect([mockDbs[id].lockHeld, mockDbs[id].connsOut, mockDbs[id].lockTaken, mockDbs[id].lockReleased]).toEqual([false, 0, 1, 1]);
    // the operator's own alerts hold no row about it: a notice is mail, never a row of the sink
    expect(writesTo(P)).toEqual([]);
    expect(mockDbs[1].sql.filter(([f]) => /system_alerts/.test(f))).toEqual([]);
    expect(logged).toEqual([['log', `[alerting] tenant ${id}: 2 alert(s) sent to the platform operator automatically; 0 more waiting`]]);
  });

  test('nothing waiting: no mail, no stamp, no line; the lock is given back', async () => {
    on(D);
    const { out } = await step(D);
    expect(out).toEqual({ operator_auto: { code: 'none', sent: 0 } });
    expect(sqlOf(D)).toEqual(['SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1', MOCK_GET_LOCK, MOCK_SELECT, MOCK_RELEASE_LOCK]);
    expect(logged).toEqual([]);
    nothingLeft(D);
  });

  test('a warning is never sent, nor an alert older than a day, nor one a superuser already sent by hand — and that one keeps its own stamp', async () => {
    give(D, ALERT(1, { severity: 'warning' }));
    give(D, ALERT(2, { severity: 'info' }));
    give(D, ALERT(3, { created_at: AT(24 * 60 + 1) }));
    give(D, ALERT(4, { sent_to_operator_at: new Date('2026-12-31T09:00:00.000Z'), sent_to_operator_by: 41 }));
    give(D, ALERT(5));
    on(D);
    const { out } = await step(D);
    expect(out.operator_auto).toEqual({ code: 'sent', sent: 1, recorded: 1, waiting: 0 });
    expect(mockSent[0].m.subject).toBe(`${TAG[2]}[YisraCase] Alert report (automatic): 1 alert(s)`);
    expect(mockSent[0].m.text).toContain('=== 1 of 1: alert #5 ===');
    for (const id of [1, 2, 3, 4]) expect(mockSent[0].m.text).not.toContain(`alert #${id} `);
    expect(stamps(D)).toEqual([[1, null, null], [2, null, null], [3, null, null], [4, '2026-12-31T09:00:00.000Z', 41], [5, STAMPED, null]]);
    // and the next sweep has nothing left to send
    expect((await step(D)).out.operator_auto).toEqual({ code: 'none', sent: 0 });
    expect(mockSent).toHaveLength(1);
  });

  test('oldest first: by when the alert was created, then by id', async () => {
    give(D, ALERT(9, { created_at: AT(300) }));
    give(D, ALERT(3, { created_at: AT(10) }));
    give(D, ALERT(7, { created_at: AT(100) }));
    give(D, ALERT(4, { created_at: AT(100) }));
    on(D);
    await step(D);
    expect(mockSent[0].m.text.match(/^=== .*$/gm)).toEqual(['=== 1 of 4: alert #9 ===', '=== 2 of 4: alert #4 ===', '=== 3 of 4: alert #7 ===', '=== 4 of 4: alert #3 ===']);
    expect(mockDbs[2].sql.find(([f]) => f === MOCK_STAMP)[1]).toEqual([[9, 4, 7, 3]]);
  });

  test('a send the operator\'s mail service HOLDS for its open hours is a sent one: stamped, and the answer says held', async () => {
    give(D, ALERT(5));
    on(D);
    mockMail.held = { held: true, until: new Date('2027-01-04T13:00:00.000Z') };
    const { out } = await step(D);
    expect(out.operator_auto).toEqual({ code: 'sent', sent: 1, recorded: 1, waiting: 0, held: true });
    expect(stamps(D)).toEqual([[5, STAMPED, null]]);
    expect(logged).toEqual([['log', '[alerting] tenant 2: 1 alert(s) sent to the platform operator automatically (held for its open hours); 0 more waiting']]);
  });

  test('an alert sent by hand between the read and the stamp keeps the person\'s stamp: the conditional UPDATE skips it', async () => {
    give(D, ALERT(5)); give(D, ALERT(6));
    on(D);
    mockDbs[2].beforeStamp = () => Object.assign(mockDbs[2].alerts.get(5), { sent_to_operator_at: new Date('2026-12-31T14:59:59.000Z'), sent_to_operator_by: 41 });
    const { out } = await step(D);
    expect(out.operator_auto).toEqual({ code: 'sent', sent: 2, recorded: 1, waiting: 0 });
    expect(stamps(D)).toEqual([[5, '2026-12-31T14:59:59.000Z', 41], [6, STAMPED, null]]);
  });
});

describe('at most 20 alerts in a notice; the rest are said and wait', () => {
  const fill = (t, n, over = () => ({})) => { for (let i = 1; i <= n; i += 1) give(t, ALERT(i, { created_at: AT(1000 - i), ...over(i) })); };

  test('23 waiting: the 20 oldest are in the notice and stamped, a line says 3 more are waiting, and the next sweep sends those', async () => {
    fill(D, 23);
    on(D);
    const first = await step(D);
    expect(first.out.operator_auto).toEqual({ code: 'sent', sent: 20, recorded: 20, waiting: 3 });
    const m = mockSent[0].m;
    expect(m.subject).toBe(`${TAG[2]}[YisraCase] Alert report (automatic): 20 alert(s)`);
    expect(m.text.split('\n').slice(2, 8)).toEqual([
      HEAD, '', 'Alerts in this notice: 20',
      'More waiting: 3 (not in this notice and not marked as sent; they follow in later notices, at most 20 in each)',
      BUILD(), '',
    ]);
    expect(m.text.match(/^=== .*$/gm)).toEqual(Array.from({ length: 20 }, (_, i) => `=== ${i + 1} of 20: alert #${i + 1} ===`));
    expect(mockDbs[2].sql.find(([f]) => f === MOCK_SELECT)[1]).toEqual([20]);
    expect(stamps(D).filter(([, at]) => at === STAMPED).map(([id]) => id)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    expect(logged).toEqual([['log', '[alerting] tenant 2: 20 alert(s) sent to the platform operator automatically; 3 more waiting']]);

    const second = await step(D);
    expect(second.out.operator_auto).toEqual({ code: 'sent', sent: 3, recorded: 3, waiting: 0 });
    expect(mockSent[1].m.text.match(/^=== .*$/gm)).toEqual(['=== 1 of 3: alert #21 ===', '=== 2 of 3: alert #22 ===', '=== 3 of 3: alert #23 ===']);
    expect(mockSent[1].m.text).not.toContain('More waiting');
    expect(mockSent).toHaveLength(2);
  });

  test('exactly 20 waiting: all in one notice and no line about more', async () => {
    fill(D, 20);
    on(D);
    const { out } = await step(D);
    expect(out.operator_auto).toEqual({ code: 'sent', sent: 20, recorded: 20, waiting: 0 });
    expect(mockSent[0].m.text).not.toContain('More waiting');
    expect(mockSent[0].m.text).not.toContain('[truncated');
  });

  test('each alert\'s message is cut at 4,000 characters and its context at 2,000, each with a line saying so', async () => {
    const message = 'M'.repeat(3999) + 'LAST' + 'm'.repeat(500);
    const context = { blob: 'C'.repeat(5000) };
    give(D, ALERT(5, { message, context }));
    give(D, ALERT(6, { message: 'x'.repeat(4000), context: { blob: 'y'.repeat(1984) } }));   // exactly at the two bounds: whole
    on(D);
    await step(D);
    const text = mockSent[0].m.text;
    const ctx = JSON.stringify(context, null, 2);
    expect(text).toContain(`--- message ---\n${message.slice(0, 4000)}\n… [truncated: the first 4000 of 4503 characters]\n\n--- context ---\n${ctx.slice(0, 2000)}\n… [truncated: the first 2000 of ${ctx.length} characters]\n`);
    expect(text).toContain('M'.repeat(3999) + 'L\n');
    expect(text).not.toContain('LA');
    const ctx6 = JSON.stringify({ blob: 'y'.repeat(1984) }, null, 2);
    expect(ctx6).toHaveLength(2000);
    expect(text.endsWith(`--- message ---\n${'x'.repeat(4000)}\n\n--- context ---\n${ctx6}`)).toBe(true);
    expect(report.AUTO_MESSAGE_MAX).toBe(4000);
    expect(report.AUTO_CONTEXT_MAX).toBe(2000);
  });

  test('the notice is held to 120 KB: alerts that do not fit are left out WHOLE, said, counted as waiting, NOT stamped — and sent by the next sweep', async () => {
    // 12 KB of message and 6 KB of context per alert in UTF-8: about six fit
    fill(D, 20, () => ({ message: '€'.repeat(4000), context: { blob: '€'.repeat(1984) } }));
    on(D);
    const { out } = await step(D);
    const m = mockSent[0].m;
    const n = out.operator_auto.sent;
    expect(Buffer.byteLength(m.text, 'utf8')).toBeLessThanOrEqual(120 * 1024);
    expect(n).toBe(6);
    expect(Buffer.byteLength(m.text, 'utf8')).toBeGreaterThan(120 * 1024 - 2048 - 18200);   // and the next one would not have fitted
    expect(out.operator_auto).toEqual({ code: 'sent', sent: 6, recorded: 6, waiting: 14 });
    expect(m.subject).toBe(`${TAG[2]}[YisraCase] Alert report (automatic): 6 alert(s)`);
    expect(m.text.split('\n').slice(4, 8)).toEqual([
      'Alerts in this notice: 6',
      'More waiting: 14 (not in this notice and not marked as sent; they follow in later notices, at most 20 in each)',
      '[truncated: 14 alert(s) did not fit in 120 KB and were left out whole]',
      BUILD(),
    ]);
    expect(m.text.match(/^=== .*$/gm)).toEqual([1, 2, 3, 4, 5, 6].map((i) => `=== ${i} of 6: alert #${i} ===`));
    expect(mockDbs[2].sql.find(([f]) => f === MOCK_STAMP)[1]).toEqual([[1, 2, 3, 4, 5, 6]]);
    expect(stamps(D).filter(([, at]) => at === STAMPED).map(([id]) => id)).toEqual([1, 2, 3, 4, 5, 6]);
    await step(D);
    expect(mockSent[1].m.text.match(/^=== .*$/gm)[0]).toBe('=== 1 of 6: alert #7 ===');
  });

  test('autoMail by itself: the first alert is always in, whatever its size; a title is bounded; the count never goes below what was offered', () => {
    const big = { ...ALERT(1), title: 'T'.repeat(1500), message: null, context: null, first_seen: null, last_seen: null, occurrence_count: null };
    const one = report.autoMail([big], 1);
    expect(one.ids).toEqual([1]);
    expect(one.text).toContain(`--- title ---\n${'T'.repeat(1000)}\n… [truncated: the first 1000 of 1500 characters]\n`);
    expect(one.waiting).toBe(0);
    const rows = Array.from({ length: 25 }, (_, i) => ({ ...ALERT(i + 1), first_seen: null, last_seen: null, occurrence_count: null }));
    const many = report.autoMail(rows, 0);                // a count that came back wrong: the rows handed in are still counted
    expect(many.ids).toHaveLength(20);
    expect(many.waiting).toBe(5);
    expect(report.autoMail(rows.slice(0, 2), 40).waiting).toBe(38);
    expect([report.AUTO_MAX_ALERTS, report.AUTO_WINDOW_HOURS, report.AUTO_BODY_MAX_BYTES]).toEqual([20, 24, 120 * 1024]);
    // a first alert that is larger than the whole notice by itself (a fact line no column could hold): still in, alone
    const huge = report.autoMail([{ ...rows[0], group_key: 'g'.repeat(200 * 1024) }, rows[1]], 2);
    expect([huge.ids, huge.waiting]).toEqual([[1], 1]);
    expect(huge.text).toContain('[truncated: 1 alert(s) did not fit in 120 KB and were left out whole]');
    // what is in the notice is a PREFIX of what was offered: a small alert never jumps over a large one that did not fit
    const fat = (i) => ({ ...rows[i], message: '€'.repeat(4000), context: { blob: '€'.repeat(1984) } });
    const mixed = report.autoMail([fat(0), fat(1), fat(2), fat(3), fat(4), fat(5), fat(6), rows[7]], 8);
    expect([mixed.ids, mixed.waiting]).toEqual([[1, 2, 3, 4, 5, 6], 2]);
    // the line about size counts what did not FIT of what was offered; the line about waiting counts everything not sent
    const more = report.autoMail([fat(0), fat(1), fat(2), fat(3), fat(4), fat(5), fat(6), rows[7]], 30);
    expect(more.waiting).toBe(24);
    expect(more.text).toContain('\nMore waiting: 24 (not in this notice');
    expect(more.text).toContain('\n[truncated: 2 alert(s) did not fit in 120 KB and were left out whole]\n');
  });
});

describe('whatever fails: nothing is sent, nothing is stamped, nothing is raised, and the sweep is not failed', () => {
  // No row is written to the firm's own alerts (an error row about a failed send would be the next sweep's to send).
  const quiet = (t, got, code, line) => {
    expect(got.thrown).toBeNull();
    expect(got.out).toEqual({ operator_auto: { code, sent: 0 } });
    nothingLeft(t);
    expect(logged.filter(([, l]) => l.startsWith('[alerting]'))).toEqual(line ? [['warn', line]] : []);
  };
  const NOT_SENT = (id, code, raw) => `[alerting] tenant ${id}: the automatic alert report to the platform operator was not sent (${code}: ${raw}) — nothing sent, nothing recorded`;

  test('the platform operator cannot be had: the FALLBACK never carries a firm\'s text — for another firm and for the wired firm alike; sent once it is back', async () => {
    give(D, ALERT(5)); give(W, ALERT(5));
    on(D); on(W);
    await suspended(async () => {
      expect(notice.noticeOwner()).toBe(W);
      logged.length = 0;
      for (const t of [D, W]) {
        const got = await step(t);
        expect(got.thrown).toBeNull();
        expect(got.out).toEqual({ operator_auto: { code: 'no_platform', sent: 0 } });
        expect(stamps(t)).toEqual([[5, null, null]]);
        expect(writesTo(t).filter((f) => /sent_to_operator/.test(f))).toEqual([]);
        expect([mockDbs[t.id].lockHeld, mockDbs[t.id].connsOut]).toEqual([false, 0]);
      }
      expect(mockSent).toEqual([]);
      // The one row there is: the operator-notice module's own word that the platform cannot be had — a code, on the
      // operator's SINK (the wired tenant's store here), raised by it for any notice. Nothing in the other firm's store.
      expect(mockDbs[2].raised).toEqual([]);
      expect(mockDbs[3].raised).toEqual([{ source: 'app', kind: 'operator_notice_fallback', severity: 'warning' }]);
      expect(logged.filter(([, l]) => l.startsWith('[alerting]'))).toEqual([['warn', NOT_SENT(2, 'no_platform', 'OPERATOR_NOTICE_NO_PLATFORM')], ['warn', NOT_SENT(3, 'no_platform', 'OPERATOR_NOTICE_NO_PLATFORM')]]);
    });
    expect((await step(D)).out.operator_auto.code).toBe('sent');
    expect(mockSent.map((x) => [x.m.to, x.db.name])).toEqual([[PLAT.email_it, mockDbs[1].name]]);
  });

  test('the firm\'s hourly budget of these notices is spent: not sent, not stamped — and the budget is its own kind, alert_auto', async () => {
    give(D, ALERT(5));
    on(D);
    const B = notice._test().BUDGET;
    for (let i = 0; i < B; i += 1) tenant.run(D, () => notice.asOperator(mockDbs[2], () => {}, { kind: 'alert_auto', platformOnly: true }));
    logged.length = 0;
    quiet(D, await step(D), 'budget', NOT_SENT(2, 'budget', 'OPERATOR_NOTICE_BUDGET'));
    // a superuser's own send (kind alert_report) is another budget: this one spent none of it
    let ran = 0;
    for (let i = 0; i < B; i += 1) tenant.run(D, () => notice.asOperator(mockDbs[2], () => { ran += 1; }, { kind: 'alert_report', platformOnly: true }));
    expect(ran).toBe(B);
  });

  test('the mail fails: not stamped, and the same alerts go with the next sweep', async () => {
    give(D, ALERT(5));
    on(D);
    mockMail.fails = 'relay said 451 4.7.1 try later';
    quiet(D, await step(D), 'failed', NOT_SENT(2, 'failed', 'error'));
    expect(all(logged)).not.toContain('relay said');           // the provider's words stay out of the firm's line
    mockMail.fails = null;
    expect((await step(D)).out.operator_auto).toEqual({ code: 'sent', sent: 1, recorded: 1, waiting: 0 });
  });

  test.each([['IT address (email_it)', { email_automations: PLAT.email_automations }], ['sender (email_automations)', { email_it: PLAT.email_it }]])('the operator has no %s: not sent, not stamped', async (_what, rows) => {
    await has(P, rows);
    for (const db of Object.values(mockDbs)) db.sql.length = 0;
    give(D, ALERT(5));
    on(D);
    quiet(D, await step(D), 'failed', NOT_SENT(2, 'failed', 'error'));
    expect(require('../services/emailService').sendEmail).not.toHaveBeenCalled();   // refused here, before the mail service is asked
  });

  test('the firm\'s database lacks the two columns (the migration has not run there): not sent, said as no_columns', async () => {
    give(D, ALERT(5));
    on(D);
    mockDbs[2].columns = false;
    quiet(D, await step(D), 'no_columns', NOT_SENT(2, 'no_columns', 'ER_BAD_FIELD_ERROR'));
  });

  test('the read of the alerts fails: not sent', async () => {
    give(D, ALERT(5));
    on(D);
    mockDbs[2].failSelect = Object.assign(new Error('connect ECONNRESET for the client Jo'), { code: 'ECONNRESET' });
    quiet(D, await step(D), 'failed', NOT_SENT(2, 'failed', 'ECONNRESET'));
    expect(all(logged)).not.toContain('Jo');
  });

  test('the switch itself cannot be read: it is off — nothing sent, nothing in the sweep\'s answer, no line, no throw', async () => {
    give(D, ALERT(5));
    on(D);
    mockDbs[2].failSetting = Object.assign(new Error('gone'), { code: 'PROTOCOL_CONNECTION_LOST' });
    const got = await step(D);
    expect(got.thrown).toBeNull();
    expect(got.out).toEqual({});
    expect(mockSent).toEqual([]);
    expect(logged).toEqual([]);
    expect(sqlOf(D)).toEqual(['SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1']);
    expect(stamps(D)).toEqual([[5, null, null]]);
  });

  test.each([
    ['a database that takes reads and refuses writes', () => Object.assign(new Error('The MySQL server is running with the --read-only option for the client Jo'), { code: 'ER_OPTION_PREVENTS_STATEMENT' }), 'failed', 'ER_OPTION_PREVENTS_STATEMENT'],
    ['a row locked past the lock wait', () => Object.assign(new Error('Lock wait timeout exceeded for the client Jo'), { code: 'ER_LOCK_WAIT_TIMEOUT' }), 'failed', 'ER_LOCK_WAIT_TIMEOUT'],
  ])('the rows cannot be written (%s): found BEFORE the mail — nothing is sent, nothing stamped, one line', async (_n, err, code, said) => {
    give(D, ALERT(5)); give(D, ALERT(6));
    on(D);
    mockDbs[2].failProbe = err();
    quiet(D, await step(D), code, NOT_SENT(2, code, said));
    expect(require('../services/emailService').sendEmail).not.toHaveBeenCalled();
    expect(mockDbs[2].sql.slice(-3)).toEqual([[MOCK_COUNT, []], [MOCK_PROBE, [[5, 6]]], [MOCK_RELEASE_LOCK, []]]);
    expect(all(logged)).not.toContain('Jo');
    // writable again: the same rows go with the next sweep, once
    mockDbs[2].failProbe = null;
    expect((await step(D)).out.operator_auto).toEqual({ code: 'sent', sent: 2, recorded: 2, waiting: 0 });
    expect(mockSent).toHaveLength(1);
  });

  test('the probe changes nothing: a row it passed over and the mail then failed for reads exactly as before', async () => {
    give(D, ALERT(5));
    on(D);
    const before = JSON.stringify([...mockDbs[2].alerts.values()]);
    mockMail.fails = 'relay said: no';
    const got = await step(D);
    expect(got.out.operator_auto.code).toBe('failed');
    expect(sqlOf(D)).toContain(MOCK_PROBE);
    expect(sqlOf(D)).not.toContain(MOCK_STAMP);
    expect(JSON.stringify([...mockDbs[2].alerts.values()])).toBe(before);
  });

  test('a handle that pins no connection cannot hold the lock: not sent', async () => {
    give(D, ALERT(5));
    on(D);
    const keep = mockDbs[2].getConnection;
    mockDbs[2].getConnection = undefined;
    try { quiet(D, await step(D), 'failed', NOT_SENT(2, 'failed', 'error')); } finally { mockDbs[2].getConnection = keep; }
  });

  test('another sweep of the same database is sending at this moment (the lock is taken): this one sends nothing and takes nothing', async () => {
    give(D, ALERT(5));
    on(D);
    mockDbs[2].lockHeld = true;
    const got = await step(D);
    expect(got.thrown).toBeNull();
    expect(got.out).toEqual({ operator_auto: { code: 'busy', sent: 0 } });
    expect(mockSent).toEqual([]);
    expect(sqlOf(D)).toEqual(['SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1', MOCK_GET_LOCK]);
    expect([mockDbs[2].lockHeld, mockDbs[2].lockReleased, mockDbs[2].connsOut]).toEqual([true, 0, 0]);   // the other sweep's lock is not released by this one
    expect(logged).toEqual([['warn', '[alerting] tenant 2: the automatic alert report is being sent by another sweep — nothing sent by this one']]);
  });

  test('two sweeps of one firm at the same moment: ONE notice, one stamp; the second finds the lock and sends nothing', async () => {
    give(D, ALERT(5)); give(D, ALERT(6));
    on(D);
    let open;
    mockMail.gate = new Promise((r) => { open = r; gatesToOpen.push(r); });
    const a = step(D);
    for (let i = 0; i < 20 && !mockDbs[2].sql.some(([f]) => f === MOCK_COUNT); i += 1) await settle();   // bounded: the first is at its mail
    const b = await step(D);
    expect(b.out).toEqual({ operator_auto: { code: 'busy', sent: 0 } });
    open();
    expect((await a).out.operator_auto).toEqual({ code: 'sent', sent: 2, recorded: 2, waiting: 0 });
    expect(mockSent).toHaveLength(1);
    expect(sqlOf(D).filter((f) => f === MOCK_STAMP)).toHaveLength(1);
    expect([mockDbs[2].lockHeld, mockDbs[2].connsOut]).toEqual([false, 0]);
    // and the lock is free for the next sweep
    give(D, ALERT(7));
    expect((await step(D)).out.operator_auto.code).toBe('sent');
  });

  test('the mail left and the stamp failed: said as it is, in the log as an error — after a probe that passed; the rows read unsent and the next sweep sends them again', async () => {
    give(D, ALERT(5));
    on(D);
    mockDbs[2].failStamp = Object.assign(new Error('Lock wait timeout exceeded for the client Jo'), { code: 'ER_LOCK_WAIT_TIMEOUT' });
    const got = await step(D);
    expect(got.thrown).toBeNull();
    expect(got.out).toEqual({ operator_auto: { code: 'sent_unrecorded', sent: 1, recorded: 0 } });
    expect(mockSent).toHaveLength(1);
    expect(stamps(D)).toEqual([[5, null, null]]);
    expect(logged).toEqual([['error', '[alerting] tenant 2: 1 alert(s) were sent to the platform operator automatically and could NOT be recorded as sent (ER_LOCK_WAIT_TIMEOUT) — the next sweep sends them again']]);
    expect([mockDbs[2].lockHeld, mockDbs[2].connsOut]).toEqual([false, 0]);
    expect(writesTo(D).filter((f) => /^INSERT/i.test(f))).toEqual([]);
  });
});

describe('the operator\'s own tenant sends itself nothing', () => {
  test('the platform tenant with the switch on: no mail, no stamp, no line — its alerts are already in its own store', async () => {
    give(P, ALERT(5));
    on(P);
    const got = await step(P);
    expect(got.thrown).toBeNull();
    expect(got.out).toEqual({ operator_auto: { code: 'is_operator', sent: 0 } });
    expect(mockSent).toEqual([]);
    expect(stamps(P)).toEqual([[5, null, null]]);
    expect(writesTo(P)).toEqual([]);
    expect(logged).toEqual([]);
    expect([mockDbs[1].lockHeld, mockDbs[1].connsOut]).toEqual([false, 0]);
  });

  test('the switch OPERATOR_NOTICES unset — the wired firm is the operator by design: its own switch does nothing, and another firm\'s notice goes to it', async () => {
    delete process.env.OPERATOR_NOTICES;
    expect(notice.noticeOwner()).toBe(W);
    give(W, ALERT(5)); give(D, ALERT(6));
    on(W); on(D);
    expect((await step(W)).out).toEqual({ operator_auto: { code: 'is_operator', sent: 0 } });
    expect(mockSent).toEqual([]);
    expect(stamps(W)).toEqual([[5, null, null]]);
    expect(logged).toEqual([]);
    expect((await step(D)).out.operator_auto).toEqual({ code: 'sent', sent: 1, recorded: 1, waiting: 0 });
    expect(mockSent.map((x) => [x.m.to, x.m.from, x.db, x.as])).toEqual([[FIRM.email_it, FIRM.email_automations, mockDbs[3], W]]);
    expect(mockSent[0].m.subject).toBe(`${TAG[2]}[YisraCase] Alert report (automatic): 1 alert(s)`);
  });
});

describe('inside the sweep (runErrorSweep)', () => {
  const STATE = { wf_step_id: 1, job_result_id: 1, seq_log_id: 1, hook_exec_id: 1, email_ingest_id: 1, phone_ingest_id: 1, campaign_sent_at: '2026-12-31 14:00:00' };
  const sweepable = (t) => { mockDbs[t.id].lenient = true; mockDbs[t.id].settings.error_sweep_state = JSON.stringify(STATE); };
  const heartbeats = (t) => mockDbs[t.id].sql.filter(([f, p]) => /^INSERT INTO app_settings/.test(f) && p[0] === 'alert_last_sweep_at');
  const at = (t, re) => mockDbs[t.id].sql.findIndex(([f, p]) => (typeof re === 'string' ? f === re : re(f, p)));

  test('it is the sweep\'s LAST step — after the digest was decided and the heartbeat written — and its answer rides in the sweep\'s', async () => {
    give(D, ALERT(5));
    on(D);
    sweepable(D);
    const out = await alerting.runErrorSweep(mockDbs[2], {});
    await settle();
    expect(out.operator_auto).toEqual({ code: 'sent', sent: 1, recorded: 1, waiting: 0 });
    expect(out.email_sent).toBe(false);                 // the firm's own digest had nothing to mail: the report goes all the same
    expect(heartbeats(D)).toHaveLength(1);
    const digestRead = at(D, (f) => /WHERE a\.digested_at IS NULL/.test(f));
    const beat = at(D, (f, p) => /^INSERT INTO app_settings/.test(f) && p[0] === 'alert_last_sweep_at');
    const sw = at(D, (f, p) => f === 'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1' && p[0] === KEY);
    expect(digestRead).toBeGreaterThan(-1);
    expect(beat).toBeGreaterThan(digestRead);
    expect(sw).toBeGreaterThan(beat);
    expect(sqlOf(D).slice(sw)).toEqual(['SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1', MOCK_GET_LOCK, MOCK_SELECT, MOCK_COUNT, MOCK_PROBE, MOCK_STAMP, MOCK_RELEASE_LOCK]);
    expect(mockSent.map((x) => x.m.subject)).toEqual([`${TAG[2]}[YisraCase] Alert report (automatic): 1 alert(s)`]);
  });

  test('the firm\'s own digest could not be mailed (no recipients): the report to the operator still goes', async () => {
    give(D, ALERT(5));
    on(D);
    sweepable(D);
    mockDbs[2].digest = [{ id: 5, source: 'app', kind: 'route_500', group_key: 'route_500:5', severity: 'error', title: 't', message: 'm', ref_table: null, ref_id: null, context: null, created_at: AT(55), first_seen: null, last_alerted_at: null, occurrence_count: 1 }];
    const out = await alerting.runErrorSweep(mockDbs[2], {});
    await settle();
    expect(out.email_sent).toBe(false);
    expect(heartbeats(D)).toHaveLength(0);              // the sweep was not healthy: its own digest failed
    expect(out.operator_auto).toEqual({ code: 'sent', sent: 1, recorded: 1, waiting: 0 });
    expect(mockSent).toHaveLength(1);
    expect(mockSent[0].m.to).toBe(PLAT.email_it);
  });

  test('the firm\'s own digest is in its cooldown (nothing mailed to the firm): the report to the operator still goes', async () => {
    give(D, ALERT(5));
    on(D);
    sweepable(D);
    mockDbs[2].settings.alert_recipients = 'tech@birch.example.test';
    mockDbs[2].digest = [{ id: 5, source: 'app', kind: 'route_500', group_key: 'route_500:5', severity: 'error', title: 't', message: 'm', ref_table: null, ref_id: null, context: null, created_at: AT(55), first_seen: null, last_alerted_at: new Date(Date.now() - 60 * 1000), occurrence_count: 1 }];
    const out = await alerting.runErrorSweep(mockDbs[2], {});
    await settle();
    expect([out.groups_suppressed, out.email_sent]).toEqual([1, false]);
    expect(out.operator_auto).toEqual({ code: 'sent', sent: 1, recorded: 1, waiting: 0 });
    expect(mockSent.map((x) => x.m.to)).toEqual([PLAT.email_it]);
  });

  test('a dry run sends nothing and does not even read the switch', async () => {
    give(D, ALERT(5));
    on(D);
    sweepable(D);
    const out = await alerting.runErrorSweep(mockDbs[2], { dry_run: true });
    await settle();
    expect(out.dry_run).toBe(true);
    expect('operator_auto' in out).toBe(false);
    expect(at(D, (f, p) => p && p[0] === KEY)).toBe(-1);
    expect(mockSent).toEqual([]);
    expect(stamps(D)).toEqual([[5, null, null]]);
  });

  test('the switch off: the sweep\'s answer has no operator_auto and nothing is mailed', async () => {
    give(D, ALERT(5));
    sweepable(D);
    const out = await alerting.runErrorSweep(mockDbs[2], {});
    await settle();
    expect('operator_auto' in out).toBe(false);
    expect(mockSent).toEqual([]);
    expect(heartbeats(D)).toHaveLength(1);
  });

  test('a report that fails does not fail the sweep: it resolves, its heartbeat is written, and NO alert row is raised about it in the firm\'s store', async () => {
    give(D, ALERT(5));
    on(D);
    sweepable(D);
    mockMail.fails = 'relay down';
    const out = await alerting.runErrorSweep(mockDbs[2], {});
    await settle();
    expect(out.operator_auto).toEqual({ code: 'failed', sent: 0 });
    expect(heartbeats(D)).toHaveLength(1);
    for (const id of [1, 2, 3]) expect([id, mockDbs[id].sql.filter(([f]) => /^INSERT (IGNORE )?INTO system_alerts/i.test(f))]).toEqual([id, []]);
    expect(stamps(D)).toEqual([[5, null, null]]);
    expect(logged.filter(([, l]) => /automatic alert report/.test(l))).toHaveLength(1);
  });
});

describe('where the code stands', () => {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'alerting.js'), 'utf8');
  const fn = src.slice(src.indexOf('async function _autoSendToOperator('), src.indexOf('const WM_DEFS = ['));

  test('the notice is sent platformOnly, as its own kind, and never through alert() — no row is written about it anywhere', () => {
    expect(fn.match(/\basOperator\(/g)).toHaveLength(1);
    expect(fn).toContain("}, { kind: 'alert_auto', platformOnly: true });");
    expect(fn).not.toMatch(/[^\w.]alert\((?!s\))|INSERT/);
    expect(fn).not.toMatch(/sweepHealthy/);
  });

  test('the sweep calls it once, last, and not on a dry run', () => {
    expect(src.match(/_autoSendToOperator\(db, owner, out\)/g)).toHaveLength(2);     // its definition and its one call
    const tail = src.slice(src.indexOf('  // ── HEARTBEAT'), src.indexOf('module.exports = { alert, runErrorSweep'));
    expect(tail.trimEnd().endsWith('if (!dryRun) await _autoSendToOperator(db, owner, out);\n\n  return out;\n}')).toBe(true);
  });

  test('the route\'s mail for one alert and the automatic notice are built by ONE module: the route keeps no copy of the bounds', () => {
    const route = fs.readFileSync(path.join(__dirname, '..', 'routes', 'admin.systemAlerts.js'), 'utf8');
    expect(route).toContain('const { operatorMail, SEND_LOCK } = require("../lib/alertReport");');
    expect(route).not.toMatch(/function (bounded|when|operatorMail)\b|MESSAGE_MAX|CONTEXT_MAX/);
    expect([report.MESSAGE_MAX, report.CONTEXT_MAX, report.SUBJECT_TITLE_MAX]).toEqual([32 * 1024, 16 * 1024, 120]);
  });
});
