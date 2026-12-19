// tests/appBuildFloor.test.js
//
// The force-update floor (`min_client_build`, lib/appBuild.js) is a PLATFORM
// value since tenancy T3: one deployment has one build, so one floor,
// whichever tenant's request asks. It is read from lib/platformDb — no caller
// passes a handle, and the request's tenant plays no part.
//
// Before T3 server.js and routes/api.version.js passed req.db. With a second
// tenant that would have been the requesting tenant's own row, cached for
// everyone for 30 s: one tenant could force-reload — or stop force-reloading —
// every other tenant's users.
//
// The pool modules are mocked; the mock counts its own loads. Time is a
// variable (Date.now is spied); nothing waits.
'use strict';

const mockPoolLoads = { main: 0 };
const mockMainPool = { value: '2026-07-12', fail: null, queries: [] };
mockMainPool.query = jest.fn(async (sql) => {
  mockMainPool.queries.push(sql);
  if (mockMainPool.fail) throw new Error(mockMainPool.fail);
  return [mockMainPool.value == null ? [] : [{ value: mockMainPool.value }]];
});
jest.mock('../startup/db', () => { mockPoolLoads.main += 1; return mockMainPool; });
jest.mock('../startup/dbReadonly', () => { throw new Error('the read-only pool is not part of this suite'); });
jest.mock('../startup/dbReport', () => { throw new Error('the report pool is not part of this suite'); });

const tenant = require('../lib/tenant');
const appBuild = require('../lib/appBuild');

const TWO = tenant._test({ add: { id: 2, slug: 'tenant-two' } });
const FLOOR = Date.parse('2026-07-12');
const TTL = 30 * 1000;
const SQL = "SELECT `value` FROM app_settings WHERE `key` = 'min_client_build' LIMIT 1";

function fakeDb(value) {
  const db = { queries: [] };
  db.query = jest.fn(async (sql) => { db.queries.push(sql); return [value == null ? [] : [{ value }]]; });
  return db;
}

let NOW, nowSpy, errSpy;
beforeEach(() => {
  NOW = 1800000000000;
  nowSpy = jest.spyOn(Date, 'now').mockImplementation(() => NOW);
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  appBuild._test({ db: null, viaPlatformDb: false, resetCache: true });
  mockPoolLoads.main = 0;
  mockMainPool.value = '2026-07-12';
  mockMainPool.fail = null;
  mockMainPool.queries.length = 0;
  mockMainPool.query.mockClear();
});
afterEach(() => { nowSpy.mockRestore(); errSpy.mockRestore(); });

test('APP_MIN_BUILD is not set in this run (the env floor would mask every number below)', () => {
  expect(process.env.APP_MIN_BUILD).toBe(undefined);
});

describe('the jest guard', () => {
  test('a test that injects nothing gets no query and no pool module: the floor stays 0', async () => {
    appBuild.refreshMinBuild();
    expect(await appBuild.getMinBuild()).toBe(0);
    expect(appBuild.minBuildCached()).toBe(0);
    expect(mockPoolLoads.main).toBe(0);
    expect(mockMainPool.query).not.toHaveBeenCalled();
    expect(errSpy).not.toHaveBeenCalled();
  });

  test('_test({ db }) is the handle read; lib/platformDb is not asked', async () => {
    const db = fakeDb('2026-07-12');
    appBuild._test({ db });
    expect(await appBuild.getMinBuild()).toBe(FLOOR);
    expect(db.queries).toEqual([SQL]);
    expect(mockPoolLoads.main).toBe(0);
  });
});

