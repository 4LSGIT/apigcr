// tests/mailboxPassword.test.js
//
/**
 * A person's new password for a hosted mailbox: changeProviderPassword in
 * services/mailboxLoginService.js, POST /api/mailboxes/:id/provider-password,
 * the rule in public/js/mailboxPassword.js and the `provider_password` read.
 *
 * REAL: the service, the Migadu driver, mailboxService, dbLock, the route and
 * its auth. STUBBED: global.fetch (scripted, tests/helpers/scriptGuard.js),
 * imapTransport.listFolders, lib/alerting. The database is
 * tests/helpers/mailboxLoginWorld.js; the SQL's own meaning is
 * tests/mailboxPassword.mysql.test.js.
 *
 * After every test: no password in the console, an alert, an audit row, an
 * answer or an error, and no row changed. Mutation-checked by exit code.
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'b'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'mailbox-password-test-secret';
process.env.INTERNAL_API_KEY = 'yci_mailbox_password_internal';   // secret-scan: allow (a fake)
delete process.env.SU_STEPUP;

jest.mock('../services/mailbox/imapTransport', () => ({ ...jest.requireActual('../services/mailbox/imapTransport'), listFolders: jest.fn() }));
jest.mock('../lib/alerting', () => ({ alert: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const { alert } = require('../lib/alerting');
const { encrypt, decrypt } = require('../lib/credentialCrypto');
const { mintElevationToken } = require('../lib/auth.superuser');
const imap = require('../services/mailbox/imapTransport');
const router = require('../routes/api.mailboxes');
const { changeProviderPassword, adoptProviderLogin } = require('../services/mailboxLoginService');
const { listMailboxesFor } = require('../services/mailboxService');
const rule = require('../public/js/mailboxPassword');
const { makeWorld } = require('./helpers/mailboxLoginWorld');
const { scriptGuard } = require('./helpers/scriptGuard');

const OLD = 'old-stored-password-1';
const NEW = 'Correct-Horse-Battery-9';
const FAST = { pauseMs: 1, timeoutMs: 100 };
const ACTOR = { tool: 'mailboxes', userId: 5, username: 'mgr', route: '/x', method: 'POST', ip: '1.1.1.1', userAgent: 'jest' };
const BOX_URL = 'https://api.migadu.com/v1/domains/firm.test/mailboxes/shoshana';
const KEPT = 'The password was not changed.';
const UNKNOWN = 'The password may or may not have changed. Try signing in with the new one, then the old one.';

let W; let box; let sender; let said; let before;
const answer = (status, body = {}) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
const timeout = () => Object.assign(new Error('aborted'), { name: 'TimeoutError' });
const logins = (...list) => answer(200, { identities: list.map(([local_part, password_use]) => ({ local_part, password_use })) });
/** The provider's answers, in order; one call more or fewer fails the test. */
function script(...steps) {
  const guard = scriptGuard('provider', steps);
  global.fetch = jest.fn(async (url, o) => {
    if (!steps.length) guard.overrun(`${o && o.method} ${url}`);
    const s = steps.shift();
    if (s instanceof Error) throw s;
    return s;
  });
}
const sent = () => global.fetch.mock.calls.map(([url, o]) => [o.method, url, o.body === undefined ? null : JSON.parse(o.body)]);
const PUT = ['PUT', BOX_URL, { password: NEW }];
const LIST = ['GET', `${BOX_URL}/identities`, null];
const rows = () => JSON.stringify([W.T.mailboxes, W.T.email_credentials, W.T.app_settings, W.T.credentials, W.T.channel_grants]);

const change = (id = 1, password = NEW, opts = FAST) => changeProviderPassword(W.db, id, password, ACTOR, opts);
const failure = async (...a) => {
  const e = await change(...a).then(() => { throw new Error('it did not fail'); }, (err) => err);
  said.push(e.message, e.stack, JSON.stringify(e));
  return e;
};
const audits = () => W.T.admin_audit_log.map((a) => [a.user_id, a.status, a.details]);

