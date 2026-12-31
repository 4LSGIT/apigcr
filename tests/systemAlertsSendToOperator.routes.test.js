// tests/systemAlertsSendToOperator.routes.test.js
//
// Tenancy E1 — POST /admin/system-alerts/:id/send-to-operator
// (routes/admin.systemAlerts.js): a firm's superuser sends ONE alert of the
// firm's own System Alerts, text included, to the platform operator.
//
// THE WORLD is production's shape, three tenants in one process (the harness
// of tests/operatorNotices.platform.test.js): env IMPLICIT_TENANT_ID=3, so
// the FIRM is the wired tenant 3, tenant 1 is `platform`, tenant 2 another
// firm. Each has its own database stand-in with its own app_settings rows and
// its own alerts; every address differs by tenant.
//
// REAL: the router, lib/auth.superuser.js (the superuser check, the step-up,
// its rate limit, the audit writer), lib/operatorNotice.js (who the operator
// is, the budget, mark), lib/platformDb.js, lib/firmConfig.js,
// lib/rateLimiter.js, lib/appBuild.js. STAND-INS: emailService (records what
// it was handed, through which handle, as which tenant), the layer that reads
// the sign-in (sets req.auth), the pool modules. The database stand-in
// answers by SQL text from an in-memory world and THROWS on a statement it
// does not know — and on an id parameter that is not text — so an added query
// or a value from the request body cannot pass unseen. That MySQL does what
// the stand-in does for the SELECT and the conditional stamp is the twin's:
// tests/systemAlertsSendToOperator.mysql.test.js.
//
// Every name, address and value is made up. Every wait is bounded.
// Only `//` comments in this file.
// Run: npx jest --runTestsByPath tests/systemAlertsSendToOperator.routes.test.js
'use strict';

process.env.IMPLICIT_TENANT_ID = '3';   // read once, when lib/tenant.js loads below; this file's own process.env
for (const k of ['APP_URL', 'AUTO_EMAIL', 'IT_EMAIL', 'FIRM_EMAIL', 'MASTER_DATABASE', 'OPERATOR_NOTICES', 'ALERT_SINK']) delete process.env[k];
process.env.ENVIRONMENT = 'test';
process.env.SU_STEPUP = '0';            // the step-up has one test of its own, which turns it on

const mockFlat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const mockNoColumn = () => Object.assign(new Error("Unknown column 'sent_to_operator_at' in 'field list'"), { code: 'ER_BAD_FIELD_ERROR', errno: 1054 });
// The lock the send shares with the sweep's automatic notice: lib/dbLock.js's own expression for the name (the real
// module, read when a statement arrives), pinned below against what the route and the sweep hold.
const mockLockSql = () => {
  const expr = mockFlat(jest.requireActual('../lib/dbLock').literalExpr('alert_auto_send'));
  return { get: `SELECT GET_LOCK(${expr}, ?) AS got`, release: `SELECT RELEASE_LOCK(${expr})` };
};
const MOCK_LIST = 'SELECT id, source, kind, group_key, severity, title, message, context, ref_table, ref_id, digested_at, resolved_at, acked_at, acked_by, created_at';
// One tenant's database: its settings, its alerts, and every statement it was sent.
function mockMakeDb(name) {
  const db = { name, settings: {}, alerts: new Map(), seen: new Map(), users: new Map(), sql: [], audits: [], columns: true, noSeenTable: false, failStamp: null, failRead: null, lockHeld: false, locks: [] };
  db.query = async (sql, params = []) => {
    const f = mockFlat(sql);
    db.sql.push([f, params]);
    // One holder per database, as the engine has it between two connections; the wait must be 0.
    if (f === mockLockSql().get) {
      if (params.length !== 1 || params[0] !== 0) throw new Error('the lock was asked for with a wait');
      if (db.lockHeld) { db.locks.push('busy'); return [[{ got: 0 }], []]; }
      db.lockHeld = true; db.locks.push('got');
      return [[{ got: 1 }], []];
    }
    if (f === mockLockSql().release) { if (!db.lockHeld) throw new Error('a lock was released that nobody held'); db.lockHeld = false; db.locks.push('released'); return [[{ r: 1 }], []]; }
    if (/^INSERT INTO admin_audit_log/i.test(f)) { db.audits.push(params); return [{ affectedRows: 1 }, []]; }
    if (f.startsWith('SELECT `value` FROM app_settings WHERE `key` = ?')) return [db.settings[params[0]] != null ? [{ value: db.settings[params[0]] }] : [], []];
    if (f.startsWith('SELECT `key`, `value` FROM app_settings')) return [Object.entries(db.settings).filter(([k, v]) => v != null && params[0].includes(k)).map(([key, value]) => ({ key, value })), []];
    if (f === 'SELECT id, source, kind, group_key, severity, title, message, context, created_at, sent_to_operator_at FROM system_alerts WHERE id = ? LIMIT 1') {
      if (typeof params[0] !== 'string' || params.length !== 1) throw new Error('the alert id reached SQL as something other than one string');
      if (db.failRead) throw db.failRead;
      if (!db.columns) throw mockNoColumn();
      const r = db.alerts.get(params[0]);
      return [r ? [{ ...r }] : [], []];
    }
    if (f === 'SELECT first_seen, last_seen, occurrence_count FROM alert_state WHERE group_key = ? LIMIT 1') {
      if (db.noSeenTable) throw Object.assign(new Error("Table 'x.alert_state' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' });
      const s = db.seen.get(params[0]);
      return [s ? [{ ...s }] : [], []];
    }
    if (f === 'SELECT user_name FROM users WHERE user = ? LIMIT 1') { const u = db.users.get(params[0]); return [u ? [{ user_name: u }] : [], []]; }
    if (f === 'UPDATE system_alerts SET sent_to_operator_at = UTC_TIMESTAMP(), sent_to_operator_by = ? WHERE id = ? AND sent_to_operator_at IS NULL') {
      if (typeof params[1] !== 'string' || !Number.isInteger(params[0]) || params.length !== 2) throw new Error('the stamp was handed something other than (a user id, the id text)');
      if (db.failStamp) throw db.failStamp;
      if (db.goneAtStamp) db.alerts.delete(params[1]);
      const r = db.alerts.get(params[1]);
      if (!r || r.sent_to_operator_at != null) return [{ affectedRows: 0 }, []];
      r.sent_to_operator_at = new Date('2026-12-31T15:04:05.000Z'); r.sent_to_operator_by = params[0];
      return [{ affectedRows: 1 }, []];
    }
    if (f === 'SELECT sent_to_operator_at FROM system_alerts WHERE id = ? LIMIT 1') {
      if (typeof params[0] !== 'string') throw new Error('the alert id reached SQL as something other than one string');
      const r = db.alerts.get(params[0]);
      return [r ? [{ sent_to_operator_at: r.sent_to_operator_at }] : [], []];
    }
    // the list (GET /admin/system-alerts)
    if (f.startsWith(`${MOCK_LIST}, sent_to_operator_at, sent_to_operator_by FROM system_alerts WHERE `)) {
      if (!db.columns) throw mockNoColumn();
      if (db.failRead) throw db.failRead;
      return [[...db.alerts.values()].map((r) => ({ ...r })), []];
    }
    if (f.startsWith(`${MOCK_LIST} FROM system_alerts WHERE `)) return [[...db.alerts.values()].map(({ sent_to_operator_at: _a, sent_to_operator_by: _b, ...r }) => r), []];
    if (f.startsWith('SELECT COUNT(*) AS total FROM system_alerts WHERE ')) return [[{ total: db.alerts.size }], []];
    if (f.startsWith('SELECT SUM(severity=\'critical\'')) return [[{ open_critical: 0, open_error: db.alerts.size, open_warning: 0, acked: 0, resolved_7d: 0, undigested: 0 }], []];
    if (f === 'SELECT DISTINCT source FROM system_alerts ORDER BY source') return [[{ source: 'app' }], []];
    if (/^UPDATE system_alerts SET acked_at = NOW\(\), acked_by = \? WHERE id IN \(\?\)/.test(f)) return [{ affectedRows: 1 }, []];
    throw new Error('unscripted statement: ' + f.slice(0, 200));
  };
  const conn = { query: db.query, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
  db.getConnection = async () => conn;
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
    tenantOf: (h) => (h === mockDbs[1] ? require('../lib/tenant').byId(1) : h === mockDbs[2] ? require('../lib/tenant').byId(2) : real.tenantOf(h)),
  });
});
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const mockSent = [];                            // per mail: the message, the handle it went through, the ambient tenant at the send
const mockMail = { fails: null, held: null, gate: null };
jest.mock('../services/emailService', () => ({
  sendEmail: jest.fn(async (db, m) => {
    if (!m.from || !m.to || !m.subject) throw new Error('Missing required email fields (from, to, subject)');   // the real service's first line
    if (mockMail.gate) await mockMail.gate;
    if (mockMail.fails) throw new Error(mockMail.fails);
    mockSent.push({ m, db, as: require('../lib/tenant').current() });
    return mockMail.held || {};
  }),
}));
jest.mock('express-rate-limit', () => () => (req, res, next) => next());
// What the sign-in layer found rides in a header of the test's own, so two requests in flight keep their own.
jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => { req.auth = JSON.parse(req.headers['x-test-auth']); next(); });

