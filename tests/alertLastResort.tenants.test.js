// tests/alertLastResort.tenants.test.js
//
/**
 * Tenancy T8d-3 lane C — lib/alertLastResort.js: ONE SLOT PER TENANT.
 * (The platform's slot, the body and the transport: tests/alertLastResort.test.js.)
 *
 * WHAT IS LOCKED
 *   - fire({reason}) spends the platform's slot, as it always did;
 *     fire({reason, tenantId: id}) spends that tenant's own: a tenant's page
 *     can neither take the platform's 15 minutes nor be refused by them, and
 *     two tenants do not share one;
 *   - each tenant's slot is its own 15-minute window;
 *   - `tenantId` is a positive integer id or it is refused (`bad_tenant`) — it
 *     is never counted against the platform;
 *   - the request is the SAME for a tenant: the body's keys and values, the
 *     URL; the tenant's id appears only in this process's log line;
 *   - a test fire spends no slot, whoever it names.
 *
 * The URL is a fake, fetch is injected, the clock is injected.
 * Mutation-checked by jest exit code (T8d-3 lane C report).
 *
 * Run: npx jest tests/alertLastResort.tenants.test.js
 */
'use strict';

const lr = require('../lib/alertLastResort');

const FAKE_URL = 'https://lr-hook.example.invalid/catch/FAKE';
const MIN = 60 * 1000;
let t;
let sent;
let logs;
let savedUrl;
const deps = { now: () => t, fetch: async (url, init) => { sent.push({ url, body: JSON.parse(init.body) }); return { status: 200 }; } };
const fire = (o) => lr.fire(o, deps);
const OK = { sent: true, status: 200 };
const LIMITED = { sent: false, skipped: 'rate_limited' };

beforeEach(() => {
  lr._resetForTests();
  savedUrl = process.env.ALERT_LAST_RESORT_URL;
  process.env.ALERT_LAST_RESORT_URL = FAKE_URL;   // a fake; the real value is never read here
  t = Date.parse('2026-01-02T03:00:00Z');
  sent = [];
  logs = [];
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation((...a) => { logs.push(a.map(String).join(' ')); });
});
afterEach(() => {
  if (savedUrl === undefined) delete process.env.ALERT_LAST_RESORT_URL; else process.env.ALERT_LAST_RESORT_URL = savedUrl;
  jest.restoreAllMocks();
});

test('a tenant\'s page does not spend the platform\'s slot, nor the platform\'s a tenant\'s, nor one tenant\'s another\'s', async () => {
  expect(await fire({ reason: 'email_and_sms_failed', tenantId: 2 })).toEqual(OK);
  expect(await fire({ reason: 'email_and_sms_failed' })).toEqual(OK);                 // the platform's is untouched
  expect(await fire({ reason: 'delivery_path_threw', tenantId: 3 })).toEqual(OK);       // and tenant 3's
  t += MIN;
  expect(await fire({ reason: 'email_and_sms_failed', tenantId: 2 })).toEqual(LIMITED);
  expect(await fire({ reason: 'email_and_sms_failed' })).toEqual(LIMITED);
  expect(await fire({ reason: 'email_and_sms_failed', tenantId: 3 })).toEqual(LIMITED);
  expect(sent).toHaveLength(3);
});

test('the platform\'s slot, spent first, does not refuse a tenant', async () => {
  expect(await fire({ reason: 'email_and_sms_failed' })).toEqual(OK);
  expect(await fire({ reason: 'email_and_sms_failed', tenantId: 2 })).toEqual(OK);
  expect(await fire({ reason: 'email_and_sms_failed' })).toEqual(LIMITED);
});