beforeEach(() => {
  W = makeWorld();
  W.T.mailboxes.push({
    id: 1, address: 'Shoshana@firm.test', domain: 'firm.test', display_name: 'Shoshana', color: null, active: 1,
    imap_host: 'imap.migadu.com', imap_port: 993, imap_user: 'yc-shoshana@firm.test', imap_secret: encrypt(OLD),
    send_credential_id: 3, alias_of: null, alias_label: null, ingest_enabled: 1, ingest_folders: {}, ingest_state: null,
  });
  W.T.email_credentials.push({
    id: 3, email: 'shoshana@firm.test', provider: 'smtp', smtp_host: 'smtp.migadu.com', smtp_port: 465,
    smtp_user: 'yc-shoshana@firm.test', smtp_pass: encrypt(OLD), bulk_ok: 0, events_driver: null, driver_config: null,
  });
  W.T.app_settings.push({ value: '7' });
  W.T.credentials.push({
    id: 7, name: 'mail host', type: 'basic', config: JSON.stringify({ username: 'admin@firm.test', password: 'api-key' }),
    allowed_urls: JSON.stringify(['https://api.migadu.com/*']),
  });
  W.T.channel_grants.push({ user: 9, channel_type: 'mailbox', channel_id: 1, can_read: 1, can_send: 1, can_manage: 0 });
  box = () => W.T.mailboxes[0];
  sender = () => W.T.email_credentials[0];
  said = [];
  before = null;
  script();
  imap.listFolders.mockReset().mockResolvedValue({ folders: [] });
  alert.mockReset().mockResolvedValue(undefined);
  for (const k of ['log', 'info', 'warn', 'error']) jest.spyOn(console, k).mockImplementation((...a) => { said.push(a.map((x) => (x instanceof Error ? x.stack : String(x))).join(' ')); });
  router._resetPasswordRateLimit();
});

afterEach(() => {
  const all = [...said, JSON.stringify(alert.mock.calls.map(([, o]) => o)), JSON.stringify(W.T.admin_audit_log)].join('\n');
  expect(all).not.toContain(NEW);
  expect(all).not.toContain(OLD);
  expect(all).not.toContain('ENCv1');
  expect(W.events.filter((e) => /^UPDATE|COMMIT/.test(e))).toEqual([]);
  if (before) expect(rows()).toBe(before);
  expect(W.locks.size).toBe(0);
  for (const c of W.conns) expect(c.released + c.destroyed).toBe(1);
  jest.restoreAllMocks();
});

describe('the rule', () => {
  test.each([
    ['8 characters', 'a'.repeat(8)], ['12 characters', 'a'.repeat(12)], ['128 characters', 'a'.repeat(128)], ['a space inside', 'one two three four'], ['punctuation and letters of any script', 'pässwörd-£"\'<&\\'],
  ])('%s: fine', (_, p) => { expect(rule.problem(p)).toBeNull(); });
  test.each([
    ['7 characters', 'a'.repeat(7)], ['129 characters', 'a'.repeat(129)], ['a leading space', ' aaaaaaaaaaaaa'], ['a trailing space', 'aaaaaaaaaaaaa '],
    ['a trailing no-break space', 'aaaaaaaaaaaaa\u00a0'], ['a tab', 'aaaaaaa\taaaaaaa'], ['a line break', 'aaaaaaa\naaaaaaa'], ['a NUL', 'aaaaaaa\0aaaaaaa'],
    ['DEL', 'aaaaaaa\u007faaaaaaa'], ['a C1 control', 'aaaaaaa\u0085aaaaaaa'], ['empty', ''],
    ['an array', ['Correct-Horse-Battery-9']], ['an array of twelve', new Array(12).fill('a')], ['a number', 123456789012], ['null', null], ['nothing', undefined], ['an object', { length: 20 }],
  ])('%s: refused with the one message', (_, p) => {
    expect(rule.problem(p)).toBe('The password must be 8 to 128 characters (12 or more is safer), with no space at the start or the end and no control characters.');
  });
  test('the service holds to it before any SQL', async () => {
    W.before = () => { throw new Error('no SQL expected'); };
    for (const p of ['short', [NEW], 5, null, ` ${NEW}`]) {
      expect(await failure(1, p)).toMatchObject({ status: 400, message: rule.RULE });
    }
    expect(W.conns).toHaveLength(0);
  });
});