const express = require('express');
const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const platformDb = require('../lib/platformDb');
const notice = require('../lib/operatorNotice');
const appBuild = require('../lib/appBuild');

const W = tenant.implicit();
const P = tenant._test({ add: { id: 1, slug: 'platform' } });
const D = tenant._test({ add: { id: 2, slug: 'birch-firm' } });

const FIRM = { email_it: 'tech@firm.example.test', email_automations: 'robot@firm.example.test' };
const BIRCH = { email_it: 'tech@birch.example.test', email_automations: 'robot@birch.example.test' };
const PLAT = { email_it: 'ops@platform.example.test', email_automations: 'robot@platform.example.test' };
// What must never show in what another tenant's caller is told or in its audit rows.
const OF_PLATFORM = /platform\.example\.test|relay said|email_automations|email_it|closed for|2026-07-16/;
const TAG = { 2: '[tenant 2 birch-firm] ', 3: '[tenant 3 4lsg] ' };
const LINE = { 2: 'From tenant 2 (birch-firm).', 3: 'From tenant 3 (4lsg).' };

const all = (v) => JSON.stringify(v);
const settle = () => new Promise((r) => setImmediate(r));
const CONTEXT = { route: 'GET /api/cases/:id', status: 500, error: { name: 'TypeError', stack: 'TypeError: x is not a function\n    at one (a.js:1:1)' } };
const ALERT = (over = {}) => ({
  id: 5, source: 'app', kind: 'route_500', group_key: 'route_500:GET /api/cases/:id', severity: 'error',
  title: 'A request failed: GET /api/cases/:id', message: 'TypeError: x is not a function\nfor the client Jo <Sample>', context: CONTEXT,
  ref_table: null, ref_id: null, digested_at: null, resolved_at: null, acked_at: null, acked_by: null,
  created_at: new Date('2026-12-30T14:05:06.000Z'), sent_to_operator_at: null, sent_to_operator_by: null, ...over,
});
const SEEN = { first_seen: new Date('2026-12-29T08:00:00.000Z'), last_seen: new Date('2026-12-30T14:05:06.000Z'), occurrence_count: 12 };

async function has(t, rows) {
  const db = mockDbs[t.id];
  db.settings = { ...rows };
  firmConfig._test({ tenant: t, resetCache: true, db });
  await firmConfig.prime(t);
}

const BY = { 1: P, 2: D, 3: W };
let server; let base; let logged;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { const t = BY[req.headers['x-test-tenant']]; req.db = mockDbs[t.id]; req.tenant = t; return tenant.run(t, next); });
  app.use(require('../routes/admin.systemAlerts'));
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => { for (const k of ['OPERATOR_NOTICES', 'ALERT_SINK', 'SU_STEPUP']) delete process.env[k]; jest.restoreAllMocks(); server.closeAllConnections(); server.close(done); });

// Every gate a test closes is opened again when the test ends, passed or failed: a request or a step left waiting
// on one would keep the server (and the lock's connection) busy and the jest process from exiting.
const gatesToOpen = [];
afterEach(() => { for (const open of gatesToOpen.splice(0)) open(); });


