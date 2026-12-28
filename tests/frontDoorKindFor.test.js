// tests/frontDoorKindFor.test.js
//
// frontDoor.kindOfHostFor(tenant, host) — the kind of a host among the hosts
// of the tenant a request was ENTERED as, and lib/shellMeta.servedOrigin, the
// reader that names a host in og:url / canonical on its answer. (The other
// reader, GET /api/readonly/front-door, is tests/frontDoorEcho.test.js; the
// real process over two databases is tests/tenantIsolation.mysql.test.js.)
//
// kindOfHost itself reads the PLATFORM's list — the implicit tenant's — and
// must: the gate asks it before a request has a tenant. So on another
// tenant's own app host the diagnostic route answered host_kind "unknown"
// beside tenant { id: 2 }, and a booking page there got no og:url. What is
// pinned here:
//   - the implicit tenant: kindOfHostFor IS kindOfHost, value for value, and
//     a throw of its reads leaves as it leaves kindOfHost;
//   - another tenant: its own public / portal / app rows and its own app_url;
//     a name of tenant 1 or of a third tenant is 'unknown' there, and its own
//     names are 'unknown' for everybody else;
//   - closed: no tenant, a look-alike object, a list whose first load is still
//     out, a list that loaded no row, a read that throws → 'unknown', never
//     the implicit tenant's answer.
//
// The modules under test are real (lib/frontDoor.js, lib/publicHosts.js,
// lib/firmConfig.js, lib/shellMeta.js); only the database handles are fakes,
// through each cache's own test seam. `.test` / `.example` names are made up.
'use strict';

const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const publicHosts = require('../lib/publicHosts');
const frontDoor = require('../lib/frontDoor');
const shellMeta = require('../lib/shellMeta');

const ONE = tenant.implicit();
const TWO = tenant._test({ add: { id: 2, slug: 'tenant-two' } });
const THREE = tenant._test({ add: { id: 3, slug: 'tenant-three' } });

const ROWS_ONE = [
  { id: 1, hostname: 'firm-one.example', role: 'public', is_primary: 1, redirect_to_primary: 0 },
  { id: 2, hostname: 'one.platform.test', role: 'app', is_primary: 1, redirect_to_primary: 0 },
  { id: 3, hostname: 'portal.firm-one.example', role: 'portal', is_primary: 0, redirect_to_primary: 0 },
];
const ROWS_TWO = [
  { id: 1, hostname: 'firm-two.example', role: 'public', is_primary: 1, redirect_to_primary: 0 },
  { id: 2, hostname: 'two.platform.test', role: 'app', is_primary: 1, redirect_to_primary: 0 },
  { id: 3, hostname: 'portal.firm-two.example', role: 'portal', is_primary: 0, redirect_to_primary: 0, brand_id: 3 },
];
const ROWS_THREE = [
  { id: 1, hostname: 'firm-three.example', role: 'public', is_primary: 1, redirect_to_primary: 0 },
  { id: 2, hostname: 'three.platform.test', role: 'app', is_primary: 1, redirect_to_primary: 0 },
];
// each tenant's app_url names a host that has NO row: only the setting makes it an app host
const APP_URL = { one: 'legacy-one.platform.test', two: 'legacy-two.platform.test', three: 'legacy-three.platform.test' };

function settingsDb(get) {
  return {
    query: jest.fn(async (sql, params) => {
      if (/FROM app_settings WHERE `key` IN/.test(sql)) {
        const rows = get();
        return [params[0].filter((k) => rows[k] !== undefined).map((k) => ({ key: k, value: rows[k] }))];
      }
      throw new Error('unexpected statement: ' + sql);
    }),
  };
}
let SETTINGS = {};
const never = () => ({ query: jest.fn(() => new Promise(() => {})) });   // a first load that is still out

async function world({ two = ROWS_TWO, twoSettings = { app_url: `https://${APP_URL.two}` } } = {}) {
  SETTINGS = {
    one: { app_url: `https://${APP_URL.one}`, front_door_mode: 'off' },
    two: twoSettings,
    three: { app_url: `https://${APP_URL.three}` },
  };
  firmConfig._test({ resetCache: true });
  firmConfig._test({ tenant: ONE, db: settingsDb(() => SETTINGS.one) });
  firmConfig._test({ tenant: TWO, db: settingsDb(() => SETTINGS.two) });
  firmConfig._test({ tenant: THREE, db: settingsDb(() => SETTINGS.three) });
  for (const t of [ONE, TWO, THREE]) await firmConfig.prime(t);
  for (const t of [ONE, TWO, THREE]) publicHosts._test({ tenant: t, db: null });
  publicHosts._test({ resetCache: true });
  publicHosts._test({ tenant: ONE, rows: ROWS_ONE });
  if (two === 'loading') publicHosts._test({ tenant: TWO, db: never() });
  else publicHosts._test({ tenant: TWO, rows: two });
  publicHosts._test({ tenant: THREE, rows: ROWS_THREE });
  frontDoor._test({ reset: true });
}

