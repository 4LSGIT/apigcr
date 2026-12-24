// tests/firmTime.test.js
//
/**
 * lib/firmTime.js — firmTz(), the firm's time zone per tenant (tenancy T8d-2a).
 *
 * What is pinned:
 *   - the implicit tenant: row → env FIRM_TIMEZONE → the literal default, with
 *     an ambient and with none (a one-tenant process), cold and loaded;
 *   - a second tenant: its own row, and a CODED THROW otherwise —
 *     FIRM_TZ_NOT_LOADED before its settings were read, FIRM_TZ_UNSET after —
 *     never env, never the default, never tenant 1's row;
 *   - a changed row takes effect by firmConfig's cache rules (invalidate, TTL),
 *     so nothing here keeps a tenant's zone;
 *   - no ambient with two tenants → NO_TENANT (not a guess);
 *   - the validator, the registry entry, the no-ambient tally's site.
 *
 * Every test loads fresh modules: the tenant registry counts objects ever
 * made, so "a one-tenant process" cannot follow a test that added a second.
 * The database is a fake the test injects through firmConfig's own seam —
 * no pool is opened. Zones used as stand-ins (Asia/Jerusalem, America/Chicago,
 * Asia/Tokyo) are public IANA names, not anyone's configuration.
 *
 * Run:  npx jest --maxWorkers=2 tests/firmTime.test.js
 */
'use strict';

const DEFAULT = 'America/Detroit';

function fakeDb(rows) {
  const db = { rows, calls: 0 };
  db.query = async () => { db.calls++; if (db.rows instanceof Error) throw db.rows; return [db.rows]; };
  return db;
}
const zoneRow = (value) => [{ key: 'firm_timezone', value }];
const hang = () => ({ query: () => new Promise(() => {}) });   // a load that never returns: the cold state, held

let envBackup;
let errSpy;
beforeEach(() => {
  envBackup = process.env.FIRM_TIMEZONE;
  delete process.env.FIRM_TIMEZONE;
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  if (envBackup === undefined) delete process.env.FIRM_TIMEZONE; else process.env.FIRM_TIMEZONE = envBackup;
  jest.restoreAllMocks();
});

function load() {
  jest.resetModules();
  const tenant = require('../lib/tenant');
  const fc = require('../lib/firmConfig');
  const ft = require('../lib/firmTime');
  return { tenant, fc, ft, one: tenant.implicit() };
}

/** [no ambient, inside the implicit tenant's ambient] */
const bothWays = ({ tenant, ft, one }) => [ft.firmTz(), tenant.run(one, () => ft.firmTz())];

function thrown(fn) {
  try { fn(); } catch (err) { return err; }
  return null;
}

// ═══ THE IMPLICIT TENANT ══════════════════════════════════════════════════

describe('the implicit tenant, a one-tenant process', () => {
  test('no row, env unset → the literal default; with an ambient and with none', () => {
    const m = load();
    expect(bothWays(m)).toEqual([DEFAULT, DEFAULT]);
    expect(m.ft.firmTzFor(m.one)).toBe(DEFAULT);
    expect(m.ft.DEFAULT_ZONE).toBe('America/Detroit');
  });

  test('no row, env set → env', () => {
    const m = load();
    process.env.FIRM_TIMEZONE = 'America/Chicago';
    expect(bothWays(m)).toEqual(['America/Chicago', 'America/Chicago']);
    expect(m.ft.firmTzFor(m.one)).toBe('America/Chicago');
  });

  test('env is read at CALL time, not at require', () => {
    const m = load();
    expect(m.ft.firmTz()).toBe(DEFAULT);
    process.env.FIRM_TIMEZONE = 'America/Chicago';
    expect(m.ft.firmTz()).toBe('America/Chicago');
    delete process.env.FIRM_TIMEZONE;
    expect(m.ft.firmTz()).toBe(DEFAULT);
  });

  test('env blank or not a zone → the default (never an invalid zone handed on)', () => {
    const m = load();
    for (const bad of ['', '   ', 'Mars/Phobos', ' America/Chicago']) {
      process.env.FIRM_TIMEZONE = bad;
      expect([bad, m.ft.firmTz()]).toEqual([bad, DEFAULT]);
    }
  });

  test('cold (settings not read yet): env, exactly as cfg() serves env before its first load', () => {
    const m = load();
    m.fc._test({ db: hang(), resetCache: true });
    process.env.FIRM_TIMEZONE = 'America/Chicago';
    expect(bothWays(m)).toEqual(['America/Chicago', 'America/Chicago']);
    expect(m.fc.rowState('firm_timezone')).toEqual({ value: null, loaded: false, implicit: true, tenantId: 1 });
  });

  test('a row wins over env; loaded with no row → env → default', async () => {
    const m = load();
    process.env.FIRM_TIMEZONE = 'America/Chicago';
    m.fc._test({ db: fakeDb(zoneRow('Asia/Tokyo')), resetCache: true });
    await m.fc.prime();
    expect(bothWays(m)).toEqual(['Asia/Tokyo', 'Asia/Tokyo']);
    expect(m.fc.rowState('firm_timezone')).toEqual({ value: 'Asia/Tokyo', loaded: true, implicit: true, tenantId: 1 });

    m.fc._test({ db: fakeDb([]), resetCache: true });
    await m.fc.prime();
    expect(bothWays(m)).toEqual(['America/Chicago', 'America/Chicago']);
    delete process.env.FIRM_TIMEZONE;
    expect(bothWays(m)).toEqual([DEFAULT, DEFAULT]);
  });

  test('a blank or invalid row falls through to env, then the default', async () => {
    const m = load();
    for (const bad of ['', 'Not/AZone', ' Asia/Tokyo ']) {
      m.fc._test({ db: fakeDb(zoneRow(bad)), resetCache: true });
      await m.fc.prime();
      process.env.FIRM_TIMEZONE = 'America/Chicago';
      expect([bad, m.ft.firmTz()]).toEqual([bad, 'America/Chicago']);
      delete process.env.FIRM_TIMEZONE;
      expect([bad, m.ft.firmTz()]).toEqual([bad, DEFAULT]);
    }
  });

  test('seeding the row with the value env already holds changes nothing', async () => {
    const m = load();
    process.env.FIRM_TIMEZONE = 'America/Detroit';
    const before = bothWays(m);
    m.fc._test({ db: fakeDb(zoneRow('America/Detroit')), resetCache: true });
    await m.fc.prime();
    expect(bothWays(m)).toEqual(before);
    expect(before).toEqual([DEFAULT, DEFAULT]);
  });
});

