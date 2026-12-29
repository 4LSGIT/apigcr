// tests/mailboxCreate.test.js
//
/**
 * Creating a mailbox at the provider: createProviderMailbox
 * (services/mailboxLoginService.js) and POST /api/mail-provider/mailboxes.
 *
 * REAL: the service, mailboxService, emailCredentialRules, withTransaction,
 * dbLock, credentialCrypto, the driver's shape check, the route and its auth.
 * STUBBED at the module boundary: the rest of the provider driver,
 * imapTransport.listFolders, nodemailer, lib/alerting. The database is
 * tests/helpers/mailboxLoginWorld.js; the SQL's own meaning is
 * tests/mailboxCreate.mysql.test.js, and what the act shares with "Add to
 * YisraCase" is tests/mailboxAdd.test.js.
 *
 * After every test: no password, typed or generated, in the console, an alert, an
 * audit row or an answer; no grant; the mailbox asked for at most once and never
 * removed; the lock given back. Mutation-checked by exit code.
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'b'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'mailbox-create-test-secret';
process.env.INTERNAL_API_KEY = 'yci_mailbox_create_internal';

const mockDriver = {
  name: 'fake', label: 'MailHost', imapHosts: ['imap.host.test'], imapPort: 994,
  smtp: { host: 'smtp.host.test', port: 465, secure: true },
  loginLocalFor: (l, tail) => `yc-${l}${tail ? `-${tail}` : ''}`,
  canHold: jest.requireActual('../services/mailProvider/migaduDriver').canHold,
  listDomains: jest.fn(), listMailboxes: jest.fn(), listAliases: jest.fn(), getMailbox: jest.fn(), createMailbox: jest.fn(), setMailboxPassword: jest.fn(),
  ensureLogin: jest.fn(), removeLogin: jest.fn(),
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
const { RULE } = require('../public/js/mailboxPassword');
const imap = require('../services/mailbox/imapTransport');
const router = require('../routes/api.mailProvider');
const { createProviderMailbox, addProviderMailbox, adoptProviderLogin } = require('../services/mailboxLoginService');
const { makeWorld } = require('./helpers/mailboxLoginWorld');

const ADDRESS = 'shoshana@example-firm.test';
const LOGIN = 'yc-shoshana@example-firm.test';
const D = 'example-firm.test';
const AT = { domain: D, local: 'shoshana' };
const TYPED = 'typed-Pw-9431';
const NEW = { ...AT, name: 'Shoshana R' };
const ACTOR = { userId: 6, username: 'it', route: '/x', method: 'POST', ip: '1.1.1.1', userAgent: 'jest' };
const ADD_IT = 'Bring it into YisraCase with "Add to YisraCase", beside it under "At the mail provider" in Admin → Channels.';
const POINTER = `${ADDRESS} exists at MailHost now, but was not brought into YisraCase. ${ADD_IT}`;
const HIDDEN = `The mailbox ${ADDRESS} was created at MailHost, with a password nobody knows.`;
const CHOSEN = `The mailbox ${ADDRESS} was created at MailHost, with the password you typed.`;
const TOOK = `MailHost did not confirm the create, but lists ${ADDRESS} now. YisraCase took it as the one it asked for`;
const THEIRS = `${TOOK}; its password is whatever that create set: if someone else made it meanwhile, it is theirs.`;
const NOT_SEEN = [`As far as YisraCase can see, ${ADDRESS} was not created at MailHost, and it was not added to YisraCase.`];
const NEEDS = ` Staff who send as ${ADDRESS} now need Send on this mailbox to do it.`;
const NOT_CREATED = [`${ADDRESS} was not created at MailHost by this press, and not added to YisraCase.`];
const NOT_IN = [`${ADDRESS} is not in YisraCase.`, 'No sender was made for it.'];
const LEFT = `A login made for YisraCase, ${LOGIN}, may still be at MailHost. Nothing uses it. YisraCase tries to remove it when the mailbox is added, and raises an alert if it cannot.`;
const NO_ACCESS = 'Nobody was given access. Until someone is, with Access on its row in Admin → Channels, only superusers and staff with the attorney role can open it.';

let W; let host; let logs; let answers; let smtp;
const create = (body = NEW) => createProviderMailbox(W.db, body, ACTOR, { pauseMs: 1, timeoutMs: 200 });
const failure = (body) => create(body).then(() => { throw new Error('it did not fail'); }, (e) => e);
const provErr = (code, over = {}) => Object.assign(new Error(over.message || `MailHost answered: ${code}`), { code, provider: true, ambiguous: false, ...over });
const audit = () => W.T.admin_audit_log.map((a) => [a.status, a.details]);
const row = (over) => ({ action: 'mailbox_provider_create', address: ADDRESS, ...over });
const entry = (local, over = {}) => ({ address: `${local}@${D}`, local, name: local, active: true, maySend: true, mayReceive: true, mayReadImap: true, whole: true, logins: [], ...over });
const lost = (landed) => async (_, a) => { if (landed) host.mailboxes.set(a.local, a.password); throw provErr('PROVIDER_UNREACHABLE', { ambiguous: true }); };
const mine = () => mockDriver.createMailbox.mock.calls.map(([, a]) => a);
const existing = (over = {}) => ({ id: 5, address: ADDRESS, imap_host: 'x', imap_user: 'someone', imap_secret: null, alias_of: null, active: 1, ingest_enabled: 0, color: null, send_credential_id: null, ...over });

beforeEach(() => {
  W = makeWorld();
  W.T.channel_grants = [];
  // host: what the provider holds. `entries` puts a list's answer in place of the plain one.
  host = { domains: [{ name: 'other.test', active: true }, { name: D, active: true }], mailboxes: new Map([['other', 'x']]), aliases: ['info'], logins: new Map(), fresh: {} };
  logs = []; answers = [];
  mockDriver.listDomains.mockReset().mockImplementation(async () => { W.events.push('domains'); return host.domains; });
  mockDriver.listMailboxes.mockReset().mockImplementation(async (_, { domain }) => {
    W.events.push('mailboxes');
    return [...host.mailboxes.keys()].map((l) => ({ ...entry(l), ...(l === 'shoshana' ? host.fresh : {}), logins: l === 'shoshana' ? [...host.logins.keys()].map((x) => ({ address: `${x}@${domain}`, local: x })) : [] }));
  });
  mockDriver.listAliases.mockReset().mockImplementation(async () => { W.events.push('aliases'); return host.aliases.map((l) => ({ address: `${l}@${D}`, local: l, destinations: [] })); });
  mockDriver.createMailbox.mockReset().mockImplementation(async (_, a) => {
    W.events.push('CREATE');
    if (host.mailboxes.has(a.local)) throw provErr('PROVIDER_REFUSED', { httpStatus: 400 });
    host.mailboxes.set(a.local, a.password);
    return { address: `${a.local}@${a.domain}` };
  });
  mockDriver.setMailboxPassword.mockReset().mockImplementation(async (_, a) => { W.events.push('SET'); host.mailboxes.set(a.local, a.password); });
  mockDriver.ensureLogin.mockReset().mockImplementation(async (_, a) => { W.events.push('ensureLogin'); host.logins.set(a.loginLocal, a.password); return {}; });
  mockDriver.removeLogin.mockReset().mockImplementation(async (_, a) => { W.events.push('removeLogin'); host.logins.delete(a.loginLocal); return { removed: true }; });
  imap.listFolders.mockReset().mockImplementation(async () => { W.events.push('imap'); return { folders: [] }; });
  smtp = { verify: jest.fn(async () => { W.events.push('smtp'); return true; }), close: jest.fn() };
  nodemailer.createTransport.mockReset().mockReturnValue(smtp);
  alert.mockReset().mockResolvedValue();
  router._resetAddRateLimit();
  for (const k of ['log', 'info', 'warn', 'error']) jest.spyOn(console, k).mockImplementation((...a) => { logs.push(a.map((x) => (x instanceof Error ? x.stack : String(x))).join(' ')); });
});

afterEach(() => {
  const said = [logs.join('\n'), JSON.stringify(alert.mock.calls.map(([, o]) => o)), JSON.stringify(W.T.admin_audit_log), answers.join('\n')].join('\n');
  for (const secret of [TYPED, ...mine().map((a) => a.password), ...mockDriver.ensureLogin.mock.calls.map(([, a]) => a.password)]) expect(said).not.toContain(secret);
  expect(said).not.toContain('ENCv1');
  expect(W.T.channel_grants).toEqual([]);
  expect(W.locks.size).toBe(0);
  for (const c of W.conns) expect(c.released + c.destroyed).toBe(1);
  jest.restoreAllMocks();
});

/** Every failure's answer is audited as it is, and holds none of the passwords. */
async function failed(body, want, wantAudit) {
  const e = await failure(body);
  expect({ status: e.status, message: e.message, done: e.done, not_done: e.not_done }).toEqual(want);
  answers.push(JSON.stringify([e.message, e.stack, e.done, e.not_done]));
  if (wantAudit) expect(audit().slice(-1)).toEqual([wantAudit]);
  return e;
}