let errSpy;
beforeAll(() => {
  delete process.env.FRONT_DOOR_MODE;
  delete process.env.FRONT_DOOR_SECRET;
  delete process.env.APP_URL;
});
beforeEach(async () => {
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  await world();
});
afterEach(() => { errSpy.mockRestore(); jest.restoreAllMocks(); });
afterAll(() => {
  for (const t of [ONE, TWO, THREE]) { firmConfig._test({ tenant: t, db: null }); publicHosts._test({ tenant: t, db: null }); }
  firmConfig._test({ resetCache: true });
  publicHosts._test({ resetCache: true });
});

const ALL_NAMES = [
  ...ROWS_ONE, ...ROWS_TWO, ...ROWS_THREE,
].map((r) => r.hostname).concat(Object.values(APP_URL), ['nobody.example', '', '127.0.0.1']);

describe('the implicit tenant: kindOfHostFor is kindOfHost', () => {
  test('public, portal, app by its row, app by the app_url setting, unknown — each as kindOfHost answers it', () => {
    expect(frontDoor.kindOfHostFor(ONE, 'firm-one.example')).toBe('public');
    expect(frontDoor.kindOfHostFor(ONE, 'portal.firm-one.example')).toBe('portal');
    expect(frontDoor.kindOfHostFor(ONE, 'one.platform.test')).toBe('app');
    expect(frontDoor.kindOfHostFor(ONE, APP_URL.one)).toBe('app');
    expect(frontDoor.kindOfHostFor(ONE, 'nobody.example')).toBe('unknown');
    expect(frontDoor.kindOfHostFor(ONE, 'FIRM-ONE.example:8443')).toBe('public');
  });

  test('over every name of the three tenants the two functions agree, and no name of another tenant is known', () => {
    for (const name of ALL_NAMES) expect([name, frontDoor.kindOfHostFor(ONE, name)]).toEqual([name, frontDoor.kindOfHost(name)]);
    for (const name of [...ROWS_TWO, ...ROWS_THREE].map((r) => r.hostname).concat([APP_URL.two, APP_URL.three])) {
      expect([name, frontDoor.kindOfHostFor(ONE, name)]).toEqual([name, 'unknown']);
    }
  });

  test('before its list has loaded the app_url host is still the app host, as kindOfHost says — the gate\'s own behaviour, unchanged', () => {
    publicHosts._test({ tenant: ONE, resetCache: true });
    publicHosts._test({ tenant: ONE, db: never() });
    expect(frontDoor.kindOfHost(APP_URL.one)).toBe('app');
    expect(frontDoor.kindOfHostFor(ONE, APP_URL.one)).toBe('app');
    expect(frontDoor.kindOfHostFor(ONE, 'firm-one.example')).toBe('unknown');
  });

  test('a read that throws leaves kindOfHostFor as it leaves kindOfHost: not swallowed for the implicit tenant', () => {
    jest.spyOn(publicHosts, 'forTenant').mockImplementation(() => { throw new Error('reader down'); });
    expect(() => frontDoor.kindOfHost('firm-one.example')).toThrow('reader down');
    expect(() => frontDoor.kindOfHostFor(ONE, 'firm-one.example')).toThrow('reader down');
  });
});

