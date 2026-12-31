// tests/tenantNotices.test.js
//
/**
 * Tenancy T8d-3 lane B — two kinds of notice.
 *   A TENANT's data, to that tenant's own mailbox or not at all: the password
 *   reset mail and its "reset requested" notice, the new-AI-app-connection
 *   notice, rc_renew's "subscription removed" notice, the court digest's IT
 *   copy, validate_case_trustee's dry-run task and summary, and a feature
 *   request's mail to its submitter.
 *   To the PLATFORM OPERATOR for every tenant (lib/operatorNotice.js):
 *   POST /api/alert/it, a new feature request or staff comment, an issue report.
 *
 * PART 1 — THE IMPLICIT TENANT IS UNCHANGED. Every site is driven for 4LSG in
 * three settings states (nothing set; env set; rows set) and three tenant
 * situations (one tenant with no ambient; one tenant, implicit ambient; two
 * tenants, implicit ambient). Everything that came out — the answer, every
 * mail's from / to / subject / body, every task, the SQL in order — is
 * reduced to one sha256 and compared with CAPTURE, which was RECORDED ON THE
 * BASE COMMIT (411b3ce; the three reset rows again on 3e9a3b5, whose reset
 * route writes the link through lib/userSecrets.js — only their SQL list moved)
 * — each site's rows while its file was still the base's bytes — by running this file with YC_NOTICES_RECORD=1. A hash, not the text: the list then holds no second
 * copy of any address (the rule of tests/tenantDefaults.sweep.test.js). On a
 * mismatch the test prints what it captured.
 *
 * PART 2 — ANOTHER TENANT gets its own settings or nothing: never 4LSG's
 * sender, IT mailbox, host or user id. PART 3 — its operator notices go to the
 * operator's mailbox, from the operator's sender, through the operator's
 * handle and in the operator's context, and say which tenant they came from.
 *
 * emailService, phoneService, taskService.createTask, the trustee roster, the
 * credential builder, the platform handle, the two auth layers and the rate
 * limiter are stand-ins; the database is a scripted
 * fake. Nothing leaves the process. Only Date is frozen; every wait is
 * jest's default. Every name and value here is made up.
 */
'use strict';

for (const k of ['APP_URL', 'AUTO_EMAIL', 'IT_EMAIL', 'FIRM_EMAIL', 'MASTER_DATABASE']) delete process.env[k];
process.env.ENVIRONMENT = 'test';

const mockSent = [];
const mockVia = [];                             // per mail: the handle it was sent through and the ambient tenant at the send
let mockSendFails = null;
let mockSendHeld = null;
let mockSmsFails = null;
jest.mock('../services/emailService', () => ({
  sendEmail: jest.fn(async (db, m) => {
    if (mockSendFails) throw new Error(mockSendFails);
    if (mockSendHeld) return mockSendHeld;
    mockSent.push(m); mockVia.push({ db, as: require('../lib/tenant').current() });
    return {};
  }),
}));
// The platform handle: a stand-in, and a count of who asked for it.
const mockPlatform = { db: null, asked: 0, fails: null };
jest.mock('../lib/platformDb', () => ({ wiredDb: () => { mockPlatform.asked += 1; if (mockPlatform.fails) throw new Error(mockPlatform.fails); return mockPlatform.db; } }));
const mockTasks = [];
jest.mock('../services/taskService', () => ({
  createTask: jest.fn(async (db, o) => { mockTasks.push(o); return { task_id: 501 }; }),
}));
jest.mock('../lib/trusteeRoster', () => ({ loadTrusteeRoster: jest.fn(async () => []) }));
jest.mock('../lib/credentialInjection', () => ({
  ...jest.requireActual('../lib/credentialInjection'),
  buildHeadersForCredential: jest.fn(async () => ({ Authorization: 'Bearer stand-in' })),
}));
jest.mock('express-rate-limit', () => () => (req, res, next) => next());
const mockSms = [];
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async (db, from, to, body) => { if (mockSmsFails) throw new Error(mockSmsFails); mockSms.push({ from, to, body, db }); return {}; }) }));
// Who is signed in is not what is under test: the two auth layers are stand-ins.
let mockAuth = null;
jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => { req.auth = mockAuth; next(); });
jest.mock('../lib/auth.readonly', () => ({
  readonlyApiKeyAuth: (req, res, next) => { req.auth = { keyId: 7, rootKeyId: 7, label: 'stand-in key' }; next(); },
  requireKeyScope: () => (req, res, next) => next(),
}));

const crypto = require('crypto');
const express = require('express');

const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');

const A = tenant.implicit();
let B = null;                                   // registered once Part 1's one-tenant runs are over — or by whichever part runs first
const needB = () => { if (!B) B = tenant._test({ add: { id: 2, slug: 'tenant-two' } }); return B; };

const NOW = new Date('2026-07-15T16:00:00.000Z');
const RC_BASE = 'https://platform.ringcentral.com/restapi/v1.0/subscription/';
const USER = { user: 7, username: 'staff.person', email: 'staff.person@firm.example.test', recovery_email: null };
const CASE = {
  case_id: 'AB12CD34', case_trustee: 'Some Trustee', case_chapter: '7', case_341_link: '',
  case_trustee_contact_id: null, case_number: '26-40001', case_number_full: '26-40001-abc',
};
const GRANT = {
  grantId: 31, userId: 7, username: 'staff.person', email: 'staff.person@firm.example.test',
  clientId: 'https://ai.example.test/client', clientName: 'Example AI',
  redirectUri: 'https://ai.example.test/cb', levels: ['read'], host: 'app.example.test',
};
const SUB = {
  subscription_id: 'S-1', hook_slug: 'rc-call', credential_id: 9,
  event_filters: ['/restapi/v1.0/account/~/extension/~/message-store'],
  expires_at: '2026-07-20T16:00:00.000Z', verification_token: 'tok', created_at: '2026-06-15T16:00:00.000Z',
};

const flat = (sql) => String(sql).replace(/\s+/g, ' ').trim();

/** A scripted database: the reads each site makes, `settings` as its app_settings rows. */
function makeDb(settings = {}) {
  const calls = [];
  const alerts = [];
  const audits = [];                              // admin_audit_log rows, the bound parameters as written
  const query = async (sql, params = []) => {
    const f = flat(sql);
    calls.push(f.slice(0, 70));
    if (/^INSERT INTO admin_audit_log/i.test(f)) audits.push(params);
    if (f.startsWith('SELECT user, username, email, recovery_email FROM users')) return [[{ ...USER }], []];
    if (f.startsWith('SELECT user_name')) return [[{ user_name: 'Staff Person', email: USER.email }], []];
    if (f.startsWith('SELECT fr.*')) {
      return [[{ id: 1, type: 'feature', title: 'A wish', stage: 'planning', status_note: null, progress: 0, submitted_by: 7, submitter_email: USER.email, greet_as: 'Staff', user_name: 'Staff Person', user_fname: 'Staff' }], []];
    }
    if (/^INSERT INTO (feature_request|issue_reports)/.test(f)) return [{ affectedRows: 1, insertId: 41 }, []];
    // the reset link's write (lib/userSecrets.js setResetLink): the person still as read, locked, the link on their row
    if (f.startsWith('SELECT user FROM users WHERE user = ? AND recovery_email')) return [[{ user: USER.user }], []];
    if (f.startsWith('SELECT password_version FROM users WHERE user = ? FOR UPDATE')) return [[{ password_version: 0 }], []];
    if (f.startsWith('SELECT `value` FROM app_settings WHERE `key` = ?')) {
      if (params[0] === 'rc_subscriptions') return [[{ value: JSON.stringify([SUB]) }], []];
      return [settings[params[0]] != null ? [{ value: settings[params[0]] }] : [], []];
    }
    if (f.startsWith('SELECT `key`, `value` FROM app_settings')) {
      return [Object.entries(settings).filter(([k]) => params[0].includes(k)).map(([key, value]) => ({ key, value })), []];
    }
    if (/FROM court_ai_log/.test(f)) return [[], []];
    if (f.startsWith('SELECT case_id, case_trustee')) return [[{ ...CASE }], []];
    if (f.startsWith('SELECT task_id FROM tasks')) return [[], []];
    if (/INTO system_alerts/.test(f)) {
      alerts.push({ source: params[0], kind: params[1], group_key: params[2], severity: params[3], title: params[4], message: params[5], context: params[6], dedup_key: params[9] });
      return [{ affectedRows: 1, insertId: 77 }, []];
    }
    return [{ affectedRows: 1 }, []];
  };
  const conn = { query, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {}, release() {} };
  return { calls, alerts, audits, query, getConnection: async () => conn };
}

