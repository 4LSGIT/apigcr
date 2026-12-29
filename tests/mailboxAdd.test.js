// tests/mailboxAdd.test.js
//
/**
 * "Add to YisraCase": addProviderMailbox (services/mailboxLoginService.js) and
 * POST /api/mail-provider/domains/:domain/mailboxes/:local/add.
 *
 * REAL: the service, mailboxService, withTransaction, dbLock, credentialCrypto,
 * the driver's shape check, the route and its auth. STUBBED at the module
 * boundary: the rest of the provider driver, imapTransport.listFolders,
 * nodemailer, lib/alerting. The database is tests/helpers/mailboxLoginWorld.js;
 * the SQL's own meaning is tests/mailboxAdd.mysql.test.js.
 *
 * After every test: no generated password in the console, an alert, an audit row
 * or an answer; no grant written; no login removed or overwritten
 * that is not ours; the lock given back. Mutation-checked by exit code.
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'b'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'mailbox-add-test-secret';
process.env.INTERNAL_API_KEY = 'yci_mailbox_add_internal';

const mockDriver = {
  name: 'fake', label: 'MailHost', imapHosts: ['imap.host.test'], imapPort: 994,
  smtp: { host: 'smtp.host.test', port: 465, secure: true },
  loginLocalFor: (l, tail) => `yc-${l}${tail ? `-${tail}` : ''}`,
  canHold: jest.requireActual('../services/mailProvider/migaduDriver').canHold,
  listMailboxes: jest.fn(), getMailbox: jest.fn(), ensureLogin: jest.fn(), removeLogin: jest.fn(),
};
jest.mock('../services/mailProvider', () => ({
  DRIVERS: [mockDriver], driverForMailbox: () => mockDriver,
  loginState: (row) => (row.alias_of == null ? { provider: 'MailHost', own_login: row.imap_user !== row.address } : null),
}));
jest.mock('../services/mailbox/imapTransport', () => ({ ...jest.requireActual('../services/mailbox/imapTransport'), listFolders: jest.fn() }));
jest.mock('nodemailer', () => ({ ...jest.requireActual('nodemailer'), createTransport: jest.fn() }));
jest.mock('../lib/alerting', () => ({ alert: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const nodemailer = require('nodemailer');
const { alert } = require('../lib/alerting');
const { decrypt } = require('../lib/credentialCrypto');
const { mintElevationToken } = require('../lib/auth.superuser');
const imap = require('../services/mailbox/imapTransport');
const router = require('../routes/api.mailProvider');
const { addProviderMailbox, adoptProviderLogin } = require('../services/mailboxLoginService');
const { makeWorld } = require('./helpers/mailboxLoginWorld');

const ADDRESS = 'shoshana@firm.test';
const LOGIN = 'yc-shoshana@firm.test';
const AT = { domain: 'firm.test', local: 'shoshana' };
const ACTOR = { userId: 6, username: 'it', route: '/x', method: 'POST', ip: '1.1.1.1', userAgent: 'jest' };

let W; let there; let atProvider; let logs; let answers; let smtp; let badWrites;
const generated = () => mockDriver.ensureLogin.mock.calls.map(([, a]) => a.password);
const removed = () => mockDriver.removeLogin.mock.calls.map(([, a]) => a.loginLocal);
const add = (at = AT) => addProviderMailbox(W.db, at, ACTOR, { pauseMs: 1, timeoutMs: 200 });
const failure = (at) => add(at).then(() => { throw new Error('it did not fail'); }, (e) => e);
const provErr = (code, over = {}) => Object.assign(new Error(over.message || `MailHost answered: ${code}`), { code, provider: true, ambiguous: false, ...over });
const audit = () => W.T.admin_audit_log.map((a) => [a.status, a.details]);
const NOT_ADDED = [`${ADDRESS} was not added to YisraCase by this press.`];
const LEFT = [`A login made for YisraCase, ${LOGIN}, may still be at MailHost. Nothing uses it. YisraCase tries to remove it when the mailbox is added, and raises an alert if it cannot.`];
const NEEDS = ` Staff who send as ${ADDRESS} now need Send on this mailbox to do it.`;
/** As if nothing had been added yet. */
const afresh = () => { W.T.mailboxes = []; W.T.email_credentials = []; atProvider = []; };
const existing = (over = {}) => ({ id: 1, address: ADDRESS, imap_host: 'x', imap_user: 'someone', imap_secret: null, alias_of: null, active: 1, ingest_enabled: 0, color: null, send_credential_id: null, ...over });

