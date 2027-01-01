// tests/frontDoor.test.js
//
// The front door (lib/frontDoor.js, hosts-routes S4a): which requests are
// believed for their host and client IP, what `enforce` refuses, and the one
// thing `accept` refuses (S5a): an unknown host that came through the front door.
//
// Two halves:
//   1. the functions, over plain request objects — the matrix of
//      mode × secret × headers;
//   2. the middleware in a live express app assembled in server.js order
//      (trust proxy → frontDoor → body parsers → pageHostMiddleware → routes).
//      Requests go out through node's http module, not fetch: fetch cannot set
//      the Host header, and the raw Host is exactly what is under test.
//
// The secrets below are fixtures, plainly not real ones. Settings are served
// by a fake pool through the real lib/firmConfig (prime() after each change):
// front_door_secret_prev has no env fallback, so env alone cannot set it.
// Every wait is bounded (the http helper times out; nothing polls).
'use strict';

const http = require('http');
const express = require('express');

const firmConfig = require('../lib/firmConfig');
const publicHosts = require('../lib/publicHosts');
const frontDoor = require('../lib/frontDoor');
const rateLimiter = require('../lib/rateLimiter');
const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');

// Tenancy T3: the gate reads its settings with firmConfig.platformCfg() and
// its host list with publicHosts.forTenant(tenant.implicit()) — never the
// ambient readers — so that is what a test replaces to make the gate's own
// read fail. The reader object is frozen: a copy with one reader swapped.
function spyGateHosts(overrides) {
  const real = publicHosts.forTenant;
  return jest.spyOn(publicHosts, 'forTenant').mockImplementation((t) => ({ ...real(t), ...overrides }));
}

const SECRET = 'test-front-door-secret-AAAA';
const PREV = 'test-front-door-secret-BBBB';
const WRONG_SAME_LENGTH = 'test-front-door-secret-AAAB';
const H = frontDoor.HEADER;
const CIP = frontDoor.CLIENT_IP_HEADER;

let SETTINGS = {};
const settingsDb = {
  query: jest.fn(async (sql, params) => {
    if (/FROM app_settings WHERE `key` IN/.test(sql)) {
      return [params[0].filter((k) => SETTINGS[k] !== undefined).map((k) => ({ key: k, value: SETTINGS[k] }))];
    }
    throw new Error('unexpected statement: ' + sql);
  }),
};
/** Install settings rows and make them live. */
async function settings(rows) {
  SETTINGS = { app_url: 'https://app.4lsg.com', ...rows };
  await firmConfig.prime();
}
const both = { front_door_secret: SECRET, front_door_secret_prev: PREV };

const HOST_ROWS = [
  { id: 1, hostname: '4lsg.com', role: 'public', is_primary: 1, redirect_to_primary: 0 },
  { id: 2, hostname: 'www.4lsg.com', role: 'public', is_primary: 0, redirect_to_primary: 1 },
  { id: 3, hostname: '4lsg.yisracase.com', role: 'app', is_primary: 1, redirect_to_primary: 0 },
  { id: 4, hostname: 'portal.vmc.example', role: 'portal', is_primary: 0, redirect_to_primary: 0, brand_id: 7 },
];

/** A request object as express would hand it over (headers lower-case). */
function reqOf(headers = {}, extra = {}) {
  const h = {};
  for (const k of Object.keys(headers)) h[k.toLowerCase()] = headers[k];
  // req.hostname under trust proxy: X-Forwarded-Host first, else Host; no port
  const fwd = h['x-forwarded-host'];
  const hostname = String(fwd ? String(fwd).split(',')[0] : (h.host || '')).trim().replace(/:\d+$/, '');
  return { headers: h, hostname, ip: '10.0.0.1', socket: { remoteAddress: '10.0.0.1' }, ...extra };
}

let logSpy, errSpy;
beforeAll(() => {
  delete process.env.FRONT_DOOR_MODE;
  delete process.env.FRONT_DOOR_SECRET;
  firmConfig._test({ db: settingsDb, resetCache: true });
});
afterAll(() => {
  firmConfig._test({ db: null, resetCache: true });
  resetPublicHosts();
});
beforeEach(async () => {
  seedPublicHosts(HOST_ROWS);
  frontDoor._test({ reset: true });
  await settings({});
  logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  logSpy.mockRestore();
  errSpy.mockRestore();
  delete process.env.FRONT_DOOR_MODE;
  delete process.env.FRONT_DOOR_SECRET;
});

// ─────────────────────────────────────────────────────────────────────────
describe('the mode', () => {
  test.each([
    [undefined, 'off'], ['', 'off'], ['   ', 'off'], ['off', 'off'], ['on', 'off'], ['1', 'off'], ['true', 'off'],
    ['accepted', 'off'], ['enforced', 'off'], ['accept,enforce', 'off'],
    ['accept', 'accept'], ['enforce', 'enforce'], [' Accept ', 'accept'], ['ENFORCE', 'enforce'],
  ])('front_door_mode %j is %s', async (value, mode) => {
    await settings(value === undefined ? {} : { front_door_mode: value });
    expect(frontDoor.modeOf(reqOf())).toBe(mode);
  });

  test('the secret\'s env fallback is read when there is no row (FRONT_DOOR_SECRET); a row beats it', async () => {
    process.env.FRONT_DOOR_SECRET = SECRET;
    try {
      await settings({ front_door_mode: 'accept' });
      expect(frontDoor.isFromFrontDoor(reqOf({ [H]: SECRET }))).toBe(true);
      await settings({ front_door_mode: 'accept', front_door_secret: PREV });
      expect(frontDoor.isFromFrontDoor(reqOf({ [H]: SECRET }))).toBe(false);
      expect(frontDoor.isFromFrontDoor(reqOf({ [H]: PREV }))).toBe(true);
    } finally { delete process.env.FRONT_DOOR_SECRET; }
  });

  // The mode is a platform setting: the env var, when it names a mode, IS the
  // mode — present before any settings load, changeable when the app is not
  // reachable. The row decides only when the env var does not.
  describe('FRONT_DOOR_MODE (env) wins over the row', () => {
    afterEach(() => { delete process.env.FRONT_DOOR_MODE; });

    test.each([
      ['off', 'enforce', 'off'], ['off', 'accept', 'off'], [' OFF ', 'enforce', 'off'],
      ['enforce', 'off', 'enforce'], ['enforce', undefined, 'enforce'], ['enforce', 'accept', 'enforce'], [' Enforce\n', 'off', 'enforce'],
      ['accept', 'enforce', 'accept'], ['accept', undefined, 'accept'],
    ])('env %j, row %j → %s', async (env, row, mode) => {
      await settings(row === undefined ? {} : { front_door_mode: row });
      process.env.FRONT_DOOR_MODE = env;
      expect(frontDoor.modeOf(reqOf())).toBe(mode);
    });

    test.each([
      [undefined, 'enforce', 'enforce'], ['', 'enforce', 'enforce'], ['   ', 'accept', 'accept'],
      ['on', 'enforce', 'enforce'], ['enforced', 'accept', 'accept'], ['1', 'off', 'off'], ['yes', undefined, 'off'],
      ['accept,enforce', 'enforce', 'enforce'],
    ])('env %j names no mode: the row decides (row %j → %s)', async (env, row, mode) => {
      await settings(row === undefined ? {} : { front_door_mode: row });
      if (env === undefined) delete process.env.FRONT_DOOR_MODE; else process.env.FRONT_DOOR_MODE = env;
      expect(frontDoor.modeOf(reqOf())).toBe(mode);
    });

    test('when env names the mode the row is not consulted at all', async () => {
      await settings({ front_door_mode: 'accept' });
      process.env.FRONT_DOOR_MODE = 'off';
      const spy = jest.spyOn(firmConfig, 'platformCfg');
      try {
        expect(frontDoor.modeOf(reqOf({ [H]: SECRET }))).toBe('off');
        expect(spy).not.toHaveBeenCalled();
      } finally { spy.mockRestore(); }
    });

    // The gap the review found: firmConfig never throws for a registered key,
    // so a cold cache reads the row as unset. Nothing is awaited below.
    describe('a COLD settings cache (no load has landed; nothing awaited)', () => {
      const neverDb = { query: jest.fn(() => new Promise(() => {})) };
      const failingDb = { query: jest.fn(() => Promise.reject(new Error('db down'))) };
      afterEach(() => { firmConfig._test({ db: settingsDb, resetCache: true }); });

      test.each([['a load that has not answered', neverDb], ['a load that fails', failingDb]])('env enforce holds through %s', async (_n, db) => {
        SETTINGS = { front_door_mode: 'off', ...both };
        firmConfig._test({ db, resetCache: true });
        process.env.FRONT_DOOR_MODE = 'enforce';
        expect(frontDoor.modeOf(reqOf())).toBe('enforce');
        await new Promise((r) => setImmediate(r));          // let a failing load settle
        expect(frontDoor.modeOf(reqOf())).toBe('enforce');
        // the secret is a row, not loaded yet: nothing is from the front door — closed, not open
        expect(frontDoor.isFromFrontDoor(reqOf({ [H]: SECRET }))).toBe(false);
      });

      test('the row alone does NOT: with no env, an enforce row reads as off until the first load lands', async () => {
        SETTINGS = { front_door_mode: 'enforce', ...both };
        firmConfig._test({ db: neverDb, resetCache: true });
        expect(frontDoor.modeOf(reqOf())).toBe('off');
        expect(errSpy).not.toHaveBeenCalled();             // no throw to catch: the "last mode" rule never fires here
        firmConfig._test({ db: settingsDb, resetCache: true });
        await firmConfig.prime();
        expect(frontDoor.modeOf(reqOf())).toBe('enforce');
      });
    });

    test('through the gate: env enforce with a cold cache refuses a direct request; env off with an enforce row serves it', async () => {
      const resOf = () => { const res = { headers: {} }; res.status = (c) => { res.code = c; return res; }; res.set = (k, v) => { res.headers[k] = v; return res; }; res.type = () => res; res.send = (b) => { res.sent = b; return res; }; return res; };
      const req = () => ({ headers: { host: 'app.4lsg.com' }, socket: { remoteAddress: '10.0.0.1' }, path: '/login', hostname: 'app.4lsg.com' });
      try {
        firmConfig._test({ db: { query: jest.fn(() => new Promise(() => {})) }, resetCache: true });
        process.env.FRONT_DOOR_MODE = 'enforce';
        let res = resOf(); let next = jest.fn();
        frontDoor.middleware()(req(), res, next);
        expect([res.code, res.sent, next.mock.calls.length]).toEqual([403, 'Forbidden', 0]);
        firmConfig._test({ db: settingsDb, resetCache: true });
        await settings({ front_door_mode: 'enforce' });
        process.env.FRONT_DOOR_MODE = 'off';
        res = resOf(); next = jest.fn();
        frontDoor.middleware()(req(), res, next);
        expect([res.code, next.mock.calls.length]).toEqual([undefined, 1]);
      } finally { firmConfig._test({ db: settingsDb, resetCache: true }); }
    });
  });
});