describe('created', () => {
  test('the order of it, what is stored, what the superuser reads, the audit row', async () => {
    const out = await create();
    expect(W.events).toEqual(['domains', 'mailboxes', 'aliases', 'CREATE', 'mailboxes', 'ensureLogin', 'imap', 'smtp', 'INSERT email_credentials', 'INSERT mailboxes', 'COMMIT', 'audit']);
    expect(mine()).toEqual([{ domain: D, local: 'shoshana', name: 'Shoshana R', password: expect.stringMatching(/^[A-Za-z0-9]{40}$/) }]);
    expect(mockDriver.setMailboxPassword).not.toHaveBeenCalled();
    const own = host.logins.get('yc-shoshana');
    expect(own).not.toBe(host.mailboxes.get('shoshana'));
    const [sender, ...others] = W.T.email_credentials;
    expect(others).toEqual([]);
    expect(sender).toEqual({
      id: 1, email: ADDRESS, provider: 'smtp', from_name: 'Shoshana R', smtp_host: 'smtp.host.test', smtp_port: 465, smtp_user: LOGIN, smtp_pass: expect.stringMatching(/^ENCv1/),
      smtp_secure: 1, credential_id: null, signature_html: null, signature_text: null, owner_user: null, bulk_ok: 0, events_driver: null, driver_config: null,
    });
    expect(decrypt(sender.smtp_pass)).toBe(own);
    expect(W.T.mailboxes).toHaveLength(1);
    expect(W.T.mailboxes[0]).toMatchObject({ address: ADDRESS, display_name: 'Shoshana R', imap_host: 'imap.host.test', imap_port: 994, imap_user: LOGIN, send_credential_id: 1, ingest_enabled: 0, active: 1 });
    expect(decrypt(W.T.mailboxes[0].imap_secret)).toBe(own);
    expect(out).toEqual({
      mailbox: { id: 1, address: ADDRESS, label: 'Shoshana R' },
      did: [
        HIDDEN,
        `A separate login for YisraCase, ${LOGIN}, was made at MailHost. It was tested: it can read the mailbox and sign in to send.`,
        'The mailbox is in YisraCase as #1, named Shoshana R. Reading is switched off, so no mail is read.',
        'A sender for the address (#1) was made and linked to the mailbox. It signs in with that same login.',
        NO_ACCESS,
      ],
    });
    expect(audit()).toEqual([['success', row({ outcome: 'success', mailbox_id: 1, imap_user: LOGIN, sender_id: 1, send_tries: 1, password: 'generated' })]]);
    expect(alert).not.toHaveBeenCalled();
  });
  test('a typed password is the one asked for, and said to be typed; an empty one is a generated one', async () => {
    const out = await create({ ...NEW, password: TYPED });
    expect(mine()[0].password).toBe(TYPED);
    expect(out.did[0]).toBe(CHOSEN);
    expect(audit()[0][1].password).toBe('typed');
    expect(decrypt(W.T.mailboxes[0].imap_secret)).not.toBe(TYPED);
    W.T.mailboxes = []; W.T.email_credentials = []; host.mailboxes.delete('shoshana'); host.logins.clear();
    expect((await create({ ...NEW, password: '' })).did[0]).toBe(HIDDEN);
    expect(mine()[1].password).toMatch(/^[A-Za-z0-9]{40}$/);
  });
  test('the name: absent or blank → the part before the @; else trimmed, one line, cut at 128, and at 64 for the sender', async () => {
    for (const [name, want] of [[undefined, 'shoshana'], [' \n ', 'shoshana'], [' A \n B ', 'A B'], ['x'.repeat(300), 'x'.repeat(128)]]) {
      W.T.mailboxes = []; W.T.email_credentials = []; host.mailboxes.delete('shoshana'); host.logins.clear();
      const out = await create({ ...AT, name });
      expect([mine().pop().name, W.T.mailboxes[0].display_name, out.mailbox.label, W.T.email_credentials[0].from_name]).toEqual([want, want, want, want.slice(0, 64)]);
    }
  });
  test('the address in any case, with spaces round it: one address, asked for in lower case', async () => {
    await create({ domain: ` ${D.toUpperCase()}`, local: 'ShoShana ' });
    expect(mine()[0]).toMatchObject(AT);
    expect(W.T.mailboxes[0].address).toBe(ADDRESS);
  });
  test.each(['smtp', 'gmail'])('a %s sender for the address that is there already is linked, not touched, and no second one is made', async (provider) => {
    const s = { id: 8, email: 'Shoshana@Example-Firm.test', provider, smtp_host: 'smtp.else.test', smtp_user: 'u', smtp_pass: 'k', bulk_ok: 0 };
    W.T.email_credentials = [{ ...s }];
    const out = await create();
    expect(W.T.email_credentials).toEqual([s]);
    expect(W.T.mailboxes[0].send_credential_id).toBe(8);
    expect(out.did[3]).toBe(`A sender for this address was there already (#8). The mailbox is linked to it, and the sender was left as it is.${NEEDS}`);
    expect(audit()[0][1].sender_id).toBe(8);
  });
  test.each([
    ['marketing', { bulk_ok: 1 }, 'is a marketing one, and a mailbox does not send through those.'],
    ['Pabbly', { provider: 'pabbly' }, 'sends through Pabbly, which a mailbox cannot use. Change that on the Senders tab, then link it on the mailbox\'s row.' + NEEDS],
    ['some other provider\'s', { provider: 'later' }, 'sends through later, which a mailbox cannot use. Change that on the Senders tab, then link it on the mailbox\'s row.' + NEEDS],
  ])('only a %s sender has the address: none made, none linked, and said', async (_, over, why) => {
    const s = { id: 8, email: ADDRESS, provider: 'smtp', smtp_host: 'h', smtp_user: 'u', smtp_pass: 'k', bulk_ok: 0, ...over };
    W.T.email_credentials = [{ ...s }];
    const out = await create();
    expect(W.T.email_credentials).toEqual([s]);
    expect(W.T.mailboxes[0].send_credential_id).toBeNull();
    expect(out.did[3]).toBe(`No sender was made or linked, so the mailbox cannot send from Comms: the sender with this address (#8) ${why}`);
    expect(audit()[0][1].sender_id).toBeNull();
  });
  test('the new mailbox is not listed, or not ready, at the first look: looked for once more', async () => {
    for (const early of [() => [entry('other')], () => [{ ...entry('shoshana'), whole: false, logins: [] }], () => [{ ...entry('shoshana'), active: false, logins: [] }], () => { throw provErr('PROVIDER_FAILED'); }]) {
      W.T.mailboxes = []; W.T.email_credentials = []; host.mailboxes.delete('shoshana'); host.logins.clear();
      let n = 0;
      const was = mockDriver.listMailboxes.getMockImplementation();
      mockDriver.listMailboxes.mockImplementation(async (...a) => (++n === 2 ? early() : was(...a)));
      expect((await create()).did[0]).toBe(HIDDEN);
      expect(n).toBe(3);
      mockDriver.listMailboxes.mockImplementation(was);
    }
    expect(mine()).toHaveLength(4);
  });
  test('a deadlock while saving: the whole of it is run once more, and one of everything is stored', async () => {
    let n = 0;
    W.before = (sql) => { if (/^INSERT INTO mailboxes/.test(sql) && ++n === 1) throw Object.assign(new Error('dead'), { code: 'ER_LOCK_DEADLOCK' }); };
    await create();
    expect([W.T.mailboxes.length, W.T.email_credentials.length, W.T.mailboxes[0].send_credential_id, mine().length]).toEqual([1, 1, 1, 1]);
  });
  test('the audit row fails: still a success', async () => {
    W.before = (sql) => { if (/INSERT INTO admin_audit_log/.test(sql)) throw new Error('gone'); };
    expect((await create()).mailbox.id).toBe(1);
  });
});