// ═══ A SECOND TENANT ══════════════════════════════════════════════════════

describe('a second tenant', () => {
  function two() {
    const m = load();
    m.two = m.tenant._test({ add: { id: 2, slug: 'tenant-two' } });
    return m;
  }

  test('its own row, in its ambient and by name — and tenant 1 keeps its own', async () => {
    const m = two();
    process.env.FIRM_TIMEZONE = 'America/Chicago';
    m.fc._test({ db: fakeDb(zoneRow('Asia/Jerusalem')), tenant: m.two });
    m.fc._test({ db: fakeDb([]), tenant: m.one });
    await m.fc.prime(m.two);
    await m.fc.prime(m.one);
    const out = [m.tenant.run(m.two, () => m.ft.firmTz()), m.ft.firmTzFor(m.two)];
    expect(out).toEqual(['Asia/Jerusalem', 'Asia/Jerusalem']);
    expect(JSON.stringify(out)).not.toContain('America/');
    expect(m.tenant.run(m.one, () => m.ft.firmTz())).toBe('America/Chicago');
    expect(m.ft.firmTzFor(m.one)).toBe('America/Chicago');
    // one tenant's ambient inside another's: the inner one wins, then the outer is back
    expect(m.tenant.run(m.one, () => [m.tenant.run(m.two, () => m.ft.firmTz()), m.ft.firmTz()])).toEqual(['Asia/Jerusalem', 'America/Chicago']);
  });

  test('settings not read yet → FIRM_TZ_NOT_LOADED, whatever env or tenant 1 hold', async () => {
    const m = two();
    process.env.FIRM_TIMEZONE = 'America/Chicago';
    m.fc._test({ db: fakeDb(zoneRow('Asia/Tokyo')), tenant: m.one });
    await m.fc.prime(m.one);
    m.fc._test({ db: hang(), tenant: m.two });
    for (const read of [() => m.tenant.run(m.two, () => m.ft.firmTz()), () => m.ft.firmTzFor(m.two)]) {
      const err = thrown(read);
      expect(err).toBeInstanceOf(Error);
      expect([err.code, err.tenantId]).toEqual(['FIRM_TZ_NOT_LOADED', 2]);
      expect(err.message).not.toMatch(/America|Asia/);
    }
  });

  test('a load that FAILED is still not loaded → FIRM_TZ_NOT_LOADED, not UNSET', async () => {
    const m = two();
    m.fc._test({ db: fakeDb(new Error('ETIMEDOUT')), tenant: m.two });
    await m.fc.prime(m.two);
    expect(thrown(() => m.ft.firmTzFor(m.two)).code).toBe('FIRM_TZ_NOT_LOADED');
  });

  test('read, and no valid row → FIRM_TZ_UNSET: absent, blank, not a zone', async () => {
    const m = two();
    process.env.FIRM_TIMEZONE = 'America/Chicago';
    m.fc._test({ db: fakeDb(zoneRow('Asia/Tokyo')), tenant: m.one });
    await m.fc.prime(m.one);
    for (const rows of [[], zoneRow(''), zoneRow('Not/AZone'), zoneRow(null)]) {
      m.fc._test({ db: fakeDb(rows), tenant: m.two, resetCache: true });
      await m.fc.prime(m.two);
      for (const read of [() => m.tenant.run(m.two, () => m.ft.firmTz()), () => m.ft.firmTzFor(m.two)]) {
        const err = thrown(read);
        expect(err).toBeInstanceOf(Error);
        expect([JSON.stringify(rows), err.code, err.tenantId]).toEqual([JSON.stringify(rows), 'FIRM_TZ_UNSET', 2]);
        expect(err.message).not.toMatch(/America|Asia|Not\/AZone/);
      }
    }
  });

  test('no ambient with two tenants → NO_TENANT; a named tenant still answers', async () => {
    const m = two();
    m.fc._test({ db: fakeDb(zoneRow('Asia/Jerusalem')), tenant: m.two });
    await m.fc.prime(m.two);
    expect(thrown(() => m.ft.firmTz()).code).toBe('NO_TENANT');
    expect(m.ft.firmTzFor(m.two)).toBe('Asia/Jerusalem');
    expect(m.ft.firmTzFor(m.one)).toBe(DEFAULT);
  });

  test('firmTzFor refuses what is not a registry tenant', () => {
    const m = two();
    for (const x of [{ id: 2, slug: 'tenant-two' }, null, 2, 'tenant-two']) {
      expect(() => m.ft.firmTzFor(x)).toThrow(TypeError);
    }
  });
});

