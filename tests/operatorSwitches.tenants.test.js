// tests/operatorSwitches.tenants.test.js
//
// Tenancy H1: the two PROCESS switches are the operator's, never the calling
// tenant's. `custom_code_child_process` = '0' runs a standard code step in
// this process, where a vm escape reaches process.env: every tenant's way
// in. `hook_async_ack` = '0' puts work back in the receiver's request. Both
// were read through the ambient tenant, and a tenant superuser can write any
// row of its own app_settings, so a tenant chose them for itself.
//
// The fixture: two registry tenants, the wired one (tenant.implicit()) and
// OTHER, each with its own fake app_settings handle. The code step is the
// real executeJob and the real forked child (as tests/customCodeSandbox
// .test.js runs it); the probe is the escape itself, so "ran in this process"
// is observed, not inferred from which function was called.
//
// No pool module is loaded: the three are mocked to throw. No wait is
// unbounded: a held query is never awaited, and the child has its own limit.
'use strict';

jest.mock('../startup/db', () => { throw new Error('the main pool is not part of this suite'); });
jest.mock('../startup/dbReadonly', () => { throw new Error('the read-only pool is not part of this suite'); });
jest.mock('../startup/dbReport', () => { throw new Error('the report pool is not part of this suite'); });

const fs = require('fs');
const path = require('path');
const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const { executeJob } = require('../lib/job_executor');

const WIRED = tenant.implicit();
const OTHER = tenant._test({ add: { id: WIRED.id + 1, slug: 'tenant-other' } });
const inWired = (fn) => tenant.run(WIRED, fn);
const inOther = (fn) => tenant.run(OTHER, fn);

const SWITCHES = ['custom_code_child_process', 'hook_async_ack'];
const ENV = ['CUSTOM_CODE_CHILD_PROCESS', 'HOOK_ASYNC_ACK'];

// In this process the escape answers 'object'; in the child it finds nothing.
const ESCAPE = `
  try { String(input.constructor.constructor("return typeof process")()); }
  catch (e) { "threw"; }
`;
const IN_PROCESS = 'object';
const WALLED = expect.stringMatching(/^(undefined|threw)$/);
const step = () => ({ id: 'h1-job', data: { type: 'custom_code', code: ESCAPE } });

const rowsDb = (rows) => ({ query: jest.fn(async () => [Object.entries(rows).map(([key, value]) => ({ key, value }))]) });
const heldDb = () => ({ query: jest.fn(() => new Promise(() => {})) });      // never answers: "not loaded"

/** Give each tenant its app_settings rows and load both caches. */
async function settings({ wired, other }) {
  firmConfig._test({ tenant: WIRED, db: rowsDb(wired) });
  firmConfig._test({ tenant: OTHER, db: rowsDb(other) });
  firmConfig._test({ resetCache: true });
  await firmConfig.prime(WIRED);
  await firmConfig.prime(OTHER);
}

let saved, errSpy;
beforeEach(() => {
  saved = ENV.map((k) => process.env[k]);
  for (const k of ENV) delete process.env[k];
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  ENV.forEach((k, i) => { if (saved[i] === undefined) delete process.env[k]; else process.env[k] = saved[i]; });
  firmConfig._test({ tenant: WIRED, db: null });
  firmConfig._test({ tenant: OTHER, db: null });
  firmConfig._test({ resetCache: true });
  errSpy.mockRestore();
});

test('the fixture: two tenants, and the ordinary reader DOES follow the caller (so a platform read that did would show)', async () => {
  expect(tenant.isTenant(OTHER)).toBe(true);
  expect(OTHER).not.toBe(WIRED);
  await settings({ wired: { firm_name: 'Wired' }, other: { firm_name: 'Other' } });
  expect(inWired(() => firmConfig.cfg('firm_name'))).toBe('Wired');
  expect(inOther(() => firmConfig.cfg('firm_name'))).toBe('Other');
});

describe('lib/firmConfig.js: the two switches are platform-only', () => {
  test('both are on PLATFORM_KEYS', () => {
    for (const key of SWITCHES) expect([key, firmConfig.PLATFORM_KEYS.includes(key)]).toEqual([key, true]);
  });

  test.each(SWITCHES)('cfg(%j), cfgFor, cfgList, cfgJson and rowState all throw: no reader can ask for a tenant\'s row', async (key) => {
    await settings({ wired: {}, other: { [key]: '0' } });
    const readers = [
      () => firmConfig.cfg(key), () => firmConfig.cfgList(key), () => firmConfig.cfgJson(key),
      () => firmConfig.cfgFor(OTHER, key), () => firmConfig.cfgFor(WIRED, key),
      () => firmConfig.rowState(key), () => firmConfig.rowState(key, OTHER),
    ];
    for (const [i, read] of readers.entries()) {
      expect(() => inOther(read)).toThrow(/is platform config — read it with platformCfg\(\)/);
      expect(() => inWired(read)).toThrow(/is platform config/);
      expect(i).toBeLessThan(7);
    }
  });

  test.each(SWITCHES)('platformCfg(%j) answers with the wired tenant\'s row in every context, and never with the caller\'s', async (key) => {
    await settings({ wired: { [key]: '1' }, other: { [key]: '0' } });
    expect(inOther(() => firmConfig.platformCfg(key))).toBe('1');
    expect(inWired(() => firmConfig.platformCfg(key))).toBe('1');
    expect(firmConfig.platformCfg(key)).toBe('1');
    await settings({ wired: { [key]: '0' }, other: { [key]: '1' } });
    expect(inOther(() => firmConfig.platformCfg(key))).toBe('0');
    await settings({ wired: {}, other: { [key]: '0' } });
    expect(inOther(() => firmConfig.platformCfg(key))).toBe(null);          // no operator row, no env: not '0'
  });

  test.each(SWITCHES)('%j unread (the operator\'s settings never loaded) is not \'0\', whatever the calling tenant\'s row says', async (key) => {
    firmConfig._test({ tenant: WIRED, db: heldDb() });
    firmConfig._test({ tenant: OTHER, db: rowsDb({ [key]: '0' }) });
    firmConfig._test({ resetCache: true });
    await firmConfig.prime(OTHER);
    expect(inOther(() => firmConfig.platformCfg(key))).not.toBe('0');
    expect(inOther(() => firmConfig.platformCfg(key))).toBe(null);
  });
});