describe('refused before anything is asked for', () => {
  afterEach(() => {
    expect(mockDriver.createMailbox).not.toHaveBeenCalled();
    expect(mockDriver.ensureLogin).not.toHaveBeenCalled();
    expect(W.events.filter((e) => /INSERT|UPDATE/.test(e))).toEqual([]);
  });
  const refusal = (status, message) => ({ status, message, done: [], not_done: NOT_CREATED });
  const audited = (outcome, password = 'generated') => [outcome, row({ outcome, mailbox_id: null, at_provider: 'not_created', password })];

  test('the address is here, as anything, on or off: 409, the provider not asked', async () => {
    for (const [over, what] of [[{}, 'mailbox #5'], [{ address: ADDRESS.toUpperCase() }, 'mailbox #5'], [{ alias_of: 4 }, 'send-as address #5'], [{ active: 0 }, 'mailbox #5 (switched off)']]) {
      W.T.mailboxes = [existing(over)];
      await failed({ ...NEW, password: TYPED }, refusal(409, `${ADDRESS} is already in YisraCase, as ${what}.`), audited('refused', 'typed'));
    }
    expect(W.events.filter((e) => e !== 'audit')).toEqual([]);
  });
  test('it is a mailbox there: 409, and where to add it; an alias there: 409', async () => {
    host.mailboxes.set('shoshana', 'x');
    await failed(NEW, refusal(409, `${ADDRESS} is already a mailbox at MailHost. ${ADD_IT}`), audited('refused'));
    host.mailboxes.delete('shoshana'); host.aliases.push('shoshana');
    await failed(NEW, refusal(409, `${ADDRESS} is an alias at MailHost, so no mailbox can be created with that address.`), audited('refused'));
  });
  test('it is an extra login on another mailbox there: 409, and which one', async () => {
    mockDriver.listMailboxes.mockResolvedValueOnce([entry('first', { logins: [{ address: `yc-first@${D}`, local: 'yc-first' }] }), entry('other', { logins: [{ address: `yc-other@${D}`, local: 'yc-other' }, { address: ADDRESS, local: 'shoshana' }] })]);
    await failed(NEW, refusal(409, `${ADDRESS} is an extra login on other@${D} at MailHost, so no mailbox can be created with that address.`), audited('refused'));
  });
  test('the domain is not there, or not active', async () => {
    host.domains[1].active = false;
    await failed(NEW, refusal(409, `MailHost does not show the domain ${D} as active, so no mailbox can be created there.`), audited('refused'));
    host.domains.pop();
    await failed(NEW, refusal(409, `MailHost does not list the domain ${D}.`), audited('refused'));
  });
  test('a list that failed, or with an entry that does not say what it is: "could not be read", never "not there"', async () => {
    const unread = refusal(502, `What MailHost says about ${ADDRESS} could not be read. Try again.`);
    for (const [fn, nameless] of [['listDomains', [{ name: '', active: true }]], ['listMailboxes', [entry('other'), { ...entry('x'), address: '' }]], ['listAliases', [{ address: '', local: '', destinations: [] }]]]) {
      mockDriver[fn].mockRejectedValueOnce(provErr('PROVIDER_FAILED'));
      await failed(NEW, unread, audited('failed'));
      mockDriver[fn].mockResolvedValueOnce(nameless);
      await failed(NEW, unread, audited('failed'));
      mockDriver[fn].mockRejectedValueOnce(provErr('PROVIDER_UNREACHABLE'));
      await failed(NEW, refusal(502, 'MailHost did not answer.'), audited('failed'));
    }
  });
  test('an entry that does not say what it is does not hide one that does', async () => {
    mockDriver.listMailboxes.mockResolvedValueOnce([{ ...entry('x'), address: '' }, entry('shoshana')]);
    expect((await failure()).status).toBe(409);
  });
  test('no credential is chosen: in words', async () => {
    mockDriver.listDomains.mockRejectedValueOnce(provErr('PROVIDER_CREDENTIAL_MISSING'));
    await failed(NEW, refusal(409, 'No MailHost credential is chosen yet. Pick one in YisraCase Config → System → Integrations → Mail provider credential.'), audited('refused'));
  });
  test('a body that is not one: 400 with no query, no lock, no audit row, and nothing of it quoted', async () => {
    W.before = () => { throw new Error('a query'); };
    const NOT_TEXT = [[TYPED], { a: 1 }, 5, 0, true, false, null];
    const cases = [
      [null, /^this call takes domain and local/], [[], /^this call/], ['x', /^this call/], [{ ...NEW, is_internal: true }, /^this call/], [{ ...NEW, forwarding_to: 'a@b.test' }, /^this call/],
      ...['domain', 'local', 'name', 'password'].flatMap((k) => NOT_TEXT.map((v) => [{ ...NEW, [k]: v }, new RegExp(`^${k} must be text$`)])),
      ...[{}, { domain: D }, { local: 'a' }, { ...AT, local: '..' }, { ...AT, local: 'a/b' }, { ...AT, local: '' }, { ...AT, local: 'activate' }, { ...AT, domain: 'nodot' }, { ...AT, domain: `${'a.'.repeat(80)}test` }].map((b) => [b, /^That is not a mailbox address YisraCase can add\.$/]),
      ...['yc-shoshana', ' YC-x', 'yc-other-a1b2'].map((local) => [{ ...AT, local }, /^A mailbox name cannot start with yc-/]),
      ...['short', '1234567', ' leading-space', 'trailing-space ', 'x'.repeat(129), 'with\u0007bell'].map((password) => [{ ...NEW, password }, { test: (m) => m === RULE }]),
    ];
    for (const [body, says] of cases) {
      const e = await failure(body);
      expect([body, e.status, says.test(e.message), e.done]).toEqual([body, 400, true, undefined]);
    }
    expect(W.conns).toEqual([]);
  });
  test('eight characters is enough, and a name that only holds "yc" is a name', async () => {
    W.T.mailboxes = [existing({ address: `ycarmi@${D}` })];
    expect((await failure({ ...AT, local: 'ycarmi', password: '12345678' })).status).toBe(409);
  });
});