// ═══ A CHANGED ROW ════════════════════════════════════════════════════════

describe('a changed row takes effect by firmConfig\'s cache rules — nothing here keeps a zone', () => {
  test('after invalidate(): the next load, for that tenant only', async () => {
    const m = load();
    m.two = m.tenant._test({ add: { id: 2, slug: 'tenant-two' } });
    const db1 = fakeDb(zoneRow('America/Chicago'));
    const db2 = fakeDb(zoneRow('Asia/Jerusalem'));
    m.fc._test({ db: db1, tenant: m.one });
    m.fc._test({ db: db2, tenant: m.two });
    await m.fc.prime(m.one);
    await m.fc.prime(m.two);
    expect([m.ft.firmTzFor(m.one), m.ft.firmTzFor(m.two)]).toEqual(['America/Chicago', 'Asia/Jerusalem']);

    db2.rows = zoneRow('Asia/Tokyo');
    expect(m.ft.firmTzFor(m.two)).toBe('Asia/Jerusalem');          // inside the TTL: the cached row
    m.fc.invalidate(m.two);
    m.ft.firmTzFor(m.two);                                          // this read starts the reload
    await m.fc.ensureLoaded(m.two);
    await new Promise((r) => setImmediate(r));
    expect(m.ft.firmTzFor(m.two)).toBe('Asia/Tokyo');
    expect(m.tenant.run(m.two, () => m.ft.firmTz())).toBe('Asia/Tokyo');
    expect(m.ft.firmTzFor(m.one)).toBe('America/Chicago');          // the other tenant was not touched
    expect(db1.calls).toBe(1);
  });

  test('after the TTL: a plain read reloads, no invalidate needed', async () => {
    const m = load();
    const db = fakeDb(zoneRow('America/Chicago'));
    m.fc._test({ db, resetCache: true });
    await m.fc.prime();
    expect(m.ft.firmTz()).toBe('America/Chicago');
    db.rows = zoneRow('Asia/Tokyo');
    const t0 = Date.now();
    const now = jest.spyOn(Date, 'now');
    now.mockReturnValue(t0 + 59 * 1000);
    expect(m.ft.firmTz()).toBe('America/Chicago');
    expect(db.calls).toBe(1);
    now.mockReturnValue(t0 + 61 * 1000);
    expect(m.ft.firmTz()).toBe('America/Chicago');                   // this read starts the reload and serves the last value
    await new Promise((r) => setImmediate(r));
    expect(db.calls).toBe(2);
    expect(m.ft.firmTz()).toBe('Asia/Tokyo');
  });

  test('a row removed from a second tenant → FIRM_TZ_UNSET at the next load (no stale zone)', async () => {
    const m = load();
    m.two = m.tenant._test({ add: { id: 2, slug: 'tenant-two' } });
    const db2 = fakeDb(zoneRow('Asia/Jerusalem'));
    m.fc._test({ db: db2, tenant: m.two });
    await m.fc.prime(m.two);
    expect(m.ft.firmTzFor(m.two)).toBe('Asia/Jerusalem');
    db2.rows = [];
    await m.fc.prime(m.two);
    expect(thrown(() => m.ft.firmTzFor(m.two)).code).toBe('FIRM_TZ_UNSET');
  });
});

// ═══ THE VALIDATOR ════════════════════════════════════════════════════════

