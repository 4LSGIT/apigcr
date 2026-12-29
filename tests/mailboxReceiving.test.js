// tests/mailboxReceiving.test.js
//
/**
 * What arrives at the provider for a mailbox (migadu-native M5c-2): setReceiving and
 * providerReceiving in services/mailboxLoginService.js, and POST
 * /api/mailboxes/:id/provider-stop-receiving | provider-receive.
 *
 * REAL: the service, the Migadu driver, dbLock, the route and its auth. STUBBED:
 * global.fetch, scripted (tests/helpers/scriptGuard.js) with the mailbox record of the
 * provider's API documentation; no request leaves. The database is
 * tests/helpers/mailboxLoginWorld.js. Mutation-checked by exit code.
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'b'.repeat(64);
process.env.JWT_SECRET = process.env.JWT_SECRET || 'mailbox-receiving-test-secret';
process.env.INTERNAL_API_KEY = 'yci_mailbox_receiving_internal';   // secret-scan: allow (a fake)
delete process.env.SU_STEPUP;

const express = require('express');
const jwt = require('jsonwebtoken');
const { mintElevationToken } = require('../lib/auth.superuser');
const router = require('../routes/api.mailboxes');
const { setReceiving, providerReceiving } = require('../services/mailboxLoginService');
const { makeWorld } = require('./helpers/mailboxLoginWorld');
const { scriptGuard } = require('./helpers/scriptGuard');

const ACTOR = { tool: 'mailboxes', userId: 6, username: 'root', route: '/x', method: 'POST', ip: '1.1.1.1', userAgent: 'jest' };
const ADDRESS = 'Shoshana@firm.test';
const BOX_URL = 'https://api.migadu.com/v1/domains/firm.test/mailboxes/shoshana';
const GET = ['GET', BOX_URL, null];
const DOMAINS = ['GET', 'https://api.migadu.com/v1/domains', null];
const domains = (catchall_destinations, name = 'firm.test') => answer(200, { domains: [{ name: 'other.test', catchall_destinations: ['x@other.test'] }, { name, catchall_destinations }] });
const NOT_KNOWN = { label: 'Migadu', receiving: null, forwards: null, catch_all: null, why: null };
const put = (receive) => ['PUT', BOX_URL, { may_receive: receive }];
const answer = (status, body = {}) => ({ ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) });
const says = (may_receive) => answer(200, { address: 'shoshana@firm.test', local_part: 'shoshana', identities: [], forwardings: [], may_access_imap: true, may_send: true, may_receive, is_active: true });
const timeout = () => Object.assign(new Error('aborted'), { name: 'TimeoutError' });
const realFetch = global.fetch;

let W; let logs;
/** The provider's answers, in order; one call more or fewer fails the test. A function runs as the call is made. */
function script(...steps) {
  const guard = scriptGuard('provider', steps);
  global.fetch = jest.fn(async (url, o) => {
    if (!steps.length) guard.overrun(`${o && o.method} ${url}`);
    let s = steps.shift();
    if (typeof s === 'function') s = await s();
    if (s instanceof Error) throw s;
    return s;
  });
}
const sent = () => global.fetch.mock.calls.map(([url, o]) => [o.method, url, o.body === undefined ? null : JSON.parse(o.body)]);
const box = () => W.T.mailboxes[0];
const audits = () => W.T.admin_audit_log.map((a) => [a.status, a.details]);
const audited = (action, outcome, more = {}) => [[outcome, { action, mailbox_id: 1, address: ADDRESS, outcome, ...more }]];
const STOP = 'mailbox_provider_stop_receiving';
const RECEIVE = 'mailbox_provider_receive';