beforeEach(() => {
  W = makeWorld();
  W.T.channel_grants = [];
  there = { address: ADDRESS, local: 'shoshana', name: 'Shoshana R', active: true, maySend: true, mayReceive: true, mayReadImap: true, whole: true };
  atProvider = []; badWrites = []; logs = []; answers = [];
  mockDriver.listMailboxes.mockReset().mockImplementation(async (_, { domain }) => {
    W.events.push(`list ${domain}`);
    return [{ ...there, address: `other@${domain}`, local: 'other', name: 'Other', logins: [] },
      { ...there, logins: atProvider.map((l) => ({ address: `${l}@${domain}`, local: l })) }];
  });
  mockDriver.ensureLogin.mockReset().mockImplementation(async (_, { loginLocal }) => {
    W.events.push('ensureLogin');
    if (atProvider.includes(loginLocal)) badWrites.push(`set ${loginLocal}: exists`);
    atProvider.push(loginLocal);
    return {};
  });
  mockDriver.removeLogin.mockReset().mockImplementation(async (_, { loginLocal, domain }) => {
    W.events.push(`remove ${loginLocal}`);
    if (!/^yc-shoshana(-[a-z0-9]{4})?$/.test(loginLocal)) badWrites.push(`remove ${loginLocal}: not ours`);
    if (W.T.mailboxes.some((m) => m.imap_user === `${loginLocal}@${domain}`)) badWrites.push(`remove ${loginLocal}: in use`);
    atProvider = atProvider.filter((l) => l !== loginLocal);
    return { removed: true };
  });
  imap.listFolders.mockReset().mockImplementation(async () => { W.events.push('imap'); return { folders: [] }; });
  smtp = { verify: jest.fn(async () => { W.events.push('smtp'); return true; }), close: jest.fn() };
  nodemailer.createTransport.mockReset().mockReturnValue(smtp);
  alert.mockReset().mockResolvedValue();
  router._resetAddRateLimit();
  for (const k of ['log', 'info', 'warn', 'error']) jest.spyOn(console, k).mockImplementation((...a) => { logs.push(a.map((x) => (x instanceof Error ? x.stack : String(x))).join(' ')); });
});

afterEach(() => {
  const said = [logs.join('\n'), JSON.stringify(alert.mock.calls.map(([, o]) => o)), JSON.stringify(W.T.admin_audit_log), answers.join('\n')].join('\n');
  for (const secret of generated()) expect(said).not.toContain(secret);
  expect(said).not.toContain('ENCv1');
  expect(badWrites).toEqual([]);
  expect(W.T.channel_grants).toEqual([]);
  expect(W.locks.size).toBe(0);
  for (const c of W.conns) expect(c.released + c.destroyed).toBe(1);
  jest.restoreAllMocks();
});