describe('isValidZone — only what Luxon AND Intl.DateTimeFormat accept', () => {
  test('the table', () => {
    const { ft } = load();
    const table = [
      ['America/Detroit', true], ['Asia/Jerusalem', true], ['America/Chicago', true], ['UTC', true],
      ['Mars/Phobos', false], ['Not/AZone', false], ['', false], [' America/Detroit', false], ['America/Detroit ', false],
      [null, false], [undefined, false], [5, false], [['America/Detroit'], false], [{}, false],
    ];
    for (const [zone, want] of table) expect([zone, ft.isValidZone(zone)]).toEqual([zone, want]);
    // every accepted zone really is usable by both libraries
    const { DateTime } = require('luxon');
    for (const [zone, want] of table) {
      if (!want) continue;
      expect(DateTime.fromISO('2026-03-08T12:00:00Z').setZone(zone).isValid).toBe(true);
      expect(() => new Intl.DateTimeFormat('en-US', { timeZone: zone }).format(new Date(0))).not.toThrow();
    }
  });

  test('Luxon saying yes is not enough: Intl must take it too', () => {
    const { ft } = load();
    const { IANAZone } = require('luxon');
    jest.spyOn(IANAZone, 'isValidZone').mockReturnValue(true);
    expect(ft.isValidZone('Mars/Olympus')).toBe(false);
  });

  test('Intl taking it is not enough: Luxon must say yes too', () => {
    const { ft } = load();
    const { IANAZone } = require('luxon');
    jest.spyOn(IANAZone, 'isValidZone').mockReturnValue(false);
    expect(ft.isValidZone('Asia/Kolkata')).toBe(false);
  });

  test('an invalid value is logged once, by length — never its text', () => {
    const { ft } = load();
    ft.isValidZone('Secret/Looking-Value');
    ft.isValidZone('Secret/Looking-Value');
    const lines = errSpy.mock.calls.map((c) => c.join(' ')).filter((l) => l.includes('[firmTime]'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain('Secret');
    expect(lines[0]).toContain('20 characters');
  });
});

// ═══ REGISTRIES AND THE TALLY ═════════════════════════════════════════════

describe('where the key is registered', () => {
  test('firmConfig: a REGISTRY key with env FIRM_TIMEZONE; rowState refuses unknown and platform keys', () => {
    const { fc } = load();
    expect(fc.REGISTRY.firm_timezone).toEqual({ env: 'FIRM_TIMEZONE' });
    expect(() => fc.rowState('no_such_key')).toThrow(/unknown key/);
    expect(() => fc.rowState('front_door_secret')).toThrow(/platform config/);
    expect(() => fc.rowState('firm_timezone', { id: 1, slug: '4lsg' })).toThrow(TypeError);
  });

  test('settingsRegistry: system / platform, console posture (read-only), validated as a zone', () => {
    load();
    const reg = require('../lib/settingsRegistry');
    const e = reg.get('firm_timezone');
    expect([e.kind, e.home, e.section, reg.editOf(e), e.type, e.env]).toEqual(['system', 'system', 'platform', 'console', 'string', 'FIRM_TIMEZONE']);
    expect(reg.capsOf(e)).toBe(reg.HOME_CAPS.system);
    expect(reg.automationMayWrite('firm_timezone', 0).ok).toBe(false);
    expect(e.alsoWrite).toBeUndefined();
    expect(reg.validate('firm_timezone', 'Asia/Jerusalem')).toBe(true);
    expect(reg.validate('firm_timezone', '  Asia/Jerusalem ')).toBe(true);      // checks run on a trimmed copy
    expect(reg.validate('firm_timezone', '')).toBe(true);                       // blank = unset
    expect(reg.validate('firm_timezone', 'Jerusalem')).toMatch(/IANA time zone/);
    expect(reg.validate('firm_timezone', 'Not/AZone')).toMatch(/IANA time zone/);
  });
});

describe('the no-ambient tally', () => {
  test('lists the CALLER of firmTz(), not lib/firmTime.js or lib/firmConfig.js', () => {
    const m = load();
    m.tenant._test({ countNoAmbient: true, resetNoAmbient: true });
    try {
      function whoNeedsTheZone() { const z = m.ft.firmTz(); return z; }
      whoNeedsTheZone();
      const sites = m.tenant.noAmbientSites().sites.map(([s]) => s);
      expect(sites).toHaveLength(1);
      expect(sites[0]).toMatch(/^tests\/firmTime\.test\.js:/);
      // inside an ambient nothing is counted
      m.tenant._test({ resetNoAmbient: true });
      m.tenant.run(m.one, () => m.ft.firmTz());
      expect(m.tenant.noAmbientSites().calls).toBe(0);
    } finally {
      m.tenant._test({ countNoAmbient: false, resetNoAmbient: true });
    }
  });
});