describe('the create itself', () => {
  afterEach(() => { expect(mockDriver.createMailbox).toHaveBeenCalledTimes(1); });
  const refusedAs = (status, message, not_done = NOT_CREATED, at_provider = 'not_created') => [{ status, message, done: [], not_done }, [status < 500 ? 'refused' : 'failed', row({ outcome: status < 500 ? 'refused' : 'failed', mailbox_id: null, at_provider, password: 'generated' })]];

  test.each([
    [{ code: 'PROVIDER_REFUSED', httpStatus: 400, message: 'MailHost answered 400: bad request' }, 409, `MailHost refused to create ${ADDRESS} (MailHost answered 400: bad request). It does not say why. The likely causes: the address is taken, the name is not allowed, or the password was refused.`],
    [{ code: 'PROVIDER_REFUSED', httpStatus: 429, message: 'MailHost answered 429' }, 502, `MailHost refused to create ${ADDRESS} (MailHost answered 429).`],
    [{ code: 'PROVIDER_NOT_FOUND', httpStatus: 404 }, 409, `MailHost does not list the domain ${D} any more.`],
    [{ code: 'PROVIDER_UNAUTHORIZED', httpStatus: 401 }, 502, 'MailHost did not accept YisraCase\'s credential. Check it in Connections.'],
  ])('refused: nothing was made, nothing looked for (%o)', async ({ code, ...over }, status, message) => {
    mockDriver.createMailbox.mockRejectedValueOnce(provErr(code, over));
    await failed(NEW, ...refusedAs(status, message));
    expect(W.events.filter((e) => e !== 'audit')).toEqual(['domains', 'mailboxes', 'aliases']);
    expect(alert).not.toHaveBeenCalled();
  });
  test('it could not even be sent (our database): a plain sentence, nothing made', async () => {
    mockDriver.createMailbox.mockRejectedValueOnce(new Error('SELECT secret'));
    await failed(NEW, ...refusedAs(500, 'Something went wrong.'));
  });

  describe('no clear answer', () => {
    test('found, generated: no password is set, and it goes on; it may be someone else\'s, and that is said', async () => {
      mockDriver.createMailbox.mockImplementation(lost(true));
      expect((await create()).did[0]).toBe(THEIRS);
      expect(audit()).toEqual([['success', row({ outcome: 'success', mailbox_id: 1, imap_user: LOGIN, sender_id: 1, send_tries: 1, password: 'generated', create_confirmed: false })]]);
      expect(mockDriver.setMailboxPassword).not.toHaveBeenCalled();
      expect(W.T.mailboxes).toHaveLength(1);
    });
    test('found, typed: that password is set once, then it goes on', async () => {
      mockDriver.createMailbox.mockImplementation(lost(true));
      const out = await create({ ...NEW, password: TYPED });
      expect(mockDriver.setMailboxPassword.mock.calls.map(([, a]) => a)).toEqual([{ ...AT, password: TYPED }]);
      expect(out.did[0]).toBe(`${TOOK} and set the password you typed.`);
      expect(audit()[0][1].create_confirmed).toBe(false);
      expect(audit()[0][1]).not.toHaveProperty('password_confirmed');
    });
    test('found, typed, and the setting fails: it goes on, and says that the password was not confirmed', async () => {
      mockDriver.createMailbox.mockImplementation(lost(true));
      mockDriver.setMailboxPassword.mockRejectedValue(provErr('PROVIDER_UNREACHABLE', { ambiguous: true }));
      const out = await create({ ...NEW, password: TYPED });
      expect(mockDriver.setMailboxPassword).toHaveBeenCalledTimes(1);
      expect(out.did[0]).toBe(`${TOOK} and tried to set the password you typed. MailHost did not confirm that password: if it does not work, set it again there.`);
      expect(audit()[0][1].password_confirmed).toBe(false);
      expect(W.T.mailboxes).toHaveLength(1);
    });
    test('found only at the second look', async () => {
      mockDriver.createMailbox.mockImplementation(async (_, a) => {
        mockDriver.listMailboxes.mockImplementationOnce(async () => { host.mailboxes.set(a.local, a.password); return [entry('other')]; });
        throw provErr('PROVIDER_FAILED', { httpStatus: 502, ambiguous: true });
      });
      expect((await create()).did[0]).toBe(THEIRS);
    });
    test('found, and a later step fails: the same sentence, and the doubt in the audit', async () => {
      mockDriver.createMailbox.mockImplementation(lost(true));
      imap.listFolders.mockRejectedValue(new Error('no'));
      await failed(NEW, { status: 502, message: `The new login could not read mail at MailHost. ${POINTER}`, done: [THEIRS], not_done: NOT_IN },
        ['failed', row({ outcome: 'failed', mailbox_id: null, at_provider: 'created', password: 'generated', create_confirmed: false })]);
    });
    test('not found, twice: not created as far as can be seen; no login, no alert', async () => {
      mockDriver.createMailbox.mockImplementation(lost(false));
      await failed(NEW, ...refusedAs(502, `MailHost did not confirm that it created ${ADDRESS}, and does not list it: as far as YisraCase can see it was not created. Pressing the button again is safe.`, NOT_SEEN, 'not_seen'));
      expect(mockDriver.listMailboxes).toHaveBeenCalledTimes(3);
      expect(mockDriver.ensureLogin).not.toHaveBeenCalled();
      expect(alert).not.toHaveBeenCalled();
    });
    test('the last look cannot tell (a failure, an entry that does not say what it is): unknown, alerted, nothing claimed', async () => {
      const says = `YisraCase could not confirm whether ${ADDRESS} was created at MailHost. It is not in YisraCase. Reload the page and look under "At the mail provider" in Admin → Channels: if it is listed there, it was created, and "Add to YisraCase" beside it brings it in; if not, press the button again.`;
      for (const last of [async () => { throw provErr('PROVIDER_UNREACHABLE'); }, async () => [{ ...entry('x'), address: '' }]]) {
        mockDriver.createMailbox.mockClear(); alert.mockClear();
        mockDriver.createMailbox.mockImplementation(async () => {
          mockDriver.listMailboxes.mockImplementationOnce(async () => [entry('other')]).mockImplementationOnce(last);
          throw provErr('PROVIDER_UNREACHABLE', { ambiguous: true });
        });
        await failed({ ...NEW, password: TYPED }, { status: 502, message: says, done: [], not_done: [] },
          ['unknown', row({ outcome: 'unknown', mailbox_id: null, at_provider: 'unknown', password: 'typed' })]);
        expect(alert.mock.calls.map(([, o]) => [o.severity, o.kind, o.group_key, o.message])).toEqual([['warning', 'mailbox_create', `app:mailbox_create:${ADDRESS}`, says]]);
        expect(mockDriver.setMailboxPassword).not.toHaveBeenCalled();
        expect(mockDriver.ensureLogin).not.toHaveBeenCalled();
      }
    });
    test('the first look fails, the second sees none: that one counts', async () => {
      mockDriver.createMailbox.mockImplementation(async () => {
        mockDriver.listMailboxes.mockRejectedValueOnce(provErr('PROVIDER_UNREACHABLE'));
        throw provErr('PROVIDER_UNREACHABLE', { ambiguous: true });
      });
      expect(await failure()).toMatchObject({ status: 502, not_done: NOT_SEEN });
    });
  });
});