describe('added', () => {
  test('provider list → login → IMAP → SMTP → one sender, one row, linked → audit; what the rows hold, and what the superuser reads', async () => {
    const out = await add();
    expect(W.events).toEqual(['list firm.test', 'ensureLogin', 'imap', 'smtp', 'INSERT email_credentials', 'INSERT mailboxes', 'COMMIT', 'audit']);
    expect(mockDriver.ensureLogin.mock.calls[0][1]).toEqual({ ...AT, loginLocal: 'yc-shoshana', name: 'Shoshana R', password: expect.stringMatching(/^[A-Za-z0-9]{40}$/) });
    const [row, ...more] = W.T.mailboxes;
    expect(more).toEqual([]);
    expect(row).toMatchObject({
      address: ADDRESS, display_name: 'Shoshana R', imap_host: 'imap.host.test', imap_port: 994, imap_user: LOGIN, send_credential_id: 1, alias_of: null,
    });
    expect([Number(row.active), Number(row.ingest_enabled)]).toEqual([1, 0]);
    expect(decrypt(row.imap_secret)).toBe(generated()[0]);
    const [sender, ...others] = W.T.email_credentials;
    expect(others).toEqual([]);
    expect(sender).toEqual({
      id: 1, email: ADDRESS, provider: 'smtp', from_name: 'Shoshana R', smtp_host: 'smtp.host.test', smtp_port: 465, smtp_user: LOGIN, smtp_pass: expect.stringMatching(/^ENCv1/),
      smtp_secure: 1, credential_id: null, signature_html: null, signature_text: null, owner_user: null, bulk_ok: 0, events_driver: null, driver_config: null,
    });
    expect(decrypt(sender.smtp_pass)).toBe(generated()[0]);
    expect(out).toEqual({
      mailbox: { id: 1, address: ADDRESS, label: 'Shoshana R' },
      did: [
        `A separate login for YisraCase, ${LOGIN}, was made at MailHost. It was tested: it can read the mailbox and sign in to send.`,
        'The mailbox is in YisraCase as #1, named Shoshana R. Reading is switched off, so no mail is read.',
        'A sender for the address (#1) was made and linked to the mailbox. It signs in with that same login.',
      ],
    });
    expect(audit()).toEqual([['success', { action: 'mailbox_provider_add', address: ADDRESS, outcome: 'success', mailbox_id: 1, imap_user: LOGIN, sender_id: 1 }]]);
    expect(alert).not.toHaveBeenCalled();
  });
  test('the proof is made with the login and password of the row, on the driver\'s host and port', async () => {
    await add();
    const [[proved]] = imap.listFolders.mock.calls;
    expect([proved.imap_host, proved.imap_port, proved.imap_user, decrypt(proved.imap_secret)]).toEqual(['imap.host.test', 994, LOGIN, generated()[0]]);
    expect(nodemailer.createTransport.mock.calls[0][0]).toMatchObject({ host: 'smtp.host.test', auth: { user: LOGIN, pass: generated()[0] } });
  });
  test('the name at the provider: blank → the address is shown; long → cut at 128, never through a character; its sender takes it cut at 64, and the part before the @ when it is blank', async () => {
    for (const [name, stored, from] of [['', null, 'shoshana'], ['  \n ', null, 'shoshana'], [null, null, 'shoshana'], [' A \n B ', 'A B', 'A B'], ['x'.repeat(300), 'x'.repeat(128), 'x'.repeat(64)],
      [`${'x'.repeat(127)}\u{1F600}y`, 'x'.repeat(127), 'x'.repeat(64)], [`${'x'.repeat(63)}\u{1F600}y`, `${'x'.repeat(63)}\u{1F600}y`, 'x'.repeat(63)]]) {
      afresh(); there.name = name;
      const out = await add();
      expect([W.T.mailboxes[0].display_name ?? null, W.T.email_credentials[0].from_name]).toEqual([stored, from]);
      expect(out.mailbox.label).toBe(stored || ADDRESS);
      expect(out.did[1]).toBe(`The mailbox is in YisraCase as #1${stored ? `, named ${stored}` : ''}. Reading is switched off, so no mail is read.`);
    }
  });
  test('the address in any case and with spaces round it is one address, bound lower-cased', async () => {
    await add({ domain: ' Firm.TEST', local: 'ShoShana ' });
    expect(W.T.mailboxes[0].address).toBe(ADDRESS);
    expect(mockDriver.listMailboxes.mock.calls[0][1]).toEqual({ domain: 'firm.test' });
  });
  test.each(['smtp', 'gmail'])('a %s sender for the address that is there already is linked, not touched, and no second one is made', async (provider) => {
    const s = { id: 8, email: 'Shoshana@firm.test', provider, smtp_host: 'smtp.else.test', smtp_user: ADDRESS, smtp_pass: 'k', bulk_ok: 0 };
    W.T.email_credentials = [{ ...s }];
    const out = await add();
    expect(W.T.email_credentials).toEqual([s]);
    expect(W.T.mailboxes[0].send_credential_id).toBe(8);
    expect(out.did).toHaveLength(3);
    expect(out.did[2]).toBe(`A sender for this address was there already (#8). The mailbox is linked to it, and the sender was left as it is.${NEEDS}`);
    expect(audit()[0][1].sender_id).toBe(8);
  });
  test.each([
    ['marketing', { bulk_ok: 1 }, 'is a marketing one, and a mailbox does not send through those.'],
    ['Pabbly', { provider: 'pabbly' }, `sends through Pabbly, which a mailbox cannot use. Change that on the Senders tab, then link it on the mailbox's row.${NEEDS}`],
    ['some other provider\'s', { provider: 'later' }, `sends through later, which a mailbox cannot use. Change that on the Senders tab, then link it on the mailbox's row.${NEEDS}`],
  ])('only a %s sender has the address: none made, none linked, and said; the mailbox is added all the same', async (_, over, why) => {
    const s = { id: 8, email: ADDRESS, provider: 'smtp', smtp_host: 'h', smtp_user: 'u', smtp_pass: 'k', bulk_ok: 0, ...over };
    W.T.email_credentials = [{ ...s }];
    const out = await add();
    expect(W.T.email_credentials).toEqual([s]);
    expect([W.T.mailboxes.length, W.T.mailboxes[0].send_credential_id]).toEqual([1, null]);
    expect(out.did[2]).toBe(`No sender was made or linked, so the mailbox cannot send from Comms: the sender with this address (#8) ${why}`);
    expect(audit()[0][1].sender_id).toBeNull();
  });
  test('a deadlock while saving: the whole of it is run once more, and one of everything is stored', async () => {
    let n = 0;
    W.before = (sql) => { if (/^INSERT INTO mailboxes/.test(sql) && ++n === 1) throw Object.assign(new Error('dead'), { code: 'ER_LOCK_DEADLOCK' }); };
    await add();
    expect([n, W.T.mailboxes.length, W.T.email_credentials.length, W.T.mailboxes[0].send_credential_id, generated().length]).toEqual([2, 1, 1, 1, 1]);
  });
  test('what failed presses left is removed after the commit; a login a person made is not; one that stays is said', async () => {
    atProvider = ['yc-shoshana', 'yc-shoshana-a1b2', 'phone', 'yc-shoshana-send'];
    await add();
    expect(removed()).toEqual(['yc-shoshana', 'yc-shoshana-a1b2']);
    expect(W.events.indexOf('COMMIT')).toBeLessThan(W.events.indexOf('remove yc-shoshana'));
    expect(atProvider).toEqual(['phone', 'yc-shoshana-send', W.T.mailboxes[0].imap_user.split('@')[0]]);

    afresh(); atProvider = ['yc-shoshana'];
    mockDriver.removeLogin.mockRejectedValue(provErr('PROVIDER_UNREACHABLE'));
    const out = await add();
    expect(out.did[3]).toBe(`YisraCase could not remove what it made earlier at MailHost: ${LOGIN}. Nothing uses it.`);
    expect(alert.mock.calls.map(([, o]) => [o.severity, o.title])).toEqual([['warning', 'An old mailbox login was left at the provider']]);
  });
  test('the plain name is one a row signs in with already: another is taken, and that login is not removed', async () => {
    W.T.email_credentials.push({ id: 8, email: 'x@firm.test', smtp_user: 'YC-Shoshana@firm.test' });
    await add();
    expect(W.T.mailboxes[0].imap_user).toMatch(/^yc-shoshana-[a-z][0-9][a-z][0-9]@firm\.test$/);
    expect(removed()).toEqual([]);
  });
  test('nothing after the commit turns it into a failure: the audit row', async () => {
    W.before = (sql) => { if (/INSERT INTO admin_audit_log/.test(sql)) throw new Error('gone'); };
    expect((await add()).mailbox.id).toBe(1);
    expect(logs.join()).toContain('audit log failed');
  });
});