describe('the change', () => {
  test('list, ONE put, ONE sign-in as the mailbox with the new password, the audit row; nothing else written', async () => {
    before = rows();
    script(logins(['yc-shoshana', 'custom'], ['phone', 'mailbox']), answer(200));
    const out = await change();
    said.push(JSON.stringify(out));
    expect(sent()).toEqual([LIST, PUT]);
    expect(out).toEqual({ status: 'success', message: 'The password of Shoshana@firm.test was changed. Mail apps will ask for the new one. YisraCase is not affected.' });
    expect(imap.listFolders).toHaveBeenCalledTimes(1);
    const [row] = imap.listFolders.mock.calls[0];
    expect(row).toMatchObject({ id: 1, imap_host: 'imap.migadu.com', imap_port: 993, imap_user: 'shoshana@firm.test' });
    expect(decrypt(row.imap_secret)).toBe(NEW);
    expect(W.T.admin_audit_log).toEqual([{
      tool: 'mailboxes', user_id: 5, username: 'mgr', route: '/x', method: 'POST', status: 'success',
      details: { action: 'mailbox_provider_password', mailbox_id: 1, address: 'Shoshana@firm.test', outcome: 'success' },
    }]);
    expect(alert).not.toHaveBeenCalled();
  });
  test('a sign-in that fails once and then works is a proof', async () => {
    script(logins(), answer(200));
    imap.listFolders.mockRejectedValueOnce(new Error('not yet'));
    await expect(change()).resolves.toMatchObject({ status: 'success' });
    expect(sent().filter(([m]) => m === 'PUT')).toHaveLength(1);
  });
  test('a failed audit insert does not fail what is done', async () => {
    W.before = (sql) => { if (/admin_audit_log/.test(sql)) throw new Error('audit down'); };
    script(logins(), answer(200));
    await expect(change()).resolves.toMatchObject({ status: 'success' });
    expect(said.join()).toMatch(/audit log failed/);
  });
});

/**
 * A 409 of a guard, for both audiences: a superuser reads the row's address and
 * the login, anyone else its kind and number, with no address anywhere.
 * `list` = the provider's answer when it is asked.
 */
async function guarded(row, more, list) {
  before = rows();
  const text = (who) => `The password was not changed. YisraCase signs in with this mailbox's password for ${who} and would stop working there. `
    + 'Give YisraCase its own login first: a superuser does that in Admin → Mailboxes (senders: Connections → Email Senders).';
  for (const [opts, who] of [[FAST, row], [{ ...FAST, su: true }, row + more]]) {
    script(...(list ? [list] : []));
    const e = await failure(1, NEW, opts);
    expect(e).toMatchObject({ status: 409, message: text(who) });
    if (!opts.su) expect(e.message).not.toContain('@');
    expect(sent()).toEqual(list ? [LIST] : []);
  }
  expect(audits()).toEqual([]);
  expect(alert).not.toHaveBeenCalled();
}

