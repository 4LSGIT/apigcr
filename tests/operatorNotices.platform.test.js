// tests/operatorNotices.platform.test.js
//
/**
 * Tenancy R3 — the operator's notices with env OPERATOR_NOTICES=platform, at
 * the four callers of lib/operatorNotice.js asOperator(): POST /api/alert/it,
 * POST /api/issue-reports, POST /api/feature-requests (and a staff comment),
 * and services/itAlert.js send() (a connected AI app's alert).
 *
 * THE WORLD is production's shape, three tenants in one process: env
 * IMPLICIT_TENANT_ID=3, so the FIRM is the wired tenant 3, tenant 1 is
 * `platform`, tenant 2 another firm. Each has its OWN database stand-in with
 * its own app_settings rows — every address, number and host differs by
 * tenant, so whose setting was read shows in what goes out.
 *
 * WHAT IS LOCKED, per caller, as the firm, as the other firm and as the
 * platform tenant:
 *   - whose settings are read: the platform tenant's recipient (email_it),
 *     sender (alert_from_email, else email_automations), text number and
 *     line — never the caller's, never the firm's environment, never a 4LSG
 *     literal;
 *   - whose handle sends and in whose context: the platform tenant's;
 *   - the origin: the firm's notice names tenant 3 in the subject and at the
 *     top of the body; the platform tenant's own names nobody;
 *   - the answers: the firm gets the fixed sentences (the detail goes to the
 *     server log); the platform tenant's own call keeps every word;
 *   - the budget: the firm is counted, the platform tenant is not;
 *   - what stays the caller's: its audit row, its stored report, its link;
 *   - a platform tenant with no recipient, no sender or no text line: nothing
 *     goes out through anyone else's — a critical alert is mailed and NOT
 *     texted, and says so;
 *   - the fallback (the platform tenant cannot be had) and a value of the
 *     switch that is not understood: the firm is the operator, exactly as
 *     with the switch unset.
 *
 * lib/operatorNotice.js, lib/platformDb.js, lib/firmConfig.js,
 * lib/tenantDefaults.js, the three routers and the service are the real ones.
 * emailService, phoneService, the two auth layers, the limiter and the pool
 * modules are stand-ins; nothing leaves the process. Every wait is bounded.
 * Every name and value is made up. Mutation-checked by jest exit code (R3
 * report).
 *
 * Run: npx jest tests/operatorNotices.platform.test.js
 */
'use strict';

process.env.IMPLICIT_TENANT_ID = '3';   // read once, when lib/tenant.js loads below; this file's own process.env
for (const k of ['APP_URL', 'AUTO_EMAIL', 'IT_EMAIL', 'FIRM_EMAIL', 'MASTER_DATABASE', 'OPERATOR_NOTICES', 'ALERT_SINK']) delete process.env[k];
process.env.ENVIRONMENT = 'test';