// ── the settings states ──────────────────────────────────────────────────────
const ROWS = { email_automations: 'robot@firm.example.test', email_it: 'tech@firm.example.test', app_url: 'https://desk.firm.example.test' };
const ENV = { AUTO_EMAIL: 'env-robot@firm.example.test', IT_EMAIL: 'env-tech@firm.example.test', APP_URL: 'https://env.firm.example.test' };
async function settingsState(t, state, rows = ROWS) {
  for (const k of Object.keys(ENV)) delete process.env[k];
  if (state === 'env') Object.assign(process.env, ENV);
  const have = state === 'rows' ? rows : {};
  firmConfig._test({ tenant: t, resetCache: true, db: { query: async () => [Object.entries(have).map(([key, value]) => ({ key, value })), []] } });
  await firmConfig.prime(t);
}

// ── the request harness for the reset route ─────────────────────────────────
let server; let base; let ambient = null; let reqDb = null; let realFetch;
beforeAll((done) => {
  jest.useFakeTimers({
    now: NOW,
    doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'performance', 'hrtime'],
  });
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  realFetch = global.fetch;
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.db = reqDb; return ambient ? tenant.run(ambient, next) : next(); });
  app.use(require('../routes/auth.password'));
  app.use(require('../routes/api.alertIt'));
  app.use(require('../routes/api.featureRequests'));
  app.use(require('../routes/api.issueReports'));
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => { global.fetch = realFetch; jest.useRealTimers(); jest.restoreAllMocks(); server.close(done); });
beforeEach(() => { require('../lib/operatorNotice')._test({ reset: true }); jest.setSystemTime(NOW); mockSent.length = 0; mockVia.length = 0; mockSendFails = null; mockSendHeld = null; mockSmsFails = null; mockPlatform.fails = null; mockTasks.length = 0; mockSms.length = 0; require('../routes/api.alertIt')._test.resetRateLimit(); });

const inTenant = (t, fn) => (t ? tenant.run(t, fn) : fn());
const settle = () => new Promise((r) => setImmediate(r));
const scrub = (v) => JSON.parse(JSON.stringify(v).replace(/token=[A-Za-z0-9]{22}/g, 'token=<T>'));

// One staff request through the stand-in auth; waits (bounded) for `mails` detached sends.
let uidSeq = 100;
async function staffCall(t, settings, method, path, body, { roles = ['staff'], mails = 1 } = {}) {
  ambient = t; reqDb = makeDb(settings);
  mockAuth = { type: 'jwt', userId: (uidSeq += 1), username: 'staff.person', roles };
  const r = await realFetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const answer = await r.json();
  for (let i = 0; i < 200 && mockSent.length < mails; i++) await settle();
  await settle();
  return { status: r.status, body: answer, alerts: reqDb.alerts, sent: [...mockSent], sms: mockSms.map(({ from, to, body: text }) => ({ from, to, body: text })) };
}
const SMS_SETTINGS = { alert_critical_sms_to: '+15555550100, +15555550102', sms_staff_from: '+15555550101' };

// ── the sites; each answers everything that came out ────────────────────────
const SITES = {
  alertInfo: (t, settings, o) => staffCall(t, settings, 'POST', '/api/alert/it', { subject: 'disk filling', message: 'ingest volume at 92%' }, o),
  alertCritical: (t, settings, o) => staffCall(t, { ...SMS_SETTINGS, ...settings }, 'POST', '/api/alert/it', { subject: 'pool down', message: 'no connections', severity: 'critical' }, o),
  alertOwnSender: (t, settings, o) => staffCall(t, { alert_from_email: 'alerts@firm.example.test', ...settings }, 'POST', '/api/alert/it', { subject: 'note', message: 'a warning', severity: 'warn' }, o),
  featNew: (t, settings, o) => staffCall(t, settings, 'POST', '/api/feature-requests', { title: 'A wish', description: 'Line one\nline two', type: 'feature' }, o),
  featComment: (t, settings, o) => staffCall(t, settings, 'POST', '/api/feature-requests/1/comments', { comment: 'me too' }, o),
  featUpdate: (t, settings, o) => staffCall(t, settings, 'PATCH', '/api/feature-requests/1', { stage: 'planning', status_note: 'soon' }, { roles: ['su'], ...o }),
  featReply: (t, settings, o) => staffCall(t, settings, 'POST', '/api/feature-requests/1/comments', { comment: 'on it' }, { roles: ['su'], ...o }),
  issue: (t, settings, o) => staffCall(t, settings, 'POST', '/api/issue-reports', { kind: 'problem', note: 'the page is blank', page_url: 'https://desk.firm.example.test/?open=x' }, o),
  async reset(t, settings, headers = {}) {
    ambient = t; reqDb = makeDb(settings);
    const r = await realFetch(base + '/auth/forgot-password', {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ identifier: 'staff.person' }),
    });
    const body = await r.json();
    await settle();
    return { status: r.status, body, sql: reqDb.calls, alerts: reqDb.alerts, sent: [...mockSent] };
  },
  async grant(t, settings) {
    const db = makeDb(settings);
    inTenant(t, () => require('../services/mcpOauthNotice').notifyNewGrant(db, GRANT));
    await settle();
    return { alerts: db.alerts, sent: [...mockSent] };
  },
  async rc(t, settings) {
    const db = makeDb(settings);
    global.fetch = jest.fn(async (url) => {
      if (typeof url !== 'string' || !url.startsWith(RC_BASE)) throw new Error(`test escape: fetch to ${url}`);
      return { status: 404, json: async () => ({ errorCode: 'SUB-' }), text: async () => '{}' };
    });
    try {
      const out = await inTenant(t, () => require('../lib/internal_functions/connections').rc_renew_subscriptions({}, db));
      await settle();
      return { out, alerts: db.alerts, sent: [...mockSent] };
    } finally { global.fetch = realFetch; }
  },
  async court(t, settings) {
    const db = makeDb(settings);
    const out = await inTenant(t, () => require('../lib/internal_functions/court').court_activity_summary({}, db));
    return { out, sent: [...mockSent] };
  },
  async trustee(t, settings, params = {}) {
    const db = makeDb(settings);
    const out = await inTenant(t, () => require('../lib/internal_functions/trustee').validate_case_trustee({ case_id: 'AB12CD34', ...params }, db));
    return { out, tasks: [...mockTasks], sent: [...mockSent] };
  },
};