beforeEach(async () => {
  process.env.OPERATOR_NOTICES = 'platform';
  process.env.SU_STEPUP = '0';
  mockSent.length = 0; mockMail.fails = null; mockMail.held = null; mockMail.gate = null;
  for (const db of Object.values(mockDbs)) {
    db.sql.length = 0; db.audits.length = 0; db.alerts.clear(); db.seen.clear(); db.users.clear();
    db.columns = true; db.noSeenTable = false; db.failStamp = null; db.failRead = null; db.goneAtStamp = false; db.lockHeld = false; db.locks.length = 0;
  }
  await has(W, FIRM); await has(D, BIRCH); await has(P, PLAT);
  for (const db of Object.values(mockDbs)) db.sql.length = 0;
  platformDb._test({ sinkOwner: null, reset: true });
  notice._test({ reset: true });
  logged = [];
  for (const m of ["log", "warn", "error"]) jest.spyOn(console, m).mockImplementation((...a) => { logged.push(a.map((x) => (x instanceof Error ? x.message : typeof x === 'string' ? x : all(x))).join(' ')); });
});
afterEach(() => { jest.restoreAllMocks(); });

let uidSeq = 100;
const SU = () => ({ type: 'jwt', userId: (uidSeq += 1), username: 'sam.super', roles: ['staff', 'su'] });
// One request as tenant `t`. `auth` is what the sign-in layer found.
async function call(t, method, path, { auth = SU(), body, raw } = {}) {
  const init = { method, headers: { 'content-type': 'application/json', 'x-test-tenant': String(t.id), 'x-test-auth': JSON.stringify(auth) } };
  if (raw !== undefined) init.body = raw; else if (body !== undefined) init.body = JSON.stringify(body);
  const r = await fetch(base + path, init);
  const answer = await r.json();
  await settle();
  return { status: r.status, body: answer, auth };
}
const send = (t, id = 5, o) => call(t, 'POST', `/admin/system-alerts/${id}/send-to-operator`, o);
const give = (t, row = ALERT(), seen = SEEN) => { const db = mockDbs[t.id]; db.alerts.set(String(row.id), row); if (seen) db.seen.set(row.group_key, seen); return row; };
// The statements a database was sent that name system_alerts (the audit rows are counted apart).
const alertSql = (t) => mockDbs[t.id].sql.filter(([f]) => /\bsystem_alerts\b/.test(f) && !/^INSERT INTO admin_audit_log/i.test(f));
const auditOf = (t) => mockDbs[t.id].audits.map((p) => ({ tool: p[0], userId: p[1], status: p[5], error: p[6], details: p[10] ? JSON.parse(p[10]) : null }));
const BUILD = () => `App build: ${appBuild.build}${appBuild.commit ? ` (commit ${String(appBuild.commit).slice(0, 12)})` : ''}`;

test('the world: the firm is the wired tenant 3, tenant 1 is platform, tenant 2 another firm; the platform tenant is the notices\' operator', () => {
  expect(tenant.all().map((t) => [t.id, t.slug])).toEqual([[1, 'platform'], [2, 'birch-firm'], [3, '4lsg']]);
  expect(notice.noticeOwner()).toBe(P);
});

describe('a firm\'s superuser sends one alert', () => {
  test.each([[2, D], [3, W]])('from tenant %i: ONE mail to the platform tenant\'s IT mailbox from its automations sender, naming the firm and holding the row\'s text; the row is stamped in the firm\'s own database', async (id, t) => {
    give(t);
    mockDbs[id].users.set(0, 'never read');
    const auth = SU();
    mockDbs[id].users.set(auth.userId, 'Sam Super');
    const got = await send(t, 5, { auth });
    expect([got.status, got.body]).toEqual([200, { ok: true, sent_to_operator_at: '2026-12-31T15:04:05.000Z' }]);

    expect(mockSent).toHaveLength(1);
    const m = mockSent[0].m;
    expect(Object.keys(m).sort()).toEqual(['from', 'purpose', 'sent_by', 'subject', 'text', 'to']);            // plain text only: no html is built here
    expect([m.from, m.to, m.sent_by, m.purpose]).toEqual([PLAT.email_automations, PLAT.email_it, 0, 'later']);
    expect([mockSent[0].db.name, mockSent[0].as && mockSent[0].as.id]).toEqual(['platform (1)', 1]);      // the operator's handle, in the operator's context
    expect(m.subject).toBe(`${TAG[id]}[YisraCase] Alert report: A request failed: GET /api/cases/:id`);
    expect(m.text).toBe([
      LINE[id],
      '',
      'A superuser of this firm sent this alert from the firm\'s own System Alerts to the platform operator.',
      '',
      `Sent by: Sam Super (user ${auth.userId})`,
      'Alert: #5',
      'Severity: error',
      'Source: app',
      'Kind: route_500',
      'Group: route_500:GET /api/cases/:id',
      'Created: 2026-12-30 14:05:06 UTC',
      'First seen: 2026-12-29 08:00:00 UTC',
      'Last seen: 2026-12-30 14:05:06 UTC',
      'Occurrences: 12',
      BUILD(),
      '',
      '--- title ---',
      'A request failed: GET /api/cases/:id',
      '',
      '--- message ---',
      'TypeError: x is not a function\nfor the client Jo <Sample>',
      '',
      '--- context ---',
      JSON.stringify(CONTEXT, null, 2),
    ].join('\n'));

    // the firm's own database: the read, the stamp with the caller's own id, the read-back — and nothing else on the table
    expect(alertSql(t).map(([f, p]) => [f.slice(0, 44), p])).toEqual([
      ['SELECT id, source, kind, group_key, severity', ['5']],
      ['UPDATE system_alerts SET sent_to_operator_at', [auth.userId, '5']],
      ['SELECT sent_to_operator_at FROM system_alert', ['5']],
    ]);
    expect([mockDbs[id].alerts.get('5').sent_to_operator_by, mockDbs[id].alerts.get('5').sent_to_operator_at.toISOString()]).toEqual([auth.userId, '2026-12-31T15:04:05.000Z']);
    expect(auditOf(t)).toEqual([{ tool: 'system_alerts', userId: auth.userId, status: 'ok', error: null, details: { action: 'send_to_operator', id: '5', held: false, recorded: true } }]);
    // nothing about the alert is written to, or read from, the platform tenant's database by this route
    expect(alertSql(P)).toEqual([]);
    expect(mockDbs[1].audits).toEqual([]);
  });

  test('a second send of the same alert is refused: 409, no mail, nothing written', async () => {
    give(D);
    expect((await send(D)).status).toBe(200);
    mockSent.length = 0; mockDbs[2].sql.length = 0; mockDbs[2].audits.length = 0;
    const again = await send(D);
    expect([again.status, again.body]).toEqual([409, { error: 'This alert was already sent to the operator.', code: 'already_sent' }]);
    expect(mockSent).toEqual([]);
    expect(alertSql(D).map(([f]) => f.slice(0, 6))).toEqual(['SELECT']);
    expect(auditOf(D).map((a) => [a.status, a.error])).toEqual([['rejected_already_sent', 'This alert was already sent to the operator.']]);
  });

  test('held while the operator is closed: stamped all the same, and the answer says held — not until when or why', async () => {
    give(D);
    mockMail.held = { held: true, until: '2026-07-16T13:00:00.000Z', reason: 'closed for the day', job_id: 9 };
    const got = await send(D);
    expect([got.status, got.body]).toEqual([200, { ok: true, sent_to_operator_at: '2026-12-31T15:04:05.000Z', held: true }]);
    expect(mockSent).toHaveLength(1);
    expect(auditOf(D)[0].details).toEqual({ action: 'send_to_operator', id: '5', held: true, recorded: true });
    expect(all([got.body, mockDbs[2].audits])).not.toMatch(OF_PLATFORM);
  });

  test('a row with no group state, no message and no context is sent without them; the name falls back to the sign-in\'s', async () => {
    give(D, ALERT({ message: null, context: null }), null);
    const auth = SU();
    await send(D, 5, { auth });
    const text = mockSent[0].m.text;
    expect(text).toContain(`Sent by: sam.super (user ${auth.userId})`);
    expect(text).not.toMatch(/First seen|Last seen|Occurrences/);
    expect(text.endsWith('--- message ---\n(none)\n\n--- context ---\n(none)')).toBe(true);
  });

  test('a schema with no alert_state table: the alert is still sent, without the group\'s figures', async () => {
    give(D);
    mockDbs[2].noSeenTable = true;
    const got = await send(D);
    expect(got.status).toBe(200);
    expect(mockSent).toHaveLength(1);
    expect(mockSent[0].m.text).not.toMatch(/First seen|Occurrences/);
    expect(mockSent[0].m.text).toContain('Created: 2026-12-30 14:05:06 UTC');
  });

  test('a context stored as JSON text reads the same as one stored as an object', async () => {
    give(D, ALERT({ context: JSON.stringify(CONTEXT) }));
    await send(D);
    expect(mockSent[0].m.text.endsWith(`--- context ---\n${JSON.stringify(CONTEXT, null, 2)}`)).toBe(true);
  });
});