describe('where a standard code step runs (the real executeJob, the real child)', () => {
  test('another tenant\'s own row says 0: its step still runs in the CHILD', async () => {
    await settings({ wired: { custom_code_child_process: '1' }, other: { custom_code_child_process: '0' } });
    await expect(inOther(() => executeJob(step()))).resolves.toEqual(WALLED);
    await expect(inWired(() => executeJob(step()))).resolves.toEqual(WALLED);
  });

  test('another tenant\'s own row says 0 and the operator has no row at all: still the CHILD', async () => {
    await settings({ wired: {}, other: { custom_code_child_process: '0' } });
    await expect(inOther(() => executeJob(step()))).resolves.toEqual(WALLED);
  });

  test('the operator\'s settings never loaded: the CHILD, for a tenant whose own row says 0', async () => {
    firmConfig._test({ tenant: WIRED, db: heldDb() });
    firmConfig._test({ tenant: OTHER, db: rowsDb({ custom_code_child_process: '0' }) });
    firmConfig._test({ resetCache: true });
    await firmConfig.prime(OTHER);
    await expect(inOther(() => executeJob(step()))).resolves.toEqual(WALLED);
  });

  // Ruled 2026-12-30: the legacy path exists for the wired tenant alone.
  test('the OPERATOR\'s 0 is the rollback lever for the WIRED tenant\'s steps only: another tenant\'s step still runs in the CHILD, whatever its own row says', async () => {
    for (const own of [{ custom_code_child_process: '0' }, { custom_code_child_process: '1' }, {}]) {
      await settings({ wired: { custom_code_child_process: '0' }, other: own });
      await expect(inWired(() => executeJob(step()))).resolves.toBe(IN_PROCESS);
      await expect(inOther(() => executeJob(step()))).resolves.toEqual(WALLED);
    }
  });

  test('the operator\'s 0 and NO tenant in context, with two tenants: the CHILD — no throw, and not the legacy path', async () => {
    await settings({ wired: { custom_code_child_process: '0' }, other: {} });
    expect(tenant.current()).toBe(null);
    await expect(executeJob(step())).resolves.toEqual(WALLED);
  });

  test('callerIsWired(): the ambient decides; with two tenants and none it is false, never a throw', () => {
    expect(inWired(() => firmConfig.callerIsWired())).toBe(true);
    expect(inOther(() => firmConfig.callerIsWired())).toBe(false);
    expect(firmConfig.callerIsWired()).toBe(false);
  });
});

describe('the readers, on source', () => {
  const ROOT = path.join(__dirname, '..');
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const walk = (dir, out = []) => {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel, out);
      else if (e.name.endsWith('.js')) out.push(rel);
    }
    return out;
  };

  test('each switch is read in code by platformCfg() alone, at the three known sites', () => {
    const NAMED = /\b(\w+)\(\s*(?:\w+\s*,\s*)?['"`](custom_code_child_process|hook_async_ack)['"`]\s*\)/g;
    const found = [];
    for (const rel of [...walk('lib'), ...walk('routes'), ...walk('services'), ...walk('startup'), 'server.js']) {
      for (const line of read(rel).split('\n')) {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
        for (const m of line.matchAll(NAMED)) found.push(`${rel}: ${m[1]}('${m[2]}')`);
      }
    }
    expect(found.sort()).toEqual([
      "lib/job_executor.js: platformCfg('custom_code_child_process')",   // firmConfig.platformCfg(…): the pattern reads the name before the bracket
      "routes/api.hooks.js: platformCfg('hook_async_ack')",
      "routes/pageLanding.js: platformCfg('hook_async_ack')",
    ]);
    // the pattern sees the spellings it must
    for (const s of ["cfg('hook_async_ack')", 'cfgFor(t, "custom_code_child_process")', 'getSetting(db, `hook_async_ack`)']) {
      expect([s, [...s.matchAll(NAMED)].length]).toEqual([s, 1]);
    }
  });

  test('both receivers compare with an explicit 0: anything else acks first', () => {
    for (const rel of ['routes/api.hooks.js', 'routes/pageLanding.js']) {
      expect([rel, read(rel).includes("return platformCfg('hook_async_ack') !== '0';")]).toEqual([rel, true]);
    }
    expect(read('lib/job_executor.js')).toContain("if (firmConfig.platformCfg('custom_code_child_process') !== '0' || !firmConfig.callerIsWired()) {");
  });
});