const mockFlat = (sql) => String(sql).replace(/\s+/g, ' ').trim();
/** One tenant's database: its app_settings rows, and what was written to it. */
function mockMakeDb(name) {
  const db = { name, settings: {}, calls: [], audits: [], alerts: [], updates: [] };
  db.query = async (sql, params = []) => {
    const f = mockFlat(sql);
    db.calls.push(f.slice(0, 70));
    if (/^INSERT INTO admin_audit_log/i.test(f)) { db.audits.push(params); return [{ affectedRows: 1 }, []]; }
    if (f.startsWith('SELECT `value` FROM app_settings WHERE `key` = ?')) return [db.settings[params[0]] != null ? [{ value: db.settings[params[0]] }] : [], []];
    if (f.startsWith('SELECT `key`, `value` FROM app_settings')) return [Object.entries(db.settings).filter(([k, v]) => v != null && params[0].includes(k)).map(([key, value]) => ({ key, value })), []];
    if (f.startsWith('SELECT user_name')) return [[{ user_name: 'Staff Person', email: 'staff.person@caller.example.test' }], []];
    if (f.startsWith('SELECT fr.*')) return [[{ id: 1, type: 'feature', title: 'A wish', stage: 'planning', status_note: null, progress: 0, submitted_by: 7, submitter_email: 'staff.person@caller.example.test', user_name: 'Staff Person', user_fname: 'Staff' }], []];
    if (/^INSERT INTO (feature_request|issue_reports)/.test(f)) return [{ affectedRows: 1, insertId: 41 }, []];
    if (/^UPDATE issue_reports/.test(f)) { db.updates.push([f, params]); return [{ affectedRows: 1 }, []]; }
    if (/INTO system_alerts/.test(f)) { db.alerts.push(params); return [{ affectedRows: 1, insertId: 77 }, []]; }
    return [{ affectedRows: 1 }, []];
  };
  const conn = { query: db.query, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
  db.getConnection = async () => conn;
  return db;
}
const mockDbs = { 1: mockMakeDb('platform (1)'), 2: mockMakeDb('birch (2)'), 3: mockMakeDb('the firm (3)') };
const mockCtl = { platThrows: null };

jest.mock('../startup/db', () => mockDbs[3]);
jest.mock('../startup/dbReadonly', () => ({ __pool: 'never used' }));
jest.mock('../startup/dbReport', () => ({ __pool: 'never used' }));
jest.mock('../lib/tenantDb', () => {
  const real = jest.requireActual('../lib/tenantDb');
  const idOf = (t) => (t && require('../lib/tenant').isTenant(t) ? t.id : null);
  return Object.freeze({
    ...real,
    getDb: (t) => {
      if (idOf(t) === 1) { if (mockCtl.platThrows) throw mockCtl.platThrows; return mockDbs[1]; }
      return idOf(t) === 2 ? mockDbs[2] : real.getDb(t);
    },
    tenantOf: (h) => (h === mockDbs[1] ? require('../lib/tenant').byId(1) : h === mockDbs[2] ? require('../lib/tenant').byId(2) : real.tenantOf(h)),
  });
});
jest.mock('../lib/alerting', () => ({ alert: jest.fn(() => Promise.resolve()) }));

const mockSent = [];                            // per mail: the message, the handle it went through, the ambient tenant at the send
let mockSendFails = null;
let mockSendHeld = null;
let mockSmsFails = null;
jest.mock('../services/emailService', () => ({
  sendEmail: jest.fn(async (db, m) => {
    if (!m.from || !m.to || !m.subject) throw new Error('Missing required email fields (from, to, subject)');   // the real service's first line
    if (mockSendFails) throw new Error(mockSendFails);
    if (mockSendHeld) return mockSendHeld;
    mockSent.push({ m, db, as: require('../lib/tenant').current() });
    return {};
  }),
}));
const mockSms = [];
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async (db, from, to, body) => { if (mockSmsFails) throw new Error(mockSmsFails); mockSms.push({ from, to, body, db, as: require('../lib/tenant').current() }); return {}; }) }));
jest.mock('express-rate-limit', () => () => (req, res, next) => next());
let mockAuth = null;
jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => { req.auth = mockAuth; next(); });
jest.mock('../lib/auth.readonly', () => ({
  readonlyApiKeyAuth: (req, res, next) => { req.auth = { keyId: 7, rootKeyId: 7, label: 'stand-in key' }; next(); },
  requireKeyScope: () => (req, res, next) => next(),
}));

const express = require('express');
const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const platformDb = require('../lib/platformDb');
const notice = require('../lib/operatorNotice');
const itAlert = require('../services/itAlert');
const alerting = require('../lib/alerting');

const W = tenant.implicit();
const P = tenant._test({ add: { id: 1, slug: 'platform' } });
const D = tenant._test({ add: { id: 2, slug: 'birch-firm' } });
const BY = { 1: P, 2: D, 3: W };

// Every value differs by tenant.
const FIRM = {
  email_it: 'tech@firm.example.test', email_automations: 'robot@firm.example.test', alert_from_email: 'alerts@firm.example.test',
  alert_critical_sms_to: '+15555550131', sms_staff_from: '+15555550132', sms_default_from: '+15555550133', app_url: 'https://desk.firm.example.test',
};
const BIRCH = {
  email_it: 'tech@birch.example.test', email_automations: 'robot@birch.example.test', alert_from_email: 'alerts@birch.example.test',
  alert_critical_sms_to: '+15555550121', sms_staff_from: '+15555550122', app_url: 'https://desk.birch.example.test',
};
const PLAT = {
  email_it: 'ops@platform.example.test', email_automations: 'robot@platform.example.test', alert_from_email: 'alerts@platform.example.test',
  alert_critical_sms_to: '+15555550111, +15555550112', sms_staff_from: '+15555550113', app_url: 'https://desk.platform.example.test',
};
const FIRM_ENV = { AUTO_EMAIL: 'env-robot@firm.example.test', IT_EMAIL: 'env-tech@firm.example.test', APP_URL: 'https://env.firm.example.test' };
// What must never show in anything the platform tenant sends or a caller is told while the platform tenant is the operator.
const OF_FIRM = /firm\.example\.test|555013[0-9]|4lsg\.com/i;
const OF_BIRCH = /birch\.example\.test|555012[0-9]/;
const OF_PLATFORM = /platform\.example\.test|555011[0-9]|relay said|carrier said|alert_critical_sms_to|sms_staff_from|sms_default_from|alert_from_email|email_automations|email_it|closed for|2026-07-16/;
const TAG = { 2: '[tenant 2 birch-firm] ', 3: '[tenant 3 4lsg] ' };
const LINE = { 2: 'From tenant 2 (birch-firm).', 3: 'From tenant 3 (4lsg).' };