describe('isFromFrontDoor: mode × secret', () => {
  const cases = [
    // [what the header carries, the settings, expected in accept / enforce]
    ['no header', undefined, both, false],
    ['a wrong secret', 'nope', both, false],
    ['the current secret', SECRET, both, true],
    ['the previous secret', PREV, both, true],
    ['the previous secret when only it is set', PREV, { front_door_secret_prev: PREV }, true],
    ['the previous secret when no previous is set', PREV, { front_door_secret: SECRET }, false],
    ['the right length, another value', WRONG_SAME_LENGTH, both, false],
    ['a prefix of the secret', SECRET.slice(0, -1), both, false],
    ['the secret and more', SECRET + 'A', both, false],
    ['an empty header, no secret set', '', {}, false],
    ['an empty header, both set', '', both, false],
    ['any value, no secret set', SECRET, {}, false],
    ['an empty header, the secret set to ""', '', { front_door_secret: '', front_door_secret_prev: '' }, false],
    ['a non-ASCII value of the same character count', 'test-front-door-secret-AAAé', both, false],
    ['the header twice (node joins them)', `${SECRET}, ${SECRET}`, both, false],
  ];
  describe.each(['accept', 'enforce'])('mode %s', (mode) => {
    test.each(cases)('%s', async (_name, header, rows, expected) => {
      await settings({ front_door_mode: mode, ...rows });
      const req = reqOf(header === undefined ? {} : { [H]: header });
      expect(frontDoor.isFromFrontDoor(req)).toBe(expected);
      expect(errSpy).not.toHaveBeenCalled();        // a mismatch of any length is an answer, never an error
    });
  });

  test('a stored secret is compared trimmed — a pasted trailing newline does not lock the front door out; the header is compared as sent', async () => {
    await settings({ front_door_mode: 'enforce', front_door_secret: `  ${SECRET}\n`, front_door_secret_prev: `${PREV}\r\n` });
    expect(frontDoor.isFromFrontDoor(reqOf({ [H]: SECRET }))).toBe(true);
    expect(frontDoor.isFromFrontDoor(reqOf({ [H]: PREV }))).toBe(true);
    expect(frontDoor.isFromFrontDoor(reqOf({ [H]: `  ${SECRET}\n` }))).toBe(false);   // the stored text verbatim is not the secret
    expect(frontDoor.isFromFrontDoor(reqOf({ [H]: SECRET + ' ' }))).toBe(false);
    expect(frontDoor.isFromFrontDoor(reqOf({ [H]: ' ' + SECRET }))).toBe(false);
    expect(errSpy).not.toHaveBeenCalled();
  });

  test.each([['   '], ['\n'], [' \t\r\n ']])('a stored secret that is only whitespace (%j) matches nothing', async (blank) => {
    await settings({ front_door_mode: 'accept', front_door_secret: blank, front_door_secret_prev: blank });
    for (const h of [blank, '', ' ', blank.trim(), SECRET]) expect(frontDoor.isFromFrontDoor(reqOf({ [H]: h }))).toBe(false);
    expect(errSpy).not.toHaveBeenCalled();
  });

  test('an unset slot is no secret at all: a header spelling "null" or "undefined" matches nothing', async () => {
    await settings({ front_door_mode: 'accept' });
    for (const h of ['null', 'undefined', 'NaN', '[object Object]']) expect(frontDoor.isFromFrontDoor(reqOf({ [H]: h }))).toBe(false);
  });

  test('sameSecret: equal non-empty strings only — an empty one equals nothing, not even another empty one', () => {
    expect(frontDoor.sameSecret(SECRET, SECRET)).toBe(true);
    expect(frontDoor.sameSecret('', '')).toBe(false);
    expect(frontDoor.sameSecret(SECRET, '')).toBe(false);
    expect(frontDoor.sameSecret('', SECRET)).toBe(false);
    expect(frontDoor.sameSecret(SECRET, null)).toBe(false);
    expect(frontDoor.sameSecret(undefined, undefined)).toBe(false);
    expect(frontDoor.sameSecret(SECRET, WRONG_SAME_LENGTH)).toBe(false);
    expect(() => frontDoor.sameSecret(SECRET, SECRET + 'A')).not.toThrow();
    expect(frontDoor.sameSecret(SECRET, SECRET + 'A')).toBe(false);
  });

  test.each(cases)('mode off — %s: never from the front door', async (_name, header, rows) => {
    await settings({ front_door_mode: 'off', ...rows });
    expect(frontDoor.isFromFrontDoor(reqOf(header === undefined ? {} : { [H]: header }))).toBe(false);
  });

  test('a header that is not a string never matches and never throws', async () => {
    await settings({ front_door_mode: 'accept', ...both });
    for (const v of [[SECRET], 7, null, { length: SECRET.length }, true]) {
      const req = { headers: { [H]: v }, hostname: 'x', socket: {} };
      expect(frontDoor.isFromFrontDoor(req)).toBe(false);
    }
  });

  test('judged once per request: a later change of header or setting does not change the answer', async () => {
    await settings({ front_door_mode: 'accept', ...both });
    const req = reqOf({ [H]: SECRET });
    expect(frontDoor.isFromFrontDoor(req)).toBe(true);
    delete req.headers[H];
    await settings({ front_door_mode: 'off' });
    expect(frontDoor.isFromFrontDoor(req)).toBe(true);
    expect(frontDoor.modeOf(req)).toBe('accept');
    // the mark is a non-enumerable Symbol: a test comparing request objects with toEqual never sees it
    expect(Object.getOwnPropertySymbols(req)).toHaveLength(1);
    expect(Object.getOwnPropertySymbols(req).filter((s) => Object.prototype.propertyIsEnumerable.call(req, s))).toEqual([]);
    expect(req).toEqual(reqOf({}));
    expect(JSON.stringify(req)).not.toContain('fromDoor');
  });

  test('settings that cannot be read: not from the front door, the last mode stands, one error line, no secret in it', async () => {
    await settings({ front_door_mode: 'enforce', ...both });
    expect(frontDoor.modeOf(reqOf())).toBe('enforce');
    const spy = jest.spyOn(firmConfig, 'platformCfg').mockImplementation(() => { throw new Error('boom'); });
    try {
      const req = reqOf({ [H]: SECRET, host: 'app.4lsg.com' });
      expect(frontDoor.isFromFrontDoor(req)).toBe(false);
      expect(frontDoor.modeOf(req)).toBe('enforce');
      expect(frontDoor.modeOf(reqOf())).toBe('enforce');
      expect(errSpy).toHaveBeenCalledTimes(1);
      expect(errSpy.mock.calls.flat().join(' ')).toMatch(/could not read the front-door settings.*boom/);
      expect(errSpy.mock.calls.flat().join(' ')).not.toContain(SECRET);
    } finally { spy.mockRestore(); }
  });

  test('before any mode was ever read, settings that cannot be read mean off', () => {
    const spy = jest.spyOn(firmConfig, 'platformCfg').mockImplementation(() => { throw new Error('boom'); });
    try {
      expect(frontDoor.modeOf(reqOf({ [H]: SECRET }))).toBe('off');
    } finally { spy.mockRestore(); }
  });

  test('a frozen request object is judged without throwing', async () => {
    await settings({ front_door_mode: 'accept', ...both });
    const req = Object.freeze(reqOf({ [H]: SECRET }));
    expect(frontDoor.isFromFrontDoor(req)).toBe(true);
    expect(frontDoor.isFromFrontDoor(req)).toBe(true);
  });
});

describe('hostOf and hostCandidates', () => {
  const door = { [H]: SECRET };

  describe('mode off: exactly what pageLanding always read', () => {
    beforeEach(() => settings({ front_door_mode: 'off', ...both }));

    test.each([
      [{ host: 'App.4LSG.com:8080' }, 'app.4lsg.com'],
      [{ host: 'app.4lsg.com', 'x-original-host': '4LSG.com:443' }, '4lsg.com'],
      [{ host: 'app.4lsg.com', 'x-forwarded-host': 'www.4lsg.com' }, 'www.4lsg.com'],
      [{ host: 'app.4lsg.com', 'x-forwarded-host': 'www.4lsg.com', 'x-original-host': '4lsg.com' }, '4lsg.com'],
      [{}, ''],
      // not publicHosts.normalize: a scheme or a path is left as it always was
      [{ host: 'app.4lsg.com', 'x-original-host': 'https://4lsg.com/x' }, 'https://4lsg.com/x'],
    ])('%j → %j', (headers, expected) => {
      expect(frontDoor.hostOf(reqOf(headers))).toBe(expected);
    });

    test('a correct secret changes nothing', () => {
      const headers = { host: 'app.4lsg.com', 'x-original-host': '4lsg.com', 'x-forwarded-host': 'www.4lsg.com' };
      const plain = reqOf(headers);
      const withSecret = reqOf({ ...headers, ...door });
      expect(frontDoor.hostOf(withSecret)).toBe(frontDoor.hostOf(plain));
      expect(frontDoor.hostCandidates(withSecret)).toEqual(frontDoor.hostCandidates(plain));
    });

    test('the candidates are the three client-reachable names, raw', () => {
      expect(frontDoor.hostCandidates(reqOf({ host: 'App.4lsg.com:80', 'x-original-host': 'a.example', 'x-forwarded-host': 'b.example, c.example' })))
        .toEqual(['a.example', 'b.example', 'App.4lsg.com:80']);
      expect(frontDoor.hostCandidates(reqOf({ host: 'app.4lsg.com' }))).toEqual([undefined, '', 'app.4lsg.com']);
    });
  });

  describe.each(['accept', 'enforce'])('mode %s', (mode) => {
    beforeEach(() => settings({ front_door_mode: mode, ...both }));

    test('from the front door: x-original-host, normalized', () => {
      const req = reqOf({ host: 'svc-1.run.app', 'x-original-host': 'HTTPS://4LSG.com:443/x', 'x-forwarded-host': 'evil.example', ...door });
      expect(frontDoor.hostOf(req)).toBe('4lsg.com');
      expect(frontDoor.hostCandidates(req)).toEqual(['HTTPS://4LSG.com:443/x']);
    });

    test.each([[undefined], [''], ['   ']])('from the front door with x-original-host %j: the raw Host, never X-Forwarded-Host', (xoh) => {
      const headers = { host: 'Svc-1.run.app:443', 'x-forwarded-host': '4lsg.com', ...door };
      if (xoh !== undefined) headers['x-original-host'] = xoh;
      const req = reqOf(headers);
      expect(frontDoor.hostOf(req)).toBe('svc-1.run.app');
      expect(frontDoor.hostCandidates(req)).toEqual(['Svc-1.run.app:443']);
    });

    test.each([
      ['no secret', {}],
      ['a wrong secret', { [H]: WRONG_SAME_LENGTH }],
    ])('%s: the raw Host only — x-original-host and X-Forwarded-Host are not read', (_n, extra) => {
      const req = reqOf({ host: 'App.4lsg.com:8080', 'x-original-host': '4lsg.com', 'x-forwarded-host': 'www.4lsg.com', ...extra });
      expect(frontDoor.hostOf(req)).toBe('app.4lsg.com');
      expect(frontDoor.hostCandidates(req)).toEqual(['App.4lsg.com:8080']);
    });

    test('no Host header at all: an empty host, one empty candidate', () => {
      const req = reqOf({ 'x-original-host': '4lsg.com' });
      expect(frontDoor.hostOf(req)).toBe('');
      expect(frontDoor.hostCandidates(req)).toEqual(['']);
    });
  });
});