describe('refused before the provider is asked', () => {
  const refused = async (status, message, id = 1) => {
    before = rows();
    expect(await failure(id)).toMatchObject({ status, message: expect.stringMatching(message) });
    expect(sent()).toEqual([]);
    expect(audits()).toEqual([]);
    expect(imap.listFolders).not.toHaveBeenCalled();
  };
  test('no such mailbox', () => refused(404, /not found/, 99));
  test('a send-as address', async () => { box().alias_of = 8; await refused(409, /send-as address has no password/); });
  test('a host no driver serves', async () => { box().imap_host = 'imap.gmail.com'; await refused(409, /cannot change a password at this mailbox's mail host/); });
  test.each([[undefined], [''], [null]])('no provider credential chosen (%s)', async (value) => {
    W.T.app_settings.length = 0;
    if (value !== undefined) W.T.app_settings.push({ value });
    await refused(409, /^No Migadu credential is chosen yet/);
  });
  test('the credential is gone', async () => { W.T.credentials.length = 0; await refused(409, /credential is missing or not allowed/); });
  test('an address the provider cannot hold', async () => { box().address = 'sho shana@firm.test'; await refused(409, /cannot change the password of/); });

  test('GUARD 1: YisraCase reads this mailbox with the mailbox\'s own login, in any case', async () => {
    box().imap_user = 'SHOSHANA@Firm.test';
    W.before = (sql) => { if (/imap_host IN|smtp_host =/.test(sql)) throw new Error('not needed'); };
    await guarded('mailbox #1', ' (Shoshana@firm.test)');
  });
  test('GUARD 2: another mailbox signs in as this address', async () => {
    W.T.mailboxes.push({ ...box(), id: 8, address: 'office@firm.test', imap_user: 'Shoshana@firm.test' });
    await guarded('mailbox #8', ' (office@firm.test)');
  });
  test('GUARD 3: a sender signs in as this address', async () => {
    W.T.email_credentials.push({ ...sender(), id: 20, email: 'news@firm.test', smtp_user: 'Shoshana@firm.test' });
    await guarded('sender #20', ' (news@firm.test)');
  });
  test('not a user of it: an alias row\'s copy, the same name at another host', async () => {
    W.T.mailboxes.push({ ...box(), id: 8, alias_of: 1, imap_user: 'shoshana@firm.test' }, { ...box(), id: 9, imap_host: 'imap.other.test', imap_user: 'shoshana@firm.test' });
    W.T.email_credentials.push({ ...sender(), id: 20, smtp_host: 'smtp.other.test', smtp_user: 'shoshana@firm.test' });
    script(logins(), answer(200));
    await expect(change()).resolves.toMatchObject({ status: 'success' });
  });
});

describe('refused after asking which logins use the mailbox\'s password: NO put', () => {
  const refused = async (step, status, message) => {
    before = rows();
    script(step);
    expect(await failure()).toMatchObject({ status, message: expect.stringMatching(message) });
    expect(sent()).toEqual([LIST]);
    expect(audits()).toEqual([]);
    expect(alert).not.toHaveBeenCalled();
  };
  test('GUARD 4: a mailbox reads with an extra login on the mailbox\'s password', async () => {
    await guarded('mailbox #1', ' (Shoshana@firm.test), through the extra login yc-shoshana@firm.test,', logins(['yc-shoshana', 'mailbox']));
  });
  test('GUARD 4: a sender does, and it is not the first login listed', async () => {
    sender().smtp_user = 'Send@firm.test';
    await guarded('sender #3', ' (shoshana@firm.test), through the extra login send@firm.test,', logins(['phone', 'mailbox'], ['yc-shoshana', 'custom'], ['send', 'mailbox']));
  });
  test.each([[undefined], ['shared']])('GUARD 4: a login whose password_use is %j counts as on the mailbox\'s password', async (use) => {
    await guarded('mailbox #1', ' (Shoshana@firm.test), through the extra login yc-shoshana@firm.test,', logins(['yc-shoshana', use]));
  });
  test('the list cannot be read: refused, never taken as "none"', () => refused(answer(200, {}), 502, /^Migadu could not do this now \(an answer YisraCase could not read\)\. The password was not changed\.$/));
  test.each([
    [401, 502, /did not accept YisraCase's credential\. The password was not changed\. Check it/], [404, 409, /Migadu has no mailbox Shoshana@firm\.test/],
    [500, 502, /could not do this now \(500\)\. The password was not changed\.$/], [429, 502, /could not do this now \(429\)/],
  ])('the provider answers %i', (status, ours, message) => refused(answer(status, { error: 'x' }), ours, message));
  test('no answer', () => refused(timeout(), 502, /^Migadu did not answer\. The password was not changed\.$/));
  test('our own database fails: a plain 500 that says nothing changed', async () => {
    W.before = (sql) => { if (/smtp_host =/.test(sql)) throw new Error('raw detail'); };
    const e = await failure();
    expect(e).toMatchObject({ status: 500, message: `Something went wrong. ${KEPT}` });
    expect(sent()).toEqual([]);
  });
});

describe('the change itself is refused: nothing changed, no sign-in, no audit row, no alert', () => {
  test.each([
    [400, 400, `The mail host refused that password. ${KEPT} Try a longer or less common one.`], [404, 409, 'Migadu has no mailbox Shoshana@firm.test.'],
    [401, 502, `Migadu did not accept YisraCase's credential. ${KEPT} Check it in Connections.`], [429, 502, `Migadu could not do this now (429). ${KEPT}`],
  ])('%i', async (status, ours, message) => {
    before = rows();
    script(logins(), answer(status, { error: `bad request ${NEW}` }));
    expect(await failure()).toMatchObject({ status: ours, message });
    expect(sent()).toEqual([LIST, PUT]);
    expect(imap.listFolders).not.toHaveBeenCalled();
    expect(audits()).toEqual([]);
    expect(alert).not.toHaveBeenCalled();
  });
});

describe('the outcome cannot be told: 502, audited unknown, ONE warning, never a second put', () => {
  const unknown = async (code, signIns) => {
    before = rows();
    expect(await failure()).toMatchObject({ status: 502, message: UNKNOWN });
    expect(sent()).toEqual([LIST, PUT]);
    expect(imap.listFolders).toHaveBeenCalledTimes(signIns);
    expect(audits()).toEqual([[5, 'unknown', { action: 'mailbox_provider_password', mailbox_id: 1, address: 'Shoshana@firm.test', outcome: 'unknown' }]]);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][1]).toMatchObject({
      source: 'app', kind: 'mailbox_password', group_key: 'app:mailbox_password:1', severity: 'warning', ref_table: 'mailboxes', ref_id: 1,
      message: expect.stringMatching(/Mailbox 1 \(Shoshana@firm\.test\).*could not confirm it at Migadu/), context: { mailbox_id: 1, code },
    });
  };
  test('a 5xx', async () => { script(logins(), answer(503, { error: NEW })); await unknown('PROVIDER_FAILED', 0); });
  test('no answer in time', async () => { script(logins(), timeout()); await unknown('PROVIDER_UNREACHABLE', 0); });
  test('accepted, but the new password does not sign in', async () => {
    script(logins(), answer(200));
    imap.listFolders.mockImplementation(async () => { throw Object.assign(new Error(`no: ${NEW}`), { code: 'EAUTH' }); });
    await unknown('sign-in: EAUTH', 2);
  });
  test('accepted, but the sign-in never answers', async () => {
    script(logins(), answer(200));
    imap.listFolders.mockImplementation(() => new Promise(() => {}));
    await unknown('sign-in: ETIMEDOUT', 2);
  });
  test('the alert and the audit row failing change nothing for the person', async () => {
    script(logins(), answer(503));
    alert.mockRejectedValue(new Error('down'));
    W.before = (sql) => { if (/admin_audit_log/.test(sql)) throw new Error('down'); };
    expect(await failure()).toMatchObject({ status: 502, message: UNKNOWN });
  });
});

describe('one at a time per mailbox, with YisraCase\'s own login', () => {
  /** The first change is held at its first provider call. */
  const held = () => {
    let go;
    const gate = new Promise((r) => { go = r; });
    const steps = [logins(), answer(200)];
    const guard = scriptGuard('provider', steps);
    global.fetch = jest.fn(async (url) => { if (!steps.length) guard.overrun(url); const s = steps.shift(); await gate; return s; });
    return go;
  };
  test('a second change, or a press for a new login, is a 409 while one runs; both share one lock', async () => {
    const go = held();
    const first = change();
    for (let i = 0; i < 100 && !W.locks.size; i++) await new Promise((r) => setTimeout(r, 1));
    expect([...W.locks.keys()]).toEqual([expect.stringContaining('mailbox-login:1')]);
    expect(await failure()).toMatchObject({ status: 409, message: 'Another change to this mailbox is in progress. Try again in a minute.' });
    await expect(adoptProviderLogin(W.db, 1, ACTOR, FAST)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/login is being changed right now/) });
    go();
    await expect(first).resolves.toMatchObject({ status: 'success' });
  });
});

