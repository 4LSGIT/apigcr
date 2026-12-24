// tests/mailboxLogin.test.js
//
/**
 * YisraCase's own login on a mailbox: services/mailboxLoginService.js and
 * POST /api/mailboxes/:id/provider-login.
 *
 * REAL: the service, mailboxService, emailCredentialRules, withTransaction,
 * dbLock, credentialCrypto, the route and its auth. STUBBED at the module
 * boundary: the provider driver, imapTransport.listFolders, nodemailer,
 * lib/alerting. The database is tests/helpers/mailboxLoginWorld.js; the SQL's
 * own meaning is tests/mailboxLogin.mysql.test.js.
 *
 * After every test: no password, stored or generated, in the console, an
 * alert, an audit row or an HTTP answer. Mutation-checked by exit code.
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'b'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'mailbox-login-test-secret';
process.env.INTERNAL_API_KEY = 'yci_mailbox_login_internal';

const mockDriver = {
  name: 'fake', label: 'MailHost', imapHosts: ['imap.host.test'],
  smtp: { host: 'smtp.host.test', port: 465, secure: true },
  loginLocalFor: (l, tail) => `yc-${l}${tail ? `-${tail}` : ''}`, getMailbox: jest.fn(), ensureLogin: jest.fn(), removeLogin: jest.fn(),
};
// Every write at the provider goes through mockWrite first. It notes one aimed at a
// login a row signs in with AT THAT MOMENT, a password set on a login that is there,
// and a removal of a login whose name is not YisraCase's. afterEach fails on any.
const mockWrite = jest.fn();
const mockGuarded = {
  ...mockDriver,
  getMailbox: (...a) => mockDriver.getMailbox(...a),
  ensureLogin: (db, a) => { mockWrite('set', a); return mockDriver.ensureLogin(db, a); },
  removeLogin: (db, a) => { mockWrite('remove', a); return mockDriver.removeLogin(db, a); },
};
jest.mock('../services/mailProvider', () => ({
  driverForMailbox: (row) => (row && mockDriver.imapHosts.includes(String(row.imap_host).toLowerCase()) ? mockGuarded : null),
  loginState: (row) => (row.alias_of == null ? { provider: 'MailHost', own_login: row.imap_user !== row.address } : null),
}));
jest.mock('../services/mailbox/imapTransport', () => ({ ...jest.requireActual('../services/mailbox/imapTransport'), listFolders: jest.fn() }));
jest.mock('nodemailer', () => ({ ...jest.requireActual('nodemailer'), createTransport: jest.fn() }));
jest.mock('../lib/alerting', () => ({ alert: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const { alert } = require('../lib/alerting');
const { encrypt, decrypt } = require('../lib/credentialCrypto');
const { mintElevationToken } = require('../lib/auth.superuser');
const imap = require('../services/mailbox/imapTransport');
const { adoptProviderLogin, writeLogin, isGeneratedLogin } = require('../services/mailboxLoginService');
const { makeWorld } = require('./helpers/mailboxLoginWorld');

const OLD = 'old-mailbox-password-1';
const FAST = { pauseMs: 1, timeoutMs: 200, retireDelayMs: 0 };
const ACTOR = { userId: 6, username: 'fred', route: '/x', method: 'POST', ip: '1.1.1.1', userAgent: 'jest' };

let W; let box; let sender; let logs; let atProvider; let smtp; let answers; let badWrites;
const generated = () => mockDriver.ensureLogin.mock.calls.map(([, a]) => a.password);
const adopt = (...a) => adoptProviderLogin(W.db, a.length ? a[0] : 1, ACTOR, a[1] || FAST);
const provErr = (code, over = {}) => Object.assign(new Error(over.message || `MailHost answered: ${code}`), { code, provider: true, ambiguous: false, ...over });
const stored = () => ({ user: box().imap_user, secret: decrypt(box().imap_secret), smtp: sender() && sender().smtp_user, pass: sender() && decrypt(sender().smtp_pass) });
const UNTOUCHED = { user: 'shoshana@firm.test', secret: OLD, smtp: 'shoshana@firm.test', pass: OLD };

beforeEach(() => {
  W = makeWorld();
  W.T.mailboxes.push({
    id: 1, address: 'shoshana@firm.test', domain: 'firm.test', display_name: 'Shoshana', color: null,
    imap_host: 'imap.host.test', imap_port: 993, imap_user: 'shoshana@firm.test', imap_secret: encrypt(OLD),
    send_credential_id: 3, alias_of: null, alias_label: null, ingest_enabled: 1, ingest_folders: { INBOX: { emit_to_rules: true } },
    ingest_state: null, active: 1, emit_source_name: null, emit_id_kind: null,
  });
  W.T.email_credentials.push({
    id: 3, email: 'Shoshana@firm.test', provider: 'smtp', smtp_host: 'smtp.host.test', smtp_port: 465, smtp_user: 'shoshana@firm.test',
    smtp_pass: encrypt(OLD), bulk_ok: 0, events_driver: null, driver_config: null,
  });
  box = () => W.T.mailboxes.find((m) => m.id === 1);
  sender = () => W.T.email_credentials.find((c) => c.id === 3);
  atProvider = [];
  badWrites = [];
  mockWrite.mockReset().mockImplementation((what, { loginLocal, domain }) => {
    const login = `${loginLocal}@${domain}`;
    if (W.T.mailboxes.some((m) => m.alias_of == null && m.imap_user.toLowerCase() === login)
      || W.T.email_credentials.some((c) => c.smtp_user.toLowerCase() === login)) badWrites.push(`${what} ${login}: in use`);
    if (what === 'set' && atProvider.includes(loginLocal)) badWrites.push(`set ${login}: exists`);
    if (what === 'remove' && !/^yc-shoshana(-[a-z0-9]{4})?$/.test(loginLocal)) badWrites.push(`remove ${login}: not ours`);
  });
  mockDriver.getMailbox.mockReset().mockImplementation(async (_, { local, domain }) => {
    W.events.push('getMailbox');
    return { address: `${local}@${domain}`, logins: atProvider.map((l) => ({ address: `${l}@${domain}`, local: l })) };
  });
  mockDriver.ensureLogin.mockReset().mockImplementation(async (_, { loginLocal, domain }) => {
    W.events.push('ensureLogin');
    atProvider.push(loginLocal);
    return { address: `${loginLocal}@${domain}` };
  });
  mockDriver.removeLogin.mockReset().mockImplementation(async (_, { loginLocal }) => { W.events.push(`remove ${loginLocal}`); atProvider = atProvider.filter((l) => l !== loginLocal); return { removed: true }; });
  imap.listFolders.mockReset().mockImplementation(async () => { W.events.push('imap'); return { folders: [] }; });
  smtp = { verify: jest.fn(async () => { W.events.push('smtp'); return true; }), close: jest.fn() };
  nodemailer.createTransport.mockReset().mockReturnValue(smtp);
  alert.mockReset().mockImplementation(async () => { W.events.push('alert'); });
  logs = []; answers = [];
  for (const k of ['log', 'info', 'warn', 'error']) jest.spyOn(console, k).mockImplementation((...a) => { logs.push(a.map((x) => (x instanceof Error ? x.stack : String(x))).join(' ')); });
});

afterEach(() => {
  const said = [logs.join('\n'), JSON.stringify(alert.mock.calls.map(([, o]) => o)), JSON.stringify(W.T.admin_audit_log), answers.join('\n')].join('\n');
  for (const secret of [OLD, ...generated()]) expect(said).not.toContain(secret);
  expect(said).not.toContain('ENCv1');
  expect(badWrites).toEqual([]);
  // The lock is given back and its connection is not leaked, whatever happened.
  expect(W.locks.size).toBe(0);
  for (const c of W.conns) expect(c.released + c.destroyed).toBe(1);
  jest.restoreAllMocks();
});

const removed = () => mockDriver.removeLogin.mock.calls.map(([, a]) => a.loginLocal);
const alerts = () => alert.mock.calls.map(([, o]) => [o.severity, o.title]);
/** The error of a press that must fail. */
const failure = async (...a) => adopt(...a).then(() => { throw new Error('it did not fail'); }, (e) => e);
const NOT_CHANGED = 'The mailbox settings were not changed.';
const LEFT = 'The login yc-shoshana@firm.test, made for this, may still be at MailHost.';
/** The mailbox and its sender sign in with an extra login, `yc`, as mailbox 7 does. */
function ownLogin() {
  box().imap_user = 'YC@firm.test';
  sender().smtp_user = 'yc@firm.test';
  atProvider = ['yc'];
}