describe('clientIpOf (and lib/rateLimiter.getClientIp, which is it)', () => {
  const door = { [H]: SECRET };

  test('rateLimiter.getClientIp answers what clientIpOf answers', async () => {
    await settings({ front_door_mode: 'accept', ...both });
    const h = { 'x-forwarded-for': '1.1.1.1, 2.2.2.2', 'cf-connecting-ip': '9.9.9.9' };
    expect(rateLimiter.getClientIp(reqOf({ ...h, ...door }))).toBe('9.9.9.9');
    expect(rateLimiter.getClientIp(reqOf(h))).toBe('2.2.2.2');
  });

  describe.each(['off', 'accept', 'enforce'])('mode %s, not from the front door', (mode) => {
    beforeEach(() => settings({ front_door_mode: mode, ...both }));
    const extra = mode === 'off' ? door : {};      // in off even a correct secret earns nothing

    test('the last X-Forwarded-For element; cf-connecting-ip is not read', () => {
      expect(frontDoor.clientIpOf(reqOf({ 'x-forwarded-for': '6.6.6.6, 7.7.7.7 ', 'cf-connecting-ip': '9.9.9.9', ...extra }))).toBe('7.7.7.7');
    });
    test('no X-Forwarded-For: req.ip, then the socket, then "unknown" — never cf-connecting-ip', () => {
      const h = { 'cf-connecting-ip': '9.9.9.9', ...extra };
      expect(frontDoor.clientIpOf(reqOf(h))).toBe('10.0.0.1');
      expect(frontDoor.clientIpOf(reqOf(h, { ip: undefined, socket: { remoteAddress: '10.0.0.2' } }))).toBe('10.0.0.2');
      expect(frontDoor.clientIpOf(reqOf(h, { ip: undefined, socket: undefined }))).toBe('unknown');
    });
    test('an X-Forwarded-For that ends empty falls to req.ip', () => {
      expect(frontDoor.clientIpOf(reqOf({ 'x-forwarded-for': '6.6.6.6, ', ...extra }))).toBe('10.0.0.1');
    });
    test('x-yc-client-ip is not read either, with or without cf-connecting-ip', () => {
      expect(frontDoor.clientIpOf(reqOf({ 'x-forwarded-for': '6.6.6.6, 7.7.7.7', [CIP]: '8.8.8.8', ...extra }))).toBe('7.7.7.7');
      expect(frontDoor.clientIpOf(reqOf({ 'x-forwarded-for': '6.6.6.6, 7.7.7.7', [CIP]: '8.8.8.8', 'cf-connecting-ip': '9.9.9.9', ...extra }))).toBe('7.7.7.7');
      expect(frontDoor.clientIpOf(reqOf({ [CIP]: '8.8.8.8', ...extra }))).toBe('10.0.0.1');
    });
  });

  describe.each(['accept', 'enforce'])('mode %s, from the front door', (mode) => {
    beforeEach(() => settings({ front_door_mode: mode, ...both }));

    test.each([['203.0.113.7', '203.0.113.7'], [' 203.0.113.7 ', '203.0.113.7'], ['2001:db8::1', '2001:db8::1']])(
      'cf-connecting-ip %j is the client IP', (cf, expected) => {
        expect(frontDoor.clientIpOf(reqOf({ 'x-forwarded-for': '6.6.6.6, 7.7.7.7', 'cf-connecting-ip': cf, ...door }))).toBe(expected);
      });
    test.each([[undefined], [''], ['not-an-ip'], ['203.0.113.7, 1.1.1.1'], ['203.0.113.7:443'], ['999.1.1.1']])(
      'cf-connecting-ip %j is not an IP: the last X-Forwarded-For element', (cf) => {
        const h = { 'x-forwarded-for': '6.6.6.6, 7.7.7.7', ...door };
        if (cf !== undefined) h['cf-connecting-ip'] = cf;
        expect(frontDoor.clientIpOf(reqOf(h))).toBe('7.7.7.7');
      });
    test('the previous secret earns it too', () => {
      expect(frontDoor.clientIpOf(reqOf({ 'x-forwarded-for': '7.7.7.7', 'cf-connecting-ip': '9.9.9.9', [H]: PREV }))).toBe('9.9.9.9');
      expect(frontDoor.clientIpOf(reqOf({ 'x-forwarded-for': '7.7.7.7', [CIP]: '8.8.8.8', [H]: PREV }))).toBe('8.8.8.8');
    });

    test('the header is named x-yc-client-ip, once', () => {
      expect(CIP).toBe('x-yc-client-ip');
    });
    test.each([['198.51.100.8', '198.51.100.8'], [' 198.51.100.8 ', '198.51.100.8'], ['2001:db8::8', '2001:db8::8']])(
      'x-yc-client-ip %j is the client IP, and beats cf-connecting-ip', (own, expected) => {
        expect(frontDoor.clientIpOf(reqOf({ 'x-forwarded-for': '6.6.6.6, 7.7.7.7', [CIP]: own, ...door }))).toBe(expected);
        expect(frontDoor.clientIpOf(reqOf({ 'x-forwarded-for': '6.6.6.6, 7.7.7.7', [CIP]: own, 'cf-connecting-ip': '9.9.9.9', ...door }))).toBe(expected);
      });
    test.each([[''], ['  '], ['not-an-ip'], ['198.51.100.8, 1.1.1.1'], ['198.51.100.8:443'], ['999.1.1.1'], ['[2001:db8::8]']])(
      'x-yc-client-ip %j is not an IP: cf-connecting-ip when that is one, else the last X-Forwarded-For element', (own) => {
        const h = { 'x-forwarded-for': '6.6.6.6, 7.7.7.7', [CIP]: own, ...door };
        expect(frontDoor.clientIpOf(reqOf({ ...h, 'cf-connecting-ip': '9.9.9.9' }))).toBe('9.9.9.9');
        expect(frontDoor.clientIpOf(reqOf({ ...h, 'cf-connecting-ip': 'nor-this' }))).toBe('7.7.7.7');
        expect(frontDoor.clientIpOf(reqOf(h))).toBe('7.7.7.7');
      });
    test('a repeated x-yc-client-ip (an array) is not an IP', () => {
      const h = { 'x-forwarded-for': '6.6.6.6, 7.7.7.7', ...door };
      const req = reqOf(h);
      req.headers[CIP] = ['198.51.100.8', '198.51.100.9'];
      expect(frontDoor.clientIpOf(req)).toBe('7.7.7.7');
    });
  });
});

describe('kindOfHost', () => {
  test.each([
    ['4lsg.com', 'public'], ['WWW.4lsg.com:443', 'public'], ['https://4lsg.com/x', 'public'],
    ['app.4lsg.com', 'app'],            // the app_url setting
    ['APP.4lsg.com:8080', 'app'],
    ['4lsg.yisracase.com', 'app'],      // an active role 'app' row
    ['portal.vmc.example', 'portal'],   // an active role 'portal' row
    ['PORTAL.vmc.example:443', 'portal'], ['xportal.vmc.example', 'unknown'],
    ['svc-1.run.app', 'unknown'], ['evil.example', 'unknown'], ['', 'unknown'], [null, 'unknown'], [undefined, 'unknown'],
    ['sub.4lsg.com', 'unknown'], ['4lsg.com.evil.example', 'unknown'],
  ])('%j is %s', (host, kind) => {
    expect(frontDoor.kindOfHost(host)).toBe(kind);
  });

  test('no app_url: only the app rows are app hosts, and an empty host is still unknown', async () => {
    const saved = process.env.APP_URL;
    delete process.env.APP_URL;
    try {
      await settings({ app_url: '' });
      expect(frontDoor.kindOfHost('app.4lsg.com')).toBe('unknown');
      expect(frontDoor.kindOfHost('4lsg.yisracase.com')).toBe('app');
      expect(frontDoor.kindOfHost('')).toBe('unknown');
    } finally { if (saved !== undefined) process.env.APP_URL = saved; }
  });

  test('a host that is both the app_url and a public row is public (the public gate wins)', async () => {
    await settings({ app_url: 'https://4lsg.com' });
    expect(frontDoor.kindOfHost('4lsg.com')).toBe('public');
  });

  test('a host that is both the app_url and a portal row is a portal host (the narrower surface wins)', async () => {
    await settings({ app_url: 'https://portal.vmc.example' });
    expect(frontDoor.kindOfHost('portal.vmc.example')).toBe('portal');
  });

  test('no host list loaded: a public host is unknown, the app_url host still app', () => {
    seedPublicHosts('');
    expect(frontDoor.kindOfHost('portal.vmc.example')).toBe('unknown');
    expect(frontDoor.kindOfHost('4lsg.com')).toBe('unknown');
    expect(frontDoor.kindOfHost('4lsg.yisracase.com')).toBe('unknown');
    expect(frontDoor.kindOfHost('app.4lsg.com')).toBe('app');
  });
});