describe('POST /api/mailboxes/:id/provider-password', () => {
  let server; let base;
  beforeAll(async () => {
    const app = express();
    app.use(express.json({ strict: false }));
    app.use((req, res, next) => { req.db = W.db; next(); });
    app.use(router);
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise((r) => server.close(r)); });
  const realFetch = global.fetch;
  const tok = (user, roles = []) => jwt.sign({ sub: String(user), username: `u${user}`, user_auth: 'authorized', roles, aud: 'staff' }, process.env.JWT_SECRET);
  async function call(id, { user = 5, t, elev, key, body = { password: NEW } } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (key) headers['x-api-key'] = key;
    else if (t !== null) headers.Authorization = `Bearer ${t || tok(user, user === 6 ? ['su'] : [])}`;
    if (elev) headers['X-SU-Elevation'] = elev;
    const r = await realFetch(`${base}/api/mailboxes/${id}/provider-password`, { method: 'POST', headers, body: JSON.stringify(body) });
    const text = await r.text();
    said.push(text);
    return { status: r.status, json: JSON.parse(text) };
  }

  test('a manager, with no elevation: done, audited as them', async () => {
    script(logins(), answer(200));
    expect(await call(1)).toEqual({ status: 200, json: { status: 'success', message: expect.stringMatching(/^The password of Shoshana@firm\.test was changed/) } });
    expect(sent()).toEqual([LIST, PUT]);
    expect(W.T.admin_audit_log.map((a) => [a.tool, a.user_id, a.username, a.route, a.status])).toEqual([['mailboxes', '5', 'u5', '/api/mailboxes/1/provider-password', 'success']]);
  });
  test('a superuser: 401 elevation_required without elevation, nothing sent; with it, done', async () => {
    expect(await call(1, { user: 6 })).toMatchObject({ status: 401, json: { code: 'elevation_required' } });
    expect(await call(1, { user: 6, elev: mintElevationToken(5) })).toMatchObject({ status: 401 });
    expect(sent()).toEqual([]);
    script(logins(), answer(200));
    expect((await call(1, { user: 6, elev: mintElevationToken(6) })).status).toBe(200);
  });
  test('a guard\'s 409 names no address and no login to a manager; a superuser reads both', async () => {
    script(logins(['yc-shoshana', 'mailbox']));
    const r = await call(1);
    expect(r).toMatchObject({ status: 409, json: { message: expect.stringContaining('for mailbox #1 and would stop') } });
    expect(JSON.stringify(r.json)).not.toContain('@');
    script(logins(['yc-shoshana', 'mailbox']));
    expect(await call(1, { user: 6, elev: mintElevationToken(6) })).toMatchObject({ status: 409, json: { message: expect.stringContaining('mailbox #1 (Shoshana@firm.test), through the extra login yc-shoshana@firm.test,') } });
  });
  test('View-as is refused in every form, before the count and the provider; nothing is audited', async () => {
    const as = (extra) => jwt.sign({ sub: '5', username: 'u5', user_auth: 'authorized', roles: [], aud: 'staff', view_as: true, ...extra }, process.env.JWT_SECRET);
    const live = as({ view_as_mode: 'live', act: { sub: '6', username: 'root' } });
    for (let i = 0; i < 6; i++) {
      expect(await call(1, { t: live, elev: mintElevationToken(6) })).toEqual({ status: 403, json: {
        status: 'error', code: 'not_as_someone_else', message: "A mailbox's login or password cannot be changed while you are viewing as someone else. Sign in as yourself.",
      } });
    }
    for (const extra of [{ view_as_mode: 'readonly', act: { sub: '6', username: 'root' } }, { view_as_mode: 'live' }, {}]) expect((await call(1, { t: as(extra) })).status).toBe(403);
    expect(sent()).toEqual([]);
    expect(audits()).toEqual([]);
    script(logins(), answer(200));
    expect((await call(1)).status).toBe(200);      // the manager's own tries are all left
  });
  test('no session 401, an API key 403, no grant 404, read and send only 403 — even with a token that claims su', async () => {
    expect((await call(1, { t: null })).status).toBe(401);
    expect((await call(1, { key: process.env.INTERNAL_API_KEY })).status).toBe(403);
    expect((await call(1, { user: 9 })).status).toBe(403);
    expect((await call(1, { t: tok(9, ['su']), elev: mintElevationToken(9) })).status).toBe(403);
    W.T.channel_grants = W.T.channel_grants.filter((g) => g.user !== 9);
    expect((await call(1, { user: 9 })).status).toBe(404);
    // A manager of box 1 is nobody on box 2.
    W.T.mailboxes.push({ ...box(), id: 2, address: 'b@firm.test' });
    expect((await call(2)).status).toBe(404);
    expect((await call('abc')).status).toBe(400);
    expect(sent()).toEqual([]);
  });
  test('the body is exactly {password}: anything else is a 400, and costs no attempt', async () => {
    for (const body of [{}, [], [NEW], NEW, 5, { password: NEW, x: 1 }, { password: NEW, username: 'a' }, { Password: NEW }, { pass: NEW }]) {
      expect(await call(1, { body })).toMatchObject({ status: 400, json: { message: 'this call takes exactly one field: password' } });
    }
    script(logins(), answer(200));
    expect((await call(1)).status).toBe(200);
  });
  test.each([[['x']], [[NEW]], [123456789012], [null], [{ a: 1 }], ['short']])('password %j → 400 with the rule', async (password) => {
    expect(await call(1, { body: { password } })).toEqual({ status: 400, json: { status: 'error', message: rule.RULE } });
    expect(sent()).toEqual([]);
  });
  test('the sixth attempt in 15 minutes is a 429; another person, and another mailbox, have their own count', async () => {
    W.T.mailboxes.push({ ...box(), id: 2, address: 'b@firm.test' });
    W.T.channel_grants.push({ user: 5, channel_type: 'mailbox', channel_id: 2, can_read: 1, can_send: 0, can_manage: 1 });
    const bad = { body: { password: 'short' } };
    for (let i = 0; i < 5; i++) expect((await call(1, bad)).status).toBe(400);
    expect(await call(1)).toEqual({ status: 429, json: { status: 'error', message: 'Too many password changes on this mailbox. Wait 15 minutes and try again.' } });
    expect(sent()).toEqual([]);
    expect((await call(2, bad)).status).toBe(400);
    expect((await call(1, { ...bad, user: 6, elev: mintElevationToken(6) })).status).toBe(400);
    const now = Date.now();
    jest.spyOn(Date, 'now').mockReturnValue(now + 14 * 60 * 1000);
    expect((await call(1, bad)).status).toBe(429);
    Date.now.mockReturnValue(now + 15 * 60 * 1000 + 1000);
    expect((await call(1, bad)).status).toBe(400);
  });
  test('the provider\'s own 401 is not the caller\'s 401; the unknown outcome is a 502 that says so', async () => {
    script(answer(401));
    expect((await call(1)).status).toBe(502);
    script(logins(), answer(500));
    expect(await call(1)).toEqual({ status: 502, json: { status: 'error', message: UNKNOWN } });
  });
});