describe('created there, and not brought in', () => {
  const at = (over = {}) => ['failed', row({ outcome: 'failed', mailbox_id: null, at_provider: 'created', password: 'generated', ...over })];
  const still = () => { expect(host.mailboxes.has('shoshana')).toBe(true); expect([W.T.mailboxes, W.T.email_credentials]).toEqual([[], []]); };
  /** Create again is refused with the way on; Add brings it in. */
  const goOn = async () => {
    W.before = null; W.commit = null; host.fresh = {};
    imap.listFolders.mockResolvedValue({ folders: [] });
    expect(await failure()).toMatchObject({ status: 409, message: `${ADDRESS} is already a mailbox at MailHost. ${ADD_IT}`, not_done: NOT_CREATED });
    expect(mine()).toHaveLength(1);
    await addProviderMailbox(W.db, AT, ACTOR, { pauseMs: 1, timeoutMs: 200 });
    expect([W.T.mailboxes.length, W.T.email_credentials.length, W.T.mailboxes[0].send_credential_id]).toEqual([1, 1, 1]);
    expect([...host.logins.keys()].map((l) => `${l}@${D}`)).toEqual([W.T.mailboxes[0].imap_user]);
  };

  test('the login cannot sign in: taken back; the mailbox stays; who knows its password', async () => {
    imap.listFolders.mockRejectedValue(new Error('no'));
    await failed(NEW, { status: 502, message: `The new login could not read mail at MailHost. ${POINTER}`, done: [HIDDEN], not_done: NOT_IN }, at());
    still();
    expect(host.logins.size).toBe(0);
    await goOn();
  });
  test('the same with a typed password, and a login that cannot be taken back', async () => {
    imap.listFolders.mockRejectedValue(new Error('no'));
    mockDriver.removeLogin.mockRejectedValueOnce(provErr('PROVIDER_UNREACHABLE')).mockRejectedValueOnce(provErr('PROVIDER_UNREACHABLE'));
    await failed({ ...NEW, password: TYPED }, { status: 502, message: `The new login could not read mail at MailHost. ${POINTER}`, done: [CHOSEN, LEFT], not_done: NOT_IN }, at({ password: 'typed', left_login: LOGIN }));
    await goOn();
  });
  test('it is never listed, or never ready: said as "yet"', async () => {
    host.fresh = { address: `shoshana2@${D}` };
    await failed(NEW, { status: 409, message: `MailHost does not list ${ADDRESS} yet. ${POINTER}`, done: [HIDDEN], not_done: NOT_IN }, at());
    still();
    await goOn();
  });
  test('it may not be read over IMAP there', async () => {
    host.fresh = { mayReadImap: false };
    await failed(NEW, { status: 409, message: `${ADDRESS} cannot be added as it is set up at MailHost: it may not be read over IMAP. Change that at MailHost. ${POINTER}`, done: [HIDDEN], not_done: NOT_IN }, at());
    still();
  });
  test.each([['the sender', /^INSERT INTO email_credentials/], ['the row', /^INSERT INTO mailboxes/], ['the sender\'s own check', /FOR SHARE$/]])('%s cannot be saved: neither is there, the login taken back', async (_, re) => {
    W.before = (sql) => { if (re.test(sql)) throw new Error('disk'); };
    await failed(NEW, { status: 500, message: `The mailbox could not be saved in YisraCase. ${POINTER}`, done: [HIDDEN], not_done: NOT_IN }, at());
    still();
    expect(host.logins.size).toBe(0);
    await goOn();
  });
  test('the sender is held to the sender editor\'s rules: one that lacks a field is not stored, nor the row', async () => {
    const was = mockDriver.smtp;
    mockDriver.smtp = { ...was, host: '' };
    try {
      await failed(NEW, { status: 400, message: `smtp_host is required when provider=smtp ${POINTER}`, done: [HIDDEN], not_done: NOT_IN }, at());
    } finally { mockDriver.smtp = was; }
    still();
  });
  test('a second deadlock is a failure like any other', async () => {
    W.before = (sql) => { if (/^INSERT INTO mailboxes/.test(sql)) throw Object.assign(new Error('dead'), { code: 'ER_LOCK_DEADLOCK' }); };
    expect(await failure()).toMatchObject({ status: 500, done: [HIDDEN], not_done: NOT_IN });
    still();
  });
  test('somebody added the row by hand meanwhile: that row stands, and it is not said to be missing', async () => {
    imap.listFolders.mockImplementation(async () => { W.T.mailboxes = [existing()]; return { folders: [] }; });
    await failed(NEW, { status: 409, message: `${ADDRESS} is already in YisraCase, as mailbox #5.`, done: [HIDDEN], not_done: [`${ADDRESS} was not added to YisraCase by this press.`, 'No sender was made for it.'] }, at());
    expect(W.T.mailboxes).toEqual([existing()]);
    expect(W.T.email_credentials).toEqual([]);
  });
  test('the same, and the login cannot be taken back: still not said to be missing', async () => {
    imap.listFolders.mockImplementation(async () => { W.T.mailboxes = [existing()]; return { folders: [] }; });
    mockDriver.removeLogin.mockRejectedValue(provErr('PROVIDER_UNREACHABLE'));
    await failed(NEW, { status: 409, message: `${ADDRESS} is already in YisraCase, as mailbox #5.`, done: [HIDDEN, LEFT], not_done: [`${ADDRESS} was not added to YisraCase by this press.`, 'No sender was made for it.'] }, at({ left_login: LOGIN }));
  });
  test('the same, seen only by the insert itself', async () => {
    W.before = (sql) => { if (/^INSERT INTO mailboxes/.test(sql)) W.T.mailboxes.push(existing()); };
    await failed(NEW, { status: 409, message: `a mailbox with address ${ADDRESS} already exists`, done: [HIDDEN], not_done: [`${ADDRESS} was not added to YisraCase by this press.`, 'No sender was made for it.'] }, at());
  });
  test('another refusal of the insert does not say that it is here', async () => {
    W.before = (sql) => { if (/^INSERT INTO mailboxes/.test(sql)) throw Object.assign(new Error('fk'), { code: 'ER_NO_REFERENCED_ROW_2' }); };
    await failed(NEW, { status: 400, message: `send_credential_id 1 is not an email_credentials row ${POINTER}`, done: [HIDDEN], not_done: NOT_IN }, at());
    still();
  });
  test('once it exists there, no sentence says to try again: Add is the way on', async () => {
    const reset = () => { W.T.mailboxes = []; W.T.email_credentials = []; host.mailboxes.delete('shoshana'); host.logins.clear(); };
    host.fresh = { whole: false };
    await failed(NEW, { status: 502, message: `What MailHost says about ${ADDRESS} could not be read. ${POINTER}`, done: [HIDDEN], not_done: NOT_IN }, at());
    reset(); host.fresh = {};
    imap.listFolders.mockImplementationOnce(async () => { W.T.email_credentials = [{ id: 9, email: 'else@other.test', provider: 'smtp', smtp_user: LOGIN, bulk_ok: 0 }]; return { folders: [] }; });
    await failed(NEW, { status: 409, message: `Something else in YisraCase took the login ${LOGIN} meanwhile. ${POINTER}`, done: [HIDDEN, LEFT], not_done: NOT_IN }, at({ left_login: LOGIN }));
  });
  test('an error nobody foresaw: a plain sentence, and still what exists', async () => {
    mockDriver.ensureLogin.mockRejectedValue(new Error('SELECT secret'));
    await failed(NEW, { status: 500, message: `Something went wrong. ${POINTER}`, done: [HIDDEN], not_done: NOT_IN }, at());
  });
  test('the commit\'s answer is lost: landed = a success with its sender; cannot be told = unknown, nothing touched', async () => {
    const gone = () => Object.assign(new Error('gone'), { code: 'PROTOCOL_CONNECTION_LOST' });
    W.commit = async (landed) => { landed(); throw gone(); };
    const out = await create();
    expect(out.did[3]).toMatch(/^A sender for the address \(#1\) was made and linked/);
    expect(audit()[0][1]).toMatchObject({ mailbox_id: 1, sender_id: 1 });

    W.T.mailboxes = []; W.T.email_credentials = []; host.mailboxes.delete('shoshana'); host.logins.clear();
    W.commit = async () => { W.before = (sql) => { if (/FROM mailboxes WHERE address = \? LIMIT 1 FOR UPDATE/.test(sql)) throw new Error('gone'); }; throw gone(); };
    await failed(NEW, {
      status: 500,
      message: `YisraCase could not confirm whether ${ADDRESS} was added. Reload the page: if it is in the list of mailboxes, it was added; if not, bring it in with "Add to YisraCase", beside it under "At the mail provider".`,
      done: [HIDDEN, `A login for YisraCase, ${LOGIN}, was made at MailHost and left there.`], not_done: [],
    }, ['unknown', row({ outcome: 'unknown', mailbox_id: null, at_provider: 'created', password: 'generated', left_login: LOGIN })]);
    expect(mockDriver.removeLogin).not.toHaveBeenCalled();
    expect(alert.mock.calls.map(([, o]) => o.severity)).toEqual(['error']);
  });
});

// The real run of 2026-12-28: the reading servers took the new login at once, the sending ones minutes later.
describe('the new login is refused by the sending servers at first', () => {
  const refused = () => Object.assign(new Error('Invalid login: 535 5.7.8 Authentication credentials invalid'), { code: 'EAUTH', responseCode: 535 });
  const late = () => Object.assign(new Error('late'), { code: 'ETIMEDOUT' });
  const SCHEDULE = [3000, 5000, 7000, 10000, 15000, 20000];
  const BOUND = 30000;                          // each try's own time limit
  const CANNOT_SEND = { status: 502, message: `The new login could not sign in to send at MailHost. ${POINTER}`, done: [HIDDEN], not_done: NOT_IN };
  /** The service's own pauses, in order, none of them waited for. */
  const pauses = () => {
    const seen = []; const real = global.setTimeout;
    jest.spyOn(global, 'setTimeout').mockImplementation((fn, ms, ...a) => {
      if (ms === BOUND) return real(fn, ms, ...a);
      seen.push(ms);
      return real(fn, 0, ...a);
    });
    return seen;
  };
  /** The n-th sign-in to send ends as script[n] says (null = it is let in); past the end, as the last one. */
  const answer = (...script) => { let n = 0; smtp.verify.mockImplementation(async () => { const e = script[Math.min(n++, script.length - 1)]; if (e) throw e(); return true; }); };
  const tries = () => smtp.verify.mock.calls.length;
  const plain = (body = NEW) => createProviderMailbox(W.db, body, ACTOR);       // the service's own waits

  test.each([1, 2, 3, 4, 5, 6, 7])('let in on try %i: created, after the pauses before it and no more; the number is in the audit row alone', async (n) => {
    const seen = pauses();
    answer(...Array(n - 1).fill(refused), null);
    const out = await plain();
    expect([tries(), seen]).toEqual([n, SCHEDULE.slice(0, n - 1)]);
    expect(audit()).toEqual([['success', row({ outcome: 'success', mailbox_id: 1, imap_user: LOGIN, sender_id: 1, send_tries: n, password: 'generated' })]]);
    expect([mine().length, mockDriver.ensureLogin.mock.calls.length, imap.listFolders.mock.calls.length]).toEqual([1, 1, 1]);
    expect(out.did[1]).toBe(`A separate login for YisraCase, ${LOGIN}, was made at MailHost. It was tested: it can read the mailbox and sign in to send.`);
    expect(JSON.stringify(out)).not.toMatch(/tries/);
  });
  test('refused to the end, 60 s: the login taken back, nothing added, no sender kept, the same words as ever', async () => {
    const seen = pauses();
    answer(refused);
    await expect(plain()).rejects.toMatchObject(CANNOT_SEND);
    expect([tries(), seen, seen.reduce((a, b) => a + b)]).toEqual([7, SCHEDULE, 60000]);
    expect([W.T.mailboxes, W.T.email_credentials, host.logins.size, host.mailboxes.has('shoshana')]).toEqual([[], [], 0, true]);
    expect(audit()).toEqual([['failed', row({ outcome: 'failed', mailbox_id: null, at_provider: 'created', password: 'generated' })]]);
    expect(alert).not.toHaveBeenCalled();
  });
  test.each([['its 535 alone', { responseCode: 535 }], ['its code alone', { code: 'EAUTH' }]])('a refusal known by %s is one too', async (_, how) => {
    pauses();
    answer(() => Object.assign(new Error('no'), how));
    await expect(plain()).rejects.toMatchObject(CANNOT_SEND);
    expect(tries()).toBe(7);
  });
  test.each([['a timeout', late], ['no code at all', () => new Error('no')], ['another answer of the server', () => Object.assign(new Error('busy'), { code: 'ECONNECTION', responseCode: 421 })]])('any other failure keeps two tries: %s', async (_, how) => {
    const seen = pauses();
    answer(how);
    await expect(plain()).rejects.toMatchObject(CANNOT_SEND);
    expect([tries(), seen]).toEqual([2, [3000]]);
  });
  test('a try that never answers is cut off, and counts as such a failure', async () => {
    smtp.verify.mockImplementation(() => new Promise(() => {}));
    await expect(createProviderMailbox(W.db, NEW, ACTOR, { pauseMs: 1, timeoutMs: 20, sendWaits: [1, 1, 1] })).rejects.toMatchObject(CANNOT_SEND);
    expect(tries()).toBe(2);
  });
  test('both kinds: another failure is forgiven once in all, whatever refusals come between', async () => {
    pauses();
    answer(refused, late, refused, null);
    await plain();
    expect([tries(), audit()[0][1].send_tries]).toEqual([4, 4]);
    W.T.mailboxes = []; W.T.email_credentials = []; host.mailboxes.delete('shoshana'); host.logins.clear(); smtp.verify.mockClear();
    answer(late, refused, late, null);
    await expect(plain()).rejects.toMatchObject(CANNOT_SEND);
    expect(tries()).toBe(3);
  });
  test('the sign-in to read is not waited for: two tries, whatever it answers', async () => {
    const seen = pauses();
    imap.listFolders.mockRejectedValue(refused());
    await expect(plain()).rejects.toMatchObject({ message: `The new login could not read mail at MailHost. ${POINTER}` });
    expect([imap.listFolders.mock.calls.length, tries(), seen]).toEqual([2, 0, [3000]]);
  });
  test('the address is held through the wait: a Create and an Add meanwhile are refused, and change nothing', async () => {
    const real = global.setTimeout; let go = null;
    jest.spyOn(global, 'setTimeout').mockImplementation((fn, ms, ...a) => { if (ms === 3000) { go = fn; return 0; } return real(fn, ms, ...a); });
    answer(refused, null);
    const first = plain();
    for (let i = 0; i < 200 && !go; i++) await new Promise((r) => real(r, 1));
    expect([typeof go, tries(), W.locks.size]).toEqual(['function', 1, 1]);
    const opts = { pauseMs: 1, timeoutMs: 200 };
    const busy = { status: 409, message: `${ADDRESS} is being added right now. Wait a minute, then reload the page.` };
    const [again, add] = await Promise.allSettled([createProviderMailbox(W.db, NEW, ACTOR, opts), addProviderMailbox(W.db, AT, ACTOR, opts)]);
    expect([again.status, add.status]).toEqual(['rejected', 'rejected']);
    expect(again.reason).toMatchObject({ ...busy, done: [], not_done: NOT_CREATED });
    expect(add.reason).toMatchObject(busy);
    expect([W.T.mailboxes.length, tries(), W.locks.size]).toEqual([0, 1, 1]);
    go();
    expect((await first).mailbox.id).toBe(1);
    expect([mine().length, mockDriver.ensureLogin.mock.calls.length, host.logins.size, W.T.mailboxes.length, W.T.email_credentials.length, W.locks.size]).toEqual([1, 1, 1, 1, 1, 0]);
  });
  test('Add and "Renew the login" are as they were: two tries, 3 s apart, and no number in the audit row', async () => {
    const seen = pauses();
    host.mailboxes.set('shoshana', 'x');
    answer(refused);
    await expect(addProviderMailbox(W.db, AT, ACTOR)).rejects.toMatchObject({ message: 'The new login could not sign in to send at MailHost.' });
    expect([tries(), seen]).toEqual([2, [3000]]);
    answer(null);
    await addProviderMailbox(W.db, AT, ACTOR);
    expect(audit()[1]).toEqual(['success', { action: 'mailbox_provider_add', address: ADDRESS, outcome: 'success', mailbox_id: 1, imap_user: LOGIN, sender_id: 1 }]);

    Object.assign(W.T.mailboxes[0], { send_credential_id: 8 });
    W.T.email_credentials = [{ id: 8, email: ADDRESS, provider: 'smtp', smtp_host: 'smtp.host.test', smtp_port: 465, smtp_user: 'x', smtp_pass: 'k', bulk_ok: 0 }];
    mockDriver.getMailbox.mockResolvedValue({ address: ADDRESS, logins: [] });
    smtp.verify.mockClear(); seen.length = 0;
    answer(refused);
    await expect(adoptProviderLogin(W.db, 1, ACTOR)).rejects.toMatchObject({ message: 'The new login could not sign in to send at MailHost. The mailbox settings were not changed.' });
    expect([tries(), seen]).toEqual([2, [3000]]);
  });
});

test('one at a time per address, an Add included', async () => {
  const add = () => addProviderMailbox(W.db, AT, ACTOR, { pauseMs: 1, timeoutMs: 200 });
  const busy = { status: 409, message: `${ADDRESS} is being added right now. Wait a minute, then reload the page.` };
  let out = await Promise.allSettled([create(), create({ ...NEW, local: 'SHOSHANA' }), add()]);
  expect(out.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'rejected']);
  expect(out[1].reason).toMatchObject({ ...busy, done: [], not_done: NOT_CREATED });
  expect(out[2].reason).toMatchObject(busy);
  W.T.mailboxes = []; W.T.email_credentials = [];
  out = await Promise.allSettled([add(), create()]);
  expect(out.map((r) => r.status)).toEqual(['fulfilled', 'rejected']);
  expect(mine()).toHaveLength(1);
});

describe('POST /api/mail-provider/mailboxes', () => {
  let server; let base; let bodies;
  beforeAll(async () => {
    const app = express();
    app.use(express.json({ strict: false }));
    app.use((req, res, next) => { req.db = W.db; next(); });
    app.use(router);
    await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => { await new Promise((r) => server.close(r)); });
  beforeEach(() => {
    bodies = [];
    W.before = (sql, p) => { if (/jwt_api_audit_log/.test(sql)) bodies.push(JSON.stringify(p)); };
  });

  const tok = (user, roles = [], more = {}) => jwt.sign({ sub: String(user), username: `u${user}`, user_auth: 'authorized', roles, aud: 'staff', ...more }, process.env.JWT_SECRET);
  const VIEWING = { view_as: true, view_as_mode: 'live', act: { sub: '7', username: 'root' } };
  async function call({ t = tok(6, ['su']), elev = mintElevationToken(6), body = NEW, key } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (t && !key) headers.Authorization = `Bearer ${t}`;
    if (elev) headers['X-SU-Elevation'] = elev;
    if (key) headers['x-api-key'] = key;
    const r = await fetch(`${base}/api/mail-provider/mailboxes`, { method: 'POST', headers, body: JSON.stringify(body) });
    const text = await r.text();
    answers.push(text);
    return { status: r.status, json: JSON.parse(text) };
  }
  const idle = () => { expect(mockDriver.listDomains).not.toHaveBeenCalled(); expect(mockDriver.createMailbox).not.toHaveBeenCalled(); expect(W.T.mailboxes).toEqual([]); };

  test('an elevated superuser: the mailbox and what was done, audited as them; the password in neither log', async () => {
    const r = await call({ body: { ...NEW, password: TYPED } });
    expect(r).toMatchObject({ status: 200, json: { status: 'success', mailbox: { id: 1, address: ADDRESS, label: 'Shoshana R' } } });
    expect(Object.keys(r.json)).toEqual(['status', 'mailbox', 'did']);
    expect(host.mailboxes.get('shoshana')).toBe(TYPED);
    expect(W.T.admin_audit_log.map((a) => [a.tool, a.user_id, a.username, a.route, a.method, a.status])).toEqual([['mailboxes', '6', 'u6', '/api/mail-provider/mailboxes', 'POST', 'success']]);
    expect(bodies.length).toBeGreaterThan(0);
    expect(bodies.join()).toContain('[secret]');
    expect(bodies.join()).not.toContain(TYPED);
    expect(bodies.join()).not.toContain('Shoshana R');
  });
  test('a failed press: what was done and what was not', async () => {
    mockDriver.createMailbox.mockRejectedValueOnce(provErr('PROVIDER_REFUSED', { httpStatus: 400, message: 'no' }));
    const r = await call();
    expect(r.status).toBe(409);
    expect(r.json).toEqual({ status: 'error', message: expect.stringMatching(/^MailHost refused to create/), done: [], not_done: NOT_CREATED });
  });
  // One caller who fails every gate; each gate passed in turn names the next one.
  test('the gates, in order', async () => {
    const bad = { body: { ...NEW, local: '%' }, elev: null };
    expect((await call({ ...bad, t: null })).status).toBe(401);
    expect(await call({ ...bad, key: process.env.INTERNAL_API_KEY })).toMatchObject({ status: 403, json: { message: expect.stringMatching(/signed-in user/) } });
    expect(await call({ ...bad, t: tok(9, ['su'], VIEWING) })).toEqual({ status: 403, json: { status: 'error', code: 'not_as_someone_else', message: 'A mailbox cannot be created while you are viewing as someone else. Sign in as yourself.' } });
    expect(await call({ ...bad, t: tok(9, ['su']) })).toMatchObject({ status: 400, json: { message: 'That is not a mailbox address YisraCase can add.' } });
    expect(await call({ elev: null, t: tok(9, ['su']) })).toMatchObject({ status: 403, json: { message: 'Superuser access required' } });
    expect(await call({ elev: null })).toMatchObject({ status: 401, json: { code: 'elevation_required' } });
    expect(await call({ elev: mintElevationToken(9) })).toMatchObject({ status: 401, json: { code: 'elevation_required' } });
    idle();
    expect((await call()).status).toBe(200);
  });
  test('every field is text, and there are no others: 400 before any query of ours', async () => {
    const asked = [];
    W.before = (sql) => { if (!/jwt_api_audit_log/.test(sql)) asked.push(sql); };
    for (const k of ['domain', 'local', 'name', 'password']) for (const v of [[], [TYPED], { a: 1 }, 5, 0, null, true]) expect([k, v, (await call({ body: { ...NEW, [k]: v } })).status]).toEqual([k, v, 400]);
    for (const body of [[], [NEW], 'x', 5, {}, { ...NEW, may_send: true }, { ...NEW, password: 'short' }, { ...NEW, local: 'yc-a' }]) expect([body, (await call({ body })).status]).toEqual([body, 400]);
    expect(asked).toEqual([]);
    idle();
  });
  test('a long hostile text in any field is judged at once', async () => {
    const t0 = Date.now();
    for (const body of [{ ...NEW, local: `${'a.'.repeat(20000)}!` }, { ...NEW, domain: `${'a-'.repeat(20000)}!` }, { ...NEW, name: `${' x'.repeat(20000)}` , local: '%' }, { ...NEW, password: `${' '.repeat(40000)}x` }]) expect((await call({ body })).status).toBe(400);
    expect(Date.now() - t0).toBeLessThan(2000);
  });
  test('ten presses in five minutes, per person, apart from Add\'s; a refused gate does not count', async () => {
    W.T.mailboxes = [existing()];
    for (let i = 0; i < 12; i++) await call({ elev: null });
    for (let i = 0; i < 10; i++) expect((await call()).status).toBe(409);
    expect(await call()).toMatchObject({ status: 429, json: { message: 'Too many mailboxes created in a short time. Wait five minutes and try again.' } });
    W.T.users.find((u) => u.user === 5).roles = 'su';
    expect((await call({ t: tok(5, ['su']), elev: mintElevationToken(5) })).status).toBe(409);
    const add = await fetch(`${base}/api/mail-provider/domains/${D}/mailboxes/shoshana/add`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok(6, ['su'])}`, 'X-SU-Elevation': mintElevationToken(6) }, body: '{}' });
    expect(add.status).toBe(409);
  });
});