describe('_test({ viaPlatformDb: true }) — the production lookup', () => {
  beforeEach(() => appBuild._test({ viaPlatformDb: true }));

  test('the floor is read from the platform\'s pool, with no handle passed', async () => {
    expect(await appBuild.getMinBuild()).toBe(FLOOR);
    expect(mockMainPool.queries).toEqual([SQL]);
    expect(appBuild.minBuildCached()).toBe(FLOOR);
  });

  test('refreshMinBuild() is fire-and-forget and takes no handle either', async () => {
    expect(appBuild.refreshMinBuild()).toBe(undefined);
    expect(mockMainPool.queries).toEqual([SQL]);
    await appBuild.getMinBuild();
    expect(appBuild.minBuildCached()).toBe(FLOOR);
    expect(mockMainPool.queries).toHaveLength(1);
  });

  test('the request\'s tenant plays no part: inside tenant two\'s context — which has NO database — the same floor, from the same pool', async () => {
    const got = await tenant.run(TWO, () => appBuild.getMinBuild());
    expect(got).toBe(FLOOR);
    expect(mockMainPool.queries).toEqual([SQL]);
    expect(errSpy).not.toHaveBeenCalled();
    // and with two tenants and NO context at all (a timer, the boot): still answers
    appBuild._test({ resetCache: true });
    expect(tenant.current()).toBe(null);
    expect(await appBuild.getMinBuild()).toBe(FLOOR);
  });

  test('one read per 30 s for the process, however many tenants ask', async () => {
    await appBuild.getMinBuild();
    for (let i = 0; i < 200; i += 1) {
      NOW += 100;
      tenant.run(TWO, () => appBuild.refreshMinBuild());
      tenant.run(tenant.implicit(), () => appBuild.refreshMinBuild());
    }
    expect(mockMainPool.queries).toHaveLength(1);
    NOW = 1800000000000 + TTL;
    await tenant.run(TWO, () => appBuild.getMinBuild());
    expect(mockMainPool.queries).toHaveLength(2);
  });

  test('fails OPEN: a failed read keeps the last floor, logs once, and retries in 5 s', async () => {
    await appBuild.getMinBuild();
    mockMainPool.fail = 'socket hang up';
    NOW += TTL;
    expect(await appBuild.getMinBuild()).toBe(FLOOR);
    expect(errSpy.mock.calls.map((c) => c.join(' '))).toEqual(['[appBuild] min_client_build read failed: socket hang up']);
    NOW += 4999; appBuild.refreshMinBuild();
    expect(mockMainPool.queries).toHaveLength(2);
    NOW += 1; appBuild.refreshMinBuild();
    expect(mockMainPool.queries).toHaveLength(3);
  });
});

test('a platform pool that cannot be had fails open too — never a throw out of the per-request refresh', async () => {
  await new Promise((resolve, reject) => {
    jest.isolateModules(() => {
      (async () => {
        jest.doMock('../lib/platformDb', () => ({ platformDb: () => { throw new Error('no platform database'); } }));
        const ab = require('../lib/appBuild');
        ab._test({ viaPlatformDb: true });
        expect(() => ab.refreshMinBuild()).not.toThrow();
        expect(await ab.getMinBuild()).toBe(0);
        expect(errSpy.mock.calls.map((c) => c.join(' '))).toEqual(['[appBuild] min_client_build read failed: no platform database']);
        jest.dontMock('../lib/platformDb');
      })().then(resolve, reject);
    });
  });
});

describe('a handle passed the old way is refused — loudly, not read', () => {
  test.each(['refreshMinBuild', 'getMinBuild'])('%s(db) throws a TypeError and queries nothing', async (fn) => {
    const db = fakeDb('2030-01-01');
    appBuild._test({ viaPlatformDb: true });
    let thrown;
    try { await appBuild[fn](db); } catch (err) { thrown = err; }
    expect(thrown).toBeInstanceOf(TypeError);
    expect(thrown.message).toBe(`appBuild.${fn} no longer takes a database handle: the floor is read from lib/platformDb`);
    expect(db.query).not.toHaveBeenCalled();
    expect(mockMainPool.query).not.toHaveBeenCalled();
    expect(appBuild.minBuildCached()).toBe(0);
  });

  test('anything else in that position is ignored (express passes nothing; a stray argument is not a handle)', async () => {
    appBuild._test({ viaPlatformDb: true });
    expect(() => appBuild.refreshMinBuild(undefined)).not.toThrow();
    expect(() => appBuild.refreshMinBuild(null)).not.toThrow();
    expect(await appBuild.getMinBuild({})).toBe(FLOOR);
  });
});

describe('the two callers', () => {
  const fs = require('fs');
  const path = require('path');
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

  test('server.js and routes/api.version.js call with no argument', () => {
    expect(read('server.js')).toMatch(/appBuild\.refreshMinBuild\(\);/);
    expect(read('server.js')).not.toMatch(/refreshMinBuild\([^)]/);
    expect(read('routes/api.version.js')).toMatch(/appBuild\.getMinBuild\(\);/);
    expect(read('routes/api.version.js')).not.toMatch(/getMinBuild\([^)]/);
  });
});