const all = (v) => JSON.stringify(v);
const settle = () => new Promise((r) => setImmediate(r));

async function has(t, rows) {
  const db = mockDbs[t.id];
  db.settings = { ...rows };
  firmConfig._test({ tenant: t, resetCache: true, db });
  await firmConfig.prime(t);
}
const without = (rows, ...keys) => Object.fromEntries(Object.entries(rows).filter(([k]) => !keys.includes(k)));

let server; let base; let ambient = null; let logged;
beforeAll((done) => {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.db = mockDbs[ambient.id]; return tenant.run(ambient, next); });
  app.use(require('../routes/api.alertIt'));
  app.use(require('../routes/api.featureRequests'));
  app.use(require('../routes/api.issueReports'));
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => { for (const k of ['OPERATOR_NOTICES', 'ALERT_SINK', ...Object.keys(FIRM_ENV)]) delete process.env[k]; jest.restoreAllMocks(); server.close(done); });

beforeEach(async () => {
  process.env.OPERATOR_NOTICES = 'platform';
  delete process.env.ALERT_SINK;
  Object.assign(process.env, FIRM_ENV);          // the process's environment is the FIRM's: it must never answer for the platform tenant
  mockCtl.platThrows = null;
  mockSent.length = 0; mockSms.length = 0; mockSendFails = null; mockSendHeld = null; mockSmsFails = null;
  alerting.alert.mockClear();
  for (const db of Object.values(mockDbs)) { db.calls.length = 0; db.audits.length = 0; db.alerts.length = 0; db.updates.length = 0; }
  await has(W, FIRM); await has(D, BIRCH); await has(P, PLAT);
  platformDb._test({ sinkOwner: null, reset: true });
  notice._test({ reset: true });
  require('../routes/api.alertIt')._test.resetRateLimit();
  logged = [];
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation((...a) => { logged.push(a.map((x) => (x instanceof Error ? x.message : typeof x === 'string' ? x : all(x))).join(' ')); });
});
afterEach(() => { jest.restoreAllMocks(); });

let uidSeq = 100;
/** One request as tenant `t`; waits (bounded) for `mails` detached sends. */
async function call(t, method, path, body, { roles = ['staff'], mails = 1 } = {}) {
  ambient = t;
  mockAuth = { type: 'jwt', userId: (uidSeq += 1), username: 'staff.person', roles };
  const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const answer = await r.json();
  for (let i = 0; i < 200 && mockSent.length < mails; i += 1) await settle();
  await settle();
  return { status: r.status, body: answer };
}
const alertInfo = (t, o) => call(t, 'POST', '/api/alert/it', { subject: 'disk filling', message: 'ingest volume at 92%' }, o);
const alertCritical = (t, o) => call(t, 'POST', '/api/alert/it', { subject: 'pool down', message: 'no connections', severity: 'critical' }, o);
const issue = (t, o) => call(t, 'POST', '/api/issue-reports', { kind: 'problem', note: 'the page is blank', page_url: 'https://desk.caller.example.test/?open=x' }, o);
const featNew = (t, o) => call(t, 'POST', '/api/feature-requests', { title: 'A wish', description: 'Line one\nline two', type: 'feature' }, o);
const featComment = (t, o) => call(t, 'POST', '/api/feature-requests/1/comments', { comment: 'me too' }, o);
const appAlert = (t, over = {}) => tenant.run(t, () => itAlert.send({ db: mockDbs[t.id], subject: 'a finding', message: 'look at this', severity: 'warn', ...over }));

const via = (i = 0) => [mockSent[i].db.name, mockSent[i].as && mockSent[i].as.id];
const auditOf = (t) => {
  const rows = mockDbs[t.id].audits;
  expect(rows).toHaveLength(1);
  return { p: rows[0], details: JSON.parse(rows[0].find((x) => typeof x === 'string' && x.startsWith('{'))) };
};
const noAuditBut = (t) => Object.values(mockDbs).filter((db) => db !== mockDbs[t.id]).map((db) => db.audits.length);

test('the world: the firm is the wired tenant 3, tenant 1 is platform, tenant 2 another firm; the platform tenant is the notices\' operator', () => {
  expect(tenant.all().map((t) => [t.id, t.slug])).toEqual([[1, 'platform'], [2, 'birch-firm'], [3, '4lsg']]);
  expect(notice.noticeOwner()).toBe(P);
  expect(platformDb.sinkOwner()).toBe(W);         // the alert sink has its own switch, unset here
});