describe('refused before anything is made', () => {
  afterEach(() => {
    expect(mockDriver.ensureLogin).not.toHaveBeenCalled();
    expect(mockDriver.removeLogin).not.toHaveBeenCalled();
    expect(W.events.filter((e) => /INSERT|UPDATE/.test(e))).toEqual([]);
  });
  test('the address is in YisraCase, in any case, as a mailbox or a send-as address, on or off: 409, the provider not asked', async () => {
    for (const [over, what] of [[{}, 'mailbox #1'], [{ address: 'SHOSHANA@Firm.test' }, 'mailbox #1'], [{ alias_of: 4 }, 'send-as address #1'], [{ active: 0 }, 'mailbox #1 (switched off)']]) {
      W.T.mailboxes = [existing(over)];
      expect(await failure()).toMatchObject({ status: 409, message: `${ADDRESS} is already in YisraCase, as ${what}.`, done: [], not_done: NOT_ADDED });
    }
    expect(mockDriver.listMailboxes).not.toHaveBeenCalled();
    expect(audit()).toHaveLength(4);
    expect(audit()[0]).toEqual(['refused', { action: 'mailbox_provider_add', address: ADDRESS, outcome: 'refused', mailbox_id: null }]);
  });
  test('the provider does not list it any more: 409', async () => {
    there.address = 'someone@firm.test';
    expect(await failure()).toMatchObject({ status: 409, message: `MailHost does not list a mailbox ${ADDRESS} any more.`, not_done: NOT_ADDED });
  });
  test('not active, not readable over IMAP, may not send: each is named, all of them together', async () => {
    const say = (what) => `${ADDRESS} cannot be added as it is set up at MailHost: ${what}. Change that at MailHost, then try again.`;
    for (const [off, what] of [[['active'], 'it is not active'], [['mayReadImap'], 'it may not be read over IMAP'], [['maySend'], 'it may not send'],
      [['active', 'mayReadImap', 'maySend'], 'it is not active, it may not be read over IMAP, it may not send']]) {
      const was = { ...there };
      for (const k of off) there[k] = false;
      expect(await failure()).toMatchObject({ status: 409, message: say(what) });
      there = was;
    }
  });
  test('an answer with a part missing is "could not be read", never one of those refusals', async () => {
    const say = `What MailHost says about ${ADDRESS} could not be read. Try again.`;
    Object.assign(there, { whole: false, active: false });
    expect(await failure()).toMatchObject({ status: 502, message: say });
    Object.assign(there, { whole: true, active: true, address: '' });        // an entry that does not say whose it is
    expect(await failure()).toMatchObject({ status: 502, message: say });
    expect(audit().map(([s]) => s)).toEqual(['failed', 'failed']);
  });
  test('the list cannot be read (an error answer, an unreadable one): that, never "refused to set up the login"', async () => {
    for (const [code, httpStatus] of [['PROVIDER_FAILED', 500], ['PROVIDER_FAILED', undefined], ['PROVIDER_REFUSED', 400], ['PROVIDER_REFUSED', 429]]) {
      mockDriver.listMailboxes.mockRejectedValueOnce(provErr(code, { httpStatus }));
      expect(await failure()).toMatchObject({ status: 502, message: `What MailHost says about ${ADDRESS} could not be read. Try again.`, done: [], not_done: NOT_ADDED });
    }
  });
  test('the domain is gone at the provider: 409, naming the domain', async () => {
    mockDriver.listMailboxes.mockRejectedValueOnce(provErr('PROVIDER_NOT_FOUND', { httpStatus: 404 }));
    expect(await failure()).toMatchObject({ status: 409, message: 'MailHost does not list the domain firm.test any more.', done: [], not_done: NOT_ADDED });
  });
  test('the provider fails, or refuses the credential: in words, never as our own 401', async () => {
    for (const [code, status, words] of [['PROVIDER_UNREACHABLE', 502, 'MailHost did not answer.'], ['PROVIDER_UNAUTHORIZED', 502, 'MailHost did not accept YisraCase\'s credential. Check it in Connections.'],
      ['PROVIDER_NOT_AUTHORIZED', 409, 'The chosen MailHost credential is missing or not allowed for MailHost\'s address. Check it in Connections.'],
      ['PROVIDER_CREDENTIAL_MISSING', 409, 'No MailHost credential is chosen yet. Pick one in YisraCase Config → System → Integrations → Mail provider credential.']]) {
      mockDriver.listMailboxes.mockRejectedValueOnce(provErr(code));
      expect(await failure()).toMatchObject({ status, message: words, done: [], not_done: NOT_ADDED });
    }
  });
  test('an address that is not one: 400, with no query, no lock and no audit row', async () => {
    for (const at of [{}, { ...AT, local: ['a'] }, { ...AT, local: '..' }, { ...AT, local: 'a%b' }, { ...AT, local: 'a/b' }, { ...AT, local: 'a'.repeat(300) }, { ...AT, domain: '..' }, { ...AT, domain: 'nodot' },
      { ...AT, domain: `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(10)}.test` }]) {
      W.before = () => { throw new Error('a query'); };
      expect(await failure(at)).toMatchObject({ status: 400, message: 'That is not a mailbox address YisraCase can add.' });
    }
    expect(W.conns).toEqual([]);
  });
  test('the database is gone at the first question: a plain sentence, nothing of the error', async () => {
    W.before = (sql) => { if (/FROM mailboxes WHERE address/.test(sql)) throw new Error('SELECT secret'); };
    expect(await failure()).toMatchObject({ status: 500, message: 'Something went wrong.', done: [], not_done: NOT_ADDED });
  });
});

