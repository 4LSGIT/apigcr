// tests/mailProviderView.test.js
//
/**
 * The mail-provider panel's server half: services/mailProviderViewService.js and
 * routes/api.mailProvider.js.
 *
 * REAL: both, the Migadu driver, mailboxService's superuser check, the auth.
 * STUBBED: global.fetch (the scrubbed capture described in
 * tests/mailProvider.lists.test.js, answered by address) and the database (a
 * table per SELECT; what the domain predicate MEANS is
 * tests/mailProviderView.mysql.test.js). Mutation-checked by exit code.
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'b'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'mail-provider-view-test-secret';
process.env.INTERNAL_API_KEY = 'yci_mail_provider_view_internal';   // secret-scan: allow (a fake)

const express = require('express');
const jwt = require('jsonwebtoken');
const router = require('../routes/api.mailProvider');
const { overview, domainView } = require('../services/mailProviderViewService');
const { ok: DNS_OK, INVENTED } = require('./helpers/mailProviderDiagnostics');
const CAPTURE = { ...require('./fixtures/mailProviderPanel.capture.json'), ...DNS_OK };

const API = 'https://api.migadu.com/v1/';
const row = (id, address, over = {}) => ({ id, address, display_name: null, alias_of: null, imap_host: 'imap.migadu.com', imap_user: address, active: 1, ingest_enabled: 1, ...over });

let setting; let allowed; let broken; let rows; let users; let queries; let answers;
const db = {
  query: async (sql, params) => {
    queries.push([sql, params]);
    if (broken && broken.test(sql)) throw new Error('the database went away');
    if (/FROM app_settings/.test(sql)) return [setting === undefined ? [] : [{ value: setting }]];
    if (/FROM credentials/.test(sql)) return [[{ id: 7, type: 'basic', name: 'mail host', config: JSON.stringify({ username: 'u', password: 'api-key-value' }), allowed_urls: JSON.stringify(allowed) }]];
    if (/FROM mailboxes/.test(sql)) return [rows];
    if (/FROM users/.test(sql)) return [users.filter((u) => u.user === Number(params[0]))];
    if (/jwt_api_audit_log/.test(sql)) return [{}];
    throw new Error(`unexpected SQL: ${sql}`);
  },
};
db.execute = db.query;

const realFetch = global.fetch;
let provider;
beforeEach(() => {
  setting = '7'; allowed = [`${API}*`]; broken = null; rows = []; queries = []; answers = { ...CAPTURE };
  users = [{ user: 6, roles: 'su', user_auth: 'authorized' }, { user: 9, roles: '', user_auth: 'authorized' }];
  provider = [];
  global.fetch = jest.fn(async (url, o) => {
    if (!String(url).startsWith(API)) return realFetch(url, o);
    provider.push(`${o.method} ${url.slice(API.length)}`);
    const a = answers[url.slice(API.length)];
    if (!a) throw new Error('no answer');
    return { ok: a.status < 300, status: a.status, text: async () => JSON.stringify(a.body) };
  });
  router._resetReadRateLimit();
  for (const k of ['log', 'warn', 'error']) jest.spyOn(console, k).mockImplementation(() => {});
});
afterEach(() => { jest.restoreAllMocks(); global.fetch = realFetch; });

describe('overview', () => {
  test('no credential chosen: null, and nothing is sent', async () => {
    for (const v of [undefined, null, '', '  ']) { setting = v; expect(await overview(db)).toBeNull(); }
    expect(provider).toEqual([]);
  });
  test('the provider by name and its domains, in one call', async () => {
    const got = await overview(db);
    expect(Object.keys(got)).toEqual(['provider', 'domains']);
    expect(got.provider).toBe('Migadu');
    expect(got.domains).toHaveLength(7);
    expect(provider).toEqual(['GET domains']);
  });
  test('a database failure is not "no provider"', async () => {
    await expect(overview({ query: async () => { throw new Error('gone'); } })).rejects.toThrow('gone');
  });
});

describe('domainView', () => {
  test('three provider calls, one read of ours with the domain bound; the domain lower-cased', async () => {
    const got = await domainView(db, ' Firm1.TEST ');
    expect(Object.keys(got)).toEqual(['domain', 'checks', 'mailboxes', 'aliases', 'missing']);
    expect(got.checks).toEqual({ ok: true, failing: [], passing: ['verify', 'nameservers', 'spf', 'mx', 'dkim'] });
    expect(got.domain).toBe('firm1.test');
    expect(provider.sort()).toEqual(['GET domains/firm1.test/aliases', 'GET domains/firm1.test/diagnostics', 'GET domains/firm1.test/mailboxes']);
    const ours = queries.filter(([sql]) => /FROM mailboxes/.test(sql));
    expect(ours).toHaveLength(1);
    expect(ours[0][1]).toEqual(['firm1.test']);
    expect(ours[0][0]).not.toMatch(/firm1|imap_secret/);
  });

  test('each mailbox there with the row here: its own login, the mailbox\'s, a send-as row, another host, none', async () => {
    rows = [
      row(1, 'Box3@firm1.test', { display_name: 'Front desk', imap_user: 'yc-box3@firm1.test' }),
      row(2, 'box4@firm1.test'),
      row(3, 'box5@firm1.test', { alias_of: 1, ingest_enabled: 0 }),
    ];
    const yc = Object.fromEntries((await domainView(db, 'firm1.test')).mailboxes.map((m) => [m.address, m.yc]));
    expect(yc).toEqual({
      'box3@firm1.test': { id: 1, label: 'Front desk', own_login: true, active: true, reads: true },
      'box4@firm1.test': { id: 2, label: 'box4@firm1.test', own_login: false, active: true, reads: true },
      'box5@firm1.test': { id: 3, label: 'box5@firm1.test', own_login: null, active: true, reads: false },
      'box1@firm1.test': null,
    });
    rows = [row(4, 'box1@firm1.test', { imap_host: 'imap.gmail.com', imap_user: 'x' })];
    expect((await domainView(db, 'firm1.test')).mailboxes.find((m) => m.address === 'box1@firm1.test').yc).toEqual({ id: 4, label: 'box1@firm1.test', own_login: null, active: true, reads: true });
  });

  test('reads = the poller\'s rule: active AND reading switched on', async () => {
    const at = async (active, ingest_enabled) => {
      rows = [row(1, 'box3@firm1.test', { active, ingest_enabled })];
      const { yc } = (await domainView(db, 'firm1.test')).mailboxes.find((m) => m.address === 'box3@firm1.test');
      return [yc.active, yc.reads];
    };
    expect([await at(1, 1), await at(1, 0), await at(0, 1), await at(0, 0)]).toEqual([[true, true], [true, false], [false, false], [false, false]]);
    const worker = require('fs').readFileSync(require.resolve('../services/mailbox/mailboxIngestService'), 'utf8');
    expect(worker).toContain('FROM mailboxes WHERE active = 1 AND ingest_enabled = 1 ORDER BY');
  });

  test('each alias there with the row here, send-as or not', async () => {
    const alias = async () => (await domainView(db, 'firm1.test')).aliases;
    expect(await alias()).toEqual([{ address: 'box6@firm1.test', local: 'box6', destinations: ['box3@firm1.test'], yc: null }]);
    rows = [row(5, 'Box6@Firm1.test', { alias_of: 1 })];
    expect((await alias())[0].yc).toEqual({ id: 5, alias_of: 1, own_login: null, reads: true });
    rows = [row(5, 'box6@firm1.test')];
    expect((await alias())[0].yc).toEqual({ id: 5, alias_of: null, own_login: false, reads: true });
    rows = [row(5, 'box6@firm1.test', { ingest_enabled: 0, imap_host: 'imap.gmail.com' })];
    expect((await alias())[0].yc).toEqual({ id: 5, alias_of: null, own_login: null, reads: false });
  });

  test('missing: ours the provider does not list as mailbox, alias or extra login; not a box at another host', async () => {
    rows = [
      row(1, 'box14@firm4.test'), row(2, 'Gone@firm4.test'), row(3, 'gone-too@firm4.test', { alias_of: 1, active: 0, imap_host: 'IMAP.migadu.com' }),
      row(4, 'box15@firm4.test', { alias_of: 1 }),                      // an extra login there
      row(5, 'box6@firm4.test', { alias_of: 1 }),                       // an alias there
      row(6, 'elsewhere@firm4.test', { imap_host: 'imap.gmail.com' }),
    ];
    expect((await domainView(db, 'firm4.test')).missing).toEqual([
      { id: 2, address: 'Gone@firm4.test', alias: false, active: true, reads: true }, { id: 3, address: 'gone-too@firm4.test', alias: true, active: false, reads: false },
    ]);
  });

  test('a mailbox with no address sent lines up with nothing', async () => {
    answers['domains/firm1.test/mailboxes'] = { status: 200, body: { mailboxes: [null] } };
    rows = [row(1, 'box3@firm1.test')];
    const got = await domainView(db, 'firm1.test');
    expect(got.mailboxes).toEqual([expect.objectContaining({ address: '', yc: null })]);
    expect(got.missing).toEqual([{ id: 1, address: 'box3@firm1.test', alias: false, active: true, reads: true }]);
  });

  test('missing says whether it is read here: the poller\'s rule again', async () => {
    rows = [row(1, 'a@firm1.test'), row(2, 'b@firm1.test', { ingest_enabled: 0 }), row(3, 'c@firm1.test', { active: 0 })];
    expect((await domainView(db, 'firm1.test')).missing.map((r) => r.reads)).toEqual([true, false, false]);
  });

  test('the DNS checks: what fails, with what it said; unread = null and the lists stand', async () => {
    const at = 'domains/firm1.test/diagnostics';
    answers[at] = INVENTED.failing;
    expect((await domainView(db, 'firm1.test')).checks).toMatchObject({ ok: false, failing: [{ check: 'spf', value: 'record not found' }] });
    for (const bad of [{ status: 500, body: {} }, { status: 401, body: {} }, { status: 200, body: 'x' }, INVENTED.noChecks, INVENTED.emptyChecks, undefined]) {
      answers[at] = bad;
      const got = await domainView(db, 'firm1.test');
      expect(got.checks).toBeNull();
      expect(got.mailboxes).toHaveLength(4);
    }
  });

  test('our own database failing in the DNS read is not "could not be read there"', async () => {
    let n = 0;
    const flaky = { query: async (sql, p) => { if (/FROM credentials/.test(sql) && ++n === 3) throw new Error('the database went away'); return db.query(sql, p); } };
    await expect(domainView(flaky, 'firm1.test')).rejects.toThrow('the database went away');
  });

  test('either list failing fails the view: half a picture would call boxes missing', async () => {
    for (const which of ['mailboxes', 'aliases']) {
      answers = { ...CAPTURE, [`domains/firm1.test/${which}`]: { status: 500, body: { error: 'oops' } } };
      await expect(domainView(db, 'firm1.test')).rejects.toMatchObject({ status: 502, message: 'Migadu answered 500: oops.' });
    }
    expect(queries.filter(([sql]) => /FROM mailboxes/.test(sql))).toEqual([]);
  });
});

describe('the routes', () => {
  let server; let base;
  beforeAll(async () => {
    const app = express();
    app.use((req, res, next) => { req.db = db; next(); });
    app.use(router);
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise((r) => server.close(r)); });

  const PATHS = ['/api/mail-provider', '/api/mail-provider/domains/firm1.test'];
  const tok = (user, over = {}) => jwt.sign({ sub: String(user), username: `u${user}`, user_auth: 'authorized', roles: ['su'], aud: 'staff', ...over }, process.env.JWT_SECRET);
  async function call(path, headers = { Authorization: `Bearer ${tok(6)}` }) {
    const r = await realFetch(base + path, { headers });
    return { status: r.status, json: await r.json() };
  }

  test('a superuser reads both, with no step-up', async () => {
    const all = await call(PATHS[0]);
    expect(all.status).toBe(200);
    expect(Object.keys(all.json)).toEqual(['status', 'provider', 'domains']);
    const one = await call(PATHS[1]);
    expect(one.status).toBe(200);
    expect(Object.keys(one.json)).toEqual(['status', 'domain', 'checks', 'mailboxes', 'aliases', 'missing']);
    expect(JSON.stringify([all.json, one.json])).not.toContain('api-key-value');
  });

  test('no provider set up: provider null alone; its domains → 409', async () => {
    setting = undefined;
    expect(await call(PATHS[0])).toEqual({ status: 200, json: { status: 'success', provider: null } });
    expect(await call(PATHS[1])).toMatchObject({ status: 409, json: { message: expect.stringContaining('credential is chosen yet') } });
    expect(provider).toEqual([]);
  });

  test.each(PATHS)('%s: not a superuser (even when the token claims it) → 403; no session → 401; an API key → 403; under View-as → 403 in its own words', async (path) => {
    expect(await call(path, { Authorization: `Bearer ${tok(9)}` })).toMatchObject({ status: 403, json: { message: 'Superuser access required' } });
    expect((await call(path, {})).status).toBe(401);
    // By the gate, not by the superuser check that follows it.
    expect(await call(path, { 'x-api-key': process.env.INTERNAL_API_KEY })).toMatchObject({ status: 403, json: { message: 'Mailbox routes require a signed-in user' } });
    const viewing = tok(6, { view_as: true, view_as_mode: 'live', act: { sub: '7', username: 'root' } });
    expect(await call(path, { Authorization: `Bearer ${viewing}` })).toMatchObject({ status: 403, json: { code: 'not_as_someone_else', message: 'What exists at the mail provider is not shown while you are viewing as someone else. Sign in as yourself.' } });
    expect(provider).toEqual([]);
  });

  test('30 reads in five minutes per person, both routes together; then 429 and no provider call', async () => {
    users.push({ user: 5, roles: 'su', user_auth: 'authorized' });
    for (let i = 0; i < 30; i++) expect((await call(PATHS[i % 2])).status).toBe(200);
    provider.length = 0;
    for (const path of PATHS) expect(await call(path)).toMatchObject({ status: 429, json: { status: 'error', message: expect.stringContaining('Wait five minutes') } });
    expect(provider).toEqual([]);
    expect((await call(PATHS[0], { Authorization: `Bearer ${tok(5)}` })).status).toBe(200);
  });

  test.each([
    [401, 502, "Migadu did not accept YisraCase's credential. Check it in Connections."],
    [404, 404, 'Migadu has no domain firm1.test.'],
    [400, 502, 'Migadu answered 400: said.'],
    [503, 502, 'Migadu answered 503: said.'],
  ])('the provider\'s %i → %i, in words, with none of the rest of its answer', async (theirs, status, message) => {
    answers['domains/firm1.test/mailboxes'] = { status: theirs, body: { error: 'said', more: 'unsaid' } };
    expect(await call(PATHS[1])).toEqual({ status, json: { status: 'error', message } });
  });
  test('its 404 for the list of domains is a failure, not "no such page"', async () => {
    answers.domains = { status: 404, body: {} };
    expect(await call(PATHS[0])).toEqual({ status: 502, json: { status: 'error', message: 'Migadu answered 404.' } });
  });
  test('a credential not allowed for the provider\'s address → 409, and nothing is sent', async () => {
    allowed = ['https://elsewhere.test/*'];
    for (const path of PATHS) expect(await call(path)).toEqual({ status: 409, json: { status: 'error', message: "The chosen Migadu credential is missing or not allowed for Migadu's address. Check it in Connections." } });
    expect(provider).toEqual([]);
  });
  test('our own database failing inside a driver call is a 500, never blamed on the provider', async () => {
    broken = /FROM credentials/;
    for (const path of PATHS) expect(await call(path)).toEqual({ status: 500, json: { status: 'error', message: 'the database went away' } });
  });
  test('no answer at all, and an unreadable one → 502', async () => {
    delete answers.domains;
    expect(await call(PATHS[0])).toEqual({ status: 502, json: { status: 'error', message: 'Migadu could not be reached.' } });
    answers.domains = { status: 200, body: [] };
    expect((await call(PATHS[0])).status).toBe(502);
  });

  test(':domain that is not one → 400, nothing sent', async () => {
    for (const d of ['firm1', 'firm1..test', '..firm1.test', 'firm1.test%2Fmailboxes', 'firm1.test%2F%2E%2E', `${'a.'.repeat(126)}ab`, 'x%20y.test']) {
      expect([d, (await call(`/api/mail-provider/domains/${d}`)).status]).toEqual([d, 400]);
    }
    expect(provider).toEqual([]);
  });
});