describe('POST /api/alert/it', () => {
  test.each([[3], [2]])('from tenant %i: the platform tenant\'s mailbox and sender, its handle and context; the subject and the text name the caller', async (id) => {
    const got = await alertInfo(BY[id]);
    expect([got.status, got.body]).toEqual([200, { ok: true, severity: 'info', sent: { email: true, sms: false } }]);
    expect(mockSent.map((s) => s.m)).toEqual([{ from: PLAT.alert_from_email, to: PLAT.email_it, subject: `${TAG[id]}[YC-ALERT:INFO] disk filling`, text: `${LINE[id]}\n\ningest volume at 92%`, sent_by: 0, purpose: 'later' }]);
    expect(via()).toEqual(['platform (1)', 1]);
    // the caller's own settings rows were never asked for it (the one read of its database for a setting is
    // settingsService's single-key SELECT), the platform tenant's were; and its audit row is its own
    expect(mockDbs[id].calls.filter((q) => q.startsWith('SELECT `value` FROM app_settings'))).toEqual([]);
    expect(mockDbs[1].calls.filter((q) => q.startsWith('SELECT `value` FROM app_settings'))).toHaveLength(1);
    expect(auditOf(BY[id]).p).toContain('sent');
    expect(noAuditBut(BY[id])).toEqual([0, 0]);
    expect(all([got.body, mockSent.map((s) => s.m)])).not.toMatch(id === 3 ? OF_FIRM : OF_BIRCH);
  });

  test('from the platform tenant itself: no origin, the handle the request came with, every word as the operator always had it', async () => {
    const got = await alertInfo(P);
    expect([got.status, got.body]).toEqual([200, { ok: true, severity: 'info', sent: { email: true, sms: false } }]);
    expect(mockSent.map((s) => s.m)).toEqual([{ from: PLAT.alert_from_email, to: PLAT.email_it, subject: '[YC-ALERT:INFO] disk filling', text: 'ingest volume at 92%', sent_by: 0, purpose: 'later' }]);
    expect(via()).toEqual(['platform (1)', 1]);
    expect(auditOf(P).p).toContain('sent');
  });

  test('without alert_from_email the platform tenant\'s email_automations is the sender — never the firm\'s row or the environment\'s', async () => {
    await has(P, without(PLAT, 'alert_from_email'));
    await alertInfo(W);
    expect(mockSent[0].m.from).toBe(PLAT.email_automations);
    expect(mockSent[0].m.to).toBe(PLAT.email_it);
  });

  test('critical from the firm: mailed at once and texted from the PLATFORM tenant\'s line to ITS numbers, through its handle', async () => {
    const got = await alertCritical(W);
    expect([got.status, got.body]).toEqual([200, { ok: true, severity: 'critical', sent: { email: true, sms: true } }]);
    expect(mockSent[0].m).toMatchObject({ to: PLAT.email_it, purpose: 'alert', subject: `${TAG[3]}[YC-ALERT:CRITICAL] pool down` });
    expect(mockSms.map(({ from, to, body }) => ({ from, to, body }))).toEqual(['+15555550111', '+15555550112'].map((to) => ({ from: '+15555550113', to, body: `${TAG[3]}[YC-ALERT:CRITICAL] pool down — no connections` })));
    expect(mockSms.map((s) => [s.db.name, s.as.id])).toEqual([['platform (1)', 1], ['platform (1)', 1]]);
    expect(auditOf(W).details).toMatchObject({ sms: 'sent', sent: { email: true, sms: true } });
    expect(all(mockSms.map(({ from, to }) => [from, to]))).not.toMatch(OF_FIRM);
  });

  test.each([
    ['no number to text', ['alert_critical_sms_to']],
    ['a number but no line', ['sms_staff_from']],
    ['neither', ['alert_critical_sms_to', 'sms_staff_from']],
  ])('critical from the firm, the platform tenant has %s: mailed, NOT texted — never from the firm\'s line — and the firm is told "skipped"', async (_n, missing) => {
    await has(P, without(PLAT, ...missing));
    const got = await alertCritical(W);
    expect([got.status, got.body]).toEqual([200, { ok: true, severity: 'critical', sent: { email: true, sms: false }, notes: ['sms to the operator skipped'] }]);
    expect(mockSms).toEqual([]);
    expect(mockSent).toHaveLength(1);
    expect(auditOf(W).details).toMatchObject({ sms: 'skipped', notes: ['sms to the operator skipped'] });
    expect(all([got.body, mockDbs[3].audits])).not.toMatch(OF_PLATFORM);
  });

  test('the platform tenant\'s own critical alert with no line says which setting is missing', async () => {
    await has(P, without(PLAT, 'alert_critical_sms_to'));
    const unset = await alertCritical(P);
    expect(unset.body.notes).toEqual(['sms skipped: alert_critical_sms_to unset']);
    expect(auditOf(P).details.sms).toBe('skipped_unset');
    mockDbs[1].audits.length = 0; mockSent.length = 0;
    require('../routes/api.alertIt')._test.resetRateLimit();
    await has(P, without(PLAT, 'sms_staff_from'));
    const noLine = await alertCritical(P);
    expect(noLine.body.notes).toEqual(['sms skipped: no sms_staff_from / sms_default_from line configured']);
    expect(auditOf(P).details.sms).toBe('skipped_no_from');
    expect(mockSms).toEqual([]);
  });

  test.each([
    ['no IT address', ['email_it'], 'email: no IT address configured (email_it)'],
    ['no sender', ['alert_from_email', 'email_automations'], 'email: no sender configured (alert_from_email setting / email_automations / AUTO_EMAIL env)'],
  ])('the platform tenant has %s: nothing is mailed to anyone — not the firm\'s mailbox, not the environment\'s, not a literal; the firm gets the fixed sentence', async (_n, missing, detail) => {
    await has(P, without(PLAT, ...missing));
    const got = await alertInfo(W, { mails: 0 });
    expect([got.status, got.body]).toEqual([502, { ok: false, sent: { email: false, sms: false }, error: 'email to the operator failed' }]);
    expect(mockSent).toEqual([]);
    expect(auditOf(W).p).toEqual(expect.arrayContaining(['send_failed', 'email to the operator failed']));
    expect(all([got.body, mockDbs[3].audits])).not.toMatch(OF_PLATFORM);
    expect(logged.some((l) => l.includes(detail))).toBe(true);
    // the platform tenant's own call is told which
    mockDbs[1].audits.length = 0;
    const own = await alertInfo(P, { mails: 0 });
    expect([own.status, own.body]).toEqual([502, { ok: false, sent: { email: false, sms: false }, error: detail }]);
    expect(mockSent).toEqual([]);
  });

  test('a failed send: the firm gets fixed sentences and no provider text; the platform tenant\'s own call keeps every word', async () => {
    mockSendFails = 'relay said: 550 no such sender'; mockSmsFails = 'carrier said no';
    const got = await alertCritical(W, { mails: 0 });
    expect([got.status, got.body]).toEqual([502, { ok: false, sent: { email: false, sms: false }, error: 'email to the operator failed | sms to the operator failed' }]);
    expect(auditOf(W).details).toMatchObject({ failures: ['email to the operator failed', 'sms to the operator failed'], sms: 'failed' });
    expect(all([got.body, mockDbs[3].audits])).not.toMatch(OF_PLATFORM);
    expect(logged.some((l) => l.includes('relay said: 550 no such sender'))).toBe(true);
    expect(logged.some((l) => l.includes('+15555550111: carrier said no'))).toBe(true);
    const own = await alertCritical(P, { mails: 0 });
    expect([own.status, own.body.error]).toEqual([502, 'email: relay said: 550 no such sender | sms: +15555550111: carrier said no; +15555550112: carrier said no']);
  });

  test('held while the platform tenant is closed: the firm is told "held", not until when or why; the platform tenant is told when', async () => {
    mockSendHeld = { held: true, until: '2026-07-16T13:00:00.000Z', reason: 'closed for the day' };
    const got = await alertInfo(W, { mails: 0 });
    expect([got.status, got.body]).toEqual([200, { ok: true, severity: 'info', sent: { email: false, sms: false }, notes: ['held'] }]);
    expect(auditOf(W).p).toContain('held');
    expect(all([got.body, mockDbs[3].audits])).not.toMatch(OF_PLATFORM);
    const own = await alertInfo(P, { mails: 0 });
    expect(own.body).toEqual({ ok: true, severity: 'info', sent: { email: false, sms: false }, held_until: '2026-07-16T13:00:00.000Z', notes: ['email not sent yet: closed for the day; it goes at 2026-07-16T13:00:00.000Z'] });
  });

  test('the budget: the firm past 30 alerts an hour is refused with the fixed sentence and nothing is sent; the platform tenant is never counted', async () => {
    const B = notice._test().BUDGET;
    for (let i = 0; i < B; i += 1) tenant.run(W, () => notice.asOperator(mockDbs[3], () => 1, { kind: 'alert' }));
    for (let i = 0; i < B + 5; i += 1) tenant.run(P, () => notice.asOperator(mockDbs[1], () => 1, { kind: 'alert' }));
    const got = await alertInfo(W, { mails: 0 });
    expect([got.status, got.body]).toEqual([502, { ok: false, sent: { email: false, sms: false }, error: 'too many notices to the operator this hour' }]);
    expect(mockSent).toEqual([]);
    const own = await alertInfo(P);
    expect(own.status).toBe(200);
    expect(mockSent).toHaveLength(1);
    // per kind: the firm's issue reports are not spent by its alerts
    mockSent.length = 0;
    expect((await issue(W)).body).toEqual({ id: 41, emailed: true });
  });
});