describe('a press that fails after the login exists', () => {
  const again = async (leaves) => {
    W.before = null; W.commit = null;
    imap.listFolders.mockResolvedValue({ folders: [] });
    expect([W.T.mailboxes, W.T.email_credentials]).toEqual([[], []]);
    expect(atProvider).toEqual(leaves);
    await add();
    expect([W.T.mailboxes.length, W.T.email_credentials.length, W.T.mailboxes[0].send_credential_id]).toEqual([1, 1, 1]);
    expect(atProvider.map((l) => `${l}@firm.test`)).toEqual([W.T.mailboxes[0].imap_user]);   // one of everything
  };
  test('it does not sign in to read, or to send: no row, the login taken back, tried twice each', async () => {
    imap.listFolders.mockRejectedValue(new Error('no'));
    expect(await failure()).toMatchObject({ status: 502, message: 'The new login could not read mail at MailHost.', done: [], not_done: NOT_ADDED });
    expect(imap.listFolders).toHaveBeenCalledTimes(2);
    expect(audit().map(([s]) => s)).toEqual(['failed']);
    imap.listFolders.mockResolvedValue({ folders: [] });
    smtp.verify.mockRejectedValueOnce(new Error('no')).mockRejectedValueOnce(new Error('no'));
    expect(await failure()).toMatchObject({ status: 502, message: 'The new login could not sign in to send at MailHost.' });
    await again([]);
  });
  test('and it cannot be taken back: said, alerted, in the audit row; the next press clears it', async () => {
    imap.listFolders.mockRejectedValue(new Error('no'));
    mockDriver.removeLogin.mockRejectedValueOnce(provErr('PROVIDER_UNREACHABLE')).mockRejectedValueOnce(provErr('PROVIDER_UNREACHABLE'));
    expect(await failure()).toMatchObject({ status: 502, message: 'The new login could not read mail at MailHost.', done: LEFT, not_done: NOT_ADDED });
    expect(audit()[0][1]).toEqual({ action: 'mailbox_provider_add', address: ADDRESS, outcome: 'failed', mailbox_id: null, left_login: LOGIN });
    expect(alert.mock.calls.map(([, o]) => [o.severity, o.group_key, o.message])).toEqual([['warning', `app:mailbox_login:${ADDRESS}`,
      `Mailbox ${ADDRESS}: a new login for YisraCase failed, and could not be removed again. The login ${LOGIN}, made for this, may still be at MailHost. The mailbox was not added to YisraCase.`]]);
    expect(alert.mock.calls[0][1]).not.toHaveProperty('ref_id');
    await again(['yc-shoshana']);
  });
  test('the alert\'s key fits its column (200), however long the address', async () => {
    const at = { local: 'a'.repeat(60), domain: `${'b'.repeat(60)}.${'c'.repeat(61)}.test` };
    there = { ...there, address: `${at.local}@${at.domain}` };
    imap.listFolders.mockRejectedValue(new Error('no'));
    mockDriver.removeLogin.mockReset().mockRejectedValue(provErr('PROVIDER_UNREACHABLE'));
    await failure(at);
    expect(alert.mock.calls[0][1].group_key).toHaveLength(200);
  });
  test('the INSERT fails: rolled back, the login taken back; a second press leaves one of everything', async () => {
    W.before = (sql) => { if (/^INSERT INTO mailboxes/.test(sql)) throw new Error('disk'); };
    expect(await failure()).toMatchObject({ status: 500, message: 'The mailbox could not be saved in YisraCase.', done: [], not_done: NOT_ADDED });
    expect(alert.mock.calls[0][1].message).toBe(`Mailbox ${ADDRESS}: MailHost accepted ${LOGIN}, but YisraCase did not save it (error). The mailbox was not added to YisraCase.`);
    await again([]);
  });
  test.each([['the sender', /^INSERT INTO email_credentials/], ['the look-up of one that is there', /FROM email_credentials WHERE email = \?/], ['the sender\'s own check', /FOR SHARE$/]])('%s fails: no row and no sender, the login taken back; a second press leaves one of everything', async (_, re) => {
    let hit = 0;
    W.before = (sql) => { if (re.test(sql)) { hit++; throw new Error('disk'); } };
    expect(await failure()).toMatchObject({ status: 500, message: 'The mailbox could not be saved in YisraCase.', done: [], not_done: NOT_ADDED });
    expect(hit).toBe(1);
    await again([]);
  });
  test('the sender is held to the sender editor\'s rules: one that lacks a field is not stored, nor the row', async () => {
    const was = mockDriver.smtp;
    mockDriver.smtp = { ...was, host: '' };
    try {
      expect(await failure()).toMatchObject({ status: 400, message: 'smtp_host is required when provider=smtp', done: [], not_done: NOT_ADDED });
    } finally { mockDriver.smtp = was; }
    await again([]);
  });
  test('the database goes away before a commit was ever sent: a plain failure, never "may or may not"', async () => {
    const was = W.db.getConnection; let n = 0;
    const gone = () => { W.before = (sql) => { if (/FROM mailboxes WHERE address = \? LIMIT 1 FOR UPDATE/.test(sql)) throw new Error('gone'); }; throw new Error('gone'); };
    const cases = [
      () => { W.db.getConnection = async () => (++n === 1 ? was() : gone()); },                 // no transaction at all
      () => { W.db.getConnection = was; W.before = (sql) => { if (/^INSERT INTO mailboxes/.test(sql)) gone(); }; },
    ];
    for (const set of cases) {
      set();
      expect(await failure()).toMatchObject({ status: 500, message: 'The mailbox could not be saved in YisraCase.', not_done: NOT_ADDED });
    }
    expect(alert.mock.calls.map(([, o]) => o.severity)).toEqual(['warning', 'warning']);
    await again([]);
  });
  test('the poller would read the new row: nothing is saved', async () => {
    const was = W.db.getConnection;
    W.db.getConnection = async () => {
      const c = await was(); const q = c.query;
      c.query = async (sql, p) => (/WHERE id = \? AND active = 1 AND ingest_enabled = 1$/.test(sql) ? [[{ id: 1 }]] : q(sql, p));
      return c;
    };
    expect(await failure()).toMatchObject({ status: 500, message: 'The mailbox could not be saved in YisraCase.' });
    W.db.getConnection = was;
    await again([]);
  });
  test('the address got a row meanwhile: 409, that row as it was, the login taken back', async () => {
    imap.listFolders.mockImplementation(async () => { W.T.mailboxes = [existing({ id: 5 })]; return { folders: [] }; });
    expect(await failure()).toMatchObject({ status: 409, message: `${ADDRESS} is already in YisraCase, as mailbox #5.`, done: [], not_done: NOT_ADDED });
    expect([W.T.mailboxes, W.T.email_credentials]).toEqual([[existing({ id: 5 })], []]);
    expect(atProvider).toEqual([]);
  });
  test('another row took the login\'s name meanwhile: 409, and that login is not removed', async () => {
    imap.listFolders.mockImplementation(async () => { W.T.mailboxes = [existing({ id: 5, address: 'b@firm.test', imap_user: LOGIN })]; return { folders: [] }; });
    expect(await failure()).toMatchObject({ status: 409, message: `Something else in YisraCase took the login ${LOGIN} meanwhile. Try again.` });
    expect(mockDriver.removeLogin).not.toHaveBeenCalled();
    expect(W.T.mailboxes).toHaveLength(1);
  });

  describe('the commit\'s answer is lost', () => {
    const lost = () => Object.assign(new Error('gone'), { code: 'PROTOCOL_CONNECTION_LOST' });
    test('it had landed: a success', async () => {
      W.commit = async (landed) => { landed(); throw lost(); };
      const out = await add();
      expect([out.mailbox, out.did[2]]).toEqual([{ id: 1, address: ADDRESS, label: 'Shoshana R' }, 'A sender for the address (#1) was made and linked to the mailbox. It signs in with that same login.']);
      expect(removed()).toEqual([]);
      expect(audit().map(([s, d]) => [s, d.sender_id])).toEqual([['success', 1]]);
    });
    test('it had not: a failure, the login taken back', async () => {
      W.commit = async () => { throw lost(); };
      expect(await failure()).toMatchObject({ status: 500, message: 'The mailbox could not be saved in YisraCase.' });
      await again([]);
    });
    test('it cannot be told: nothing at the provider is touched, an error alert, "unknown", and no claim that it was not added', async () => {
      W.commit = async () => {
        W.before = (sql) => { if (/FROM mailboxes WHERE address = \? LIMIT 1 FOR UPDATE/.test(sql)) throw new Error('gone'); };
        throw lost();
      };
      expect(await failure()).toMatchObject({
        status: 500, message: `YisraCase could not confirm whether ${ADDRESS} was added. Reload the page: if it is in the list of mailboxes, it was added; if not, press the button again.`,
        done: [`A login for YisraCase, ${LOGIN}, was made at MailHost and left there.`], not_done: [],
      });
      expect(removed()).toEqual([]);
      expect(alert.mock.calls.map(([, o]) => o.severity)).toEqual(['error']);
      expect(audit()).toEqual([['unknown', { action: 'mailbox_provider_add', address: ADDRESS, outcome: 'unknown', mailbox_id: null, left_login: LOGIN }]]);
      await again(['yc-shoshana']);
    });
  });
});