describe('what the mail is bounded to', () => {
  test('a context past 16 KB is cut at 16,384 characters with a line saying so; the message at 32,768', async () => {
    const big = { rows: Array.from({ length: 900 }, (_, i) => ({ i, text: 'x'.repeat(40) })) };
    const pretty = JSON.stringify(big, null, 2);
    expect(pretty.length).toBeGreaterThan(40000);
    const message = `start ${'m'.repeat(40000)} END-OF-MESSAGE`;
    give(D, ALERT({ context: big, message }));
    await send(D);
    const text = mockSent[0].m.text;
    const ctx = text.slice(text.indexOf('--- context ---\n') + '--- context ---\n'.length);
    expect(ctx).toBe(`${pretty.slice(0, 16384)}\n… [truncated: the first 16384 of ${pretty.length} characters]`);
    const msg = text.slice(text.indexOf('--- message ---\n') + '--- message ---\n'.length, text.indexOf('\n\n--- context ---'));
    expect(msg).toBe(`${message.slice(0, 32768)}\n… [truncated: the first 32768 of ${message.length} characters]`);
    expect(text).not.toContain('END-OF-MESSAGE');
    expect(text.length).toBeLessThan(16384 + 32768 + 2000);
  });

  test('a context of exactly 16,384 characters is whole, with no line added', async () => {
    const exact = 'c'.repeat(16384 - 2);                  // a JSON string: two quotes more
    give(D, ALERT({ context: JSON.stringify(exact) }));
    await send(D);
    expect(mockSent[0].m.text.endsWith(`--- context ---\n"${exact}"`)).toBe(true);
  });

  test('the subject holds the title on one line, cut at 120 characters; the body keeps the whole title', async () => {
    const title = `Line one\r\nline two\t${'t'.repeat(300)}`;
    give(D, ALERT({ title }));
    await send(D);
    const m = mockSent[0].m;
    const oneLine = `Line one line two ${'t'.repeat(300)}`;
    expect(m.subject).toBe(`${TAG[2]}[YisraCase] Alert report: ${oneLine.slice(0, 119)}…`);
    expect(m.subject).not.toMatch(/[\r\n\t]/);
    expect(m.text).toContain(`--- title ---\n${title}\n`);
  });

  test('the subject is one mail header line: line breaks, tabs and every other control character of the title are gone from it — the body keeps the title as written', async () => {
    const title = 'Bad\r\nBcc: x@evil.example\tname\u0000\u0007\u001b[31m\u007f end\u000b\u000c.';
    give(D, ALERT({ title }));
    await send(D);
    const { subject, text } = mockSent[0].m;
    expect(subject).toBe(`${TAG[2]}[YisraCase] Alert report: Bad Bcc: x@evil.example name[31m end .`);
    expect(/[\u0000-\u001f\u007f]/.test(subject)).toBe(false);
    expect(text).toContain(`--- title ---\n${title}\n`);
  });

  test('a title of control characters only still has a subject', async () => {
    give(D, ALERT({ title: '\u0001\u0002 \u007f' }));
    await send(D);
    expect(mockSent[0].m.subject).toBe(`${TAG[2]}[YisraCase] Alert report: alert #5`);
  });

  test('a row with an empty title still has a subject', async () => {
    give(D, ALERT({ title: '   ' }));
    await send(D);
    expect(mockSent[0].m.subject).toBe(`${TAG[2]}[YisraCase] Alert report: alert #5`);
  });
});