beforeEach(() => {
  W = makeWorld();
  W.T.mailboxes.push({
    id: 1, address: ADDRESS, domain: 'firm.test', display_name: 'Shoshana', color: null, active: 0,
    imap_host: 'imap.migadu.com', imap_port: 993, imap_user: 'yc-shoshana@firm.test', imap_secret: 'x',
    send_credential_id: null, alias_of: null, alias_label: null, ingest_enabled: 1, ingest_folders: {}, ingest_state: null,
  });
  W.T.app_settings.push({ value: '7' });
  W.T.credentials.push({
    id: 7, name: 'mail host', type: 'basic', config: JSON.stringify({ username: 'admin@firm.test', password: 'api-key' }),
    allowed_urls: JSON.stringify(['https://api.migadu.com/*']),
  });
  logs = [];
  script();
  for (const k of ['log', 'info', 'warn', 'error']) jest.spyOn(console, k).mockImplementation((...a) => { logs.push(a.map(String).join(' ')); });
  router._resetReceivingRateLimit();
});
afterEach(() => {
  expect(W.events.filter((e) => /^UPDATE|^INSERT|COMMIT/.test(e))).toEqual([]);   // nothing of ours is written but the audit row
  expect(W.locks.size).toBe(0);
  for (const c of W.conns) expect(c.released + c.destroyed).toBe(1);
  jest.restoreAllMocks();
  global.fetch = realFetch;
});