// Recorded on the base commit — see the header. `${site}/${settings state}`.
// The three issue/* digests were recorded again for tenancy E1 (2026-12-31): the issue report's notice now names
// its purpose (`purpose: 'later'` — a person filed it; it waits only while the operator is closed). Nothing else of
// the mail changed.
const CAPTURE = {
  'alertCritical/env': 'a75f9e366fb5cae5',
  'alertCritical/rows': '5ee3e5cf11062586',
  'alertCritical/unset': '8273ee9554231a61',
  'alertInfo/env': '910fb1d2072fc518',
  'alertInfo/rows': 'a014c928786fc48f',
  'alertInfo/unset': 'c3ad17f2aeaa397a',
  'alertOwnSender/env': '9af4b49d0285481a',
  'alertOwnSender/rows': '8438301e6f60c37a',
  'alertOwnSender/unset': 'ea4f87d686b3acd8',
  'court/env': '0cb07c100f895204',
  'court/rows': 'f52e110b3e69be49',
  'court/unset': 'a17c38a3346a01af',
  'featComment/env': '4e9b3f0b4581ef08',
  'featComment/rows': 'eaf67d9d212449f6',
  'featComment/unset': 'fe6aea18f3efa5fe',
  'featNew/env': '26329392c6fc53d1',
  'featNew/rows': 'ed229b5b1723387d',
  'featNew/unset': '17033c97958185ed',
  'featReply/env': '104d128cb0f97ee4',
  'featReply/rows': 'ae6dada9e35d3639',
  'featReply/unset': '2e8c09e50e59e444',
  'featUpdate/env': '28687453ac096ac6',
  'featUpdate/rows': 'c5fbe496b75cc5c8',
  'featUpdate/unset': 'a32f88c9846db937',
  'grant/env': 'bfd52843df3a878c',
  'grant/rows': '64ba4710243011ba',
  'grant/unset': 'fef7e7faffbe0cf2',
  'issue/env': 'aaabb2a398016f04',
  'issue/rows': '2f43185ca11e9663',
  'issue/unset': '27af2ad91409f119',
  'rc/env': '6de768e078a5f3f6',
  'rc/rows': '032303de9c3e3524',
  'rc/unset': '8b48b791b25ea187',
  'reset/env': '25bea6553a649aeb',
  'reset/rows': '0a4cf40eb606d5ee',
  'reset/unset': '0c4a6a7f64a98f7b',
  'trustee/env': 'f9dfe0e143ce1081',
  'trustee/rows': 'f9dfe0e143ce1081',
  'trustee/unset': 'f9dfe0e143ce1081',
};

const digest = (v) => crypto.createHash('sha256').update(JSON.stringify(scrub(v))).digest('hex').slice(0, 16);

describe('PART 1 — the implicit tenant: what goes out is what went out on the base', () => {
  const recorded = {};
  const situations = [
    ['one tenant, no ambient', () => null],
    ['one tenant, implicit ambient', () => A],
    ['two tenants, implicit ambient', () => { needB(); return A; }],
  ];
  for (const [label, who] of situations) {
    for (const state of ['unset', 'env', 'rows']) {
      for (const site of Object.keys(SITES)) {
        test(`${label} · settings ${state} · ${site}`, async () => {
          const t = who();
          await settingsState(A, state);
          const got = await SITES[site](t, {});
          const key = `${site}/${state}`;
          if (process.env.YC_NOTICES_RECORD === '1') {
            if (recorded[key] && recorded[key] !== digest(got)) throw new Error(`${key}: the situations disagree on the base`);
            recorded[key] = digest(got);
            return;
          }
          if (digest(got) !== CAPTURE[key]) process.stderr.write(`\n${key} (${label}) captured:\n${JSON.stringify(scrub(got), null, 1)}\n`);
          expect([key, digest(got)]).toEqual([key, CAPTURE[key]]);
        });
      }
    }
  }
  test('the capture covers every site and state, and something went out in each', async () => {
    if (process.env.YC_NOTICES_RECORD === '1') {
      process.stderr.write(`\nCAPTURE = ${JSON.stringify(recorded, null, 2)}\n`);
      expect(Object.keys(recorded)).toHaveLength(Object.keys(SITES).length * 3);
      return;
    }
    expect(Object.keys(CAPTURE).sort()).toEqual(Object.keys(SITES).flatMap((s) => ['unset', 'env', 'rows'].map((st) => `${s}/${st}`)).sort());
    // the trustee dry run never read a setting, so its three states are one capture; the rest all differ
    expect(new Set(Object.values(CAPTURE)).size).toBe(Object.keys(CAPTURE).length - 2);
    expect(new Set(['unset', 'env', 'rows'].map((st) => CAPTURE[`trustee/${st}`])).size).toBe(1);
    await settingsState(A, 'rows');
    for (const site of Object.keys(SITES)) {
      mockSent.length = 0;
      const got = await SITES[site](A, {});
      expect([site, got.sent.length > 0]).toEqual([site, true]);
    }
  });
});

// ═════════════════════════════════════════════════════════════════════════════
// From here on the registry holds two tenants (Part 1's last situation made B).
// The operator (A) has ROWS; tenant two has its own, different, values.
const B_ROWS = { email_automations: 'robot@two.example.test', email_it: 'tech@two.example.test', app_url: 'https://desk.two.example.test', firm_timezone: 'America/Chicago' };
// Anything of the operator's: its three settings here, or 4LSG's literals. (The staff member's own address is at firm.example.test too — it is the recipient.)
const OF_A = /(?:robot|tech|alerts)@firm\.example\.test|desk\.firm\.example\.test|4lsg|metrodetroit/i;
const OF_B = /two\.example\.test/i;
const all = (v) => JSON.stringify(v);
const bHas = async (keys) => { await settingsState(A, 'rows'); await settingsState(B, 'rows', Object.fromEntries(keys.map((k) => [k, B_ROWS[k]]))); };
const GENERIC = { status: 'success', message: 'If an account matches, a reset link has been sent.' };

describe('PART 1, closing: the implicit tenant never asked for the platform handle', () => {
  // (true trivially when Part 1 was filtered out: each part below builds what it needs)
  test('lib/platformDb was not called by any capture run', () => { expect(mockPlatform.asked).toBe(0); });
});