describe('the direct-caller list', () => {
  test.each([
    '/process-jobs', '/mailbox-ingest', '/process-job/7', '/process-job/18446744073709551615',
    '/process-domain-event/12', '/process-hook-execution/345', '/internal/hook-replay',
  ])('%s is exempt', (p) => expect(frontDoor.isDirectPath(p)).toBe(true));

  test.each([
    '/', '/login', '/process-jobs/', '/process-jobs/x', '/Process-Jobs', '/process-jobsx', '/x/process-jobs',
    '/mailbox-ingest/', '/mailbox-ingest/x', '/process-job', '/process-job/', '/process-job/abc', '/process-job/7/x',
    '/process-job/7abc', '/process-job/-1', '/process-job/' + '1'.repeat(21),
    '/process-domain-event/', '/process-domain-event/x', '/process-hook-execution/', '/process-hook-execution/1/2',
    '/internal', '/internal/', '/internal/hook-replay/', '/internal/hook-replayx', '/internal/other',
    '/hooks/anything', '/api/process-jobs', '', undefined, null, 7,
  ])('%j is not', (p) => expect(frontDoor.isDirectPath(p)).toBe(false));

  test('the list is exactly these six, each anchored at both ends', () => {
    expect(frontDoor.DIRECT_PATHS.map(String)).toEqual([
      '/^\\/process-jobs$/', '/^\\/mailbox-ingest$/', '/^\\/process-job\\/\\d{1,20}$/',
      '/^\\/process-domain-event\\/\\d{1,20}$/', '/^\\/process-hook-execution\\/\\d{1,20}$/', '/^\\/internal\\/hook-replay$/',
    ]);
    expect(Object.isFrozen(frontDoor.DIRECT_PATHS)).toBe(true);
  });

  test('every exempt path is a route that checks its own credential (jwtOrApiKey)', () => {
    const fs = require('fs');
    const path = require('path');
    const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    const jobs = read('routes/process_jobs.js');
    expect(jobs).toMatch(/router\.all\("\/process-jobs", jwtOrApiKey,/);
    expect(jobs).toMatch(/router\.post\("\/process-job\/:id", jwtOrApiKey,/);
    expect(jobs).toMatch(/router\.post\("\/process-domain-event\/:id", jwtOrApiKey,/);
    expect(jobs).toMatch(/router\.post\("\/process-hook-execution\/:id", jwtOrApiKey,/);
    expect(read('routes/mailboxIngest.js')).toMatch(/router\.all\('\/mailbox-ingest', jwtOrApiKey,/);
    expect(read('routes/internal/hookReplay.js')).toContain('router.post(hookSpool.REPLAY_PATH, jwtOrApiKey,');
    // …and the paths the enqueuers build are the ones on the list
    const tq = read('lib/taskQueue.js');
    for (const p of ['/process-job/${jobId}', '/process-domain-event/${queueId}', '/process-hook-execution/${executionId}']) expect(tq).toContain(p);
    expect(read('lib/hookSpool.js')).toMatch(/REPLAY_PATH = '\/internal\/hook-replay'/);
  });
});

describe('isLoopback: the socket, never req.ip', () => {
  test.each([['127.0.0.1', true], ['::1', true], ['::ffff:127.0.0.1', true],
    ['10.0.0.1', false], ['169.254.1.1', false], ['::ffff:10.0.0.1', false], ['127.0.0.2', false], ['', false], [undefined, false]])(
    'socket %j → %s', (addr, expected) => {
      expect(frontDoor.isLoopback({ ip: '127.0.0.1', headers: { 'x-forwarded-for': '127.0.0.1' }, socket: { remoteAddress: addr } })).toBe(expected);
    });
  test('no socket: not loopback', () => {
    expect(frontDoor.isLoopback({ ip: '127.0.0.1', headers: {} })).toBe(false);
    expect(frontDoor.isLoopback(undefined)).toBe(false);
  });
});

describe('mode off: a client-sent host header is noted once an hour per (Host, header)', () => {
  const note = (headers, now) => frontDoor.noteClientHostHeaders(reqOf(headers), now);
  const lines = () => logSpy.mock.calls.map((c) => c.join(' '));
  const LINE = (host, name, value) => `[frontDoor] client-sent host header: Host=${host} ${name}=${value} (read today; ignored once front_door_mode is accept)`;

  test('one line per (Host, header name) an hour, showing the first value seen; again after an hour', () => {
    const t0 = 1_800_000_000_000;
    note({ host: 'app.4lsg.com', 'x-original-host': '4lsg.com' }, t0);
    note({ host: 'app.4lsg.com', 'x-original-host': '4LSG.com:443' }, t0 + 1000);
    note({ host: 'app.4lsg.com', 'x-original-host': 'other.example' }, t0 + 2000);          // another value: same pair, no line
    note({ host: 'App.4lsg.com:8080', 'x-original-host': '4lsg.com' }, t0 + frontDoor.NOTE_TTL_MS - 1);
    expect(lines()).toEqual([LINE('app.4lsg.com', 'x-original-host', '4lsg.com')]);
    note({ host: 'app.4lsg.com', 'x-original-host': 'later.example' }, t0 + frontDoor.NOTE_TTL_MS);
    expect(lines()).toEqual([LINE('app.4lsg.com', 'x-original-host', '4lsg.com'), LINE('app.4lsg.com', 'x-original-host', 'later.example')]);
    note({ host: 'app.4lsg.com', 'x-forwarded-host': '4lsg.com, x.example' }, t0);           // another header name
    note({ host: 'www.4lsg.com', 'x-original-host': '4lsg.com' }, t0);                       // another Host
    expect(lines().slice(2)).toEqual([LINE('app.4lsg.com', 'x-forwarded-host', '4lsg.com'), LINE('www.4lsg.com', 'x-original-host', '4lsg.com')]);
    expect(frontDoor._test().noted.size).toBe(3);
  });

  test('500 distinct forged values on one Host: ONE line, one key — and a second Host / header pair still gets its line', () => {
    const t0 = 1_800_000_000_000;
    for (let i = 0; i < 500; i++) note({ host: 'app.4lsg.com', 'x-forwarded-host': `r${i}.attacker.example` }, t0 + i);
    expect(lines()).toEqual([LINE('app.4lsg.com', 'x-forwarded-host', 'r0.attacker.example')]);
    expect(frontDoor._test().noted.size).toBe(1);
    note({ host: 'app.4lsg.com', 'x-original-host': 'legit-proxy.example' }, t0 + 600);
    note({ host: '4lsg.com', 'x-forwarded-host': 'legit-proxy.example' }, t0 + 601);
    expect(lines().slice(1)).toEqual([LINE('app.4lsg.com', 'x-original-host', 'legit-proxy.example'), LINE('4lsg.com', 'x-forwarded-host', 'legit-proxy.example')]);
    expect(frontDoor._test().notShown).toBe(0);
  });

  test('a full map: pairs that find no room are counted and the count is logged once an hour', () => {
    const t0 = 1_800_000_000_000;
    const MORE = /^\[frontDoor\] (\d+) more client-sent host header pairs not shown \(the log keeps 200 an hour\)$/;
    const more = () => lines().filter((l) => MORE.test(l));
    for (let i = 0; i < frontDoor.NOTE_MAX; i++) note({ host: `h${i}.example`, 'x-original-host': 'x.example' }, t0);
    expect(frontDoor._test().noted.size).toBe(frontDoor.NOTE_MAX);
    expect(lines()).toHaveLength(frontDoor.NOTE_MAX);
    expect(more()).toEqual([]);
    // the 201st pair: no line of its own; the first count line says so at once
    note({ host: 'late-1.example', 'x-original-host': 'x.example' }, t0 + 1);
    expect(more()).toEqual(['[frontDoor] 1 more client-sent host header pairs not shown (the log keeps 200 an hour)']);
    // three more within the hour: counted, nothing printed
    for (const n of [2, 3, 4]) note({ host: `late-${n}.example`, 'x-original-host': 'x.example' }, t0 + n);
    expect(lines()).toHaveLength(frontDoor.NOTE_MAX + 1);
    expect(frontDoor._test()).toMatchObject({ notShown: 3 });
    expect(frontDoor._test().noted.size).toBe(frontDoor.NOTE_MAX);
    // a pair already in the map is not counted as left out
    note({ host: 'h5.example', 'x-original-host': 'y.example' }, t0 + 5);
    expect(frontDoor._test().notShown).toBe(3);
    // still inside the count line's hour: a 5th is counted, still no second line
    note({ host: 'late-5.example', 'x-original-host': 'x.example' }, t0 + frontDoor.NOTE_TTL_MS - 1);
    expect(more()).toHaveLength(1);
    expect(frontDoor._test().notShown).toBe(4);
    // an hour after the first count line: the next event prints the count, once, and starts again
    note({ host: 'next.example', 'x-original-host': 'x.example' }, t0 + 1 + frontDoor.NOTE_TTL_MS);
    expect(more()).toEqual([
      '[frontDoor] 1 more client-sent host header pairs not shown (the log keeps 200 an hour)',
      '[frontDoor] 4 more client-sent host header pairs not shown (the log keeps 200 an hour)',
    ]);
    expect(frontDoor._test().notShown).toBe(0);
    // …and that event, the old keys having expired, got its own line and a swept map
    expect(lines()[lines().length - 1]).toBe(LINE('next.example', 'x-original-host', 'x.example'));
    expect(frontDoor._test().noted.size).toBe(1);
    // nothing left out, nothing more to say an hour later
    note({ host: 'next.example', 'x-original-host': 'x.example' }, t0 + 1 + 2 * frontDoor.NOTE_TTL_MS);
    expect(more()).toHaveLength(2);
  });

  test('a pair already noted is refreshed on its hour even when the map is full', () => {
    const t0 = 1_800_000_000_000;
    note({ host: 'first.example', 'x-original-host': 'x.example' }, t0);
    for (let i = 1; i < frontDoor.NOTE_MAX; i++) note({ host: `h${i}.example`, 'x-original-host': 'x.example' }, t0 + 1000);
    expect(frontDoor._test().noted.size).toBe(frontDoor.NOTE_MAX);
    note({ host: 'first.example', 'x-original-host': 'x.example' }, t0 + frontDoor.NOTE_TTL_MS);     // only this key has expired
    expect(lines()).toHaveLength(frontDoor.NOTE_MAX + 1);
    expect(frontDoor._test()).toMatchObject({ notShown: 0 });
    expect(frontDoor._test().noted.size).toBe(frontDoor.NOTE_MAX);
  });

  test('both headers on one request: a line each', () => {
    note({ host: 'app.4lsg.com', 'x-original-host': 'a.example', 'x-forwarded-host': 'b.example' }, 1);
    expect(lines()).toHaveLength(2);
  });

  test('a request with neither header costs nothing: not even a host is normalized', () => {
    const spy = jest.spyOn(publicHosts, 'normalize');
    try {
      note({ host: 'app.4lsg.com' }, 1);
      expect(spy).not.toHaveBeenCalled();
      note({ host: 'app.4lsg.com', 'x-original-host': 'app.4lsg.com' }, 1);
      expect(spy).toHaveBeenCalled();
    } finally { spy.mockRestore(); }
  });

  test('nothing when neither header is sent, or when it agrees with the Host', () => {
    note({ host: 'app.4lsg.com' }, 1);
    note({ host: 'App.4lsg.com:8080', 'x-original-host': 'app.4lsg.com', 'x-forwarded-host': 'APP.4lsg.com' }, 1);
    expect(lines()).toEqual([]);
    expect(frontDoor._test().noted.size).toBe(0);
  });

  test('a blank header that disagrees with the Host is noted (something sent it)', () => {
    note({ host: 'app.4lsg.com', 'x-original-host': '' }, 1);
    expect(lines()).toEqual(['[frontDoor] client-sent host header: Host=app.4lsg.com x-original-host= (read today; ignored once front_door_mode is accept)']);
  });

  test('the value is cut to 100 characters and to host characters: nothing a client sends can forge a log line', () => {
    note({ host: 'app.4lsg.com', 'x-original-host': 'evil.example\n[frontDoor] FAKE line "x" ' + 'a'.repeat(300) }, 1);
    const [line] = lines();
    expect(line).not.toMatch(/\n|"| FAKE/);
    expect(line).toContain('x-original-host=evil.example?[frontdoor]?fake?line??x??aaaa');
    expect(line.length).toBeLessThan(260);
  });

  test('no other header reaches the line', () => {
    note({ host: 'app.4lsg.com', 'x-original-host': '4lsg.com', [H]: SECRET, authorization: 'Bearer zzz', cookie: 'c=1' }, 1);
    expect(lines().join('\n')).not.toMatch(/zzz|c=1|test-front-door/);
  });

});

describe('the gate\'s own error, called directly', () => {
  // a request whose headers object throws when the gate looks for the secret to delete
  const badReq = () => ({ headers: new Proxy({ host: 'app.4lsg.com' }, { has() { throw new Error('drop-boom'); } }), socket: { remoteAddress: '10.0.0.1' }, path: '/login' });
  const resOf = () => {
    const res = { sent: null, headers: {} };
    res.status = (c) => { res.code = c; return res; };
    res.set = (k, v) => { res.headers[k] = v; return res; };
    res.type = (t) => { res.contentType = t; return res; };
    res.send = (b) => { res.sent = b; return res; };
    return res;
  };
  test.each([['off', undefined], ['accept', undefined], ['enforce', 503]])('mode %s', async (mode, code) => {
    await settings({ front_door_mode: mode, ...both });
    const res = resOf();
    const next = jest.fn();
    frontDoor.middleware()(badReq(), res, next);
    if (code === undefined) {
      expect(next).toHaveBeenCalledTimes(1);
      expect(next).toHaveBeenCalledWith();
      expect(res.sent).toBeNull();
    } else {
      expect(next).not.toHaveBeenCalled();
      expect(res).toMatchObject({ code, sent: 'Service Unavailable', contentType: 'text/plain', headers: { 'Cache-Control': 'no-store' } });
    }
    expect(errSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/\[frontDoor\] middleware error: drop-boom/);
  });
});

describe('dropSecretHeader', () => {
  test('removes the header and its rawHeaders pair, whatever its case; nothing else', () => {
    const req = {
      headers: { host: 'a', [H]: SECRET, 'x-api-key': 'k' },
      rawHeaders: ['Host', 'a', 'X-YC-Front-Door', SECRET, 'x-api-key', 'k', 'x-yc-front-door', PREV],
    };
    frontDoor.dropSecretHeader(req);
    expect(req.headers).toEqual({ host: 'a', 'x-api-key': 'k' });
    expect(req.rawHeaders).toEqual(['Host', 'a', 'x-api-key', 'k']);
  });
  test('a request without it, or without rawHeaders, is left alone', () => {
    const req = { headers: { host: 'a' } };
    frontDoor.dropSecretHeader(req);
    expect(req).toEqual({ headers: { host: 'a' } });
  });
  // node builds req.headers lazily, from rawHeaders and the header COUNT it took at parse time. Splice rawHeaders
  // before the first read and that read throws ("reading 'length'") — for every request through the front door, in
  // whatever reads a header next. dropSecretHeader reads req.headers FIRST; this pins that order on node's own
  // message object, where nothing has read the headers yet.
  test('on a request whose headers nothing has read yet: both places are cleared and req.headers still reads', () => {
    const req = new (require('http').IncomingMessage)(new (require('net').Socket)());
    const raw = ['Host', 'a', 'X-YC-Front-Door', SECRET, 'x-api-key', 'k'];
    req._addHeaderLines(raw, raw.length);
    frontDoor.dropSecretHeader(req);
    expect(req.rawHeaders).toEqual(['Host', 'a', 'x-api-key', 'k']);
    expect(req.headers).toEqual({ host: 'a', 'x-api-key': 'k' });
  });
});

// ─────────────────────────────────────────────────────────────────────────
// The middleware in server.js order, over real sockets.
// ─────────────────────────────────────────────────────────────────────────
describe('through the middleware chain (server.js order)', () => {
  const FIRM = 'https://firm-site.example';
  const PAGES = {
    mypage: { id: 1, slug: 'mypage', host: null, path: null, status: 'live', hook_slug: null, thankyou_url: null, html: '<h1>MYPAGE</h1>' },
  };
  const db = {
    query: jest.fn(async (sql, params) => {
      if (/FROM host_routes WHERE active = 1/i.test(sql)) return [[]];
      if (/FROM pages WHERE slug = \?/i.test(sql)) {
        const row = PAGES[String(params[0])];
        return [row ? [row] : []];
      }
      return [[]];
    }),
  };

  let server, port, loopbackSeen, notLoopback, seenHeaders, loopbackThrows;
  const pageLanding = require('../routes/pageLanding');

  beforeAll((done) => {
    process.env.FIRM_URL = FIRM;
    process.env.LANDING_REDIRECT = '1';
    require('../services/hostRouteService')._reset();
    const app = express();
    app.set('trust proxy', 1);
    // every jest request arrives over loopback: the seam says whether this one "did"
    app.use(frontDoor.middleware({
      loopback: (req) => {
        if (loopbackThrows) throw new Error('gate-boom');
        loopbackSeen.push(frontDoor.isLoopback(req));
        return !notLoopback;
      },
      readyWaitMs: 200,
    }));
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    app.use(pageLanding.pageHostMiddleware({ getDb: () => db, readyWaitMs: 200 }));
    app.use((req, _res, next) => { req.db = db; next(); });
    app.use(pageLanding);
    const probe = (name) => (req, res) => {
      seenHeaders.push({ headers: { ...req.headers }, raw: [...req.rawHeaders] });
      res.json({ probe: name, ip: rateLimiter.getClientIp(req), host: frontDoor.hostOf(req), fromDoor: frontDoor.isFromFrontDoor(req) });
    };
    app.get('/login', probe('LOGIN'));
    app.get('/', probe('SHELL'));
    app.get('/api/firm-data', probe('FIRMDATA'));
    app.all('/api/readonly/front-door', probe('DIAG'));
    app.all('/api/readonly/sql', probe('SQL'));
    app.all('/process-jobs', probe('JOBS'));
    app.all('/mailbox-ingest', probe('MAILBOX'));
    app.post('/process-job/:id', probe('JOB'));
    app.post('/process-domain-event/:id', probe('DOMAINEVENT'));
    app.post('/process-hook-execution/:id', probe('HOOKEXEC'));
    app.post('/internal/hook-replay', probe('REPLAY'));
    app.post('/hooks/:slug', probe('HOOK'));
    server = app.listen(0, '127.0.0.1', () => { port = server.address().port; done(); });
  });
  afterAll((done) => {
    delete process.env.LANDING_REDIRECT;
    delete process.env.FIRM_URL;
    if (server.closeAllConnections) server.closeAllConnections();
    server.close(done);
  });
  beforeEach(() => { loopbackSeen = []; notLoopback = true; seenHeaders = []; loopbackThrows = false; });

  /** One request with the Host header we choose. Bounded at 5 s. */
  function call(host, p, { method = 'GET', headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: p, method, headers: { host, ...headers }, timeout: 5000, agent: false }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { text += c; });
        res.on('end', () => {
          let json = null;
          try { json = JSON.parse(text); } catch (_) { /* not json */ }
          resolve({ status: res.statusCode, headers: res.headers, text, json });
        });
      });
      req.on('timeout', () => req.destroy(new Error('request timed out')));
      req.on('error', reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
  }
  const door = { [H]: SECRET };
  const gated = (r) => { expect(r.status).toBe(302); expect(r.headers.location).toBe(FIRM); };
  const serves = (r, probe) => { expect(r.status).toBe(200); expect(r.json.probe).toBe(probe); expect(r.headers[frontDoor.REFUSAL_HEADER]).toBe(undefined); };

  describe('mode off — today, whatever the secret', () => {
    beforeEach(() => settings({ front_door_mode: 'off', ...both }));

    test('a correct secret is ignored: x-original-host is read from anyone, exactly as before', async () => {
      // forged x-original-host on the app host still RESTRICTS (the union rule)…
      gated(await call('app.4lsg.com', '/login', { headers: { 'x-original-host': '4lsg.com' } }));
      gated(await call('app.4lsg.com', '/login', { headers: { 'x-original-host': '4lsg.com', ...door } }));
      // …and a forged app host on a public Host does not widen
      gated(await call('4lsg.com', '/login', { headers: { 'x-original-host': 'app.4lsg.com', ...door } }));
      // the app host with no header serves; the secret earns no cf-connecting-ip
      const r = await call('app.4lsg.com', '/login', { headers: { ...door, 'cf-connecting-ip': '9.9.9.9', 'x-forwarded-for': '7.7.7.7' } });
      serves(r, 'LOGIN');
      expect(r.json).toMatchObject({ ip: '7.7.7.7', fromDoor: false, host: 'app.4lsg.com' });
    });

    test('nothing is refused: no secret, an unknown host, not loopback', async () => {
      serves(await call('svc-1.run.app', '/login'), 'LOGIN');
      serves(await call('svc-1.run.app', '/api/firm-data'), 'FIRMDATA');
      expect(loopbackSeen).toEqual([]);     // the loopback test is never even consulted
    });

    test('an unknown host with the correct secret is served too: off believes no secret, so nothing "came through the front door"', async () => {
      const r = await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'nobody.example', ...door } });
      serves(r, 'LOGIN');
      expect(r.json).toMatchObject({ host: 'nobody.example', fromDoor: false });
      serves(await call('svc-1.run.app', '/login', { headers: door }), 'LOGIN');
    });

    test('the secret header never reaches a handler; the client-sent host header is logged, the secret is not', async () => {
      serves(await call('app.4lsg.com', '/login', { headers: { ...door, 'x-forwarded-host': 'app.4lsg.com:443', 'X-Original-Host': 'other.example' } }), 'LOGIN');
      expect(seenHeaders).toHaveLength(1);
      expect(Object.keys(seenHeaders[0].headers)).not.toContain(H);
      expect(seenHeaders[0].raw.join('|').toLowerCase()).not.toContain(H);
      expect(JSON.stringify(seenHeaders[0])).not.toContain(SECRET);
      const lines = logSpy.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('[frontDoor]'));
      expect(lines).toEqual(['[frontDoor] client-sent host header: Host=app.4lsg.com x-original-host=other.example (read today; ignored once front_door_mode is accept)']);
    });

    test('an error inside the gate lets the request through', async () => {
      const spy = jest.spyOn(publicHosts, 'normalize').mockImplementation(() => { throw new Error('note-boom'); });
      try {
        serves(await call('app.4lsg.com', '/login', { headers: { 'x-original-host': 'x.example' } }), 'LOGIN');
        expect(errSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/\[frontDoor\] middleware error: note-boom/);
      } finally { spy.mockRestore(); }
    });
  });

  describe('mode accept', () => {
    beforeEach(() => settings({ front_door_mode: 'accept', ...both }));

    test('a direct request to the app host with a forged x-original-host: 4lsg.com is NOT public', async () => {
      const r = await call('app.4lsg.com', '/login', { headers: { 'x-original-host': '4lsg.com', 'x-forwarded-host': '4lsg.com' } });
      serves(r, 'LOGIN');
      expect(r.json).toMatchObject({ host: 'app.4lsg.com', fromDoor: false });
      // …and it is not handed the public surface either: no page at a root slug
      const page = await call('app.4lsg.com', '/mypage', { headers: { 'x-original-host': '4lsg.com' } });
      expect(page.text).not.toContain('MYPAGE');
    });

    test('a direct request to a public host with a forged x-original-host: app.4lsg.com IS still gated', async () => {
      gated(await call('4lsg.com', '/login', { headers: { 'x-original-host': 'app.4lsg.com', 'x-forwarded-host': 'app.4lsg.com' } }));
      gated(await call('4lsg.com', '/api/firm-data', { headers: { 'x-original-host': 'app.4lsg.com' } }));
      const page = await call('4lsg.com', '/mypage', { headers: { 'x-original-host': 'app.4lsg.com' } });
      expect(page.status).toBe(200);
      expect(page.text).toContain('MYPAGE');
    });

    test('a direct request\'s host is its raw Host for the redirect to the primary too: a forged x-original-host cannot make www serve in place', async () => {
      const r = await call('www.4lsg.com', '/mypage?x=1', { headers: { 'x-original-host': '4lsg.com', 'x-forwarded-host': '4lsg.com' } });
      expect(r.status).toBe(302);
      expect(r.headers.location).toBe('https://4lsg.com/mypage?x=1');
    });

    test('a wrong secret is a direct request', async () => {
      gated(await call('4lsg.com', '/login', { headers: { 'x-original-host': 'app.4lsg.com', [H]: WRONG_SAME_LENGTH } }));
      serves(await call('app.4lsg.com', '/login', { headers: { 'x-original-host': '4lsg.com', [H]: WRONG_SAME_LENGTH } }), 'LOGIN');
    });

    test('from the front door, x-original-host: 4lsg.com gets the public surface', async () => {
      gated(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': '4lsg.com', ...door } }));
      const page = await call('svc-1.run.app', '/mypage', { headers: { 'x-original-host': '4lsg.com', ...door } });
      expect(page.status).toBe(200);
      expect(page.text).toContain('MYPAGE');
      // the secondary public host canonicalizes on the name the front door gave
      const www = await call('svc-1.run.app', '/mypage?x=1', { headers: { 'x-original-host': 'www.4lsg.com', ...door } });
      expect(www.status).toBe(302);
      expect(www.headers.location).toBe('https://4lsg.com/mypage?x=1');
    });

    test('from the front door, x-original-host: 4lsg.yisracase.com (an app row) gets the app', async () => {
      const r = await call('svc-1.run.app', '/login', { headers: { 'x-original-host': '4lsg.yisracase.com', [H]: PREV } });
      serves(r, 'LOGIN');
      expect(r.json).toMatchObject({ host: '4lsg.yisracase.com', fromDoor: true });
      // the app host sends the migrated paths to the public host
      const p = await call('svc-1.run.app', '/p/mypage', { headers: { 'x-original-host': '4lsg.yisracase.com', ...door } });
      expect(p.status).toBe(302);
      expect(p.headers.location).toBe('https://4lsg.com/p/mypage');
    });

    test('from the front door, the Host is a public host but x-original-host names the app: the front door is believed', async () => {
      serves(await call('4lsg.com', '/login', { headers: { 'x-original-host': 'app.4lsg.com', ...door } }), 'LOGIN');
    });

    // ── S5a: an unknown host that came through the front door is refused ──
    const refused421 = (r) => {
      expect(r.status).toBe(421);
      expect(r.text).toBe('Misdirected Request');
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['content-type']).toMatch(/^text\/plain/);
      expect(r.headers[frontDoor.REFUSAL_HEADER]).toBe('unknown-host');   // ours: scripts/frontDoor.js tells this 421 from any other by it
    };

    test('NOT from the front door, nothing is refused whatever the Host: no secret, a wrong secret, an unknown host, a machine path, not loopback', async () => {
      serves(await call('svc-1.run.app', '/login'), 'LOGIN');
      serves(await call('nobody.example', '/login'), 'LOGIN');
      serves(await call('nobody.example', '/api/firm-data', { headers: { 'x-original-host': 'nobody.example' } }), 'FIRMDATA');
      const wrong = await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'nobody.example', [H]: WRONG_SAME_LENGTH } });
      serves(wrong, 'LOGIN');
      expect(wrong.json).toMatchObject({ host: 'svc-1.run.app', fromDoor: false });
      serves(await call('svc-1.run.app', '/process-jobs', { method: 'POST' }), 'JOBS');
      serves(await call('127.0.0.1:8080', '/api/firm-data'), 'FIRMDATA');
      expect(loopbackSeen).toEqual([]);     // the loopback test is never consulted in accept
    });

    test('from the front door, an unknown host: 421, exactly enforce\'s answer — never the staff app', async () => {
      refused421(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'nobody.example', ...door } }));
      refused421(await call('svc-1.run.app', '/', { headers: { 'x-original-host': 'nobody.example', ...door } }));
      refused421(await call('svc-1.run.app', '/api/firm-data', { headers: { 'x-original-host': 'nobody.example', ...door } }));
      // no x-original-host, or a blank one: the host is the raw Host, the bare run.app name — unknown
      refused421(await call('svc-1.run.app', '/login', { headers: door }));
      refused421(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': '', ...door } }));
      // a name that only looks like a known one
      refused421(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'app.4lsg.com.evil.example', ...door } }));
      // a machine path earns nothing for a front-door request on an unknown host; nor does the Host being a known one
      refused421(await call('svc-1.run.app', '/process-jobs', { method: 'POST', headers: { 'x-original-host': 'nobody.example', ...door } }));
      refused421(await call('app.4lsg.com', '/login', { headers: { 'x-original-host': 'nobody.example', ...door } }));
      expect(seenHeaders).toEqual([]);      // no handler ran
      expect(loopbackSeen).toEqual([]);
    });

    test('the PREVIOUS secret is the front door too: an unknown host is 421 on it', async () => {
      refused421(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'nobody.example', [H]: PREV } }));
      expect(seenHeaders).toEqual([]);
    });

    test('from the front door, every known kind is served: public, app row, the app_url host, portal', async () => {
      gated(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': '4lsg.com', ...door } }));
      expect((await call('svc-1.run.app', '/mypage', { headers: { 'x-original-host': '4lsg.com', ...door } })).text).toContain('MYPAGE');
      serves(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': '4lsg.yisracase.com', ...door } }), 'LOGIN');
      serves(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'app.4lsg.com', ...door } }), 'LOGIN');
      serves(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'APP.4lsg.com:443', [H]: PREV } }), 'LOGIN');
      const diag = await call('svc-1.run.app', '/api/readonly/front-door', { headers: { 'x-original-host': 'portal.vmc.example', ...door } });
      serves(diag, 'DIAG');
      expect(diag.json).toMatchObject({ host: 'portal.vmc.example', fromDoor: true });
      // the portal host's own gate answers (pageLanding), not this one
      const login = await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'portal.vmc.example', ...door } });
      expect([login.status, login.text]).toEqual([404, 'Not Found']);
    });

    test('a cold instance: the host is judged AFTER the first load of the host list — a known host served, an unknown one 421', async () => {
      for (const [host, check, p = '/mypage'] of [
        ['4lsg.com', (r) => { expect(r.status).toBe(200); expect(r.text).toContain('MYPAGE'); }],
        ['4lsg.yisracase.com', (r) => { expect(r.status).toBe(302); expect(r.headers.location).toBe('https://4lsg.com/p/mypage'); }, '/p/mypage'],
        // judged before the load this would be served (no list: accept is open) — the 421 is the wait
        ['nobody.example', refused421],
      ]) {
        let release;
        const gate = new Promise((r) => { release = r; });
        const hostsDb = { query: jest.fn(() => gate.then(() => [HOST_ROWS.map((r) => ({ ...r, brand_id: null }))])) };
        try {
          publicHosts._test({ db: hostsDb, resetCache: true });
          const pending = call('svc-1.run.app', p, { headers: { 'x-original-host': host, ...door } });
          setTimeout(release, 50);
          check(await pending);
          expect(hostsDb.query).toHaveBeenCalled();
        } finally {
          release();
          publicHosts._test({ db: null, resetCache: true, loadTimeoutMs: null });
        }
      }
    });

    test('a first load that FAILS: accept falls open — the unknown host is served as before, and so is the app_url host', async () => {
      const hostsDb = { query: jest.fn(async () => { throw new Error('hosts-db-down'); }) };
      try {
        publicHosts._test({ db: hostsDb, resetCache: true });
        const r = await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'nobody.example', ...door } });
        serves(r, 'LOGIN');
        expect(r.json).toMatchObject({ host: 'nobody.example', fromDoor: true });
        expect(hostsDb.query).toHaveBeenCalled();
        // an app ROW's host is unknown to this instance: served, not taken down
        serves(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': '4lsg.yisracase.com', ...door } }), 'LOGIN');
        serves(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'app.4lsg.com', ...door } }), 'LOGIN');
      } finally {
        publicHosts._test({ db: null, resetCache: true, loadTimeoutMs: null });
      }
    });

    test('a refresh that FAILS after a good load keeps the last good list: known hosts served, an unknown one still 421', async () => {
      let n = 0;
      const hostsDb = { query: jest.fn(async () => { n += 1; if (n === 1) return [HOST_ROWS.map((r) => ({ ...r, brand_id: null }))]; throw new Error('hosts-db-down'); }) };
      const realNow = Date.now;
      let skew = 0;
      const clock = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
      try {
        publicHosts._test({ db: hostsDb, resetCache: true });
        serves(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': '4lsg.yisracase.com', ...door } }), 'LOGIN');
        expect(n).toBe(1);
        skew = 10 * 60 * 1000;                                   // the list is long stale: the next reads ask again, and the asking fails
        for (let i = 0; i < 3; i++) {
          serves(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': '4lsg.yisracase.com', ...door } }), 'LOGIN');
          refused421(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'nobody.example', ...door } }));
        }
        expect(n).toBeGreaterThan(1);                            // a refresh WAS tried, and failed
      } finally {
        clock.mockRestore();
        publicHosts._test({ db: null, resetCache: true, loadTimeoutMs: null });
      }
    });

    test('a first load that outlasts the bounded wait: accept falls open after the bound', async () => {
      const hostsDb = { query: jest.fn(() => new Promise(() => {})) };
      try {
        publicHosts._test({ db: hostsDb, resetCache: true, loadTimeoutMs: 60000 });
        const t0 = Date.now();
        serves(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': '4lsg.yisracase.com', ...door } }), 'LOGIN');
        expect(Date.now() - t0).toBeGreaterThanOrEqual(150);       // it did wait (readyWaitMs 200)
        expect(Date.now() - t0).toBeLessThan(3000);
        serves(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'nobody.example', ...door } }), 'LOGIN');
      } finally {
        publicHosts._test({ db: null, resetCache: true, loadTimeoutMs: null });
      }
    });

    test('a host list of ANY one role is a list: with only a public, only an app or only a portal row loaded, an unknown host is 421', async () => {
      for (const row of HOST_ROWS.filter((r) => [1, 3, 4].includes(r.id))) {
        seedPublicHosts([row]);
        refused421(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'nobody.example', ...door } }));
      }
      // a load that landed NO active row reads the same as no load: open
      seedPublicHosts([]);
      serves(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'nobody.example', ...door } }), 'LOGIN');
    });

    test('an error while judging the host lets the request through (accept fails open on its own errors)', async () => {
      const spy = spyGateHosts({ appHosts: () => { throw new Error('kind-boom'); } });
      try {
        serves(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'nobody.example', ...door } }), 'LOGIN');
        expect(errSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/\[frontDoor\] middleware error: kind-boom/);
      } finally { spy.mockRestore(); }
    });

    test('the rate-limit key: a forged cf-connecting-ip without the secret changes nothing; with the secret it is the key', async () => {
      const h = { 'x-forwarded-for': '6.6.6.6, 7.7.7.7', 'cf-connecting-ip': '203.0.113.50' };
      expect((await call('app.4lsg.com', '/login', { headers: h })).json.ip).toBe('7.7.7.7');
      expect((await call('app.4lsg.com', '/login', { headers: { ...h, [H]: WRONG_SAME_LENGTH } })).json.ip).toBe('7.7.7.7');
      expect((await call('svc-1.run.app', '/login', { headers: { ...h, 'x-original-host': 'app.4lsg.com', ...door } })).json.ip).toBe('203.0.113.50');
    });

    test('the rate-limit key: x-yc-client-ip, the same way — forged without the secret it changes nothing; with it, it is the key', async () => {
      const h = { 'x-forwarded-for': '6.6.6.6, 7.7.7.7', 'X-Yc-Client-Ip': '203.0.113.60', 'cf-connecting-ip': '203.0.113.50' };
      expect((await call('app.4lsg.com', '/login', { headers: h })).json.ip).toBe('7.7.7.7');
      expect((await call('app.4lsg.com', '/login', { headers: { ...h, [H]: WRONG_SAME_LENGTH } })).json.ip).toBe('7.7.7.7');
      expect((await call('svc-1.run.app', '/login', { headers: { ...h, 'x-original-host': 'app.4lsg.com', ...door } })).json.ip).toBe('203.0.113.60');
    });

    test('pageLanding\'s own limiter uses that key: 11 posts from one front-door visitor are limited, whatever X-Forwarded-For says', async () => {
      const hookService = require('../services/hookService');
      PAGES.limited = { id: 9, slug: 'limited', host: null, path: null, status: 'live', hook_slug: 'lp-x', thankyou_url: null, html: '<h1>L</h1>' };
      const getHook = jest.spyOn(hookService, 'getHookBySlug').mockResolvedValue(null);   // no hook, no catch-all: looked up, nothing stored
      try {
        const post = (i, cf, extra) => call('svc-1.run.app', '/limited', {
          method: 'POST', body: 'name=a',
          headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-original-host': '4lsg.com', 'x-forwarded-for': `10.20.30.${i}`, 'cf-connecting-ip': cf, ...extra },
        });
        for (let i = 0; i < 10; i++) expect((await post(i, '198.51.100.77', door)).status).toBe(303);
        const lookups = getHook.mock.calls.length;
        expect(lookups).toBeGreaterThanOrEqual(10);
        expect((await post(10, '198.51.100.77', door)).status).toBe(303);
        expect(getHook.mock.calls.length).toBe(lookups);             // the 11th was dropped before the hook lookup
        // another visitor through the same front door is not limited
        expect((await post(10, '198.51.100.78', door)).status).toBe(303);
        expect(getHook.mock.calls.length).toBeGreaterThan(lookups);
        // …and a DIRECT visitor cannot pick its bucket with cf-connecting-ip: one X-Forwarded-For peer, eleven header values
        const direct = (i) => call('4lsg.com', '/limited', {
          method: 'POST', body: 'name=a',
          headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': '10.20.31.1', 'cf-connecting-ip': `198.51.101.${i}` },
        });
        for (let i = 0; i < 10; i++) expect((await direct(i)).status).toBe(303);
        const before = getHook.mock.calls.length;
        expect((await direct(10)).status).toBe(303);
        expect(getHook.mock.calls.length).toBe(before);
      } finally { getHook.mockRestore(); delete PAGES.limited; }
    });

    test('the secret header never reaches a handler, right or wrong', async () => {
      await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'app.4lsg.com', ...door } });
      await call('app.4lsg.com', '/login', { headers: { 'X-Yc-Front-Door': WRONG_SAME_LENGTH } });
      expect(seenHeaders).toHaveLength(2);
      for (const s of seenHeaders) {
        expect(Object.keys(s.headers)).not.toContain(H);
        expect(s.raw.join('|').toLowerCase()).not.toContain(H);
        expect(JSON.stringify(s)).not.toMatch(/test-front-door-secret/);
      }
    });

    test('no client-sent host header line in accept (the log is the off mode\'s evidence)', async () => {
      await call('app.4lsg.com', '/login', { headers: { 'x-original-host': '4lsg.com' } });
      expect(logSpy.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('[frontDoor]'))).toEqual([]);
    });

  });

  // hosts-routes S4c1: prove asks the diagnostic route THROUGH a public host
  describe('the diagnostic route on a public host: only for the front door', () => {
    const viaDoor = (p, opts = {}) => call('svc-1.run.app', p, { ...opts, headers: { ...door, 'x-original-host': '4lsg.com', ...(opts.headers || {}) } });

    test.each(['accept', 'enforce'])('mode %s: the front door reaches it on a public host, GET and POST; its siblings and sub-paths stay dead ends', async (mode) => {
      await settings({ front_door_mode: mode, ...both });
      const get = await viaDoor('/api/readonly/front-door?x=1');
      serves(get, 'DIAG');
      expect(get.json).toMatchObject({ host: '4lsg.com', fromDoor: true });
      serves(await viaDoor('/api/readonly/front-door', { method: 'POST', body: 'x', headers: { 'content-type': 'application/vnd.yisracase.proof' } }), 'DIAG');
      gated(await viaDoor('/api/readonly/sql'));
      gated(await viaDoor('/api/readonly/front-door/x'));
      gated(await viaDoor('/api/readonly/front-door/'));
      expect((await viaDoor('/api/readonly/front-door', { method: 'DELETE' })).status).toBe(405);
    });

    test('a public host reached WITHOUT the front door keeps the dead end, in every mode that lets the request in', async () => {
      for (const mode of ['off', 'accept']) {
        await settings({ front_door_mode: mode, ...both });
        gated(await call('4lsg.com', '/api/readonly/front-door'));
        gated(await call('4lsg.com', '/api/readonly/front-door', { headers: { [H]: WRONG_SAME_LENGTH } }));
      }
      await settings({ front_door_mode: 'off', ...both });           // off believes no secret: still the dead end
      gated(await call('4lsg.com', '/api/readonly/front-door', { headers: door }));
    });

    test('the app host is untouched: the route answers there with or without the door', async () => {
      await settings({ front_door_mode: 'accept', ...both });
      serves(await call('app.4lsg.com', '/api/readonly/front-door'), 'DIAG');
    });
  });

  describe('mode enforce', () => {
    beforeEach(() => settings({ front_door_mode: 'enforce', ...both }));
    const refused = (r, status, text) => {
      expect(r.status).toBe(status);
      expect(r.text).toBe(text);
      expect(r.headers['cache-control']).toBe('no-store');
      expect(r.headers['content-type']).toMatch(/^text\/plain/);
      // the header of ours rides the refusal of an unknown host and no other answer
      expect([status, r.headers[frontDoor.REFUSAL_HEADER]]).toEqual([status, status === 421 ? 'unknown-host' : undefined]);
    };

    test('no secret: 403 on the app host, a public host, the run.app host — every path that is not exempt', async () => {
      for (const host of ['app.4lsg.com', '4lsg.com', 'svc-1.run.app', '4lsg.yisracase.com']) {
        for (const p of ['/', '/login', '/api/firm-data', '/mypage', '/p/mypage']) {
          refused(await call(host, p), 403, 'Forbidden');
        }
      }
      refused(await call('app.4lsg.com', '/hooks/any', { method: 'POST' }), 403, 'Forbidden');
      refused(await call('app.4lsg.com', '/process-jobs/', { method: 'POST' }), 403, 'Forbidden');
      refused(await call('app.4lsg.com', '/process-job/abc', { method: 'POST' }), 403, 'Forbidden');
      refused(await call('app.4lsg.com', '/login', { headers: { [H]: WRONG_SAME_LENGTH, 'x-original-host': 'app.4lsg.com' } }), 403, 'Forbidden');
      expect(seenHeaders).toEqual([]);      // no handler ran
    });

    // leads L3d: a landing page's own visit report. The page's script sends it with no key of any kind — only the
    // front door's own headers ride it — and it must be answered on a client's own hostname and refused on a portal host.
    test('POST /p/<slug>/visit through the front door on a client hostname: answered with no key, stored under that host and the visitor\'s address; a portal host answers 404', async () => {
      const pageVisitService = require('../services/pageVisitService');
      const stored = jest.spyOn(pageVisitService, 'recordVisit').mockResolvedValue('V'.repeat(22));
      seedPublicHosts([...HOST_ROWS, { id: 9, hostname: 'go.client.example', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: 7 }]);
      try {
        const post = (host, extra = {}) => call('svc-1.run.app', '/p/mypage/visit', {
          method: 'POST', body: JSON.stringify({ src: 'ad-1' }),
          headers: { 'content-type': 'application/json', 'x-original-host': host, [CIP]: '198.51.100.91', 'x-forwarded-for': '10.9.9.9', ...door, ...extra },
        });
        const r = await post('go.client.example');
        expect([r.status, r.json, r.headers['cache-control']]).toEqual([200, { v: 'V'.repeat(22) }, 'no-store']);
        expect(stored).toHaveBeenCalledTimes(1);
        expect(stored.mock.calls[0][1]).toEqual({ kind: 'page', targetId: 1, host: 'go.client.example', body: { src: 'ad-1' }, ip: '198.51.100.91', userAgent: undefined });
        // the firm's own public host, the same
        expect((await post('4lsg.com')).status).toBe(200);
        expect(stored.mock.calls[1][1]).toMatchObject({ kind: 'page', host: '4lsg.com' });
        // a portal host serves the portal and nothing else
        const portal = await post('portal.vmc.example');
        expect([portal.status, portal.text]).toEqual([404, 'Not Found']);
        expect(stored).toHaveBeenCalledTimes(2);
        // not through the front door: enforce refuses it like any other path
        refused(await call('go.client.example', '/p/mypage/visit', { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } }), 403, 'Forbidden');
        expect(stored).toHaveBeenCalledTimes(2);
      } finally { stored.mockRestore(); }
    });

    test.each([
      ['POST', '/process-jobs', 'JOBS'], ['GET', '/process-jobs', 'JOBS'], ['POST', '/mailbox-ingest', 'MAILBOX'],
      ['POST', '/process-job/41', 'JOB'], ['POST', '/process-domain-event/42', 'DOMAINEVENT'],
      ['POST', '/process-hook-execution/43', 'HOOKEXEC'], ['POST', '/internal/hook-replay', 'REPLAY'],
    ])('no secret, %s %s: an exempt machine path is served (to its own auth)', async (method, p, probe) => {
      const r = await call('svc-1.run.app', p + '?x=1', { method });
      serves(r, probe);
      expect(r.json.fromDoor).toBe(false);
    });

    test('no secret over loopback: served; the test reads the SOCKET (a forged X-Forwarded-For: 127.0.0.1 is not loopback)', async () => {
      notLoopback = false;
      serves(await call('127.0.0.1:8080', '/api/firm-data'), 'FIRMDATA');
      expect(loopbackSeen).toEqual([true]);          // the real isLoopback agrees: this socket is 127.0.0.1
      notLoopback = true;
      refused(await call('app.4lsg.com', '/api/firm-data', { headers: { 'x-forwarded-for': '127.0.0.1' } }), 403, 'Forbidden');
    });

    test('the default loopback test is the socket\'s address', () => {
      const fs = require('fs');
      const src = fs.readFileSync(require.resolve('../lib/frontDoor'), 'utf8');
      expect(src).toMatch(/function middleware\(\{ loopback = isLoopback, /);
    });

    test('from the front door, a known host is served: public surface on a public host, the app on an app host', async () => {
      gated(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': '4lsg.com', ...door } }));
      const page = await call('svc-1.run.app', '/mypage', { headers: { 'x-original-host': '4lsg.com', ...door } });
      expect(page.text).toContain('MYPAGE');
      serves(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'app.4lsg.com', ...door } }), 'LOGIN');
      serves(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': '4lsg.yisracase.com', [H]: PREV } }), 'LOGIN');
      expect(loopbackSeen).toEqual([]);
    });

    test('from the front door, a portal host is not refused 421: the diagnostic route answers and names it; the staff app does not', async () => {
      const diag = await call('svc-1.run.app', '/api/readonly/front-door', { headers: { 'x-original-host': 'portal.vmc.example', ...door } });
      serves(diag, 'DIAG');
      expect(diag.json.host).toBe('portal.vmc.example');
      const login = await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'portal.vmc.example', ...door } });
      expect([login.status, login.text, login.headers['cache-control']]).toEqual([404, 'Not Found', 'no-store']);
      // a name that only looks like it is still unknown
      refused(await call('svc-1.run.app', '/api/readonly/front-door', { headers: { 'x-original-host': 'portal.vmc.example.evil.example', ...door } }), 421, 'Misdirected Request');
      expect(seenHeaders).toHaveLength(1);
    });

    test('from the front door, an unknown host: 421 — never the staff app', async () => {
      refused(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'nobody.example', ...door } }), 421, 'Misdirected Request');
      // no x-original-host: the host is the raw Host, the bare run.app name — unknown
      refused(await call('svc-1.run.app', '/login', { headers: door }), 421, 'Misdirected Request');
      refused(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': '', ...door } }), 421, 'Misdirected Request');
      // an exempt path earns nothing for a front-door request on an unknown host
      refused(await call('svc-1.run.app', '/process-jobs', { method: 'POST', headers: { 'x-original-host': 'nobody.example', ...door } }), 421, 'Misdirected Request');
      expect(seenHeaders).toEqual([]);
    });

    test('the secret header never reaches a handler', async () => {
      await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'app.4lsg.com', ...door } });
      await call('svc-1.run.app', '/process-jobs', { method: 'POST', headers: { [H]: 'whatever-a-scheduler-might-send' } });
      expect(seenHeaders).toHaveLength(2);
      for (const s of seenHeaders) {
        expect(Object.keys(s.headers)).not.toContain(H);
        expect(s.raw.join('|').toLowerCase()).not.toContain(H);
      }
    });

    test('a cold instance: the gate waits (bounded) for the host list rather than calling a public host unknown', async () => {
      let release;
      const gate = new Promise((r) => { release = r; });
      const hostsDb = { query: jest.fn(() => gate.then(() => [HOST_ROWS.map((r) => ({ ...r, brand_id: null }))])) };
      try {
        publicHosts._test({ db: hostsDb, resetCache: true });
        const pending = call('svc-1.run.app', '/mypage', { headers: { 'x-original-host': '4lsg.com', ...door } });
        setTimeout(release, 50);
        const r = await pending;
        expect(r.status).toBe(200);
        expect(r.text).toContain('MYPAGE');
      } finally {
        release();
        publicHosts._test({ db: null, resetCache: true, loadTimeoutMs: null });
      }
    });

    test('a cold instance whose host list never loads: after the bound a public host is unknown (421), the app_url host is served', async () => {
      const hostsDb = { query: jest.fn(() => new Promise(() => {})) };
      try {
        publicHosts._test({ db: hostsDb, resetCache: true, loadTimeoutMs: 60000 });
        const t0 = Date.now();
        refused(await call('svc-1.run.app', '/mypage', { headers: { 'x-original-host': '4lsg.com', ...door } }), 421, 'Misdirected Request');
        expect(Date.now() - t0).toBeLessThan(3000);
        serves(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'app.4lsg.com', ...door } }), 'LOGIN');
      } finally {
        publicHosts._test({ db: null, resetCache: true, loadTimeoutMs: null });
      }
    });

    test('an error inside the gate REFUSES (503): never served', async () => {
      loopbackThrows = true;
      refused(await call('svc-1.run.app', '/process-jobs', { method: 'POST' }), 503, 'Service Unavailable');
      expect(seenHeaders).toEqual([]);
      expect(errSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/\[frontDoor\] middleware error: gate-boom/);
    });

    test('an error while judging the host REFUSES (503), from the front door too', async () => {
      const spy = spyGateHosts({ appHosts: () => { throw new Error('kind-boom'); } });
      try {
        refused(await call('svc-1.run.app', '/login', { headers: { 'x-original-host': 'nobody.example', ...door } }), 503, 'Service Unavailable');
      } finally { spy.mockRestore(); }
    });

    test('settings that stop being readable: the instance stays closed', async () => {
      refused(await call('app.4lsg.com', '/login'), 403, 'Forbidden');       // enforce was read
      const spy = jest.spyOn(firmConfig, 'platformCfg').mockImplementation(() => { throw new Error('cfg-boom'); });
      try {
        const r = await call('app.4lsg.com', '/login', { headers: door });
        expect(r.status).toBe(403);       // not from the front door (the secret cannot be checked), and enforce stands
        expect(seenHeaders).toEqual([]);
      } finally { spy.mockRestore(); }
    });
  });
});