describe('who may send — the page\'s other write routes\' own chain', () => {
  const NOT_SU = [
    ['a staff member who is not a superuser', () => ({ type: 'jwt', userId: (uidSeq += 1), username: 'pat.staff', roles: ['staff'] })],
    ['an API key, whatever roles it carries', () => ({ type: 'apikey', userId: (uidSeq += 1), username: 'a key', roles: ['staff', 'su'] })],
    ['an AI user carrying the su role', () => ({ type: 'jwt', userId: (uidSeq += 1), username: 'an app', roles: ['su'], userType: 2, user_type: 2, ai: true })],
  ];
  test.each(NOT_SU)('%s is refused exactly as on Ack: 403, no read of the alert, no mail', async (_n, make) => {
    give(D);
    const ack = await call(D, 'POST', '/admin/system-alerts/ack', { auth: make(), body: { ids: [5] } });
    mockDbs[2].sql.length = 0;
    const got = await send(D, 5, { auth: make() });
    expect([got.status, got.body]).toEqual([ack.status, ack.body]);
    expect([got.status, got.body]).toEqual([403, { error: 'Superuser access required' }]);
    expect(alertSql(D)).toEqual([]);
    expect(mockSent).toEqual([]);
    expect(mockDbs[2].alerts.get('5').sent_to_operator_at).toBeNull();
  });

  test('with the step-up on, a superuser who has not confirmed their password is asked to, as on Ack: 401 elevation_required, nothing sent', async () => {
    delete process.env.SU_STEPUP;
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'a test value, made up here';   // secret-scan: allow
    give(D);
    const ack = await call(D, 'POST', '/admin/system-alerts/ack', { body: { ids: [5] } });
    const got = await send(D);
    expect([got.status, got.body]).toEqual([ack.status, ack.body]);
    expect([got.status, got.body.code]).toEqual([401, 'elevation_required']);
    expect(alertSql(D)).toEqual([]);
    expect(mockSent).toEqual([]);
  });

  test('the route\'s guard is the page\'s one guard, and the id is the path\'s', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'routes', 'admin.systemAlerts.js'), 'utf8');
    expect(src).toContain('const guard = superuserOnlyFor("system_alerts");');
    expect(src).toContain('router.post("/admin/system-alerts/:id/send-to-operator", guard, async (req, res) => {');
    const fn = src.slice(src.indexOf('router.post("/admin/system-alerts/:id/send-to-operator"'));
    expect(fn).not.toMatch(/req\.body|req\.query/);        // nothing is read from the request but the path's id and the sign-in
  });
});