describe('another tenant: its own rows and its own app_url, nobody else\'s', () => {
  test('its public, portal and app rows, and the host of its own app_url setting', () => {
    expect(frontDoor.kindOfHostFor(TWO, 'firm-two.example')).toBe('public');
    expect(frontDoor.kindOfHostFor(TWO, 'portal.firm-two.example')).toBe('portal');
    expect(frontDoor.kindOfHostFor(TWO, 'two.platform.test')).toBe('app');
    expect(frontDoor.kindOfHostFor(TWO, APP_URL.two)).toBe('app');
    expect(frontDoor.kindOfHostFor(TWO, 'Two.Platform.test:443')).toBe('app');
    expect(frontDoor.kindOfHostFor(TWO, 'nobody.example')).toBe('unknown');
    expect(frontDoor.kindOfHostFor(TWO, '')).toBe('unknown');
  });

  test('kindOfHost — the gate\'s reader — still knows none of them', () => {
    for (const name of ['firm-two.example', 'portal.firm-two.example', 'two.platform.test', APP_URL.two]) {
      expect([name, frontDoor.kindOfHost(name)]).toEqual([name, 'unknown']);
    }
  });

  test('a name of tenant 1 — row or app_url — is unknown to tenant 2, and so is a third tenant\'s', () => {
    for (const name of [...ROWS_ONE, ...ROWS_THREE].map((r) => r.hostname).concat([APP_URL.one, APP_URL.three])) {
      expect([name, frontDoor.kindOfHostFor(TWO, name)]).toEqual([name, 'unknown']);
    }
  });

  test('and tenant 2\'s names are unknown to a third tenant, which knows its own', () => {
    for (const name of ROWS_TWO.map((r) => r.hostname).concat([APP_URL.two])) {
      expect([name, frontDoor.kindOfHostFor(THREE, name)]).toEqual([name, 'unknown']);
    }
    expect(frontDoor.kindOfHostFor(THREE, 'firm-three.example')).toBe('public');
    expect(frontDoor.kindOfHostFor(THREE, 'three.platform.test')).toBe('app');
  });

  test('the same name in two tenants\' lists is judged by the asked tenant\'s own row', async () => {
    await world({ two: [...ROWS_TWO, { id: 9, hostname: 'firm-one.example', role: 'portal', is_primary: 0, redirect_to_primary: 0 }] });
    expect(frontDoor.kindOfHostFor(ONE, 'firm-one.example')).toBe('public');
    expect(frontDoor.kindOfHostFor(TWO, 'firm-one.example')).toBe('portal');
  });

  test('with no app_url row the env var is tenant 1\'s alone: tenant 2 has no app host by setting', async () => {
    process.env.APP_URL = 'https://env-app.platform.test';
    try {
      await world({ twoSettings: {} });
      SETTINGS.one = { front_door_mode: 'off' };
      firmConfig._test({ tenant: ONE, resetCache: true });
      await firmConfig.prime(ONE);
      expect(frontDoor.kindOfHostFor(ONE, 'env-app.platform.test')).toBe('app');
      expect(frontDoor.kindOfHostFor(TWO, 'env-app.platform.test')).toBe('unknown');
      expect(frontDoor.kindOfHostFor(TWO, '')).toBe('unknown');                // no setting and no name: not a match of nothing with nothing
      expect(frontDoor.kindOfHostFor(TWO, 'two.platform.test')).toBe('app');   // its row still is
    } finally { delete process.env.APP_URL; }
  });
});

describe('closed: unknown, never the implicit tenant\'s answer', () => {
  test.each([
    ['no tenant', undefined],
    ['null', null],
    ['an object a caller typed, which is not a tenant', { id: 1, slug: ONE.slug }],
    ['a look-alike of tenant 2', { id: 2, slug: 'tenant-two' }],
    ['a slug', 'tenant-two'],
  ])('%s: every name is unknown', (_label, who) => {
    for (const name of ALL_NAMES) expect([name, frontDoor.kindOfHostFor(who, name)]).toEqual([name, 'unknown']);
  });

  test('a tenant whose host list has not finished its first load: unknown for every name, its app_url host included', async () => {
    await world({ two: 'loading' });
    expect(publicHosts.forTenant(TWO).isReady()).toBe(false);
    for (const name of ALL_NAMES) expect([name, frontDoor.kindOfHostFor(TWO, name)]).toEqual([name, 'unknown']);
    // …and once the rows are in, the same question is answered
    publicHosts._test({ tenant: TWO, rows: ROWS_TWO });
    expect(frontDoor.kindOfHostFor(TWO, APP_URL.two)).toBe('app');
    expect(frontDoor.kindOfHostFor(TWO, 'firm-two.example')).toBe('public');
  });

  test('a tenant whose list loaded NO active row (what the entry answers 503 for): unknown, its app_url host included', async () => {
    await world({ two: [] });
    expect(publicHosts.forTenant(TWO).isReady()).toBe(true);
    for (const name of ALL_NAMES) expect([name, frontDoor.kindOfHostFor(TWO, name)]).toEqual([name, 'unknown']);
  });

  test('a tenant whose settings have not been read: its rows answer, its app_url host is not known', async () => {
    firmConfig._test({ tenant: TWO, resetCache: true });
    firmConfig._test({ tenant: TWO, db: never() });
    expect(frontDoor.kindOfHostFor(TWO, 'two.platform.test')).toBe('app');
    expect(frontDoor.kindOfHostFor(TWO, APP_URL.two)).toBe('unknown');
  });

  test('a read that throws is unknown for another tenant — the list\'s reader, or the setting\'s', () => {
    const real = publicHosts.forTenant;
    const spy = jest.spyOn(publicHosts, 'forTenant').mockImplementation((t) => { if (t === TWO) throw new Error('reader down'); return real(t); });
    expect(frontDoor.kindOfHostFor(TWO, 'firm-two.example')).toBe('unknown');
    expect(frontDoor.kindOfHostFor(TWO, 'two.platform.test')).toBe('unknown');
    // …and not what tenant 1 would have been told: these two are tenant 1's own names
    expect(frontDoor.kindOfHostFor(TWO, 'firm-one.example')).toBe('unknown');
    expect(frontDoor.kindOfHostFor(TWO, APP_URL.one)).toBe('unknown');
    spy.mockRestore();
    expect(frontDoor.kindOfHostFor(TWO, 'firm-two.example')).toBe('public');
    jest.spyOn(firmConfig, 'cfgFor').mockImplementation(() => { throw new Error('settings down'); });
    expect(frontDoor.kindOfHostFor(TWO, 'firm-two.example')).toBe('public');     // answered before the setting is asked
    expect(frontDoor.kindOfHostFor(TWO, 'nobody.example')).toBe('unknown');
    expect(frontDoor.kindOfHostFor(TWO, APP_URL.two)).toBe('unknown');
    expect(frontDoor.kindOfHostFor(TWO, APP_URL.one)).toBe('unknown');
    expect(frontDoor.kindOfHostFor(TWO, 'one.platform.test')).toBe('unknown');
  });

  test('it reads the tenant it is handed, whatever tenant the caller runs inside', () => {
    const inside = (t) => tenant.run(t, () => [frontDoor.kindOfHostFor(ONE, 'firm-one.example'), frontDoor.kindOfHostFor(TWO, 'firm-one.example'), frontDoor.kindOfHostFor(TWO, 'firm-two.example'), frontDoor.kindOfHostFor(ONE, 'firm-two.example')]);
    for (const t of [ONE, TWO, THREE]) expect(inside(t)).toEqual(['public', 'unknown', 'public', 'unknown']);
  });
});

