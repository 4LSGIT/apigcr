// tests/mailboxRetire.test.js
//
/**
 * The three routes of Retire / Bring back (routes/api.mailboxes.js): who may call
 * them, with what, and what is audited; and `syncOf` of a mailbox that is off. The
 * routers and lib/auth are real; services/mailboxRetireService.js is stubbed (its own
 * suite: tests/mailboxRetire.mysql.test.js). Mutation-checked by exit code.
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'mailbox-retire-test-secret';
process.env.INTERNAL_API_KEY = 'yci_mailbox_retire_internal';

jest.mock('../services/mailboxRetireService', () => ({ retireView: jest.fn(), retireMailbox: jest.fn(), bringBackMailbox: jest.fn() }));
jest.mock('../services/mailboxLoginService', () => ({ ...jest.requireActual('../services/mailboxLoginService'), providerReceiving: jest.fn() }));

const express = require('express');
const jwt = require('jsonwebtoken');
const router = require('../routes/api.mailboxes');
const service = require('../services/mailboxRetireService');
const { providerReceiving } = require('../services/mailboxLoginService');
const { mintElevationToken } = require('../lib/auth.superuser');
const { makeWorld } = require('./helpers/mailboxS1World');
const { httpError } = require('../services/mailboxService');
const { syncOf } = require('../services/mailbox/mailReadService');

let W; let server; let base; let MB;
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
  for (const k of ['warn', 'error']) jest.spyOn(console, k).mockImplementation(() => {});
  W = makeWorld();
  MB = W.addMailbox({});
  W.T.channel_grants.push({ user: 5, channel_type: 'mailbox', channel_id: MB, can_read: 1, can_send: 1, can_manage: 1 });
  service.retireView.mockReset().mockImplementation(async (db, id) => ({ mailbox: { id, active: true }, aliases: [] }));
  providerReceiving.mockReset().mockImplementation(async () => ({ label: 'Migadu', receiving: false }));
  service.retireMailbox.mockReset().mockImplementation(async (db, id) => ({ mailbox: { id, address: 'a@firm.test' }, switched: [{ id, address: 'a@firm.test' }, { id: 77, address: 'b@firm.test' }] }));
  service.bringBackMailbox.mockReset().mockImplementation(async (db, id) => ({ mailbox: { id, address: 'a@firm.test' }, switched: [{ id, address: 'a@firm.test' }], reading: true }));
});
afterEach(() => jest.restoreAllMocks());

const tok = (user, roles = [], extra = {}) => jwt.sign({ sub: String(user), username: `u${user}`, user_auth: 'authorized', roles, aud: 'staff', ...extra }, process.env.JWT_SECRET);
const SU = { user: 6, roles: ['su'] };
async function call(method, tail, { user = 6, roles = user === 6 ? ['su'] : [], elev = false, key, body, id = MB, extra } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (key) headers['x-api-key'] = key; else headers.Authorization = `Bearer ${tok(user, roles, extra)}`;
  if (elev) headers['X-SU-Elevation'] = mintElevationToken(user);
  const r = await fetch(`${base}/api/mailboxes/${id}/${tail}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: await r.json() };
}
const touched = () => [service.retireView, service.retireMailbox, service.bringBackMailbox].map((f) => f.mock.calls.length);
const audits = async () => { await new Promise((r) => setTimeout(r, 20)); return (W.T.admin_audit_log || []).map((a) => [a.user_id, a.status, typeof a.details === 'string' ? JSON.parse(a.details) : a.details]); };

const ROUTES = [['GET', 'retire'], ['POST', 'retire'], ['POST', 'bring-back']];
describe.each(ROUTES)('%s …/%s', (method, tail) => {
  const ask = (o) => call(method, tail, { ...o, ...(method === 'POST' ? { body: {} } : {}) });
  test('someone who manages the mailbox: 403; with no grant, 404; a machine key: 403. Nothing read or done', async () => {
    expect((await ask({ user: 5, elev: true })).status).toBe(403);
    expect((await ask({ user: 9, elev: true })).status).toBe(404);
    expect((await ask({ key: process.env.INTERNAL_API_KEY })).status).toBe(403);
    expect(touched()).toEqual([0, 0, 0]);
  });
  test('an id that is no number', async () => {
    expect((await ask({ elev: true, id: 'abc' })).status).toBe(400);
    expect(touched()).toEqual([0, 0, 0]);
  });
});

test('the read needs no step-up, and is not audited', async () => {
  expect(await call('GET', 'retire')).toEqual({ status: 200, json: { status: 'success', mailbox: { id: MB, active: true }, aliases: [], provider: null } });
  expect(service.retireView).toHaveBeenCalledWith(W.db, MB);
  expect(await audits()).toEqual([]);
});

test('only for a retired mailbox is the provider asked, and its word passed on', async () => {
  await call('GET', 'retire');
  expect(providerReceiving).not.toHaveBeenCalled();
  service.retireView.mockImplementation(async (db, id) => ({ mailbox: { id, active: false }, aliases: [], parent: null }));
  expect((await call('GET', 'retire')).json).toEqual({ status: 'success', mailbox: { id: MB, active: false }, aliases: [], parent: null, provider: { label: 'Migadu', receiving: false } });
  expect(providerReceiving.mock.calls).toEqual([[W.db, MB, { mayAsk: expect.any(Function) }]]);
});

test('viewing as someone else: the rest of the read, the provider neither asked nor passed over in silence', async () => {
  const gone = (alias) => service.retireView.mockImplementation(async (db, id) => ({ mailbox: { id, active: false, alias }, aliases: [], parent: null }));
  const act = { view_as: true, view_as_mode: 'live', act: { sub: '6', username: 'root' } };
  gone(false);
  expect(await call('GET', 'retire', { extra: act })).toEqual({ status: 200, json: {
    status: 'success', mailbox: { id: MB, active: false, alias: false }, aliases: [], parent: null, provider: null,
    provider_withheld: 'What arrives at the mail provider is not shown while you are viewing as someone else. Sign in as yourself.',
  } });
  expect(providerReceiving).not.toHaveBeenCalled();
  providerReceiving.mockImplementation(async () => null);
  gone(true);
  expect((await call('GET', 'retire', { extra: act })).json).not.toHaveProperty('provider_withheld');
});

test('30 reads of the provider in five minutes per person; then the read still answers, told not to ask', async () => {
  router._resetReceivingRateLimit();
  service.retireView.mockImplementation(async (db, id) => ({ mailbox: { id, active: false, alias: false }, aliases: [], parent: null }));
  providerReceiving.mockImplementation(async (db, id, { mayAsk }) => ({ asked: mayAsk() }));
  const got = [];
  for (let i = 0; i < 31; i++) { const r = await call('GET', 'retire'); got.push([r.status, r.json.provider.asked]); }
  expect(got).toEqual([...Array(30).fill([200, true]), [200, false]]);
  router._resetReceivingRateLimit();
  expect((await call('GET', 'retire')).json.provider.asked).toBe(true);
});

test.each([['retire'], ['bring-back']])('%s without a step-up: elevation_required, nothing done', async (tail) => {
  expect(await call('POST', tail, { body: {} })).toMatchObject({ status: 401, json: { code: 'elevation_required' } });
  expect(touched()).toEqual([0, 0, 0]);
});

test('retire: done and audited with the ids it switched', async () => {
  expect(await call('POST', 'retire', { elev: true, body: {} })).toEqual({ status: 200, json: { status: 'success', mailbox: { id: MB, address: 'a@firm.test' }, switched: [{ id: MB, address: 'a@firm.test' }, { id: 77, address: 'b@firm.test' }] } });
  expect(service.retireMailbox.mock.calls).toEqual([[W.db, MB]]);
  expect(await audits()).toEqual([[String(SU.user), 'success', { action: 'mailbox_retire', mailbox_id: MB, address: 'a@firm.test', switched: [MB, 77] }]]);
});

test('bring back: the ids as they came, for the service to judge; audited', async () => {
  expect((await call('POST', 'bring-back', { elev: true, body: { alias_ids: ['7', 8] } })).json).toMatchObject({ status: 'success', reading: true });
  expect((await call('POST', 'bring-back', { elev: true })).status).toBe(200);          // no body at all
  expect(service.bringBackMailbox.mock.calls).toEqual([[W.db, MB, ['7', 8]], [W.db, MB, undefined]]);
  expect((await audits())[0]).toEqual([String(SU.user), 'success', { action: 'mailbox_bring_back', mailbox_id: MB, address: 'a@firm.test', switched: [MB] }]);
});

test('a body that is not the call\'s own: 400, nothing done', async () => {
  for (const body of [{ alias_ids: [1] }, { active: false }, [], 'x']) expect([body, (await call('POST', 'retire', { elev: true, body })).status]).toEqual([body, 400]);
  for (const body of [{ alias_ids: [1], id: 2 }, [1], 5]) expect([body, (await call('POST', 'bring-back', { elev: true, body })).status]).toEqual([body, 400]);
  expect(touched()).toEqual([0, 0, 0]);
});

test('a refusal reaches the caller in its own words, and no success is audited', async () => {
  service.retireMailbox.mockImplementation(async () => { throw httpError(409, 'a@firm.test is already retired.'); });
  service.bringBackMailbox.mockImplementation(async () => { throw httpError(409, 'Bring back a@firm.test first.'); });
  expect(await call('POST', 'retire', { elev: true, body: {} })).toEqual({ status: 409, json: { status: 'error', message: 'a@firm.test is already retired.' } });
  expect(await call('POST', 'bring-back', { elev: true, body: {} })).toEqual({ status: 409, json: { status: 'error', message: 'Bring back a@firm.test first.' } });
  expect(await audits()).toEqual([]);
});

test('syncOf: a mailbox that is off reads nothing, so it is neither stale nor failing; on, it is both', () => {
  const box = { active: 1, ingest_enabled: 1, ingest_folders: { INBOX: {} }, ingest_state: { INBOX: { checked_at: '2026-01-01T00:00:00Z', last_error: 'x', last_error_at: '2026-01-02T00:00:00Z' } } };
  expect(syncOf(box)).toMatchObject({ stale: true, failing: true });
  expect(syncOf({ ...box, active: 0 })).toBeNull();
  expect(syncOf({ ...box, active: false })).toBeNull();
});
