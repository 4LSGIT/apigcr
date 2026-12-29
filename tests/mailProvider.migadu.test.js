// tests/mailProvider.migadu.test.js
//
/**
 * services/mailProvider — the REAL driver over a fake db (setting + credential
 * row) and a fake global.fetch. No network. Run: npx jest tests/mailProvider.migadu.test.js
 *
 * Mutation-checked by exit code (list in the slice's report).
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'b'.repeat(64);

const { driverForMailbox, loginState, DRIVERS } = require('../services/mailProvider');
const driver = require('../services/mailProvider/migaduDriver');

const API = 'https://api.migadu.com/v1/';
const PW = 'PwPwPwPwPwPwPwPwPwPwPwPwPwPwPwPwPwPwPwPw';   // 40 chars, a fake
const BOX = { domain: 'firm.test', local: 'shoshana' };
const BOX_URL = `${API}domains/firm.test/mailboxes/shoshana`;
const LOGIN = { ...BOX, loginLocal: 'yc-shoshana' };
const LOGIN_URL = `${BOX_URL}/identities/yc-shoshana`;
const RIGHTS = {
  password_use: 'custom', password: PW, may_send: true, may_receive: false,
  may_access_imap: true, may_access_pop3: false, may_access_managesieve: false,
};

let setting; let cred;
const db = {
  query: jest.fn(async (sql) => {
    if (/FROM app_settings/.test(sql)) return [setting === undefined ? [] : [{ value: setting }]];
    if (/FROM credentials/.test(sql)) return [cred ? [cred] : []];
    throw new Error(`unexpected SQL: ${sql}`);
  }),
};

const { scriptGuard } = require('./helpers/scriptGuard');
const answer = (status, body) => ({ ok: status >= 200 && status < 300, status, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)) });
const timeout = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
/** Answer the calls in order; a function throws/returns, an Error rejects. */
function script(...steps) {
  const guard = scriptGuard('fetch script', steps);
  global.fetch = jest.fn(async (url, o) => {
    if (!steps.length) guard.overrun(`${o && o.method} ${url}`);
    const s = steps.shift();
    if (s instanceof Error) throw s;
    return s;
  });
}
const sent = () => global.fetch.mock.calls.map(([url, o]) => [o.method, url, o.body === undefined ? null : JSON.parse(o.body)]);

let logs;
beforeEach(() => {
  setting = '7';
  cred = {
    id: 7, type: 'basic', name: 'mail host', config: JSON.stringify({ username: 'admin@firm.test', password: 'api-key' }),
    allowed_urls: JSON.stringify(['https://api.migadu.com/*']),
  };
  db.query.mockClear();
  logs = [];
  for (const k of ['log', 'warn', 'error', 'info']) jest.spyOn(console, k).mockImplementation((...a) => { logs.push(a.map(String).join(' ')); });
});
afterEach(() => { expect(logs.join('\n')).not.toContain(PW); jest.restoreAllMocks(); });

describe('which driver serves a box', () => {
  test('by its IMAP host, case-insensitively; any other host has none', () => {
    expect(driverForMailbox({ imap_host: 'IMAP.Migadu.com' })).toBe(driver);
    for (const h of ['imap.gmail.com', 'migadu.com', 'imap.migadu.com.evil.test', '', null]) {
      expect(driverForMailbox({ imap_host: h })).toBeNull();
    }
    expect(DRIVERS).toEqual([driver]);
  });
  test('loginState: null for an alias and an undriven host; own_login = the login is not the address, ignoring case', () => {
    const row = { address: 'a@firm.test', imap_host: 'imap.migadu.com', imap_user: 'A@Firm.test', alias_of: null };
    expect(loginState(row)).toEqual({ provider: 'Migadu', own_login: false });
    expect(loginState({ ...row, imap_user: 'yc-a@firm.test' })).toEqual({ provider: 'Migadu', own_login: true });
    expect(loginState({ ...row, alias_of: 3 })).toBeNull();
    expect(loginState({ ...row, imap_host: 'imap.gmail.com' })).toBeNull();
  });
});