describe('what is refused', () => {
  test.each(['0', '01', 'abc', '1e3', '-1', '1.5', '5%20', '1234567890123456789', '5,6', '5 OR 1=1'])('an id that is not a positive whole number (%j): 400, and no statement names the alerts table', async (id) => {
    give(D);
    const got = await call(D, 'POST', `/admin/system-alerts/${encodeURIComponent(id).replace(/%25/g, '%')}/send-to-operator`);
    expect([got.status, got.body]).toEqual([400, { error: 'The alert\'s id must be a whole number.', code: 'bad_id' }]);
    expect(alertSql(D)).toEqual([]);
    expect(mockSent).toEqual([]);
    expect(auditOf(D).map((a) => a.status)).toEqual(['rejected_bad_id']);
  });

  test('a percent-escaped digit is the digit: Express hands the route the decoded text', async () => {
    give(D);
    const got = await call(D, 'POST', '/admin/system-alerts/%35/send-to-operator');
    expect(got.status).toBe(200);
    expect(alertSql(D)[0][1]).toEqual(['5']);
  });

  test('an id of 18 digits is read as text and simply not found', async () => {
    const got = await send(D, '123456789012345678');
    expect([got.status, got.body.code]).toEqual([404, 'not_found']);
    expect(alertSql(D).map(([, p]) => p)).toEqual([['123456789012345678']]);
  });

  test('no such alert: 404, no mail — and another firm\'s alert of the same id is not this firm\'s', async () => {
    give(W);                                            // alert 5 exists in the FIRM's database only
    const got = await send(D);
    expect([got.status, got.body]).toEqual([404, { error: 'There is no such alert.', code: 'not_found' }]);
    expect(mockSent).toEqual([]);
    expect(alertSql(W)).toEqual([]);
    expect(mockDbs[3].alerts.get('5').sent_to_operator_at).toBeNull();
  });

  test('the firm that IS the operator is refused in a plain sentence: 400, nothing mailed, nothing stamped — the platform tenant, and the firm with the switch unset', async () => {
    give(P); give(W);
    const own = await send(P);
    expect([own.status, own.body]).toEqual([400, { error: 'This firm is the platform operator: the alert is already in the operator\'s own System Alerts. Nothing was sent.', code: 'is_operator' }]);
    delete process.env.OPERATOR_NOTICES;
    const firm = await send(W);
    expect([firm.status, firm.body.code]).toEqual([400, 'is_operator']);
    expect(mockSent).toEqual([]);
    expect([mockDbs[1].alerts.get('5').sent_to_operator_at, mockDbs[3].alerts.get('5').sent_to_operator_at]).toEqual([null, null]);
    expect(alertSql(P).map(([f]) => f.slice(0, 6))).toEqual(['SELECT']);
    expect(auditOf(P).map((a) => a.status)).toEqual(['rejected_is_operator']);
  });

  test('past the firm\'s hourly budget of these notices: 429 in a plain sentence, nothing mailed, nothing stamped; another firm and another kind are not touched', async () => {
    const B = notice._test().BUDGET;
    for (let i = 0; i < B; i += 1) tenant.run(D, () => notice.asOperator(mockDbs[2], () => 1, { kind: 'alert_report' }));
    give(D); give(W);
    const got = await send(D);
    expect([got.status, got.body]).toEqual([429, { error: 'Too many alerts were sent to the operator this hour. Try again later. Nothing was sent.', code: 'budget' }]);
    expect(mockSent).toEqual([]);
    expect(mockDbs[2].alerts.get('5').sent_to_operator_at).toBeNull();
    expect(auditOf(D).map((a) => a.status)).toEqual(['rejected_budget']);
    expect((await send(W)).status).toBe(200);                      // the firm's own budget is its own
    // and the kind is this route's own: a firm that spent its `alert` and `issue` budgets still sends
    notice._test({ reset: true });
    for (let i = 0; i < B; i += 1) { tenant.run(D, () => notice.asOperator(mockDbs[2], () => 1, { kind: 'alert' })); tenant.run(D, () => notice.asOperator(mockDbs[2], () => 1, { kind: 'issue' })); }
    expect((await send(D)).status).toBe(200);
  });

  test('the budget counts this route under its own name, 30 an hour', async () => {
    const B = notice._test().BUDGET;
    expect(B).toBe(30);
    for (let i = 1; i <= B; i += 1) { give(D, ALERT({ id: i })); expect((await send(D, i)).status).toBe(200); }
    give(D, ALERT({ id: 99 }));
    expect((await send(D, 99)).body.code).toBe('budget');
    expect(mockSent).toHaveLength(B);
    expect(logged.filter((l) => /more than 30 "alert_report" notices in an hour/.test(l))).toHaveLength(1);
  });

  test('a schema without the two columns (the migration has not run there): 503 in a plain sentence, never a 500 — nothing mailed', async () => {
    give(D);
    mockDbs[2].columns = false;
    const got = await send(D);
    expect([got.status, got.body]).toEqual([503, { error: 'This firm\'s database has not been updated for sending alerts to the operator yet. Nothing was sent.', code: 'no_columns' }]);
    expect(mockSent).toEqual([]);
    expect(auditOf(D).map((a) => a.status)).toEqual(['rejected_no_columns']);
  });

  test('any other failure of the read is a 500 that says nothing of the database', async () => {
    give(D);
    mockDbs[2].failRead = Object.assign(new Error('Connection lost: 10.1.2.3'), { code: 'PROTOCOL_CONNECTION_LOST' });
    const got = await send(D);
    expect([got.status, got.body]).toEqual([500, { error: 'Failed to send the alert to the operator' }]);
    expect(mockSent).toEqual([]);
  });

  test.each([
    ['the operator\'s mail service fails', () => { mockMail.fails = 'relay said: 550 no such sender'; }, 'relay said: 550 no such sender'],
    ['the operator has no IT address', async () => { await has(P, { email_automations: PLAT.email_automations }); }, 'the operator has no IT address (email_it)'],
    ['the operator has no sender', async () => { await has(P, { email_it: PLAT.email_it }); }, 'the operator has no sender (email_automations)'],
  ])('%s: 502 with the fixed sentence, the row NOT stamped, the detail in the server log only — and never the firm\'s own mailbox', async (_n, arrange, detail) => {
    give(D);
    await arrange();
    const got = await send(D);
    expect([got.status, got.body]).toEqual([502, { error: 'The alert could not be sent to the operator. Nothing was recorded as sent.', code: 'failed' }]);
    expect(mockSent).toEqual([]);
    expect(mockDbs[2].alerts.get('5').sent_to_operator_at).toBeNull();
    expect(alertSql(D).map(([f]) => f.slice(0, 6))).toEqual(['SELECT']);
    expect(logged.some((l) => l.includes(detail))).toBe(true);
    expect(all([got.body, mockDbs[2].audits])).not.toMatch(OF_PLATFORM);
    expect(auditOf(D).map((a) => [a.status, a.error])).toEqual([['error', 'The alert could not be sent to the operator. Nothing was recorded as sent.']]);
    // and it may be sent again once the fault is gone
    mockMail.fails = null; await has(P, PLAT);
    expect((await send(D)).status).toBe(200);
  });

  test('the mail went and the stamp could not be written: 200 that says so, never a second mail by itself', async () => {
    give(D);
    mockDbs[2].failStamp = new Error('Lock wait timeout exceeded');
    const got = await send(D);
    expect([got.status, got.body]).toEqual([200, { ok: true, sent_to_operator_at: null, recorded: false }]);
    expect(mockSent).toHaveLength(1);
    expect(auditOf(D)[0].details).toEqual({ action: 'send_to_operator', id: '5', held: false, recorded: false });
  });

  test('the mail went and the row is gone when the stamp is written (deleted meanwhile): the stamp reads back as nothing, and the answer says it was not recorded', async () => {
    give(D);
    mockDbs[2].goneAtStamp = true;
    const got = await send(D);
    expect([got.status, got.body]).toEqual([200, { ok: true, sent_to_operator_at: null, recorded: false }]);
    expect(mockSent).toHaveLength(1);
    expect(auditOf(D)[0].details).toEqual({ action: 'send_to_operator', id: '5', held: false, recorded: false });
  });
});

describe('a value from the request cannot reach SQL', () => {
  test.each([
    ['an object naming every column', JSON.stringify({ id: [0], ids: [1, 2], sent_to_operator_by: 1, sent_to_operator_at: null, group_key: ['x'], user: { toString: 1 } })],
    ['an array', JSON.stringify([0, [0], { id: 0 }])],
  ])('a JSON body that is %s changes nothing: the statements hold the path\'s id as text and the signed-in user\'s own id', async (_n, raw) => {
    give(D);
    const auth = SU();
    const got = await send(D, 5, { auth, raw });
    expect(got.status).toBe(200);
    expect(mockDbs[2].sql.filter(([f]) => !/^INSERT INTO admin_audit_log/i.test(f)).map(([f, p]) => [f.slice(0, 30), p])).toEqual([
      ['SELECT GET_LOCK(IF(CHAR_LENGTH', [0]],
      ['SELECT id, source, kind, group', ['5']],
      ['SELECT first_seen, last_seen, ', ['route_500:GET /api/cases/:id']],
      ['SELECT user_name FROM users WH', [auth.userId]],
      ['UPDATE system_alerts SET sent_', [auth.userId, '5']],
      ['SELECT sent_to_operator_at FRO', ['5']],
      ['SELECT RELEASE_LOCK(IF(CHAR_LE', []],
    ]);
    expect(mockDbs[2].alerts.get('5').sent_to_operator_by).toBe(auth.userId);
  });
});