describe('PART 2 — another tenant: its own settings, or nothing', () => {
  beforeAll(() => { needB(); });
  describe('the password reset', () => {
    test.each([
      ['nothing set', [], 'email_automations'],
      ['a sender but no app_url', ['email_automations', 'email_it'], 'app_url'],
      ['an app_url but no sender', ['app_url', 'email_it'], 'email_automations'],
    ])('%s: NO token is stored, nothing is mailed, the answer is the generic one, and its own alert list is told', async (_n, keys, missing) => {
      await bHas(keys);
      const got = await SITES.reset(B, {});
      expect([got.status, got.body]).toEqual([200, GENERIC]);
      expect(got.sql.filter((q) => /user/.test(q))).toEqual([]);          // not even the lookup: resolved BEFORE anything is read or stored
      expect(got.sent).toEqual([]);
      expect(got.alerts).toHaveLength(1);
      expect(got.alerts[0]).toMatchObject({ source: 'auth', kind: 'password_reset_unavailable', severity: 'error', dedup_key: `password_reset_unavailable:${missing}:2026-07-15` });
      expect(JSON.parse(got.alerts[0].context)).toEqual({ code: 'TENANT_SETTING_MISSING', setting: missing });
      expect(all(got)).not.toMatch(OF_A);
      expect(mockPlatform.asked).toBe(0);
    });

    test('sender and app_url set, no IT address: the link is on ITS app_url from ITS sender, and nobody else is told', async () => {
      await bHas(['email_automations', 'app_url']);
      const got = await SITES.reset(B, {});
      expect(got.body).toEqual(GENERIC);
      expect(got.sql.filter((q) => /^UPDATE user_secrets SET reset_token/.test(q))).toHaveLength(1);
      expect(got.sent).toHaveLength(1);
      expect([got.sent[0].from, got.sent[0].to]).toEqual([B_ROWS.email_automations, USER.email]);
      expect(got.sent[0].html).toMatch(/href="https:\/\/desk\.two\.example\.test\/reset-password\?token=[A-Za-z0-9]{22}"/);
      expect(got.alerts).toEqual([]);
      expect(all(got)).not.toMatch(OF_A);
    });

    test('all three set: the "reset requested" notice goes to ITS IT address', async () => {
      await bHas(['email_automations', 'app_url', 'email_it']);
      const got = await SITES.reset(B, {});
      expect(got.sent.map((m) => [m.from, m.to])).toEqual([[B_ROWS.email_automations, USER.email], [B_ROWS.email_automations, B_ROWS.email_it]]);
      expect(all(got)).not.toMatch(OF_A);
    });

    test.each([
      ['a trailing slash', 'https://desk.two.example.test/'],
      ['a path and a query', 'https://desk.two.example.test/some/path?x=1#frag'],
      ['upper case and a default port', 'HTTPS://Desk.Two.Example.Test:443'],
    ])('its app_url with %s: the link is built on the ORIGIN alone', async (_n, appUrl) => {
      await settingsState(A, 'rows'); await settingsState(B, 'rows', { ...B_ROWS, app_url: appUrl });
      const got = await SITES.reset(B, {});
      expect(got.sent[0].html).toMatch(/href="https:\/\/desk\.two\.example\.test\/reset-password\?token=[A-Za-z0-9]{22}"/);
    });

    test.each([
      ['http', 'http://desk.two.example.test'],
      ['a username and password', 'https://user:pw@desk.two.example.test'],
      ['a username alone', 'https://user@desk.two.example.test'],
      ['no scheme', 'desk.two.example.test'],
      ['another scheme', 'javascript:alert(1)'],
      ['not an address', 'not a url'],
      ['a scheme and nothing else', 'https://'],
    ])('its app_url is %s: treated as unusable — no token, no mail, its alert list told it is INVALID, and the text is in no log or row', async (_n, appUrl) => {
      await settingsState(A, 'rows'); await settingsState(B, 'rows', { ...B_ROWS, app_url: appUrl });
      console.error.mockClear();
      const got = await SITES.reset(B, {});
      expect([got.status, got.body]).toEqual([200, GENERIC]);
      expect(got.sql.filter((q) => /user/.test(q))).toEqual([]);
      expect(got.sent).toEqual([]);
      expect(got.alerts).toHaveLength(1);
      expect(got.alerts[0].dedup_key).toBe('password_reset_unavailable:app_url:2026-07-15');
      expect(JSON.parse(got.alerts[0].context)).toEqual({ code: 'TENANT_SETTING_INVALID', setting: 'app_url' });
      expect(got.alerts[0].message).toContain('not a plain https address');
      if (appUrl !== 'https://') expect(all([got, console.error.mock.calls])).not.toContain(appUrl);
    });

    test('a blank app_url (spaces) is MISSING, not invalid', async () => {
      await settingsState(A, 'rows'); await settingsState(B, 'rows', { ...B_ROWS, app_url: '   ' });
      const got = await SITES.reset(B, {});
      expect(JSON.parse(got.alerts[0].context)).toEqual({ code: 'TENANT_SETTING_MISSING', setting: 'app_url' });
    });

    test.each([['a trailing slash', 'https://desk.firm.example.test/', 'https://desk.firm.example.test//reset-password?token='], ['http and a path', 'http://desk.firm.example.test/x', 'http://desk.firm.example.test/x/reset-password?token=']])(
      'the implicit tenant\'s app_url is used exactly as written, as it always was: %s', async (_n, appUrl, want) => {
        await settingsState(A, 'rows', { ...ROWS, app_url: appUrl });
        const got = await SITES.reset(A, {});
        expect(got.sent[0].html).toContain(`href="${want}`);
      });

    test.each([['the implicit tenant', () => A, 'https://desk.firm.example.test'], ['tenant two', () => B, 'https://desk.two.example.test']])(
      '%s: the link host never comes from the request (Host, X-Forwarded-Host, Forwarded, Origin)', async (_n, who, want) => {
        await bHas(['email_automations', 'app_url']);
        const got = await SITES.reset(who(), {}, { 'x-forwarded-host': 'evil.example.test', forwarded: 'host=evil.example.test', origin: 'https://evil.example.test', 'x-forwarded-proto': 'http' });
        expect(got.sent[0].html).toContain(`href="${want}/reset-password?token=`);
        expect(all(got.sent)).not.toMatch(/evil/);
        const http = require('http');
        mockSent.length = 0; reqDb = makeDb({});
        await new Promise((resolve, reject) => {
          const u = new URL(base);
          const r = http.request({ host: u.hostname, port: u.port, path: '/auth/forgot-password', method: 'POST', headers: { host: 'evil.example.test', 'content-type': 'application/json' } }, (res) => { res.resume(); res.on('end', resolve); });
          r.on('error', reject); r.setTimeout(4000, () => r.destroy(new Error('timeout')));
          r.end(JSON.stringify({ identifier: 'staff.person' }));
        });
        await settle();
        expect(mockSent[0].html).toContain(`href="${want}/reset-password?token=`);
        expect(all(mockSent)).not.toMatch(/evil/);
      });
  });

  describe('the new-AI-app-connection notice', () => {
    test('nothing set: no mail; the notice is a row in ITS alert list', async () => {
      await bHas([]);
      const got = await SITES.grant(B, {});
      expect(got.sent).toEqual([]);
      expect(got.alerts).toHaveLength(1);
      expect(got.alerts[0]).toMatchObject({ source: 'mcp_oauth', kind: 'new_connection_notice_not_mailed', severity: 'warning', dedup_key: 'mcp_oauth_new_connection:31' });
      expect(got.alerts[0].title).toBe('AI app connected: staff.person — nobody was emailed (email_automations, email_it not set)');
      expect(got.alerts[0].message).toContain('staff.person connected an AI app to YisraCase.');
      expect(JSON.parse(got.alerts[0].context)).toEqual({ grantId: 31, userId: 7, missing: ['email_automations', 'email_it'] });
      expect(all(got)).not.toMatch(OF_A);
    });
    test('a sender, no IT address: the person is mailed from ITS sender; the IT copy is the alert row', async () => {
      await bHas(['email_automations']);
      const got = await SITES.grant(B, {});
      expect(got.sent.map((m) => [m.from, m.to])).toEqual([[B_ROWS.email_automations, GRANT.email]]);
      expect(got.alerts.map((a) => a.title)).toEqual(['AI app connected: staff.person — IT was not emailed (email_it not set)']);
      expect(all(got)).not.toMatch(OF_A);
    });
    test('an IT address, no sender: nothing can be mailed at all', async () => {
      await bHas(['email_it']);
      const got = await SITES.grant(B, {});
      expect(got.sent).toEqual([]);
      expect(got.alerts.map((a) => a.title)).toEqual(['AI app connected: staff.person — nobody was emailed (email_automations not set)']);
    });
    test('both set: the two mails, ITS values, and no alert row', async () => {
      await bHas(['email_automations', 'email_it']);
      const got = await SITES.grant(B, {});
      expect(got.sent.map((m) => [m.from, m.to])).toEqual([[B_ROWS.email_automations, GRANT.email], [B_ROWS.email_automations, B_ROWS.email_it]]);
      expect(got.alerts).toEqual([]);
      expect(all(got)).not.toMatch(OF_A);
    });
  });

  describe('rc_renew: a subscription removed', () => {
    test.each([['nothing set', []], ['only a sender', ['email_automations']], ['only an IT address', ['email_it']]])('%s: no mail; the same text is a row in ITS alert list', async (_n, keys) => {
      await bHas(keys);
      const got = await SITES.rc(B, {});
      expect(got.out.output.results.map((r) => r.action)).toEqual(['removed_404']);
      expect(got.sent).toEqual([]);
      expect(got.alerts).toHaveLength(1);
      expect(got.alerts[0]).toMatchObject({ source: 'connections', kind: 'rc_subscription_removed', severity: 'error', group_key: 'rc_subscription:S-1', dedup_key: 'rc_subscription_removed:S-1', title: 'RC Subscription removed: rc-call' });
      expect(got.alerts[0].message).toContain('RingCentral returned 404 for subscription S-1.');
      expect(all(got)).not.toMatch(OF_A);
    });
    test('both set: one mail, ITS sender to ITS IT address, no alert row', async () => {
      await bHas(['email_automations', 'email_it']);
      const got = await SITES.rc(B, {});
      expect(got.sent.map((m) => [m.from, m.to, m.subject])).toEqual([[B_ROWS.email_automations, B_ROWS.email_it, 'RC Subscription removed: rc-call']]);
      expect(got.alerts).toEqual([]);
    });
  });

  describe('the court digest', () => {
    test('its own staff recipient and no IT address: one send, no IT copy', async () => {
      await bHas(['email_automations', 'firm_timezone']);
      const got = await SITES.court(B, { email_default_to: 'office@two.example.test' });
      expect(got.sent.map((m) => [m.from, m.to])).toEqual([[B_ROWS.email_automations, 'office@two.example.test']]);
      expect(got.out.output.to).toBe('office@two.example.test');
      expect(all(got)).not.toMatch(OF_A);
    });
    test('with ITS IT address: the IT copy goes there', async () => {
      await bHas(['email_automations', 'email_it', 'firm_timezone']);
      const got = await SITES.court(B, { email_default_to: 'office@two.example.test' });
      expect(got.sent.map((m) => m.to)).toEqual(['office@two.example.test', B_ROWS.email_it]);
      expect(all(got)).not.toMatch(OF_A);
    });
    test('nothing but a zone: nobody to send to, nothing sent', async () => {
      await bHas(['firm_timezone']);
      const got = await SITES.court(B, {});
      expect([got.sent, got.out.output.sent, got.out.output.to]).toEqual([[], false, '']);
    });
  });

  describe('validate_case_trustee, a dry run', () => {
    test('no recipient named: it fails before a task exists — never 4LSG\'s user', async () => {
      await bHas(['email_automations', 'email_it']);
      await expect(SITES.trustee(B, {})).rejects.toThrow('validate_case_trustee: no dry-run alert recipient — pass dry_run_alert_to');
      expect(mockTasks).toEqual([]);
    });
    test('a recipient named, no addresses: the task goes to that user and no summary is mailed', async () => {
      await bHas([]);
      const got = await SITES.trustee(B, {}, { dry_run_alert_to: 9 });
      expect(got.tasks.map((t) => t.to)).toEqual([9]);
      expect(got.sent).toEqual([]);
      expect(got.out.success).toBe(true);
    });
    test.each([['only a sender', ['email_automations']], ['only an IT address', ['email_it']]])('%s: no summary is mailed', async (_n, keys) => {
      await bHas(keys);
      expect((await SITES.trustee(B, {}, { dry_run_alert_to: 9 })).sent).toEqual([]);
    });
    test('its own addresses: the summary goes from ITS sender to ITS IT address', async () => {
      await bHas(['email_automations', 'email_it']);
      const got = await SITES.trustee(B, {}, { dry_run_alert_to: 9 });
      expect(got.sent.map((m) => [m.from, m.to])).toEqual([[B_ROWS.email_automations, B_ROWS.email_it]]);
      expect(all(got)).not.toMatch(OF_A);
    });
    test('explicit parameters still win, for either tenant', async () => {
      await bHas(['email_automations', 'email_it']);
      const p = { dry_run_alert_to: 9, debug_email_to: 'x@p.example.test', debug_email_from: 'y@p.example.test' };
      for (const t of [A, B]) {
        mockSent.length = 0; mockTasks.length = 0;
        const got = await SITES.trustee(t, {}, p);
        expect([got.tasks[0].to, got.sent[0].from, got.sent[0].to]).toEqual([9, 'y@p.example.test', 'x@p.example.test']);
      }
    });
    test('the live path is untouched: with trustee_validation_live on, the office_alerts_to user gets the task and nothing is mailed', async () => {
      await bHas([]);
      const got = await SITES.trustee(B, { trustee_validation_live: '1', office_alerts_to: '12, 13' });
      expect(got.tasks.map((t) => t.to)).toEqual([12]);
      expect(got.sent).toEqual([]);
    });
  });

  describe('a feature request\'s mail to its submitter', () => {
    test.each([['an update', 'featUpdate'], ['a reply', 'featReply']])('%s: from ITS sender, through ITS database, in its own context', async (_n, site) => {
      await bHas(['email_automations']);
      const got = await SITES[site](B, {});
      expect(got.sent.map((m) => [m.from, m.to])).toEqual([[B_ROWS.email_automations, USER.email]]);
      expect([mockVia[0].db === reqDb, mockVia[0].as === B]).toEqual([true, true]);
      expect(mockPlatform.asked).toBe(0);
      expect(all(got)).not.toMatch(OF_A);
    });
    test('no sender: no mail, and the request itself still succeeds', async () => {
      await bHas([]);
      const got = await SITES.featUpdate(B, {}, { mails: 0 });
      expect([got.status, got.sent]).toEqual([200, []]);
      expect(console.error.mock.calls.some((c) => String(c[0]).includes('email_automations is not set'))).toBe(true);
    });
  });

  describe('lib/tenantDefaults implicitElse', () => {
    const { implicitElse } = require('../lib/tenantDefaults');
    test('the implicit tenant: the literal, and its own() is never called', () => {
      const own = jest.fn(() => 'set');
      expect(tenant.run(A, () => implicitElse('lit', 'k-one', own))).toBe('lit');
      expect(own).not.toHaveBeenCalled();
    });
    test('another tenant: what own() answers; empty → null, logged once, never the literal', () => {
      expect(tenant.run(B, () => implicitElse('lit', 'k-two', () => 'mine'))).toBe('mine');
      console.warn.mockClear();
      for (const empty of ['', null, undefined]) expect(tenant.run(B, () => implicitElse('lit', 'k-three', () => empty))).toBeNull();
      expect(tenant.run(B, () => implicitElse('lit', 'k-three'))).toBeNull();
      expect(console.warn.mock.calls.filter((c) => String(c[0]).includes('"k-three"'))).toHaveLength(1);
      expect(all(console.warn.mock.calls)).not.toContain('lit');
    });
    test('no ambient with two tenants: NO_TENANT, not a guess', () => {
      expect(() => implicitElse('lit', 'k-four', () => 'x')).toThrow(expect.objectContaining({ code: 'NO_TENANT' }));
    });
  });
});