describe('setReceiving', () => {
  test('stop: one field, read back, audited', async () => {
    script(says(true), says(false));
    await expect(setReceiving(W.db, 1, false, ACTOR)).resolves.toEqual({ mailbox: { id: 1, address: ADDRESS }, provider: 'Migadu', receiving: false });
    expect(sent()).toEqual([put(false), GET]);
    expect(audits()).toEqual(audited(STOP, 'success'));
  });
  test.each([[0], [1]])('receive again, the row active = %i', async (active) => {
    box().active = active;
    script(says(false), says(true));
    await expect(setReceiving(W.db, 1, true, ACTOR)).resolves.toEqual({ mailbox: { id: 1, address: ADDRESS }, provider: 'Migadu', receiving: true });
    expect(sent()).toEqual([put(true), GET]);
    expect(audits()).toEqual(audited(RECEIVE, 'success'));
  });
  test('a mailbox in use is not stopped', async () => {
    box().active = 1;
    await expect(setReceiving(W.db, 1, false, ACTOR)).rejects.toMatchObject({ status: 409, message: `${ADDRESS} is not retired. Retire it first.` });
  });
  test.each([[false], [true]])('a send-as address, an undriven host, a name no provider holds, no such mailbox: refused, the provider not asked (receive %s)', async (receive) => {
    const refused = async (over, want) => {
      const was = { ...box() };
      Object.assign(box(), over);
      await expect(setReceiving(W.db, 1, receive, ACTOR)).rejects.toMatchObject(want);
      Object.assign(box(), was);
    };
    await refused({ alias_of: 4 }, { status: 409, message: `${ADDRESS} is a send-as address: it has no mailbox of its own at the mail host.` });
    await refused({ imap_host: 'imap.gmail.com' }, { status: 409, message: `YisraCase cannot change what arrives at the mail host of ${ADDRESS}. Change it there.` });
    await refused({ address: 'a/b@firm.test' }, { status: 409, message: 'YisraCase cannot change what arrives at the mail host of a/b@firm.test. Change it there.' });
    await expect(setReceiving(W.db, 9, receive, ACTOR)).rejects.toMatchObject({ status: 404 });
    for (const id of ['1x', [1], 0, null]) await expect(setReceiving(W.db, id, receive, ACTOR)).rejects.toMatchObject({ status: 400 });
    expect([sent(), audits()]).toEqual([[], []]);
  });
  test('neither true nor false is a programming error, not a stop', async () => {
    for (const v of [undefined, 0, 'false']) await expect(setReceiving(W.db, 1, v, ACTOR)).rejects.toThrow(TypeError);
  });
  test.each([
    [false, STOP, `Migadu took the change, but still says that mail for ${ADDRESS} arrives there. Try again, or change it at Migadu.`],
    [true, RECEIVE, `Migadu took the change, but still says that mail for ${ADDRESS} does not arrive there. Try again, or change it at Migadu.`],
  ])('the read back says the other (receive %s): a failure in plain words, not unknown', async (receive, action, message) => {
    script(says(receive), says(!receive));
    const err = await setReceiving(W.db, 1, receive, ACTOR).catch((e) => e);
    expect([err.status, err.message, err.unknown]).toEqual([502, message, undefined]);
    expect(audits()).toEqual(audited(action, 'failed', { code: 'PROVIDER_NOT_APPLIED' }));
  });
  test('no clear answer: unknown, and said so', async () => {
    const message = `Migadu did not confirm the change, so mail for ${ADDRESS} may or may not arrive there now. Pressing again is safe.`;
    for (const [steps, code] of [[[timeout(), timeout()], 'PROVIDER_UNREACHABLE'], [[says(false), answer(503)], 'PROVIDER_FAILED']]) {
      W.T.admin_audit_log.length = 0;
      script(...steps);
      await expect(setReceiving(W.db, 1, false, ACTOR)).rejects.toMatchObject({ status: 502, message, unknown: true });
      expect(audits()).toEqual(audited(STOP, 'unknown', { code }));
    }
  });
  test.each([
    [400, { error: 'bad request' }, 502, 'Migadu could not do this now (Migadu answered 400: bad request). Nothing was changed at Migadu.'],
    [401, {}, 502, "Migadu did not accept YisraCase's credential. Nothing was changed at Migadu. Check it in Connections."],
    [404, {}, 409, `Migadu has no mailbox ${ADDRESS}.`],
  ])('the provider refuses with %i: its own status is never ours', async (status, body, ours, message) => {
    script(answer(status, body));
    const err = await setReceiving(W.db, 1, false, ACTOR).catch((e) => e);
    expect([err.status, err.message, err.unknown]).toEqual([ours, message, undefined]);
    expect(audits()[0][0]).toBe('failed');
  });
  test('no credential chosen: said, nothing sent', async () => {
    W.T.app_settings.length = 0;
    await expect(setReceiving(W.db, 1, false, ACTOR)).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/^No Migadu credential is chosen yet/) });
    expect(sent()).toEqual([]);
  });
  test('brought back while it was being stopped: the answer says it is in use without mail', async () => {
    script(() => { box().active = 1; return says(false); }, says(false));
    await expect(setReceiving(W.db, 1, false, ACTOR)).resolves.toMatchObject({ receiving: false, note: `${ADDRESS} was brought back meanwhile, so it is in use and receives no mail. Press Show on its domain under "At the mail provider", then "Receive mail again" on its row.` });
  });
  test('one at a time on a mailbox', async () => {
    let go;
    const gate = new Promise((r) => { go = r; });
    script(async () => { await gate; return says(false); }, says(false));
    const first = setReceiving(W.db, 1, false, ACTOR);
    for (let i = 0; i < 100 && !W.locks.size; i++) await new Promise((r) => setTimeout(r, 1));
    expect([...W.locks.keys()]).toEqual([expect.stringContaining('mailbox-login:1')]);
    await expect(setReceiving(W.db, 1, true, ACTOR)).rejects.toMatchObject({ status: 409, message: 'Another change to this mailbox is in progress. Try again in a minute.' });
    go();
    await expect(first).resolves.toMatchObject({ receiving: false });
  });
  test('a failed audit insert does not fail what is done', async () => {
    W.before = (sql) => { if (/admin_audit_log/.test(sql)) throw new Error('audit down'); };
    script(says(false), says(false));
    await expect(setReceiving(W.db, 1, false, ACTOR)).resolves.toMatchObject({ receiving: false });
    expect(logs.join()).toMatch(/audit log failed/);
  });
});