describe('the act', () => {
  test('provider → IMAP → SMTP → one transaction → audit; both rows hold the same new password', async () => {
    const out = await adopt();
    expect(W.events).toEqual(['getMailbox', 'ensureLogin', 'imap', 'smtp', 'UPDATE mailboxes', 'UPDATE email_credentials', 'COMMIT', 'audit']);
    const [, asked] = mockDriver.ensureLogin.mock.calls[0];
    expect(asked).toEqual({ domain: 'firm.test', local: 'shoshana', loginLocal: 'yc-shoshana', name: 'Shoshana', password: expect.stringMatching(/^[A-Za-z0-9]{40}$/) });
    expect(stored()).toEqual({ user: 'yc-shoshana@firm.test', secret: asked.password, smtp: 'yc-shoshana@firm.test', pass: asked.password });
    expect(out.login).toEqual({ imap_user: 'yc-shoshana@firm.test', sender: 'repointed' });
    expect(out.mailbox).toMatchObject({ id: 1, imap_user: 'yc-shoshana@firm.test', has_secret: true, provider_login: { own_login: true } });
    expect(out.mailbox).not.toHaveProperty('imap_secret');
    expect(alert).not.toHaveBeenCalled();
  });

  test('what is tested is the new login: ciphertext to the IMAP transport, the driver\'s host to SMTP', async () => {
    await adopt();
    const pw = generated()[0];
    const [row] = imap.listFolders.mock.calls[0];
    expect(row).toMatchObject({ id: 1, imap_host: 'imap.host.test', imap_port: 993, imap_user: 'yc-shoshana@firm.test', imap_secret: expect.stringMatching(/^ENCv1:/) });
    expect(decrypt(row.imap_secret)).toBe(pw);
    expect(nodemailer.createTransport.mock.calls[0][0]).toMatchObject({
      host: 'smtp.host.test', port: 465, secure: true, auth: { user: 'yc-shoshana@firm.test', pass: pw },
      connectionTimeout: 200, greetingTimeout: 200, socketTimeout: 200,
    });
    expect(smtp.close).toHaveBeenCalled();
  });

  test('pressed again: another login with another password, the first removed; then the plain name is free again', async () => {
    await adopt();
    const second = (await adopt()).login.imap_user;
    expect(second).toMatch(/^yc-shoshana-[a-z0-9]{4}@firm\.test$/);
    expect(new Set(generated()).size).toBe(2);
    expect(stored()).toMatchObject({ user: second, smtp: second, secret: generated()[1] });
    expect(removed()).toEqual(['yc-shoshana']);
    expect((await adopt()).login.imap_user).toBe('yc-shoshana@firm.test');
    expect(atProvider).toEqual(['yc-shoshana']);
  });

  test('the audit row names who, the mailbox and the logins, and nothing else', async () => {
    await adopt();
    expect(W.T.admin_audit_log).toEqual([{
      tool: 'mailboxes', user_id: 6, username: 'fred', route: '/x', method: 'POST', status: 'success',
      details: {
        action: 'mailbox_provider_login', mailbox_id: 1, address: 'shoshana@firm.test', sender_id: 3,
        imap_user: { from: 'shoshana@firm.test', to: 'yc-shoshana@firm.test' }, smtp_user: { from: 'shoshana@firm.test', to: 'yc-shoshana@firm.test' },
        old_logins: { remove_if_unused: [], left: [] },
      },
    }]);
  });

  test('no display name: the login is named after the address', async () => {
    box().display_name = null;
    await adopt();
    expect(mockDriver.ensureLogin.mock.calls[0][1].name).toBe('shoshana@firm.test');
  });

  test('a failed audit insert does not fail what is already done', async () => {
    W.before = (sql) => { if (/admin_audit_log/.test(sql)) throw new Error('audit down'); };
    await expect(adopt()).resolves.toMatchObject({ login: { sender: 'repointed' } });
    expect(logs.join()).toMatch(/audit log failed/);
  });
});