describe('lib/tenantDefaults ownAppUrl', () => {
  const { ownAppUrl } = require('../lib/tenantDefaults');
  beforeAll(() => { needB(); });
  test('the implicit tenant: whatever was given comes back untouched', () => {
    for (const v of ['https://a.example.test/', 'http://a.example.test/x', 'nonsense', '', null, undefined]) expect(tenant.run(A, () => ownAppUrl(v))).toBe(v);
  });
  test('another tenant: an origin, null for blank, a coded throw for anything else', () => {
    expect(tenant.run(B, () => ownAppUrl(' https://a.example.test:8443/p?q '))).toBe('https://a.example.test:8443');
    for (const v of ['', '  ', null, undefined]) expect(tenant.run(B, () => ownAppUrl(v))).toBeNull();
    for (const v of ['http://a.example.test', 'https://u:p@a.example.test', 'https://u@a.example.test', 'https://:p@a.example.test', 'ftp://a.example.test', 'a.example.test', 7, {}]) {
      let err = null; try { tenant.run(B, () => ownAppUrl(v)); } catch (e) { err = e; }
      expect([String(v), err && err.code, err && err.setting, err && err.tenantId]).toEqual([String(v), 'TENANT_SETTING_INVALID', 'app_url', 2]);
      if (typeof v === 'string') expect(err.message).not.toContain(v);
    }
  });
  test('no ambient with two tenants: NO_TENANT', () => {
    expect(() => ownAppUrl('https://a.example.test')).toThrow(expect.objectContaining({ code: 'NO_TENANT' }));
  });
});