// ─────────────────────────────────────────────────────────────────────────
describe('the secret header is on every list that drops credential headers by name', () => {
  test('the audit log\'s header redaction', () => {
    const { CREDENTIAL_HEADER_RE } = require('../lib/auth.jwtOrApiKey');
    expect(CREDENTIAL_HEADER_RE.test(H)).toBe(true);
    expect(CREDENTIAL_HEADER_RE.test('X-YC-Front-Door')).toBe(true);
    expect(CREDENTIAL_HEADER_RE.test('x-yc-front-doors')).toBe(false);   // an exact name, not a new substring rule
    // T8c: the loopback self-call proof is a credential too (the tenant id beside it is not)
    expect(CREDENTIAL_HEADER_RE.test(frontDoor.TENANT_PROOF_HEADER)).toBe(true);
    expect(CREDENTIAL_HEADER_RE.test('X-YC-Tenant-Proof')).toBe(true);
    expect(CREDENTIAL_HEADER_RE.test(frontDoor.TENANT_HEADER)).toBe(false);
  });
  test('the hook receiver\'s stored headers', () => {
    const HC = require('../lib/hookCredentialHeaders');
    expect(HC.STATIC_CREDENTIAL_HEADERS).toContain(H);
    expect(HC.stripCredentialHeaders({ 'X-YC-Front-Door': SECRET, 'user-agent': 'x' }, null)).toEqual({ 'user-agent': 'x' });
    expect(HC.STATIC_CREDENTIAL_HEADERS).toContain(frontDoor.TENANT_PROOF_HEADER);
    expect(HC.stripCredentialHeaders({ 'X-YC-Tenant-Proof': 'p', 'x-yc-tenant': '2', 'user-agent': 'x' }, null)).toEqual({ 'x-yc-tenant': '2', 'user-agent': 'x' });
  });
});