describe('POST /api/issue-reports', () => {
  test.each([[3, FIRM], [2, BIRCH]])('from tenant %i: to the platform tenant\'s mailbox from its automations sender, named; the report, its stamp and its link stay the caller\'s', async (id, rows) => {
    const got = await issue(BY[id]);
    expect([got.status, got.body]).toEqual([201, { id: 41, emailed: true }]);
    expect(mockSent).toHaveLength(1);
    const m = mockSent[0].m;
    expect([m.from, m.to, m.sent_by]).toEqual([PLAT.email_automations, PLAT.email_it, 0]);
    expect(m.subject.startsWith(TAG[id])).toBe(true);
    expect(m.text.startsWith(`${LINE[id]}\n\n`)).toBe(true);
    expect(m.html.startsWith(`<p>${LINE[id]}</p>`)).toBe(true);
    expect(via()).toEqual(['platform (1)', 1]);
    // the Support Inbox link opens the REPORTING tenant's shell, built in its own context
    expect(m.html).toContain(rows.app_url);
    expect(m.html).not.toContain(PLAT.app_url);
    // stored and stamped in the caller's database; nothing of it in the platform tenant's
    expect(mockDbs[id].calls.some((q) => q.startsWith('INSERT INTO issue_reports'))).toBe(true);
    expect(mockDbs[id].updates.map(([f]) => f)).toEqual(['UPDATE issue_reports SET emailed_at = NOW() WHERE id = ?']);
    expect(mockDbs[1].calls.filter((q) => /issue_reports/.test(q))).toEqual([]);
  });

  test('from the platform tenant itself: no origin, its own link', async () => {
    const got = await issue(P);
    expect(got.body).toEqual({ id: 41, emailed: true });
    const m = mockSent[0].m;
    expect([m.from, m.to]).toEqual([PLAT.email_automations, PLAT.email_it]);
    expect(m.subject).not.toMatch(/^\[tenant /);
    expect(m.html).not.toContain('From tenant');
    expect(m.html).toContain(PLAT.app_url);
    expect(via()).toEqual(['platform (1)', 1]);
  });

  test.each([
    ['no IT address', ['email_it'], 'no email_it setting configured'],
    ['no automations sender', ['email_automations'], 'Missing required email fields (from, to, subject)'],
  ])('the platform tenant has %s: the firm\'s report is filed, not mailed, with the fixed sentence; nothing goes to the firm\'s own mailbox', async (_n, missing, detail) => {
    await has(P, without(PLAT, ...missing));
    const got = await issue(W, { mails: 0 });
    expect([got.status, got.body]).toEqual([201, { id: 41, emailed: false, email_error: 'the notice to the platform operator could not be sent' }]);
    expect(mockSent).toEqual([]);
    expect(mockDbs[3].updates).toEqual([['UPDATE issue_reports SET email_error = ? WHERE id = ?', ['the notice to the platform operator could not be sent', 41]]]);
    expect(logged.some((l) => l.includes(detail))).toBe(true);
    // the platform tenant's own report is told why
    const own = await issue(P, { mails: 0 });
    expect(own.body).toEqual({ id: 41, emailed: false, email_error: detail });
    expect(mockSent).toEqual([]);
  });
});

describe('POST /api/issue-reports — a notice HELD for the operator\'s closed hours is not "emailed"', () => {
  const HELD = { held: true, until: '2026-07-16T13:00:00.000Z', reason: 'closed for the day', job_id: 12 };

  test.each([[3], [2]])('from tenant %i: filed, emailed false and held true, emailed_at NOT stamped; the row says held and nothing of the operator\'s hours', async (id) => {
    mockSendHeld = HELD;
    const got = await issue(BY[id], { mails: 0 });
    expect([got.status, got.body]).toEqual([201, { id: 41, emailed: false, held: true, email_error: 'held: the notice goes out when the operator reopens' }]);
    expect(mockDbs[id].updates).toEqual([['UPDATE issue_reports SET email_error = ? WHERE id = ?', ['held: the notice goes out when the operator reopens', 41]]]);
    expect(all([got.body, mockDbs[id].updates])).not.toMatch(OF_PLATFORM);
    expect(mockDbs[1].calls.filter((q) => /issue_reports/.test(q))).toEqual([]);
  });

  test('the platform tenant\'s own report is told why and until when; still not stamped as emailed', async () => {
    mockSendHeld = HELD;
    const got = await issue(P, { mails: 0 });
    expect(got.body).toEqual({ id: 41, emailed: false, held: true, email_error: 'held: closed for the day; it goes at 2026-07-16T13:00:00.000Z' });
    expect(mockDbs[1].updates).toEqual([['UPDATE issue_reports SET email_error = ? WHERE id = ?', ['held: closed for the day; it goes at 2026-07-16T13:00:00.000Z', 41]]]);
    mockDbs[1].updates.length = 0;
    mockSendHeld = { held: true };                       // a held answer with no reason and no time
    expect((await issue(P, { mails: 0 })).body).toEqual({ id: 41, emailed: false, held: true, email_error: 'held: the firm is closed' });
  });

  test('a send that went (the mail service answers without held) is stamped as before, with no held in the answer', async () => {
    for (const answer of [null, { held: false }]) {
      mockSendHeld = answer;
      mockDbs[3].updates.length = 0;
      expect((await issue(W)).body).toEqual({ id: 41, emailed: true });
      // a person filed it: it waits only while the operator is closed (purpose `later`), and is nobody's own mail (sent_by 0)
      expect([mockSent[mockSent.length - 1].m.sent_by, mockSent[mockSent.length - 1].m.purpose]).toEqual([0, 'later']);
      expect(mockDbs[3].updates.map(([f]) => f)).toEqual(['UPDATE issue_reports SET emailed_at = NOW() WHERE id = ?']);
    }
  });
});

describe('POST /api/feature-requests and a staff comment', () => {
  test.each([
    ['a new request', featNew, 3], ['a new request', featNew, 2], ['a staff comment', featComment, 3],
  ])('%s from tenant %i: to the platform tenant\'s mailbox from its automations sender, named, through its handle', async (_n, site, _id) => {
    const id = _id;
    const got = await site(BY[id]);
    expect(got.status).toBeLessThan(300);
    expect(mockSent).toHaveLength(1);
    const m = mockSent[0].m;
    expect([m.from, m.to, m.sent_by]).toEqual([PLAT.email_automations, PLAT.email_it, 0]);
    expect(m.subject.startsWith(`${TAG[id]}[YisraCase] `)).toBe(true);
    expect(m.text.startsWith(`${LINE[id]}\n\n`)).toBe(true);
    expect(m.html.startsWith(`<p>${LINE[id]}</p>`)).toBe(true);
    expect(via()).toEqual(['platform (1)', 1]);
    expect(all(m)).not.toMatch(id === 3 ? OF_FIRM : OF_BIRCH);
  });

  test('from the platform tenant itself: no origin', async () => {
    await featNew(P);
    expect(mockSent).toHaveLength(1);
    expect(mockSent[0].m.subject.startsWith('[YisraCase] New ')).toBe(true);
    expect(mockSent[0].m.text).not.toContain('From tenant');
    expect([mockSent[0].m.from, mockSent[0].m.to]).toEqual([PLAT.email_automations, PLAT.email_it]);
  });

  test.each([['no IT address', ['email_it']], ['no automations sender', ['email_automations']]])('the platform tenant has %s: the firm\'s request is stored and nothing is mailed — not from or to the firm\'s own', async (_n, missing) => {
    await has(P, without(PLAT, ...missing));
    const got = await featNew(W, { mails: 0 });
    expect(got.status).toBeLessThan(300);
    for (let i = 0; i < 20; i += 1) await settle();
    expect(mockSent).toEqual([]);
    expect(logged.some((l) => /\[feature-requests\] email (?:failed|not sent)/.test(l))).toBe(true);
  });

  test('the budget: the firm\'s 31st request in an hour mails nothing; the request itself is stored', async () => {
    const B = notice._test().BUDGET;
    for (let i = 0; i < B; i += 1) tenant.run(W, () => notice.asOperator(mockDbs[3], () => 1, { kind: 'feature' }));
    const got = await featNew(W, { mails: 0 });
    expect(got.status).toBeLessThan(300);
    for (let i = 0; i < 20; i += 1) await settle();
    expect(mockSent).toEqual([]);
    expect(logged.some((l) => l.includes('submit notify error: too many notices to the platform operator this hour'))).toBe(true);
  });
});

describe('services/itAlert.js send() — a connected AI app\'s alert', () => {
  test.each([[3], [2]])('from tenant %i: the platform tenant\'s mailbox and sender, named, through its handle', async (id) => {
    await expect(appAlert(BY[id], { byline: 'From Staff Person, through an AI app.' })).resolves.toEqual({ ok: true, sent: true });
    expect(mockSent.map((s) => s.m)).toEqual([{ from: PLAT.alert_from_email, to: PLAT.email_it, subject: `${TAG[id]}[YC-ALERT:WARN] a finding`, text: `${LINE[id]}\n\nFrom Staff Person, through an AI app.\n\nlook at this`, sent_by: 0, purpose: 'later' }]);
    expect(via()).toEqual(['platform (1)', 1]);
  });

  test('from the platform tenant itself: no origin', async () => {
    await expect(appAlert(P)).resolves.toEqual({ ok: true, sent: true });
    expect(mockSent[0].m).toMatchObject({ subject: '[YC-ALERT:WARN] a finding', text: 'look at this', to: PLAT.email_it });
  });

  test('a failure, a missing address and a hold: the firm gets fixed words and no time; the platform tenant gets the detail', async () => {
    mockSendFails = 'relay said: 550';
    await expect(appAlert(W)).resolves.toEqual({ ok: false, sent: false, attempted: true, error: 'email to the operator failed' });
    await expect(appAlert(P)).resolves.toEqual({ ok: false, sent: false, attempted: true, error: 'email: relay said: 550' });
    mockSendFails = null;
    await has(P, without(PLAT, 'email_it'));
    await expect(appAlert(W)).resolves.toEqual({ ok: false, sent: false, attempted: false, error: 'email to the operator failed' });
    await expect(appAlert(P)).resolves.toEqual({ ok: false, sent: false, attempted: false, error: 'email: no IT address configured (email_it)' });
    expect(mockSent).toEqual([]);
    await has(P, PLAT);
    mockSendHeld = { held: true, until: '2026-07-16T13:00:00.000Z', reason: 'closed for the day' };
    await expect(appAlert(W)).resolves.toEqual({ ok: true, sent: false, held: true, until: null });
    await expect(appAlert(P)).resolves.toEqual({ ok: true, sent: false, held: true, until: '2026-07-16T13:00:00.000Z' });
  });

  test('the budget is the alert route\'s too: one count per tenant and kind', async () => {
    const B = notice._test().BUDGET;
    for (let i = 0; i < B; i += 1) tenant.run(W, () => notice.asOperator(mockDbs[3], () => 1, { kind: 'alert' }));
    await expect(appAlert(W)).resolves.toEqual({ ok: false, sent: false, attempted: false, error: 'too many notices to the operator this hour' });
    await expect(appAlert(P)).resolves.toEqual({ ok: true, sent: true });
  });
});

describe('the firm is the operator again whenever the platform tenant is not: every word and every setting as with the switch unset', () => {
  const asFirm = async () => {
    const info = await alertCritical(W);
    expect([info.status, info.body]).toEqual([200, { ok: true, severity: 'critical', sent: { email: true, sms: true } }]);
    expect(mockSent[0].m).toEqual({ from: FIRM.alert_from_email, to: FIRM.email_it, subject: '[YC-ALERT:CRITICAL] pool down', text: 'no connections', sent_by: 0, purpose: 'alert' });
    expect(via()).toEqual(['the firm (3)', 3]);
    expect(mockSms.map(({ from, to, body, db }) => [from, to, body, db.name])).toEqual([[FIRM.sms_staff_from, FIRM.alert_critical_sms_to, '[YC-ALERT:CRITICAL] pool down — no connections', 'the firm (3)']]);
    // another firm's notice goes to the firm, named, through the firm's handle
    mockSent.length = 0;
    const rep = await issue(D);
    expect(rep.body).toEqual({ id: 41, emailed: true });
    expect([mockSent[0].m.from, mockSent[0].m.to, mockSent[0].m.subject.startsWith(TAG[2])]).toEqual([FIRM.email_automations, FIRM.email_it, true]);
    expect(via()).toEqual(['the firm (3)', 3]);
    // and the firm's own failure keeps its detail
    mockSent.length = 0; mockDbs[3].audits.length = 0; mockSendFails = 'relay said: 550';
    const bad = await alertInfo(W, { mails: 0 });
    expect(bad.body.error).toBe('email: relay said: 550');
    expect(all(mockSent)).not.toMatch(/platform\.example\.test/);
  };

  test('the switch unset', async () => { delete process.env.OPERATOR_NOTICES; await asFirm(); expect(alerting.alert).not.toHaveBeenCalled(); });
  test('a value that is not understood', async () => { process.env.OPERATOR_NOTICES = 'Platform'; await asFirm(); expect(alerting.alert).not.toHaveBeenCalled(); });
  test('the fallback — the platform tenant\'s handle cannot be had: the notice is delivered by the firm, and the fallback is alerted once', async () => {
    mockCtl.platThrows = Object.assign(new Error('no database'), { code: 'TENANT_DB_UNAVAILABLE', reason: 'bad_credentials' });
    await asFirm();
    const told = alerting.alert.mock.calls.filter(([, o]) => o.kind === 'operator_notice_fallback');
    expect(told.map(([db, o]) => [db.name, o.severity, o.context])).toEqual([['the firm (3)', 'warning', { code: 'bad_credentials' }]]);
  });
  test('the fallback — the platform tenant is suspended', async () => {
    tenant._test({ setRecord: [P, { status: 'suspended' }] });
    try { await asFirm(); } finally { tenant._test({ setRecord: [P, { status: 'active' }] }); }
    expect(alerting.alert.mock.calls.filter(([, o]) => o.kind === 'operator_notice_fallback').map(([, o]) => o.context)).toEqual([{ code: 'not_active' }]);
  });
  test('the fallback — the platform tenant\'s settings were never read', async () => {
    firmConfig._test({ tenant: P, resetCache: true, db: { query: () => new Promise(() => {}) } });
    await asFirm();
    expect(logged.some((l) => l.includes('(settings_not_loaded)'))).toBe(true);
  });
});