describe('PART 3 — another tenant\'s operator notices go to the operator', () => {
  const TAG = '[tenant 2 tenant-two] ';
  const LINE = 'From tenant 2 (tenant-two).';
  // The operator's database: its own settings rows; tenant two's request handle holds DIFFERENT ones.
  const OP_DB_SETTINGS = { ...SMS_SETTINGS };
  const B_DB_SETTINGS = { alert_from_email: 'alerts@two.example.test', alert_critical_sms_to: '+15555550199', sms_staff_from: '+15555550198' };
  beforeAll(() => { needB(); });
  beforeEach(async () => { await bHas(Object.keys(B_ROWS)); mockPlatform.db = makeDb(OP_DB_SETTINGS); mockPlatform.asked = 0; });
  const viaOperator = (i = 0) => [mockVia[i].db === mockPlatform.db, mockVia[i].as === A];

  test('POST /api/alert/it: the operator\'s mailbox and sender, its handle and context; the subject and text name the tenant', async () => {
    const got = await SITES.alertInfo(B, B_DB_SETTINGS);
    expect([got.status, got.body]).toEqual([200, { ok: true, severity: 'info', sent: { email: true, sms: false } }]);
    expect(got.sent).toEqual([{ from: ROWS.email_automations, to: ROWS.email_it, subject: `${TAG}[YC-ALERT:INFO] disk filling`, text: `${LINE}\n\ningest volume at 92%`, sent_by: 0, purpose: 'later' }]);
    expect(viaOperator()).toEqual([true, true]);
    expect(all(got)).not.toMatch(OF_B);
    // its audit row is ITS OWN: written through the request's handle, not the operator's
    expect(reqDb.calls.filter((q) => /^INSERT INTO admin_audit_log/i.test(q))).toHaveLength(1);
    expect(mockPlatform.db.calls.filter((q) => /admin_audit_log/i.test(q))).toEqual([]);
  });

  test('critical: the texts go from the operator\'s line to the operator\'s numbers, read from ITS database, and name the tenant', async () => {
    const got = await SITES.alertCritical(B, B_DB_SETTINGS);
    expect(got.body).toEqual({ ok: true, severity: 'critical', sent: { email: true, sms: true } });
    expect(got.sms).toEqual(['+15555550100', '+15555550102'].map((to) => ({ from: '+15555550101', to, body: `${TAG}[YC-ALERT:CRITICAL] pool down — no connections` })));
    expect(mockSms.every((m) => m.db === mockPlatform.db)).toBe(true);
    expect(got.sent[0]).toMatchObject({ to: ROWS.email_it, purpose: 'alert' });
    expect(all(got)).not.toMatch(/5550199|5550198/);
  });

  test('the operator\'s alert_from_email wins; the caller\'s own is never read', async () => {
    mockPlatform.db = makeDb({ alert_from_email: 'alerts@firm.example.test' });
    const got = await SITES.alertOwnSender(B, B_DB_SETTINGS);
    expect(got.sent[0].from).toBe('alerts@firm.example.test');
    expect(reqDb.calls.filter((q) => /app_settings/.test(q))).toEqual([]);
    expect(all(got)).not.toMatch(OF_B);
  });

  test('the operator has set nothing: its own literal mailbox answers, never the caller\'s; with no sender anywhere the alert fails loudly', async () => {
    await settingsState(A, 'unset');
    mockPlatform.db = makeDb({ alert_from_email: 'alerts@firm.example.test' });
    const got = await SITES.alertOwnSender(B, B_DB_SETTINGS);
    expect(got.sent[0].to).toMatch(/^it@4lsg\.com$/i);
    mockSent.length = 0; mockPlatform.db = makeDb({});
    const none = await SITES.alertInfo(B, B_DB_SETTINGS, { mails: 0 });
    expect([none.status, none.sent]).toEqual([502, []]);
    expect(none.body.error).toBe('email to the operator failed');   // WHICH of the operator's settings is missing is the operator's to know
  });

  test('the platform handle is unavailable: 502, nothing sent, and no fallback to the caller\'s own settings', async () => {
    mockPlatform.fails = 'platform pool down';
    console.error.mockClear();
    const got = await SITES.alertCritical(B, B_DB_SETTINGS, { mails: 0 });
    expect([got.status, got.body]).toEqual([502, { ok: false, sent: { email: false, sms: false }, error: 'the operator could not be reached' }]);
    expect([got.sent, got.sms]).toEqual([[], []]);
    expect(reqDb.calls.filter((q) => /app_settings/.test(q))).toEqual([]);
    expect(all([got.body, reqDb.audits])).not.toContain('platform pool down');
    expect(console.error.mock.calls.some((c) => all(c).includes('platform pool down'))).toBe(true);
  });

  describe('what comes back to another tenant holds nothing of the operator\'s: the answer, the notes, and the audit row in ITS database', () => {
    // The operator's numbers, a provider's error text, the names of its settings, its closed hours.
    const OPERATORS = /555010|relay said|carrier said|alert_critical_sms_to|sms_staff_from|sms_default_from|alert_from_email|email_automations|AUTO_EMAIL|closed for|2026-07-16/;
    const audit = (db = reqDb) => {
      expect(db.audits).toHaveLength(1);
      const p = db.audits[0];
      return { p, details: JSON.parse(p.find((x) => typeof x === 'string' && x.startsWith('{'))) };
    };
    const logged = (needle) => console.error.mock.calls.some((c) => all(c).includes(needle));

    test('the email fails: a fixed sentence; the texts still go; the detail is in the server log only', async () => {
      mockSendFails = 'relay said: 550 no such sender';
      console.error.mockClear();
      const got = await SITES.alertCritical(B, B_DB_SETTINGS, { mails: 0 });
      expect([got.status, got.body]).toEqual([502, { ok: false, sent: { email: false, sms: true }, error: 'email to the operator failed' }]);
      const a = audit();
      expect(a.p).toEqual(expect.arrayContaining(['send_failed', 'email to the operator failed']));
      expect(a.details).toMatchObject({ failures: ['email to the operator failed'], sms: 'sent', sent: { email: false, sms: true } });
      expect(all([got.body, reqDb.audits])).not.toMatch(OPERATORS);
      expect(all([got.body, reqDb.audits])).not.toMatch(OF_A);
      expect(logged('relay said: 550 no such sender')).toBe(true);
    });

    test('the texts fail: a fixed sentence, no number, no provider text', async () => {
      mockSmsFails = 'carrier said: not a mobile';
      console.error.mockClear();
      const got = await SITES.alertCritical(B, B_DB_SETTINGS);
      expect([got.status, got.body]).toEqual([502, { ok: false, sent: { email: true, sms: false }, error: 'sms to the operator failed' }]);
      expect(audit().details).toMatchObject({ failures: ['sms to the operator failed'], sms: 'failed' });
      expect(all([got.body, reqDb.audits])).not.toMatch(OPERATORS);
      expect(logged('+15555550100: carrier said: not a mobile')).toBe(true);
    });

    test.each([
      ['no number to text', {}],
      ['a number but no line', { alert_critical_sms_to: '+15555550100' }],
    ])('the operator has %s: "skipped", not which setting', async (_n, opSettings) => {
      mockPlatform.db = makeDb(opSettings);
      const got = await SITES.alertCritical(B, B_DB_SETTINGS);
      expect([got.status, got.body]).toEqual([200, { ok: true, severity: 'critical', sent: { email: true, sms: false }, notes: ['sms to the operator skipped'] }]);
      const a = audit();
      expect(a.p).toContain('sent');
      expect(a.details).toMatchObject({ sms: 'skipped', notes: ['sms to the operator skipped'] });
      expect(all([got.body, reqDb.audits])).not.toMatch(OPERATORS);
    });

    test.each([
      ['with a time', '2026-07-16T13:00:00.000Z'],
      ['with none', null],
    ])('held while the operator is closed (%s): "held", not until when or why', async (_n, until) => {
      mockSendHeld = { held: true, until, reason: 'closed for the day' };
      const got = await SITES.alertInfo(B, B_DB_SETTINGS, { mails: 0 });
      expect([got.status, got.body]).toEqual([200, { ok: true, severity: 'info', sent: { email: false, sms: false }, notes: ['held'] }]);
      const a = audit();
      expect(a.p).toContain('held');
      expect(a.details).toMatchObject({ notes: ['held'] });
      expect(all([got.body, reqDb.audits])).not.toMatch(OPERATORS);
    });

    test('the operator\'s OWN call keeps every word it had: the provider\'s error, the number, the setting, the time', async () => {
      mockSendFails = 'relay said: 550'; mockSmsFails = 'carrier said no';
      const both = await SITES.alertCritical(A, {}, { mails: 0 });
      expect([both.status, both.body]).toEqual([502, { ok: false, sent: { email: false, sms: false }, error: 'email: relay said: 550 | sms: +15555550100: carrier said no; +15555550102: carrier said no' }]);
      let a = audit();
      expect(a.p).toEqual(expect.arrayContaining(['send_failed', both.body.error]));
      expect(a.details).toMatchObject({ sms: 'failed', failures: ['email: relay said: 550', 'sms: +15555550100: carrier said no; +15555550102: carrier said no'] });
      mockSendFails = null; mockSmsFails = null; mockSent.length = 0;

      const unset = await SITES.alertCritical(A, { alert_critical_sms_to: '' });
      expect(unset.body.notes).toEqual(['sms skipped: alert_critical_sms_to unset']);
      expect(audit().details.sms).toBe('skipped_unset');
      mockSent.length = 0;
      const noLine = await SITES.alertCritical(A, { sms_staff_from: null });
      expect(noLine.body.notes).toEqual(['sms skipped: no sms_staff_from / sms_default_from line configured']);
      expect(audit().details.sms).toBe('skipped_no_from');
      mockSent.length = 0;

      mockSendHeld = { held: true, until: '2026-07-16T13:00:00.000Z', reason: 'closed for the day' };
      const heldA = await SITES.alertInfo(A, {}, { mails: 0 });
      expect(heldA.body).toEqual({ ok: true, severity: 'info', sent: { email: false, sms: false }, held_until: '2026-07-16T13:00:00.000Z', notes: ['email not sent yet: closed for the day; it goes at 2026-07-16T13:00:00.000Z'] });
      expect(audit().p).toContain('held');
      mockSendHeld = { held: true, until: null, reason: 'x' };
      await SITES.alertInfo(A, {}, { mails: 0 });
      a = audit();
      expect(a.p).toContain('sent');          // as before: "held" only when there is a time
      expect(a.p).not.toContain('held');
    });
  });

  test('the 10-per-hour budget is still the calling tenant\'s root key\'s', async () => {
    const limit = require('../routes/api.alertIt')._test.RATE_LIMIT;
    for (let i = 0; i < limit; i++) expect((await SITES.alertInfo(B, {})).status).toBe(200);
    expect((await SITES.alertInfo(B, {}, { mails: 0 })).status).toBe(429);
  });

  test.each([
    ['a new feature request', 'featNew', '[YisraCase] New ✨ Feature Request: A wish', 'Staff Person submitted a new feature request.'],
    ['a staff comment', 'featComment', '[YisraCase] New comment on "A wish"', 'Staff Person commented on "A wish":'],
  ])('%s: to the operator, tagged, through its handle', async (_n, site, subject, firstLine) => {
    const got = await SITES[site](B, {});
    expect(got.sent).toHaveLength(1);
    const m = got.sent[0];
    expect([m.from, m.to, m.subject, m.sent_by]).toEqual([ROWS.email_automations, ROWS.email_it, TAG + subject, 0]);
    expect(m.text.startsWith(`${LINE}\n\n${firstLine}`)).toBe(true);
    expect(m.html.startsWith(`<p>${LINE}</p><p><strong>Staff Person</strong>`)).toBe(true);
    expect(viaOperator()).toEqual([true, true]);
    expect(all(got)).not.toMatch(OF_B);
  });

  test('an issue report: built in the tenant\'s context (ITS inbox link), sent by the operator, tagged', async () => {
    const got = await SITES.issue(B, {});
    expect([got.status, got.body]).toEqual([201, { id: 41, emailed: true }]);
    const m = got.sent[0];
    expect([m.from, m.to, m.sent_by]).toEqual([ROWS.email_automations, ROWS.email_it, 0]);
    expect(m.subject.startsWith(`${TAG}[YisraCase] `)).toBe(true);
    expect(m.text.startsWith(`${LINE}\n\n`)).toBe(true);
    expect(m.html.startsWith(`<p>${LINE}</p>`)).toBe(true);
    expect(m.html).toContain('https://desk.two.example.test/?open=tabPanel~adminSupportInbox~r41');
    expect(m.html).not.toContain('desk.firm.example.test/?open=tabPanel');
    expect(viaOperator()).toEqual([true, true]);
    // the stamp is on ITS OWN row
    expect(reqDb.calls.filter((q) => /^UPDATE issue_reports SET emailed_at/.test(q))).toHaveLength(1);
    expect(mockPlatform.db.calls.filter((q) => /issue_reports/.test(q))).toEqual([]);
  });

  test('an issue report from a tenant with no app_url: filed, not mailed, and it says so', async () => {
    await bHas(['email_automations', 'email_it']);
    const got = await SITES.issue(B, {}, { mails: 0 });
    expect([got.status, got.body]).toEqual([201, { id: 41, emailed: false, email_error: '"app_url" is not set for tenant 2' }]);
    expect(got.sent).toEqual([]);
    expect(mockPlatform.asked).toBe(0);
  });

  test('the operator\'s send fails: the tenant\'s row and answer carry a fixed sentence, not the operator\'s error text', async () => {
    mockSendFails = 'credential 4 of the operator refused';
    const got = await SITES.issue(B, {}, { mails: 0 });
    expect(got.body).toEqual({ id: 41, emailed: false, email_error: 'the notice to the platform operator could not be sent' });
    expect(all(got)).not.toContain('credential 4');
    // …while the implicit tenant's own failure is reported as it always was
    const own = await SITES.issue(A, {}, { mails: 0 });
    expect(own.body.email_error).toBe('credential 4 of the operator refused');
  });

  test('an issue report: an app_url with a path gives a link on its origin; an unusable one files the report and says why, without the text', async () => {
    await settingsState(B, 'rows', { ...B_ROWS, app_url: 'https://desk.two.example.test/in/a/folder/' });
    const ok = await SITES.issue(B, {});
    expect(ok.sent[0].html).toContain('"https://desk.two.example.test/?open=tabPanel~adminSupportInbox~r41');
    mockSent.length = 0;
    await settingsState(B, 'rows', { ...B_ROWS, app_url: 'http://desk.two.example.test' });
    const bad = await SITES.issue(B, {}, { mails: 0 });
    expect([bad.status, bad.body, bad.sent]).toEqual([201, { id: 41, emailed: false, email_error: '"app_url" is not a plain https address for tenant 2' }, []]);
  });

  describe('another tenant\'s budget of operator notices', () => {
    const on = require('../lib/operatorNotice');
    const { BUDGET, WINDOW_MS, MAX_KEYS } = on._test();
    const fire = (t, kind) => tenant.run(t, () => on.asOperator({}, () => 'sent', kind ? { kind } : undefined));
    const coded = (f) => { try { f(); return null; } catch (e) { return e.code; } };

    test('the numbers', () => { expect([BUDGET, WINDOW_MS, MAX_KEYS]).toEqual([30, 3600000, 2000]); });

    test('a loop on POST /api/feature-requests mails the operator BUDGET times and then not at all; one log line; the request itself still succeeds', async () => {
      console.warn.mockClear();
      for (let i = 0; i < BUDGET; i++) await SITES.featNew(B, {});
      expect(mockSent).toHaveLength(BUDGET);
      for (let i = 0; i < 3; i++) {
        const over = await SITES.featNew(B, {}, { mails: BUDGET + 1 });
        expect(over.status).toBe(201);
      }
      expect(mockSent).toHaveLength(BUDGET);
      expect(console.warn.mock.calls.filter((c) => /^\[operatorNotice\] tenant 2: more than 30 "feature" notices/.test(String(c[0])))).toHaveLength(1);
      // a comment is the same kind: also refused
      await SITES.featComment(B, {}, { mails: BUDGET + 1 });
      expect(mockSent).toHaveLength(BUDGET);
    });

    test('per kind: a spent feature budget leaves that tenant\'s issue reports and alerts going', async () => {
      for (let i = 0; i < BUDGET + 1; i++) coded(() => fire(B, 'feature'));
      mockSent.length = 0;
      expect((await SITES.issue(B, {})).body).toEqual({ id: 41, emailed: true });
      expect((await SITES.alertInfo(B, {})).status).toBe(200);
      expect(mockSent).toHaveLength(2);
    });

    test('each route spends its OWN kind: a spent "alert" budget stops the alert route alone, a spent "issue" budget the issue report alone', async () => {
      for (let i = 0; i < BUDGET; i++) fire(B, 'alert');
      mockSent.length = 0;
      expect((await SITES.alertInfo(B, {}, { mails: 0 })).status).toBe(502);
      expect((await SITES.issue(B, {})).body).toEqual({ id: 41, emailed: true });
      expect((await SITES.featNew(B, {}, { mails: 2 })).status).toBe(201);
      expect(mockSent).toHaveLength(2);
      on._test({ reset: true });
      for (let i = 0; i < BUDGET; i++) fire(B, 'issue');
      mockSent.length = 0;
      expect((await SITES.issue(B, {}, { mails: 0 })).body.emailed).toBe(false);
      expect((await SITES.alertInfo(B, {})).status).toBe(200);
      expect(mockSent).toHaveLength(1);
    });

    test('over budget, an issue report is filed and says it was not mailed; an alert is a 502; nothing is sent and the platform handle is not asked', async () => {
      for (let i = 0; i < BUDGET; i++) { fire(B, 'issue'); fire(B, 'alert'); }
      mockSent.length = 0; mockPlatform.asked = 0;
      expect((await SITES.issue(B, {}, { mails: 0 })).body).toEqual({ id: 41, emailed: false, email_error: 'too many notices to the platform operator this hour' });
      const alert = await SITES.alertInfo(B, {}, { mails: 0 });
      expect([alert.status, alert.body.ok, alert.body.sent]).toEqual([502, false, { email: false, sms: false }]);
      expect(alert.body.error).toBe('too many notices to the operator this hour');
      expect([mockSent.length, mockPlatform.asked]).toEqual([0, 0]);
    });

    test('the 31st throws OPERATOR_NOTICE_BUDGET and fn is not run; the window clears it', () => {
      const fn = jest.fn(() => 'sent');
      for (let i = 0; i < BUDGET; i++) expect(tenant.run(B, () => on.asOperator({}, fn, { kind: 'issue' }))).toBe('sent');
      expect(coded(() => tenant.run(B, () => on.asOperator({}, fn, { kind: 'issue' })))).toBe('OPERATOR_NOTICE_BUDGET');
      expect(fn).toHaveBeenCalledTimes(BUDGET);
      jest.setSystemTime(new Date(NOW.getTime() + WINDOW_MS - 1));
      expect(coded(() => fire(B, 'issue'))).toBe('OPERATOR_NOTICE_BUDGET');
      jest.setSystemTime(new Date(NOW.getTime() + WINDOW_MS));
      expect(fire(B, 'issue')).toBe('sent');
    });

    test('the operator\'s own notices are never counted', async () => {
      for (let i = 0; i < BUDGET + 5; i++) expect(fire(A, 'feature')).toBe('sent');
      expect(on._test().keys).toBe(0);
      for (let i = 0; i < BUDGET + 2; i++) await SITES.featNew(A, {});
      expect(mockSent).toHaveLength(BUDGET + 2);
    });

    test('per tenant: one firm\'s spent budget is not another\'s', () => {
      const C = tenant.all().find((t) => t.id === 3) || tenant._test({ add: { id: 3, slug: 'tenant-three' } });
      for (let i = 0; i < BUDGET; i++) fire(B, 'feature');
      expect(coded(() => fire(B, 'feature'))).toBe('OPERATOR_NOTICE_BUDGET');
      expect(fire(C, 'feature')).toBe('sent');
    });

    test('a kind that is not a short lower-case word, or none, shares the one "notice" budget', () => {
      for (const k of [undefined, 'Feature', 'a b', 'x'.repeat(25), '', 7]) coded(() => tenant.run(B, () => on.asOperator({}, () => 1, { kind: k })));
      expect(on._test().keys).toBe(1);
    });

    test('the map is bounded: full of live keys it refuses a new one; once they age out it takes it', () => {
      const word = (i) => { let w = ''; let n = i; do { w += String.fromCharCode(97 + (n % 26)); n = Math.floor(n / 26); } while (n > 0); return `k_${w}`; };
      for (let i = 0; i < MAX_KEYS; i++) expect(fire(B, word(i))).toBe('sent');
      expect(on._test().keys).toBe(MAX_KEYS);
      expect(coded(() => fire(B, 'one_more'))).toBe('OPERATOR_NOTICE_BUDGET');
      expect(on._test().keys).toBe(MAX_KEYS);
      jest.setSystemTime(new Date(NOW.getTime() + WINDOW_MS + 1));
      expect(fire(B, 'one_more')).toBe('sent');
      expect(on._test().keys).toBe(1);
    });
  });

  describe('lib/operatorNotice', () => {
    const { asOperator, mark } = require('../lib/operatorNotice');
    test('the implicit tenant: the caller\'s handle, no origin, the caller\'s context, and the mail untouched', () => {
      const db = {}; const mail = { subject: 's', text: 't', html: '<p>h</p>' };
      const seen = tenant.run(A, () => asOperator(db, (d, origin) => ({ same: d === db, origin, as: tenant.current() })));
      expect(seen).toEqual({ same: true, origin: null, as: A });
      expect(mark(null, mail)).toBe(mail);
      expect(mockPlatform.asked).toBe(0);
    });
    test('another tenant: the platform handle, the operator\'s context — also across an await — and a frozen origin', async () => {
      const seen = await tenant.run(B, () => asOperator({}, async (d, origin) => { await settle(); return { plat: d === mockPlatform.db, origin, as: tenant.current() }; }));
      expect(seen).toEqual({ plat: true, origin: { id: 2, slug: 'tenant-two', tag: TAG, line: LINE }, as: A });
      expect(Object.isFrozen(seen.origin)).toBe(true);
      expect(tenant.run(B, () => tenant.current())).toBe(B);
    });
    test('mark: subject, text and html each named; a part that is absent stays absent; markup in a slug is inert', () => {
      const origin = { tag: TAG, line: LINE };
      expect(mark(origin, { subject: 's', text: 't', html: '<b>h</b>', to: 'x' })).toEqual({ to: 'x', subject: `${TAG}s`, text: `${LINE}\n\nt`, html: `<p>${LINE}</p><b>h</b>` });
      expect(mark(origin, { subject: 's', text: 't' })).toEqual({ subject: `${TAG}s`, text: `${LINE}\n\nt` });
      expect(mark({ tag: '', line: '<i>&"\'' }, { subject: 's', html: 'h' }).html).toBe('<p>&lt;i&gt;&amp;&quot;&#39;</p>h');
    });
    test('no ambient with two tenants: NO_TENANT — fn is not run', () => {
      const fn = jest.fn();
      expect(() => asOperator({}, fn)).toThrow(expect.objectContaining({ code: 'NO_TENANT' }));
      expect(fn).not.toHaveBeenCalled();
    });
  });
});
