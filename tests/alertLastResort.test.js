// tests/alertLastResort.test.js
//
/**
 * lib/alertLastResort.js — the last-resort webhook for a critical alert that
 * neither email nor SMS delivered (Fred, 2026-12-20).
 *
 * WHAT IS LOCKED
 *   - The jest guard: tests/jest.setup.js blanks ALERT_LAST_RESORT_URL, and a
 *     later dotenv.config() (server.js runs one) cannot copy a .env value in.
 *     No test anywhere reaches the real webhook.
 *   - The body is EXACTLY the seven fixed keys; no caller text but `reason`
 *     (a closed set) reaches it.
 *   - https only; unset/empty is inert and logs once per process.
 *   - POST, JSON, redirect:'error', a 5 s AbortSignal bound — proven against a
 *     REAL local socket that accepts and never answers (bound shortened by the
 *     deps seam, so the test does not wait 5 s).
 *   - One real request per 15 min per process (fake clock); a test fire
 *     bypasses it and does not start the window.
 *   - Nothing logged or returned ever carries the URL or any part of it.
 *
 * Every URL here is fake; every fetch is injected (or the real fetch pointed
 * at a 127.0.0.1 socket this file opened). process.env is restored after
 * each test.
 *
 * Run: npx jest tests/alertLastResort.test.js
 */
'use strict';

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');

const ENV_AT_LOAD = process.env.ALERT_LAST_RESORT_URL;   // what jest.setup left

const lr = require('../lib/alertLastResort');

const FAKE_HOST = 'lr-hook.example.invalid';
const FAKE_PATH = 'catch/FAKEPATHTOKEN987';
const FAKE_URL = `https://${FAKE_HOST}/${FAKE_PATH}`;

let logs;
let savedUrl, savedRev;

beforeEach(() => {
  lr._resetForTests();
  savedUrl = process.env.ALERT_LAST_RESORT_URL;
  savedRev = process.env.K_REVISION;
  process.env.ALERT_LAST_RESORT_URL = FAKE_URL;
  logs = [];
  for (const m of ['log', 'warn', 'error', 'info']) {
    jest.spyOn(console, m).mockImplementation((...a) => { logs.push(a.map(String).join(' ')); });
  }
});
afterEach(() => {
  process.env.ALERT_LAST_RESORT_URL = savedUrl;
  if (savedRev === undefined) delete process.env.K_REVISION; else process.env.K_REVISION = savedRev;
  jest.restoreAllMocks();
});

const okFetch = () => jest.fn(async () => ({ status: 200 }));