// tests/mailboxLogin.test.js does not pin this alert's text; the act shares the code that words it.
test('YisraCase\'s own login on a mailbox that is here: when saving fails, the alert says it still signs in as before', async () => {
  W.T.mailboxes = [existing({ imap_host: 'imap.host.test', imap_port: 993, imap_user: ADDRESS })];
  mockDriver.getMailbox.mockReset().mockResolvedValue({ address: ADDRESS, logins: [] });
  W.before = (sql) => { if (/^UPDATE mailboxes/.test(sql)) throw new Error('disk'); };
  await expect(adoptProviderLogin(W.db, 1, ACTOR, { pauseMs: 1, timeoutMs: 200, retireDelayMs: 0 })).rejects.toMatchObject({ status: 500 });
  expect(alert.mock.calls.map(([, o]) => o.message)).toEqual([`Mailbox 1 (${ADDRESS}): MailHost accepted ${LOGIN}, but YisraCase did not save it (error). It still signs in as before.`]);
});

test('two presses at once, in different case: one works, the other is told to wait; one row, one login', async () => {
  const out = await Promise.allSettled([add(), add({ domain: 'FIRM.test', local: 'SHOSHANA' })]);
  expect(out.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
  expect(out[1].reason).toMatchObject({ status: 409, message: `${ADDRESS} is being added right now. Wait a minute, then reload the page.`, done: [], not_done: NOT_ADDED });
  expect(W.T.mailboxes).toHaveLength(1);
  expect(atProvider).toEqual(['yc-shoshana']);
});

describe('POST /api/mail-provider/domains/:domain/mailboxes/:local/add', () => {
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

  const tok = (user, roles = [], more = {}) => jwt.sign({ sub: String(user), username: `u${user}`, user_auth: 'authorized', roles, aud: 'staff', ...more }, process.env.JWT_SECRET);
  const VIEWING = { view_as: true, view_as_mode: 'live', act: { sub: '7', username: 'root' } };
  async function call({ at = 'firm.test/mailboxes/shoshana', t = tok(6, ['su']), elev = mintElevationToken(6), body = {}, key } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (t && !key) headers.Authorization = `Bearer ${t}`;
    if (elev) headers['X-SU-Elevation'] = elev;
    if (key) headers['x-api-key'] = key;
    const r = await fetch(`${base}/api/mail-provider/domains/${at}/add`, { method: 'POST', headers, body: JSON.stringify(body) });
    const text = await r.text();
    answers.push(text);
    let json = null; try { json = JSON.parse(text); } catch (_) { /* express's own 400 page */ }
    return { status: r.status, json };
  }
  const idle = () => { expect(mockDriver.listMailboxes).not.toHaveBeenCalled(); expect(W.T.mailboxes).toEqual([]); };

  test('an elevated superuser: the mailbox and what was done; audited as them', async () => {
    const r = await call();
    expect(r).toMatchObject({ status: 200, json: { status: 'success', mailbox: { id: 1, address: ADDRESS, label: 'Shoshana R' } } });
    expect(Object.keys(r.json)).toEqual(['status', 'mailbox', 'did']);
    expect(W.T.admin_audit_log.map((a) => [a.tool, a.user_id, a.username, a.route, a.method, a.status]))
      .toEqual([['mailboxes', '6', 'u6', '/api/mail-provider/domains/firm.test/mailboxes/shoshana/add', 'POST', 'success']]);
  });
  test('a failed press: what was done and what was not', async () => {
    imap.listFolders.mockRejectedValue(new Error('no'));
    mockDriver.removeLogin.mockReset().mockRejectedValue(provErr('PROVIDER_UNREACHABLE'));
    // The route's own retry pause is 3 s, once for the sign-in and once for the removal.
    expect(await call()).toEqual({ status: 502, json: { status: 'error', message: 'The new login could not read mail at MailHost.', done: LEFT, not_done: NOT_ADDED } });
  }, 15000);

  // One caller who fails every gate; each gate passed in turn names the next one.
  test('the gates, in order', async () => {
    const bad = { at: 'firm.test/mailboxes/%25', body: { x: 1 }, elev: null };
    expect((await call({ ...bad, t: null })).status).toBe(401);
    expect(await call({ ...bad, key: process.env.INTERNAL_API_KEY })).toMatchObject({ status: 403, json: { message: expect.stringMatching(/signed-in user/) } });
    expect(await call({ ...bad, t: tok(9, ['su'], VIEWING) })).toEqual({ status: 403, json: { status: 'error', code: 'not_as_someone_else', message: 'A mailbox cannot be added while you are viewing as someone else. Sign in as yourself.' } });
    expect(await call({ ...bad, t: tok(9, ['su']) })).toMatchObject({ status: 400, json: { message: 'That is not a mailbox address YisraCase can add.' } });
    expect(await call({ ...bad, at: undefined, t: tok(9, ['su']) })).toMatchObject({ status: 403, json: { message: 'Superuser access required' } });
    expect(await call({ ...bad, at: undefined })).toMatchObject({ status: 401, json: { code: 'elevation_required' } });
    expect(await call({ body: { x: 1 } })).toMatchObject({ status: 400, json: { message: 'this call takes no fields' } });
    idle();
    expect((await call()).status).toBe(200);
  });
  test('an elevation of somebody else is not one', async () => {
    expect(await call({ elev: mintElevationToken(9) })).toMatchObject({ status: 401, json: { code: 'elevation_required' } });
    idle();
  });
  test('an odd address is a 400 before any query of ours', async () => {
    const asked = [];
    W.before = (sql) => { if (!/jwt_api_audit_log/.test(sql)) asked.push(sql); };
    for (const at of ['firm.test/mailboxes/%25', 'firm.test/mailboxes/a..b', 'firm.test/mailboxes/a%2Fb', `firm.test/mailboxes/${'a'.repeat(300)}`, 'firm.test/mailboxes/%', 'firm.test/mailboxes/a%00',
      'a..test/mailboxes/a', 'a%2Fb.test/mailboxes/a', '%25/mailboxes/a', `${'a'.repeat(300)}.test/mailboxes/a`]) expect([at, (await call({ at })).status]).toEqual([at, 400]);
    expect(asked).toEqual([]);
    idle();
  });
  test('any body → 400', async () => {
    for (const body of [[], [1], { password: 'x' }, { local: 'b' }, 'x', 5]) expect((await call({ body })).status).toBe(400);
    idle();
  });
  test('ten presses in five minutes, per person; a refused gate does not count', async () => {
    W.T.mailboxes = [existing()];
    for (let i = 0; i < 12; i++) await call({ elev: null });
    for (let i = 0; i < 10; i++) expect((await call()).status).toBe(409);
    expect(await call()).toMatchObject({ status: 429, json: { message: 'Too many mailboxes added in a short time. Wait five minutes and try again.' } });
    W.T.users.find((u) => u.user === 5).roles = 'su';
    expect((await call({ t: tok(5, ['su']), elev: mintElevationToken(5) })).status).toBe(409);
  });
});