describe('server.js mounts the gate first', () => {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const at = (needle) => { const i = src.indexOf(needle); expect(i).toBeGreaterThan(-1); expect(src.indexOf(needle, i + 1)).toBe(-1); return i; };

  test('after trust proxy and cors; before compression, the maintenance gate, every body parser and the host middleware', () => {
    const gate = at('app.use(require("./lib/frontDoor").middleware());');
    expect(at('app.use(cors(corsOptions));')).toBeLessThan(gate);
    expect(at("app.set('trust proxy', 1);")).toBeLessThan(gate);
    for (const later of [
      'app.use(require("compression")());',
      'app.use(require("./lib/maintenance").gate());',
      "app.use('/hooks', express.json({",
      "app.use(express.json({ limit: '10mb' }));",
      'app.use(require("./routes/pageLanding").pageHostMiddleware());',
      'app.use(require("./lib/responseObserver")());',
    ]) expect(at(later)).toBeGreaterThan(gate);
  });
});

describe('the settings are registered as platform secrets / console-only', () => {
  const settingsRegistry = require('../lib/settingsRegistry');
  test('the secret pair is kind secret (never served), the mode console-only', () => {
    expect(settingsRegistry.isSecret('front_door_secret', 0)).toBe(true);
    expect(settingsRegistry.isSecret('front_door_secret_prev', 0)).toBe(true);
    expect(settingsRegistry.isSecret('front_door_mode', 0)).toBe(false);
    expect(Object.keys(firmConfig.REGISTRY)).toEqual(expect.arrayContaining(['front_door_mode', 'front_door_secret', 'front_door_secret_prev']));
    expect(firmConfig.REGISTRY.front_door_secret_prev).toEqual({});
    // the mode's env var is read by lib/frontDoor itself and WINS; a registry env would be a fallback UNDER the row
    expect(firmConfig.REGISTRY.front_door_mode).toEqual({});
    expect(settingsRegistry.SETTINGS.front_door_mode.env).toBeUndefined();
    expect(firmConfig.REGISTRY.front_door_secret).toEqual({ env: 'FRONT_DOOR_SECRET' });
  });
});