describe('an alert\'s text is never delivered by the FALLBACK (the notice is sent platformOnly)', () => {
  const REFUSED = { error: 'The alert could not be sent to the operator. Nothing was recorded as sent.', code: 'failed' };
  const suspended = async (fn) => {
    tenant._test({ setRecord: [P, { status: 'suspended' }] });
    try { return await fn(); } finally { tenant._test({ setRecord: [P, { status: 'active' }] }); }
  };

  test('the switch says platform and the platform tenant cannot be had: another firm AND the wired firm are answered 502, nothing is mailed through anyone, nothing stamped — and the wired firm is not told it is the operator', async () => {
    give(D); give(W);
    await suspended(async () => {
      expect(notice.noticeOwner()).toBe(W);                   // the fallback: other notices are the wired tenant's now
      for (const t of [D, W]) {
        const got = await send(t);
        expect([t.id, got.status, got.body]).toEqual([t.id, 502, REFUSED]);
        expect(auditOf(t).map((a) => [a.status, a.error])).toEqual([['rejected_no_platform', REFUSED.error]]);
        expect(alertSql(t).filter(([f]) => f.startsWith('UPDATE'))).toEqual([]);
        expect(mockDbs[t.id].alerts.get('5').sent_to_operator_at).toBeNull();
      }
      expect(mockSent).toEqual([]);
    });
    // the platform tenant is back: the same alert goes to it
    const got = await send(D);
    expect(got.status).toBe(200);
    expect(mockSent.map((x) => [x.m.to, x.db.name])).toEqual([[PLAT.email_it, mockDbs[1].name]]);
  });

  test('a refusal spends none of the firm\'s budget: more refusals than the budget, then the platform tenant is back and the alert is sent', async () => {
    give(D);
    const B = notice._test().BUDGET;
    await suspended(async () => {
      for (let i = 0; i < B + 2; i += 1) {
        let code = null;
        try { tenant.run(D, () => notice.asOperator(mockDbs[2], () => { throw new Error('fn was run'); }, { kind: 'alert_report', platformOnly: true })); } catch (e) { code = e.code; }
        expect(code).toBe('OPERATOR_NOTICE_NO_PLATFORM');
      }
    });
    expect((await send(D)).status).toBe(200);
  });

  test('only a notice that asks for it: in the same fallback a notice without the option is run as the wired tenant, as before', async () => {
    await suspended(async () => {
      const seen = [];
      for (const o of [{ kind: 'alert_report' }, { kind: 'alert_report', platformOnly: false }, { kind: 'alert_report', platformOnly: 1 }, undefined]) {
        tenant.run(D, () => notice.asOperator(mockDbs[2], (db, origin) => { seen.push([db.name, origin && origin.id, tenant.current().id]); }, o));
      }
      expect(seen).toEqual(Array(4).fill([mockDbs[3].name, 2, 3]));
    });
  });

  test('the switch unset — the wired firm is the operator by design, not by fallback: another firm\'s alert goes to it, named, through its own handle', async () => {
    delete process.env.OPERATOR_NOTICES;
    give(D);
    const got = await send(D);
    expect([got.status, got.body.ok]).toEqual([200, true]);
    expect(mockSent).toHaveLength(1);
    expect([mockSent[0].m.from, mockSent[0].m.to, mockSent[0].db.name, mockSent[0].as.id]).toEqual([FIRM.email_automations, FIRM.email_it, mockDbs[3].name, 3]);
    expect(mockSent[0].m.subject.startsWith(TAG[2])).toBe(true);
    expect(mockDbs[2].alerts.get('5').sent_to_operator_at).not.toBeNull();
  });

  test('a switch value that is not understood is the switch unset: sent to the wired firm', async () => {
    process.env.OPERATOR_NOTICES = 'Platform';
    give(D);
    expect((await send(D)).status).toBe(200);
    expect(mockSent[0].m.to).toBe(FIRM.email_it);
  });
});

// Whatever a test did — sent, refused, failed — no request leaves the lock behind.
afterEach(() => {
  expect(Object.values(mockDbs).map((db) => db.lockHeld)).toEqual([false, false, false]);
});

describe('the lock shared with the sweep\'s automatic notice', () => {
  test('the statements are lib/alertReport.js SEND_LOCK, which is lib/dbLock.js\'s name for alert_auto_send in this database (tests/dbLock.sweep.test.js holds lib/alerting.js to the same one)', () => {
    const { SEND_LOCK } = require('../lib/alertReport');
    expect(SEND_LOCK).toBe(require('../lib/dbLock').literalExpr('alert_auto_send'));
    expect(mockLockSql().get).toBe(mockFlat(`SELECT GET_LOCK(${SEND_LOCK}, ?) AS got`));
    expect(SEND_LOCK).toContain("'alert_auto_send'");
    expect(SEND_LOCK).toContain('DATABASE()');
  });

  test('a send takes it before it reads the alert and releases it after the stamp, in the firm\'s own database only', async () => {
    give(D);
    expect((await send(D)).status).toBe(200);
    const order = mockDbs[2].sql.map(([f]) => f).filter((f) => /GET_LOCK|RELEASE_LOCK|\bsystem_alerts\b/.test(f) && !/^INSERT INTO admin_audit_log/i.test(f));
    expect(order.map((f) => f.slice(0, 24))).toEqual([
      'SELECT GET_LOCK(IF(CHAR_',
      'SELECT id, source, kind,',
      'UPDATE system_alerts SET',
      'SELECT sent_to_operator_',
      'SELECT RELEASE_LOCK(IF(C',
    ]);
    expect(mockDbs[2].locks).toEqual(['got', 'released']);
    expect([mockDbs[1].locks, mockDbs[3].locks]).toEqual([[], []]);
  });

  test('held by the sweep (or by anyone): 409 with the in-flight sentence; nothing read, mailed or stamped, and the holder\'s lock is left alone', async () => {
    give(D);
    mockDbs[2].lockHeld = true;
    const got = await send(D);
    expect([got.status, got.body]).toEqual([409, { error: 'This alert is being sent to the operator at this moment.', code: 'in_flight' }]);
    expect(mockSent).toHaveLength(0);
    expect(alertSql(D)).toEqual([]);
    expect(mockDbs[2].locks).toEqual(['busy']);
    expect(mockDbs[2].lockHeld).toBe(true);
    expect(auditOf(D).map((a) => [a.status, a.error])).toEqual([['rejected_in_flight', 'This alert is being sent to the operator at this moment.']]);
    expect(mockDbs[2].alerts.get('5').sent_to_operator_at == null).toBe(true);
    // free again: the same alert is sent
    mockDbs[2].lockHeld = false;
    expect((await send(D)).status).toBe(200);
    expect(mockSent).toHaveLength(1);
  });

  test.each([
    ['no such alert', (db) => { db.alerts.clear(); }, 404],
    ['already sent', (db) => { db.alerts.get('5').sent_to_operator_at = new Date(); }, 409],
    ['a schema without the columns', (db) => { db.columns = false; }, 503],
    ['the read fails', (db) => { db.failRead = new Error('gone away'); }, 500],
    ['the mail fails', () => { mockMail.fails = 'relay said: no'; }, 502],
    ['the stamp fails', (db) => { db.failStamp = new Error('read only'); }, 200],
  ])('released on every way out: %s', async (_n, arrange, status) => {
    give(D);
    arrange(mockDbs[2]);
    expect((await send(D)).status).toBe(status);
    expect(mockDbs[2].locks).toEqual(['got', 'released']);
  });

  test('a bad id is refused before the lock is asked for', async () => {
    expect((await send(D, 'x')).status).toBe(400);
    expect(mockDbs[2].locks).toEqual([]);
  });
});