describe('who is offered it: provider_password in GET /api/mailboxes', () => {
  const HOSTED = { imap_host: 'imap.migadu.com', imap_user: 'yc-a@firm.test', alias_of: null };
  const PUBLIC = { address: 'a@firm.test', domain: 'firm.test', display_name: 'A', color: null, active: 1, grant_count: 4 };
  const db = (user, list) => ({
    query: async (sql) => {
      if (/^SELECT [\w, ]+ FROM users/.test(sql)) return [[user]];
      if (/^\s*SELECT[\s\S]*FROM (mailboxes|channel_grants)/.test(sql)) return [list.map((r) => ({ ...r }))];
      throw new Error(`unexpected SQL ${sql}`);
    },
  });
  const STAFF = { user_auth: 'authorized', roles: '' };
  const MANAGER = { can_read: 1, can_send: 0, can_manage: 1 };
  const LEAK = /imap|migadu|yc-a@|alias/i;

  test.each([['staff', STAFF], ['an attorney (role read)', { user_auth: 'authorized', roles: 'attorney' }]])('%s: the boolean alone, on boxes they manage; never a host, a login or an alias link', async (_, user) => {
    const { su, mailboxes } = await listMailboxesFor(db(user, [
      { id: 1, ...PUBLIC, ...HOSTED, ...MANAGER }, { id: 2, ...PUBLIC, ...HOSTED, imap_user: 'A@firm.test', ...MANAGER }, { id: 3, ...PUBLIC, ...HOSTED, alias_of: 1, ...MANAGER },
      { id: 4, ...PUBLIC, ...HOSTED, imap_host: 'imap.gmail.com', ...MANAGER }, { id: 5, ...PUBLIC, ...HOSTED, can_read: 1, can_send: 1, can_manage: 0 },
    ]), 5);
    expect(su).toBe(false);
    expect(mailboxes.map((m) => [m.id, m.provider_password, m.grant_count])).toEqual([[1, true, 4], [2, false, 4], [3, false, 4], [4, false, 4], [5, undefined, undefined]]);
    expect(Object.keys(mailboxes[0]).sort()).toEqual(['access', 'active', 'address', 'color', 'display_name', 'domain', 'grant_count', 'id', 'provider_password', 'sender']);
    expect(Object.keys(mailboxes[4]).sort()).toEqual(['access', 'active', 'address', 'color', 'display_name', 'domain', 'id']);
    expect(JSON.stringify(mailboxes)).not.toMatch(LEAK);
  });
  test('a superuser: the same name beside provider_login', async () => {
    const { mailboxes } = await listMailboxesFor(db({ user_auth: 'authorized', roles: 'su' }, [
      { id: 1, ...PUBLIC, ...HOSTED }, { id: 2, ...PUBLIC, ...HOSTED, imap_user: 'a@firm.test' }, { id: 3, ...PUBLIC, ...HOSTED, alias_of: 1 },
    ]), 6);
    expect(mailboxes.map((m) => [m.provider_password, m.provider_login])).toEqual([
      [true, { provider: 'Migadu', own_login: true }], [false, { provider: 'Migadu', own_login: false }], [false, null],
    ]);
  });
});