describe('shellMeta.servedOrigin: the host of the request\'s own tenant, or nothing', () => {
  // mode 'off' (the settings above): hostOf reads x-original-host, else req.hostname
  const reqOf = (t, host) => ({ headers: { host }, hostname: host, path: '/book/x', tenant: t });

  test('tenant 1: its public host and its app hosts are written; a portal host and an unknown one are not', () => {
    expect(shellMeta.servedOrigin(reqOf(ONE, 'firm-one.example'))).toBe('https://firm-one.example');
    expect(shellMeta.servedOrigin(reqOf(ONE, 'one.platform.test'))).toBe('https://one.platform.test');
    expect(shellMeta.servedOrigin(reqOf(ONE, APP_URL.one))).toBe(`https://${APP_URL.one}`);
    expect(shellMeta.servedOrigin(reqOf(ONE, 'portal.firm-one.example'))).toBe('');
    expect(shellMeta.servedOrigin(reqOf(ONE, 'nobody.example'))).toBe('');
    expect(shellMeta.servedUrl(reqOf(ONE, 'firm-one.example'))).toBe('https://firm-one.example/book/x');
  });

  test('tenant 2: its own public and app hosts are written — and no name of tenant 1', () => {
    expect(shellMeta.servedOrigin(reqOf(TWO, 'firm-two.example'))).toBe('https://firm-two.example');
    expect(shellMeta.servedOrigin(reqOf(TWO, 'two.platform.test'))).toBe('https://two.platform.test');
    expect(shellMeta.servedOrigin(reqOf(TWO, APP_URL.two))).toBe(`https://${APP_URL.two}`);
    expect(shellMeta.servedUrl(reqOf(TWO, 'firm-two.example'))).toBe('https://firm-two.example/book/x');
    expect(shellMeta.servedOrigin(reqOf(TWO, 'portal.firm-two.example'))).toBe('');
    for (const name of ['firm-one.example', 'one.platform.test', APP_URL.one, 'firm-three.example']) {
      expect([name, shellMeta.servedOrigin(reqOf(TWO, name))]).toEqual([name, '']);
    }
  });

  test('tenant 1 is not written on tenant 2\'s names; a request with no tenant is written on none', () => {
    for (const name of ['firm-two.example', 'two.platform.test', APP_URL.two]) {
      expect([name, shellMeta.servedOrigin(reqOf(ONE, name))]).toEqual([name, '']);
    }
    for (const name of ['firm-one.example', 'one.platform.test', 'firm-two.example']) {
      expect([name, shellMeta.servedOrigin(reqOf(undefined, name))]).toEqual([name, '']);
      expect([name, shellMeta.servedOrigin(reqOf({ id: 1, slug: ONE.slug }, name))]).toEqual([name, '']);
    }
  });

  test('tenant 2 with its list still loading: nothing is written, and nothing throws', async () => {
    await world({ two: 'loading' });
    expect(shellMeta.servedOrigin(reqOf(TWO, 'firm-two.example'))).toBe('');
    expect(shellMeta.servedOrigin(reqOf(TWO, APP_URL.two))).toBe('');
    expect(shellMeta.servedOrigin(reqOf(ONE, 'firm-one.example'))).toBe('https://firm-one.example');
  });
});