describe('two requests for one alert at the same moment', () => {
  test('in one process the second is refused while the first is in flight: one mail, one stamp', async () => {
    give(D);
    let open;
    mockMail.gate = new Promise((r) => { open = r; gatesToOpen.push(r); });
    const first = send(D);
    for (let i = 0; i < 200 && !mockDbs[2].sql.some(([f]) => f.startsWith('SELECT user_name')); i += 1) await settle();
    const second = await send(D);
    expect([second.status, second.body]).toEqual([409, { error: 'This alert is being sent to the operator at this moment.', code: 'in_flight' }]);
    open();
    expect((await first).status).toBe(200);
    expect(mockSent).toHaveLength(1);
    expect(alertSql(D).filter(([f]) => f.startsWith('UPDATE'))).toHaveLength(1);
    // the hold is released with the request: a later call reads the stamp
    expect((await send(D)).body.code).toBe('already_sent');
  });

  test('the in-process hold is one alert\'s and the lock one firm\'s: the same id in another firm is sent meanwhile, another alert of the same firm waits; and a refusal releases both', async () => {
    give(D); give(D, ALERT({ id: 6 })); give(W);
    let open;
    mockMail.gate = new Promise((r) => { open = r; gatesToOpen.push(r); });
    const first = send(D);
    // bounded: until tenant 2's request has read its own row and stands at the mail service, which holds it open
    const mailCalls = () => require('../services/emailService').sendEmail.mock.calls.length;
    const before = mailCalls();
    for (let i = 0; i < 400 && !(mockDbs[2].sql.some(([f]) => f.startsWith('SELECT id, source')) && mailCalls() > before); i += 1) await new Promise((r) => setTimeout(r, 5));
    expect(mockDbs[2].sql.some(([f]) => f.startsWith('SELECT id, source'))).toBe(true);
    expect(mailCalls()).toBe(before + 1);
    expect(mockSent).toHaveLength(0);
    mockMail.gate = null;                       // the first stays held on the promise it already awaits; later sends go through
    // WHILE tenant 2's alert 5 is held: the same id in the other firm is sent to the end
    const firm = await send(W);
    expect([firm.status, firm.body.ok]).toEqual([200, true]);
    expect(mockSent.map((x) => x.m.subject.slice(0, 20))).toEqual(['[tenant 3 4lsg] [Yis']);
    // another alert of tenant 2 waits its turn: sends from one database go one at a time (the lock is the database's)
    const other = await send(D, 6);
    expect([other.status, other.body.code]).toEqual([409, 'in_flight']);
    expect(mockDbs[2].alerts.get('6').sent_to_operator_at == null).toBe(true);
    // and tenant 2's alert 5 itself is still held
    expect((await send(D)).body.code).toBe('in_flight');
    open();
    expect((await first).status).toBe(200);
    expect(mockSent).toHaveLength(2);
    expect((await send(D, 6)).status).toBe(200);
    expect(mockSent).toHaveLength(3);
    // a 404 and a failed send leave no hold behind
    expect((await send(D, 77)).status).toBe(404);
    give(D, ALERT({ id: 77 }));
    mockMail.gate = null; mockMail.fails = 'relay said: no';
    expect((await send(D, 77)).status).toBe(502);
    mockMail.fails = null;
    expect((await send(D, 77)).status).toBe(200);
  });
});

describe('the list (GET /admin/system-alerts) and a schema that lags', () => {
  test('with the columns: each row carries them, and the page is told it may offer the send', async () => {
    give(D, ALERT({ sent_to_operator_at: new Date('2026-12-31T09:00:00.000Z'), sent_to_operator_by: 6 }));
    const got = await call(D, 'GET', '/admin/system-alerts');
    expect(got.status).toBe(200);
    expect(got.body.operator_send).toBe(true);
    expect([got.body.rows[0].sent_to_operator_at, got.body.rows[0].sent_to_operator_by]).toEqual(['2026-12-31T09:00:00.000Z', 6]);
    expect(alertSql(D).filter(([f]) => f.startsWith('SELECT id, source')).map(([f]) => f.includes('sent_to_operator_at'))).toEqual([true]);
  });

  test('without them: the list reads as it always did — the same rows, counts and sources — and says the send is not on offer', async () => {
    give(D);
    mockDbs[2].columns = false;
    const got = await call(D, 'GET', '/admin/system-alerts?status=all');
    expect(got.status).toBe(200);
    expect(got.body.operator_send).toBe(false);
    expect(got.body.rows).toHaveLength(1);
    expect(Object.keys(got.body.rows[0])).not.toContain('sent_to_operator_at');
    expect([got.body.rows[0].id, got.body.total, got.body.counts.open_error, got.body.sources]).toEqual([5, 1, 1, ['app']]);
    // tried with the columns first, then without — with the same filter and page
    const lists = alertSql(D).filter(([f]) => f.startsWith('SELECT id, source'));
    expect(lists.map(([f]) => f.includes('sent_to_operator_at'))).toEqual([true, false]);
    expect(lists[0][1]).toEqual(lists[1][1]);
    expect(lists[0][0].replace(', sent_to_operator_at, sent_to_operator_by', '')).toBe(lists[1][0]);
  });

  test('any other failure of the list is still its 500: only a missing column is read around', async () => {
    give(D);
    mockDbs[2].failRead = Object.assign(new Error('Connection lost'), { code: 'PROTOCOL_CONNECTION_LOST' });
    const got = await call(D, 'GET', '/admin/system-alerts');
    expect([got.status, got.body]).toEqual([500, { error: 'Failed to list alerts' }]);
    expect(alertSql(D).filter(([f]) => f.startsWith('SELECT id, source'))).toHaveLength(1);
  });
});