describe('providerReceiving', () => {
  test('what the provider says of a retired mailbox; no word of it is null. Its domain is asked about only when mail arrives', async () => {
    script(says(true), domains(['All@firm.test']));
    await expect(providerReceiving(W.db, 1)).resolves.toEqual({ label: 'Migadu', receiving: true, forwards: [], catch_all: ['all@firm.test'], why: null });
    expect(sent()).toEqual([GET, DOMAINS]);
    for (const [said, receiving] of [[false, false], [undefined, null]]) {
      script(says(said));
      await expect(providerReceiving(W.db, 1)).resolves.toEqual({ ...NOT_KNOWN, receiving, forwards: [] });
      expect(sent()).toEqual([GET]);
    }
  });
  test('its forwards: address and state, null when the record holds no list', async () => {
    script(answer(200, { may_receive: false, forwardings: [{ address: 'out@else.test', is_active: true, blocked_at: null, confirmed_at: 'x', confirmation_sent_at: 'y' }] }));
    expect((await providerReceiving(W.db, 1)).forwards).toEqual([{ address: 'out@else.test', state: 'confirmed' }]);
    script(answer(200, { may_receive: false }));
    expect((await providerReceiving(W.db, 1)).forwards).toBeNull();
  });
  test('a catch-all that is not known is null, "none" only when the provider says so; the rest stands', async () => {
    for (const [step, want] of [[domains([]), []], [domains(undefined), null], [domains([], 'elsewhere.test'), null], [answer(500), null], [timeout(), null]]) {
      script(says(true), step);
      await expect(providerReceiving(W.db, 1)).resolves.toMatchObject({ receiving: true, catch_all: want, why: null });
    }
  });
  test('a read that fails is null, never "receiving"; a cause that somebody has to put right is named', async () => {
    for (const [bad, why] of [
      [timeout(), null], [answer(500), null],
      [answer(404), `Migadu has no mailbox ${ADDRESS}.`], [answer(401), "Migadu did not accept YisraCase's credential. Check it in Connections."],
    ]) {
      script(bad);
      await expect(providerReceiving(W.db, 1)).resolves.toEqual({ ...NOT_KNOWN, why });
    }
    script();
    W.T.credentials[0].allowed_urls = JSON.stringify(['https://elsewhere.test/*']);
    expect((await providerReceiving(W.db, 1)).why).toMatch(/^The chosen Migadu credential is missing or not allowed/);
    W.T.app_settings.length = 0;
    await expect(providerReceiving(W.db, 1)).resolves.toEqual({ ...NOT_KNOWN, why: 'No Migadu credential is chosen yet. Pick one in YisraCase Config → System → Integrations → Mail provider credential.' });
  });
  test('a provider that does not answer does not hold the dialog, at either question', async () => {
    let go;
    const gate = new Promise((r) => { go = r; });
    script(async () => { await gate; return says(true); });
    await expect(providerReceiving(W.db, 1, { timeoutMs: 20 })).resolves.toEqual(NOT_KNOWN);
    script(says(true), async () => { await gate; return domains([]); });
    await expect(providerReceiving(W.db, 1, { timeoutMs: 60 })).resolves.toMatchObject({ receiving: true, catch_all: null });
    go();
  });
  test('told not to ask: not known, why, and nothing sent; asked for leave only when it would ask', async () => {
    const mayAsk = jest.fn(() => false);
    await expect(providerReceiving(W.db, 1, { mayAsk })).resolves.toEqual({ ...NOT_KNOWN, why: 'Too many looks at Migadu. Wait five minutes, then open this again.' });
    box().imap_host = 'imap.gmail.com';
    await expect(providerReceiving(W.db, 1, { mayAsk })).resolves.toBeNull();
    expect([mayAsk.mock.calls.length, sent()]).toEqual([1, []]);
  });
  test('active, a send-as address, an undriven host, a name no provider holds: null, and the provider is not asked', async () => {
    for (const over of [{ active: 1 }, { alias_of: 4 }, { imap_host: 'imap.gmail.com' }, { address: 'a/b@firm.test' }]) {
      const was = { ...box() };
      Object.assign(box(), over);
      await expect(providerReceiving(W.db, 1)).resolves.toBeNull();
      Object.assign(box(), was);
    }
    expect(sent()).toEqual([]);
  });
});