describe('the jest guard keeps every suite away from the real webhook', () => {
  test('jest.setup.js blanks the var before any test file runs', () => {
    expect(ENV_AT_LOAD).toBe('');
  });

  test('a later dotenv.config() cannot copy a .env value over the blank', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lr-env-'));
    const file = path.join(dir, '.env');
    fs.writeFileSync(file, `ALERT_LAST_RESORT_URL=${FAKE_URL}\n`);
    process.env.ALERT_LAST_RESORT_URL = ENV_AT_LOAD;
    try {
      require('dotenv').config({ path: file, quiet: true });
      expect(process.env.ALERT_LAST_RESORT_URL).toBe('');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the body', () => {
  test('exactly the seven fixed keys, fixed values, no caller text', async () => {
    process.env.K_REVISION = 'svpcac-00999-abc';
    const fetch = okFetch();
    const t = Date.parse('2026-12-20T12:34:56.789Z');
    const out = await lr.fire({ reason: 'email_and_sms_failed', title: 'Client Jane Roe SSN', message: 'secret' },
      { fetch, now: () => t });
    expect(out).toEqual({ sent: true, status: 200 });
    expect(fetch).toHaveBeenCalledTimes(1);
    const body = JSON.parse(fetch.mock.calls[0][1].body);
    expect(Object.keys(body).sort()).toEqual(['at', 'commit', 'event', 'reason', 'revision', 'source', 'test']);
    expect([...lr.BODY_KEYS].sort()).toEqual(Object.keys(body).sort());
    expect(body).toMatchObject({
      source: 'yisracase', event: 'critical_alert_undelivered', reason: 'email_and_sms_failed',
      at: '2026-12-20T12:34:56.789Z', revision: 'svpcac-00999-abc', test: false,
    });
    expect(body.commit === null || /^[0-9a-f]{7,40}$/.test(body.commit)).toBe(true);
    expect(body.commit).toBe(require('../lib/appBuild').commit || null);
    expect(fetch.mock.calls[0][1].body).not.toMatch(/Jane|SSN|secret/);
  });

  test('revision is null without K_REVISION; a test fire says test:true', async () => {
    delete process.env.K_REVISION;
    const fetch = okFetch();
    await lr.fire({ reason: 'test' }, { fetch });
    const body = JSON.parse(fetch.mock.calls[0][1].body);
    expect(body.revision).toBeNull();
    expect(body.test).toBe(true);
    expect(body.reason).toBe('test');
  });

  test('the reason set is closed: anything else is refused, nothing sent', async () => {
    expect([...lr.REASONS].sort()).toEqual(['delivery_path_threw', 'email_and_sms_failed', 'test']);
    for (const reason of ['other', 'Client Jane Roe', '', undefined, 'TEST']) {
      const fetch = okFetch();
      expect(await lr.fire({ reason }, { fetch })).toEqual({ sent: false, skipped: 'bad_reason' });
      expect(fetch).not.toHaveBeenCalled();
    }
    const fetch = okFetch();
    expect(await lr.fire(undefined, { fetch })).toEqual({ sent: false, skipped: 'bad_reason' });
  });
});

describe('the transport', () => {
  test('POST, application/json, redirect:error, a timeout signal of FIRE_TIMEOUT_MS (5 s)', async () => {
    expect(lr.FIRE_TIMEOUT_MS).toBe(5000);
    const spy = jest.spyOn(AbortSignal, 'timeout');
    const fetch = okFetch();
    await lr.fire({ reason: 'email_and_sms_failed' }, { fetch });
    const [url, init] = fetch.mock.calls[0];
    expect(url).toBe(FAKE_URL);
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({ 'content-type': 'application/json' });
    expect(init.redirect).toBe('error');
    expect(spy).toHaveBeenCalledWith(5000);
    expect(init.signal).toBe(spy.mock.results[0].value);
  });

  test('a non-2xx answer is not sent; the status rides back', async () => {
    const fetch = jest.fn(async () => ({ status: 502 }));
    expect(await lr.fire({ reason: 'email_and_sms_failed' }, { fetch })).toEqual({ sent: false, status: 502 });
    lr._resetForTests();
    const f3 = jest.fn(async () => ({ status: 302 }));
    expect((await lr.fire({ reason: 'email_and_sms_failed' }, { fetch: f3 })).sent).toBe(false);
  });

  test('a socket that accepts and never answers is cut at the bound (real fetch, real socket)', async () => {
    const sockets = new Set();
    const server = net.createServer((s) => { sockets.add(s); s.on('error', () => {}); });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address();
    process.env.ALERT_LAST_RESORT_URL = `https://127.0.0.1:${port}/never`;
    try {
      const t0 = Date.now();
      const out = await lr.fire({ reason: 'email_and_sms_failed' }, { fetch: globalThis.fetch, timeoutMs: 250 });
      const took = Date.now() - t0;
      expect(out).toEqual({ sent: false, code: 'timeout' });
      expect(sockets.size).toBe(1);            // the request really reached the socket
      expect(took).toBeGreaterThanOrEqual(200);
      expect(took).toBeLessThan(3000);
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise((r) => server.close(r));
    }
  });

  test('never throws: a fetch that throws synchronously, a clock that throws', async () => {
    const bad = () => { throw new Error(`boom ${FAKE_URL}`); };
    expect(await lr.fire({ reason: 'email_and_sms_failed' }, { fetch: bad })).toEqual({ sent: false, code: 'fetch_failed' });
    lr._resetForTests();
    expect(await lr.fire({ reason: 'email_and_sms_failed' }, { fetch: okFetch(), now: bad })).toEqual({ sent: false, code: 'internal' });
  });
});

describe('configuration', () => {
  test('unset, empty or blank → inert, nothing sent, ONE warning per process', async () => {
    const fetch = okFetch();
    for (const v of [undefined, '', '   ']) {
      if (v === undefined) delete process.env.ALERT_LAST_RESORT_URL; else process.env.ALERT_LAST_RESORT_URL = v;
      expect(await lr.fire({ reason: 'email_and_sms_failed' }, { fetch })).toEqual({ sent: false, skipped: 'unset' });
    }
    expect(fetch).not.toHaveBeenCalled();
    expect(logs.filter((l) => /not set/.test(l))).toHaveLength(1);
  });

  test('https only: http, other schemes and garbage are refused', async () => {
    for (const v of [`http://${FAKE_HOST}/${FAKE_PATH}`, `ftp://${FAKE_HOST}/x`, 'javascript:alert(1)',
                     'not a url', `//${FAKE_HOST}/x`, `HTTP://${FAKE_HOST}/x`, `wss://${FAKE_HOST}/x`]) {
      const fetch = okFetch();
      process.env.ALERT_LAST_RESORT_URL = v;
      expect(await lr.fire({ reason: 'email_and_sms_failed' }, { fetch })).toEqual({ sent: false, skipped: 'bad_url' });
      expect(fetch).not.toHaveBeenCalled();
    }
    // An upper-case HTTPS scheme parses to https: — accepted.
    const fetch = okFetch();
    process.env.ALERT_LAST_RESORT_URL = `HTTPS://${FAKE_HOST}/${FAKE_PATH}`;
    expect((await lr.fire({ reason: 'email_and_sms_failed' }, { fetch })).sent).toBe(true);
  });

  test('the URL is read at call time', async () => {
    const fetch = okFetch();
    process.env.ALERT_LAST_RESORT_URL = '';
    expect((await lr.fire({ reason: 'test' }, { fetch })).skipped).toBe('unset');
    process.env.ALERT_LAST_RESORT_URL = FAKE_URL;
    expect((await lr.fire({ reason: 'test' }, { fetch })).sent).toBe(true);
  });
});

describe('rate limit — one real request per 15 min per process', () => {
  test('a second fire inside the window is suppressed; the window reopens at 15 min', async () => {
    expect(lr.RATE_LIMIT_MS).toBe(15 * 60 * 1000);
    const fetch = okFetch();
    let t = Date.parse('2026-12-20T00:00:00Z');
    const now = () => t;
    expect((await lr.fire({ reason: 'email_and_sms_failed' }, { fetch, now })).sent).toBe(true);
    t += 14 * 60 * 1000 + 59 * 1000;
    expect(await lr.fire({ reason: 'delivery_path_threw' }, { fetch, now })).toEqual({ sent: false, skipped: 'rate_limited' });
    expect(fetch).toHaveBeenCalledTimes(1);
    t += 1000;
    expect((await lr.fire({ reason: 'delivery_path_threw' }, { fetch, now })).sent).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test('a FAILED request still starts the window (a dead receiver is not hammered)', async () => {
    let t = 1_000_000;
    const now = () => t;
    expect((await lr.fire({ reason: 'email_and_sms_failed' }, { fetch: jest.fn(async () => ({ status: 500 })), now })).sent).toBe(false);
    t += 60 * 1000;
    const fetch = okFetch();
    expect((await lr.fire({ reason: 'email_and_sms_failed' }, { fetch, now })).skipped).toBe('rate_limited');
    expect(fetch).not.toHaveBeenCalled();
  });

  test('a test fire bypasses the window and does not start it', async () => {
    const fetch = okFetch();
    let t = 5_000_000;
    const now = () => t;
    expect((await lr.fire({ reason: 'test' }, { fetch, now })).sent).toBe(true);
    t += 1000;
    expect((await lr.fire({ reason: 'email_and_sms_failed' }, { fetch, now })).sent).toBe(true);   // test did not consume
    t += 1000;
    expect((await lr.fire({ reason: 'test' }, { fetch, now })).sent).toBe(true);                   // test bypasses
    t += 1000;
    expect((await lr.fire({ reason: 'email_and_sms_failed' }, { fetch, now })).skipped).toBe('rate_limited');
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});

describe('the URL never leaks', () => {
  test('no log line and no return value carries the URL, its host or its path, in any outcome', async () => {
    const outs = [];
    const run = async (o, deps) => { outs.push(await lr.fire(o, deps)); lr._resetForTests(); };
    await run({ reason: 'email_and_sms_failed' }, { fetch: okFetch() });
    await run({ reason: 'email_and_sms_failed' }, { fetch: jest.fn(async () => ({ status: 500, body: { cancel: async () => {} } })) });
    const dnsErr = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error(`getaddrinfo ENOTFOUND ${FAKE_HOST}`), { code: 'ENOTFOUND' }),
    });
    await run({ reason: 'email_and_sms_failed' }, { fetch: jest.fn(async () => { throw dnsErr; }) });
    await run({ reason: 'email_and_sms_failed' }, { fetch: jest.fn(async () => { throw new Error(`redirect to ${FAKE_URL}`); }) });
    const oddCode = Object.assign(new TypeError('x'), { cause: { code: `${FAKE_HOST}/${FAKE_PATH}` } });
    await run({ reason: 'email_and_sms_failed' }, { fetch: jest.fn(async () => { throw oddCode; }) });
    // rate limited
    const t = 1;
    await lr.fire({ reason: 'email_and_sms_failed' }, { fetch: okFetch(), now: () => t });
    outs.push(await lr.fire({ reason: 'email_and_sms_failed' }, { fetch: okFetch(), now: () => t }));
    lr._resetForTests();
    // bad url (an http copy of the fake)
    process.env.ALERT_LAST_RESORT_URL = `http://${FAKE_HOST}/${FAKE_PATH}`;
    await run({ reason: 'email_and_sms_failed' }, { fetch: okFetch() });

    expect(outs.map((o) => o.code || o.skipped || o.status)).toEqual([200, 500, 'ENOTFOUND', 'fetch_failed', 'fetch_failed', 'rate_limited', 'bad_url']);
    const everything = logs.join('\n') + '\n' + JSON.stringify(outs);
    expect(logs.length).toBeGreaterThanOrEqual(7);
    for (const needle of [FAKE_URL, FAKE_HOST, FAKE_PATH, 'example.invalid', 'FAKEPATHTOKEN987']) {
      expect(everything).not.toContain(needle);
    }
    // every outcome line names its status or code
    expect(logs.some((l) => /status=200/.test(l))).toBe(true);
    expect(logs.some((l) => /status=500/.test(l))).toBe(true);
    expect(logs.some((l) => /code=ENOTFOUND/.test(l))).toBe(true);
  });
});

describe('scripts/alertLastResortTest.js — the operator test fire', () => {
  const script = require('../scripts/alertLastResortTest');
  const capture = () => { const lines = []; return { lines, log: (l) => lines.push(String(l)) }; };

  test('--dry-run prints the exact body and sends nothing', async () => {
    const realFetch = globalThis.fetch;
    const spy = jest.fn(async () => ({ status: 200 }));
    globalThis.fetch = spy;
    try {
      const { lines, log } = capture();
      const out = await script.run({ dryRun: true, log });
      expect(out).toEqual({ ok: true, dryRun: true });
      expect(spy).not.toHaveBeenCalled();
      const body = JSON.parse(lines[0]);
      expect(Object.keys(body).sort()).toEqual([...lr.BODY_KEYS].sort());
      expect(body).toMatchObject({ reason: 'test', test: true, event: 'critical_alert_undelivered' });
      expect(lines[lines.length - 1]).toMatch(/^GO — dry run: /);
      expect(lines.join('\n')).not.toContain(FAKE_HOST);
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('--dry-run with no URL / an http URL ends NO-GO, sends nothing', async () => {
    const fetch = okFetch();
    for (const [v, code] of [['', 'unset'], [`http://${FAKE_HOST}/x`, 'bad_url']]) {
      process.env.ALERT_LAST_RESORT_URL = v;
      const { lines, log } = capture();
      expect((await script.run({ dryRun: true, log, deps: { fetch } })).code).toBe(code);
      expect(lines[lines.length - 1]).toBe(`NO-GO — ${code} (dry run: sent nothing)`);
      expect(lines.join('\n')).not.toContain(FAKE_HOST);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  test('a real run sends ONE test fire and ends on GO / NO-GO, never the URL', async () => {
    const fetch = okFetch();
    let c = capture();
    expect(await script.run({ log: c.log, deps: { fetch } })).toEqual({ ok: true, status: 200 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({ reason: 'test', test: true });
    expect(c.lines).toEqual(['GO — last-resort webhook answered 200']);

    c = capture();
    await script.run({ log: c.log, deps: { fetch: jest.fn(async () => ({ status: 404 })) } });
    expect(c.lines).toEqual(['NO-GO — status_404']);
    c = capture();
    await script.run({ log: c.log, deps: { fetch: jest.fn(async () => { throw new Error(FAKE_URL); }) } });
    expect(c.lines).toEqual(['NO-GO — fetch_failed']);
    expect(logs.join('\n')).not.toContain(FAKE_HOST);
  });
});