test('each slot is its own 15-minute window', async () => {
  expect(await fire({ reason: 'email_and_sms_failed', tenantId: 2 })).toEqual(OK);
  t += 10 * MIN;
  expect(await fire({ reason: 'email_and_sms_failed' })).toEqual(OK);
  t += 5 * MIN - 1;                                    // tenant 2: 15 min less 1 ms
  expect(await fire({ reason: 'email_and_sms_failed', tenantId: 2 })).toEqual(LIMITED);
  t += 1;                                              // tenant 2's window is over; the platform's has 10 minutes left
  expect(await fire({ reason: 'email_and_sms_failed', tenantId: 2 })).toEqual(OK);
  expect(await fire({ reason: 'email_and_sms_failed' })).toEqual(LIMITED);
  t += 10 * MIN;
  expect(await fire({ reason: 'email_and_sms_failed' })).toEqual(OK);
  expect(await fire({ reason: 'email_and_sms_failed', tenantId: 2 })).toEqual(LIMITED);
});

test.each([[0], [-1], [1.5], ['2'], [{ id: 2 }], [NaN], [true], [Number.MAX_SAFE_INTEGER + 1]])('tenant %p is refused, and spends nobody\'s slot', async (bad) => {
  expect(await fire({ reason: 'email_and_sms_failed', tenantId: bad })).toEqual({ sent: false, skipped: 'bad_tenant' });
  expect(sent).toHaveLength(0);
  expect(logs).toEqual(['[alert-last-resort] refused: not a tenant id']);
  expect(await fire({ reason: 'email_and_sms_failed' })).toEqual(OK);
});

test('tenant null or undefined is the platform\'s slot', async () => {
  expect(await fire({ reason: 'email_and_sms_failed', tenantId: null })).toEqual(OK);
  expect(await fire({ reason: 'email_and_sms_failed', tenantId: undefined })).toEqual(LIMITED);
  expect(await fire({ reason: 'email_and_sms_failed' })).toEqual(LIMITED);
});

test('the request for a tenant is the platform\'s request: same URL, same body; the id is in the log line only', async () => {
  await fire({ reason: 'email_and_sms_failed' });
  await fire({ reason: 'email_and_sms_failed', tenantId: 2 });
  await fire({ reason: 'email_and_sms_failed', tenantId: 2 });
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual(sent[0]);
  expect(JSON.stringify(sent[1])).not.toMatch(/tenant/i);
  expect(logs).toEqual([
    '[alert-last-resort] email_and_sms_failed: sent status=200',
    '[alert-last-resort] email_and_sms_failed (tenant 2): sent status=200',
    '[alert-last-resort] rate limited (one per 15 min per process): email_and_sms_failed (tenant 2)',
  ]);
});

test('a failed request names the tenant in the log line too, and has spent its slot', async () => {
  const failing = { now: () => t, fetch: async () => { throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); } };
  expect(await lr.fire({ reason: 'email_and_sms_failed', tenantId: 2 }, failing)).toEqual({ sent: false, code: 'ECONNRESET' });
  expect(logs).toEqual(['[alert-last-resort] email_and_sms_failed (tenant 2): failed code=ECONNRESET']);
  expect(await fire({ reason: 'email_and_sms_failed', tenantId: 2 })).toEqual(LIMITED);
  expect(await fire({ reason: 'email_and_sms_failed' })).toEqual(OK);
});

test('a test fire spends no slot, whoever it names', async () => {
  expect(await fire({ reason: 'test', tenantId: 2 })).toEqual(OK);
  expect(await fire({ reason: 'test' })).toEqual(OK);
  expect(await fire({ reason: 'email_and_sms_failed', tenantId: 2 })).toEqual(OK);
  expect(await fire({ reason: 'email_and_sms_failed' })).toEqual(OK);
  expect(await fire({ reason: 'test', tenantId: 2 })).toEqual(OK);      // nor waits for one
});

test('_resetForTests forgets every slot', async () => {
  await fire({ reason: 'email_and_sms_failed', tenantId: 2 });
  await fire({ reason: 'email_and_sms_failed' });
  lr._resetForTests();
  expect(await fire({ reason: 'email_and_sms_failed', tenantId: 2 })).toEqual(OK);
  expect(await fire({ reason: 'email_and_sms_failed' })).toEqual(OK);
});