describe.each([['provider-stop-receiving', false, STOP], ['provider-receive', true, RECEIVE]])('POST /api/mailboxes/:id/%s', (tail, receive, action) => {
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
  const tok = (user, extra = {}) => jwt.sign({ sub: String(user), username: `u${user}`, user_auth: 'authorized', roles: user === 6 ? ['su'] : [], aud: 'staff', ...extra }, process.env.JWT_SECRET);
  async function call({ user = 6, t, elev = true, key, body = {}, id = 1 } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (key) headers['x-api-key'] = key; else if (t !== null) headers.Authorization = `Bearer ${t || tok(user)}`;
    if (elev) headers['X-SU-Elevation'] = mintElevationToken(user);
    const r = await realFetch(`${base}/api/mailboxes/${id}/${tail}`, { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  }

  test('a superuser with a step-up: done, audited as them', async () => {
    script(says(receive), says(receive));
    expect(await call()).toEqual({ status: 200, json: { status: 'success', mailbox: { id: 1, address: ADDRESS }, provider: 'Migadu', receiving: receive } });
    expect(sent()).toEqual([put(receive), GET]);
    expect(W.T.admin_audit_log.map((a) => [a.user_id, a.route, a.details.action])).toEqual([['6', `/api/mailboxes/1/${tail}`, action]]);
  });
  test('who may not: no session, a machine key, a manager, no grant, no step-up, viewing as someone else, a bad id', async () => {
    expect((await call({ t: null })).status).toBe(401);
    expect((await call({ key: process.env.INTERNAL_API_KEY })).status).toBe(403);
    expect((await call({ user: 5 })).status).toBe(403);
    expect((await call({ user: 9 })).status).toBe(404);
    expect(await call({ elev: false })).toMatchObject({ status: 401, json: { code: 'elevation_required' } });
    const as = tok(6, { view_as: true, view_as_mode: 'live', act: { sub: '6', username: 'root' } });
    expect(await call({ t: as })).toEqual({ status: 403, json: { status: 'error', code: 'not_as_someone_else', message: 'What arrives at the mail provider cannot be changed while you are viewing as someone else. Sign in as yourself.' } });
    expect((await call({ id: 'abc' })).status).toBe(400);
    expect(sent()).toEqual([]);
  });
  test('it takes no fields', async () => {
    for (const body of [{ receive: true }, { may_send: false }, [], [1], 'x', 5]) expect([body, (await call({ body })).status]).toEqual([body, 400]);
    expect(sent()).toEqual([]);
  });
  test('an unknown outcome is marked; a plain failure is not', async () => {
    script(timeout(), timeout());
    expect(await call()).toEqual({ status: 502, json: { status: 'error', unknown: true, message: expect.stringMatching(/may or may not arrive/) } });
    script(says(receive), says(!receive));
    expect(await call()).toEqual({ status: 502, json: { status: 'error', message: expect.stringMatching(/took the change, but still says/) } });
  });
  test('ten in five minutes, then a 429; a refused one before it costs nothing', async () => {
    box().alias_of = 4;                                       // refused by the service: counted, nothing sent
    for (let i = 0; i < 3; i++) expect((await call({ body: { x: 1 } })).status).toBe(400);
    for (let i = 0; i < 10; i++) expect((await call()).status).toBe(409);
    expect(await call()).toEqual({ status: 429, json: { status: 'error', message: 'Too many changes at the mail provider in a short time. Wait five minutes and try again.' } });
  });
});