describe('requests', () => {
  test('getMailbox: GET with the Basic header, no redirect; its logins come back lowercased', async () => {
    script(answer(200, { address: 'x', identities: [{ local_part: 'YC', address: 'YC@firm.test' }, { nope: 1 }] }));
    await expect(driver.getMailbox(db, BOX)).resolves.toEqual({ address: 'shoshana@firm.test', logins: [{ address: 'yc@firm.test', local: 'yc' }], receiving: null, forwards: null });
    expect(sent()).toEqual([['GET', BOX_URL, null]]);
    const o = global.fetch.mock.calls[0][1];
    expect(o.headers.Authorization).toBe(`Basic ${Buffer.from('admin@firm.test:api-key').toString('base64')}`);
    expect(o.redirect).toBe('error');
    expect(o.signal).toBeInstanceOf(AbortSignal);
  });

  test('ensureLogin creates a login that is not there', async () => {
    script(answer(404, { error: 'no such identity' }), answer(200, { address: 'yc-shoshana@firm.test' }));
    await expect(driver.ensureLogin(db, { ...LOGIN, name: 'Shoshana', password: PW })).resolves.toEqual({ address: 'yc-shoshana@firm.test' });
    expect(sent()).toEqual([
      ['GET', LOGIN_URL, null],
      ['POST', `${BOX_URL}/identities`, { local_part: 'yc-shoshana', name: 'Shoshana', ...RIGHTS }],
    ]);
  });

  test('ensureLogin refuses one that is there: its password is never set', async () => {
    script(answer(200, {}));
    await expect(driver.ensureLogin(db, { ...LOGIN, name: 'S', password: PW })).rejects.toMatchObject({ code: 'PROVIDER_LOGIN_EXISTS', provider: true, ambiguous: false });
    expect(sent()).toEqual([['GET', LOGIN_URL, null]]);
  });

  test('a create that timed out is looked for, then its password SET: never a second POST', async () => {
    script(answer(404, {}), timeout(), answer(200, {}), answer(200, {}));
    await expect(driver.ensureLogin(db, { ...LOGIN, name: 'S', password: PW })).resolves.toEqual({ address: 'yc-shoshana@firm.test' });
    expect(sent().map(([m]) => m)).toEqual(['GET', 'POST', 'GET', 'PUT']);
    expect(sent()[3]).toEqual(['PUT', LOGIN_URL, RIGHTS]);
  });

  test('a create that timed out and did not land is a typed, ambiguous error', async () => {
    script(answer(404, {}), timeout(), answer(404, {}));
    await expect(driver.ensureLogin(db, { ...LOGIN, name: 'S', password: PW })).rejects.toMatchObject({ code: 'PROVIDER_UNREACHABLE', provider: true, ambiguous: true });
    expect(sent().map(([m]) => m)).toEqual(['GET', 'POST', 'GET']);
  });

  test('a read that got no answer changed nothing: NOT ambiguous, and nothing else is sent', async () => {
    for (const bad of [timeout(), answer(503, {})]) {
      script(bad);
      await expect(driver.ensureLogin(db, { ...LOGIN, name: 'S', password: PW })).rejects.toMatchObject({ provider: true, ambiguous: false });
      expect(sent().map(([m]) => m)).toEqual(['GET']);
    }
  });

  test('a create that timed out and cannot be looked for stays ambiguous', async () => {
    script(answer(404, {}), timeout(), timeout());
    await expect(driver.ensureLogin(db, { ...LOGIN, name: 'S', password: PW })).rejects.toMatchObject({ code: 'PROVIDER_UNREACHABLE', ambiguous: true });
    expect(sent().map(([m]) => m)).toEqual(['GET', 'POST', 'GET']);
  });

  test('its password that timed out is ambiguous, and the login is there', async () => {
    script(answer(404, {}), timeout(), answer(200, {}), timeout());
    await expect(driver.ensureLogin(db, { ...LOGIN, name: 'S', password: PW })).rejects.toMatchObject({ ambiguous: true, created: true });
  });

  test('a refused create is not looked for again', async () => {
    script(answer(404, {}), answer(400, { error: 'bad request' }));
    await expect(driver.ensureLogin(db, { ...LOGIN, name: 'S', password: PW })).rejects.toMatchObject({ code: 'PROVIDER_REFUSED', ambiguous: false });
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  test('a password that failed to set after a create that landed says the login was created', async () => {
    script(answer(404, {}), timeout(), answer(200, {}), answer(400, { error: 'bad request' }));
    await expect(driver.ensureLogin(db, { ...LOGIN, name: 'S', password: PW })).rejects.toMatchObject({ created: true });
  });

  test('removeLogin deletes the identity; already gone is not an error', async () => {
    script(answer(200, {}));
    await expect(driver.removeLogin(db, LOGIN)).resolves.toEqual({ removed: true });
    expect(sent()).toEqual([['DELETE', LOGIN_URL, null]]);
    script(answer(404, { error: 'no such identity' }));
    await expect(driver.removeLogin(db, LOGIN)).resolves.toEqual({ removed: false });
  });
});

describe('refusals', () => {
  test('no credential chosen: refused by name, nothing sent, no fallback id', async () => {
    script();
    for (const v of [undefined, null, '', '  ']) {
      setting = v;
      await expect(driver.getMailbox(db, BOX)).rejects.toMatchObject({ code: 'PROVIDER_CREDENTIAL_MISSING', message: expect.stringContaining('mail_provider_credential_id') });
    }
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('a credential that is gone, or not allowed for the provider: typed error, NOTHING sent', async () => {
    script();
    cred = null;
    await expect(driver.getMailbox(db, BOX)).rejects.toMatchObject({ code: 'PROVIDER_NOT_AUTHORIZED' });
    cred = { id: 7, type: 'basic', name: 'x', config: JSON.stringify({ username: 'u', password: 'p' }), allowed_urls: JSON.stringify(['https://other.test/*']) };
    await expect(driver.ensureLogin(db, { ...LOGIN, name: 'S', password: PW })).rejects.toMatchObject({ code: 'PROVIDER_NOT_AUTHORIZED' });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('a credential marked system only still serves the driver, and stays held to its allowed addresses', async () => {
    cred = { ...cred, system_only: 1 };
    script(answer(200, { address: 'x', identities: [] }));
    await expect(driver.getMailbox(db, BOX)).resolves.toEqual({ address: 'shoshana@firm.test', logins: [], receiving: null, forwards: null });
    expect(global.fetch.mock.calls[0][1].headers.Authorization).toMatch(/^Basic /);
    // the loader refuses the same row to a caller that does not say it is the integration
    const ci = require('../lib/credentialInjection');
    expect(await ci.buildHeadersForCredential(db, 7, BOX_URL)).toEqual({});
    script();
    cred = { ...cred, allowed_urls: JSON.stringify(['https://other.test/*']) };
    await expect(driver.getMailbox(db, BOX)).rejects.toMatchObject({ code: 'PROVIDER_NOT_AUTHORIZED' });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test.each([
    [400, 'PROVIDER_REFUSED', false], [401, 'PROVIDER_UNAUTHORIZED', false], [404, 'PROVIDER_NOT_FOUND', false], [503, 'PROVIDER_FAILED', true],
  ])('%i → %s, carrying the status and the error string only', async (status, code, ambiguous) => {
    // a 5xx on the create may have landed, so the driver looks for the login: it is not there
    script(answer(404, {}), answer(status, { error: `said ${PW}`, echo: PW, detail: 'not quoted' }), ...(ambiguous ? [answer(404, {})] : []));
    const err = await driver.ensureLogin(db, { ...LOGIN, name: 'S', password: PW }).catch((e) => e);
    expect(err).toMatchObject({ code, httpStatus: status, ambiguous, provider: true, message: `Migadu answered ${status}: said [REDACTED]` });
    expect(err.status).toBeUndefined();                       // a route must not answer with the provider's 401
    expect(JSON.stringify({ ...err, m: err.message, s: err.stack })).not.toContain(PW);
  });

  test('an answer that is not JSON is not quoted', async () => {
    script(answer(502, `<html>${PW}</html>`));
    await expect(driver.getMailbox(db, BOX)).rejects.toMatchObject({ message: 'Migadu answered 502' });
    script(answer(200, '<html>'));
    await expect(driver.getMailbox(db, BOX)).rejects.toMatchObject({ code: 'PROVIDER_FAILED' });
  });
});

describe('addresses', () => {
  const HOSTILE = ['..', '.', '', '../x', 'a/b', 'a%2fb', 'a?b', 'a#b', 'a b', 'a..b', '.a', 'a.', 'A', 'é', 'x'.repeat(65), null, ['a'], 5];

  test('a hostile name in any place is refused before anything is sent', async () => {
    script();
    for (const bad of HOSTILE) {
      for (const at of [{ ...LOGIN, local: bad }, { ...LOGIN, loginLocal: bad }]) {
        await expect(driver.removeLogin(db, at)).rejects.toMatchObject({ code: 'PROVIDER_BAD_ADDRESS' });
        await expect(driver.ensureLogin(db, { ...at, name: 'S', password: PW })).rejects.toMatchObject({ code: 'PROVIDER_BAD_ADDRESS' });
      }
      await expect(driver.getMailbox(db, { ...BOX, local: bad })).rejects.toMatchObject({ code: 'PROVIDER_BAD_ADDRESS' });
    }
    for (const bad of ['..', 'nodot', 'a..b', '-a.test', 'a.test/x', 'a.test?x', '', null, ['a.test']]) {
      await expect(driver.getMailbox(db, { ...BOX, domain: bad })).rejects.toMatchObject({ code: 'PROVIDER_BAD_ADDRESS' });
    }
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('a name that is allowed is still encoded', async () => {
    script(answer(200, {}));
    await driver.getMailbox(db, { ...BOX, local: 'a+b' });
    expect(sent()[0][1]).toBe(`${API}domains/firm.test/mailboxes/a%2Bb`);
  });

  test('no call can ask for an address containing "activate"', async () => {
    script();
    for (const at of [{ ...LOGIN, local: 'activate' }, { ...LOGIN, loginLocal: 'activate' }, { ...LOGIN, domain: 'activate.test' }]) {
      await expect(driver.getMailbox(db, at.loginLocal === 'activate' ? { ...at, local: 'reactivated' } : at)).rejects.toMatchObject({ code: 'PROVIDER_BAD_ADDRESS' });
      await expect(driver.ensureLogin(db, { ...at, name: 'S', password: PW })).rejects.toMatchObject({ code: 'PROVIDER_BAD_ADDRESS' });
      await expect(driver.removeLogin(db, at)).rejects.toMatchObject({ code: 'PROVIDER_BAD_ADDRESS' });
    }
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('the login name: yc-<mailbox>, cut to what an address may hold', async () => {
    expect(driver.loginLocalFor('shoshana')).toBe('yc-shoshana');
    const long = driver.loginLocalFor('x'.repeat(64));
    expect(long).toHaveLength(64);
    expect(driver.loginLocalFor(`${'x'.repeat(60)}.yz`)).toBe(`yc-${'x'.repeat(60)}`);   // never ends on a dot
    expect(driver.loginLocalFor('shoshana', 'a1b2')).toBe('yc-shoshana-a1b2');
    expect(driver.loginLocalFor('x'.repeat(64), 'a1b2')).toBe(`yc-${'x'.repeat(56)}-a1b2`);   // the tail is never what is cut
    script(answer(404, {}), answer(200, {}));
    await expect(driver.ensureLogin(db, { ...LOGIN, loginLocal: long, name: 'S', password: PW })).resolves.toEqual({ address: `${long}@firm.test` });
  });
});

describe('creating a mailbox', () => {
  const NEW = { ...BOX, name: 'Shoshana R', password: PW };
  const LIST_URL = `${API}domains/firm.test/mailboxes`;
  test('one POST on the domain\'s mailboxes, three fields and no other, whatever is passed in; only the address comes back', async () => {
    script(answer(200, { address: 'shoshana@firm.test', local_part: 'shoshana', password_recovery_email: 'x@y.test', is_active: true }));
    await expect(driver.createMailbox(db, {
      ...NEW, password_method: 'invitation', forwarding_to: 'a@b.test', is_internal: true, password_recovery_email: 'x@y.test', may_send: false, loginLocal: 'yc', local_part: 'z',
    })).resolves.toEqual({ address: 'shoshana@firm.test' });
    expect(sent()).toEqual([['POST', LIST_URL, { name: 'Shoshana R', local_part: 'shoshana', password: PW }]]);
    expect(global.fetch.mock.calls[0][1].redirect).toBe('error');
  });
  test('a 200 whose body was lost, or is not JSON, still happened', async () => {
    script({ ok: true, status: 200, text: async () => { throw new Error('cut'); } });
    await expect(driver.createMailbox(db, NEW)).resolves.toEqual({ address: 'shoshana@firm.test' });
    script(answer(200, '<html>'));
    await expect(driver.createMailbox(db, NEW)).resolves.toEqual({ address: 'shoshana@firm.test' });
  });
  test('no password: refused before anything is sent', async () => {
    script();
    for (const password of ['', undefined, null, [PW], 5]) await expect(driver.createMailbox(db, { ...NEW, password })).rejects.toThrow(TypeError);
    expect(global.fetch).not.toHaveBeenCalled();
  });
  test.each([[400, 'PROVIDER_REFUSED', false], [401, 'PROVIDER_UNAUTHORIZED', false], [404, 'PROVIDER_NOT_FOUND', false], [500, 'PROVIDER_FAILED', true], [503, 'PROVIDER_FAILED', true]])(
    '%i → %s, sent once, the password in no error', async (status, code, ambiguous) => {
      script(answer(status, { error: `bad ${PW}`, echo: PW }));
      const err = await driver.createMailbox(db, NEW).catch((e) => e);
      expect(err).toMatchObject({ code, httpStatus: status, ambiguous, provider: true, message: `Migadu answered ${status}: bad [REDACTED]` });
      expect(JSON.stringify({ ...err, s: err.stack })).not.toContain(PW);
    });
  test('no answer in time, or the connection lost: ambiguous, never sent again', async () => {
    for (const bad of [timeout(), new TypeError(`fetch failed ${PW}`)]) {
      script(bad);
      const err = await driver.createMailbox(db, NEW).catch((e) => e);
      expect(err).toMatchObject({ code: 'PROVIDER_UNREACHABLE', ambiguous: true });
      expect(err.message + err.stack).not.toContain(PW);
      expect(sent().map(([m]) => m)).toEqual(['POST']);
    }
  });
  test('a hostile domain or name, or one that spells "activate", is refused before anything is sent', async () => {
    script();
    for (const at of [{ local: '..' }, { local: 'a/b' }, { local: 'A' }, { local: ['a'] }, { local: '' }, { local: 'activate' }, { domain: 'nodot' }, { domain: '..' }, { domain: 'a.test/x' }, { domain: 'activate.test' }]) {
      await expect(driver.createMailbox(db, { ...NEW, ...at })).rejects.toMatchObject({ code: 'PROVIDER_BAD_ADDRESS', ambiguous: false });
    }
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

// The record is the one the API documentation shows for a mailbox (read 2026-12-29), its address changed.
const RECORD = {
  address: 'shoshana@firm.test', delegations: [], domain_name: 'firm.test', identities: [], forwardings: [], local_part: 'shoshana',
  may_access_imap: true, may_access_managesieve: false, may_access_pop3: true, may_receive: true, may_send: true, is_internal: false, name: 'Mailbox Name', is_active: true,
};
describe('may mail arrive', () => {
  const put = (receive) => ['PUT', BOX_URL, { may_receive: receive }];
  const GET = ['GET', BOX_URL, null];
  test.each([[false], [true]])('to %s: one PUT of that one field, whatever is passed in, then a read that says so', async (receive) => {
    script(answer(200, RECORD), answer(200, { ...RECORD, may_receive: receive }));
    await expect(driver.setMailboxReceiving(db, { ...BOX, receive, may_send: false, is_internal: true, is_active: false, password: PW, name: 'x' })).resolves.toBeUndefined();
    expect(sent()).toEqual([put(receive), GET]);
  });
  test.each([[false], [true]])('to %s, and the read still says the other: a failure that says so, whatever the PUT answered', async (receive) => {
    script(answer(200, { ...RECORD, may_receive: receive }), answer(200, { ...RECORD, may_receive: !receive }));
    await expect(driver.setMailboxReceiving(db, { ...BOX, receive })).rejects.toMatchObject({
      code: 'PROVIDER_NOT_APPLIED', provider: true, ambiguous: false, message: `Migadu took the change and still says the mailbox ${receive ? 'does not receive' : 'receives'} mail`,
    });
  });
  test('it took the change, and the read fails or does not say: ambiguous', async () => {
    for (const read of [timeout(), answer(500, {}), answer(200, '<html>'), answer(200, {}), answer(200, { ...RECORD, may_receive: 'false' }), answer(200, { ...RECORD, may_receive: null })]) {
      script(answer(200, RECORD), read);
      await expect(driver.setMailboxReceiving(db, { ...BOX, receive: false })).rejects.toMatchObject({ code: 'PROVIDER_FAILED', ambiguous: true });
      expect(global.fetch).toHaveBeenCalledTimes(2);
    }
  });
  test('no answer to the PUT: the read decides, and it is never sent again', async () => {
    script(timeout(), answer(200, { ...RECORD, may_receive: false }));
    await expect(driver.setMailboxReceiving(db, { ...BOX, receive: false })).resolves.toBeUndefined();
    script(timeout(), answer(200, RECORD));
    await expect(driver.setMailboxReceiving(db, { ...BOX, receive: false })).rejects.toMatchObject({ code: 'PROVIDER_UNREACHABLE', ambiguous: true });
    expect(sent()).toEqual([put(false), GET]);
  });
  test.each([[400, 'PROVIDER_REFUSED'], [401, 'PROVIDER_UNAUTHORIZED'], [404, 'PROVIDER_NOT_FOUND']])('refused with %i: %s, and nothing more is asked', async (status, code) => {
    script(answer(status, { error: 'no' }));
    await expect(driver.setMailboxReceiving(db, { ...BOX, receive: false })).rejects.toMatchObject({ code, ambiguous: false });
    expect(sent()).toEqual([put(false)]);
  });
  test('anything but true or false, and a hostile name: refused before anything is sent', async () => {
    script();
    for (const receive of [undefined, null, 0, 'false', [false]]) await expect(driver.setMailboxReceiving(db, { ...BOX, receive })).rejects.toThrow(TypeError);
    for (const at of [{ local: '..' }, { local: 'a/b' }, { local: 'activate' }, { domain: 'nodot' }]) await expect(driver.setMailboxReceiving(db, { ...BOX, ...at, receive: false })).rejects.toMatchObject({ code: 'PROVIDER_BAD_ADDRESS' });
    expect(global.fetch).not.toHaveBeenCalled();
  });
  test('getMailbox says it as the provider does; anything but true or false is null, never a guess', async () => {
    for (const [said, receiving] of [[true, true], [false, false], ['true', null], [0, null], [null, null], [undefined, null]]) {
      script(answer(200, { ...RECORD, may_receive: said }));
      expect((await driver.getMailbox(db, BOX)).receiving).toBe(receiving);
    }
  });
  test('getMailbox gives its forwards as the list does; a record without the list is null, not "none"', async () => {
    script(answer(200, { ...RECORD, forwardings: [{ address: 'Out@else.test', is_active: true, blocked_at: null, confirmed_at: '2026-01-01' }, { address: 'b@else.test', blocked_at: 'x' }, 5] }));
    expect((await driver.getMailbox(db, BOX)).forwards).toEqual([
      { address: 'out@else.test', state: 'confirmed', askedAt: null }, { address: 'b@else.test', state: 'blocked', askedAt: null }, { address: '', state: 'waiting', askedAt: null }]);
    for (const [said, want] of [[[], []], [undefined, null], [{}, null]]) {
      script(answer(200, { ...RECORD, forwardings: said }));
      expect((await driver.getMailbox(db, BOX)).forwards).toEqual(want);
    }
  });
});

describe('the mailbox\'s own password', () => {
  test('setMailboxPassword: one PUT on the mailbox, the body the password and nothing else, whatever is passed in', async () => {
    script(answer(200, { address: 'shoshana@firm.test' }));
    await driver.setMailboxPassword(db, { ...BOX, password: PW, may_send: false, is_active: false, name: 'x', loginLocal: 'yc' });
    expect(sent()).toEqual([['PUT', BOX_URL, { password: PW }]]);
  });
  test('a 200 whose body was lost still happened', async () => {
    script({ ok: true, status: 200, text: async () => { throw new Error('cut'); } });
    await expect(driver.setMailboxPassword(db, { ...BOX, password: PW })).resolves.toBeUndefined();
  });
  test('no password: refused before anything is sent', async () => {
    script();
    for (const password of ['', undefined, null, [PW], 5]) await expect(driver.setMailboxPassword(db, { ...BOX, password })).rejects.toThrow(TypeError);
    expect(global.fetch).not.toHaveBeenCalled();
  });
  test.each([[400, 'PROVIDER_REFUSED', false], [404, 'PROVIDER_NOT_FOUND', false], [500, 'PROVIDER_FAILED', true]])('%i → %s, sent once, the password in no error', async (status, code, ambiguous) => {
    script(answer(status, { error: `bad ${PW}` }));
    const err = await driver.setMailboxPassword(db, { ...BOX, password: PW }).catch((e) => e);
    expect(err).toMatchObject({ code, httpStatus: status, ambiguous });
    expect(err.message + err.stack).not.toContain(PW);
  });
  test('no answer: ambiguous, never sent again', async () => {
    script(timeout());
    await expect(driver.setMailboxPassword(db, { ...BOX, password: PW })).rejects.toMatchObject({ code: 'PROVIDER_UNREACHABLE', ambiguous: true });
  });

  test('listLogins: which ones sign in with the mailbox\'s password; one that does not say, or says something new, counts', async () => {
    script(answer(200, { identities: [
      { local_part: 'YC', password_use: 'custom' }, { local_part: 'Send', password_use: 'mailbox' }, { local_part: 'none', password_use: 'none' },
      { local_part: 'old' }, { local_part: 'new', password_use: 'shared' }, { local_part: 'nul', password_use: null },
    ] }));
    await expect(driver.listLogins(db, BOX)).resolves.toEqual([
      { address: 'yc@firm.test', usesMailboxPassword: false }, { address: 'send@firm.test', usesMailboxPassword: true },
      { address: 'none@firm.test', usesMailboxPassword: false }, { address: 'old@firm.test', usesMailboxPassword: true },
      { address: 'new@firm.test', usesMailboxPassword: true }, { address: 'nul@firm.test', usesMailboxPassword: true },
    ]);
    expect(sent()).toEqual([['GET', `${BOX_URL}/identities`, null]]);
  });
  test('an answer without a readable list is an error, never "none"', async () => {
    for (const bad of [{}, { identities: null }, [], '<html>', { identities: [{ address: 'x@firm.test' }] }, { identities: [null] }]) {
      script(answer(200, bad));
      await expect(driver.listLogins(db, BOX)).rejects.toMatchObject({ code: 'PROVIDER_FAILED', ambiguous: false });
    }
  });
  test('a hostile name is refused by both before anything is sent', async () => {
    script();
    for (const at of [{ ...BOX, local: '..' }, { ...BOX, local: 'a/b' }, { ...BOX, local: 'activate' }, { ...BOX, domain: 'nodot' }]) {
      await expect(driver.setMailboxPassword(db, { ...at, password: PW })).rejects.toMatchObject({ code: 'PROVIDER_BAD_ADDRESS' });
      await expect(driver.listLogins(db, at)).rejects.toMatchObject({ code: 'PROVIDER_BAD_ADDRESS' });
    }
    expect(global.fetch).not.toHaveBeenCalled();
  });
  test('canHold: the shape of an address, with nothing asked; a new row\'s host and port', () => {
    script();
    expect(driver.canHold(BOX)).toBe(true);
    for (const at of [{ ...BOX, local: '..' }, { ...BOX, local: 'a/b' }, { ...BOX, local: '%41' }, { ...BOX, local: 'a'.repeat(300) }, { ...BOX, local: '' }, { ...BOX, local: 'activate' },
      { ...BOX, domain: 'nodot' }, { ...BOX, domain: '..' }, { ...BOX, domain: 'a/b.test' }, { ...BOX, domain: `${'a.'.repeat(200)}test` }, {}, undefined]) expect(driver.canHold(at)).toBe(false);
    expect([global.fetch.mock.calls.length, db.query.mock.calls.length]).toEqual([0, 0]);
    expect([driver.imapHosts[0], driver.imapPort]).toEqual(['imap.migadu.com', 993]);
  });
  test('the driver can do these things and no others: nothing deletes a mailbox', () => {
    expect(Object.keys(driver).filter((k) => typeof driver[k] === 'function').sort())
      .toEqual(['canHold', 'createMailbox', 'domainChecks', 'ensureLogin', 'getMailbox', 'listAliases', 'listDomains', 'listLogins', 'listMailboxes', 'loginLocalFor', 'removeLogin', 'setMailboxPassword', 'setMailboxReceiving']);
    const src = require('fs').readFileSync(require.resolve('../services/mailProvider/migaduDriver'), 'utf8');
    expect([...src.matchAll(/call\(db, '(\w+)', ([^,)]+)/g)].map((m) => `${m[1]} ${m[2]}`).sort()).toEqual([
      'DELETE loginPath({ domain', 'GET [...domainPath(domain', 'GET [...mailboxPath({ domain', 'GET mailboxPath({ domain', 'GET path', 'GET path', 'POST at.slice(0', 'POST path.slice(0', 'PUT mailboxPath({ domain', 'PUT mailboxPath({ domain', 'PUT path',
    ]);
  });
});