describe('who may have one', () => {
  const refused = async (status, message, id = 1) => {
    await expect(adopt(id)).rejects.toMatchObject({ status, message: expect.stringMatching(message) });
    expect(mockDriver.ensureLogin).not.toHaveBeenCalled();
    expect(W.events).not.toContain('UPDATE mailboxes');
  };
  test('no such mailbox', () => refused(404, /not found/, 99));
  test('a send-as address', async () => { box().alias_of = 8; await refused(400, /send-as address/); });
  test('a host no driver serves', async () => { box().imap_host = 'imap.gmail.com'; await refused(400, /mail host/); });
  test.each(['shoshana', 'a@b@firm.test', '@firm.test', 'shoshana@'])('an address that does not split: %s', async (address) => {
    box().address = address;
    await refused(400, /not an address/);
    expect(mockDriver.getMailbox).not.toHaveBeenCalled();
  });
  test.each([
    ['PROVIDER_CREDENTIAL_MISSING', 409, /No MailHost credential is chosen/],
    ['PROVIDER_NOT_AUTHORIZED', 409, /missing or not allowed/],
    ['PROVIDER_BAD_ADDRESS', 400, /not an address/],
    ['PROVIDER_NOT_FOUND', 409, /MailHost has no mailbox shoshana@firm.test/],
    ['PROVIDER_UNAUTHORIZED', 502, /did not accept YisraCase's credential/],
    ['PROVIDER_UNREACHABLE', 502, /did not answer\. The mailbox settings were not changed\.$/],
    ['PROVIDER_FAILED', 502, /refused to set up/],
  ])('the provider says %s → %i', async (code, status, message) => {
    mockDriver.getMailbox.mockRejectedValue(provErr(code));
    await refused(status, message);
  });
  test('an id that is not one: refused before any SQL', async () => {
    W.before = () => { throw new Error('no SQL expected'); };
    for (const id of [[1], { id: 1 }, null, undefined, true, '1 OR 1', '0', -1, 1.5, '']) {
      await expect(adopt(id)).rejects.toMatchObject({ status: 400 });
    }
    expect(W.conns).toHaveLength(0);
  });
});

describe('which logins are YisraCase\'s to remove', () => {
  const real = jest.requireActual('../services/mailProvider/migaduDriver');
  test.each([
    ['yc-fred', true], ['yc-fred-a1b2', true],
    ['yc', false], ['yc-send', false], ['office', false], ['fred', false], ['yc-fred-toolong', false], ['yc-frederick', false],
    ['yc-fred-', false], ['yc-fred-a1b', false], ['yc-fred-a1b23', false], ['yc-fred-a1b2-a1b2', false], ['x-yc-fred', false], ['xyc-fred-a1b2', false],
    // Four characters, but a word or a year a person would type, never a tail this code makes.
    ['yc-fred-send', false], ['yc-fred-2026', false],
  ])('%s on the mailbox fred: %s', (name, ours) => { expect(isGeneratedLogin(real, 'fred', name)).toBe(ours); });
  test('a mailbox name that was cut to fit is recognised too', () => {
    const long = 'x'.repeat(64);
    for (const tail of [null, 'a1b2']) expect(isGeneratedLogin(real, long, real.loginLocalFor(long, tail))).toBe(true);
    expect(isGeneratedLogin(real, long, `yc-${'x'.repeat(50)}-a1b2`)).toBe(false);
  });
});

describe('which login', () => {
  const named = () => mockDriver.ensureLogin.mock.calls.map(([, a]) => a.loginLocal);
  const TAILED = expect.stringMatching(/^yc-shoshana-[a-z][0-9][a-z][0-9]$/);
  const opaque = () => provErr('PROVIDER_REFUSED', { httpStatus: 400, message: 'MailHost answered 400: bad request' });

  test('every name it makes is one it knows as its own', async () => {
    atProvider = ['yc-shoshana'];
    for (let i = 0; i < 20; i++) await adopt();
    for (const l of named()) expect(isGeneratedLogin(mockDriver, 'shoshana', l)).toBe(true);
  });
  test('the plain name is there, used by no row: another name, the plain one never written to, then removed as a leftover', async () => {
    atProvider = ['yc-shoshana'];
    const { login } = await adopt();
    expect(login).toEqual({ imap_user: expect.stringMatching(/^yc-shoshana-/), sender: 'repointed' });
    expect(mockWrite.mock.calls.map(([what, a]) => [what, a.loginLocal])).toEqual([['set', TAILED], ['remove', 'yc-shoshana']]);
  });
  test('an alias row holding an old copy of the plain name does not count as use', async () => {
    W.T.mailboxes.push({ ...box(), id: 2, address: 'rena@firm.test', alias_of: 1, imap_user: 'yc-shoshana@firm.test', send_credential_id: null, ingest_enabled: 0 });
    await adopt();
    expect(named()).toEqual(['yc-shoshana']);
  });
  test.each([
    ['this mailbox', () => { box().imap_user = 'YC-Shoshana@firm.test'; }],
    ['this mailbox\'s sender', () => { sender().smtp_user = 'YC-Shoshana@firm.test'; }],
    ['another mailbox', () => { W.T.mailboxes.push({ ...box(), id: 2, address: 'b@firm.test', imap_user: 'yc-shoshana@firm.test', send_credential_id: null }); }],
    ['another sender', () => { W.T.email_credentials.push({ ...sender(), id: 4, email: 'b@firm.test', smtp_user: 'yc-shoshana@firm.test' }); }],
  ])('%s signs in with the plain name, though the provider does not list it: a new name', async (_, use) => {
    use();
    await adopt();
    expect(named()).toEqual([TAILED]);
  });
  test('a random name that is taken is rolled again; after six tries it gives up, nothing asked of the provider', async () => {
    const list = (some) => mockDriver.getMailbox.mockImplementation(async () => ({ logins: { some, filter: () => [] } }));
    let looked = 0;
    list(() => { looked++; return looked < 4; });
    await adopt();
    expect([looked, named()]).toEqual([4, [TAILED]]);
    mockWrite.mockClear();
    looked = 0;
    list(() => { looked++; return true; });
    expect(await failure()).toMatchObject({ status: 409, message: `YisraCase found no free name for a new login on shoshana@firm.test. ${NOT_CHANGED}` });
    expect(looked).toBe(6);
    expect(mockWrite).not.toHaveBeenCalled();
  });

  test.each([['an opaque 400', opaque], ['"it exists"', () => provErr('PROVIDER_LOGIN_EXISTS')]])('the plain name is refused (%s): one other name, and it is the one checked and stored', async (_, err) => {
    mockDriver.ensureLogin.mockRejectedValueOnce(err());
    const { login } = await adopt();
    expect(named()).toEqual(['yc-shoshana', TAILED]);
    expect(login.imap_user).toBe(`${named()[1]}@firm.test`);
    expect(imap.listFolders.mock.calls[0][0].imap_user).toBe(login.imap_user);
    expect(stored()).toMatchObject({ user: login.imap_user, smtp: login.imap_user });
    expect(removed()).toEqual([]);
  });
  test('both names refused: one failure naming both, nothing removed, no third try', async () => {
    mockDriver.ensureLogin.mockImplementation(async () => { throw opaque(); });
    const err = await failure();
    expect(err).toMatchObject({ status: 502, message: `MailHost refused to make the login under either name tried, yc-shoshana@firm.test and ${named()[1]}@firm.test (MailHost answered 400: bad request). ${NOT_CHANGED}` });
    expect(named()).toEqual(['yc-shoshana', TAILED]);
    expect(removed()).toEqual([]);
    expect(alert).not.toHaveBeenCalled();
    expect(stored()).toEqual(UNTOUCHED);
  });
  test('the second name times out: that one is taken back', async () => {
    mockDriver.ensureLogin.mockRejectedValueOnce(opaque()).mockRejectedValueOnce(provErr('PROVIDER_UNREACHABLE', { ambiguous: true }));
    expect((await failure()).message).toBe(`MailHost did not answer. ${NOT_CHANGED}`);
    expect(removed()).toEqual([named()[1]]);
    expect(removed()).toEqual([TAILED]);
  });
  test.each([
    ['refused otherwise', () => provErr('PROVIDER_REFUSED', { httpStatus: 429 }), []],
    ['not accepted', () => provErr('PROVIDER_UNAUTHORIZED', { httpStatus: 401 }), []],
    ['refused after it was made', () => Object.assign(opaque(), { created: true }), ['yc-shoshana']],
  ])('%s: no second name', async (_, err, gone) => {
    mockDriver.ensureLogin.mockRejectedValue(err());
    expect((await failure()).status).toBe(502);
    expect(named()).toEqual(['yc-shoshana']);
    expect(removed()).toEqual(gone);
  });
  test('a name with a tail that is refused is not followed by another', async () => {
    atProvider = ['yc-shoshana'];
    mockDriver.ensureLogin.mockImplementation(async () => { throw opaque(); });
    await failure();
    expect(named()).toEqual([TAILED]);
  });
});

describe('the logins before it', () => {
  const HAND_MADE = (l) => `The login used before, ${l}, was not made by YisraCase and was left at MailHost; remove it there if nothing else uses it.`;
  /** The mailbox and its sender sign in with a login YisraCase made. */
  function generatedLogin() {
    box().imap_user = 'YC-Shoshana-a1b2@firm.test';
    sender().smtp_user = 'yc-shoshana-a1b2@firm.test';
    atProvider = ['yc-shoshana-a1b2'];
  }

  test('one YisraCase made: removed, after the commit and the audit row', async () => {
    generatedLogin();
    const out = await adopt();
    expect(removed()).toEqual(['yc-shoshana-a1b2']);
    expect(W.events.slice(-3)).toEqual(['COMMIT', 'audit', 'remove yc-shoshana-a1b2']);
    expect(out.login).toEqual({ imap_user: 'yc-shoshana@firm.test', sender: 'repointed' });
    expect(W.T.admin_audit_log[0].details.old_logins).toEqual({ remove_if_unused: ['yc-shoshana-a1b2@firm.test'], left: [] });
    expect(logs.join('\n')).toContain('removed at MailHost: yc-shoshana-a1b2@firm.test');
    expect(alert).not.toHaveBeenCalled();
  });
  test('one made by hand: LEFT, nothing asked of the provider about it, and the answer says so', async () => {
    ownLogin();
    const out = await adopt();
    expect(removed()).toEqual([]);
    expect(atProvider).toEqual(['yc', 'yc-shoshana']);
    expect(out.login).toEqual({ imap_user: 'yc-shoshana@firm.test', sender: 'repointed', note: HAND_MADE('yc@firm.test') });
    expect(W.T.admin_audit_log[0].details.old_logins).toEqual({ remove_if_unused: [], left: ['yc@firm.test'] });
    expect(alert).not.toHaveBeenCalled();
  });
  test('the mailbox and its sender had two different ones made by hand: both named, both left', async () => {
    ownLogin();
    sender().smtp_user = 'yc-send@firm.test';
    atProvider = ['yc', 'yc-send', 'phone'];
    expect((await adopt()).login.note).toBe(`${HAND_MADE('yc@firm.test')} ${HAND_MADE('yc-send@firm.test')}`);
    expect(removed()).toEqual([]);
  });
  test('what earlier presses left behind goes too; one a row uses and ones made by hand stay', async () => {
    generatedLogin();
    atProvider = ['yc-shoshana', 'yc-shoshana-a1b2', 'yc-shoshana-c3d4', 'yc-shoshana-e5f6', 'yc-shoshana-send', 'phone', 'yc'];
    W.T.mailboxes.push({ ...box(), id: 2, address: 'b@firm.test', imap_user: 'YC-shoshana-c3d4@firm.test', send_credential_id: null });
    const out = await adopt();
    const now = out.login.imap_user.split('@')[0];
    expect(removed()).toEqual(['yc-shoshana', 'yc-shoshana-a1b2', 'yc-shoshana-e5f6']);
    expect(atProvider).toEqual(['yc-shoshana-c3d4', 'yc-shoshana-send', 'phone', 'yc', now]);
    expect(out.login).not.toHaveProperty('note');
    expect(W.T.admin_audit_log[0].details.old_logins.remove_if_unused).toHaveLength(4);
  });
  test('the mailbox\'s own address, or a login that is not this mailbox\'s: nothing removed, nothing said', async () => {
    atProvider = ['phone', 'shoshana'];             // even if the provider listed the address itself
    expect((await adopt()).login).not.toHaveProperty('note');
    box().imap_user = 'office@firm.test';
    sender().smtp_user = 'office@firm.test';
    atProvider = [];
    expect((await adopt()).login).not.toHaveProperty('note');
    expect(removed()).toEqual([]);
  });
  const USERS = [
    ['another mailbox', () => W.T.mailboxes.push({ ...box(), id: 2, address: 'b@firm.test', send_credential_id: null }), 'mailbox #2 (b@firm.test)'],
    ['another sender', () => W.T.email_credentials.push({ ...sender(), id: 4, email: 'b@firm.test' }), 'sender #4 (b@firm.test)'],
    ['its own sender, which did not move', () => { sender().email = 'office@firm.test'; }, 'sender #3 (office@firm.test)'],
  ];
  test.each(USERS.flatMap(([who, use, name]) => [[who, 'made by YisraCase', use, name, generatedLogin, 'yc-shoshana-a1b2'], [who, 'made by hand', use, name, ownLogin, 'yc']]))('%s still signs in with it (%s): kept, and the answer says who', async (_, __, use, who, start, login) => {
    start();
    use();
    const out = await adopt();
    expect(removed()).toEqual([]);
    expect(out.login.note).toBe(`The login used before, ${login}@firm.test, was kept: ${who} still signs in with it.`);
    expect(alert).not.toHaveBeenCalled();
  });
  test('it cannot be removed: tried twice, a warning naming it, and still a success that says so', async () => {
    generatedLogin();
    mockDriver.removeLogin.mockRejectedValue(provErr('PROVIDER_FAILED'));
    const out = await adopt();
    expect(removed()).toEqual(['yc-shoshana-a1b2', 'yc-shoshana-a1b2']);
    expect(out.login).toMatchObject({ sender: 'repointed', note: 'YisraCase could not remove what it made earlier at MailHost: yc-shoshana-a1b2@firm.test. The next renewal tries again.' });
    expect(alerts()).toEqual([['warning', 'An old mailbox login was left at the provider']]);
    expect(alert.mock.calls[0][1]).toMatchObject({ message: expect.stringContaining('yc-shoshana-a1b2@firm.test'), context: { leftover: ['yc-shoshana-a1b2@firm.test'] } });
    expect(logs.join('\n')).not.toContain('removed at MailHost');
  });
  test.each([['made by YisraCase', generatedLogin, /could not remove/, 1], ['made by hand', ownLogin, /was not made by YisraCase/, 0]])('it cannot be told who uses it (%s): not removed, still a success', async (_, start, said, warned) => {
    start();
    W.before = (sql) => { if (W.events.includes('COMMIT') && /WHERE imap_user = \? AND alias_of/.test(sql)) throw new Error('down'); };
    expect((await adopt()).login.note).toMatch(said);
    expect(removed()).toEqual([]);
    expect(alert).toHaveBeenCalledTimes(warned);
  });

  describe('the pause before it', () => {
    /** Timers of `ms` wait for fire(); every other one is real. */
    const holdTimers = (ms) => {
      const real = global.setTimeout;
      const held = [];
      jest.spyOn(global, 'setTimeout').mockImplementation((f, t, ...a) => (t === ms ? (held.push(f), 0) : real(f, t, ...a)));
      return { held, until: async () => { for (let i = 0; i < 200 && !held.length; i++) await new Promise((r) => real(r, 2)); expect(held).toHaveLength(1); } };
    };
    const { retireDelayMs, ...DEFAULTS } = FAST;

    test('15 seconds by default: saved and audited first, the provider asked nothing until it is over', async () => {
      generatedLogin();
      const t = holdTimers(15000);
      const press = adopt(1, DEFAULTS);
      await t.until();
      // A process that ends here leaves the audit row behind.
      expect(W.events.slice(-2)).toEqual(['COMMIT', 'audit']);
      expect(W.T.admin_audit_log).toHaveLength(1);
      expect(removed()).toEqual([]);
      t.held[0]();
      await press;
      expect(removed()).toEqual(['yc-shoshana-a1b2']);
    });
    test('a row that took up the login during the pause keeps it', async () => {
      generatedLogin();
      const t = holdTimers(15000);
      const press = adopt(1, DEFAULTS);
      await t.until();
      W.T.email_credentials.push({ ...sender(), id: 4, email: 'b@firm.test', smtp_user: 'yc-shoshana-a1b2@firm.test' });
      t.held[0]();
      expect((await press).login.note).toMatch(/was kept: sender #4/);
      expect(removed()).toEqual([]);
    });
    test('nothing to remove: no pause', async () => {
      ownLogin();
      const t = holdTimers(15000);
      await adopt(1, DEFAULTS);
      expect(t.held).toEqual([]);
    });
  });
});

describe('whether sending moves too', () => {
  const alone = async (reason) => {
    const before = { ...(sender() || {}) };
    const out = await adopt();
    expect(out.login).toEqual({ imap_user: 'yc-shoshana@firm.test', sender: 'unchanged', reason: expect.stringMatching(reason) });
    expect({ ...(sender() || {}) }).toEqual(before);
    expect(box().imap_user).toBe('yc-shoshana@firm.test');
    expect(nodemailer.createTransport).not.toHaveBeenCalled();
    expect(W.T.admin_audit_log[0].details.smtp_user).toBeNull();
  };
  test('no sender', async () => { box().send_credential_id = null; await alone(/no sender/); });
  test('a sender that is gone', async () => { W.T.email_credentials.length = 0; await alone(/no longer exists/); });
  test('not a password sender', async () => { sender().provider = 'gmail'; await alone(/does not sign in with a password/); });
  test('a marketing sender', async () => { sender().bulk_ok = 1; await alone(/marketing/); });
  test('sends as someone else', async () => { sender().email = 'office@firm.test'; await alone(/sends as office@firm.test/); });
  test('sends through another host', async () => { sender().smtp_host = 'smtp.other.test'; await alone(/through smtp.other.test/); });
  test('another mailbox sends through it', async () => {
    W.T.mailboxes.push({ ...box(), id: 2, address: 'b@firm.test', imap_user: 'b' });
    await alone(/also used by mailbox #2 \(b@firm.test\)/);
  });
  test('an alias of ANOTHER mailbox sends through it', async () => {
    W.T.mailboxes.push({ ...box(), id: 2, address: 'b@firm.test', alias_of: 7, imap_user: 'b' });
    await alone(/also used by mailbox #2/);
  });
  test('its own send-as address sends through it: sending moves, and the answer says so', async () => {
    W.T.mailboxes.push({ ...box(), id: 2, address: 'rena@firm.test', alias_of: 1 });
    const out = await adopt();
    expect(out.login).toMatchObject({ sender: 'repointed', reason: expect.stringMatching(/^rena@firm.test sends through the same sender/) });
    expect(sender().smtp_user).toBe('yc-shoshana@firm.test');
  });
});

describe('failures', () => {
  test('the provider refuses: nothing written, nothing removed', async () => {
    mockDriver.ensureLogin.mockRejectedValue(provErr('PROVIDER_REFUSED', { message: 'MailHost answered 400: bad request' }));
    expect(await failure()).toMatchObject({ status: 502, message: `MailHost refused to set up the login (MailHost answered 400: bad request). ${NOT_CHANGED}` });
    expect(stored()).toEqual(UNTOUCHED);
    expect(removed()).toEqual([]);
    expect(imap.listFolders).not.toHaveBeenCalled();
    expect(alert).not.toHaveBeenCalled();
  });

  test.each([['ambiguous'], ['created']])('the provider may have made it (%s): removed again', async (flag) => {
    mockDriver.ensureLogin.mockRejectedValue(provErr('PROVIDER_UNREACHABLE', { [flag]: true }));
    expect(await failure()).toMatchObject({ status: 502, message: `MailHost did not answer. ${NOT_CHANGED}` });
    expect(removed()).toEqual(['yc-shoshana']);
    expect(stored()).toEqual(UNTOUCHED);
    expect(alert).not.toHaveBeenCalled();
  });

  test('a leftover that was there before is not touched by a press that fails', async () => {
    atProvider = ['yc-shoshana', 'yc-shoshana-a1b2'];
    imap.listFolders.mockRejectedValue(new Error('no'));
    await failure();
    expect(atProvider).toEqual(['yc-shoshana', 'yc-shoshana-a1b2']);
  });

  test.each([['read mail', () => imap.listFolders], ['sign in to send', () => smtp.verify]])('the login cannot %s: tried twice, nothing written, the created login removed', async (what, which) => {
    ownLogin();
    which().mockImplementation(async () => { throw Object.assign(new Error(`rejected ${generated()[0]}`), { code: 'EAUTH' }); });
    expect(await failure()).toMatchObject({ status: 502, message: `The new login could not ${what} at MailHost. ${NOT_CHANGED}` });
    expect(which()).toHaveBeenCalledTimes(2);
    expect(mockDriver.removeLogin.mock.calls.map(([, a]) => a)).toEqual([{ domain: 'firm.test', local: 'shoshana', loginLocal: 'yc-shoshana' }]);
    expect(stored()).toEqual({ user: 'YC@firm.test', secret: OLD, smtp: 'yc@firm.test', pass: OLD });
    expect(W.events).not.toContain('COMMIT');
    expect(alert).not.toHaveBeenCalled();
    expect(W.T.admin_audit_log).toEqual([]);
  });

  test('the created login cannot be removed the first time: once more, and then it is clean', async () => {
    imap.listFolders.mockRejectedValue(new Error('no'));
    mockDriver.removeLogin.mockRejectedValueOnce(provErr('PROVIDER_UNREACHABLE'));
    expect((await failure()).message).toBe(`The new login could not read mail at MailHost. ${NOT_CHANGED}`);
    expect(removed()).toEqual(['yc-shoshana', 'yc-shoshana']);
    expect(alert).not.toHaveBeenCalled();
  });

  test.each([
    ['making it', 502, `MailHost did not answer. ${NOT_CHANGED} ${LEFT}`, () => mockDriver.ensureLogin.mockRejectedValue(provErr('PROVIDER_UNREACHABLE', { ambiguous: true }))],
    ['checking it', 502, `The new login could not read mail at MailHost. ${NOT_CHANGED} ${LEFT}`, () => imap.listFolders.mockRejectedValue(new Error('no'))],
    ['something unforeseen after it was made', 500, `Something went wrong. ${NOT_CHANGED} ${LEFT}`, () => mockDriver.ensureLogin.mockRejectedValue(Object.assign(new Error('raw detail'), { created: true }))],
    ['saving it', 500, `The new login could not be saved. ${NOT_CHANGED} ${LEFT}`, () => { W.before = (sql) => { if (/^UPDATE/.test(sql)) throw new Error('raw detail'); }; }],
  ])('failed at %s and the login cannot be removed: ONE warning names it, and the answer says so', async (_, status, message, arrange) => {
    arrange();
    mockDriver.removeLogin.mockRejectedValue(provErr('PROVIDER_FAILED'));
    expect(await failure()).toMatchObject({ status, message });
    expect(removed()).toEqual(['yc-shoshana', 'yc-shoshana']);
    expect(alert).toHaveBeenCalledTimes(1);
    expect(alert.mock.calls[0][1]).toMatchObject({ source: 'app', kind: 'mailbox_login', severity: 'warning', ref_table: 'mailboxes', ref_id: 1, message: expect.stringContaining(LEFT) });
    expect(stored()).toEqual(UNTOUCHED);
  });

  test('something unforeseen before anything was made: a plain 500, its detail kept out', async () => {
    W.before = (sql) => { if (/FROM email_credentials WHERE id/.test(sql)) throw new Error('raw detail'); };
    expect(await failure()).toMatchObject({ status: 500, message: `Something went wrong. ${NOT_CHANGED}` });
    expect(mockWrite).not.toHaveBeenCalled();
  });

  test('a check that passes the second time is enough', async () => {
    imap.listFolders.mockRejectedValueOnce(new Error('not yet'));
    await expect(adopt()).resolves.toMatchObject({ login: { sender: 'repointed' } });
    expect(mockDriver.removeLogin).not.toHaveBeenCalled();
  });

  test('a check that never answers is given up on', async () => {
    imap.listFolders.mockImplementation(() => new Promise(() => {}));
    await expect(adopt(1, { ...FAST, timeoutMs: 20 })).rejects.toMatchObject({ status: 502 });
    expect(imap.listFolders).toHaveBeenCalledTimes(2);
  });

  test('the database fails: BOTH rows as before, the created login removed, a warning, a plain 500', async () => {
    W.before = (sql) => { if (/^UPDATE email_credentials/.test(sql)) throw Object.assign(new Error(`bad: ${sql} ${generated()[0]}`), { code: 'ER_X', sql: generated()[0] }); };
    expect(await failure()).toMatchObject({ status: 500, message: `The new login could not be saved. ${NOT_CHANGED}` });
    expect(W.events).toContain('UPDATE mailboxes');      // the first write did happen …
    expect(stored()).toEqual(UNTOUCHED);                 // … and was rolled back with the second
    expect(removed()).toEqual(['yc-shoshana']);
    expect(alerts()).toEqual([['warning', 'A new mailbox login was not saved']]);
    expect(alert.mock.calls[0][1].context).toEqual({ mailbox_id: 1, login: 'yc-shoshana@firm.test', code: 'ER_X' });
    expect(W.T.admin_audit_log).toEqual([]);
  });

  describe('the commit\'s answer is lost', () => {
    const lost = () => Object.assign(new Error('gone'), { code: 'PROTOCOL_CONNECTION_LOST' });
    let after;   // the SQL sent once the commit failed
    /** land: did the server apply it? */
    const loseCommit = (land) => {
      after = null;
      W.commit = async (landed) => { if (land) landed(); after = []; throw lost(); };
      const chained = W.before;
      W.before = (sql, p, c) => { if (after) after.push(sql); if (chained) chained(sql, p, c); };
    };
    beforeEach(() => ownLogin());

    test('it landed: a success like any other, what is to be removed is', async () => {
      loseCommit(true);
      atProvider.push('yc-shoshana-a1b2');
      await expect(adopt()).resolves.toMatchObject({ login: { sender: 'repointed' }, mailbox: { imap_user: 'yc-shoshana@firm.test', imap_port: 993 } });
      expect(after[0]).toMatch(/FROM mailboxes WHERE id = \? LIMIT 1 FOR UPDATE$/);   // waits for a commit still being applied
      expect(removed()).toEqual(['yc-shoshana-a1b2']);
      expect(alert).not.toHaveBeenCalled();
      expect(W.T.admin_audit_log).toHaveLength(1);
    });
    test('it landed and the mailbox cannot be read back: still a success, still audited', async () => {
      W.before = (sql) => { if (after && /FROM mailboxes m /.test(sql)) throw new Error('down'); };
      loseCommit(true);
      const out = await adopt();
      expect(out.mailbox).toEqual({ id: 1, address: 'shoshana@firm.test', imap_user: 'yc-shoshana@firm.test', has_secret: true, provider_login: { provider: 'MailHost', own_login: true }, provider_password: true });
      expect(W.T.admin_audit_log).toHaveLength(1);
      expect(after.findIndex((q) => /admin_audit_log/.test(q))).toBeLessThan(after.findIndex((q) => /FROM mailboxes m /.test(q)));
    });
    test('it did not land: the created login removed, the old one kept', async () => {
      loseCommit(false);
      expect(await failure()).toMatchObject({ status: 500, message: `The new login could not be saved. ${NOT_CHANGED}` });
      expect(after[0]).toMatch(/FOR UPDATE$/);
      expect(removed()).toEqual(['yc-shoshana']);
      expect(alerts()).toEqual([['warning', 'A new mailbox login was not saved']]);
    });
    test.each([
      ['the look-up fails too', false, () => { W.before = (sql) => { if (after && /FROM (mailboxes|email_credentials)/.test(sql)) throw lost(); }; }],
      ['only the sender shows it (edited since)', true, () => { W.before = (sql) => { if (after && after.length === 1) box().imap_user = 'new@firm.test'; }; }],
    ])('cannot tell (%s): asked twice, the provider is not touched, an error alert, the caller told so', async (_, land, arrange) => {
      arrange();
      loseCommit(land);
      const err = await failure();
      expect(err).toMatchObject({ status: 500, message: 'YisraCase could not confirm whether the new login was saved. Reload the page and open this mailbox again to see which login it shows: yc-shoshana@firm.test is the new one, YC@firm.test the one before.' });
      expect(after.filter((q) => /FROM mailboxes WHERE id = \? LIMIT 1 FOR UPDATE$/.test(q))).toHaveLength(2);
      expect(removed()).toEqual([]);
      expect(alerts()).toEqual([['error', 'A mailbox login may or may not have been saved']]);
      expect(alert.mock.calls[0][1].message).toMatch(/either as yc-shoshana@firm\.test \(new\) or as YC@firm\.test \(before\)/);
      expect(W.T.admin_audit_log).toEqual([]);
    });
    test.each([['landed', true], ['did not land', false]])('the look-up fails once and then says it %s: that answer counts, after a pause', async (_, land) => {
      let paused = 0;
      const real = global.setTimeout;
      jest.spyOn(global, 'setTimeout').mockImplementation((f, t, ...a) => { if (after && t === 7) paused++; return real(f, t, ...a); });
      let down = 1;
      W.before = (sql) => { if (after && /FOR UPDATE$/.test(sql) && down-- > 0) throw lost(); };
      loseCommit(land);
      const r = await adopt(1, { ...FAST, pauseMs: 7 }).then(() => 'saved', (e) => e.message);
      expect(r).toBe(land ? 'saved' : `The new login could not be saved. ${NOT_CHANGED}`);
      expect(paused).toBe(1);
      expect(alerts()).toEqual(land ? [] : [['warning', 'A new mailbox login was not saved']]);
    });
  });

  test.each([
    ['the login', () => { box().imap_user = 'new@firm.test'; }],
    ['the secret', () => { box().imap_secret = encrypt('typed meanwhile'); }],
    ['the sender', () => { box().send_credential_id = null; }],
    ['the sender\'s login', () => { sender().smtp_user = 'x@firm.test'; }],
    ['who shares the sender', () => { W.T.mailboxes.push({ ...box(), id: 2, address: 'b@firm.test', imap_user: 'b' }); }],
  ].flatMap(([what, change]) => [[what, 'the mailbox\'s own login', () => {}, change], [what, 'a login of its own', ownLogin, change]]))('%s changed while the checks ran (it read with %s): 409, that change is kept', async (_, __, start, change) => {
    start();
    let after;
    smtp.verify.mockImplementation(async () => { change(); after = JSON.stringify([W.T.mailboxes, W.T.email_credentials]); });
    expect(await failure()).toMatchObject({ status: 409, message: 'This mailbox or its sender was changed by someone else meanwhile, so the new login was not saved. Reload the page and try again.' });
    expect(JSON.stringify([W.T.mailboxes, W.T.email_credentials])).toBe(after);
    expect(W.events.filter((e) => /^UPDATE/.test(e))).toEqual([]);
    expect(removed()).toEqual(['yc-shoshana']);
    expect(alerts()).toEqual([['warning', 'A new mailbox login was not saved']]);
  });

  test('a row that took the new name meanwhile: 409, and the login is NOT removed under it', async () => {
    smtp.verify.mockImplementation(async () => { W.T.email_credentials.push({ ...sender(), id: 4, smtp_user: 'yc-shoshana@firm.test' }); });
    expect(await failure()).toMatchObject({ status: 409, message: expect.stringMatching(/changed by someone else.*may still be at MailHost\.$/) });
    expect(removed()).toEqual([]);
    expect(stored()).toEqual(UNTOUCHED);
    expect(alerts()).toEqual([['warning', 'A new mailbox login was not saved']]);
  });

  test('the database is down when the login has to go: it is removed all the same', async () => {
    imap.listFolders.mockImplementation(async () => { W.before = (sql) => { if (/FROM (mailboxes|email_credentials)/.test(sql)) throw new Error('down'); }; throw new Error('no'); });
    expect((await failure()).message).toBe(`The new login could not read mail at MailHost. ${NOT_CHANGED}`);
    expect(removed()).toEqual(['yc-shoshana']);
  });

  test('two presses at once: the second is refused and changes nothing', async () => {
    const [a, b] = await Promise.allSettled([adopt(), adopt()]);
    expect(a.status).toBe('fulfilled');
    expect(b.reason).toMatchObject({ status: 409, message: expect.stringMatching(/being changed right now/) });
    expect(mockDriver.ensureLogin).toHaveBeenCalledTimes(1);
  });
});

describe('writeLogin (the next slice\'s half)', () => {
  test('mailbox alone, or both; refuses what does not fit', async () => {
    const conn = await W.db.getConnection();
    await writeLogin(conn, { mailboxId: 1, login: 'a@firm.test', password: 'p1' });
    expect(stored()).toEqual({ ...UNTOUCHED, user: 'a@firm.test', secret: 'p1' });
    await writeLogin(conn, { mailboxId: 1, login: 'a@firm.test', password: 'p2', senderId: 3 });
    expect(stored()).toEqual({ user: 'a@firm.test', secret: 'p2', smtp: 'a@firm.test', pass: 'p2' });
    const before = JSON.stringify(W.T.email_credentials);
    await expect(writeLogin(conn, { mailboxId: 1, login: 'a@firm.test', password: 'x'.repeat(200), senderId: 3 })).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/too long/) });
    await expect(writeLogin(conn, { mailboxId: 1, login: 'x'.repeat(256), password: 'p' })).rejects.toMatchObject({ status: 400 });
    await expect(writeLogin(conn, { mailboxId: 1, login: 'a@firm.test', password: '' })).rejects.toMatchObject({ status: 400 });
    expect(JSON.stringify(W.T.email_credentials)).toBe(before);
    conn.release();
  });

  test('holds to the sender editor\'s rules', async () => {
    const conn = await W.db.getConnection();
    const go = () => writeLogin(conn, { mailboxId: 1, login: 'a@firm.test', password: 'p', senderId: 3 });
    sender().smtp_port = null;
    await expect(go()).rejects.toMatchObject({ status: 400, message: 'smtp_port is required when provider=smtp' });
    sender().smtp_port = 465;
    W.T.email_credentials.push({ ...sender(), id: 9, bulk_ok: 1, smtp_user: 'a@firm.test' });
    await expect(go()).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/belongs to a bulk/) });
    expect(sender().smtp_user).toBe('shoshana@firm.test');
    conn.release();
  });
});

describe('POST /api/mailboxes/:id/provider-login', () => {
  let server; let base;
  beforeAll(async () => {
    const app = express();
    app.use(express.json({ strict: false }));
    app.use((req, res, next) => { req.db = W.db; next(); });
    app.use(require('../routes/api.mailboxes'));
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise((r) => server.close(r)); });

  const tok = (user, roles = []) => jwt.sign({ sub: String(user), username: `u${user}`, user_auth: 'authorized', roles, aud: 'staff' }, process.env.JWT_SECRET);
  async function call(id, { t = tok(6, ['su']), elev = mintElevationToken(6), body = {}, key } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (t && !key) headers.Authorization = `Bearer ${t}`;
    if (elev) headers['X-SU-Elevation'] = elev;
    if (key) headers['x-api-key'] = key;
    const r = await fetch(`${base}/api/mailboxes/${id}/provider-login`, { method: 'POST', headers, body: JSON.stringify(body) });
    const text = await r.text();
    answers.push(text);
    return { status: r.status, json: JSON.parse(text) };
  }
  const idle = () => { expect(mockDriver.getMailbox).not.toHaveBeenCalled(); expect(stored()).toEqual(UNTOUCHED); };

  test('an elevated superuser: the new login by name, the SU projection, no secret; audited as them', async () => {
    const r = await call(1);
    expect(r).toMatchObject({ status: 200, json: { status: 'success', login: { imap_user: 'yc-shoshana@firm.test', sender: 'repointed' }, mailbox: { id: 1, has_secret: true } } });
    expect(r.json.mailbox).not.toHaveProperty('imap_secret');
    expect(W.T.admin_audit_log.map((a) => [a.tool, a.user_id, a.username, a.route, a.status])).toEqual([['mailboxes', '6', 'u6', '/api/mailboxes/1/provider-login', 'success']]);
  });

  test('not elevated → 401 elevation_required', async () => {
    expect(await call(1, { elev: null })).toMatchObject({ status: 401, json: { code: 'elevation_required' } });
    idle();
  });
  test('a manager of the mailbox → 403, a stranger → 404, even with a token that claims su', async () => {
    expect((await call(1, { t: tok(5, ['su']), elev: mintElevationToken(5) })).status).toBe(403);
    expect((await call(1, { t: tok(9, ['su']), elev: mintElevationToken(9) })).status).toBe(404);
    idle();
  });
  test('View-as (live), were a superuser ever the one viewed → 403, whatever the elevation', async () => {
    const t = jwt.sign({ sub: '6', username: 'u6', user_auth: 'authorized', roles: ['su'], aud: 'staff', view_as: true, view_as_mode: 'live', act: { sub: '7', username: 'root' } }, process.env.JWT_SECRET);
    expect(await call(1, { t })).toMatchObject({ status: 403, json: { code: 'not_as_someone_else' } });
    expect(W.T.admin_audit_log).toEqual([]);
    idle();
  });
  test('no session → 401; an API key → 403', async () => {
    expect((await call(1, { t: null })).status).toBe(401);
    expect((await call(1, { key: process.env.INTERNAL_API_KEY })).status).toBe(403);
    idle();
  });
  test('an id that is not one → 400; a mailbox that is not there → 404', async () => {
    for (const id of ['abc', '1,2', '0', '-1', '%5B1%5D']) expect((await call(id)).status).toBe(400);
    expect((await call(99)).status).toBe(404);
    idle();
  });
  test('any body → 400', async () => {
    for (const body of [[], [1], { password: 'x' }, 'x', 5]) expect((await call(1, { body })).status).toBe(400);
    idle();
  });
  test('a send-as address → 400', async () => {
    box().alias_of = 8;
    expect(await call(1)).toMatchObject({ status: 400, json: { message: expect.stringMatching(/send-as address/) } });
  });
  test('the provider\'s own 401 is not the caller\'s 401', async () => {
    mockDriver.getMailbox.mockRejectedValue(provErr('PROVIDER_UNAUTHORIZED', { httpStatus: 401 }));
    expect((await call(1)).status).toBe(502);
  });
});
