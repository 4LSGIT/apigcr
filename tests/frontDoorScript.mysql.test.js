// tests/frontDoorScript.mysql.test.js
//
/**
 * The database half of scripts/frontDoor.js on a REAL engine (hosts-routes
 * S4b2): the `secret` / `rotate` write and its resume points, the lock, the
 * `host` insert and its refusals (an app host, and a brand's public host)
 * — and that the rows it leaves are read by
 * the REAL lib/firmConfig and judged by the REAL lib/frontDoor as the shared
 * secret, and the host row by the real lib/publicHosts as an app host or as
 * the brand's public host.
 *
 * Gated by ITS OWN variable:
 *   YC_TEST_MYSQL_URL_FRONTDOOR=mysql://root@127.0.0.1:<port>/yc_frontdoor_test
 * (MySQL 8.4, --default-time-zone=+00:00) — never the shared YC_TEST_MYSQL_URL
 * the other twin families run on, so a run of those neither starts this one
 * nor is skipped around it. This twin DROPS and rebuilds app_settings,
 * hosts and brands, so it runs ONLY in a local database named exactly yc_frontdoor_test
 * on a port other than 3306 (scripts/front-door/lib assertTestUrl refuses
 * anything else — on a dev machine 127.0.0.1:3306 is production).
 * scripts/front-door/stubRun.js uses the same database and must not run at
 * the same time.
 *
 * No test here reaches a real host: wrangler, gcloud and HTTP are replaced at
 * the script's seams, and an outbound request nobody stubbed fails the test
 * that made it (the `unstubbed` guard below).
 *
 * The tables come from ref/database.sql's own definitions (CREATE + the ALTER
 * blocks holding the keys): the PRIMARY KEY on app_settings.key and its
 * general_ci collation, the UNIQUE key on hosts.hostname and updated_at's
 * ON UPDATE are what the stages lean on.
 *
 * wrangler is replaced at the script's one seam (deps.runChild) by a recorder
 * that behaves as the real CLI was seen to (stubRun.js is where the real one
 * runs). The stage tests go through main(), with the real connection.
 *
 * Run:  YC_TEST_MYSQL_URL_FRONTDOOR=… npx jest tests/frontDoorScript.mysql.test.js
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const L = require('../scripts/front-door/lib');
const FD = require('../scripts/frontDoor');
const testDb = require('../scripts/front-door/testDb');

const URL_ = process.env.YC_TEST_MYSQL_URL_FRONTDOOR;
const mine = (() => { try { L.assertTestUrl(URL_); return true; } catch (_) { return false; } })();
const suite = URL_ && mine ? describe : describe.skip;

// Nothing here may reach a real host. Every stand-in records a call it has no
// answer for; fetch is replaced outright.
const unstubbed = [];
const realFetch = global.fetch;
beforeAll(() => { global.fetch = async (u) => { unstubbed.push('fetch ' + String(u)); throw new Error('UNSTUBBED fetch'); }; });
afterAll(() => { global.fetch = realFetch; });
afterEach(() => { const seen = unstubbed.splice(0); expect(seen).toEqual([]); });

/** A temp directory this file made: all of them go when the file ends, or every run leaves hundreds behind. */
const tmpDirs = [];
const makeTmpDir = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tmpDirs.push(d); return d; };
afterAll(() => { for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const ACCOUNT = 'a1'.repeat(16);
const OTHER = 'b2'.repeat(16);
const ORIGIN = 'https://svc-abc123-ue.a.run.app';
const TOKEN = 'tok_' + 'Q'.repeat(40);
const ZONE = 'example-platform.test';
const ROOT = path.join(__dirname, '..');

describe('the twin refuses any database but its own', () => {
  test.each([
    'mysql://root@127.0.0.1:3379/yc_hosts_test', 'mysql://root@127.0.0.1:3306/yc_frontdoor_test', 'mysql://root@127.0.0.1/yc_frontdoor_test',
    'mysql://root@db.example.com:3379/yc_frontdoor_test', 'mysql://root@127.0.0.1:3379/x_yc_frontdoor_test',
  ])('%s', (u) => expect(() => L.assertTestUrl(u)).toThrow(/local database named yc_frontdoor_test on a port other than 3306/));
  test('its own name on a scratch port is accepted', () => {
    expect(L.assertTestUrl('mysql://root@127.0.0.1:3379/yc_frontdoor_test').pathname).toBe('/yc_frontdoor_test');
  });
});

suite('scripts/frontDoor.js — the database half (real engine)', () => {
  let conn;
  let other;          // a second session, for the lock and the concurrent run

  const slot = async (k) => { const [r] = await conn.query('SELECT `value` AS v, is_secret AS s FROM app_settings WHERE `key` = ?', [k]); return r[0] || null; };
  const both = async () => ({ cur: ((await slot(L.KEY_CUR)) || {}).v ?? null, prev: ((await slot(L.KEY_PREV)) || {}).v ?? null });
  const age = (c = conn) => c.query("UPDATE app_settings SET updated_at = NOW() - INTERVAL 1 HOUR WHERE `key` = 'front_door_secret'");
  const seq = (...vals) => { let i = 0; return () => vals[i++]; };
  const S = (c) => c.repeat(43);
  /** A rotation as the stage makes it: `proven` is what the run has just put on the Worker — here, the stored value. */
  const rot = async (c, opts = {}) => L.writeSecret(c, { mode: 'rotate', proven: (await L.readSecrets(c)).cur || 'nothing-stored', ...opts });

  beforeAll(async () => {
    conn = await testDb.connect(URL_);
    other = await testDb.connect(URL_);
  });
  afterAll(async () => {
    if (conn) await conn.end().catch(() => {});
    if (other) await other.end().catch(() => {});
  });
  beforeEach(async () => {
    await conn.query('ROLLBACK').catch(() => {});
    await conn.query('SELECT RELEASE_ALL_LOCKS()');
    await other.query('SELECT RELEASE_ALL_LOCKS()');
    await testDb.rebuild(conn);
    await testDb.dropRegistry(conn);          // no tenant registry on the server, unless a test makes one
    await L.sessionSetup(conn);
    await L.sessionSetup(other);
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe('writeSecret', () => {
    test('ensure on an empty table: one secret row, is_secret = 1, no previous slot', async () => {
      const r = await L.writeSecret(conn, { mode: 'ensure', generate: () => S('A') });
      expect(r).toMatchObject({ wrote: 'first', secret: S('A') });
      expect(await slot(L.KEY_CUR)).toEqual({ v: S('A'), s: 1 });
      expect(await slot(L.KEY_PREV)).toBe(null);
      const [[n]] = await conn.query('SELECT COUNT(*) AS n FROM app_settings');
      expect(Number(n.n)).toBe(1);
    });

    test('the default generator: 32 random bytes as base64url, different every time', async () => {
      const a = (await L.writeSecret(conn, { mode: 'ensure' })).secret;
      expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(L.newSecret()).not.toBe(a);
    });

    test('ensure with a secret stored: nothing is written, the generator is not even asked', async () => {
      await L.writeSecret(conn, { mode: 'ensure', generate: () => S('A') });
      const [[before]] = await conn.query('SELECT updated_at AS u FROM app_settings WHERE `key` = ?', [L.KEY_CUR]);
      const gen = jest.fn(() => S('B'));
      const r = await L.writeSecret(conn, { mode: 'ensure', generate: gen });
      expect(r).toMatchObject({ wrote: 'none', secret: S('A') });
      expect(gen).not.toHaveBeenCalled();
      expect(await both()).toEqual({ cur: S('A'), prev: null });
      const [[after]] = await conn.query('SELECT updated_at AS u FROM app_settings WHERE `key` = ?', [L.KEY_CUR]);
      expect(after.u).toEqual(before.u);
    });

    test('ensure fills a row that exists but is empty or blank (a hand-made placeholder)', async () => {
      await conn.query("INSERT INTO app_settings (`key`, `value`, is_secret) VALUES ('front_door_secret', '   ', 0)");
      const r = await L.writeSecret(conn, { mode: 'ensure', generate: () => S('A') });
      expect(r.wrote).toBe('first');
      expect(await slot(L.KEY_CUR)).toEqual({ v: S('A'), s: 1 });
    });

    test('ensure makes a hand-made row a secret row without touching its value', async () => {
      await conn.query('INSERT INTO app_settings (`key`, `value`, is_secret) VALUES (?, ?, 0)', [L.KEY_CUR, S('H')]);
      const r = await L.writeSecret(conn, { mode: 'ensure', generate: () => S('B') });
      expect(r).toMatchObject({ wrote: 'none', secret: S('H') });
      expect(await slot(L.KEY_CUR)).toEqual({ v: S('H'), s: 1 });
    });

    test('rotate: the stored secret moves to the previous slot and a new one is current', async () => {
      await L.writeSecret(conn, { mode: 'ensure', generate: () => S('A') });
      await age();
      const r = await rot(conn, { generate: () => S('B') });
      expect(r).toMatchObject({ wrote: 'rotated', secret: S('B') });
      expect(await slot(L.KEY_CUR)).toEqual({ v: S('B'), s: 1 });
      expect(await slot(L.KEY_PREV)).toEqual({ v: S('A'), s: 1 });
    });

    test('rotate twice: the previous slot follows (the oldest is gone)', async () => {
      await L.writeSecret(conn, { mode: 'ensure', generate: () => S('A') });
      await age();
      await rot(conn, { generate: () => S('B') });
      await age();
      await rot(conn, { generate: () => S('C') });
      expect(await both()).toEqual({ cur: S('C'), prev: S('B') });
    });

    test('rotate on a YOUNG secret writes nothing: it is the last run\'s, not yet finished', async () => {
      await L.writeSecret(conn, { mode: 'ensure', generate: () => S('A') });
      const gen = jest.fn(() => S('B'));
      const r = await rot(conn, { generate: gen });
      expect(r.wrote).toBe('none');
      expect(r.secret).toBe(S('A'));
      expect(r.reason).toMatch(/under 600 s/);
      expect(gen).not.toHaveBeenCalled();
      expect(await both()).toEqual({ cur: S('A'), prev: null });
    });

    test('the age that decides is the database\'s own clock: 599 s young, 601 s old', async () => {
      await L.writeSecret(conn, { mode: 'ensure', generate: () => S('A') });
      await conn.query("UPDATE app_settings SET updated_at = NOW() - INTERVAL 599 SECOND WHERE `key` = 'front_door_secret'");
      expect((await rot(conn, { generate: () => S('B') })).wrote).toBe('none');
      await conn.query("UPDATE app_settings SET updated_at = NOW() - INTERVAL 601 SECOND WHERE `key` = 'front_door_secret'");
      expect((await rot(conn, { generate: () => S('B') })).wrote).toBe('rotated');
    });

    test('rotate WITHOUT the value just put on the Worker is not a call the code can make', async () => {
      await L.writeSecret(conn, { mode: 'ensure', generate: () => S('A') });
      await age();
      for (const proven of [undefined, '', null, 7]) {
        await expect(L.writeSecret(conn, { mode: 'rotate', proven, generate: () => S('B') })).rejects.toThrow(/needs the value just put on the Worker/);
      }
      expect(await both()).toEqual({ cur: S('A'), prev: null });
    });

    test('rotate is refused when the locked current value is NOT what this run put on the Worker — old or young', async () => {
      await L.writeSecret(conn, { mode: 'ensure', generate: () => S('A') });
      for (const old of [true, false]) {
        if (old) await age();
        else await conn.query("UPDATE app_settings SET updated_at = NOW() WHERE `key` = 'front_door_secret'");
        const gen = jest.fn(() => S('B'));
        await expect(L.writeSecret(conn, { mode: 'rotate', proven: S('Q'), generate: gen })).rejects.toThrow(/not the value this run has just put on the Worker — nothing was rotated/);
        expect(gen).not.toHaveBeenCalled();
        expect(await both()).toEqual({ cur: S('A'), prev: null });
      }
    });

    test('a hand-pasted row with a trailing newline rotates: the swap compares the value AS STORED', async () => {
      await conn.query('INSERT INTO app_settings (`key`, `value`, is_secret) VALUES (?, ?, 1)', [L.KEY_CUR, `${S('H')}\n`]);
      await age();
      const r = await L.writeSecret(conn, { mode: 'rotate', proven: S('H'), generate: () => S('B') });
      expect(r.wrote).toBe('rotated');
      expect(await both()).toEqual({ cur: S('B'), prev: S('H') });       // the previous slot holds it trimmed, as it is compared
    });

    test('rotate with nothing stored is refused and writes nothing', async () => {
      await expect(rot(conn, { generate: () => S('B') })).rejects.toThrow(/no secret to rotate/);
      const [[n]] = await conn.query('SELECT COUNT(*) AS n FROM app_settings');
      expect(Number(n.n)).toBe(0);
    });

    test('a previous slot with an empty current one is refused in both modes', async () => {
      await conn.query('INSERT INTO app_settings (`key`, `value`, is_secret) VALUES (?, ?, 1)', [L.KEY_PREV, S('P')]);
      for (const mode of ['ensure', 'rotate']) {
        await expect(L.writeSecret(conn, { mode, proven: S('P'), generate: () => S('B') })).rejects.toThrow(/never leaves/);
      }
      expect(await both()).toEqual({ cur: null, prev: S('P') });
    });

    test('a generator that returns the stored secret is refused', async () => {
      await L.writeSecret(conn, { mode: 'ensure', generate: () => S('A') });
      await age();
      await expect(rot(conn, { generate: () => S('A') })).rejects.toThrow(/returned the stored secret/);
      expect(await both()).toEqual({ cur: S('A'), prev: null });
    });

    test('CRASH between the two statements of a rotation: neither is kept', async () => {
      await L.writeSecret(conn, { mode: 'ensure', generate: () => S('A') });
      await age();
      await expect(rot(conn, { generate: () => S('B'), between: async () => { throw new Error('the process died here'); } }))
        .rejects.toThrow(/died here/);
      expect(await both()).toEqual({ cur: S('A'), prev: null });
      // and the run after it rotates normally
      expect((await rot(conn, { generate: () => S('B') })).wrote).toBe('rotated');
      expect(await both()).toEqual({ cur: S('B'), prev: S('A') });
    });

    test('CRASH between the two statements — the CONNECTION dies: the server rolls the transaction back', async () => {
      await L.writeSecret(conn, { mode: 'ensure', generate: () => S('A') });
      await age();
      const doomed = await testDb.connect(URL_);
      await L.sessionSetup(doomed);
      await expect(rot(doomed, { generate: () => S('B'), between: async () => { doomed.destroy(); } })).rejects.toThrow();
      let seen = null;
      for (let i = 0; i < 50; i++) {                    // bounded: 5 s for the server to notice the dead socket
        const [rows] = await conn.query('SELECT COUNT(*) AS n FROM information_schema.INNODB_TRX');
        seen = await both();
        if (Number(rows[0].n) === 0) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(seen).toEqual({ cur: S('A'), prev: null });
    });

    test('a current value that changed under the run is not overwritten (compare-and-swap)', async () => {
      await L.writeSecret(conn, { mode: 'ensure', generate: () => S('A') });
      await age();
      // FOR UPDATE holds the row, so the only way in is a change made on this very connection between the statements
      await expect(rot(conn, { generate: () => S('B'), between: async () => { await conn.query('UPDATE app_settings SET `value` = ? WHERE `key` = ?', [S('X'), L.KEY_CUR]); } }))
        .rejects.toThrow(/changed under this run/);
      expect(await both()).toEqual({ cur: S('A'), prev: null });
    });

    test('a second session cannot write while the first holds the rows: it fails within the lock timeout instead of waiting a year', async () => {
      await L.writeSecret(conn, { mode: 'ensure', generate: () => S('A') });
      await age();
      await conn.query('START TRANSACTION');
      await conn.query('SELECT `value` FROM app_settings WHERE `key` = ? FOR UPDATE', [L.KEY_CUR]);
      const t0 = Date.now();
      await expect(rot(other, { generate: () => S('B') })).rejects.toThrow(/Lock wait timeout/);
      expect(Date.now() - t0).toBeLessThan(15000);
      await conn.query('ROLLBACK');
      expect(await both()).toEqual({ cur: S('A'), prev: null });
    }, 30000);

    test('a row under another spelling of the key is refused — app_settings.key ignores case', async () => {
      await conn.query("INSERT INTO app_settings (`key`, `value`, is_secret) VALUES ('Front_Door_Secret', ?, 1)", [S('Z')]);
      await expect(L.writeSecret(conn, { mode: 'ensure', generate: () => S('A') })).rejects.toThrow(/another spelling/);
      await expect(L.readSecrets(conn)).rejects.toThrow(/another spelling/);
    });

    test('readSecrets: trimmed as lib/frontDoor compares them; flags and age', async () => {
      await conn.query('INSERT INTO app_settings (`key`, `value`, is_secret) VALUES (?, ?, 0)', [L.KEY_CUR, `  ${S('A')}\n`]);
      const st = await L.readSecrets(conn);
      expect(st).toMatchObject({ cur: S('A'), prev: '', curRow: true, prevRow: false, curSecretFlag: false, prevSecretFlag: null });
      expect(st.curAge).toBeGreaterThanOrEqual(0);
      expect(st.curAge).toBeLessThan(30);
    });

    test('secretReadiness: the wait left of one settings TTL plus margin, by the database\'s clock', async () => {
      await L.writeSecret(conn, { mode: 'ensure', generate: () => S('A') });
      const fresh = await L.secretReadiness(conn);
      expect(fresh.secret).toBe(S('A'));
      expect(fresh.wait).toBeGreaterThan(L.SETTINGS_WAIT_S - 10);
      expect(fresh.wait).toBeLessThanOrEqual(L.SETTINGS_WAIT_S);
      expect(L.SETTINGS_WAIT_S).toBeGreaterThan(60);                 // lib/firmConfig TTL_MS is 60 s
      await conn.query("UPDATE app_settings SET updated_at = NOW() - INTERVAL 30 SECOND WHERE `key` = 'front_door_secret'");
      const half = (await L.secretReadiness(conn)).wait;
      expect(half).toBeGreaterThanOrEqual(L.SETTINGS_WAIT_S - 32);
      expect(half).toBeLessThanOrEqual(L.SETTINGS_WAIT_S - 30);
      await age();
      expect((await L.secretReadiness(conn)).wait).toBe(0);
    });

    test('the settings TTL the wait is built on is still 60 s in lib/firmConfig', () => {
      const src = fs.readFileSync(path.join(ROOT, 'lib', 'firmConfig.js'), 'utf8');
      expect(src).toMatch(/const TTL_MS = 60 \* 1000;/);
    });

    test('shape asserts: updated_at must move with every write — every wait is computed from it', async () => {
      await L.assertSettingsShape(conn);                                    // the table as ref/database.sql builds it
      await conn.query('ALTER TABLE app_settings MODIFY updated_at timestamp NULL DEFAULT CURRENT_TIMESTAMP');
      await expect(L.assertSettingsShape(conn)).rejects.toThrow(/updated_at is not ON UPDATE CURRENT_TIMESTAMP/);
      await conn.query('ALTER TABLE app_settings MODIFY updated_at timestamp NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP');
      await L.assertSettingsShape(conn);
    });

    test('shape asserts: a table without the columns is refused', async () => {
      await L.assertSettingsShape(conn);
      await conn.query('ALTER TABLE app_settings DROP COLUMN is_secret');
      await expect(L.assertSettingsShape(conn)).rejects.toThrow(/no column `is_secret`/);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe('the lock', () => {
    test('one holder at a time, no waiting; free again when the holder\'s connection ends', async () => {
      const first = await testDb.connect(URL_);
      let second; let ms;
      try {
        expect(await L.takeLock(first)).toBe(true);
        const t0 = Date.now();
        second = await L.takeLock(other);
        ms = Date.now() - t0;
      } finally {
        await first.end();                             // whatever happened: an open connection would keep the run from ending
      }
      expect(second).toBe(false);
      expect(ms).toBeLessThan(2000);
      await other.query('SELECT RELEASE_ALL_LOCKS()');
      let got = false;
      for (let i = 0; i < 50 && !got; i++) {              // bounded: 5 s
        got = await L.takeLock(other);
        if (!got) await new Promise((r) => setTimeout(r, 100));
      }
      expect(got).toBe(true);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe('the rows are the app\'s shared secret: the real lib/firmConfig and lib/frontDoor', () => {
    let firmConfig; let frontDoor; let savedMode;
    beforeEach(() => {
      jest.resetModules();
      firmConfig = require('../lib/firmConfig');
      frontDoor = require('../lib/frontDoor');
      firmConfig._test({ db: conn, resetCache: true });
      frontDoor._test({ reset: true });
      savedMode = process.env.FRONT_DOOR_MODE;
      process.env.FRONT_DOOR_MODE = 'accept';
    });
    afterEach(() => {
      if (savedMode === undefined) delete process.env.FRONT_DOOR_MODE; else process.env.FRONT_DOOR_MODE = savedMode;
      firmConfig._test({ db: null, resetCache: true });
    });
    const from = (secret) => frontDoor.isFromFrontDoor({ headers: secret == null ? {} : { [frontDoor.HEADER]: secret }, socket: {} });

    test('after the first secret: a request carrying it is from the front door; any other is not', async () => {
      const { secret } = await L.writeSecret(conn, { mode: 'ensure' });
      await firmConfig.prime();
      expect(firmConfig.platformCfg('front_door_secret')).toBe(secret);
      expect(frontDoor.sameSecret(secret, firmConfig.platformCfg('front_door_secret'))).toBe(true);
      expect(from(secret)).toBe(true);
      expect(from(L.newSecret())).toBe(false);
      expect(from(secret + 'x')).toBe(false);
      expect(from(null)).toBe(false);
    });

    test('after a rotation: the new AND the previous secret are accepted — the Worker may send either', async () => {
      const first = (await L.writeSecret(conn, { mode: 'ensure' })).secret;
      await age();
      const second = (await rot(conn)).secret;
      await firmConfig.prime();
      expect(from(second)).toBe(true);
      expect(from(first)).toBe(true);
      expect(from(L.newSecret())).toBe(false);
    });

    test('after two rotations the first secret is dead', async () => {
      const first = (await L.writeSecret(conn, { mode: 'ensure' })).secret;
      await age();
      const second = (await rot(conn)).secret;
      await age();
      const third = (await rot(conn)).secret;
      await firmConfig.prime();
      expect([from(third), from(second), from(first)]).toEqual([true, true, false]);
    });

    test('an instance that loaded its settings BEFORE the rotation still accepts the old secret and not yet the new — why the Worker is sent it only after the wait', async () => {
      const first = (await L.writeSecret(conn, { mode: 'ensure' })).secret;
      await firmConfig.prime();                       // the instance's cache, now 0 s old
      await age();
      const second = (await rot(conn)).secret;
      expect(from(first)).toBe(true);
      expect(from(second)).toBe(false);               // stale for up to 60 s
      await firmConfig.prime();                       // the TTL passes
      expect(from(second)).toBe(true);
      expect(from(first)).toBe(true);
    });

    test('mode off: even the right secret changes nothing (production today)', async () => {
      const { secret } = await L.writeSecret(conn, { mode: 'ensure' });
      await firmConfig.prime();
      process.env.FRONT_DOOR_MODE = 'off';
      expect(from(secret)).toBe(false);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe('ensureAppHost', () => {
    const rows = async () => (await conn.query('SELECT hostname, role, is_primary, redirect_to_primary, brand_id, status FROM hosts ORDER BY id'))[0];

    test('inserts the host as an active app row of the firm, not primary', async () => {
      const r = await L.ensureAppHost(conn, 'firm.example-platform.test');
      expect(r.wrote).toBe(true);
      expect(await rows()).toEqual([{ hostname: 'firm.example-platform.test', role: 'app', is_primary: 0, redirect_to_primary: 0, brand_id: null, status: 'active' }]);
    });

    test('a second run writes nothing', async () => {
      await L.ensureAppHost(conn, 'firm.example-platform.test');
      const r = await L.ensureAppHost(conn, 'firm.example-platform.test');
      expect(r.wrote).toBe(false);
      expect(await rows()).toHaveLength(1);
    });

    test('public rows are left exactly as they were', async () => {
      await conn.query("INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary) VALUES ('example.test', 'public', 1, 0), ('www.example.test', 'public', 0, 1)");
      await L.ensureAppHost(conn, 'firm.example-platform.test');
      expect((await rows()).map((r) => `${r.hostname}:${r.role}:${r.is_primary}:${r.redirect_to_primary}`)).toEqual(
        ['example.test:public:1:0', 'www.example.test:public:0:1', 'firm.example-platform.test:app:0:0']);
    });

    test.each([
      ['a public host', "('firm.example-platform.test', 'public', 'active', NULL)", /role 'public'/],
      ['an app host that is off', "('firm.example-platform.test', 'app', 'off', NULL)", /status 'off'/],
      ['an app host carrying a brand', "('firm.example-platform.test', 'app', 'active', 3)", /carrying brand 3/],
      ['a row with an unknown role', "('firm.example-platform.test', 'staff', 'active', NULL)", /role 'staff'/],
    ])('refused when the name is already %s — and the row is untouched', async (_n, values, re) => {
      await conn.query(`INSERT INTO hosts (hostname, role, status, brand_id) VALUES ${values}`);
      const before = await rows();
      await expect(L.ensureAppHost(conn, 'firm.example-platform.test')).rejects.toThrow(re);
      expect(await rows()).toEqual(before);
    });

    test.each(['Firm.Example.test', 'firm.example.test:443', 'https://firm.example.test', 'firm.example.test/x', 'localhost', '', '10.0.0.1'])(
      'refused: %p is not a lower-case DNS name', async (h) => {
        await expect(L.ensureAppHost(conn, h)).rejects.toThrow(/not a lower-case DNS host name/);
        expect(await rows()).toHaveLength(0);
      });

    test('a hosts table without its unique key is refused: two runs could both insert', async () => {
      await conn.query('ALTER TABLE hosts DROP INDEX uq_hosts_hostname');
      await expect(L.ensureAppHost(conn, 'firm.example-platform.test')).rejects.toThrow(/no unique key/);
      expect(await rows()).toHaveLength(0);
    });

    test('no hosts table at all is refused', async () => {
      await conn.query('DROP TABLE hosts');
      await expect(L.ensureAppHost(conn, 'firm.example-platform.test')).rejects.toThrow(/no hosts table/);
    });

    test('the real lib/publicHosts reads the row as an APP host and never as a public one', async () => {
      await conn.query("INSERT INTO hosts (hostname, role, is_primary) VALUES ('example.test', 'public', 1)");
      await L.ensureAppHost(conn, 'firm.example-platform.test');
      jest.resetModules();
      const publicHosts = require('../lib/publicHosts');
      publicHosts._test({ db: conn, resetCache: true });
      await publicHosts.prime();
      expect(publicHosts.appHosts()).toEqual(['firm.example-platform.test']);
      expect(publicHosts.list()).toEqual(['example.test']);
      publicHosts._test({ db: null, resetCache: true });
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe('ensurePublicHost: a brand\'s public host', () => {
    const H = 'brand-site.test';
    const rows = async () => (await conn.query('SELECT hostname, role, is_primary, redirect_to_primary, brand_id, status FROM hosts ORDER BY id'))[0];
    const brand = (id, name = `Brand ${id}`, active = 1) => conn.query('INSERT INTO brands (id, slug, name, active) VALUES (?, ?, ?, ?)', [id, `b${id}`, name, active]);
    const host = (hostname, role, status, brandId, isPrimary = 0) => conn.query('INSERT INTO hosts (hostname, role, status, brand_id, is_primary) VALUES (?, ?, ?, ?, ?)', [hostname, role, status, brandId, isPrimary]);
    /** No transaction left open, no row lock left behind: another session changes the brand and the hosts at once. */
    const nothingHeld = async () => {
      await other.query('UPDATE brands SET updated_by = 1');
      await other.query('UPDATE hosts SET redirect_to_primary = redirect_to_primary');
      const [[t]] = await conn.query('SELECT COUNT(*) AS n FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id = CONNECTION_ID()');
      expect(Number(t.n)).toBe(0);
    };
    beforeEach(async () => { await brand(7, 'Brand Seven'); });

    test('the brand\'s first host: public, active, the brand\'s, PRIMARY, no redirect; the brand comes back by name', async () => {
      const r = await L.ensurePublicHost(conn, H, 7);
      expect(r).toMatchObject({ wrote: true, brand: { id: 7, name: 'Brand Seven' } });
      expect(r.row).toMatchObject({ hostname: H, role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: 7, status: 'active' });
      expect(await rows()).toEqual([{ hostname: H, role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: 7, status: 'active' }]);
      await nothingHeld();
    });

    test('a second host of the same brand is NOT primary; the first keeps it', async () => {
      await L.ensurePublicHost(conn, H, 7);
      const r = await L.ensurePublicHost(conn, 'www.brand-site.test', 7);
      expect(r.wrote).toBe(true);
      expect((await rows()).map((x) => `${x.hostname}:${x.is_primary}`)).toEqual([`${H}:1`, 'www.brand-site.test:0']);
    });

    test('the brand already has an active public host that is not primary: the new one is still not primary (one active row is enough)', async () => {
      await host('old.brand-site.test', 'public', 'active', 7, 0);
      expect((await L.ensurePublicHost(conn, H, 7)).row.is_primary).toBe(0);
    });

    test.each([
      ['a host of the brand that is OFF', ['old.brand-site.test', 'public', 'off', 7, 1]],
      ['an active public host of ANOTHER brand', ['other-brand.test', 'public', 'active', 9, 1]],
      ['the FIRM\'s active public host', ['example.test', 'public', 'active', null, 1]],
      ['an APP row carrying the brand\'s id', ['odd.example-platform.test', 'app', 'active', 7, 0]],
      ['a row of the brand with an unknown role', ['odd.brand-site.test', 'staff', 'active', 7, 1]],
    ])('%s does not count as the brand\'s active public host: the new row is primary, and that row is untouched', async (_n, existing) => {
      await host(...existing);
      const before = await rows();
      const r = await L.ensurePublicHost(conn, H, 7);
      expect(r.row.is_primary).toBe(1);
      expect(await rows()).toEqual([...before, { hostname: H, role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: 7, status: 'active' }]);
    });

    test('a second run writes nothing and says so, whatever the row\'s is_primary', async () => {
      await L.ensurePublicHost(conn, H, 7);
      await L.ensurePublicHost(conn, 'www.brand-site.test', 7);
      for (const h of [H, 'www.brand-site.test']) {
        const before = await rows();
        const r = await L.ensurePublicHost(conn, h, 7);
        expect(r).toMatchObject({ wrote: false, brand: { id: 7, name: 'Brand Seven' }, row: { hostname: h } });
        expect(await rows()).toEqual(before);
      }
      await nothingHeld();
    });

    test.each([
      ['an app host', [H, 'app', 'active', null], /already a hosts row with role 'app' \(id \d+\).*nothing was written/],
      ['an app host carrying this brand', [H, 'app', 'active', 7], /role 'app'/],
      ['a row with an unknown role', [H, 'staff', 'active', 7], /role 'staff'/],
      ['the FIRM\'s public host', [H, 'public', 'active', null], /is a public row of the firm \(id \d+, no brand\).*nothing was written/],
      ['a public host of another brand', [H, 'public', 'active', 9], /is a public row of brand 9 \(id \d+\), not of brand 7 — nothing was written/],
      ['this brand\'s public host, switched off', [H, 'public', 'off', 7], /public row of brand 7 with status 'off' \(id \d+\).*nothing was written/],
    ])('refused when the name is already %s — the row is untouched, no other row appears, nothing is held', async (_n, existing, re) => {
      await host(...existing);
      const before = await rows();
      await expect(L.ensurePublicHost(conn, H, 7)).rejects.toThrow(re);
      await expect(L.ensurePublicHost(conn, H, 7)).rejects.toBeInstanceOf(L.Stop);
      expect(await rows()).toEqual(before);
      await nothingHeld();
    });

    test('an unknown brand, and a retired one, are refused with nothing written — a retired brand even when its row is already right', async () => {
      await brand(8, 'Brand Eight', 0);
      await expect(L.ensurePublicHost(conn, H, 99)).rejects.toThrow(/there is no brand 99 in the brands table — nothing was written/);
      await expect(L.ensurePublicHost(conn, H, 8)).rejects.toThrow(/brand 8 \(Brand Eight\) is not active.*nothing was written/);
      expect(await rows()).toHaveLength(0);
      await L.ensurePublicHost(conn, H, 7);
      await conn.query('UPDATE brands SET active = 0 WHERE id = 7');
      const before = await rows();
      await expect(L.ensurePublicHost(conn, H, 7)).rejects.toThrow(/brand 7 \(Brand Seven\) is not active/);
      await expect(L.ensurePublicHost(conn, 'www.brand-site.test', 7)).rejects.toBeInstanceOf(L.Stop);
      expect(await rows()).toEqual(before);
      await nothingHeld();
    });

    test.each([[0], [-7], [7.5], ['7'], [null], [undefined], [NaN]])('refused: %p is not a brand id — nothing written, nothing held', async (id) => {
      await expect(L.ensurePublicHost(conn, H, id)).rejects.toThrow(/positive whole number/);
      expect(await rows()).toHaveLength(0);
      await nothingHeld();
    });

    test.each(['Brand-Site.test', 'brand-site.test:443', 'https://brand-site.test', 'brand-site.test/b', 'localhost', '', '10.0.0.1'])(
      'refused: %p is not a lower-case DNS name', async (h) => {
        await expect(L.ensurePublicHost(conn, h, 7)).rejects.toThrow(/not a lower-case DNS host name/);
        expect(await rows()).toHaveLength(0);
      });

    test('no brands table, a brands table without `active`, no hosts table, hosts without its unique key: each refused before any write', async () => {
      await conn.query('ALTER TABLE hosts DROP INDEX uq_hosts_hostname');
      await expect(L.ensurePublicHost(conn, H, 7)).rejects.toThrow(/no unique key/);
      await testDb.rebuild(conn);
      await brand(7);
      await conn.query('ALTER TABLE brands DROP COLUMN active');
      await expect(L.ensurePublicHost(conn, H, 7)).rejects.toThrow(/brands has no column `active`/);
      await conn.query('DROP TABLE brands');
      await expect(L.ensurePublicHost(conn, H, 7)).rejects.toThrow(/there is no brands table/);
      expect(await rows()).toHaveLength(0);
      await conn.query('DROP TABLE hosts');
      await expect(L.ensurePublicHost(conn, H, 7)).rejects.toThrow(/no hosts table/);
    });

    test('two runs for one brand at the same moment, two names: both rows, exactly ONE primary, no deadlock (the brand\'s row puts them in a line)', async () => {
      for (let i = 0; i < 6; i++) {
        const id = 20 + i;
        await brand(id);
        const got = await Promise.all([L.ensurePublicHost(conn, `a${i}.brand-site.test`, id), L.ensurePublicHost(other, `b${i}.brand-site.test`, id)]);
        expect(got.map((g) => g.wrote)).toEqual([true, true]);
        const [mine] = await conn.query('SELECT is_primary FROM hosts WHERE brand_id = ? ORDER BY is_primary', [id]);
        expect(mine.map((x) => x.is_primary)).toEqual([0, 1]);
      }
    }, 60000);

    test('two runs for one NAME under two brands at the same moment: one row; the loser ends on a Stop, never on the engine\'s own error', async () => {
      // each holds its own brand's row and the gap where the name goes — the engine may end one as a deadlock
      // (innodb_lock_wait_timeout is 5 s here, so every wait is bounded)
      for (let i = 0; i < 8; i++) {
        await brand(40 + i);
        await brand(60 + i);
        const name = `same${i}.brand-site.test`;
        const got = await Promise.allSettled([L.ensurePublicHost(conn, name, 40 + i), L.ensurePublicHost(other, name, 60 + i)]);
        const won = got.filter((g) => g.status === 'fulfilled');
        const lost = got.filter((g) => g.status === 'rejected');
        expect([won.length, lost.length]).toEqual([1, 1]);
        expect(lost[0].reason).toBeInstanceOf(L.Stop);
        expect(lost[0].reason.message).toMatch(/nothing was written$/);
        const [made] = await conn.query('SELECT brand_id, is_primary FROM hosts WHERE hostname = ?', [name]);
        expect(made).toEqual([{ brand_id: won[0].value.row.brand_id, is_primary: 1 }]);
        await nothingHeld();
      }
    }, 120000);

    test('planPublicHost (the read-only judgement) says what the write then does, and writes nothing itself', async () => {
      const p0 = await L.planPublicHost(conn, H, 7);
      expect(p0).toEqual({ brand: { id: 7, name: 'Brand Seven' }, row: null, isPrimary: 1 });
      expect(await rows()).toHaveLength(0);
      const w = await L.ensurePublicHost(conn, H, 7);
      expect(w.row.is_primary).toBe(p0.isPrimary);
      const p1 = await L.planPublicHost(conn, 'www.brand-site.test', 7);
      expect(p1).toMatchObject({ row: null, isPrimary: 0 });
      expect((await L.ensurePublicHost(conn, 'www.brand-site.test', 7)).row.is_primary).toBe(0);
      expect((await L.planPublicHost(conn, H, 7)).row).toMatchObject({ hostname: H, role: 'public', brand_id: 7 });
      expect(await rows()).toHaveLength(2);
      await nothingHeld();
    });

    test('the real lib/publicHosts reads the row as a PUBLIC host of the brand and its primary, never as an app host', async () => {
      await conn.query("INSERT INTO hosts (hostname, role, is_primary) VALUES ('example.test', 'public', 1), ('firm.example-platform.test', 'app', 0)");
      await L.ensurePublicHost(conn, H, 7);
      jest.resetModules();
      const publicHosts = require('../lib/publicHosts');
      publicHosts._test({ db: conn, resetCache: true });
      await publicHosts.prime();
      expect(publicHosts.list()).toEqual(expect.arrayContaining(['example.test', H]));
      expect(publicHosts.appHosts()).toEqual(['firm.example-platform.test']);
      expect(publicHosts.brandOf(H)).toBe(7);
      expect(publicHosts.primaryFor(7)).toBe(H);
      expect(publicHosts.primary()).toBe('example.test');
      publicHosts._test({ db: null, resetCache: true });
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe('ensurePortalHost: a client-portal host — a brand\'s, or the firm\'s own', () => {
    const H = 'portal.brand-site.test';
    const rows = async () => (await conn.query('SELECT hostname, role, is_primary, redirect_to_primary, brand_id, status FROM hosts ORDER BY id'))[0];
    const brand = (id, name = `Brand ${id}`, active = 1) => conn.query('INSERT INTO brands (id, slug, name, active) VALUES (?, ?, ?, ?)', [id, `b${id}`, name, active]);
    const host = (hostname, role, status, brandId, isPrimary = 0) => conn.query('INSERT INTO hosts (hostname, role, status, brand_id, is_primary) VALUES (?, ?, ?, ?, ?)', [hostname, role, status, brandId, isPrimary]);
    const nothingHeld = async () => {
      await other.query('UPDATE brands SET updated_by = 1');
      await other.query('UPDATE hosts SET redirect_to_primary = redirect_to_primary');
      const [[t]] = await conn.query('SELECT COUNT(*) AS n FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id = CONNECTION_ID()');
      expect(Number(t.n)).toBe(0);
    };
    const made = (brandId, hostname = H) => ({ hostname, role: 'portal', is_primary: 0, redirect_to_primary: 0, brand_id: brandId, status: 'active' });
    beforeEach(async () => { await brand(7, 'Brand Seven'); });

    test('a brand\'s portal: role portal, active, the brand\'s, NOT primary, no redirect; the brand comes back by name', async () => {
      const r = await L.ensurePortalHost(conn, H, 7);
      expect(r).toMatchObject({ wrote: true, brand: { id: 7, name: 'Brand Seven' } });
      expect(r.row).toMatchObject(made(7));
      expect(await rows()).toEqual([made(7)]);
      await nothingHeld();
    });

    test('the firm\'s own portal: the same row with no brand, and no brand comes back', async () => {
      const r = await L.ensurePortalHost(conn, 'portal.example.test', null);
      expect(r).toMatchObject({ wrote: true, brand: null });
      expect(await rows()).toEqual([made(null, 'portal.example.test')]);
      await nothingHeld();
    });

    test('never primary, whatever else the brand has or lacks — and no other row is touched', async () => {
      await host('brand-site.test', 'public', 'active', 7, 1);
      await host('firm.example-platform.test', 'app', 'active', null, 0);
      await host('old.brand-site.test', 'portal', 'off', 7, 0);
      const before = await rows();
      await L.ensurePortalHost(conn, H, 7);
      await L.ensurePortalHost(conn, 'clients.brand-site.test', 7);        // a brand may have two portal hosts
      expect(await rows()).toEqual([...before, made(7), made(7, 'clients.brand-site.test')]);
    });

    test('a second run writes nothing and says so — for a brand\'s and for the firm\'s', async () => {
      await L.ensurePortalHost(conn, H, 7);
      await L.ensurePortalHost(conn, 'portal.example.test', null);
      const before = await rows();
      expect(await L.ensurePortalHost(conn, H, 7)).toMatchObject({ wrote: false, brand: { id: 7, name: 'Brand Seven' }, row: { hostname: H, role: 'portal', brand_id: 7 } });
      expect(await L.ensurePortalHost(conn, 'portal.example.test', null)).toMatchObject({ wrote: false, brand: null, row: { hostname: 'portal.example.test', brand_id: null } });
      expect(await rows()).toEqual(before);
      await nothingHeld();
    });

    test.each([
      ['an app host', [H, 'app', 'active', null], 7, /^portal\.brand-site\.test is already a hosts row with role 'app' \(id \d+\) — a host has one role, and a portal host serves the client portal only; nothing was written$/],
      ['an app host, for the firm\'s portal', [H, 'app', 'active', null], null, /role 'app'/],
      ['this brand\'s PUBLIC host', [H, 'public', 'active', 7], 7, /already a hosts row with role 'public' \(id \d+\)/],
      ['the firm\'s public host, for the firm\'s portal', [H, 'public', 'active', null], null, /role 'public'/],
      ['a row with an unknown role', [H, 'staff', 'active', 7], 7, /role 'staff'/],
      ['a portal of another brand', [H, 'portal', 'active', 9], 7, /^portal\.brand-site\.test is a portal row of brand 9 \(id \d+\), not of brand 7 — moving a portal between owners is not this stage; nothing was written$/],
      ['the FIRM\'s portal, asked for a brand', [H, 'portal', 'active', null], 7, /is a portal row of the firm \(no brand\) \(id \d+\), not of brand 7 — moving/],
      ['a brand\'s portal, asked for the firm', [H, 'portal', 'active', 7], null, /is a portal row of brand 7 \(id \d+\), not of the firm \(no brand\) — moving/],
      ['this brand\'s portal, switched off', [H, 'portal', 'off', 7], 7, /^portal\.brand-site\.test is a portal row of brand 7 with status 'off' \(id \d+\) — set it active in the SU db console if that is meant; nothing was written$/],
      ['the firm\'s portal, switched off', [H, 'portal', 'off', null], null, /is a portal row of the firm \(no brand\) with status 'off' \(id \d+\)/],
      ['another brand\'s portal, switched off (the owner is said first)', [H, 'portal', 'off', 9], 7, /is a portal row of brand 9 \(id \d+\), not of brand 7/],
    ])('refused when the name is already %s — the row is untouched, no other row appears, nothing is held; the read-only plan refuses the same way', async (_n, existing, brandId, re) => {
      await host(...existing);
      const before = await rows();
      const err = await L.ensurePortalHost(conn, H, brandId).then(() => null, (e) => e);
      expect(err).toBeInstanceOf(L.Stop);
      expect(err.message).toMatch(re);
      expect(err.message).toMatch(/nothing was written$/);
      const planned = await L.planPortalHost(conn, H, brandId).then(() => null, (e) => e);
      expect(planned).toBeInstanceOf(L.Stop);
      expect(planned.message).toBe(err.message);
      expect(await rows()).toEqual(before);
      await nothingHeld();
    });

    test.each([
      ['is_primary = 1', 1, 0, /^portal\.brand-site\.test is a portal row of brand 7 with is_primary = 1 and redirect_to_primary = 0 \(id \d+\) — not the row this stage writes \(a portal row has both at 0\); set them to 0 in the SU db console if the row is meant; nothing was written$/],
      ['redirect_to_primary = 1', 0, 1, /with is_primary = 0 and redirect_to_primary = 1 \(id \d+\) — not the row this stage writes/],
      ['both', 1, 1, /with is_primary = 1 and redirect_to_primary = 1 \(id \d+\) — not the row this stage writes/],
    ])('a hand-made portal row of the same owner with %s is NOT "already done": refused, untouched, by the plan and by the write alike', async (_n, isPrimary, redirect, re) => {
      await conn.query('INSERT INTO hosts (hostname, role, status, brand_id, is_primary, redirect_to_primary) VALUES (?, ?, ?, ?, ?, ?)', [H, 'portal', 'active', 7, isPrimary, redirect]);
      const before = await rows();
      expect(before[0]).toMatchObject({ is_primary: isPrimary, redirect_to_primary: redirect });
      for (const fn of [L.ensurePortalHost, L.planPortalHost]) {
        const err = await fn(conn, H, 7).then(() => null, (e) => e);
        expect(err).toBeInstanceOf(L.Stop);
        expect(err.message).toMatch(re);
      }
      expect(await rows()).toEqual(before);
      await nothingHeld();
      // and the same row with both at 0 IS what is asked
      await conn.query('UPDATE hosts SET is_primary = 0, redirect_to_primary = 0 WHERE hostname = ?', [H]);
      expect(await L.ensurePortalHost(conn, H, 7)).toMatchObject({ wrote: false });
    });

    test('a row whose role is written another way is the role the app reads: "Portal" is this portal (already done), "PUBLIC " is a public row (refused)', async () => {
      await host(H, 'Portal', 'active', 7);
      expect(await L.ensurePortalHost(conn, H, 7)).toMatchObject({ wrote: false });
      await host('www.brand-site.test', 'PUBLIC ', 'active', 7);
      await expect(L.ensurePortalHost(conn, 'www.brand-site.test', 7)).rejects.toThrow(/is already a hosts row with role 'PUBLIC ?' \(id \d+\) — a host has one role/);
      expect((await L.readHosts(conn)).map((r) => r.role).sort()).toEqual(['portal', 'public']);
      await nothingHeld();
    });

    test('an unknown brand, and a retired one, are refused with nothing written — a retired brand even when its row is already right; the firm\'s portal needs no brand at all', async () => {
      await brand(8, 'Brand Eight', 0);
      await expect(L.ensurePortalHost(conn, H, 99)).rejects.toThrow(/^there is no brand 99 in the brands table — nothing was written$/);
      await expect(L.ensurePortalHost(conn, H, 8)).rejects.toThrow(/^brand 8 \(Brand Eight\) is not active — a retired brand is given no new host; nothing was written$/);
      expect(await rows()).toHaveLength(0);
      await L.ensurePortalHost(conn, H, 7);
      await conn.query('UPDATE brands SET active = 0 WHERE id = 7');
      const before = await rows();
      await expect(L.ensurePortalHost(conn, H, 7)).rejects.toThrow(/brand 7 \(Brand Seven\) is not active/);
      expect(await rows()).toEqual(before);
      await nothingHeld();
      await conn.query('DROP TABLE brands');
      expect((await L.ensurePortalHost(conn, 'portal.example.test', null)).wrote).toBe(true);
      await expect(L.ensurePortalHost(conn, 'p2.brand-site.test', 7)).rejects.toThrow(/there is no brands table/);
      expect((await rows()).map((x) => x.hostname)).toEqual([H, 'portal.example.test']);
    });

    test.each([[0], [-7], [7.5], ['7'], [undefined], [NaN], [false], [{}]])('refused: %p is neither a brand id nor null — nothing written, nothing held (undefined is not "the firm")', async (id) => {
      await expect(L.ensurePortalHost(conn, H, id)).rejects.toThrow(/^the brand is named by its id, a positive whole number \(or left out: the firm's own portal\)$/);
      await expect(L.planPortalHost(conn, H, id)).rejects.toBeInstanceOf(L.Stop);
      expect(await rows()).toHaveLength(0);
      await nothingHeld();
    });

    test.each(['Portal.brand-site.test', 'portal.brand-site.test:443', 'https://portal.brand-site.test', 'portal.brand-site.test/portal', 'localhost', '', '10.0.0.1'])(
      'refused: %p is not a lower-case DNS name', async (h) => {
        await expect(L.ensurePortalHost(conn, h, 7)).rejects.toThrow(/not a lower-case DNS host name/);
        await expect(L.ensurePortalHost(conn, h, null)).rejects.toThrow(/not a lower-case DNS host name/);
        expect(await rows()).toHaveLength(0);
      });

    test('a brands table without `active`, no hosts table, hosts without its unique key: each refused before any write', async () => {
      await conn.query('ALTER TABLE hosts DROP INDEX uq_hosts_hostname');
      await expect(L.ensurePortalHost(conn, H, 7)).rejects.toThrow(/no unique key/);
      await expect(L.ensurePortalHost(conn, H, null)).rejects.toThrow(/no unique key/);
      await testDb.rebuild(conn);
      await brand(7);
      await conn.query('ALTER TABLE brands DROP COLUMN active');
      await expect(L.ensurePortalHost(conn, H, 7)).rejects.toThrow(/brands has no column `active`/);
      expect(await rows()).toHaveLength(0);
      await conn.query('DROP TABLE hosts');
      await expect(L.ensurePortalHost(conn, H, null)).rejects.toThrow(/no hosts table/);
    });

    test('two runs for one NAME at the same moment (a brand\'s and the firm\'s; two brands): one row; the loser ends on a Stop, never on the engine\'s own error', async () => {
      for (let i = 0; i < 8; i++) {
        await brand(40 + i);
        const name = `same${i}.brand-site.test`;
        const rival = i % 2 ? null : 7;
        const got = await Promise.allSettled([L.ensurePortalHost(conn, name, 40 + i), L.ensurePortalHost(other, name, rival)]);
        const won = got.filter((g) => g.status === 'fulfilled');
        const lost = got.filter((g) => g.status === 'rejected');
        expect([won.length, lost.length]).toEqual([1, 1]);
        expect(lost[0].reason).toBeInstanceOf(L.Stop);
        expect(lost[0].reason.message).toMatch(/nothing was written$/);
        const [rowsOf] = await conn.query('SELECT brand_id, role, is_primary FROM hosts WHERE hostname = ?', [name]);
        expect(rowsOf).toEqual([{ brand_id: won[0].value.row.brand_id, role: 'portal', is_primary: 0 }]);
        await nothingHeld();
      }
    }, 120000);

    test('two runs for the SAME name and owner at the same moment: one row, and neither run ends on the engine\'s own error', async () => {
      for (let i = 0; i < 6; i++) {
        const name = `twice${i}.brand-site.test`;
        const got = await Promise.allSettled([L.ensurePortalHost(conn, name, 7), L.ensurePortalHost(other, name, 7)]);
        for (const g of got) if (g.status === 'rejected') expect(g.reason).toBeInstanceOf(L.Stop);
        expect(got.filter((g) => g.status === 'fulfilled' && g.value.wrote)).toHaveLength(1);
        const [[n]] = await conn.query('SELECT COUNT(*) AS n FROM hosts WHERE hostname = ?', [name]);
        expect(Number(n.n)).toBe(1);
        await nothingHeld();
      }
    }, 120000);

    test('planPortalHost (the read-only judgement) says what the write then does, and writes nothing itself', async () => {
      expect(await L.planPortalHost(conn, H, 7)).toEqual({ brand: { id: 7, name: 'Brand Seven' }, row: null });
      expect(await L.planPortalHost(conn, H, null)).toEqual({ brand: null, row: null });
      expect(await rows()).toHaveLength(0);
      await L.ensurePortalHost(conn, H, 7);
      const p = await L.planPortalHost(conn, H, 7);
      expect(p.row).toMatchObject({ hostname: H, role: 'portal', brand_id: 7, status: 'active' });
      expect(p.brand).toEqual({ id: 7, name: 'Brand Seven' });
      expect(await rows()).toHaveLength(1);
      await nothingHeld();
    });

    test('the other host stages leave a portal row alone: ensureAppHost and ensurePublicHost refuse its name, and the row is what it was', async () => {
      await L.ensurePortalHost(conn, H, 7);
      const before = await rows();
      await expect(L.ensureAppHost(conn, H)).rejects.toBeInstanceOf(L.Stop);
      await expect(L.ensurePublicHost(conn, H, 7)).rejects.toThrow(/already a hosts row with role 'portal'/);
      expect(await rows()).toEqual(before);
      await nothingHeld();
    });

    test('the real lib/publicHosts reads the row as a PORTAL host of its owner — never a public host, an app host or a primary', async () => {
      await conn.query("INSERT INTO hosts (hostname, role, is_primary) VALUES ('example.test', 'public', 1), ('firm.example-platform.test', 'app', 0)");
      await host('brand-site.test', 'public', 'active', 7, 1);
      await L.ensurePortalHost(conn, H, 7);
      await L.ensurePortalHost(conn, 'portal.example.test', null);
      jest.resetModules();
      const publicHosts = require('../lib/publicHosts');
      publicHosts._test({ db: conn, resetCache: true });
      await publicHosts.prime();
      expect(publicHosts.portalHosts().map((h) => (typeof h === 'string' ? h : h.hostname)).sort()).toEqual(['portal.example.test', H].sort());
      expect([publicHosts.isPortal(H), publicHosts.isPortal('portal.example.test'), publicHosts.isPortal('brand-site.test'), publicHosts.isPortal('firm.example-platform.test')]).toEqual([true, true, false, false]);
      expect(publicHosts.brandOfHost(H)).toBe(7);
      expect(publicHosts.brandOfHost('portal.example.test')).toBeNull();
      expect(publicHosts.brandOf(H)).toBeNull();
      expect(publicHosts.list().sort()).toEqual(['brand-site.test', 'example.test']);
      expect(publicHosts.appHosts()).toEqual(['firm.example-platform.test']);
      expect(publicHosts.primaryFor(7)).toBe('brand-site.test');
      expect(publicHosts.primary()).toBe('example.test');
      publicHosts._test({ db: null, resetCache: true });
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // S5d: a FIRM's public hosts — which row the app redirects to which
  // ───────────────────────────────────────────────────────────────────────────
  describe('a public row\'s primary and whether it redirects: the script\'s reading is the real lib/publicHosts\', row for row', () => {
    const FDS = require('../scripts/frontDoor');
    const judge = async () => {
      jest.resetModules();
      const publicHosts = require('../lib/publicHosts');
      publicHosts._test({ db: conn, resetCache: true });
      // a group with no row marked primary makes the lib say so on the console: expected in two fixtures
      const quiet = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await publicHosts.prime();
        const hosts = await L.readHosts(conn);
        const pub = hosts.filter((h) => h.status === 'active' && L.roleOf(h) === 'public');
        const ours = pub.map((h) => [h.hostname, FDS.groupPrimary(hosts, h), FDS.redirectsToPrimary(hosts, h)]);
        const apps = pub.map((h) => [h.hostname, publicHosts.primaryOfGroup(h.hostname), publicHosts.redirectsToPrimary(h.hostname)]);
        return { ours, apps, n: pub.length };
      } finally { quiet.mockRestore(); publicHosts._test({ db: null, resetCache: true }); }
    };

    test.each([
      ['the firm\'s apex primary and www flagged; a brand with its own pair; rows that are off, app and portal', [
        "('office.firm-site.test', 'app', 1, 1, NULL, 'active')", "('www.firm-site.test', 'public', 0, 1, NULL, 'active')", "('firm-site.test', 'public', 1, 0, NULL, 'active')",
        "('www.brand-site.test', 'public', 0, 1, 7, 'active')", "('brand-site.test', 'public', 1, 0, 7, 'active')", "('old.firm-site.test', 'public', 1, 1, NULL, 'off')", "('portal.firm-site.test', 'portal', 1, 1, NULL, 'active')",
      ], [['www.firm-site.test', 'firm-site.test', true], ['firm-site.test', 'firm-site.test', false], ['www.brand-site.test', 'brand-site.test', true], ['brand-site.test', 'brand-site.test', false]]],
      ['no row is marked primary: the lowest id leads its group, and the flag on that row redirects nothing', [
        "('www.firm-site.test', 'public', 0, 1, NULL, 'active')", "('firm-site.test', 'public', 0, 1, NULL, 'active')", "('b.brand-site.test', 'public', 0, 1, 7, 'active')", "('a.brand-site.test', 'public', 0, 1, 7, 'active')",
      ], [['www.firm-site.test', 'www.firm-site.test', false], ['firm-site.test', 'www.firm-site.test', true], ['b.brand-site.test', 'b.brand-site.test', false], ['a.brand-site.test', 'b.brand-site.test', true]]],
      ['the flagged row is alone in its group: the firm\'s primary is off, a brand has one host', [
        "('firm-site.test', 'public', 1, 0, NULL, 'off')", "('www.firm-site.test', 'public', 0, 1, NULL, 'active')", "('brand-site.test', 'public', 0, 1, 7, 'active')",
      ], [['www.firm-site.test', 'www.firm-site.test', false], ['brand-site.test', 'brand-site.test', false]]],
      ['the flag off everywhere: nothing redirects; a firm with only a brand\'s primary beside it leads itself', [
        "('brand-site.test', 'public', 1, 0, 7, 'active')", "('firm-site.test', 'public', 0, 0, NULL, 'active')", "('www.firm-site.test', 'public', 0, 0, NULL, 'active')",
      ], [['brand-site.test', 'brand-site.test', false], ['firm-site.test', 'firm-site.test', false], ['www.firm-site.test', 'firm-site.test', false]]],
      ['a later row marked primary outranks an earlier one', [
        "('www.firm-site.test', 'public', 0, 1, NULL, 'active')", "('go.firm-site.test', 'public', 0, 1, NULL, 'active')", "('firm-site.test', 'public', 1, 1, NULL, 'active')",
      ], [['www.firm-site.test', 'firm-site.test', true], ['go.firm-site.test', 'firm-site.test', true], ['firm-site.test', 'firm-site.test', false]]],
    ])('%s', async (_n, values, want) => {
      await conn.query(`INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary, brand_id, status) VALUES ${values.join(', ')}`);
      const { ours, apps, n } = await judge();
      expect(n).toBe(want.length);
      const byName = (a, b) => (a[0] < b[0] ? -1 : 1);
      expect([...apps].sort(byName)).toEqual([...want].sort(byName));          // the fixture says what the APP does…
      expect([...ours].sort(byName)).toEqual([...apps].sort(byName));          // …and the script reads the same rows the same way
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // The stages, through main(), on the real connection
  // ───────────────────────────────────────────────────────────────────────────
  describe('the secret and rotate stages (main)', () => {
    function configFile(extra = 'FRONT_DOOR_APP_ZONE=example-platform.test\n') {
      const f = path.join(makeTmpDir('yc-fd-twin-'), 'front-door.env');
      fs.writeFileSync(f, `CLOUDFLARE_ACCOUNT_ID=${ACCOUNT}\nFRONT_DOOR_OTHER_ACCOUNT_ID=${OTHER}\nWRANGLER_VERSION=4.168.0\n${extra}`);
      return f;
    }

    /**
     * wrangler + gcloud as the real ones were seen to behave: `secret list`
     * prints JSON names or "not found"; `secret put` reads the value from
     * stdin and prints "Success! Uploaded secret <name>".
     */
    function world({ deployed = true, secrets = {}, putFails = () => false, gcloud = 'ok', onPut, serviceEnv = [], git = {}, zoneOwner = ACCOUNT } = {}) {
      const w = { secrets: { ...secrets }, deployed, calls: [], puts: [], sleeps: [], requests: [] };
      w.run = async (cmd, args, opts = {}) => {
        const line = [cmd, ...args].join(' ');
        w.calls.push({ cmd, args, line, input: opts.input, env: opts.env });
        const done = (a) => {
          const r = { code: 0, signal: null, timedOut: false, stdout: '', stderr: '', ms: 1, ...a };
          if (opts.onChunk && r.stdout) opts.onChunk('stdout', Buffer.from(r.stdout));
          return r;
        };
        if (cmd === 'git') {
          if (/ rev-parse --short HEAD$/.test(line)) return done({ stdout: 'abc1234\n' });
          if (/ status --porcelain /.test(line)) return done({ stdout: git.dirty ? ' M scripts/frontDoor.js\n' : '' });
          if (/ fetch --quiet origin main$/.test(line)) return done({});
          if (/ merge-base --is-ancestor HEAD refs\/remotes\/origin\/main$/.test(line)) return done({ code: git.unlanded ? 1 : 0 });
        }
        if (/wrangler@4\.168\.0 --config \S+wrangler\.toml --version$/.test(line)) return done({ stdout: 'wrangler 4.168.0\n' });
        if (/whoami --json$/.test(line)) return done({ stdout: JSON.stringify({ loggedIn: true, authType: 'OAuth Token', accounts: [{ id: ACCOUNT }, { id: OTHER }] }) });
        if (/auth token --json$/.test(line)) return done({ stdout: JSON.stringify({ type: 'oauth', token: TOKEN }) });
        if (/secret list --format json$/.test(line)) {
          if (!w.deployed) return done({ code: 1, stderr: 'ERROR Worker "yc-front-door" not found.\n' });
          return done({ stdout: JSON.stringify(Object.keys(w.secrets).map((name) => ({ name, type: 'secret_text' }))) });
        }
        if (/secret put (\S+)$/.test(line)) {
          const name = args[args.length - 1];
          const n = w.puts.length;
          if (onPut) await onPut(name, opts.input, n);
          w.puts.push({ name, value: opts.input, ok: !putFails(name, n) });
          if (putFails(name, n)) return done({ code: 1, stderr: 'A request to the Cloudflare API failed. [code: 10013]\n' });
          w.secrets[name] = opts.input;
          return done({ stdout: `Creating the secret for the Worker "yc-front-door"\nSuccess! Uploaded secret ${name}\n` });
        }
        if (cmd === 'gcloud' && /run services describe svpcac/.test(line)) {
          if (gcloud !== 'ok') return done({ code: 1, stderr: 'ERROR: (gcloud.run.services.describe) You do not currently have an active account selected.\n' });
          return done({ stdout: JSON.stringify({ status: { url: ORIGIN }, metadata: { annotations: { 'run.googleapis.com/urls': JSON.stringify([ORIGIN, 'https://svc-123456789012.us-east1.run.app']) } }, spec: { template: { spec: { containers: [{ env: serviceEnv }] } } } }) });
        }
        throw new Error('world: no rule for ' + line);
      };
      w.request = async (url) => {
        w.requests.push(url);
        if (url === ORIGIN + '/api/version') return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ commit: 'c'.repeat(40) })) };
        // the account guard: Cloudflare lists a zone only to the account that owns it
        if (url === `https://api.cloudflare.com/client/v4/zones?name=${ZONE}&account.id=${ACCOUNT}`) {
          return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ success: true, result: zoneOwner === ACCOUNT ? [{ id: '0f'.repeat(16), name: ZONE, account: { id: ACCOUNT } }] : [] })) };
        }
        unstubbed.push('request ' + url);
        throw new Error('world: unexpected request ' + url);
      };
      w.sleep = async (ms) => { w.sleeps.push(ms); };
      return w;
    }

    async function run(argv, w, c = conn) {
      const lines = [];
      const r = await FD.main([...argv, '--config', configFile()], { write: (s) => lines.push(s), env: {}, runChild: w.run, request: w.request, sleep: w.sleep, connect: async () => (w.wrapConn ? w.wrapConn(c) : c) });
      const text = lines.join('\n');
      const verdicts = lines.filter((l) => /^(GO|NO-GO) — /.test(l));
      expect(verdicts).toHaveLength(1);                                  // exactly one, and last, on every path
      expect(lines[lines.length - 1]).toBe(verdicts[0]);
      // released for the next call: main() does not close a connection it was handed
      await c.query('SELECT RELEASE_ALL_LOCKS()');
      return { ...r, text, verdict: verdicts[0] };
    }
    const neverPrinted = (r, ...values) => { for (const v of values) expect(r.text).not.toContain(v); };

    test('secret without --apply: says what it would do; writes nothing, sends nothing', async () => {
      const w = world();
      const r = await run(['secret'], w);
      expect(r.ok).toBe(true);
      expect(r.verdict).toMatch(/nothing written.*put ORIGIN_URL on the Worker; store a new secret.*wait 75 s.*Next: node scripts\/frontDoor\.js secret --apply/);
      expect(w.puts).toHaveLength(0);
      expect(await both()).toEqual({ cur: null, prev: null });
    });

    test('secret --apply, first time: ORIGIN_URL, then the row, then the WAIT, then the Worker — in that order', async () => {
      const order = [];
      const w = world({ onPut: async (name) => { order.push(`put ${name} (row ${(await both()).cur ? 'set' : 'empty'})`); } });
      const realSleep = w.sleep;
      w.sleep = async (ms) => { order.push(`sleep ${ms}`); return realSleep(ms); };
      const r = await run(['secret', '--apply'], w);
      expect(r.ok).toBe(true);
      const { cur, prev } = await both();
      expect(cur).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(prev).toBe(null);
      expect(order[0]).toBe('put ORIGIN_URL (row empty)');
      expect(order[1]).toMatch(/^sleep 7[0-5]000$/);                       // one settings TTL + margin, minus what already passed
      expect(order[2]).toBe('put FRONT_DOOR_SECRET (row set)');
      expect(order).toHaveLength(3);
      expect(w.secrets).toEqual({ ORIGIN_URL: ORIGIN, FRONT_DOOR_SECRET: cur });
      expect(r.verdict).toMatch(/^GO — a new secret is in the row and on the Worker\. The Worker lists FRONT_DOOR_SECRET and ORIGIN_URL\./);
      neverPrinted(r, cur, ORIGIN, 'run.app', ACCOUNT);
    });

    test('the secret travels on STDIN only: never in an argument, never in the child\'s environment, no newline added', async () => {
      const w = world();
      await run(['secret', '--apply'], w);
      const { cur } = await both();
      const put = w.calls.find((c) => /secret put FRONT_DOOR_SECRET$/.test(c.line));
      expect(put.input).toBe(cur);
      expect(put.args.slice(4)).toEqual(['secret', 'put', 'FRONT_DOOR_SECRET']);
      for (const c of w.calls) {
        expect(c.line).not.toContain(cur);
        expect(c.line).not.toContain(ORIGIN);
        expect(JSON.stringify(c.env || {})).not.toContain(cur);
      }
    });

    test('secret --apply again: no second secret; the stored one is put once more; ORIGIN_URL is left alone; no wait once the TTL has passed', async () => {
      const w = world();
      await run(['secret', '--apply'], w);
      const first = (await both()).cur;
      await age();
      w.puts.length = 0; w.sleeps.length = 0;
      const r = await run(['secret', '--apply'], w);
      expect(r.ok).toBe(true);
      expect(await both()).toEqual({ cur: first, prev: null });
      expect(w.puts).toEqual([{ name: 'FRONT_DOOR_SECRET', value: first, ok: true }]);
      expect(w.sleeps).toEqual([]);
      expect(r.verdict).toMatch(/no new one was made/);
    });

    test('the Worker does not exist: refused BEFORE anything is written (wrangler would create a draft Worker unasked)', async () => {
      const w = world({ deployed: false });
      const r = await run(['secret', '--apply'], w);
      expect(r.ok).toBe(false);
      expect(r.verdict).toMatch(/not deployed.*deploy --apply first; nothing was written/);
      expect(w.puts).toHaveLength(0);
      expect(await both()).toEqual({ cur: null, prev: null });
    });

    test('gcloud is not logged in and the Worker needs ORIGIN_URL: refused before anything is written', async () => {
      const w = world({ gcloud: 'no' });
      const r = await run(['secret', '--apply'], w);
      expect(r.ok).toBe(false);
      expect(r.verdict).toMatch(/gcloud did not answer.*nothing was written/);
      expect(w.puts).toHaveLength(0);
      expect(await both()).toEqual({ cur: null, prev: null });
    });

    test('gcloud is not needed once the Worker has ORIGIN_URL and a secret is stored', async () => {
      await L.writeSecret(conn, { mode: 'ensure', generate: () => S('A') });
      const w = world({ gcloud: 'no', secrets: { ORIGIN_URL: ORIGIN } });
      const r = await run(['secret', '--apply'], w);
      expect(r.ok).toBe(true);
      expect(w.calls.some((c) => c.cmd === 'gcloud')).toBe(false);
    });

    test('a FIRST secret always asks gcloud: with the Worker holding ORIGIN_URL and gcloud down it is refused, nothing written', async () => {
      const w = world({ gcloud: 'no', secrets: { ORIGIN_URL: ORIGIN } });
      for (const argv of [['secret'], ['secret', '--apply']]) {
        const r = await run(argv, w);
        expect(r.ok).toBe(false);
        expect(r.verdict).toMatch(/a first secret needs gcloud.*FRONT_DOOR_SECRET env var.*nothing was written/);
      }
      expect(w.puts).toHaveLength(0);
      expect(await both()).toEqual({ cur: null, prev: null });
    });

    test('the service carries a FRONT_DOOR_SECRET env var and the row is empty: refused — a new row would replace what a Worker may be sending', async () => {
      const envSecret = 'E'.repeat(43);
      for (const secrets of [{}, { ORIGIN_URL: ORIGIN }]) {
        const w = world({ secrets, serviceEnv: [{ name: 'FRONT_DOOR_SECRET', value: envSecret }] });
        for (const argv of [['secret'], ['secret', '--apply']]) {
          const r = await run(argv, w);
          expect(r.ok).toBe(false);
          expect(r.verdict).toMatch(/carries a FRONT_DOOR_SECRET env var.*nothing was written/);
          neverPrinted(r, envSecret);
        }
        expect(w.puts).toHaveLength(0);
        expect(await both()).toEqual({ cur: null, prev: null });
      }
    });

    test('…and one held as a Secret Manager reference (no value in the description) is refused the same', async () => {
      const w = world({ serviceEnv: [{ name: 'FRONT_DOOR_SECRET', valueFrom: { secretKeyRef: { name: 'x', key: 'latest' } } }] });
      const r = await run(['secret', '--apply'], w);
      expect(r.ok).toBe(false);
      expect(r.verdict).toMatch(/carries a FRONT_DOOR_SECRET env var/);
      expect(await both()).toEqual({ cur: null, prev: null });
    });

    test('with a secret STORED the env var is already shadowed by the row: the stage runs', async () => {
      await L.writeSecret(conn, { mode: 'ensure', generate: () => S('A') });
      const w = world({ secrets: { ORIGIN_URL: ORIGIN }, serviceEnv: [{ name: 'FRONT_DOOR_SECRET', value: 'E'.repeat(43) }] });
      const r = await run(['secret', '--apply'], w);
      expect(r.ok).toBe(true);
      expect(w.secrets.FRONT_DOOR_SECRET).toBe(S('A'));
    });

    test.each([
      ['uncommitted changes', { dirty: true }, /uncommitted changes.*nothing was changed/],
      ['a commit that is not on origin/main', { unlanded: true }, /not on origin\/main.*nothing was changed/],
    ])('--apply from %s: refused before the lock, nothing written, nothing sent — secret and rotate alike', async (_n, git, re) => {
      await L.writeSecret(conn, { mode: 'ensure', generate: () => S('A') });
      await age();
      for (const stage of ['secret', 'rotate']) {
        const w = world({ git, secrets: { ORIGIN_URL: ORIGIN } });
        const r = await run([stage, '--apply'], w);
        expect(r.ok).toBe(false);
        expect(r.verdict).toMatch(re);
        expect(w.puts).toHaveLength(0);
        expect(await both()).toEqual({ cur: S('A'), prev: null });
        // the read-only run asks git nothing
        const ro = world({ git, secrets: { ORIGIN_URL: ORIGIN } });
        expect((await run([stage], ro)).ok).toBe(true);
        expect(ro.calls.some((c) => c.cmd === 'git')).toBe(false);
      }
    });

    test('the service URL does not answer as the app: refused, nothing written', async () => {
      const w = world();
      const base = w.request;
      w.request = async (url) => (url === ORIGIN + '/api/version' ? { status: 404, headers: {}, body: Buffer.from('nope') } : base(url));
      const r = await run(['secret', '--apply'], w);
      expect(r.ok).toBe(false);
      expect(r.verdict).toMatch(/does not answer as the app.*nothing was written/);
      expect(await both()).toEqual({ cur: null, prev: null });
      neverPrinted(r, ORIGIN, 'run.app');
    });

    test('FAILURE: ORIGIN_URL refused by wrangler — the database is not touched', async () => {
      const w = world({ putFails: (name) => name === 'ORIGIN_URL' });
      const r = await run(['secret', '--apply'], w);
      expect(r.ok).toBe(false);
      expect(r.verdict).toMatch(/did not take ORIGIN_URL.*database was not touched/);
      expect(await both()).toEqual({ cur: null, prev: null });
    });

    test('FAILURE: the row written, wrangler refuses the secret — NO-GO names the finish; the re-run finishes with the SAME secret', async () => {
      let failing = true;
      const w = world({ putFails: (name) => failing && name === 'FRONT_DOOR_SECRET' });
      const r = await run(['secret', '--apply'], w);
      expect(r.ok).toBe(false);
      expect(r.verdict).toMatch(/stored in the row but wrangler did not take it.*Finish with: node scripts\/frontDoor\.js secret --apply/);
      const stored = (await both()).cur;
      expect(stored).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(w.secrets.FRONT_DOOR_SECRET).toBeUndefined();
      neverPrinted(r, stored);
      failing = false;
      const again = await run(['secret', '--apply'], w);
      expect(again.ok).toBe(true);
      expect(await both()).toEqual({ cur: stored, prev: null });          // no second secret
      expect(w.secrets.FRONT_DOOR_SECRET).toBe(stored);
    });

    test('FAILURE: wrangler says success but the Worker does not list the secret → NO-GO', async () => {
      const w = world();
      const realRun = w.run;
      w.run = async (cmd, args, opts) => {
        const r = await realRun(cmd, args, opts);
        if (/secret put FRONT_DOOR_SECRET$/.test([cmd, ...args].join(' '))) delete w.secrets.FRONT_DOOR_SECRET;
        return r;
      };
      const r = await run(['secret', '--apply'], w);
      expect(r.ok).toBe(false);
      expect(r.verdict).toMatch(/does not list FRONT_DOOR_SECRET/);
    });

    test('FAILURE: wrangler exits 0 without its success line → treated as not taken', async () => {
      const w = world();
      const realRun = w.run;
      w.run = async (cmd, args, opts) => (/secret put FRONT_DOOR_SECRET$/.test([cmd, ...args].join(' ')) ? { code: 0, signal: null, timedOut: false, stdout: 'Aborting. No secrets added.\n', stderr: '', ms: 1 } : realRun(cmd, args, opts));
      const r = await run(['secret', '--apply'], w);
      expect(r.ok).toBe(false);
      expect(r.verdict).toMatch(/wrangler did not take it/);
    });

    test('FAILURE: wrangler hangs on the secret → killed at the limit, NO-GO, the row stays ahead', async () => {
      const w = world();
      const realRun = w.run;
      w.run = async (cmd, args, opts) => (/secret put FRONT_DOOR_SECRET$/.test([cmd, ...args].join(' ')) ? { code: null, signal: 'SIGKILL', timedOut: true, stdout: '', stderr: '', ms: 120000 } : realRun(cmd, args, opts));
      const r = await run(['secret', '--apply'], w);
      expect(r.ok).toBe(false);
      expect(r.verdict).toMatch(/no answer within 120 s \(killed\).*Finish with/);
      expect((await both()).cur).toMatch(/^[A-Za-z0-9_-]{43}$/);
    });

    test('A SECOND RUN while the first waits: refused at once, writes nothing, sends nothing', async () => {
      const w1 = world();
      const w2 = world({ secrets: { ORIGIN_URL: ORIGIN } });
      let second = null;
      w1.sleep = async () => { second = await run(['secret', '--apply'], w2, other); };       // the first run is in its wait, holding the lock
      const first = await run(['secret', '--apply'], w1);
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(false);
      expect(second.verdict).toMatch(/another run of this stage holds the lock.*nothing was written by this run/);
      expect(w2.puts).toHaveLength(0);
      expect((await both()).cur).toBe(w1.secrets.FRONT_DOOR_SECRET);
    });

    test('the row changes during the wait (a hand edit): nothing is sent', async () => {
      const w = world();
      w.sleep = async () => { await other.query('UPDATE app_settings SET `value` = ? WHERE `key` = ?', [S('H'), L.KEY_CUR]); };
      const r = await run(['secret', '--apply'], w);
      expect(r.ok).toBe(false);
      expect(r.verdict).toMatch(/changed during the wait — nothing was sent/);
      expect(w.puts.filter((p) => p.name === 'FRONT_DOOR_SECRET')).toHaveLength(0);
    });

    test('the lock is lost during the wait (the connection was reset): nothing is sent', async () => {
      const w = world();
      w.sleep = async () => { await conn.query('SELECT RELEASE_ALL_LOCKS()'); };
      const r = await run(['secret', '--apply'], w);
      expect(r.ok).toBe(false);
      expect(r.verdict).toMatch(/lost its lock during the wait — nothing was sent/);
      expect(w.puts.filter((p) => p.name === 'FRONT_DOOR_SECRET')).toHaveLength(0);
    });

    test('a previous slot with an empty current one: refused, nothing sent', async () => {
      await conn.query('INSERT INTO app_settings (`key`, `value`, is_secret) VALUES (?, ?, 1)', [L.KEY_PREV, S('P')]);
      const w = world({ secrets: { ORIGIN_URL: ORIGIN } });
      const r = await run(['secret', '--apply'], w);
      expect(r.ok).toBe(false);
      expect(r.verdict).toMatch(/never leaves/);
      expect(w.puts).toHaveLength(0);
    });

    // ── rotate ──────────────────────────────────────────────────────────────
    const seeded = async () => {
      const w = world();
      await run(['secret', '--apply'], w);
      await age();
      w.puts.length = 0; w.sleeps.length = 0;
      return { w, first: (await both()).cur };
    };

    test('rotate with nothing stored: refused', async () => {
      const w = world({ secrets: { ORIGIN_URL: ORIGIN } });
      const r = await run(['rotate', '--apply'], w);
      expect(r.ok).toBe(false);
      expect(r.verdict).toMatch(/no secret to rotate.*secret --apply/);
    });

    test('rotate --apply: the STORED secret goes to the Worker first, then the row rotates, the wait, then the new one', async () => {
      const { w, first } = await seeded();
      const seen = [];
      const realSleep = w.sleep;
      w.sleep = async (ms) => { seen.push(`sleep ${ms}`); return realSleep(ms); };
      const realRun = w.run;
      w.run = async (cmd, args, opts) => {
        if (/secret put FRONT_DOOR_SECRET$/.test([cmd, ...args].join(' '))) { const b = await both(); seen.push(`put ${opts.input === first ? 'old' : 'new'} (row cur ${b.cur === first ? 'old' : 'new'}, prev ${b.prev === null ? 'empty' : b.prev === first ? 'old' : '?'})`); }
        return realRun(cmd, args, opts);
      };
      const r = await run(['rotate', '--apply'], w);
      expect(r.ok).toBe(true);
      const { cur, prev } = await both();
      expect(prev).toBe(first);
      expect(cur).not.toBe(first);
      expect(seen[0]).toBe('put old (row cur old, prev empty)');
      expect(seen[1]).toBe('sleep 30000');                                 // the Worker version carrying it spreads before the row moves
      expect(seen[2]).toMatch(/^sleep 7[0-5]000$/);
      expect(seen[3]).toBe('put new (row cur new, prev old)');
      expect(seen).toHaveLength(4);
      expect(w.secrets.FRONT_DOOR_SECRET).toBe(cur);
      neverPrinted(r, cur, first, TOKEN);
    });

    test('THE PAUSE: for its whole length the row is NOT rotated — the value the Worker held before the finishing put is still in a slot', async () => {
      const { w, first } = await unfinished();                              // the Worker holds the PREVIOUS slot's value: the repair case
      await age();
      const before = await both();
      const held = w.secrets.FRONT_DOOR_SECRET;
      expect(held).toBe(before.prev);
      const during = [];
      w.sleep = async (ms) => { during.push({ ms, ...(await both()), worker: w.secrets.FRONT_DOOR_SECRET }); };
      const r = await run(['rotate', '--apply'], w);
      expect(r.ok).toBe(true);
      expect(during[0]).toEqual({ ms: 30000, cur: before.cur, prev: held, worker: before.cur });
      expect(r.text).toMatch(/waiting 30 s before the rotation/);
      expect((await both()).prev).toBe(before.cur);                         // and only afterwards did it rotate
      expect(first).toBeDefined();
    });

    test('THE PAUSE is never skipped: a young secret (nothing will rotate) waits it too, and so does a Worker that already held the stored one', async () => {
      const { w } = await seeded();
      await conn.query("UPDATE app_settings SET updated_at = NOW() - INTERVAL 100 SECOND WHERE `key` = 'front_door_secret'");
      w.sleeps.length = 0;
      const r = await run(['rotate', '--apply'], w);
      expect(r.ok).toBe(true);
      expect(r.verdict).toMatch(/no new one was made/);
      expect(w.sleeps).toEqual([30000]);
    });

    test('the row changes DURING THE PAUSE (a hand edit): nothing rotates', async () => {
      const { w, first } = await seeded();
      w.sleep = async (ms) => { if (ms === 30000) await other.query('UPDATE app_settings SET `value` = ? WHERE `key` = ?', [S('H'), L.KEY_CUR]); };
      const r = await run(['rotate', '--apply'], w);
      expect(r.ok).toBe(false);
      expect(r.verdict).toMatch(/front_door_secret changed during the wait — nothing was rotated\..*Finish with: node scripts\/frontDoor\.js secret --apply/);
      expect(await both()).toEqual({ cur: S('H'), prev: null });
      expect(w.puts.map((p) => p.value)).toEqual([first]);
    });

    test('the lock is lost DURING THE PAUSE (the connection was reset): nothing rotates', async () => {
      const { w, first } = await seeded();
      w.sleep = async (ms) => { if (ms === 30000) await conn.query('SELECT RELEASE_ALL_LOCKS()'); };
      const r = await run(['rotate', '--apply'], w);
      expect(r.ok).toBe(false);
      expect(r.verdict).toMatch(/lost its lock during the wait — nothing was rotated/);
      expect(await both()).toEqual({ cur: first, prev: null });
      expect(w.puts).toHaveLength(1);
    });

    test.each([['secret'], ['rotate']])('%s --apply with the account ids swapped in effect (the zone is not this account\'s): refused before the Worker is asked or a row is read', async (stage) => {
      const { w, first } = await seeded();
      const w2 = world({ secrets: { ...w.secrets }, zoneOwner: OTHER });
      const r = await run([stage, '--apply'], w2);
      expect(r.ok).toBe(false);
      expect(r.verdict).toMatch(/is NOT a zone of the configured account .*nothing was changed$/);
      expect(w2.puts).toHaveLength(0);
      expect(w2.calls.some((c) => /secret list|secret put|^git /.test(c.line))).toBe(false);
      expect(await both()).toEqual({ cur: first, prev: null });
    });

    test('FAILURE in rotate: the new secret is refused — the Worker still sends the old one, which is the previous slot; `secret` finishes; no third secret', async () => {
      const { w, first } = await seeded();
      let failing = true;
      const base = w.run;
      let n = 0;
      w.run = async (cmd, args, opts) => {
        if (/secret put FRONT_DOOR_SECRET$/.test([cmd, ...args].join(' '))) { n += 1; if (failing && n === 2) return { code: 1, signal: null, timedOut: false, stdout: '', stderr: 'API failed [code: 10013]\n', ms: 1 }; }
        return base(cmd, args, opts);
      };
      const r = await run(['rotate', '--apply'], w);
      expect(r.ok).toBe(false);
      expect(r.verdict).toMatch(/Finish with: node scripts\/frontDoor\.js secret --apply/);
      const mid = await both();
      expect(mid.prev).toBe(first);
      expect(w.secrets.FRONT_DOOR_SECRET).toBe(first);                    // ∈ { current, previous }: still accepted
      failing = false;
      const fin = await run(['secret', '--apply'], w);
      expect(fin.ok).toBe(true);
      expect(await both()).toEqual(mid);                                    // no third secret
      expect(w.secrets.FRONT_DOOR_SECRET).toBe(mid.cur);
    });

    test('the failed rotate run AGAIN (not `secret`): within ten minutes it finishes the same secret and makes no other', async () => {
      const { w, first } = await seeded();
      let failing = true;
      const base = w.run;
      let n = 0;
      w.run = async (cmd, args, opts) => {
        if (/secret put FRONT_DOOR_SECRET$/.test([cmd, ...args].join(' '))) { n += 1; if (failing && n === 2) return { code: 1, signal: null, timedOut: false, stdout: '', stderr: 'API failed\n', ms: 1 }; }
        return base(cmd, args, opts);
      };
      await run(['rotate', '--apply'], w);
      const mid = await both();
      failing = false;
      const again = await run(['rotate', '--apply'], w);
      expect(again.ok).toBe(true);
      expect(again.verdict).toMatch(/no new one was made/);
      expect(await both()).toEqual(mid);
      expect(mid.prev).toBe(first);
      expect(w.secrets.FRONT_DOOR_SECRET).toBe(mid.cur);
    });

    /**
     * THE HOLE (review of 5b31909): an unfinished rotation — row cur = N,
     * prev = O, the Worker still sending O — run again when N is 599 s old.
     * A run that read "young" BEFORE the lock skipped the finishing put, and
     * the write, reading the age again a moment later, saw 600 and rotated:
     * prev = N, cur = N2, the Worker's O in NEITHER slot. Here the clock
     * crosses 600 s between the stage's first read and its lock (the row is
     * aged on a second session as GET_LOCK goes out).
     */
    const unfinished = async () => {
      const { w, first } = await seeded();
      let failing = true;
      const base = w.run;
      let n = 0;
      w.run = async (cmd, args, opts) => {
        if (/secret put FRONT_DOOR_SECRET$/.test([cmd, ...args].join(' '))) { n += 1; if (failing && n === 2) return { code: 1, signal: null, timedOut: false, stdout: '', stderr: 'API failed\n', ms: 1 }; }
        return base(cmd, args, opts);
      };
      expect((await run(['rotate', '--apply'], w)).ok).toBe(false);
      failing = false;
      const mid = await both();
      expect(mid.prev).toBe(first);
      expect(w.secrets.FRONT_DOOR_SECRET).toBe(first);                    // the Worker still sends O
      w.puts.length = 0;
      return { w, first, mid };
    };
    /** The clock crosses 600 s after the stage's first read: the row is 599 s old until GET_LOCK, 601 s after. */
    const crossing = (w) => {
      let crossed = 0;
      w.wrapConn = (c) => new Proxy(c, { get: (t, k) => (k !== 'query' ? (typeof t[k] === 'function' ? t[k].bind(t) : t[k]) : async (sql, params) => {
        if (/GET_LOCK/.test(sql)) { crossed += 1; await other.query("UPDATE app_settings SET updated_at = NOW() - INTERVAL 601 SECOND WHERE `key` = 'front_door_secret'"); }
        return t.query(sql, params);
      }) });
      return () => crossed;
    };

    test('THE HOLE: the secret turns 600 s old between the first read and the lock — the stored one is put FIRST, and only then does the row rotate', async () => {
      const { w, mid } = await unfinished();
      await conn.query("UPDATE app_settings SET updated_at = NOW() - INTERVAL 599 SECOND WHERE `key` = 'front_door_secret'");
      const violations = [];
      const base = w.run;
      w.run = async (cmd, args, opts) => {
        if (/secret put FRONT_DOOR_SECRET$/.test([cmd, ...args].join(' '))) {
          const b = await both();
          if (![b.cur, b.prev].includes(w.secrets.FRONT_DOOR_SECRET)) violations.push(`the Worker's value was in neither slot before put #${w.puts.length + 1}`);
        }
        return base(cmd, args, opts);
      };
      const crossed = crossing(w);
      const r = await run(['rotate', '--apply'], w);
      expect(crossed()).toBe(1);                                            // the interleaving did happen
      expect(violations).toEqual([]);
      expect(r.ok).toBe(true);
      const end = await both();
      expect(w.puts[0]).toEqual({ name: 'FRONT_DOOR_SECRET', value: mid.cur, ok: true });   // the finish, before anything else
      expect([end.cur, end.prev]).toContain(w.secrets.FRONT_DOOR_SECRET);
      expect(w.secrets.FRONT_DOOR_SECRET).toBe(end.cur);
      // it was old at the write, so it rotated: N moved to the previous slot
      expect(end.prev).toBe(mid.cur);
      expect(end.cur).not.toBe(mid.cur);
    });

    test('THE HOLE, the other way: old at the first read, young at the write (a hand edit touched the row) — the stored one is put, nothing rotates', async () => {
      const { w, mid } = await unfinished();
      await age();
      w.wrapConn = (c) => new Proxy(c, { get: (t, k) => (k !== 'query' ? (typeof t[k] === 'function' ? t[k].bind(t) : t[k]) : async (sql, params) => {
        if (/GET_LOCK/.test(sql)) await other.query("UPDATE app_settings SET updated_at = NOW() - INTERVAL 100 SECOND WHERE `key` = 'front_door_secret'");
        return t.query(sql, params);
      }) });
      const r = await run(['rotate', '--apply'], w);
      expect(r.ok).toBe(true);
      expect(r.verdict).toMatch(/no new one was made/);
      expect(await both()).toEqual(mid);
      expect(w.secrets.FRONT_DOOR_SECRET).toBe(mid.cur);
    });

    test('the row is replaced between the finishing put and the write (another hand): nothing rotates, the NO-GO says so', async () => {
      const { w } = await seeded();
      const base = w.run;
      w.run = async (cmd, args, opts) => {
        const r = await base(cmd, args, opts);
        if (/secret put FRONT_DOOR_SECRET$/.test([cmd, ...args].join(' '))) await other.query('UPDATE app_settings SET `value` = ? WHERE `key` = ?', [S('H'), L.KEY_CUR]);
        return r;
      };
      const r = await run(['rotate', '--apply'], w);
      expect(r.ok).toBe(false);
      expect(r.verdict).toMatch(/front_door_secret changed during the wait — nothing was rotated/);
      expect(await both()).toEqual({ cur: S('H'), prev: null });
      expect(w.puts).toHaveLength(1);
    });

    test('the row is replaced AFTER the pause\'s own re-read, at the write: the write refuses it too', async () => {
      const { w } = await seeded();
      w.wrapConn = (c) => new Proxy(c, { get: (t, k) => (k !== 'query' ? (typeof t[k] === 'function' ? t[k].bind(t) : t[k]) : async (sql, params) => {
        if (sql === 'START TRANSACTION') await other.query('UPDATE app_settings SET `value` = ? WHERE `key` = ?', [S('H'), L.KEY_CUR]);
        return t.query(sql, params);
      }) });
      const r = await run(['rotate', '--apply'], w);
      expect(r.ok).toBe(false);
      expect(r.verdict).toMatch(/not the value this run has just put on the Worker — nothing was rotated/);
      expect(await both()).toEqual({ cur: S('H'), prev: null });
      expect(w.puts).toHaveLength(1);
    });

    test('FAILURE in rotate at the FIRST put (the finish): nothing is rotated', async () => {
      const { w, first } = await seeded();
      const base = w.run;
      w.run = async (cmd, args, opts) => (/secret put FRONT_DOOR_SECRET$/.test([cmd, ...args].join(' ')) ? { code: 1, signal: null, timedOut: false, stdout: '', stderr: 'API failed\n', ms: 1 } : base(cmd, args, opts));
      const r = await run(['rotate', '--apply'], w);
      expect(r.ok).toBe(false);
      expect(await both()).toEqual({ cur: first, prev: null });
    });

    test('INVARIANT: at every put, what the Worker held before it is the current or the previous slot', async () => {
      const { w } = await seeded();
      const violations = [];
      const base = w.run;
      w.run = async (cmd, args, opts) => {
        if (/secret put FRONT_DOOR_SECRET$/.test([cmd, ...args].join(' '))) {
          const b = await both();
          if (![b.cur, b.prev].includes(w.secrets.FRONT_DOOR_SECRET)) violations.push('before put');
          if (![b.cur, b.prev].includes(opts.input)) violations.push('value put');
        }
        return base(cmd, args, opts);
      };
      for (let i = 0; i < 3; i++) { await run(['rotate', '--apply'], w); await age(); }
      const b = await both();
      expect(violations).toEqual([]);
      expect(w.secrets.FRONT_DOOR_SECRET).toBe(b.cur);
    });

    test('INVARIANT over every age at the first read × every age at the write, with the Worker one secret behind: never in neither slot', async () => {
      const ages = [0, 74, 76, 599, 600, 601, 3600];
      let runs = 0;
      for (const atRead of ages) {
        for (const atWrite of ages) {
          await testDb.rebuild(conn);
          const { w } = await unfinished();
          await conn.query('UPDATE app_settings SET updated_at = NOW() - INTERVAL ? SECOND WHERE `key` = ?', [atRead, L.KEY_CUR]);
          const violations = [];
          const base = w.run;
          w.run = async (cmd, args, opts) => {
            const put = /secret put FRONT_DOOR_SECRET$/.test([cmd, ...args].join(' '));
            const r = await base(cmd, args, opts);
            if (put) { const b = await both(); if (![b.cur, b.prev].includes(w.secrets.FRONT_DOOR_SECRET)) violations.push('after a put'); }
            return r;
          };
          w.wrapConn = (c) => new Proxy(c, { get: (t, k) => (k !== 'query' ? (typeof t[k] === 'function' ? t[k].bind(t) : t[k]) : async (sql, params) => {
            const out = await t.query(sql, params);
            // every statement the stage makes is a moment the Worker's value must be in a slot
            if (/app_settings/.test(sql) && !/information_schema/.test(sql)) { const [rows] = await other.query('SELECT `key` AS k, TRIM(`value`) AS v FROM app_settings WHERE `key` IN (?, ?)', [L.KEY_CUR, L.KEY_PREV]); if (!rows.some((x) => x.v === w.secrets.FRONT_DOOR_SECRET)) violations.push('committed state: ' + sql.slice(0, 40)); }
            if (/GET_LOCK/.test(sql)) await other.query('UPDATE app_settings SET updated_at = NOW() - INTERVAL ? SECOND WHERE `key` = ?', [atWrite, L.KEY_CUR]);
            return out;
          }) });
          const r = await run(['rotate', '--apply'], w);
          const b = await both();
          expect({ atRead, atWrite, violations, ok: r.ok }).toEqual({ atRead, atWrite, violations: [], ok: true });
          expect(w.secrets.FRONT_DOOR_SECRET).toBe(b.cur);
          runs += 1;
        }
      }
      expect(runs).toBe(49);
    }, 120000);

    test('rotate without --apply writes nothing and says which of the two it would do', async () => {
      const { w, first } = await seeded();
      let r = await run(['rotate'], w);
      expect(r.verdict).toMatch(/put the stored secret on the Worker \(finishing any earlier run\); wait 30 s; move it to front_door_secret_prev and store a new one; wait 75 s; put the new one/);
      await conn.query("UPDATE app_settings SET updated_at = NOW() WHERE `key` = 'front_door_secret'");
      r = await run(['rotate'], w);
      expect(r.verdict).toMatch(/no new secret — under 600 s old; decided again at the moment of the write/);
      expect(await both()).toEqual({ cur: first, prev: null });
      expect(w.puts).toHaveLength(0);
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  describe('the host stage, as Fred runs it (the CLI, rehearsal mode on the scratch database)', () => {
    function cli(args, zoneLine = 'FRONT_DOOR_APP_ZONE=example-platform.test\n') {
      const f = path.join(makeTmpDir('yc-fd-cli-'), 'front-door.env');
      fs.writeFileSync(f, `CLOUDFLARE_ACCOUNT_ID=${ACCOUNT}\nFRONT_DOOR_OTHER_ACCOUNT_ID=${OTHER}\nWRANGLER_VERSION=4.168.0\n${zoneLine}`);
      // --allow-unlanded: the rehearsal flag — the tree under test is a work in progress (the git check: tests/frontDoorScript.test.js)
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'frontDoor.js'), ...args, ...(args.includes('--apply') ? ['--allow-unlanded'] : []), '--config', f], {
        cwd: ROOT, encoding: 'utf8', timeout: 30000,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, FRONT_DOOR_STUB: '1', FRONT_DOOR_TEST_DB_URL: URL_, CLOUDFLARE_API_BASE_URL: 'http://127.0.0.1:9/client/v4' },
      });
      const lines = String(r.stdout || '').trim().split('\n');
      return { code: r.status, out: String(r.stdout || ''), last: lines[lines.length - 1], verdicts: lines.filter((l) => /^(GO|NO-GO) — /.test(l)) };
    }
    const count = async () => Number((await conn.query('SELECT COUNT(*) AS n FROM hosts'))[0][0].n);

    test('check → apply → apply again: one row, exit codes 0, one verdict line each', async () => {
      let r = cli(['host', '--host', 'firm.example-platform.test']);
      expect([r.code, r.verdicts.length]).toEqual([0, 1]);
      expect(r.last).toMatch(/^GO — CHECK passed, nothing written\./);
      expect(await count()).toBe(0);
      r = cli(['host', '--apply', '--host', 'firm.example-platform.test']);
      expect([r.code, r.verdicts.length]).toEqual([0, 1]);
      expect(r.last).toMatch(/^GO — firm\.example-platform\.test is an app host \(id \d+\)\. .*within 60 s/);
      expect(await count()).toBe(1);
      r = cli(['host', '--apply', '--host', 'firm.example-platform.test']);
      expect(r.code).toBe(0);
      expect(r.last).toMatch(/already.*nothing was written/);
      expect(await count()).toBe(1);
    }, 120000);

    test.each([
      ['a name outside the platform domain', ['host', '--apply', '--host', 'app.elsewhere.test'], undefined, /not under the platform domain example-platform\.test/],
      ['the platform domain itself', ['host', '--apply', '--host', 'example-platform.test'], undefined, /not under the platform domain/],
      ['a look-alike suffix', ['host', '--apply', '--host', 'firm.evilexample-platform.test'], undefined, /not under the platform domain/],
      ['no platform domain configured', ['host', '--apply', '--host', 'firm.example-platform.test'], '', /FRONT_DOOR_APP_ZONE is not in/],
      ['capitals', ['host', '--apply', '--host', 'Firm.example-platform.test'], undefined, /lower-case DNS/],
    ])('refused, exit 1, nothing written: %s', async (_n, args, zoneLine, re) => {
      const r = cli(args, zoneLine);
      expect(r.code).toBe(1);
      expect(r.verdicts).toHaveLength(1);
      expect(r.last).toMatch(/^NO-GO — /);
      expect(r.last).toMatch(re);
      expect(await count()).toBe(0);
    }, 60000);

    test('--allow-other-zone lets a firm\'s own domain in', async () => {
      const r = cli(['host', '--apply', '--host', 'app.elsewhere.test', '--allow-other-zone']);
      expect(r.code).toBe(0);
      expect(await count()).toBe(1);
    }, 60000);

    // ── the tenant registry (the rehearsal looks for lib TEST_REGISTRY, never the real one) ──
    describe('with a tenant registry on the server', () => {
      const REG = L.TEST_REGISTRY;
      const A = 'firm.example-platform.test';
      const regOf = async (h) => (await conn.query(`SELECT tenant_id, role, kind, status FROM \`${REG}\`.tenant_hosts WHERE hostname = ?`, [h]))[0][0] || null;
      const hold = (hostname, tenantId, role = 'app') => conn.query(`INSERT INTO \`${REG}\`.tenant_hosts (hostname, tenant_id, role, kind, status) VALUES (?, ?, ?, 'platform', 'active')`, [hostname, tenantId, role]);
      beforeEach(async () => {
        await testDb.rebuildRegistry(conn, [{ id: 1, slug: 'firm-one', dbName: L.TEST_DB }, { id: 2, slug: 'firm-two', dbName: 'firm_two_db' }]);
        await conn.query("INSERT INTO brands (id, slug, name, active) VALUES (7, 'b7', 'Brand Seven', 1)");
      });

      test.each([
        ['an app host', [], A, { tenant_id: 1, role: 'app', kind: 'platform', status: 'active' }],
        ['a brand\'s public host', ['--public', '--brand', '7', '--allow-other-zone'], 'brand-site.test', { tenant_id: 1, role: 'public', kind: 'custom', status: 'active' }],
        ['the firm\'s portal host', ['--portal'], 'portal.example-platform.test', { tenant_id: 1, role: 'portal', kind: 'platform', status: 'active' }],
      ])('%s: the read-only run names the tenant and what --apply writes there; --apply writes both rows; again writes neither', async (_n, flags, name, want) => {
        let r = cli(['host', ...flags, '--host', name]);
        expect([r.code, r.verdicts.length]).toEqual([0, 1]);
        expect(r.out).toMatch(/· the tenant registry yc_frontdoor_test_registry: this database is tenant 1 \(firm-one, active\)/);
        expect(r.out).toContain(`· registry: --apply also writes ${name} as tenant 1's (${want.role}, ${want.kind}, active) — the name is free there`);
        expect([await count(), await regOf(name)]).toEqual([0, null]);
        r = cli(['host', ...flags, '--apply', '--host', name]);
        expect([r.code, r.verdicts.length]).toEqual([0, 1]);
        expect(r.out).toContain(`✓ registry: ${name} written as tenant 1's (active)`);
        expect([await count(), await regOf(name)]).toEqual([1, want]);
        r = cli(['host', ...flags, '--apply', '--host', name]);
        expect(r.code).toBe(0);
        expect(r.out).toContain(`✓ registry: ${name} is tenant 1's there already (active)`);
        expect([await count(), await regOf(name)]).toEqual([1, want]);
        r = cli(['host', ...flags, '--host', name]);
        expect(r.out).toContain(`· registry: ${name} is tenant 1's there already (${want.role}, active)`);
      }, 120000);

      test.each([
        ['an app host', []],
        ['a brand\'s public host', ['--public', '--brand', '7']],
        ['the firm\'s portal host', ['--portal']],
      ])('%s whose name ANOTHER tenant holds: NO-GO and exit 1, read-only and with --apply alike, and no hosts row', async (_n, flags) => {
        await hold(A, 2);
        for (const apply of [[], ['--apply']]) {
          const r = cli(['host', ...flags, ...apply, '--host', A]);
          expect([r.code, r.verdicts.length]).toEqual([1, 1]);
          expect(r.last).toMatch(/^NO-GO — firm\.example-platform\.test belongs to ANOTHER tenant in the tenant registry \(yc_frontdoor_test_registry\.tenant_hosts: tenant 2, status 'active'; this database is tenant 1\)/);
          expect(await count()).toBe(0);
        }
        expect((await regOf(A)).tenant_id).toBe(2);
      }, 120000);

      test('a registry that does not know this database: NO-GO before anything is written', async () => {
        await testDb.rebuildRegistry(conn, [{ id: 2, slug: 'firm-two', dbName: 'firm_two_db' }]);
        const r = cli(['host', '--apply', '--host', A]);
        expect(r.code).toBe(1);
        expect(r.last).toMatch(/^NO-GO — the tenant registry yc_frontdoor_test_registry names no tenant for the database this run is connected to/);
        expect(await count()).toBe(0);
      }, 60000);
    });

    // ── host --public --brand: a brand's public host ───────────────────────────
    describe('--public --brand', () => {
      const P = 'brand-site.test';
      const pub = (extra = [], brandId = '7', host = P) => cli(['host', '--public', '--brand', brandId, ...extra, '--host', host, '--allow-other-zone']);
      const all = async () => (await conn.query('SELECT hostname, role, is_primary, redirect_to_primary, brand_id, status FROM hosts ORDER BY id'))[0];
      beforeEach(async () => {
        await conn.query("INSERT INTO brands (id, slug, name, active) VALUES (7, 'seven', 'Brand Seven', 1), (8, 'eight', 'Brand Eight', 0)");
      });

      test('check → apply → check → apply again: the read-only run says exactly what --apply inserts; one row; one verdict line each', async () => {
        let r = pub();
        expect([r.code, r.verdicts.length]).toEqual([0, 1]);
        expect(r.last).toBe("GO — CHECK passed, nothing written. --apply will insert brand-site.test as role 'public', active, brand 7 (Brand Seven), primary (the brand has no other active public host), no redirect. Next: node scripts/frontDoor.js host --public --brand 7 --apply --host brand-site.test --allow-other-zone");
        expect(await count()).toBe(0);
        r = pub(['--apply']);
        expect([r.code, r.verdicts.length]).toEqual([0, 1]);
        expect(r.last).toMatch(/^GO — brand-site\.test is a public host of brand 7 \(Brand Seven\) \(id \d+\), and its primary: the brand's client links are minted on it unless brands\.public_url names another base\. .*within 60 s.* Next: Fred: runbook, "A brand's public host on someone else's site" \(the Cache Rule, then the path routes\), then node scripts\/frontDoor\.js check --host brand-site\.test$/);
        expect(r.last).not.toMatch(/steps 6 and 7/);
        expect(await all()).toEqual([{ hostname: P, role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: 7, status: 'active' }]);
        r = pub();
        expect(r.code).toBe(0);
        expect(r.last).toMatch(/^GO — CHECK passed: brand-site\.test is an active public host of brand 7 \(Brand Seven\) already \(id \d+\); nothing left to write\. Next: Fred: runbook, "A brand's public host/);
        r = pub(['--apply']);
        expect(r.code).toBe(0);
        expect(r.last).toMatch(/already \(id \d+\); nothing was written\. Next: Fred: runbook, "A brand's public host/);
        expect(await count()).toBe(1);
      }, 120000);

      test('a second host of the brand: the read-only run says NOT primary, and --apply inserts it so', async () => {
        await conn.query("INSERT INTO hosts (hostname, role, status, brand_id, is_primary) VALUES ('old.brand-site.test', 'public', 'active', 7, 1)");
        let r = pub();
        expect(r.code).toBe(0);
        expect(r.last).toMatch(/will insert brand-site\.test as role 'public', active, brand 7 \(Brand Seven\), not primary \(the brand has an active public host already\), no redirect\./);
        expect(await count()).toBe(1);
        r = pub(['--apply']);
        expect(r.code).toBe(0);
        expect(r.last).toMatch(/^GO — brand-site\.test is a public host of brand 7 \(Brand Seven\) \(id \d+\)\. Every instance/);
        expect(r.out).toMatch(/✓ inserted brand-site\.test as a public host of brand 7 \(Brand Seven\), not primary/);
        expect((await all()).map((x) => `${x.hostname}:${x.is_primary}`)).toEqual(['old.brand-site.test:1', 'brand-site.test:0']);
      }, 120000);

      test.each([
        ['a brand that does not exist', null, '99', /there is no brand 99 in the brands table/],
        ['a retired brand', null, '8', /brand 8 \(Brand Eight\) is not active/],
        ['the name is an app row', "('brand-site.test', 'app', 'active', NULL)", '7', /already a hosts row with role 'app'/],
        ['the name is the firm\'s public row', "('brand-site.test', 'public', 'active', NULL)", '7', /is a public row of the firm/],
        ['the name is another brand\'s public row', "('brand-site.test', 'public', 'active', 9)", '7', /is a public row of brand 9 .*not of brand 7/],
        ['the name is this brand\'s row, switched off', "('brand-site.test', 'public', 'off', 7)", '7', /with status 'off'/],
      ])('refused the SAME way read-only and with --apply, exit 1, nothing written: %s', async (_n, existing, brandId, re) => {
        if (existing) await conn.query(`INSERT INTO hosts (hostname, role, status, brand_id) VALUES ${existing}`);
        const before = await all();
        const said = [];
        for (const extra of [[], ['--apply']]) {
          const r = pub(extra, brandId);
          expect([r.code, r.verdicts.length]).toEqual([1, 1]);
          expect(r.last).toMatch(/^NO-GO — /);
          expect(r.last).toMatch(re);
          expect(r.last).toMatch(/nothing was written$/);
          said.push(r.last);
          expect(await all()).toEqual(before);
        }
        expect(said[0]).toBe(said[1]);
      }, 120000);

      test('no brands table: NO-GO read-only and with --apply', async () => {
        await conn.query('DROP TABLE brands');
        for (const extra of [[], ['--apply']]) {
          const r = pub(extra);
          expect(r.code).toBe(1);
          expect(r.last).toMatch(/^NO-GO — there is no brands table/);
        }
        expect(await count()).toBe(0);
      }, 60000);

      test('the platform-zone rule and the arguments, as the CLI: no --allow-other-zone, no --brand, --brand alone — each exit 1, nothing written', async () => {
        for (const [args, re] of [
          [['host', '--public', '--brand', '7', '--apply', '--host', P], /not under the platform domain example-platform\.test/],
          [['host', '--public', '--apply', '--host', P, '--allow-other-zone'], /needs --brand <id>.*crossover/],
          [['host', '--brand', '7', '--apply', '--host', P, '--allow-other-zone'], /--brand goes with --public/],
        ]) {
          const r = cli(args);
          expect([r.code, r.verdicts.length]).toEqual([1, 1]);
          expect(r.last).toMatch(re);
        }
        expect(await count()).toBe(0);
      }, 60000);

      test('the app variant is what it was beside a brand\'s host: its read-only line and its refusal of a public name', async () => {
        pub(['--apply']);
        let r = cli(['host', '--host', 'firm.example-platform.test']);
        expect(r.last).toBe("GO — CHECK passed, nothing written. --apply will insert firm.example-platform.test as role 'app', active, the firm's, not primary. Next: node scripts/frontDoor.js host --apply --host firm.example-platform.test");
        r = cli(['host', '--host', P, '--allow-other-zone']);
        expect(r.code).toBe(1);
        expect(r.last).toMatch(/role 'public', status 'active', brand 7\) that this stage will not change\.$/);
      }, 60000);
    });

    // ── host --portal [--brand]: a client-portal host ──────────────────────────
    describe('--portal', () => {
      const P = 'portal.brand-site.test';
      const F = 'portal.example-platform.test';
      const por = (extra = [], brandId = '7', host = P) => cli(['host', '--portal', ...(brandId ? ['--brand', brandId] : []), ...extra, '--host', host, '--allow-other-zone']);
      const all = async () => (await conn.query('SELECT hostname, role, is_primary, redirect_to_primary, brand_id, status FROM hosts ORDER BY id'))[0];
      // a host outside the platform domain may be in a zone the platform's account does not hold: its Next also names the third way
      const ROUTED = (h) => `Next: Fred: runbook, "A portal host" (the Cache Rule, then the Custom Domain or the route ${h}/*), then node scripts/frontDoor.js check --host ${h}`;
      const NEXT = (h) => (h.endsWith('.example-platform.test') ? ROUTED(h) : `${ROUTED(h)} — or, when the zone of ${h} is not in the platform's Cloudflare account: node scripts/frontDoor.js hostname add --host ${h} --adopt ((c), the third way; no Cache Rule of its own)`);
      beforeEach(async () => {
        await conn.query("INSERT INTO brands (id, slug, name, active) VALUES (7, 'seven', 'Brand Seven', 1), (8, 'eight', 'Brand Eight', 0)");
      });

      test('a brand\'s portal — check → apply → check → apply again: the read-only run says exactly what --apply inserts and what to look at first; one row; one verdict line each', async () => {
        let r = por();
        expect([r.code, r.verdicts.length]).toEqual([0, 1]);
        expect(r.last).toBe("GO — CHECK passed, nothing written. --apply will insert portal.brand-site.test as role 'portal', active, brand 7 (Brand Seven), not primary, no redirect. Next: node scripts/frontDoor.js host --portal --brand 7 --apply --host portal.brand-site.test --allow-other-zone");
        expect(r.out).toMatch(/^ {2}! before the row: a portal host answers 404 to every path that is not the portal's — look at the portal cards' links and the portal logo \/ favicon \/ logo-link settings first \(runbook, "A portal host", "Before the row"\)$/m);
        expect(await count()).toBe(0);
        r = por(['--apply']);
        expect([r.code, r.verdicts.length]).toEqual([0, 1]);
        expect(r.last).toMatch(new RegExp(`^GO — portal\\.brand-site\\.test is a portal host of brand 7 \\(Brand Seven\\) \\(id \\d+\\): the app serves the client portal there and nothing else\\. Every instance reads the host list again within 60 s — wait a minute before routing\\. ${NEXT(P).replace(/[.*+?()[\]/]/g, '\\$&')}$`));
        expect(r.out).toMatch(/✓ inserted portal\.brand-site\.test as a portal host of brand 7 \(Brand Seven\) \(id \d+\)/);
        expect(r.out).not.toMatch(/before the row/);
        expect(await all()).toEqual([{ hostname: P, role: 'portal', is_primary: 0, redirect_to_primary: 0, brand_id: 7, status: 'active' }]);
        r = por();
        expect(r.code).toBe(0);
        expect(r.last).toMatch(/^GO — CHECK passed: portal\.brand-site\.test is an active portal host of brand 7 \(Brand Seven\) already \(id \d+\); nothing left to write\. Next: Fred: runbook, "A portal host"/);
        expect(r.out).not.toMatch(/before the row/);
        r = por(['--apply']);
        expect(r.code).toBe(0);
        expect(r.last).toMatch(/is an active portal host of brand 7 \(Brand Seven\) already \(id \d+\); nothing was written\. Next: Fred: runbook, "A portal host"/);
        expect(r.last.endsWith(NEXT(P))).toBe(true);
        expect(await count()).toBe(1);
      }, 120000);

      test('a portal row that is ATTACHED already (it holds a custom hostname id): run again, the Next is hostname status — never the Cache Rule, a Custom Domain or a route', async () => {
        expect(por(['--apply']).code).toBe(0);
        const [u] = await conn.query('UPDATE hosts SET cf_custom_hostname_id = ?, cf_adopted_at = UTC_TIMESTAMP() WHERE hostname = ?', ['0d89c70d-ad9f-4843-b99f-6cc0252067e9', P]);
        expect(u.affectedRows).toBe(1);
        const STATUS = `Next: node scripts/frontDoor.js hostname status --host ${P} (the row is attached as a custom hostname: no Cache Rule, Custom Domain or route of its own), then node scripts/frontDoor.js check --host ${P}`;
        for (const extra of [[], ['--apply']]) {
          const r = por(extra);
          expect([r.code, r.verdicts.length]).toEqual([0, 1]);
          expect(r.last).toMatch(/^GO — (CHECK passed: )?portal\.brand-site\.test is an active portal host of brand 7 \(Brand Seven\) already \(id \d+\); nothing (left to write|was written)\. Next: /);
          expect(r.last.endsWith(STATUS)).toBe(true);
          expect(r.last).not.toMatch(/the Cache Rule, then|hostname add --host/);
        }
        expect(await count()).toBe(1);
      }, 120000);

      test('the firm\'s own portal (no --brand), under the platform domain without --allow-other-zone: the row has no brand, and no brands table is needed', async () => {
        await conn.query('DROP TABLE brands');
        let r = cli(['host', '--portal', '--host', F]);
        expect([r.code, r.verdicts.length]).toEqual([0, 1]);
        expect(r.last).toBe("GO — CHECK passed, nothing written. --apply will insert portal.example-platform.test as role 'portal', active, the firm's (no brand), not primary, no redirect. Next: node scripts/frontDoor.js host --portal --apply --host portal.example-platform.test");
        expect(await count()).toBe(0);
        r = cli(['host', '--portal', '--apply', '--host', F]);
        expect([r.code, r.verdicts.length]).toEqual([0, 1]);
        expect(r.last).toMatch(/^GO — portal\.example-platform\.test is a portal host of the firm \(no brand\) \(id \d+\): the app serves the client portal there and nothing else\./);
        expect(r.last.endsWith(NEXT(F))).toBe(true);
        expect(await all()).toEqual([{ hostname: F, role: 'portal', is_primary: 0, redirect_to_primary: 0, brand_id: null, status: 'active' }]);
        r = cli(['host', '--portal', '--apply', '--host', F]);
        expect(r.last).toMatch(/is an active portal host of the firm \(no brand\) already \(id \d+\); nothing was written\./);
        expect(await count()).toBe(1);
      }, 120000);

      test.each([
        ['a brand that does not exist', null, '99', /there is no brand 99 in the brands table/],
        ['a retired brand', null, '8', /brand 8 \(Brand Eight\) is not active/],
        ['the name is an app row', "('portal.brand-site.test', 'app', 'active', NULL)", '7', /already a hosts row with role 'app' \(id \d+\) — a host has one role/],
        ['the name is the brand\'s public row', "('portal.brand-site.test', 'public', 'active', 7)", '7', /already a hosts row with role 'public'/],
        ['the name is another brand\'s portal', "('portal.brand-site.test', 'portal', 'active', 9)", '7', /is a portal row of brand 9 \(id \d+\), not of brand 7/],
        ['the name is the firm\'s portal, asked for a brand', "('portal.brand-site.test', 'portal', 'active', NULL)", '7', /is a portal row of the firm \(no brand\) \(id \d+\), not of brand 7/],
        ['the name is a brand\'s portal, asked for the firm', "('portal.brand-site.test', 'portal', 'active', 7)", null, /is a portal row of brand 7 \(id \d+\), not of the firm \(no brand\)/],
        ['the name is this brand\'s portal, switched off', "('portal.brand-site.test', 'portal', 'off', 7)", '7', /with status 'off'/],
      ])('refused the SAME way read-only and with --apply, exit 1, nothing written: %s', async (_n, existing, brandId, re) => {
        if (existing) await conn.query(`INSERT INTO hosts (hostname, role, status, brand_id) VALUES ${existing}`);
        const before = await all();
        const said = [];
        for (const extra of [[], ['--apply']]) {
          const r = por(extra, brandId);
          expect([r.code, r.verdicts.length]).toEqual([1, 1]);
          expect(r.last).toMatch(/^NO-GO — /);
          expect(r.last).toMatch(re);
          expect(r.last).toMatch(/nothing was written$/);
          said.push(r.last);
          expect(await all()).toEqual(before);
        }
        expect(said[0]).toBe(said[1]);
      }, 120000);

      test('no brands table with --brand: NO-GO read-only and with --apply', async () => {
        await conn.query('DROP TABLE brands');
        for (const extra of [[], ['--apply']]) {
          const r = por(extra);
          expect(r.code).toBe(1);
          expect(r.last).toMatch(/^NO-GO — there is no brands table/);
        }
        expect(await count()).toBe(0);
      }, 60000);

      test('the platform-zone rule and the arguments, as the CLI: no --allow-other-zone, --portal with --public, a bad --brand — each exit 1, nothing written', async () => {
        for (const [args, re] of [
          [['host', '--portal', '--brand', '7', '--apply', '--host', P], /portal\.brand-site\.test is not under the platform domain example-platform\.test — a firm's own domain takes --allow-other-zone; nothing was written/],
          [['host', '--portal', '--apply', '--host', P], /not under the platform domain example-platform\.test/],
          [['host', '--portal', '--public', '--brand', '7', '--apply', '--host', P, '--allow-other-zone'], /host takes --portal or --public, not both: a host has one role/],
          [['host', '--portal', '--brand', '0', '--apply', '--host', P, '--allow-other-zone'], /positive whole number/],
          [['check', '--portal', '--host', P], /--portal belongs to host/],
        ]) {
          const r = cli(args);
          expect([r.code, r.verdicts.length]).toEqual([1, 1]);
          expect(r.last).toMatch(re);
        }
        expect(await count()).toBe(0);
      }, 60000);

      test('the other variants beside a portal row: the app variant and the public variant refuse its name, read-only and with --apply; the row is what it was', async () => {
        por(['--apply']);
        const before = await all();
        for (const extra of [[], ['--apply']]) {
          let r = cli(['host', ...extra, '--host', P, '--allow-other-zone']);
          expect(r.code).toBe(1);
          expect(r.last).toMatch(extra.length ? /^NO-GO — portal\.brand-site\.test is already a hosts row with role 'portal' \(id \d+\) — a host has one role; nothing was written$/ : /role 'portal', status 'active', brand 7\) that this stage will not change\.$/);
          r = cli(['host', '--public', '--brand', '7', ...extra, '--host', P, '--allow-other-zone']);
          expect(r.code).toBe(1);
          expect(r.last).toMatch(/already a hosts row with role 'portal' \(id \d+\) — a host has one role; nothing was written$/);
        }
        expect(await all()).toEqual(before);
      }, 120000);
    });

    test('a host that is already a public row: NO-GO from the read-only check too', async () => {
      await conn.query("INSERT INTO hosts (hostname, role, is_primary) VALUES ('firm.example-platform.test', 'public', 1)");
      let r = cli(['host', '--host', 'firm.example-platform.test']);
      expect(r.code).toBe(1);
      expect(r.last).toMatch(/role 'public'.*will not change/);
      r = cli(['host', '--apply', '--host', 'firm.example-platform.test']);
      expect(r.code).toBe(1);
      expect(r.last).toMatch(/role 'public'/);
    }, 60000);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // A client's own hostname (hosts-routes S5b): the rows of the `hostname`
  // stages on a real engine, and the stages themselves through main() — the
  // real connection, Cloudflare the stand-in (stubCloudflareApi.js) on loopback.
  // ───────────────────────────────────────────────────────────────────────────
  describe('a client\'s own hostname (Cloudflare for SaaS)', () => {
    const S = require('../scripts/front-door/stubCloudflareApi');
    const H = 'book.client-firm.test';
    const ID = '0a1b2c3d-0000-4000-8000-00000000abcd';
    const ID2 = '0a1b2c3d-0000-4000-8000-00000000abce';
    const rows = async () => (await conn.query('SELECT hostname, role, is_primary, redirect_to_primary, brand_id, status, cf_custom_hostname_id AS cf FROM hosts ORDER BY id'))[0];
    const rowOf = async (h = H) => (await rows()).find((r) => r.hostname === h) || null;
    const brand = (id, name = `Brand ${id}`, active = 1) => conn.query('INSERT INTO brands (id, slug, name, active) VALUES (?, ?, ?, ?)', [id, `b${id}`, name, active]);
    const host = (hostname, role, status, brandId, isPrimary = 0, cf = null, redirect = 0) => conn.query('INSERT INTO hosts (hostname, role, status, brand_id, is_primary, redirect_to_primary, cf_custom_hostname_id) VALUES (?, ?, ?, ?, ?, ?, ?)', [hostname, role, status, brandId, isPrimary, redirect, cf]);
    // the adoption mark, as `hostname add --adopt` leaves it on a row (S5e) — set by hand where a test starts from an adopted row
    const ADOPTED_AT = '2026-12-01 09:30:00';
    const mark = async (hostname = H) => { const [r] = await conn.query('UPDATE hosts SET cf_adopted_at = ? WHERE hostname = ?', [ADOPTED_AT, hostname]); expect(r.affectedRows).toBe(1); };
    const markOf = async (hostname = H) => (await conn.query("SELECT DATE_FORMAT(cf_adopted_at, '%Y-%m-%d %H:%i:%s') AS m FROM hosts WHERE hostname = ?", [hostname]))[0][0].m;
    const nothingHeld = async () => {
      await other.query('UPDATE brands SET updated_by = 1');
      await other.query('UPDATE hosts SET redirect_to_primary = redirect_to_primary');
      const [[t]] = await conn.query('SELECT COUNT(*) AS n FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id = CONNECTION_ID()');
      expect(Number(t.n)).toBe(0);
    };
    const made = (brandId, status = 'pending', cf = ID, isPrimary = 0, hostname = H) => ({ hostname, role: 'public', is_primary: isPrimary, redirect_to_primary: 0, brand_id: brandId, status, cf });
    const refused = async (fn, re) => {
      const before = await rows();
      await expect(fn()).rejects.toThrow(re);
      await expect(fn()).rejects.toBeInstanceOf(L.Stop);
      expect(await rows()).toEqual(before);
      await nothingHeld();
    };
    beforeEach(async () => {
      await testDb.withCustomHostnameColumn(conn);
      await brand(7, 'Brand Seven');
    });

    describe('the column, and a table that does not have it yet', () => {
      test('testDb: the table without the column, then with it — by the migration itself, which then has nothing to do', async () => {
        await testDb.withoutCustomHostnameColumn(conn);
        expect(await L.hasCustomHostnameColumn(conn)).toBe(false);
        await testDb.withoutCustomHostnameColumn(conn);
        await testDb.withCustomHostnameColumn(conn);
        expect(await L.hasCustomHostnameColumn(conn)).toBe(true);
        await testDb.withCustomHostnameColumn(conn);
        const [[c]] = await conn.query("SELECT COLUMN_TYPE AS t, IS_NULLABLE AS n, COLUMN_COMMENT AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' AND COLUMN_NAME = 'cf_custom_hostname_id'");
        expect([c.t, c.n]).toEqual(['varchar(64)', 'YES']);
        expect(c.c).toBe(require('../scripts/hostsS5bCustomHostname').COLUMN.comment);
      });

      test('without the column: no row is a client hostname, and every writer stops naming the migration — nothing written', async () => {
        await testDb.withoutCustomHostnameColumn(conn);
        await conn.query("INSERT INTO hosts (hostname, role, status, brand_id, is_primary) VALUES (?, 'public', 'active', 7, 1)", ['brand-site.test']);
        const before = (await conn.query('SELECT * FROM hosts'))[0];
        expect(await L.clientHostIds(conn)).toEqual(new Map());
        const naming = /hosts has no column `cf_custom_hostname_id` — this slice's migration has not run on this database: node scripts\/hostsS5bCustomHostname\.js \(a read-only CHECK\), then node scripts\/hostsS5bCustomHostname\.js --apply\. Nothing was written/;
        await expect(L.assertCustomHostnameColumn(conn)).rejects.toThrow(naming);
        for (const fn of [() => L.ensureClientHost(conn, H, 7, ID), () => L.activateClientHost(conn, H, ID), () => L.switchOffClientHost(conn, H)]) {
          await expect(fn()).rejects.toThrow(naming);
          await expect(fn()).rejects.toBeInstanceOf(L.Stop);
        }
        expect((await conn.query('SELECT * FROM hosts'))[0]).toEqual(before);
        await nothingHeld();
      });

      test('clientHostIds: the rows that carry an id, whatever their status — and no other', async () => {
        await host('brand-site.test', 'public', 'active', 7, 1);
        await host(H, 'public', 'pending', 7, 0, ID);
        await host('www.client-two.test', 'public', 'active', null, 1, ID2);
        await host('gone.client.test', 'public', 'off', 7, 0, '0a1b2c3d-0000-4000-8000-00000000abcf');
        await mark('www.client-two.test');
        expect([...(await L.clientHostIds(conn))]).toEqual([[H, { cf: ID, status: 'pending', adopted: false }], ['www.client-two.test', { cf: ID2, status: 'active', adopted: true }], ['gone.client.test', { cf: '0a1b2c3d-0000-4000-8000-00000000abcf', status: 'off', adopted: false }]]);
        // a table that has the id column and not the mark yet: the rows are still listed, the mark NOT KNOWN (null) — never false
        await testDb.withoutAdoptedColumn(conn);
        expect([...(await L.clientHostIds(conn))].map(([h, v]) => [h, v.adopted])).toEqual([[H, null], ['www.client-two.test', null], ['gone.client.test', null]]);
      });
    });

    describe('ensureClientHost: the pending row', () => {
      test('a brand\'s client hostname: public, PENDING, the brand\'s, not primary, no redirect, Cloudflare\'s id; the brand comes back by name', async () => {
        const plan = await L.planClientHost(conn, H, 7);
        expect(plan).toEqual({ brand: { id: 7, name: 'Brand Seven' }, row: null });
        const r = await L.ensureClientHost(conn, H, 7, ID);
        expect(r).toMatchObject({ wrote: 'row', brand: { id: 7, name: 'Brand Seven' } });
        expect(r.row).toMatchObject({ hostname: H, role: 'public', status: 'pending', brand_id: 7, is_primary: 0, redirect_to_primary: 0, cf_custom_hostname_id: ID });
        expect(await rows()).toEqual([made(7)]);
        await nothingHeld();
      });

      test('the firm\'s own (no brand): the same row with brand_id NULL', async () => {
        const r = await L.ensureClientHost(conn, H, null, ID);
        expect(r).toMatchObject({ wrote: 'row', brand: null });
        expect(await rows()).toEqual([made(null)]);
      });

      test('never primary and never active at insert — even when its owner has no other host; no other row is touched', async () => {
        await host('app.example-platform.test', 'app', 'active', null, 1);
        const before = await rows();
        await L.ensureClientHost(conn, H, 7, ID);
        expect(await rows()).toEqual([...before, made(7)]);
      });

      test('a second run writes nothing; so does one on a row that has since been turned active (primary or not)', async () => {
        await L.ensureClientHost(conn, H, 7, ID);
        expect(await L.ensureClientHost(conn, H, 7, ID)).toMatchObject({ wrote: false });
        await conn.query("UPDATE hosts SET status = 'active', is_primary = 1 WHERE hostname = ?", [H]);
        const r = await L.ensureClientHost(conn, H, 7, ID);
        expect(r.wrote).toBe(false);
        expect(r.row).toMatchObject({ status: 'active', is_primary: 1 });
        expect(await rows()).toEqual([made(7, 'active', ID, 1)]);
        await nothingHeld();
      });

      test('a pending row with no id (an add that stopped half-way) gets the id, and nothing else of it is written', async () => {
        await host(H, 'public', 'pending', 7, 0, null);
        const r = await L.ensureClientHost(conn, H, 7, ID);
        expect(r.wrote).toBe('id');
        expect(await rows()).toEqual([made(7)]);
      });

      test.each([
        ['a row that holds ANOTHER id', () => host(H, 'public', 'pending', 7, 0, ID2), /holds the id of another custom hostname than the one Cloudflare has for this name/],
        ['an app row of that name', () => host(H, 'app', 'active', null), /already a hosts row with role 'app' \(id \d+\) — a host has one role; nothing was written/],
        ['a portal row of that name', () => host(H, 'portal', 'active', 7), /is an active portal row \(id \d+\) — plain hostname add writes a PUBLIC client hostname, born pending, and a host has one role\. A portal row is attached AS IT STANDS by hostname add --adopt/],
        ['a portal row of that name that is off', () => host(H, 'portal', 'off', 7), /is already a hosts row with role 'portal' \(id \d+\) — a host has one role; nothing was written/],
        ['a row of the firm', () => host(H, 'public', 'pending', null, 0, ID), /is a public row of the firm \(no brand\) \(id \d+\), not of brand 7/],
        ['a row of another brand', async () => { await brand(8); await host(H, 'public', 'pending', 8, 0, ID); }, /is a public row of brand 8 \(id \d+\), not of brand 7/],
        ['a row that was switched off', () => host(H, 'public', 'off', 7, 0, ID), /was switched off \(status 'off', id \d+\) — a client hostname that was removed is not added again over its old row/],
        ['a row of an unknown status', () => host(H, 'public', 'paused', 7, 0, ID), /status 'paused' \(id \d+\) — not active, pending or off/],
        ['an ACTIVE public row with no id (a host attached by path routes)', () => host(H, 'public', 'active', 7, 1), /an active public row with no custom hostname id \(id \d+\) — a public host attached by path routes/],
        ['a pending row that is primary', () => host(H, 'public', 'pending', 7, 1, ID), /a pending row with is_primary = 1 and redirect_to_primary = 0 .* it must never mint links/],
        ['a pending row that redirects', () => host(H, 'public', 'pending', 7, 0, ID, 1), /is_primary = 0 and redirect_to_primary = 1/],
      ])('refused, nothing written, nothing held: %s', async (_n, setup, re) => {
        await setup();
        await refused(() => L.ensureClientHost(conn, H, 7, ID), re);
        // the read-only plan refuses the same (all but the id clash, which only --apply can know)
        if (!/ANOTHER id/.test(_n)) await expect(L.planClientHost(conn, H, 7)).rejects.toThrow(re);
      });

      test.each([
        ['a brand that does not exist', 99, /there is no brand 99 in the brands table/],
        ['a retired brand', 8, /brand 8 \(Brand 8\) is not active — a retired brand is given no new host/],
        ['a brand id that is no id', 0, /the brand is named by its id/],
        ['a brand id that is a string', '7', /the brand is named by its id/],
      ])('refused: %s', async (_n, id, re) => {
        await brand(8, 'Brand 8', 0);
        await refused(() => L.ensureClientHost(conn, H, id, ID), re);
        await expect(L.planClientHost(conn, H, id)).rejects.toThrow(re);
      });

      test.each([[''], ['abc'], [ID.toUpperCase()], [ID + '0'], [null], [undefined], [`${ID}' OR '1'='1`]])('an id that is not the 36-character id (%j) is refused before anything is read', async (bad) => {
        await refused(() => L.ensureClientHost(conn, H, 7, bad), /not the 36-character id its API documents — nothing was written/);
      });

      test('a host name that is not one is refused', async () => {
        await refused(() => L.ensureClientHost(conn, 'Book.Client-Firm.test', 7, ID), /not a lower-case DNS host name/);
      });

      test('another run holds the name (its insert is not committed): this one ends on a Stop that says so, having written nothing', async () => {
        await other.query('START TRANSACTION');
        await other.query("INSERT INTO hosts (hostname, role, status, brand_id, is_primary, cf_custom_hostname_id) VALUES (?, 'public', 'pending', 7, 0, ?)", [H, ID]);
        try {
          await expect(L.ensureClientHost(conn, H, 7, ID)).rejects.toThrow(/was being written by another run at the same moment — run the stage again; nothing was written by this one/);
        } finally { await other.query('ROLLBACK'); }
        expect(await rows()).toEqual([]);
        await nothingHeld();
      }, 30000);
    });

    describe('activateClientHost: pending → active, primary only when its owner has no other active public host', () => {
      test('a brand with no other public host: the row becomes its PRIMARY', async () => {
        await L.ensureClientHost(conn, H, 7, ID);
        expect(await L.planActivation(conn, H, ID)).toMatchObject({ already: false, isPrimary: 1 });
        expect(await rows()).toEqual([made(7)]);                       // the plan wrote nothing
        const r = await L.activateClientHost(conn, H, ID);
        expect(r).toMatchObject({ wrote: true, isPrimary: 1 });
        expect(await rows()).toEqual([made(7, 'active', ID, 1)]);
        await nothingHeld();
      });

      test('a brand that has an active public host already: active, NOT primary — and that host is untouched', async () => {
        await host('brand-site.test', 'public', 'active', 7, 1);
        await L.ensureClientHost(conn, H, 7, ID);
        const r = await L.activateClientHost(conn, H, ID);
        expect(r).toMatchObject({ wrote: true, isPrimary: 0 });
        expect(await rows()).toEqual([made(7, 'active', null, 1, 'brand-site.test'), made(7, 'active', ID, 0)]);
      });

      test('the firm (no brand): the same rule, NULL-safe — with a public host of the firm it is not primary, without one it is', async () => {
        await host('firm-site.test', 'public', 'active', null, 1);
        await L.ensureClientHost(conn, H, null, ID);
        expect((await L.activateClientHost(conn, H, ID)).isPrimary).toBe(0);
        await L.ensureClientHost(conn, 'www.client-two.test', 7, ID2);
        expect((await L.activateClientHost(conn, 'www.client-two.test', ID2)).isPrimary).toBe(1);     // the firm's host is not brand 7's
        await conn.query('DELETE FROM hosts');
        await L.ensureClientHost(conn, H, null, ID);
        expect((await L.activateClientHost(conn, H, ID)).isPrimary).toBe(1);
      });

      test('what does NOT count as "another active public host of the owner": another owner\'s, a pending one, an off one, an app or a portal row', async () => {
        await brand(8);
        await host('other-brand.test', 'public', 'active', 8, 1);
        await host('firm-site.test', 'public', 'active', null, 1);
        await host('pending.client.test', 'public', 'pending', 7, 0, ID2);
        await host('off.brand-site.test', 'public', 'off', 7, 1);
        await host('app.example-platform.test', 'app', 'active', 7, 1);
        await host('portal.brand-site.test', 'portal', 'active', 7, 0);
        const before = await rows();
        await L.ensureClientHost(conn, H, 7, ID);
        expect((await L.activateClientHost(conn, H, ID)).isPrimary).toBe(1);
        expect(await rows()).toEqual([...before, made(7, 'active', ID, 1)]);
      });

      test('a second run writes nothing, and never takes a primary away or gives one', async () => {
        await L.ensureClientHost(conn, H, 7, ID);
        await L.activateClientHost(conn, H, ID);
        await host('brand-site.test', 'public', 'active', 7, 0);
        const r = await L.activateClientHost(conn, H, ID);
        expect(r).toMatchObject({ wrote: false, isPrimary: 1 });
        expect((await rowOf()).is_primary).toBe(1);
        await nothingHeld();
      });

      describe('one activation at a time: the server\'s named lock, whatever the isolation level', () => {
        const free = async () => Number((await other.query('SELECT IS_FREE_LOCK(?) AS f', [L.ACTIVATION_LOCK]))[0][0].f);
        afterEach(async () => {
          await other.query('SELECT RELEASE_LOCK(?)', [L.ACTIVATION_LOCK]).catch(() => {});
          await conn.query('SELECT RELEASE_LOCK(?)', [L.ACTIVATION_LOCK]).catch(() => {});
          for (const c of [conn, other]) await c.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        });

        test('another session holds the lock: a Stop within the bounded wait, nothing written, nothing held', async () => {
          expect(L.ACTIVATION_LOCK_WAIT_S).toBe(5);
          await L.ensureClientHost(conn, H, null, ID);
          expect(Number((await other.query('SELECT GET_LOCK(?, 0) AS g', [L.ACTIVATION_LOCK]))[0][0].g)).toBe(1);
          const before = await rows();
          const t0 = Date.now();
          const err = await L.activateClientHost(conn, H, ID).then(() => null, (e) => e);
          const ms = Date.now() - t0;
          expect(err).toBeInstanceOf(L.Stop);
          expect(err.message).toMatch(/another run is turning a client hostname on at this moment \(the lock yc_front_door_client_host_activation was not free within 5 s\) — run the stage again; nothing was written/);
          expect(ms).toBeGreaterThanOrEqual(4000);
          expect(ms).toBeLessThan(9000);
          expect(await rows()).toEqual(before);
          const [[t]] = await conn.query('SELECT COUNT(*) AS n FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id = CONNECTION_ID()');
          expect(Number(t.n)).toBe(0);
          await other.query('SELECT RELEASE_LOCK(?)', [L.ACTIVATION_LOCK]);
          expect((await L.activateClientHost(conn, H, ID)).isPrimary).toBe(1);
        }, 20000);

        test('the lock is released after a success, after a run that had nothing to write, and after a refusal', async () => {
          await L.ensureClientHost(conn, H, null, ID);
          await L.activateClientHost(conn, H, ID);
          expect(await free()).toBe(1);
          await L.activateClientHost(conn, H, ID);
          expect(await free()).toBe(1);
          await expect(L.activateClientHost(conn, 'www.no-row.test', ID2)).rejects.toBeInstanceOf(L.Stop);
          expect(await free()).toBe(1);
        });

        test.each([['READ COMMITTED'], ['REPEATABLE READ']])('two firm-owned hostnames turned on at once on two connections at %s: the second waits for the first, and exactly ONE is primary', async (level) => {
          for (const c of [conn, other]) await c.query(`SET SESSION TRANSACTION ISOLATION LEVEL ${level}`);
          const H2 = 'www.client-two.test';
          await L.ensureClientHost(conn, H, null, ID);
          await L.ensureClientHost(conn, H2, null, ID2);
          // the first run is held just before its UPDATE: it has decided "no other active public host" and not written yet
          let letGo; const gate = new Promise((res) => { letGo = res; });
          let atUpdate; const reached = new Promise((res) => { atUpdate = res; });
          const held = { query: async (sql, params) => { if (/^UPDATE hosts SET status = 'active'/.test(sql)) { atUpdate(); await gate; } return conn.query(sql, params); } };
          const first = L.activateClientHost(held, H, ID);
          await Promise.race([reached, new Promise((_, rej) => setTimeout(() => rej(new Error('the first run never reached its UPDATE')), 4000))]);
          let secondDone = false;
          const second = L.activateClientHost(other, H2, ID2).then((r) => { secondDone = true; return r; });
          await new Promise((res) => setTimeout(res, 700));
          expect(secondDone).toBe(false);                                  // it waits for the lock, having decided nothing
          letGo();
          const [a, b] = await Promise.all([first, second]);
          expect(a).toMatchObject({ wrote: true, isPrimary: 1 });
          expect(b).toMatchObject({ wrote: true, isPrimary: 0 });
          const now = await rows();
          expect(now.filter((r) => r.status === 'active')).toHaveLength(2);
          expect(now.filter((r) => Number(r.is_primary) === 1).map((r) => r.hostname)).toEqual([H]);
          expect(await free()).toBe(1);
        }, 20000);
      });

      test.each([
        ['there is no row', async () => {}, /has no hosts row — run the hostname add stage first/],
        ['the row holds another id', () => host(H, 'public', 'pending', 7, 0, ID2), /does not hold the id of the custom hostname Cloudflare has for this name/],
        ['the row holds no id', () => host(H, 'public', 'pending', 7, 0, null), /does not hold the id of the custom hostname/],
        ['the row was switched off', () => host(H, 'public', 'off', 7, 0, ID), /has status 'off' \(id \d+\) — only a pending row is turned active/],
        ['the row is an app row', () => host(H, 'app', 'active', 7, 0, ID), /role 'app' \(id \d+\), not a client hostname/],
        ['its brand was retired meanwhile', async () => { await host(H, 'public', 'pending', 7, 0, ID); await conn.query('UPDATE brands SET active = 0 WHERE id = 7'); }, /brand 7 \(Brand Seven\) is not active — a retired brand's host is not turned on/],
        ['its brand is gone', async () => { await host(H, 'public', 'pending', 9, 0, ID); }, /is a row of brand 9, and there is no such brand/],
      ])('refused, nothing written, nothing held: %s', async (_n, setup, re) => {
        await setup();
        await refused(() => L.activateClientHost(conn, H, ID), re);
      });
    });

    describe('switchOffClientHost and what stays behind', () => {
      test.each([['active', 1], ['pending', 0]])('a %s row → off: status only — its id, its primary flag and every other row are as they were', async (status, primary) => {
        await host('brand-site.test', 'public', 'active', 7, 0);
        await host(H, 'public', status, 7, primary, ID);
        const r = await L.switchOffClientHost(conn, H);
        expect(r).toMatchObject({ wrote: true });
        expect(r.was.status).toBe(status);
        expect(await rows()).toEqual([made(7, 'active', null, 0, 'brand-site.test'), made(7, 'off', ID, primary)]);
        await nothingHeld();
      });

      test('an off row, and no row: nothing written', async () => {
        expect(await L.switchOffClientHost(conn, H)).toMatchObject({ wrote: false, row: null });
        await host(H, 'public', 'off', 7, 0, ID);
        expect(await L.switchOffClientHost(conn, H)).toMatchObject({ wrote: false });
        expect(await rows()).toEqual([made(7, 'off')]);
        await nothingHeld();
      });

      test('a pending row with no id (a half-done add) may be switched off', async () => {
        await host(H, 'public', 'pending', 7, 0, null);
        expect((await L.switchOffClientHost(conn, H)).wrote).toBe(true);
        expect((await rowOf()).status).toBe('off');
      });

      test.each([
        ['an app row', () => host(H, 'app', 'active', null), /role 'app' \(id \d+\), not a client hostname — nothing was written/],
        ['a portal row', () => host(H, 'portal', 'active', 7), /role 'portal'/],
        ['an ACTIVE public row with no id — a brand\'s path-routed host', () => host(H, 'public', 'active', 7, 1), /a public row with no custom hostname id \(id \d+, status 'active'\) — a host attached by path routes, not a client hostname — nothing was written/],
        ['an OFF public row with no id', () => host(H, 'public', 'off', 7, 1), /status 'off'\) — a host attached by path routes/],
      ])('refused, nothing written: %s', async (_n, setup, re) => {
        await setup();
        await refused(() => L.switchOffClientHost(conn, H), re);
      });

      // S5e M1: the mark decides. An adopted row is never switched off — whatever its status reads, and whatever
      // any earlier read of this run said: the decision is on the locked row and restated in the UPDATE's WHERE
      test('an ADOPTED row (active) is refused, nothing written — the refusal names hostname release, and where the runbook says what is left when release refuses too', async () => {
        await host(H, 'public', 'active', 7, 1, ID);
        await mark();
        await refused(() => L.switchOffClientHost(conn, H), /^book\.client-firm\.test is an ADOPTED host \(id \d+: cf_adopted_at is set\) — a host the app served before it was attached as a custom hostname\. Its row is NEVER switched off by this script: .* It is taken off the platform by hostname release, which deletes the custom hostname and leaves the row active — and which refuses too when the name's Cloud Run domain mapping is gone: ref\/FRONT_DOOR_RUNBOOK\.md, under "A client's own hostname \(Cloudflare for SaaS\)" — "An adopted host whose domain mapping is gone has no scripted way off" says what is left then — nothing was written$/);
        expect(await markOf()).toBe(ADOPTED_AT);
        // the pointer is true: the runbook has that heading, and that sentence under it and before the next heading
        const book = require('fs').readFileSync(require('path').join(__dirname, '..', 'ref', 'FRONT_DOOR_RUNBOOK.md'), 'utf8');
        const [, heading, sentence] = /under "(.+?)" — "(.+?)"$/.exec(L.ADOPTED_NO_WAY_OFF);
        const from = book.indexOf(`\n### ${heading}\n`);
        expect(from).toBeGreaterThan(0);
        const section = book.slice(from + 5, book.indexOf('\n### ', from + 5)).replace(/\s+/g, ' ');
        expect(section).toContain(sentence);
      });
      test.each(['pending', 'off'])('a row that carries the mark and is %s — a hand state — is refused as that, nothing written: neither release nor remove is named as its way', async (status) => {
        await host(H, 'public', status, 7, 0, ID);
        await mark();
        await refused(() => L.switchOffClientHost(conn, H), new RegExp(`^book\\.client-firm\\.test carries the adoption mark \\(cf_adopted_at\\) and its row has status '${status}' \\(id \\d+\\), not active — a state no stage of this script writes, and none undoes: release acts on an ACTIVE row only, and a marked row is never switched off or turned on here\\. Look at the row in the SU db console and put it right there \\(an adopted host is an active row\\) — nothing was written$`));
        expect(await markOf()).toBe(ADOPTED_AT);
        const [[r]] = await conn.query('SELECT * FROM hosts WHERE hostname = ?', [H]);
        for (const why of [L.removalRefusal(r), L.releaseRefusal(r)]) {
          expect(why).toMatch(/^book\.client-firm\.test carries the adoption mark/);
          expect(why).not.toMatch(/hostname remove|hostname release|taken out/);
        }
      });

      // round 3, item 2: the two statements that write a PENDING row restate "no adoption mark", and their plans refuse one
      test.each(['pending', 'active', 'off'])('planClientHost refuses a row that carries the mark (%s) FIRST — before its role, its owner or its status are read — and names status and release, never remove', async (status) => {
        await host(H, 'public', status, 7, 0, status === 'pending' ? null : ID);
        await mark();
        const re = new RegExp(`^book\\.client-firm\\.test is an ADOPTED host \\(id \\d+, status '${status}': cf_adopted_at is set\\) — a host the app served before it was attached as a custom hostname: there is nothing to add, and this stage writes nothing to such a row\\. hostname status says where it stands; its way off the platform is hostname release; nothing was written$`);
        for (const brand of [7, null]) await refused(() => L.planClientHost(conn, H, brand), re);   // another owner's, too: the mark is read first
        await refused(() => L.ensureClientHost(conn, H, 7, ID), re);
        // a PORTAL row that carries the mark is refused FIRST the same way, and said as what it is — still status and release, never remove
        await conn.query("UPDATE hosts SET role = 'portal' WHERE hostname = ?", [H]);
        const portalRe = new RegExp(`^book\\.client-firm\\.test is an ADOPTED portal host \\(id \\d+, status '${status}': cf_adopted_at is set\\) — a portal row attached as a custom hostname: there is nothing to add, and this stage writes nothing to such a row\\. hostname status says where it stands; its way off the platform is hostname release; nothing was written$`);
        for (const brand of [7, null]) await refused(() => L.planClientHost(conn, H, brand), portalRe);
        expect(await markOf()).toBe(ADOPTED_AT);
      });
      test('planActivation and activateClientHost refuse a PENDING row that carries the mark: an adopted host is never turned on by this stage', async () => {
        await host(H, 'public', 'pending', 7, 0, ID);
        await mark();
        const re = /^book\.client-firm\.test \(id \d+, status 'pending'\) carries the adoption mark \(cf_adopted_at\) — an adopted host is attached as it stands and is never turned on by this stage; nothing was written$/;
        await refused(() => L.planActivation(conn, H, ID), re);
        await refused(() => L.activateClientHost(conn, H, ID), re);
        expect((await rows())[0].status).toBe('pending');
      });
      test('a pending row MARKED between the locked read and the write gets neither the id nor the status: both UPDATEs restate "cf_adopted_at IS NULL", their counts asserted', async () => {
        const racing = (re) => ({ ...conn, query: async (sql, params) => { if (re.test(sql)) { expect(sql).toMatch(/ AND cf_adopted_at IS NULL$/); racing.hit += 1; await conn.query('UPDATE hosts SET cf_adopted_at = ? WHERE hostname = ?', [ADOPTED_AT, H]); } return conn.query(sql, params); } });
        racing.hit = 0;
        await host(H, 'public', 'pending', 7, 0, null);
        let before = await rows();
        await expect(L.ensureClientHost(racing(/^UPDATE hosts SET cf_custom_hostname_id = \? WHERE /), H, 7, ID)).rejects.toThrow(/^the update touched 0 rows, expected 1 — nothing was committed$/);
        await conn.query('ROLLBACK').catch(() => {});
        expect(await rows()).toEqual(before);
        expect(racing.hit).toBe(1);
        await conn.query('UPDATE hosts SET cf_custom_hostname_id = ? WHERE hostname = ?', [ID, H]);
        before = await rows();
        await expect(L.activateClientHost(racing(/^UPDATE hosts SET status = 'active'/), H, ID)).rejects.toThrow(/^the update touched 0 rows, expected 1 — nothing was committed$/);
        await conn.query('ROLLBACK').catch(() => {});
        expect(await rows()).toEqual(before);
        expect(racing.hit).toBe(2);
        await nothingHeld();
      });

      test('a row ADOPTED between the locked read and the write is not switched off: the UPDATE restates "cf_adopted_at IS NULL" and its count is asserted', async () => {
        await host(H, 'public', 'active', 7, 1, ID);
        const before = await rows();
        // the mark lands after the stage's locked read saw none (a hand edit, another tool: nothing this script does can — the read holds the row's lock)
        const racing = { ...conn, query: async (sql, params) => { if (/^UPDATE hosts SET status = 'off'/.test(sql)) { expect(sql).toMatch(/ AND cf_adopted_at IS NULL$/); await conn.query('UPDATE hosts SET cf_adopted_at = ? WHERE hostname = ?', [ADOPTED_AT, H]); } return conn.query(sql, params); } };
        await expect(L.switchOffClientHost(racing, H)).rejects.toThrow(/^the update touched 0 rows, expected 1 — nothing was committed$/);
        await conn.query('ROLLBACK').catch(() => {});
        expect(await rows()).toEqual(before);                                // still active; the mark itself was rolled back with the transaction
        await nothingHeld();
      });

      test('removalRefusal, row by row', () => {
        const row = (o) => ({ id: 3, hostname: H, role: 'public', status: 'active', cf_custom_hostname_id: ID, cf_adopted_at: null, ...o });
        const at = new Date('2026-12-01T09:30:00Z');
        // the mark alone decides, before anything else about the row is read
        for (const o of [{}, { cf_custom_hostname_id: null }, { role: 'app' }]) expect(L.removalRefusal(row({ ...o, cf_adopted_at: at }))).toMatch(/is an ADOPTED host \(id 3: cf_adopted_at is set\).* hostname release.* refuses too when the name's Cloud Run domain mapping is gone/);
        // marked and NOT active: a hand state, said as one — and no command is named for it
        for (const o of [{ status: 'pending' }, { status: 'off' }, { status: 'off', role: 'app' }, { status: 'paused', cf_custom_hostname_id: null }]) {
          const why = L.removalRefusal(row({ ...o, cf_adopted_at: at }));
          expect(why).toMatch(new RegExp(`carries the adoption mark \\(cf_adopted_at\\) and its row has status '${o.status}' \\(id 3\\), not active`));
          expect(why).not.toMatch(/hostname release|hostname remove|ADOPTED host/);
        }
        expect(L.removalRefusal(row({ cf_adopted_at: at }))).not.toMatch(/hostname remove/);
        expect([null, undefined, {}, row({})].map((r) => L.isAdopted(r))).toEqual([false, false, false, false]);
        expect([at, '2026-12-01 09:30:00', 0, ''].map((v) => L.isAdopted(row({ cf_adopted_at: v })))).toEqual([true, true, true, true]);   // anything but NULL is the mark
        expect(L.clientRowRefusal(row({ cf_adopted_at: at }))).toBe(null);   // what the row IS (hostname status reads it) is not the removal's refusal
        expect(L.removalRefusal(null)).toBe(null);
        expect(L.removalRefusal(row({}))).toBe(null);
        expect(L.removalRefusal(row({ status: 'pending', cf_custom_hostname_id: null }))).toBe(null);
        expect(L.removalRefusal(row({ status: 'off' }))).toBe(null);
        expect(L.removalRefusal(row({ role: 'PUBLIC ' }))).toBe(null);
        expect(L.removalRefusal(row({ cf_custom_hostname_id: null }))).toMatch(/no custom hostname id/);
        expect(L.removalRefusal(row({ role: 'app' }))).toMatch(/role 'app'/);
        // a portal row with an id and no mark: said as release says it (role 'portal' alone is not the news)
        expect(L.removalRefusal(row({ role: 'portal' }))).toBe(L.releaseRefusal(row({ role: 'portal' })));
        expect(L.removalRefusal(row({ role: 'portal' }))).toMatch(/is an active portal row that holds a custom hostname id and no adoption mark/);
      });

      test('nextMintingHost: the owner\'s remaining active public hosts, primary first, then the lowest id — as lib/publicHosts leads', async () => {
        await host(H, 'public', 'active', 7, 1, ID);
        const me = { hostname: H, brand_id: 7 };
        expect(await L.nextMintingHost(conn, me)).toBe(null);
        await brand(8);
        await host('other-brand.test', 'public', 'active', 8, 1);
        await host('firm-site.test', 'public', 'active', null, 1);
        await host('off.brand-site.test', 'public', 'off', 7, 1);
        await host('pending.client.test', 'public', 'pending', 7, 0, ID2);
        await host('portal.brand-site.test', 'portal', 'active', 7, 0);
        expect(await L.nextMintingHost(conn, me)).toBe(null);
        await host('b.brand-site.test', 'public', 'active', 7, 0);
        await host('a.brand-site.test', 'public', 'active', 7, 0);
        expect(await L.nextMintingHost(conn, me)).toEqual({ hostname: 'b.brand-site.test', is_primary: 0 });
        await host('c.brand-site.test', 'public', 'active', 7, 1);
        expect(await L.nextMintingHost(conn, me)).toEqual({ hostname: 'c.brand-site.test', is_primary: 1 });
        expect(await L.nextMintingHost(conn, { hostname: 'x.test', brand_id: null })).toEqual({ hostname: 'firm-site.test', is_primary: 1 });
        expect(await L.nextMintingHost(conn, { hostname: 'firm-site.test', brand_id: null })).toBe(null);
      });

      test('the real lib/publicHosts: pending is no host of the app; active is the brand\'s public host (its primary by the rule); off is gone again', async () => {
        const publicHosts = require('../lib/publicHosts');
        const read = async () => { publicHosts._test({ db: conn, resetCache: true }); await publicHosts.prime(); return { list: publicHosts.list(), primary: publicHosts.primaryFor(7), brand: publicHosts.brandOfHost(H) }; };
        try {
          await host('firm-site.test', 'public', 'active', null, 1);
          await L.ensureClientHost(conn, H, 7, ID);
          expect((await read()).list).toEqual(['firm-site.test']);
          expect((await read()).brand).toBe(null);
          await L.activateClientHost(conn, H, ID);
          expect(await read()).toMatchObject({ list: ['firm-site.test', H], primary: H, brand: 7 });
          await L.switchOffClientHost(conn, H);
          expect((await read()).list).toEqual(['firm-site.test']);
          expect((await read()).brand).toBe(null);
        } finally { publicHosts._test({ db: null, resetCache: true }); }
      });
    });

    // ── S5e: an ACTIVE row attached as it stands, and released again ──────────
    describe('adoption: an active row attached as it stands (adoptClientHost), and released again (releaseClientHost)', () => {
      // the WHOLE row — every column the table has. Only the id may differ, and updated_at, which the server moves on any write
      const whole = async (h = H) => { const [[r]] = await conn.query('SELECT * FROM hosts WHERE hostname = ?', [h]); return r || null; };
      const butId = (r) => { const { cf_custom_hostname_id: _cf, cf_adopted_at: _a, updated_at: _u, ...rest } = r; return rest; };
      const KINDS = [
        ['the firm\'s primary public host', null, 1, 0],
        ['a brand\'s second name, redirecting to its primary', 7, 0, 1],
      ];

      test.each(KINDS)('adoptClientHost on %s: ONE statement writes the id AND the adoption mark — the whole row before and after differs in those two columns alone; every other row is as it was; a second run writes nothing', async (_n, brandId, primary, redirect) => {
        await host('other.brand-site.test', 'public', 'active', 7, 1);
        await host(H, 'public', 'active', brandId, primary, null, redirect);
        const before = await whole();
        const otherBefore = await whole('other.brand-site.test');
        // the comparison below is of every column there is, not of a chosen few
        expect(Object.keys(butId(before)).sort()).toEqual(['brand_id', 'created_at', 'hostname', 'id', 'is_primary', 'redirect_to_primary', 'role', 'status']);
        expect(await L.planAdoption(conn, H)).toMatchObject({ already: false, row: { hostname: H, status: 'active' } });
        expect(before.cf_adopted_at).toBe(null);
        // the mark is UTC whatever the session's zone: the session is moved for the write, and the age is taken against UTC_TIMESTAMP()
        const sent = [];
        const seen = { ...conn, query: async (sql, params) => { if (/^(UPDATE|INSERT|DELETE)/.test(sql)) sent.push(sql); return conn.query(sql, params); } };
        await conn.query("SET SESSION time_zone = '+05:00'");
        let r;
        try { r = await L.adoptClientHost(seen, H, ID); } finally { await conn.query("SET SESSION time_zone = '+00:00'"); }
        expect(r.wrote).toBe('id');
        expect(sent).toEqual(["UPDATE hosts SET cf_custom_hostname_id = ?, cf_adopted_at = UTC_TIMESTAMP() WHERE id = ? AND status = 'active' AND cf_custom_hostname_id IS NULL AND cf_adopted_at IS NULL"]);
        const after = await whole();
        expect(after.cf_custom_hostname_id).toBe(ID);
        const [[{ age }]] = await conn.query('SELECT TIMESTAMPDIFF(SECOND, cf_adopted_at, UTC_TIMESTAMP()) AS age FROM hosts WHERE hostname = ?', [H]);
        expect(Number(age)).toBeGreaterThanOrEqual(0);
        expect(Number(age)).toBeLessThan(120);
        expect(L.isAdopted(r.row)).toBe(true);
        expect(butId(after)).toEqual(butId(before));
        expect(after).toMatchObject({ status: 'active', is_primary: primary, redirect_to_primary: redirect, brand_id: brandId, role: 'public' });
        expect(await whole('other.brand-site.test')).toEqual(otherBefore);
        expect(await L.planAdoption(conn, H)).toMatchObject({ already: true });
        const again = await L.adoptClientHost(conn, H, ID);
        expect(again.wrote).toBe(false);
        expect(await whole()).toEqual(after);                                // updated_at too: no statement touched the row
        await nothingHeld();
      });

      test.each([
        ['there is no row', () => {}, /^book\.client-firm\.test has no hosts row — --adopt attaches a row that EXISTS: an active public row \(a host the app already serves\) or an active portal row \(made by host --portal\)\. A new hostname is added without --adopt and is born pending; nothing was written$/],
        ['an app row', () => host(H, 'app', 'active', null), /a hosts row with role 'app' \(id \d+\) — only a public or a portal host is attached as a custom hostname; nothing was written/],
        ['a portal row that is OFF', () => host(H, 'portal', 'off', 7), /^book\.client-firm\.test is a portal row with status 'off' \(id \d+\), not active — --adopt takes an ACTIVE row and leaves it as it is; nothing was written$/],
        ['a portal row that is PENDING (no stage writes one)', () => host(H, 'portal', 'pending', null), /is a portal row with status 'pending' \(id \d+\), not active — --adopt takes an ACTIVE row/],
        ['an active portal row that holds an id and NO mark — the same id', () => host(H, 'portal', 'active', 7, 0, ID), /^book\.client-firm\.test is an active portal row that holds a custom hostname id and no adoption mark \(id \d+: no cf_adopted_at\) — not a state this script writes\. Look at the row before anything is added to it; nothing was written$/],
        ['an active portal row that holds ANOTHER id and no mark', () => host(H, 'portal', 'active', null, 0, ID2), /an active portal row that holds a custom hostname id and no adoption mark/],
        ['an ADOPTED portal row that holds ANOTHER id', async () => { await host(H, 'portal', 'active', 7, 0, ID2); await mark(); }, /holds the id of another custom hostname than the one Cloudflare has for this name — an earlier one of the same name\. hostname release clears it; nothing was written/],
        ['a portal row that carries the mark and NO id', async () => { await host(H, 'portal', 'active', null); await mark(); }, /carries the adoption mark \(cf_adopted_at\) and no custom hostname id — not a state this script writes/],
        ['a PENDING row (a client hostname on its way)', () => host(H, 'public', 'pending', 7, 0, ID), /a public row with status 'pending' \(id \d+\), not active — --adopt takes a row the app serves today/],
        ['a pending row with no id', () => host(H, 'public', 'pending', 7, 0, null), /status 'pending'/],
        ['an OFF row', () => host(H, 'public', 'off', 7, 0, null), /status 'off' \(id \d+\), not active/],
        ['an ADOPTED row that holds ANOTHER id', async () => { await host(H, 'public', 'active', 7, 1, ID2); await mark(); }, /holds the id of another custom hostname than the one Cloudflare has for this name — an earlier one of the same name\. hostname release clears it; nothing was written/],
        ['an active client hostname that was NOT adopted (an id, no mark) — the same id', () => host(H, 'public', 'active', 7, 1, ID), /^book\.client-firm\.test is an active client hostname already \(id \d+\): it holds a custom hostname id and was NOT adopted — it was added without --adopt and turned on\. There is nothing to adopt, and this stage does not mark such a row; nothing was written$/],
        ['an active client hostname that was NOT adopted — another id', () => host(H, 'public', 'active', 7, 1, ID2), /was NOT adopted .* this stage does not mark such a row; nothing was written$/],
        ['a row that carries the mark and NO id', async () => { await host(H, 'public', 'active', 7, 1, null); await mark(); }, /carries the adoption mark \(cf_adopted_at\) and no custom hostname id — not a state this script writes\. Look at the row before anything is added to it; nothing was written$/],
      ])('adoptClientHost refused, nothing written: %s', async (_n, setup, re) => {
        await setup();
        await refused(() => L.adoptClientHost(conn, H, ID), re);
      });

      test('adoptClientHost refuses an id that is not the 36-character id Cloudflare documents, before any statement', async () => {
        await host(H, 'public', 'active', 7, 1);
        await refused(() => L.adoptClientHost(conn, H, 'not-an-id'), /not the 36-character id its API documents — nothing was written/);
        await refused(() => L.adoptClientHost(conn, H, null), /36-character id/);
      });

      test.each(KINDS)('releaseClientHost on %s: ONE statement clears the id AND the mark, and NOTHING else — the row STAYS ACTIVE with its primary flag, its redirect and its owner; a second run writes nothing', async (_n, brandId, primary, redirect) => {
        await host('other.brand-site.test', 'public', 'active', 7, 1, ID2);
        await mark('other.brand-site.test');
        await host(H, 'public', 'active', brandId, primary, ID, redirect);
        await mark();
        const before = await whole();
        const otherBefore = await whole('other.brand-site.test');
        const sent = [];
        const seen = { ...conn, query: async (sql, params) => { if (/^(UPDATE|INSERT|DELETE)/.test(sql)) sent.push(sql); return conn.query(sql, params); } };
        const r = await L.releaseClientHost(seen, H, ID);
        expect(r.wrote).toBe(true);
        expect(sent).toEqual(["UPDATE hosts SET cf_custom_hostname_id = NULL, cf_adopted_at = NULL WHERE id = ? AND status = 'active' AND cf_custom_hostname_id = ? AND cf_adopted_at IS NOT NULL"]);
        const after = await whole();
        expect(after.cf_custom_hostname_id).toBe(null);
        expect(after.cf_adopted_at).toBe(null);
        expect(await markOf('other.brand-site.test')).toBe(ADOPTED_AT);
        expect(after.status).toBe('active');
        expect(butId(after)).toEqual(butId(before));
        expect(await whole('other.brand-site.test')).toEqual(otherBefore);     // its own id still there: one row was written
        const again = await L.releaseClientHost(conn, H, ID);
        expect(again).toMatchObject({ wrote: false, row: { status: 'active' } });
        expect(await whole()).toEqual(after);
        await nothingHeld();
      });

      test.each([
        ['there is no row', () => {}, /there is no hosts row of that name — nothing was written/],
        ['an app row', () => host(H, 'app', 'active', null), /role 'app' \(id \d+\), not a client hostname/],
        ['a PENDING client hostname', () => host(H, 'public', 'pending', 7, 0, ID), /status 'pending' \(id \d+\), not active — release is the undo of an adoption and leaves an ACTIVE row behind; a pending or an off client hostname is taken out by hostname remove/],
        ['an OFF row', () => host(H, 'public', 'off', 7, 0, ID), /status 'off' \(id \d+\), not active/],
        ['the row holds another id than the run read', async () => { await host(H, 'public', 'active', 7, 1, ID2); await mark(); }, /holds another custom hostname id than this run read — it changed under the run; run the stage again; nothing was written/],
        ['an active client hostname that was NOT adopted (an id, no mark): remove is its way out', () => host(H, 'public', 'active', 7, 1, ID), /^book\.client-firm\.test is an active client hostname that was NOT adopted \(id \d+: no cf_adopted_at\) — it was born pending and turned on, and the platform is its only road: release would leave an active host nothing can reach\. Such a hostname is taken out by hostname remove — nothing was written$/],
      ])('releaseClientHost refused, nothing written: %s', async (_n, setup, re) => {
        await setup();
        await refused(() => L.releaseClientHost(conn, H, ID), re);
      });

      // the read-back inside the transaction is the last line between "one column" and whatever the server does to the row
      // on that write. A trigger stands in for it: it moves ANOTHER column on the very UPDATE each function sends.
      test('a write that moves another column of the row is read back, refused and rolled back — adopt and release alike', async () => {
        await host(H, 'public', 'active', 7, 0, null, 0);
        const before = await whole();
        await conn.query('DROP TRIGGER IF EXISTS yc_test_hosts_moves');
        await conn.query('CREATE TRIGGER yc_test_hosts_moves BEFORE UPDATE ON hosts FOR EACH ROW SET NEW.redirect_to_primary = 1 - OLD.redirect_to_primary');
        try {
          await expect(L.adoptClientHost(conn, H, ID)).rejects.toThrow(/the row read back is not the row as it stood with the id and the adoption mark added — nothing was committed/);
          expect(await whole()).toEqual(before);
          await conn.query('DROP TRIGGER yc_test_hosts_moves');
          await L.adoptClientHost(conn, H, ID);
          const attached = await whole();
          await conn.query('CREATE TRIGGER yc_test_hosts_moves BEFORE UPDATE ON hosts FOR EACH ROW SET NEW.redirect_to_primary = 1 - OLD.redirect_to_primary');
          await expect(L.releaseClientHost(conn, H, ID)).rejects.toThrow(/the row read back is not the row as it stood with the id and the adoption mark cleared — nothing was committed/);
          expect(await whole()).toEqual(attached);
        } finally { await conn.query('DROP TRIGGER IF EXISTS yc_test_hosts_moves'); }
      });

      test('a write that leaves the mark unset, or uncleared, is read back and refused: the mark is part of what each read-back holds', async () => {
        await host(H, 'public', 'active', 7, 0, null, 0);
        const before = await whole();
        // the server undoes the mark on the very UPDATE each function sends (a trigger stands in for whatever could)
        await conn.query('DROP TRIGGER IF EXISTS yc_test_hosts_moves');
        await conn.query('CREATE TRIGGER yc_test_hosts_moves BEFORE UPDATE ON hosts FOR EACH ROW SET NEW.cf_adopted_at = OLD.cf_adopted_at');
        try {
          await expect(L.adoptClientHost(conn, H, ID)).rejects.toThrow(/the row read back is not the row as it stood with the id and the adoption mark added — nothing was committed/);
          expect(await whole()).toEqual(before);
          await conn.query('DROP TRIGGER yc_test_hosts_moves');
          await L.adoptClientHost(conn, H, ID);
          const attached = await whole();
          await conn.query('CREATE TRIGGER yc_test_hosts_moves BEFORE UPDATE ON hosts FOR EACH ROW SET NEW.cf_adopted_at = OLD.cf_adopted_at');
          await expect(L.releaseClientHost(conn, H, ID)).rejects.toThrow(/the row read back is not the row as it stood with the id and the adoption mark cleared — nothing was committed/);
          expect(await whole()).toEqual(attached);
        } finally { await conn.query('DROP TRIGGER IF EXISTS yc_test_hosts_moves'); }
      });

      test('releaseRefusal, row by row', () => {
        const row = (o) => ({ id: 3, hostname: H, role: 'public', status: 'active', cf_custom_hostname_id: ID, cf_adopted_at: new Date('2026-12-01T09:30:00Z'), ...o });
        expect(L.releaseRefusal(row({ cf_adopted_at: null }))).toMatch(/was NOT adopted \(id 3: no cf_adopted_at\).* taken out by hostname remove$/);
        expect(L.releaseRefusal(row({ cf_custom_hostname_id: null, cf_adopted_at: null }))).toMatch(/nothing to release/);
        expect(L.releaseRefusal(row({}))).toBe(null);
        expect(L.releaseRefusal(row({ role: 'PUBLIC ' }))).toBe(null);
        expect(L.releaseRefusal(null)).toMatch(/no hosts row/);
        expect(L.releaseRefusal(row({ status: 'pending' }))).toMatch(/not active/);
        expect(L.releaseRefusal(row({ status: 'off' }))).toMatch(/not active/);
        // the mark with NO id: the sentence add --adopt says of it — not "nothing to release", which is a row never attached
        expect(L.releaseRefusal(row({ cf_custom_hostname_id: null }))).toBe(`${H} (id 3) carries the adoption mark (cf_adopted_at) and no custom hostname id — not a state this script writes. Look at the row before anything is added to it`);
        expect(L.releaseRefusal(row({ role: 'portal', cf_custom_hostname_id: null }))).toBe(L.releaseRefusal(row({ cf_custom_hostname_id: null })));
        expect(L.markWithoutId(row({ cf_custom_hostname_id: null }))).toBe(L.releaseRefusal(row({ cf_custom_hostname_id: null })));
        expect([L.markWithoutId(row({})), L.markWithoutId(row({ cf_custom_hostname_id: null, cf_adopted_at: null })), L.markWithoutId(null)]).toEqual([null, null, null]);
        expect(L.releaseRefusal(row({ role: 'app' }))).toMatch(/role 'app'/);
        expect(L.releaseRefusal(row({ role: 'staff' }))).toMatch(/role 'staff' \(id 3\), not a client hostname$/);
      });

      // ── hosts-s12: an ACTIVE PORTAL row is adopted, and released, exactly as a public one is ──
      const PORTALS = [
        ['the firm\'s portal row (no brand)', null],
        ['a brand\'s portal row', 7],
      ];

      test.each(PORTALS)('adoptClientHost on %s: the same ONE statement — the id and the adoption mark, and nothing else of the row; it stays an ACTIVE PORTAL row of its owner; a second run writes nothing', async (_n, brandId) => {
        await host('other.brand-site.test', 'public', 'active', 7, 1);
        await host(H, 'portal', 'active', brandId);
        const before = await whole();
        const otherBefore = await whole('other.brand-site.test');
        expect(await L.planAdoption(conn, H)).toMatchObject({ already: false, row: { hostname: H, status: 'active', role: 'portal' } });
        const sent = [];
        const seen = { ...conn, query: async (sql, params) => { if (/^(UPDATE|INSERT|DELETE)/.test(sql)) sent.push(sql); return conn.query(sql, params); } };
        const r = await L.adoptClientHost(seen, H, ID);
        expect(r.wrote).toBe('id');
        expect(sent).toEqual(["UPDATE hosts SET cf_custom_hostname_id = ?, cf_adopted_at = UTC_TIMESTAMP() WHERE id = ? AND status = 'active' AND cf_custom_hostname_id IS NULL AND cf_adopted_at IS NULL"]);
        const after = await whole();
        expect(after.cf_custom_hostname_id).toBe(ID);
        expect(after.cf_adopted_at).toBeInstanceOf(Date);
        expect(L.isAdopted(r.row)).toBe(true);
        expect(butId(after)).toEqual(butId(before));
        expect(after).toMatchObject({ status: 'active', role: 'portal', is_primary: 0, redirect_to_primary: 0, brand_id: brandId });
        expect(await whole('other.brand-site.test')).toEqual(otherBefore);
        expect(await L.planAdoption(conn, H)).toMatchObject({ already: true, row: { role: 'portal' } });
        const again = await L.adoptClientHost(conn, H, ID);
        expect(again.wrote).toBe(false);
        expect(await whole()).toEqual(after);
        await nothingHeld();
      });

      test.each(PORTALS)('releaseClientHost on %s: ONE statement clears the id AND the mark — the row STAYS an ACTIVE PORTAL row of its owner; a second run writes nothing', async (_n, brandId) => {
        await host(H, 'portal', 'active', brandId, 0, ID);
        await mark();
        const before = await whole();
        const sent = [];
        const seen = { ...conn, query: async (sql, params) => { if (/^(UPDATE|INSERT|DELETE)/.test(sql)) sent.push(sql); return conn.query(sql, params); } };
        const r = await L.releaseClientHost(seen, H, ID);
        expect(r.wrote).toBe(true);
        expect(sent).toEqual(["UPDATE hosts SET cf_custom_hostname_id = NULL, cf_adopted_at = NULL WHERE id = ? AND status = 'active' AND cf_custom_hostname_id = ? AND cf_adopted_at IS NOT NULL"]);
        const after = await whole();
        expect(after.cf_custom_hostname_id).toBe(null);
        expect(after.cf_adopted_at).toBe(null);
        expect(butId(after)).toEqual(butId(before));
        expect(after).toMatchObject({ status: 'active', role: 'portal', brand_id: brandId });
        // the released row: an active portal row with no id and no mark — the no-op, not a refusal
        const again = await L.releaseClientHost(conn, H, ID);
        expect(again).toMatchObject({ wrote: false, row: { status: 'active', role: 'portal' } });
        expect(await whole()).toEqual(after);
        await nothingHeld();
      });

      test.each([
        ['an OFF portal row', () => host(H, 'portal', 'off', 7, 0, ID), /^book\.client-firm\.test is a portal row with status 'off' \(id \d+\), not active — release is the undo of an adoption and leaves an ACTIVE row behind — nothing was written$/],
        ['an active portal row that holds an id and NO mark', () => host(H, 'portal', 'active', 7, 0, ID), /^book\.client-firm\.test is an active portal row that holds a custom hostname id and no adoption mark \(id \d+: no cf_adopted_at\) — not a state this script writes, and none undoes it: look at the row in the SU db console — nothing was written$/],
        ['an adopted portal row that holds another id than the run read', async () => { await host(H, 'portal', 'active', null, 0, ID2); await mark(); }, /holds another custom hostname id than this run read — it changed under the run; run the stage again; nothing was written/],
        ['an adopted portal row switched off by hand', async () => { await host(H, 'portal', 'off', 7, 0, ID); await mark(); }, /carries the adoption mark \(cf_adopted_at\) and its row has status 'off' \(id \d+\), not active — a state no stage of this script writes/],
      ])('releaseClientHost on a portal row refused, nothing written: %s', async (_n, setup, re) => {
        await setup();
        await refused(() => L.releaseClientHost(conn, H, ID), re);
      });

      test('releaseRefusal, clientRowRefusal and removalRefusal of a PORTAL row, row by row: the adoption mark is what makes it a custom hostname', () => {
        const row = (o) => ({ id: 3, hostname: H, role: 'portal', status: 'active', cf_custom_hostname_id: ID, cf_adopted_at: new Date('2026-12-01T09:30:00Z'), ...o });
        const plain = row({ cf_custom_hostname_id: null, cf_adopted_at: null });
        // release: an adopted active portal row, and no other
        expect(L.releaseRefusal(row({}))).toBe(null);
        expect(L.releaseRefusal(row({ role: 'PORTAL ' }))).toBe(null);
        expect(L.releaseRefusal(plain)).toBe(`${H} is an active portal row with no custom hostname id (id 3) — it is not attached as a custom hostname: nothing to release`);
        expect(L.releaseRefusal(row({ cf_adopted_at: null }))).toMatch(/an active portal row that holds a custom hostname id and no adoption mark \(id 3: no cf_adopted_at\)/);
        expect(L.releaseRefusal(row({ cf_adopted_at: null }))).not.toMatch(/hostname remove/);
        expect(L.releaseRefusal(row({ status: 'off', cf_adopted_at: null }))).toBe(`${H} is a portal row with status 'off' (id 3), not active — release is the undo of an adoption and leaves an ACTIVE row behind`);
        expect(L.releaseRefusal(row({ status: 'off' }))).toMatch(/carries the adoption mark .* not active — a state no stage of this script writes/);
        // is it a client hostname's row at all (hostname status): only with the mark
        expect(L.clientRowRefusal(row({}))).toBe(null);
        expect(L.clientRowRefusal(plain)).toBe(`${H} is a hosts row with role 'portal' (id 3), not a client hostname`);
        // an id WITHOUT the mark: the sentence release says, in status and remove too
        expect(L.clientRowRefusal(row({ cf_adopted_at: null }))).toBe(`${H} is an active portal row that holds a custom hostname id and no adoption mark (id 3: no cf_adopted_at) — not a state this script writes, and none undoes it: look at the row in the SU db console`);
        expect(L.clientRowRefusal(row({ cf_adopted_at: null }))).toBe(L.releaseRefusal(row({ cf_adopted_at: null })));
        expect(L.clientRowRefusal(row({ cf_adopted_at: null, status: 'off' }))).toBe(`${H} is a hosts row with role 'portal' (id 3), not a client hostname`);
        expect(L.clientRowRefusal(row({ role: 'app' }))).toBe(`${H} is a hosts row with role 'app' (id 3), not a client hostname`);
        // remove: an adopted portal row is told release — and nothing about a road it never had; one without the mark is not a client hostname
        const no = L.removalRefusal(row({}));
        expect(no).toBe(`${H} is an ADOPTED portal host (id 3: cf_adopted_at is set) — a portal row attached as a custom hostname. Its row is NEVER switched off by this script. It is taken off the platform by hostname release, which deletes the custom hostname and leaves the row active and reached by nothing; switching the row off afterwards is the portal undo of the runbook ("A portal host"), in the SU db console`);
        expect(no).not.toMatch(/domain mapping|every link sent on it|served before/);
        expect(L.removalRefusal(plain)).toBe(`${H} is a hosts row with role 'portal' (id 3), not a client hostname`);
        expect(L.removalRefusal(row({ status: 'off' }))).toMatch(/carries the adoption mark/);
        // …and the public wording did not move
        expect(L.removalRefusal(row({ role: 'public' }))).toMatch(/^book\.client-firm\.test is an ADOPTED host \(id 3: cf_adopted_at is set\) — a host the app served before it was attached as a custom hostname\. Its row is NEVER switched off by this script: the name would go on arriving with no active row/);
      });

      test.each(PORTALS)('switchOffClientHost never touches %s — adopted (told release) or not (not a client hostname); nothing written', async (_n, brandId) => {
        await host(H, 'portal', 'active', brandId, 0, ID);
        await mark();
        await refused(() => L.switchOffClientHost(conn, H), /is an ADOPTED portal host \(id \d+: cf_adopted_at is set\) — .* taken off the platform by hostname release.* — nothing was written$/);
        await conn.query('UPDATE hosts SET cf_custom_hostname_id = NULL, cf_adopted_at = NULL WHERE hostname = ?', [H]);
        await refused(() => L.switchOffClientHost(conn, H), /is a hosts row with role 'portal' \(id \d+\), not a client hostname — nothing was written$/);
      });

      test.each(PORTALS)('planClientHost (plain hostname add) on %s: refused, and an ACTIVE portal row is told --adopt; an adopted one that there is nothing to add', async (_n, brandId) => {
        await host(H, 'portal', 'active', brandId);
        for (const asBrand of [brandId, brandId == null ? 7 : null]) {
          await refused(() => L.planClientHost(conn, H, asBrand), /^book\.client-firm\.test is an active portal row \(id \d+\) — plain hostname add writes a PUBLIC client hostname, born pending, and a host has one role\. A portal row is attached AS IT STANDS by hostname add --adopt, which writes the id and the adoption mark and nothing else; nothing was written$/);
        }
        await refused(() => L.ensureClientHost(conn, H, brandId, ID), /is an active portal row \(id \d+\) — plain hostname add writes a PUBLIC client hostname/);
        await L.adoptClientHost(conn, H, ID);
        await refused(() => L.planClientHost(conn, H, brandId), /^book\.client-firm\.test is an ADOPTED portal host \(id \d+, status 'active': cf_adopted_at is set\) — a portal row attached as a custom hostname: there is nothing to add, and this stage writes nothing to such a row\. hostname status says where it stands; its way off the platform is hostname release; nothing was written$/);
        // a portal row that is not active is not told --adopt (it would be refused there too): a host has one role
        await conn.query("UPDATE hosts SET cf_custom_hostname_id = NULL, cf_adopted_at = NULL, status = 'off' WHERE hostname = ?", [H]);
        await refused(() => L.planClientHost(conn, H, brandId), /is already a hosts row with role 'portal' \(id \d+\) — a host has one role; nothing was written$/);
      });

      test('the real lib/publicHosts: an adopted PORTAL host is the same portal host of its brand before, while attached and after the release — and never a public host', async () => {
        const publicHosts = require('../lib/publicHosts');
        const read = async () => { publicHosts._test({ db: conn, resetCache: true }); await publicHosts.prime(); return { list: publicHosts.list(), portals: publicHosts.portalHosts(), isPortal: publicHosts.isPortal(H), brand: publicHosts.brandOfHost(H) }; };
        try {
          await host(H, 'portal', 'active', 7);
          const before = await read();
          expect(before).toEqual({ list: [], portals: [H], isPortal: true, brand: 7 });
          await L.adoptClientHost(conn, H, ID);
          expect(await read()).toEqual(before);
          await L.releaseClientHost(conn, H, ID);
          expect(await read()).toEqual(before);
        } finally { publicHosts._test({ db: null, resetCache: true }); }
      });

      test('the real lib/publicHosts: an adopted host is the owner\'s public host before, while attached and after the release — it never leaves the list', async () => {
        const publicHosts = require('../lib/publicHosts');
        const read = async () => { publicHosts._test({ db: conn, resetCache: true }); await publicHosts.prime(); return { list: publicHosts.list(), primary: publicHosts.primaryFor(7), brand: publicHosts.brandOfHost(H) }; };
        try {
          await host(H, 'public', 'active', 7, 1);
          const before = await read();
          expect(before).toMatchObject({ list: [H], primary: H, brand: 7 });
          await L.adoptClientHost(conn, H, ID);
          expect(await read()).toEqual(before);
          await L.releaseClientHost(conn, H, ID);
          expect(await read()).toEqual(before);
        } finally { publicHosts._test({ db: null, resetCache: true }); }
      });
    });

    // ── the stages, through main() ────────────────────────────────────────────
    // ─────────────────────────────────────────────────────────────────────────
    describe('the tenant registry: a hosts write claims the name in the same transaction (tenancy T8)', () => {
      const REG = L.TEST_REGISTRY;
      const APP = 'firm.example-platform.test';
      const regRows = async () => (await conn.query(`SELECT hostname, tenant_id, role, kind, status FROM \`${REG}\`.tenant_hosts ORDER BY hostname`))[0];
      const regOf = async (h) => (await regRows()).find((r) => r.hostname === h) || null;
      const hold = (hostname, tenantId, role = 'public', status = 'active', kind = 'custom') => conn.query(`INSERT INTO \`${REG}\`.tenant_hosts (hostname, tenant_id, role, kind, status) VALUES (?, ?, ?, ?, ?)`, [hostname, tenantId, role, kind, status]);
      const two = () => testDb.rebuildRegistry(conn, [{ id: 1, slug: 'firm-one', dbName: L.TEST_DB }, { id: 2, slug: 'firm-two', dbName: 'firm_two_db' }]);
      const reg = () => L.readRegistry(conn, REG, ZONE);
      /** fn refuses with `re`, twice, and leaves BOTH tables as they were, no transaction open */
      const refusedBoth = async (fn, re) => {
        const before = [await rows(), await regRows()];
        await expect(fn()).rejects.toThrow(re);
        await expect(fn()).rejects.toBeInstanceOf(L.Stop);
        expect([await rows(), await regRows()]).toEqual(before);
        await nothingHeld();
      };
      /** the six writes, each on a fresh name: [what, the registry row it leaves, the write] */
      const WRITES = [
        ['ensureAppHost', APP, { role: 'app', kind: 'platform', status: 'active' }, (r) => L.ensureAppHost(conn, APP, r)],
        ['ensurePublicHost', 'brand-site.test', { role: 'public', kind: 'custom', status: 'active' }, (r) => L.ensurePublicHost(conn, 'brand-site.test', 7, r)],
        ['ensurePortalHost', 'portal.example-platform.test', { role: 'portal', kind: 'platform', status: 'active' }, (r) => L.ensurePortalHost(conn, 'portal.example-platform.test', null, r)],
        ['ensureClientHost', H, { role: 'public', kind: 'custom', status: 'pending' }, (r) => L.ensureClientHost(conn, H, 7, ID, r)],
      ];

      describe('readRegistry: is there one, and which tenant is this database', () => {
        test('no such schema, asked by an account that could see it: { on: false } — and every write then writes its hosts row alone', async () => {
          const r = await reg();
          expect(r).toEqual({ on: false });
          for (const [, name, , write] of WRITES) {
            const w = await write(r);
            expect(w.registry).toBe('off');
            expect((await rowOf(name)).hostname).toBe(name);
          }
        });

        test('the registry names this database: its tenant, the schema and the app zone', async () => {
          await two();
          expect(await reg()).toEqual({ on: true, name: REG, zone: ZONE, tenant: { id: 1, slug: 'firm-one', status: 'active' } });
          expect(Object.isFrozen(await reg())).toBe(true);
        });

        test('a registry that names no tenant for this database: a Stop — a hosts row is written only for a tenant the registry knows', async () => {
          await testDb.rebuildRegistry(conn, [{ id: 2, slug: 'firm-two', dbName: 'firm_two_db' }]);
          await expect(reg()).rejects.toThrow(/names no tenant for the database this run is connected to.*Nothing was written/);
          await expect(reg()).rejects.toBeInstanceOf(L.Stop);
        });

        test('a schema of that name without a tenants table is not the registry: a Stop, never "no registry"', async () => {
          await testDb.rebuildRegistry(conn);
          // tenant_migrations holds a foreign key to tenants (scripts/ycMasterCreate.js ddl()): it goes first
          await conn.query(`DROP TABLE IF EXISTS \`${REG}\`.tenant_migrations`);
          await conn.query(`DROP TABLE \`${REG}\`.tenant_credentials`);
          await conn.query(`DROP TABLE \`${REG}\`.tenant_hosts`);
          await conn.query(`DROP TABLE \`${REG}\`.tenants`);
          await expect(reg()).rejects.toThrow(/exists and has no tenants table/);
        });

        test.each(['Yc_Master', 'yc-master', 'yc_master`; DROP', ''])('a schema name that is not lower-case [a-z0-9_] is refused before any statement: %j', async (name) => {
          await expect(L.readRegistry(conn, name, ZONE)).rejects.toThrow(/registry schema name .* is not lower-case/);
        });

        describe('an account that cannot see the registry gets the same "denied" whether the schema exists or not: never read as "no registry"', () => {
          const USER = 'fd_reg_probe';
          let narrow;
          const open = async (grants) => {
            await conn.query(`DROP USER IF EXISTS '${USER}'@'localhost'`);
            await conn.query(`CREATE USER '${USER}'@'localhost'`);
            await conn.query(`GRANT ALL ON \`${L.TEST_DB}\`.* TO '${USER}'@'localhost'`);
            for (const g of grants) await conn.query(`GRANT ${g} ON \`${REG}\`.* TO '${USER}'@'localhost'`);
            const url = new URL(URL_);
            narrow = await require('mysql2/promise').createConnection({ host: url.hostname, port: Number(url.port), user: USER, database: L.TEST_DB, timezone: 'Z' });
            await L.sessionSetup(narrow);
          };
          afterEach(async () => {
            if (narrow) await narrow.end().catch(() => {});
            narrow = null;
            await conn.query(`DROP USER IF EXISTS '${USER}'@'localhost'`);
          });

          test('no privilege on it, the schema THERE: a Stop naming the account', async () => {
            await two();
            await open([]);
            await expect(L.readRegistry(narrow, REG, ZONE)).rejects.toThrow(/this database account cannot read the tenant registry yc_frontdoor_test_registry — .*admin_user=<account> admin_password=.*Nothing was written/);
            await expect(L.readRegistry(narrow, REG, ZONE)).rejects.toBeInstanceOf(L.Stop);
          });

          test('no privilege on it, the schema NOT there: the same Stop', async () => {
            await open([]);
            await expect(L.readRegistry(narrow, REG, ZONE)).rejects.toThrow(/this database account cannot read the tenant registry/);
          });

          test('it may read the registry and not write it: the write is refused and the HOSTS row is rolled back with it', async () => {
            await two();
            await open(['SELECT']);
            const r = await L.readRegistry(narrow, REG, ZONE);
            expect(r.tenant.id).toBe(1);
            await expect(L.ensureAppHost(narrow, APP, r)).rejects.toThrow(/may read the tenant registry .* and not write it — the hosts row is not written without its registry row.*Nothing was written/);
            expect(await rows()).toEqual([]);
            expect(await regRows()).toEqual([]);
          });
        });
      });

      describe('a free name: the hosts row and the registry row, both or neither', () => {
        beforeEach(two);

        test.each(WRITES)('%s writes %s into both tables, this tenant\'s', async (_n, name, want, write) => {
          const w = await write(await reg());
          expect(w.registry).toBe('insert');
          expect((await rowOf(name)).status).toBe(want.status);
          expect(await regOf(name)).toEqual({ hostname: name, tenant_id: 1, ...want });
          await nothingHeld();
        });

        test.each(WRITES)('%s again: nothing written to either, and the registry says none', async (_n, name, want, write) => {
          await write(await reg());
          const before = [await rows(), await regRows()];
          const w = await write(await reg());
          expect([w.wrote, w.registry]).toEqual([false, 'none']);
          expect([await rows(), await regRows()]).toEqual(before);
        });

        test.each(WRITES)('%s on a hosts row written BEFORE the registry existed: the hosts row is left and its registry row is made', async (_n, name, want, write) => {
          await write({ on: false });
          expect(await regOf(name)).toBe(null);
          const before = await rows();
          const w = await write(await reg());
          expect([w.wrote, w.registry]).toEqual([false, 'insert']);
          expect(await rows()).toEqual(before);
          expect(await regOf(name)).toEqual({ hostname: name, tenant_id: 1, ...want });
        });

        test('a new registry row needs the app zone (platform | custom): without it the write is refused and no hosts row is left', async () => {
          const r = await L.readRegistry(conn, REG, null);
          await refusedBoth(() => L.ensurePublicHost(conn, 'brand-site.test', 7, r), /has no row in the tenant registry .* FRONT_DOOR_APP_ZONE is not in the config file\. Nothing was written/);
        });

        test('a name the registry\'s own CHECK refuses (a last label of digits) is a Stop naming the CHECK', async () => {
          // no stage hands such a name on (lib isHostname refuses it first); the registry's CHECK is the second gate, asked directly
          expect(L.isHostname('firm.example.123')).toBe(false);
          const r = await reg();
          await host('firm.example.123', 'app', 'active', null);
          await conn.query('START TRANSACTION');
          await expect(L.syncRegistryHost(conn, r, 'firm.example.123', 'app', 'active')).rejects.toThrow(/the tenant registry .* refuses firm\.example\.123 \(a CHECK of tenant_hosts.*nothing was committed/);
          await conn.query('ROLLBACK');
          expect(await regRows()).toEqual([]);
        });

        test('a client hostname through its life: pending → active → off, the registry row following in each transaction, the name still this tenant\'s when off', async () => {
          const r = await reg();
          await L.ensureClientHost(conn, H, 7, ID, r);
          expect((await regOf(H)).status).toBe('pending');
          const a = await L.activateClientHost(conn, H, ID, r);
          expect([a.wrote, a.registry]).toEqual([true, 'status']);
          expect([(await rowOf()).status, (await regOf(H)).status]).toEqual(['active', 'active']);
          expect((await L.activateClientHost(conn, H, ID, r)).registry).toBe('none');
          const o = await L.switchOffClientHost(conn, H, r);
          expect([o.wrote, o.registry]).toEqual([true, 'status']);
          expect([(await rowOf()).status, await regOf(H)]).toEqual(['off', { hostname: H, tenant_id: 1, role: 'public', kind: 'custom', status: 'off' }]);
          expect((await L.switchOffClientHost(conn, H, r)).registry).toBe('none');
          await nothingHeld();
        });

        test('switching off a name that has no hosts row touches nothing in the registry', async () => {
          await hold(H, 1, 'public', 'active');
          const o = await L.switchOffClientHost(conn, H, await reg());
          expect([o.wrote, o.registry]).toEqual([false, null]);
          expect((await regOf(H)).status).toBe('active');
        });

        test('an off row whose registry row still reads active (a removal by an account that could not write it): the next switch-off finishes it', async () => {
          await L.ensureClientHost(conn, H, 7, ID, await reg());
          await L.switchOffClientHost(conn, H, undefined);
          expect([(await rowOf()).status, (await regOf(H)).status]).toEqual(['off', 'pending']);
          const o = await L.switchOffClientHost(conn, H, await reg());
          expect([o.wrote, o.registry]).toEqual([false, 'status']);
          expect((await regOf(H)).status).toBe('off');
        });
      });

      describe('a name ANOTHER tenant holds is refused by every write, whatever the status of its row there — and no hosts row is left', () => {
        beforeEach(two);
        const RE = /belongs to ANOTHER tenant in the tenant registry \(yc_frontdoor_test_registry\.tenant_hosts: tenant 2, status '\w+'; this database is tenant 1\) — a host name has one owner.*Nothing was written/;

        test.each(WRITES.flatMap(([n, name, , write]) => ['active', 'pending', 'off'].map((st) => [n, st, name, write])))('%s, the other tenant\'s row %s', async (_n, st, name, write) => {
          await hold(name, 2, 'public', st);
          const r = await reg();
          await refusedBoth(() => write(r), RE);
          expect(await rowOf(name)).toBe(null);
          expect((await regOf(name)).tenant_id).toBe(2);
        });

        test('activation and switch-off of a row whose name the registry gives to another tenant: refused, the hosts row as it stood', async () => {
          await host(H, 'public', 'pending', 7, 0, ID);
          await hold(H, 2);
          const r = await reg();
          await refusedBoth(() => L.activateClientHost(conn, H, ID, r), RE);
          await refusedBoth(() => L.switchOffClientHost(conn, H, r), RE);
          expect((await rowOf()).status).toBe('pending');
        });

        test('the read-only plan refuses the same, so a CHECK stops where --apply would', async () => {
          await hold(H, 2);
          await expect(L.planRegistryHost(conn, await reg(), H, 'public', 'pending')).rejects.toThrow(RE);
        });

        test('two runs, one name, two tenants at the same moment: the registry\'s primary key lets one through', async () => {
          // the other tenant's run holds its uncommitted row; this one waits out its lock and writes nothing
          await other.query('START TRANSACTION');
          await other.query(`INSERT INTO \`${REG}\`.tenant_hosts (hostname, tenant_id, role, kind, status) VALUES (?, 2, 'app', 'platform', 'active')`, [APP]);
          const r = await reg();
          const waited = await L.ensureAppHost(conn, APP, r).catch((e) => e);
          expect(waited).toBeInstanceOf(L.RegistryStop);
          expect([waited.retry, waited.message]).toEqual([true, expect.stringMatching(/the tenant registry yc_frontdoor_test_registry could not be written for firm\.example-platform\.test \(ER_LOCK_WAIT_TIMEOUT\) — another run holds the name's row there at this moment: run the stage again\. Nothing was committed/)]);
          await other.query('COMMIT');
          expect(await rowOf(APP)).toBe(null);
          await expect(L.ensureAppHost(conn, APP, r)).rejects.toThrow(RE);
          expect(await rowOf(APP)).toBe(null);
        }, 30000);
      });

      test('this tenant holds the name under ANOTHER role: refused, nothing written — a host has one role in both tables', async () => {
        await two();
        await hold(APP, 1, 'portal', 'active', 'platform');
        const r = await reg();
        await refusedBoth(() => L.ensureAppHost(conn, APP, r), /is this tenant's in the tenant registry under role 'portal', not 'app'.*Nothing was written/);
        expect(await rowOf(APP)).toBe(null);
      });

      test('the plan, read-only: what --apply would do, and no lock left', async () => {
        await two();
        const r = await reg();
        expect(await L.planRegistryHost(conn, { on: false }, H, 'public', 'pending')).toEqual({ action: 'off' });
        expect(await L.planRegistryHost(conn, undefined, H, 'public', 'pending')).toEqual({ action: 'off' });
        expect(await L.planRegistryHost(conn, r, H, 'public', 'pending')).toEqual({ action: 'insert', kind: 'custom' });
        expect(await L.planRegistryHost(conn, r, APP, 'app', 'active')).toEqual({ action: 'insert', kind: 'platform' });
        await hold(H, 1, 'public', 'pending');
        expect((await L.planRegistryHost(conn, r, H, 'public', 'pending')).action).toBe('none');
        expect(await L.planRegistryHost(conn, r, H, 'public', 'active')).toMatchObject({ action: 'status', from: 'pending' });
        await expect(L.planRegistryHost(conn, r, H, 'staff', 'active')).rejects.toThrow(/not a role and a status/);
        await expect(L.planRegistryHost(conn, r, H, 'public', 'Active')).rejects.toThrow(/not a role and a status/);
        await nothingHeld();
      });
    });

    describe('hostname add | status | remove (main), Cloudflare the stand-in', () => {
      const PZ = 'client-hosts.test';
      const API_TOKEN = 'stub-api-token-' + 'T'.repeat(30);
      const CMD = 'node scripts/frontDoor.js';
      const RECORD = `${H}  CNAME  hosts.${PZ}`;
      let stub; let port; let pz; let texts; let childEnvs;
      beforeEach(async () => {
        stub = S.createStub({ accountId: ACCOUNT, otherAccountId: OTHER });
        port = await stub.listen();
        pz = stub.addSaasZone(PZ, { token: API_TOKEN });
        pz.routes.push({ id: '1'.repeat(32), pattern: '*/*', script: 'yc-front-door' });
        texts = [];
        childEnvs = [];
        await setMode('accept');
        // a pending client hostname, asked through the front door: the app refuses a host it has no active row for
        stub.app.on = unknownHost();
      });
      const setMode = async (m) => {
        await conn.query("DELETE FROM app_settings WHERE `key` = 'front_door_mode'");
        if (m != null) await conn.query("INSERT INTO app_settings (`key`, `value`, is_secret) VALUES ('front_door_mode', ?, 0)", [m]);
      };
      const unknownHost = (bend = true) => ({ key: 'never-sent', host: H, kind: 'public', mode: 'accept', throughHost: `127.0.0.1:${port}`, cache: null, unknownHost: bend });
      const viaHost = (r) => r.reqs.filter((q) => !q.url.startsWith('/client/v4'));
      afterEach(async () => {
        await stub.close();
        // every child the stages spawned (git under --apply, wrangler for its token, gcloud for the mode) got an environment without the API token
        for (const c of childEnvs) {
          expect(typeof c.env).toBe('object');
          expect(Object.keys(c.env)).not.toContain('FRONT_DOOR_CF_API_TOKEN');
          expect(Object.keys(c.env)).not.toContain('CF_FULL_ACCESS_TOKEN');
          expect(Object.keys(c.env)).not.toContain('FRONT_DOOR_CF_ZONE_TOKEN');
          expect(JSON.stringify(c.env)).not.toContain(API_TOKEN);
        }
        // whatever the stages printed, the API token was in none of it
        for (const t of texts) { expect(t).not.toContain(API_TOKEN); expect(t).not.toContain('TTTT'); }
      });
      const configFile = () => {
        const f = path.join(makeTmpDir('yc-fd-saas-'), 'front-door.env');
        fs.writeFileSync(f, `CLOUDFLARE_ACCOUNT_ID=${ACCOUNT}\nFRONT_DOOR_OTHER_ACCOUNT_ID=${OTHER}\nWRANGLER_VERSION=4.168.0\nFRONT_DOOR_APP_ZONE=${ZONE}\nFRONT_DOOR_PLATFORM_ZONE=${PZ}\n`);
        return f;
      };
      /**
       * One stage through main(): the REAL connection; git and wrangler at the
       * script's seam; every request bridged to the stand-in. `git` bends the
       * tree check, `wrap` one request, `wrapConn` the connection.
       */
      // `mapping`: what gcloud says of the name's Cloud Run domain mapping — its own road to the app (S5e): 'none' (the
      // default: a client hostname has none) | 'own' | 'unread' | 'notready' | 'other'. `dns`: the script's DNS seam;
      // a question nobody answered fails the test that asked it.
      // 'none' is gcloud's answer for a mapping that does not exist, word for word as read on 2026-12-16; the three
      // 'vague-…' answers also say "not found" and are NOT that answer — another host, another kind, no resource named
      // `beta`: is gcloud's beta component installed ('ok' | 'missing' | 'unread') — asked before any `gcloud beta`
      const notFound = (resource, kind) => ({ code: 1, stderr: `ERROR: (gcloud.beta.run.domain-mappings.describe) NOT_FOUND: Resource '${resource}' of kind '${kind}' in region 'us-east1' with project ID 'example-project' does not exist.\n` });
      const mappingAnswer = (mapping, name) => {
        if (mapping === 'none') return notFound(name, 'DOMAIN_MAPPING');
        if (mapping === 'vague-host') return notFound('x.' + name, 'DOMAIN_MAPPING');
        if (mapping === 'vague-kind') return notFound(name, 'SERVICE');
        if (mapping === 'vague-bare') return { code: 1, stderr: 'ERROR: (gcloud.beta.run.domain-mappings.describe) NOT_FOUND: Resource not found\n' };
        if (mapping === 'unread') return { code: 1, stderr: 'ERROR: (gcloud.beta.run.domain-mappings.describe) You do not currently have an active account selected.\n' };
        const cond = (type, ok) => ({ type, status: ok ? 'True' : 'Unknown' });
        return { stdout: JSON.stringify({ spec: { routeName: mapping === 'other' ? 'another-service' : 'svpcac' }, status: { conditions: [cond('Ready', mapping !== 'notready'), cond('CertificateProvisioned', mapping !== 'notready')] } }) };
      };
      const noDns = async (servers, name, type) => { unstubbed.push(`dns ${type} ${name}`); throw new Error('UNSTUBBED dns ' + name); };
      async function run(argv, { git = {}, wrap = null, wrapConn = null, env = { FRONT_DOOR_CF_API_TOKEN: API_TOKEN }, gcloud = 'ok', serviceEnv = [], mapping = 'none', dns = noDns, beta = 'ok' } = {}) {
        const calls = [];
        const runChild = async (cmd, args, opts = {}) => {
          const line = [cmd, ...args].join(' ');
          calls.push(line);
          childEnvs.push({ cmd, env: opts.env });
          const done = (a) => ({ code: 0, signal: null, timedOut: false, stdout: '', stderr: '', ms: 1, ...a });
          if (cmd === 'git') {
            if (/ rev-parse --short HEAD$/.test(line)) return done({ stdout: 'abc1234\n' });
            if (/ status --porcelain /.test(line)) return done({ stdout: git.dirty ? ' M scripts/frontDoor.js\n' : '' });
            if (/ fetch --quiet origin main$/.test(line)) return done({});
            if (/ merge-base --is-ancestor HEAD refs\/remotes\/origin\/main$/.test(line)) return done({ code: git.unlanded ? 1 : 0 });
          }
          if (/auth token --json$/.test(line)) return done({ stdout: JSON.stringify({ type: 'oauth', token: TOKEN }) });
          if (cmd === 'gcloud' && /run services describe svpcac/.test(line)) {
            if (gcloud !== 'ok') return done({ code: 1, stderr: 'ERROR: (gcloud.run.services.describe) You do not currently have an active account selected.\n' });
            return done({ stdout: JSON.stringify({ status: { url: ORIGIN }, metadata: { annotations: { 'run.googleapis.com/urls': JSON.stringify([ORIGIN]) } }, spec: { template: { spec: { containers: [{ env: serviceEnv }] } } } }) });
          }
          if (line === 'gcloud info --format=json(installation.components)') {
            if (beta === 'unread') return done({ code: 1, stderr: 'ERROR: gcloud crashed (OSError)\n' });
            return done({ stdout: JSON.stringify({ installation: { components: Object.fromEntries(['bq', 'core', 'gsutil', ...(beta === 'ok' ? ['beta'] : [])].map((c) => [c, '2026.12.01'])) } }) });
          }
          if (cmd === 'gcloud' && /^gcloud beta run domain-mappings describe --domain \S+ /.test(line)) {
            if (beta !== 'ok') { unstubbed.push('gcloud beta was run without the component'); throw new Error('gcloud beta without the component'); }
            return done(mappingAnswer(mapping, args[args.indexOf('--domain') + 1]));
          }
          unstubbed.push('child ' + line.slice(0, 120));
          throw new Error('no rule for ' + line);
        };
        const sent = [];
        const bridge = S.bridgeRequest(port, FD.request, { sent });
        const request = wrap ? wrap(bridge) : bridge;
        const mark = stub.requests.length;
        const lines = [];
        const r = await FD.main([...argv, '--config', configFile()], { write: (s) => lines.push(s), env, runChild, request, sleep: async () => {}, connect: async () => (wrapConn ? wrapConn(conn) : conn), dns });
        const text = lines.join('\n');
        texts.push(text);
        const verdicts = lines.filter((l) => /^(GO|NO-GO) — /.test(l));
        expect(verdicts).toHaveLength(1);                                  // exactly one, and last, on every path
        expect(lines[lines.length - 1]).toBe(verdicts[0]);
        expect(r.ok).toBe(verdicts[0].startsWith('GO — '));
        await conn.query('ROLLBACK').catch(() => {});
        const reqs = stub.requests.slice(mark);
        return { ...r, text, verdict: verdicts[0], reqs, sent, calls, changing: reqs.filter((q) => q.method !== 'GET').map((q) => `${q.method} ${q.url.replace(`/client/v4/zones/${pz.id}`, '')}`) };
      }
      const add = (extra = [], o) => run(['hostname', 'add', '--host', H, '--brand', '7', ...extra], o);
      const status = (extra = [], o) => run(['hostname', 'status', '--host', H, ...extra], o);
      const remove = (extra = [], o) => run(['hostname', 'remove', '--host', H, ...extra], o);
      const cf = () => pz.saas.hostnames.find((x) => x.hostname === H) || null;
      const ready = (rec = cf()) => { rec.status = 'active'; rec.ssl.status = 'active'; delete rec.verification_errors; delete rec.ssl.validation_errors; };
      /** an active client hostname of brand 7, as add + status --apply leave it */
      const live = async ({ primary = 1 } = {}) => { stub.seedHostname(pz, H, { id: ID, status: 'active', ssl: { status: 'active', method: 'http', type: 'dv' } }); await host(H, 'public', 'active', 7, primary, ID); };

      // ── the tenant registry, through the stages ──────────────────────────────
      describe('the tenant registry through the stages: said, written, and a name another tenant holds refused before Cloudflare is asked to make anything', () => {
        const REG = L.TEST_REGISTRY;
        const regOf = async (h = H) => (await conn.query(`SELECT tenant_id, role, kind, status FROM \`${REG}\`.tenant_hosts WHERE hostname = ?`, [h]))[0][0] || null;
        const hold = (hostname, tenantId, role = 'public', status = 'active') => conn.query(`INSERT INTO \`${REG}\`.tenant_hosts (hostname, tenant_id, role, kind, status) VALUES (?, ?, ?, 'custom', ?)`, [hostname, tenantId, role, status]);
        beforeEach(() => testDb.rebuildRegistry(conn, [{ id: 1, slug: 'firm-one', dbName: L.TEST_DB }, { id: 2, slug: 'firm-two', dbName: 'firm_two_db' }]));
        const SAID = /· the tenant registry yc_frontdoor_test_registry: this database is tenant 1 \(firm-one, active\)/;

        test('add: the read-only run says what --apply writes there; --apply writes the pending row in both; status --apply turns both active; remove --apply turns both off', async () => {
          let r = await add();
          expect(r.text).toMatch(SAID);
          expect(r.text).toMatch(/· registry: --apply also writes book\.client-firm\.test as tenant 1's \(public, custom, pending\) — the name is free there/);
          expect(await regOf()).toBe(null);
          r = await add(['--apply']);
          expect(r.verdict).toMatch(/^GO — /);
          expect(r.text).toMatch(/✓ registry: book\.client-firm\.test written as tenant 1's \(pending\)/);
          expect([(await rowOf()).status, await regOf()]).toEqual(['pending', { tenant_id: 1, role: 'public', kind: 'custom', status: 'pending' }]);
          ready();
          r = await status();
          expect(r.text).toMatch(/· registry: --apply also turns the row of book\.client-firm\.test there from pending to active/);
          r = await status(['--apply']);
          expect(r.verdict).toMatch(/^GO — /);
          expect(r.text).toMatch(/✓ registry: the row of book\.client-firm\.test is active/);
          expect([(await rowOf()).status, (await regOf()).status]).toEqual(['active', 'active']);
          r = await remove();
          expect(r.text).toMatch(/· registry: --apply also turns the row of book\.client-firm\.test there from active to off/);
          r = await remove(['--apply']);
          expect(r.verdict).toMatch(/^GO — /);
          expect(r.text).toMatch(/✓ registry: the row of book\.client-firm\.test is off/);
          expect([(await rowOf()).status, await regOf()]).toEqual(['off', { tenant_id: 1, role: 'public', kind: 'custom', status: 'off' }]);
        });

        test.each([[[]], [['--apply']]])('add %j of a name ANOTHER tenant holds: NO-GO, no hosts row, and Cloudflare was sent nothing that changes anything', async (extra) => {
          await hold(H, 2);
          const r = await add(extra);
          expect(r.verdict).toMatch(/^NO-GO — book\.client-firm\.test belongs to ANOTHER tenant in the tenant registry .*tenant 2.*Nothing was written/);
          expect(r.changing).toEqual([]);
          expect(await rowOf()).toBe(null);
          expect(cf()).toBe(null);
          expect((await regOf()).tenant_id).toBe(2);
        });

        test('status --apply of a pending row whose name the registry gives to another tenant: NO-GO, the row stays pending', async () => {
          stub.seedHostname(pz, H, { id: ID, status: 'active', ssl: { status: 'active', method: 'http', type: 'dv' } });
          await host(H, 'public', 'pending', 7, 0, ID);
          await hold(H, 2);
          for (const extra of [[], ['--apply']]) {
            const r = await status(extra);
            expect(r.verdict).toMatch(/^NO-GO — book\.client-firm\.test belongs to ANOTHER tenant in the tenant registry/);
            expect((await rowOf()).status).toBe('pending');
          }
        });

        describe('a removal is never held up by the registry: the hosts row goes off, Cloudflare\'s DELETE is sent, and the run ends NO-GO naming what is left', () => {
          test('the registry gives the name to another tenant', async () => {
            await live();
            await hold(H, 2);
            const r = await remove(['--apply']);
            expect((await rowOf()).status).toBe('off');
            expect(cf()).toBe(null);
            expect(r.changing).toEqual([`DELETE /custom_hostnames/${ID}`]);
            expect(r.text).toMatch(/✓ the row of book\.client-firm\.test is off/);
            expect(r.text).toMatch(/! registry: the name's row in the tenant registry is not this stage's to write, and was left as it is \(book\.client-firm\.test belongs to ANOTHER tenant/);
            expect(r.verdict).toMatch(/^NO-GO — .* BUT the name's row in the tenant registry is not this stage's to write, and was left as it is \(book\.client-firm\.test belongs to ANOTHER tenant .*\)\. Look at the registry row and the hosts row together; running this again changes nothing\.$/);
            expect(r.verdict).not.toMatch(/again that way|this tenant \(/);
            expect(await regOf()).toEqual({ tenant_id: 2, role: 'public', kind: 'custom', status: 'active' });
          });

          test('the account cannot read the registry: the same, and a second run by one that can finishes it with a GO', async () => {
            await live();
            await hold(H, 1);
            const denied = (c) => ({ ...c, query: async (sql, params) => { if (sql.includes(REG)) throw Object.assign(new Error('SELECT command denied'), { code: 'ER_TABLEACCESS_DENIED_ERROR', errno: 1142 }); return c.query(sql, params); }, end: async () => {} });
            let r = await remove(['--apply'], { wrapConn: denied });
            expect((await rowOf()).status).toBe('off');
            expect(cf()).toBe(null);
            expect(r.verdict).toMatch(/^NO-GO — .* BUT the name's row in the tenant registry was NOT written \(this database account cannot read the tenant registry.*\)\. Run node scripts\/frontDoor\.js hostname remove --host book\.client-firm\.test --apply again that way\.$/);
            expect((await regOf()).status).toBe('active');
            r = await remove(['--apply']);
            expect(r.verdict).toMatch(/^GO — /);
            expect(r.text).toMatch(/✓ registry: the row of book\.client-firm\.test is off/);
            expect((await regOf()).status).toBe('off');
          });

          test('another run holds the name\'s registry row (a lock): the hosts row goes off all the same, NO-GO naming a second run', async () => {
            await live();
            await hold(H, 1);
            await other.query('START TRANSACTION');
            await other.query(`SELECT 1 FROM \`${REG}\`.tenant_hosts WHERE hostname = ? FOR UPDATE`, [H]);
            const r = await remove(['--apply']);
            await other.query('ROLLBACK');
            expect((await rowOf()).status).toBe('off');
            expect(cf()).toBe(null);
            expect(r.verdict).toMatch(/^NO-GO — .* BUT the name's row in the tenant registry was NOT written \(the tenant registry yc_frontdoor_test_registry could not be written for book\.client-firm\.test \(ER_LOCK_WAIT_TIMEOUT\).*\)\. Run .* again that way\.$/);
            expect((await regOf()).status).toBe('active');
          }, 30000);

          test('a registry without its tenant_hosts table (not a Stop of ours — the engine\'s error): the hosts row goes off all the same', async () => {
            await live();
            await conn.query(`DROP TABLE \`${REG}\`.tenant_hosts`);
            const r = await remove(['--apply']);
            expect((await rowOf()).status).toBe('off');
            expect(cf()).toBe(null);
            expect(r.verdict).toMatch(/^NO-GO — .* BUT the name's row in the tenant registry is not this stage's to write.*could not be written for book\.client-firm\.test \(ER_NO_SUCH_TABLE\)/);
          });

          test('a refusal of the HOSTS row (an adopted host) is thrown on as it is: never retried without the registry, never called the registry\'s', async () => {
            // an adopted row is refused by the row itself: that Stop is thrown on, never retried without the registry
            await live();
            await mark(H);
            const r = await remove(['--apply']);
            expect(r.verdict).toMatch(/^NO-GO — book\.client-firm\.test is an ADOPTED host/);
            expect((await rowOf()).status).toBe('active');
            expect(r.verdict).not.toMatch(/BUT the name's row/);
          });

          test('read-only, the registry gives the name to another tenant: a ! line and the same GO — the CHECK is not a refusal --apply would not make', async () => {
            await live();
            await hold(H, 2);
            const r = await remove();
            expect(r.verdict).toMatch(/^GO — CHECK passed, nothing written/);
            expect(r.text).toMatch(/! registry: --apply switches the row off all the same and ends NO-GO, its registry row not written — book\.client-firm\.test belongs to ANOTHER tenant/);
            expect((await rowOf()).status).toBe('active');
          });

          test('the read-only run says so too, and is not stopped by it', async () => {
            await live();
            const denied = (c) => ({ ...c, query: async (sql, params) => { if (sql.includes(REG)) throw Object.assign(new Error('SELECT command denied'), { code: 'ER_TABLEACCESS_DENIED_ERROR', errno: 1142 }); return c.query(sql, params); }, end: async () => {} });
            const r = await remove([], { wrapConn: denied });
            expect(r.verdict).toMatch(/^GO — CHECK passed, nothing written/);
            expect(r.text).toMatch(/! registry: this database account cannot read the tenant registry/);
          });
        });

        test('an adoption reads no registry: it changes neither whose a name is nor its status', async () => {
          await host(H, 'public', 'active', 7, 1);
          const seen = [];
          const wrapConn = (c) => ({ ...c, query: async (sql, params) => { seen.push(sql); return c.query(sql, params); }, end: async () => {} });
          await run(['hostname', 'add', '--host', H, '--adopt'], { wrapConn, mapping: 'own' });
          expect(seen.filter((q) => q.includes(REG))).toEqual([]);
        });
      });

      describe('add', () => {
        test.each([
          ['the row says off', { mode: 'off' }, /^NO-GO — the app runs front-door mode off: there it refuses NO host, so a client's hostname whose row is pending or off would be served the staff app the moment its DNS points at us\. A client's hostname needs mode accept or enforce \(runbook step 4\)\. Nothing was written\.$/],
          ['there is no row', { mode: null }, /^NO-GO — the app runs front-door mode off/],
          ['the env var says off over a row that says enforce', { mode: 'enforce', serviceEnv: [{ name: 'FRONT_DOOR_MODE', value: 'off' }] }, /^NO-GO — the app runs front-door mode off/],
          ['gcloud does not answer', { mode: 'accept', gcloud: 'no' }, /^NO-GO — the front-door mode is unknown — .* A client's hostname is created and turned on only when the app is known to run accept or enforce\. Nothing was written\.$/],
        ])('the mode — %s: no hostname is created, read-only and --apply — no POST, no row', async (_n, { mode, serviceEnv, gcloud }, re) => {
          await setMode(mode);
          for (const extra of [[], ['--apply']]) {
            const r = await add(extra, { serviceEnv, gcloud });
            expect(r.ok).toBe(false);
            expect(r.verdict).toMatch(re);
            expect(r.changing).toEqual([]);
            expect(pz.saas.posts).toEqual([]);
            expect(await rows()).toEqual([]);
          }
        });

        test.each([['accept'], ['enforce']])('mode %s: the read-only add says so and goes on', async (mode) => {
          await setMode(mode);
          const r = await add();
          expect(r.ok).toBe(true);
          expect(r.text).toContain(`✓ the app runs front-door mode ${mode}: a hostname it has no active row for is refused (421)`);
        });

        test('read-only: says what --apply does and the ONE DNS record; no POST, no row', async () => {
          const r = await add();
          expect(r.verdict).toBe(`GO — CHECK passed, nothing written. --apply will: create the custom hostname at Cloudflare (a certificate by HTTP validation); insert ${H} as role 'public', status 'pending', brand 7 (Brand Seven), not primary, no redirect. The client then adds ONE DNS record: ${RECORD}. Next: ${CMD} hostname add --host ${H} --brand 7 --apply`);
          expect(r.changing).toEqual([]);
          expect(await rows()).toEqual([]);
          expect(r.calls.some((c) => /^git /.test(c))).toBe(false);
        });

        test('--apply: ONE POST { hostname, ssl: { method: http, type: dv } } with the API token, then ONE pending row carrying Cloudflare\'s id; the record and the two statuses are explained', async () => {
          const r = await add(['--apply']);
          expect(r.changing).toEqual(['POST /custom_hostnames']);
          const post = r.reqs.find((q) => q.method === 'POST');
          expect(JSON.parse(post.body.toString())).toEqual({ hostname: H, ssl: { method: 'http', type: 'dv' } });
          expect(post.headers.authorization).toBe('Bearer ' + API_TOKEN);
          expect(post.headers['content-type']).toBe('application/json');
          expect(await rows()).toEqual([made(7, 'pending', cf().id)]);
          expect(r.verdict).toMatch(new RegExp(`^GO — ${H.replace(/\./g, '\\.')} is a PENDING client hostname of brand 7 \\(Brand Seven\\) \\(row id \\d+; custom hostname ${cf().id}\\) — not a host of the app, and no link is minted on it, until Cloudflare reports it ready\\. The client adds ONE DNS record: ${RECORD.replace(/\./g, '\\.')}\\. Next: ${CMD} hostname status --host ${H.replace(/\./g, '\\.')} — until both statuses read active, then once more with --apply$`));
          expect(r.text).toContain(`the ONE DNS record the client adds, at whoever runs their DNS:   ${RECORD}`);
          expect(r.text).toMatch(/"status" — the hostname, pending until Cloudflare sees the record, then active; and "ssl\.status" — the certificate: initializing, pending_validation, then active\. Both must read active before the row is turned on\./);
          expect(r.text).toMatch(/✓ a clean checkout of abc1234, which is on origin\/main/);
          // the tree was checked BEFORE the POST
          expect(r.text.indexOf('a clean checkout of')).toBeLessThan(r.text.indexOf('→ POST the custom hostname'));
          await nothingHeld();
        });

        test('--apply again: no second POST, no second row; a read-only run then says nothing is left', async () => {
          await add(['--apply']);
          const before = await rows();
          let r = await add(['--apply']);
          expect(r.changing).toEqual([]);
          expect(r.text).toMatch(/Cloudflare has the custom hostname already .* — not created again/);
          expect(r.text).toMatch(/the row is there already \(id \d+, pending\); nothing was written to it/);
          expect(await rows()).toEqual(before);
          expect(pz.saas.hostnames).toHaveLength(1);
          r = await add();
          expect(r.verdict).toMatch(/^GO — CHECK passed: book\.client-firm\.test is a client hostname of brand 7 \(Brand Seven\) already .* nothing left to write\. Next: .*hostname status --host/);
        });

        test('with no --brand: a host of the firm', async () => {
          const r = await run(['hostname', 'add', '--host', H, '--apply']);
          expect(r.verdict).toMatch(/is a PENDING client hostname of the firm \(no brand\)/);
          expect(await rows()).toEqual([made(null, 'pending', cf().id)]);
        });

        test.each([
          ['uncommitted changes', { dirty: true }, /has uncommitted changes — hostname add only from a clean checkout of a landed commit; nothing was changed/],
          ['a commit that is not on origin/main', { unlanded: true }, /is not on origin\/main — hostname add only what has landed; nothing was changed/],
        ])('--apply from a tree with %s: NO-GO before the POST and before the row', async (_n, git, re) => {
          const r = await add(['--apply'], { git });
          expect(r.verdict).toMatch(re);
          expect(r.changing).toEqual([]);
          expect(await rows()).toEqual([]);
          expect(pz.saas.hostnames).toEqual([]);
        });

        test.each([
          ['*/* names another Worker', () => { pz.routes[0].script = 'older-worker'; }],
          ['a more specific route names no Worker', () => { pz.routes.push({ id: '2'.repeat(32), pattern: `*.${PZ}/*`, script: null }); }],
          ['the platform zone is pending', () => { pz.status = 'pending'; }],
          ['the platform zone is not in the account', () => { stub.zones.delete(PZ); }],
          ['the fallback origin is not active', () => { pz.saas.fallback.status = 'pending_deployment'; }],
          ['the fallback origin is not set', () => { pz.saas.fallback = null; }],
          ['the quota is at the API\'s cap', () => { pz.saas.quota = { allocated: 0, hard_cap: 0 }; }],
          ['Cloudflare refuses the API token', () => { pz.saas.auth = 401; }],
        ])('the platform zone is not in order (%s): NO-GO naming platform — read-only and --apply — no POST, no row', async (_n, bend) => {
          bend();
          for (const extra of [[], ['--apply']]) {
            const r = await add(extra);
            expect(r.verdict).toMatch(/^NO-GO — the platform zone is not in order — .*Put it right \(node scripts\/frontDoor\.js platform shows every line\)\. Nothing was written\.$/);
            expect(r.changing).toEqual([]);
            expect(await rows()).toEqual([]);
          }
        });

        test.each([
          ['a brand that does not exist', '99', /there is no brand 99 in the brands table/],
          ['a retired brand', '8', /brand 8 \(Brand 8\) is not active/],
        ])('%s: NO-GO before Cloudflare is asked to create anything — read-only and --apply', async (_n, id, re) => {
          await brand(8, 'Brand 8', 0);
          for (const extra of [[], ['--apply']]) {
            const r = await run(['hostname', 'add', '--host', H, '--brand', id, ...extra]);
            expect(r.verdict).toMatch(re);
            expect(r.changing).toEqual([]);
            expect(await rows()).toEqual([]);
          }
        });

        test.each([
          ['the name is an app row', () => host(H, 'app', 'active', null), /role 'app'/],
          ['the name is the brand\'s path-routed public host', () => host(H, 'public', 'active', 7, 1), /an active public row with no custom hostname id/],
          ['the name is another owner\'s', () => host(H, 'public', 'pending', null, 0, ID), /is a public row of the firm \(no brand\) .* not of brand 7/],
          ['the name was removed before (its row is off)', () => host(H, 'public', 'off', 7, 0, ID), /was switched off/],
        ])('%s: NO-GO — read-only and --apply — no POST, the rows as they were', async (_n, setup, re) => {
          await setup();
          const before = await rows();
          for (const extra of [[], ['--apply']]) {
            const r = await add(extra);
            expect(r.verdict).toMatch(re);
            expect(r.changing).toEqual([]);
            expect(await rows()).toEqual(before);
          }
        });

        test('Cloudflare refuses the POST: NO-GO, not created, the database not touched; the next run creates it', async () => {
          pz.saas.postRefuse = 1;
          let r = await add(['--apply']);
          expect(r.verdict).toMatch(/^NO-GO — Cloudflare did not create the custom hostname \(HTTP 500: .*\) and lists none of that name — the database was not touched\. Run the stage again$/);
          expect(await rows()).toEqual([]);
          expect(pz.saas.hostnames).toEqual([]);
          r = await add(['--apply']);
          expect(r.ok).toBe(true);
          expect(await rows()).toEqual([made(7, 'pending', cf().id)]);
        });

        test('the POST\'s answer is lost but the hostname was created: it is found by name and used — ONE hostname, ONE row', async () => {
          pz.saas.postLost = 1;
          const r = await add(['--apply']);
          expect(r.ok).toBe(true);
          expect(r.text).toMatch(/! the POST did not answer success \(HTTP 500: .*\), and Cloudflare lists the hostname: going on with that one/);
          expect(pz.saas.hostnames).toHaveLength(1);
          expect(await rows()).toEqual([made(7, 'pending', cf().id)]);
        });

        test('a POST answer that is no record of that name is refused, and no row is written', async () => {
          for (const result of [{ id: ID, hostname: 'other.client-firm.test', status: 'pending', ssl: { status: 'initializing' } }, { id: 'not-an-id', hostname: H, status: 'pending' }, { hostname: H }]) {
            const wrap = (inner) => async (url, opts = {}) => (opts.method === 'POST' ? { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ success: true, result })) } : inner(url, opts));
            const r = await add(['--apply'], { wrap });
            expect(r.verdict).toMatch(/^NO-GO — Cloudflare's answer for book\.client-firm\.test is not a custom hostname record of that name with an id — nothing was written to the database$/);
            expect(await rows()).toEqual([]);
          }
        });

        test('Cloudflare has the hostname already: it is used, not created again; one it reports moved is a NO-GO naming remove', async () => {
          const rec = stub.seedHostname(pz, H, { id: ID });
          let r = await add();
          expect(r.verdict).toMatch(/--apply will: use the custom hostname Cloudflare already has for the name \(status "pending"\); insert /);
          r = await add(['--apply']);
          expect(r.changing).toEqual([]);
          expect(await rows()).toEqual([made(7)]);
          await conn.query('DELETE FROM hosts');
          rec.status = 'moved';
          for (const extra of [[], ['--apply']]) {
            r = await add(extra);
            expect(r.verdict).toBe(`NO-GO — ${H} is a custom hostname of the zone already, and Cloudflare reports it "moved" — it does not route to us. Run ${CMD} hostname remove --host ${H} --apply, then add it again; nothing was written`);
            expect(await rows()).toEqual([]);
          }
        });

        test('the name is found by EQUALITY: names that merely contain it are not it', async () => {
          stub.seedHostname(pz, 'x.' + H);
          stub.seedHostname(pz, H + '.evil.test');
          const r = await add(['--apply']);
          expect(r.changing).toEqual(['POST /custom_hostnames']);
          expect((await rowOf()).cf).toBe(cf().id);
          expect(pz.saas.hostnames).toHaveLength(3);
        });

        test('the row holds an id and Cloudflare has none, or another, under the name: NO-GO naming remove, nothing written', async () => {
          await host(H, 'public', 'pending', 7, 0, ID);
          for (const seedOther of [false, true]) {
            if (seedOther) stub.seedHostname(pz, H, { id: ID2 });
            for (const extra of [[], ['--apply']]) {
              const r = await add(extra);
              expect(r.verdict).toMatch(new RegExp(`holds a custom hostname id, and Cloudflare ${seedOther ? 'has another custom hostname under that name' : 'has no custom hostname of that name'} — ${CMD} hostname remove --host ${H.replace(/\./g, '\\.')} --apply takes the row out; nothing was written$`));
              expect(r.changing).toEqual([]);
              expect(await rows()).toEqual([made(7)]);
            }
          }
        });

        test('the hostname is created and the row cannot be written: NO-GO that SAYS the hostname exists with no row, and both ways out; the next run writes only the row', async () => {
          const wrapConn = (c) => ({ ...c, query: async (sql, params) => { if (/^INSERT INTO hosts/.test(sql)) throw new Error('Lost connection to MySQL server during query'); return c.query(sql, params); }, end: async () => {} });
          let r = await add(['--apply'], { wrapConn });
          expect(r.verdict).toMatch(new RegExp(`^NO-GO — the database write failed \\(Lost connection to MySQL server during query\\)\\. The custom hostname ${H.replace(/\./g, '\\.')} EXISTS at Cloudflare \\(id ${cf().id}\\) with no pending row of ours: run ${CMD} hostname add --host ${H.replace(/\./g, '\\.')} --brand 7 --apply again \\(it finds the hostname and writes only the row\\), or ${CMD} hostname remove --host ${H.replace(/\./g, '\\.')} --apply to take it back out$`));
          expect(await rows()).toEqual([]);
          expect(pz.saas.hostnames).toHaveLength(1);
          r = await status();
          expect(r.verdict).toMatch(/^NO-GO — book\.client-firm\.test is a custom hostname at Cloudflare \(status "pending"\) with no hosts row — an add that stopped half-way\./);
          r = await add(['--apply']);
          expect(r.changing).toEqual([]);
          expect(await rows()).toEqual([made(7, 'pending', cf().id)]);
        });
      });

      describe('status', () => {
        test('nothing anywhere: NO-GO naming hostname add; a row that is not a client hostname: NO-GO saying so', async () => {
          let r = await status();
          expect(r.verdict).toBe(`NO-GO — ${H} is not a client hostname: it has no hosts row and Cloudflare has no custom hostname of that name. ${CMD} hostname add --host ${H} [--brand <id>]`);
          await host(H, 'public', 'active', 7, 1);
          r = await status(['--apply']);
          expect(r.verdict).toMatch(/^NO-GO — book\.client-firm\.test is a public row with no custom hostname id .* a host attached by path routes, not a client hostname\. Nothing was written$/);
          expect(await rows()).toEqual([made(7, 'active', null, 1)]);
        });

        test('just created: read-only is a GO that says "not ready" with both statuses and the DNS record; --apply is a NO-GO; the row stays pending', async () => {
          await add(['--apply']);
          let r = await status();
          expect(r.verdict).toBe(`GO — ${H} is not ready yet — Cloudflare reports status "pending", ssl.status "initializing"; the row stays pending and the app does not serve it. Next: the client adds ${RECORD}; then ${CMD} hostname status --host ${H} again`);
          expect(r.text).toContain(`the ONE DNS record the client adds, at whoever runs their DNS:   ${RECORD}`);
          r = await status(['--apply']);
          expect(r.verdict).toBe(`NO-GO — ${H} is not ready — Cloudflare reports status "pending", ssl.status "initializing", and both must read active. The row stays pending and nothing was written. The client's DNS record: ${RECORD}. Then ${CMD} hostname status --host ${H} until both read active.`);
          expect((await rowOf()).status).toBe('pending');
          expect(r.changing).toEqual([]);
          expect(r.calls.some((c) => /^git /.test(c))).toBe(false);
        });

        test('the walk: every step short of both-active leaves the row pending under --apply, and Cloudflare\'s own errors are shown', async () => {
          await add(['--apply']);
          const seen = [];
          for (let i = 0; i < 2; i++) {
            seen.push(stub.walk(cf()).join('/'));
            const r = await status(['--apply']);
            expect(r.ok).toBe(false);
            expect(r.verdict).toMatch(/and both must read active\. The row stays pending and nothing was written/);
            expect((await rowOf()).status).toBe('pending');
            if (i === 0) {
              expect(r.text).toMatch(/! hostname: stand-in: the hostname does not point at the zone yet/);
              expect(r.text).toMatch(/! certificate: stand-in: the validation request found nothing at the hostname/);
            }
          }
          expect(seen).toEqual(['pending/pending_validation', 'active/pending_validation']);
          expect(stub.walk(cf())).toEqual(['active', 'active']);
          const r = await status(['--apply']);
          expect(r.ok).toBe(true);
          expect((await rowOf()).status).toBe('active');
        });

        test('both active: read-only says what --apply will do and writes nothing; --apply turns the row active — primary, the brand having no other public host — and names the 60 s wait', async () => {
          await add(['--apply']);
          ready();
          let r = await status();
          expect(r.verdict).toBe(`GO — CHECK passed, nothing written: Cloudflare reports both statuses active for ${H}, and asked without a key the name reaches our app through our Worker. --apply will turn its row active, primary (its owner has no other active public host: the owner's client links are minted on it). Next: ${CMD} hostname status --host ${H} --apply`);
          expect((await rowOf()).status).toBe('pending');
          expect(viaHost(r).length).toBeGreaterThanOrEqual(1);
          r = await status(['--apply']);
          // before the write: the mode, the whole platform judgement, the keyless question of the name itself
          expect(r.text).toMatch(/✓ the app runs front-door mode accept: a hostname it has no active row for is refused \(421\)/);
          expect(r.text).toContain("✓ the platform zone client-hosts.test is in order: active, */* → yc-front-door and no other route's Worker, the fallback origin active");
          expect(r.text).toMatch(/✓ asked without a key over IPv4, book\.client-firm\.test answers as the app does for a host it has no active row for \(421, through Cloudflare, over a certificate this machine verified\)/);
          expect(viaHost(r).map((q) => `${q.method} ${q.url}`)).toEqual(['GET /api/readonly/front-door']);
          expect(viaHost(r).every((q) => !('x-readonly-api-key' in q.headers) && !('authorization' in q.headers))).toBe(true);
          expect(r.sent.filter((q) => q.url.startsWith(`https://${H}/`)).map((q) => q.opts.family)).toEqual([4, 6]);
          expect(r.verdict).toBe(`GO — ${H} is an active public host of brand 7, primary (its owner has no other active public host: the owner's client links are minted on it). Every instance reads the host list again within 60 s — wait a minute. Next: ${CMD} check --host ${H}`);
          expect(await rows()).toEqual([made(7, 'active', cf().id, 1)]);
          expect(r.changing).toEqual([]);
          r = await status(['--apply']);
          expect(r.verdict).toMatch(/is an active client hostname \(row id \d+, primary\) and Cloudflare reports both statuses active; nothing to write\. Next: .*check --host/);
          await nothingHeld();
        });

        test('the owner has an active public host already: active, NOT primary — said before and after', async () => {
          await host('brand-site.test', 'public', 'active', 7, 1);
          await add(['--apply']);
          ready();
          expect((await status()).verdict).toMatch(/--apply will turn its row active, not primary \(its owner has an active public host already\)/);
          const r = await status(['--apply']);
          expect(r.verdict).toMatch(/is an active public host of brand 7, not primary \(its owner has an active public host already\)/);
          expect(await rows()).toEqual([made(7, 'active', null, 1, 'brand-site.test'), made(7, 'active', cf().id, 0)]);
        });

        test.each([
          ['uncommitted changes', { dirty: true }, /has uncommitted changes — hostname status only from a clean checkout/],
          ['a commit that is not on origin/main', { unlanded: true }, /is not on origin\/main — hostname status only what has landed/],
        ])('--apply from a tree with %s: NO-GO, the row stays pending', async (_n, git, re) => {
          await add(['--apply']);
          ready();
          const r = await status(['--apply'], { git });
          expect(r.verdict).toMatch(re);
          expect((await rowOf()).status).toBe('pending');
        });

        test.each([
          ['moved', (rec) => { rec.status = 'moved'; }, /Cloudflare reports book\.client-firm\.test "moved" — the client's DNS no longer points at us/],
          ['deleted', (rec) => { rec.status = 'deleted'; }, /"deleted" — Cloudflare deleted it/],
          ['blocked', (rec) => { rec.status = 'blocked'; }, /"blocked" — Cloudflare will not serve the name/],
          ['gone from Cloudflare altogether', () => { pz.saas.hostnames.splice(0); }, /Cloudflare has NO custom hostname book\.client-firm\.test any more/],
          ['replaced by another custom hostname of the same name', (rec) => { rec.id = ID2; }, /holds the id of another custom hostname than the one Cloudflare has under that name/],
        ])('the hostname is %s while the row is PENDING or ACTIVE: NO-GO naming hostname remove — read-only and --apply — and the row is not touched', async (_n, bend, re) => {
          for (const rowStatus of ['pending', 'active']) {
            await conn.query('DELETE FROM hosts');
            pz.saas.hostnames.splice(0);
            const rec = stub.seedHostname(pz, H, { id: ID, status: 'active', ssl: { status: 'active' } });
            await host(H, 'public', rowStatus, 7, rowStatus === 'active' ? 1 : 0, ID);
            bend(rec);
            const before = await rows();
            for (const extra of [[], ['--apply']]) {
              const r = await status(extra);
              expect(r.ok).toBe(false);
              expect(r.verdict).toMatch(re);
              expect(r.verdict).toContain(`${CMD} hostname remove --host ${H} --apply`);
              if (rowStatus === 'active' && !/another custom hostname/.test(r.verdict)) expect(r.verdict).toMatch(/the app still counts it as a host/);
              expect(await rows()).toEqual(before);
            }
          }
        });

        test('an ACTIVE row whose hostname is not both-active at this moment (a certificate being renewed): a GO that leaves the row alone — even with --apply', async () => {
          await live();
          cf().status = 'active_redeploying';
          for (const extra of [[], ['--apply']]) {
            const r = await status(extra);
            expect(r.verdict).toMatch(/^GO — book\.client-firm\.test is an active client hostname \(row id \d+\); Cloudflare reports status "active_redeploying", ssl\.status "active" — the hostname is in service and its certificate is not active at this moment.* The row is left as it is\./);
            expect((await rowOf()).status).toBe('active');
          }
          cf().status = 'active'; cf().ssl.status = 'pending_validation';
          expect((await status(['--apply'])).verdict).toMatch(/^GO — .*status "active", ssl\.status "pending_validation" — the hostname is in service/);
        });

        // Cloudflare documents the status values and not what each means for traffic: an ACTIVE row is left alone only
        // while the hostname reads active or active_redeploying
        test.each([['pending'], ['pending_migration'], ['pending_provisioned'], ['provisioned'], ['test_pending'], ['test_active'], ['test_active_apex'], ['test_failed'], ['a_status_nobody_documented']])('an ACTIVE row whose hostname Cloudflare reports "%s": NO-GO naming hostname remove, never "left as it is" — read-only and --apply — and the row is not touched', async (st) => {
          await live();
          cf().status = st;
          for (const extra of [[], ['--apply']]) {
            const r = await status(extra);
            expect(r.verdict).toMatch(new RegExp(`^NO-GO — book\\.client-firm\\.test is an ACTIVE client hostname \\(row id \\d+\\) and Cloudflare reports status "${st}", ssl\\.status "active" — not a hostname in service: the app serves the name`));
            expect(r.verdict).not.toMatch(/left as it is/);
            expect(r.verdict).toContain(`${CMD} hostname remove --host ${H} --apply`);
            expect(r.verdict).toMatch(/Nothing was written/);
            expect(await rows()).toEqual([made(7, 'active', ID, 1)]);
            expect(r.changing).toEqual([]);
          }
        });

        describe('--apply turns a row active only after the mode, the platform and the name itself are proven — without a key', () => {
          const pendingReady = async () => { await add(['--apply']); ready(); };
          const stays = async (r, re) => {
            expect(r.ok).toBe(false);
            expect(r.verdict).toMatch(re);
            expect(r.verdict).toMatch(/The row stays pending and nothing was written\.$/);
            expect(await rows()).toEqual([made(7, 'pending', cf().id, 0)]);
            expect(r.changing).toEqual([]);
            expect(r.reqs.some((q) => 'x-readonly-api-key' in q.headers)).toBe(false);
            await nothingHeld();
          };
          test.each([
            ['the row says off', { mode: 'off' }, /^NO-GO — the app runs front-door mode off: there it refuses NO host/],
            ['there is no row (off is the default)', { mode: null }, /^NO-GO — the app runs front-door mode off/],
            ['the row holds something that is no mode', { mode: 'on' }, /^NO-GO — the app runs front-door mode off/],
            ['the env var says off over a row that says accept', { mode: 'accept', serviceEnv: [{ name: 'FRONT_DOOR_MODE', value: 'off' }] }, /^NO-GO — the app runs front-door mode off/],
            ['gcloud does not answer, so the env var that wins is unknown', { mode: 'accept', gcloud: 'no' }, /^NO-GO — the front-door mode is unknown — the Cloud Run service was not read/],
          ])('the mode — %s: NO-GO, read-only and --apply; the name is asked nothing', async (_n, { mode, serviceEnv, gcloud }, re) => {
            await pendingReady();
            await setMode(mode);
            for (const extra of [[], ['--apply']]) {
              const r = await status(extra, { serviceEnv, gcloud });
              await stays(r, re);
              expect(viaHost(r)).toEqual([]);
            }
          });

          test.each([['accept', {}], ['enforce', {}], ['enforce', { serviceEnv: [{ name: 'FRONT_DOOR_MODE', value: 'enforce' }], row: 'off' }]])('mode %s lets it through (%j)', async (mode, { serviceEnv, row }) => {
            await pendingReady();
            await setMode(row || mode);
            const r = await status(['--apply'], { serviceEnv });
            expect(r.ok).toBe(true);
            expect(r.text).toContain(`✓ the app runs front-door mode ${mode}`);
            expect((await rowOf()).status).toBe('active');
          });

          test.each([
            ['the */* route names another Worker', () => { pz.routes[0].script = 'older-worker'; }],
            ['there is no */* route', () => { pz.routes.splice(0); }],
            ['the zone is not active', () => { pz.status = 'pending'; }],
          ])('the platform judgement — %s: NO-GO, read-only and --apply; the name is asked nothing', async (_n, bend) => {
            await pendingReady();
            bend();
            for (const extra of [[], ['--apply']]) {
              const r = await status(extra);
              expect(r.ok).toBe(false);
              expect(r.verdict).toMatch(/platform zone/);
              expect((await rowOf()).status).toBe('pending');
              expect(r.changing).toEqual([]);
              expect(viaHost(r)).toEqual([]);
            }
          });

          test.each([
            ['200', () => unknownHost({ status: 200 }), /over IPv4, book\.client-firm\.test\/api\/readonly\/front-door answered 200, not the app's 421 for a host it has no active row for/],
            ['404', () => unknownHost({ status: 404 }), /answered 404, not the app's 421/],
            ['the key gate\'s 401 — the app serves the name already', () => ({ key: 'never-sent', host: H, kind: 'app', mode: 'accept', throughHost: `127.0.0.1:${port}`, cache: null }), /answered 401, not the app's 421/],
            ['a 421 that did not come through Cloudflare', () => unknownHost({ noCf: true }), /answered 421 with no cf-ray header/],
            ['a 421 that may be cached', () => unknownHost({ cacheControl: 'public, max-age=60' }), /answered 421 with Cache-Control "public, max-age=60", not the app's "no-store"/],
            ['a 421 with the key gate\'s Cache-Control', () => unknownHost({ cacheControl: 'no-store, no-transform' }), /not the app's "no-store"/],
            ['a 421 that is a page', () => unknownHost({ contentType: 'text/html; charset=utf-8' }), /a content type that is not the app's text\/plain/],
            ['a 421 with another body', () => unknownHost({ text: 'Misdirected Request.' }), /a body that is not the app's/],
            ['a 421 with an empty body', () => unknownHost({ text: '' }), /a body that is not the app's/],
            ['a 421 without the header of ours', () => unknownHost({ noMark: true }), /without the app's own x-yc-refused: unknown-host header/],
          ])('the name itself answers %s: NO-GO, read-only and --apply, the row stays pending', async (_n, on, re) => {
            await pendingReady();
            stub.app.on = on();
            for (const extra of [[], ['--apply']]) {
              const r = await status(extra);
              await stays(r, re);
              expect(viaHost(r).length).toBe(1);
            }
          });

          test('a certificate that does not verify, or any failure that is not a missing network, ends it; a family with no road is untested; no family reachable is a NO-GO', async () => {
            await pendingReady();
            const fails = (code, fams) => (inner) => async (url, opts) => { if (String(url).startsWith(`https://${H}/`) && fams.includes(opts.family)) throw Object.assign(new Error(code), { code }); return inner(url, opts); };
            let r = await status(['--apply'], { wrap: fails('CERT_HAS_EXPIRED', [4]) });
            await stays(r, /over IPv4, book\.client-firm\.test\/api\/readonly\/front-door asked without a key ended in CERT_HAS_EXPIRED — not a missing network/);
            r = await status(['--apply'], { wrap: fails('ECONNRESET', [4]) });
            await stays(r, /ended in ECONNRESET/);
            r = await status(['--apply'], { wrap: fails('ENETUNREACH', [4, 6]) });
            await stays(r, /did not answer over either address family \(IPv4: ENETUNREACH; IPv6: ENETUNREACH\) — it is not shown to reach the app/);
            // IPv6 has no road in this harness and IPv4 passes: that is enough
            r = await status(['--apply']);
            expect(r.ok).toBe(true);
            expect(r.text).toMatch(/· IPv6: book\.client-firm\.test not reachable over it from this machine \(ENETUNREACH\) — untested/);
          });

          test('the order: the mode, then the platform zone, then the name — and the row is written only after all three', async () => {
            await pendingReady();
            const seen = [];
            const wrap = (inner) => async (url, opts) => {
              if (String(url).startsWith(`https://${H}/`)) seen.push(['name', (await other.query('SELECT status FROM hosts WHERE hostname = ?', [H]))[0][0].status]);
              else if (/fallback_origin/.test(url)) seen.push(['platform']);
              return inner(url, opts);
            };
            const r = await status(['--apply'], { wrap });
            expect(r.ok).toBe(true);
            expect(seen[0]).toEqual(['platform']);
            expect(seen.filter((x) => x[0] === 'name')).toEqual([['name', 'pending'], ['name', 'pending']]);
            expect(r.calls.findIndex((c) => /^gcloud run services describe/.test(c))).toBeGreaterThanOrEqual(0);
            expect(r.text.indexOf('✓ the app runs front-door mode')).toBeLessThan(r.text.indexOf('✓ asked without a key'));
            expect((await rowOf()).status).toBe('active');
          });
        });

        test('a pending row with no id: NO-GO naming hostname add, which fills it', async () => {
          await host(H, 'public', 'pending', 7, 0, null);
          stub.seedHostname(pz, H, { id: ID });
          const r = await status(['--apply']);
          expect(r.verdict).toMatch(new RegExp(`has no custom hostname id yet — an add that stopped half-way: ${CMD} hostname add --host ${H.replace(/\./g, '\\.')} --brand 7 --apply fills it\\. Nothing was written\\.$`));
          expect((await rowOf()).cf).toBe(null);
        });

        test('a removed hostname: off and gone at Cloudflare is a GO with nothing to do; off with the hostname still there is a NO-GO naming remove', async () => {
          await host(H, 'public', 'off', 7, 0, ID);
          let r = await status();
          expect(r.verdict).toMatch(/^GO — book\.client-firm\.test was removed: its row is off \(id \d+\) and Cloudflare has no custom hostname of that name\. Nothing to do\.$/);
          stub.seedHostname(pz, H, { id: ID, status: 'active', ssl: { status: 'active' } });
          r = await status(['--apply']);
          expect(r.verdict).toMatch(/was switched off \(row id \d+\) and Cloudflare still has its custom hostname .* hostname remove --host book\.client-firm\.test --apply finishes the removal\.$/);
          expect((await rowOf()).status).toBe('off');
        });

        test.each([[401], [403]])('Cloudflare answers %i: NO-GO that says "the API token"; nothing written', async (code) => {
          await add(['--apply']);
          ready();
          pz.saas.auth = code;
          const r = await status(['--apply']);
          expect(r.verdict).toMatch(new RegExp(`^NO-GO — Cloudflare did not say what it holds for book\\.client-firm\\.test \\(HTTP ${code}: Cloudflare refused the API token .*\\) — nothing was written$`));
          expect((await rowOf()).status).toBe('pending');
        });

        test('Cloudflare does not answer: NO-GO, nothing written', async () => {
          await add(['--apply']);
          ready();
          const wrap = (inner) => async (url, opts) => { if (/custom_hostnames/.test(url)) throw new Error('no answer within 20 s'); return inner(url, opts); };
          const r = await status(['--apply'], { wrap });
          expect(r.verdict).toMatch(/^NO-GO — Cloudflare did not say what it holds for book\.client-firm\.test \(no answer \(no answer within 20 s\)\) — nothing was written$/);
          expect((await rowOf()).status).toBe('pending');
        });

        test('the platform zone is pending, or not the account\'s: NO-GO naming platform; nothing written', async () => {
          await add(['--apply']);
          ready();
          pz.status = 'pending';
          let r = await status(['--apply']);
          expect(r.verdict).toMatch(/the platform zone client-hosts\.test is "pending" at Cloudflare, not active — node scripts\/frontDoor\.js platform\. Nothing was written\.$/);
          stub.zones.delete(PZ);
          r = await status(['--apply']);
          expect(r.verdict).toMatch(/client-hosts\.test is not a zone of the configured account — node scripts\/frontDoor\.js platform\. Nothing was written\.$/);
          expect((await rowOf()).status).toBe('pending');
        });
      });

      describe('remove', () => {
        test('read-only: both steps, in order, and what happens to links; nothing is changed', async () => {
          await live();
          const r = await remove();
          expect(r.verdict).toMatch(new RegExp(`^GO — CHECK passed, nothing written\\. --apply will: switch the row off \\(id \\d+; the app stops serving ${H.replace(/\./g, '\\.')} within 60 s\\); then delete the custom hostname at Cloudflare \\(id ${ID}; its certificate is revoked\\)\\. Links already minted on https://${H.replace(/\./g, '\\.')}/ stop working: the app refuses the host once the row is off\\. It was the primary of brand 7, which has no other active public host: its new links are minted on the firm's public host \\(lib/firmConfig\\.publicUrlFor\\) unless brands\\.public_url names another base\\. Next: ${CMD} hostname remove --host ${H.replace(/\./g, '\\.')} --apply$`));
          expect(r.changing).toEqual([]);
          expect(await rows()).toEqual([made(7, 'active', ID, 1)]);
          expect(cf()).not.toBe(null);
        });

        test('--apply: the row is OFF before the DELETE is sent; then the custom hostname is deleted by its id; the row keeps its id', async () => {
          await live();
          let rowAtDelete = null;
          const wrap = (inner) => async (url, opts = {}) => {
            if (opts.method === 'DELETE') rowAtDelete = (await other.query('SELECT status FROM hosts WHERE hostname = ?', [H]))[0][0].status;
            return inner(url, opts);
          };
          const r = await remove(['--apply'], { wrap });
          expect(rowAtDelete).toBe('off');
          expect(r.changing).toEqual([`DELETE /custom_hostnames/${ID}`]);
          expect(r.reqs.find((q) => q.method === 'DELETE').headers.authorization).toBe('Bearer ' + API_TOKEN);
          expect(cf()).toBe(null);
          expect(await rows()).toEqual([made(7, 'off', ID, 1)]);
          expect(r.verdict).toMatch(new RegExp(`^GO — ${H.replace(/\./g, '\\.')} is removed: its row is off and Cloudflare no longer routes the name to us\\. Links already minted .* Next: the client may delete their DNS record \\(${RECORD.replace(/\./g, '\\.')}\\); ${CMD} platform shows the quota$`));
          expect(r.text.indexOf('the row of book.client-firm.test is off')).toBeLessThan(r.text.indexOf('→ DELETE the custom hostname'));
          await nothingHeld();
        });

        test('again, and a third time: nothing to do — no DELETE, the row as it was', async () => {
          await live();
          await remove(['--apply']);
          const before = await rows();
          for (const extra of [['--apply'], [], ['--apply']]) {
            const r = await remove(extra);
            expect(r.verdict).toBe(`GO — ${H} is removed already: its row is off and Cloudflare has no custom hostname of that name.`);
            expect(r.changing).toEqual([]);
          }
          expect(await rows()).toEqual(before);
        });

        test('what the verdict says about links, by what the row was', async () => {
          // a primary with a sibling that is not primary: the sibling leads, and is_primary is to be set
          await live();
          await host('b.brand-site.test', 'public', 'active', 7, 0);
          let r = await remove();
          expect(r.verdict).toMatch(/It was the primary of brand 7: new links are minted on b\.brand-site\.test — the first of the owner's remaining public hosts; set is_primary = 1 on it in the SU db console/);
          // not the primary: nothing changes for new links
          await conn.query('UPDATE hosts SET is_primary = 1 - is_primary');
          r = await remove();
          expect(r.verdict).toMatch(/It was not the primary of brand 7: where new links are minted does not change\./);
          // the firm's own primary, with nothing else
          await conn.query('DELETE FROM hosts');
          await host(H, 'public', 'active', null, 1, ID);
          r = await remove();
          expect(r.verdict).toMatch(/It was the firm's primary and the firm has no other active public host/);
          // a pending row never minted a link
          await conn.query("UPDATE hosts SET status = 'pending', is_primary = 0");
          r = await remove();
          expect(r.verdict).toMatch(/The row was pending: no link was ever minted on it\./);
          expect(r.verdict).not.toMatch(/Links already minted/);
        });

        test('Cloudflare answers the DELETE and keeps the hostname: NO-GO — the row IS off, the hostname is still there, run it again; the rerun finishes', async () => {
          await live();
          pz.saas.deleteKeeps = 1;
          let r = await remove(['--apply']);
          expect(r.verdict).toBe(`NO-GO — the row of ${H} is off, so the app refuses the host, but the custom hostname is still at Cloudflare (the DELETE: answered 200; it reads "active") — the name keeps coming to the Worker. Run ${CMD} hostname remove --host ${H} --apply again.`);
          expect((await rowOf()).status).toBe('off');
          expect(cf()).not.toBe(null);
          r = await remove(['--apply']);
          expect(r.ok).toBe(true);
          expect(cf()).toBe(null);
          expect(pz.saas.deletes).toEqual([ID, ID]);
        });

        test('Cloudflare refuses the DELETE: the same NO-GO, with its reason', async () => {
          await live();
          const wrap = (inner) => async (url, opts = {}) => (opts.method === 'DELETE' ? { status: 500, headers: {}, body: Buffer.from(JSON.stringify({ success: false, errors: [{ code: 1000, message: 'An unknown error has occurred' }] })) } : inner(url, opts));
          const r = await remove(['--apply'], { wrap });
          expect(r.verdict).toMatch(/is off, so the app refuses the host, but the custom hostname is still at Cloudflare \(the DELETE: HTTP 500: 1000 An unknown error has occurred; it reads "active"\)/);
          expect((await rowOf()).status).toBe('off');
        });

        test.each([
          ['uncommitted changes', { dirty: true }, /has uncommitted changes — hostname remove only from a clean checkout/],
          ['a commit that is not on origin/main', { unlanded: true }, /is not on origin\/main — hostname remove only what has landed/],
        ])('--apply from a tree with %s: NO-GO; the row is active and the hostname is there', async (_n, git, re) => {
          await live();
          const r = await remove(['--apply'], { git });
          expect(r.verdict).toMatch(re);
          expect(r.changing).toEqual([]);
          expect(await rows()).toEqual([made(7, 'active', ID, 1)]);
        });

        test('the half-done states: a hostname with no row is deleted; a row with no hostname is switched off; nothing at all is a GO', async () => {
          let r = await remove(['--apply']);
          expect(r.verdict).toBe(`GO — nothing to remove: ${H} has no hosts row and Cloudflare has no custom hostname of that name.`);
          stub.seedHostname(pz, H, { id: ID });
          r = await remove(['--apply']);
          expect(r.changing).toEqual([`DELETE /custom_hostnames/${ID}`]);
          expect(r.verdict).toMatch(/is removed: it had no row and Cloudflare no longer routes the name to us\./);
          await host(H, 'public', 'pending', 7, 0, null);
          r = await remove(['--apply']);
          expect(r.changing).toEqual([]);
          expect(r.verdict).toMatch(/is removed: its row is off/);
          expect((await rowOf()).status).toBe('off');
        });

        test('a hostname Cloudflare reports moved is still deleted: until then it keeps routing to us', async () => {
          await live();
          cf().status = 'moved';
          const r = await remove(['--apply']);
          expect(r.ok).toBe(true);
          expect(cf()).toBe(null);
        });

        test.each([
          ['an app host', () => host(H, 'app', 'active', null), /role 'app' \(id \d+\), not a client hostname — this stage removes a client's hostname and nothing else\. Nothing was written$/],
          ['a portal host', () => host(H, 'portal', 'active', 7), /role 'portal'/],
          ['a brand\'s path-routed public host', () => host(H, 'public', 'active', 7, 1), /a host attached by path routes, not a client hostname — this stage removes a client's hostname and nothing else/],
        ])('refused for %s — read-only and --apply — even when Cloudflare has a custom hostname of that name: no DELETE, the row untouched', async (_n, setup, re) => {
          await setup();
          stub.seedHostname(pz, H, { id: ID });
          const before = await rows();
          for (const extra of [[], ['--apply']]) {
            const r = await remove(extra);
            expect(r.verdict).toMatch(re);
            expect(r.changing).toEqual([]);
            expect(await rows()).toEqual(before);
          }
          expect(cf()).not.toBe(null);
        });

        describe('--apply switches the row off FIRST, from the database alone: Cloudflare down does not keep a host on', () => {
          const down = [
            ['Cloudflare refuses the API token', () => { pz.saas.auth = 403; }, {}, /Cloudflare did not say whether it has a custom hostname book\.client-firm\.test \(HTTP 403: Cloudflare refused the API token/],
            ['there is no API token in the environment', () => {}, { env: {} }, /FRONT_DOOR_CF_API_TOKEN.*CF_FULL_ACCESS_TOKEN/],
            ['the API answers 500', () => {}, { wrap: (inner) => async (url, opts) => { if (/custom_hostnames/.test(url)) return { status: 500, headers: {}, body: Buffer.from(JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Internal error' }], result: null })) }; return inner(url, opts); } }, /Cloudflare did not say whether it has a custom hostname book\.client-firm\.test \(HTTP 500/],
            ['the API does not answer', () => {}, { wrap: (inner) => async (url, opts) => { if (/custom_hostnames/.test(url)) throw new Error('no answer within 20 s'); return inner(url, opts); } }, /\(no answer \(no answer within 20 s\)\)/],
            ['the zone list does not answer', () => {}, { wrap: (inner) => async (url, opts) => { if (/\/zones\?name=/.test(url)) throw new Error('no answer within 20 s'); return inner(url, opts); } }, /Cloudflare did not say whether client-hosts\.test is a zone of the configured account/],
            ['the platform zone is not active', () => { pz.status = 'pending'; }, {}, /client-hosts\.test is "pending" at Cloudflare, not active/],
            ['the platform zone is not a zone of the account', () => { stub.zones.delete(PZ); }, {}, /client-hosts\.test is NOT a zone of the configured account|not a zone of the configured account/],
          ];
          test.each(down)('%s: the row IS off, the NO-GO says so and that the DELETE is still to do; a rerun with Cloudflare back finishes it', async (_n, bend, opts, re) => {
            await live();
            const zone = stub.zones.get(PZ);
            bend();
            let r = await remove(['--apply'], opts);
            expect(r.ok).toBe(false);
            expect(r.verdict).toMatch(/^NO-GO — the row of book\.client-firm\.test IS off: the app refuses the host\. The custom hostname was NOT deleted — the DELETE at Cloudflare is still to do: /);
            expect(r.verdict).toMatch(re);
            expect(r.verdict).toMatch(/Until then the name keeps coming to the Worker\./);
            expect(r.verdict).toMatch(/Links already minted on https:\/\/book\.client-firm\.test\/ stop working/);
            expect(r.verdict.endsWith(`Put that right, then run ${CMD} hostname remove --host ${H} --apply again.`)).toBe(true);
            expect(r.text).toMatch(/✓ the row of book\.client-firm\.test is off \(id \d+\)/);
            expect(await rows()).toEqual([made(7, 'off', ID, 1)]);
            expect(r.changing).toEqual([]);
            expect(pz.saas.hostnames).toHaveLength(1);
            await nothingHeld();
            // again while it is still down: the row was off already, and the line says so
            r = await remove(['--apply'], opts);
            expect(r.verdict).toMatch(/^NO-GO — the row of book\.client-firm\.test IS off \(it was already\): the app refuses the host\. The custom hostname was NOT deleted/);
            expect(await rows()).toEqual([made(7, 'off', ID, 1)]);
            // Cloudflare is back
            pz.saas.auth = null; pz.status = 'active'; if (!stub.zones.has(PZ)) stub.zones.set(PZ, zone);
            r = await remove(['--apply']);
            expect(r.ok).toBe(true);
            expect(r.changing).toEqual([`DELETE /custom_hostnames/${ID}`]);
            expect(pz.saas.hostnames).toEqual([]);
            expect(await rows()).toEqual([made(7, 'off', ID, 1)]);
          });

          test('the order: when the first request reaches Cloudflare the row is off already — and the token is not even looked for before', async () => {
            await live();
            const seen = [];
            const wrap = (inner) => async (url, opts) => { seen.push((await other.query('SELECT status FROM hosts WHERE hostname = ?', [H]))[0][0].status); return inner(url, opts); };
            const r = await remove(['--apply'], { wrap });
            expect(r.ok).toBe(true);
            expect(seen.length).toBeGreaterThanOrEqual(3);
            expect(new Set(seen)).toEqual(new Set(['off']));
          });

          test('what the database alone refuses is still refused BEFORE anything: a row that is no client hostname, an unlanded tree — nothing written, Cloudflare asked nothing', async () => {
            await host(H, 'public', 'active', 7, 1, null);
            let r = await remove(['--apply'], { env: {} });
            expect(r.verdict).toMatch(/a host attached by path routes, not a client hostname — this stage removes a client's hostname and nothing else\. Nothing was written$/);
            expect(await rows()).toEqual([made(7, 'active', null, 1)]);
            expect(r.sent).toEqual([]);
            await conn.query('DELETE FROM hosts');
            await live();
            r = await remove(['--apply'], { git: { dirty: true } });
            expect(r.verdict).toMatch(/has uncommitted changes — hostname remove only from a clean checkout/);
            expect(await rows()).toEqual([made(7, 'active', ID, 1)]);
            expect(r.sent).toEqual([]);
          });

          test('read-only is as it was: with Cloudflare down it is a NO-GO that wrote nothing — the row stays active', async () => {
            await live();
            pz.saas.auth = 403;
            const r = await remove();
            expect(r.ok).toBe(false);
            expect(r.verdict).toMatch(/HTTP 403: Cloudflare refused the API token/);
            expect(await rows()).toEqual([made(7, 'active', ID, 1)]);
            expect(r.changing).toEqual([]);
          });
        });
      });

      test('the whole life of one hostname: add → pending → ready → active → removed; the only changing requests are ONE POST and ONE DELETE', async () => {
        const all = [];
        const spawned = () => [...new Set(childEnvs.map((c) => c.cmd))].sort();
        for (const step of [() => add(), () => add(['--apply']), () => status(), () => { ready(); return status(); }, () => status(['--apply']), () => remove(), () => remove(['--apply']), () => status()]) {
          const r = await step();
          expect(r.ok).toBe(true);
          all.push(...r.changing);
        }
        expect(all).toEqual(['POST /custom_hostnames', expect.stringMatching(/^DELETE \/custom_hostnames\/[0-9a-f-]{36}$/)]);
        expect((await rowOf()).status).toBe('off');
        expect(pz.saas.hostnames).toEqual([]);
        expect(stub.unmodelled).toEqual([]);
        expect(spawned()).toEqual(['gcloud', 'git', 'npx']);               // every kind of child ran; afterEach holds each to an environment without the token
        // no session key exists in these runs, and no request carried the header that would hold one
        expect(stub.requests.some((q) => 'x-readonly-api-key' in q.headers)).toBe(false);
      });

      // ── S5e: adoption — an ACTIVE row attached as it stands, and the way back ──
      describe('add --adopt | status | release: a host the app already serves on a road of its own', () => {
        const whole = async (h = H) => { const [[r]] = await conn.query('SELECT * FROM hosts WHERE hostname = ?', [h]); return r || null; };
        const butId = (r) => { const { cf_custom_hostname_id: _cf, cf_adopted_at: _a, updated_at: _u, ...rest } = r; return rest; };
        const OWN = { mapping: 'own' };
        const adopt = (extra = [], o = OWN) => run(['hostname', 'add', '--host', H, '--adopt', ...extra], o);
        const release = (extra = [], o = OWN) => run(['hostname', 'release', '--host', H, ...extra], o);
        // the name BEFORE its DNS change: answered by the app on its own road — no cf-ray, the diagnostic path a dead end
        const direct = () => ({ key: 'never-sent', host: H, kind: 'public', mode: 'accept', throughHost: `127.0.0.1:${port}`, cache: null, direct: true });
        // …and AFTER it: through Cloudflare and the Worker, a landing host
        const pointed = (over = {}) => ({ key: 'never-sent', host: H, kind: 'public', mode: 'accept', throughHost: `127.0.0.1:${port}`, cache: null, landing: true, ...over });
        const RH = H.replace(/\./g, '\\.');
        beforeEach(() => { stub.app.on = direct(); });
        /** the firm's primary public host, served today, never a client hostname */
        const served = ({ brandId = null, primary = 1, redirect = 0 } = {}) => host(H, 'public', 'active', brandId, primary, null, redirect);

        test('read-only: says the TWO columns --apply writes (the id and the adoption mark) and that the tenant\'s DNS is not changed yet; no POST, no git, the row untouched', async () => {
          await served();
          const before = await whole();
          const r = await adopt();
          expect(r.verdict).toMatch(new RegExp(`^GO — CHECK passed, nothing written\\. --apply will: create the custom hostname at Cloudflare \\(a certificate by HTTP validation\\); write Cloudflare's id and the adoption mark into the ACTIVE row \\(id \\d+\\) and nothing else of it — status, is_primary, redirect_to_primary and brand_id stay as they are, and the app goes on serving ${RH} on its own road\\. The tenant's DNS is NOT changed yet: the record ${RECORD.replace(/\./g, '\\.')} replaces the name's present one only once hostname status reads the certificate ready\\. Next: ${CMD} hostname add --host ${RH} --adopt --apply$`));
          expect(r.text).toMatch(/✓ book\.client-firm\.test has a Cloud Run domain mapping of svpcac, Ready, its certificate provisioned: the app goes on serving the name there/);
          expect(r.changing).toEqual([]);
          expect(pz.saas.posts).toEqual([]);
          expect(r.calls.some((c) => /^git /.test(c))).toBe(false);
          expect(await whole()).toEqual(before);
        });

        test.each([
          ['the firm\'s primary', {}, 'http', []],
          ['a brand\'s redirecting second name, by TXT', { brandId: 7, primary: 0, redirect: 1 }, 'txt', ['--dcv', 'txt']],
        ])('--apply on %s: ONE POST { hostname, ssl: { method, type: dv } }, then the id and the adoption mark of the row — the whole row differs in those two alone and stays active', async (_n, kind, method, extra) => {
          await host('other.brand-site.test', 'public', 'active', 7, 1);
          await served(kind);
          const before = await whole();
          const otherBefore = await whole('other.brand-site.test');
          const r = await adopt([...extra, '--apply']);
          expect(r.ok).toBe(true);
          expect(r.changing).toEqual(['POST /custom_hostnames']);
          const post = r.reqs.find((q) => q.method === 'POST');
          expect(JSON.parse(post.body.toString())).toEqual({ hostname: H, ssl: { method, type: 'dv' } });
          expect(post.headers.authorization).toBe('Bearer ' + API_TOKEN);
          const after = await whole();
          expect(after.cf_custom_hostname_id).toBe(cf().id);
          expect(before.cf_adopted_at).toBe(null);
          expect(after.cf_adopted_at).toBeInstanceOf(Date);
          expect(butId(after)).toEqual(butId(before));
          expect(after.status).toBe('active');
          expect(await whole('other.brand-site.test')).toEqual(otherBefore);
          expect(r.verdict).toMatch(new RegExp(`^GO — ${RH} is ATTACHED at Cloudflare \\(custom hostname ${cf().id}\\) and its row is what it was but for that id and the adoption mark \\(row id \\d+, active\\)\\. The app serves it on its own road until the tenant's DNS changes\\. Next: ${CMD} hostname status --host ${RH} — until the certificate reads READY; only then the tenant's record: ${RECORD.replace(/\./g, '\\.')}$`));
          expect(r.text).toMatch(/the tenant's DNS is NOT touched yet/);
          expect(r.text).toMatch(/leave that record DNS only \(grey cloud\)\. For a zone hosted at Cloudflare there is no pre-validation of the hostname: the moment the record changes, traffic for the name goes to the platform — that change IS the cutover/);
          expect(r.text.indexOf('a clean checkout of')).toBeLessThan(r.text.indexOf('→ POST the custom hostname'));
          // the name itself was asked nothing by add
          expect(viaHost(r)).toEqual([]);
          await nothingHeld();
          // again: no second POST, the row not written
          const again = await adopt([...extra, '--apply']);
          expect(again.changing).toEqual([]);
          expect(again.text).toMatch(/the row holds that id and the adoption mark already \(id \d+, active\); nothing was written to it/);
          expect(await whole()).toEqual(after);
          const ro = await adopt(extra);
          expect(ro.verdict).toMatch(/^GO — CHECK passed: book\.client-firm\.test is attached as a custom hostname already \(row id \d+, active; Cloudflare: status "pending", ssl\.status "initializing"\); nothing left to write\. Next: .*hostname status --host/);
        });

        test.each([
          ['uncommitted changes', { dirty: true }, /has uncommitted changes — hostname add only from a clean checkout of a landed commit; nothing was changed/],
          ['a commit that is not on origin/main', { unlanded: true }, /is not on origin\/main — hostname add only what has landed; nothing was changed/],
        ])('--adopt --apply from a tree with %s: NO-GO before the POST and before the row', async (_n, git, re) => {
          await served();
          const before = await whole();
          const r = await adopt(['--apply'], { ...OWN, git });
          expect(r.verdict).toMatch(re);
          expect(r.changing).toEqual([]);
          expect(await whole()).toEqual(before);
        });

        test.each([
          ['gcloud finds no domain mapping (a host attached by path routes)', 'none', /^NO-GO — --adopt attaches a host the app serves on a road of its own and keeps that road as the undo, and gcloud finds no Cloud Run domain mapping of book\.client-firm\.test: the platform is the name's only road to the app\. An active public row without one is a host attached by path routes or a Worker route: adopting it is not built\. Nothing was written$/],
          ['the mapping was not read', 'unread', /^NO-GO — --adopt attaches .* and whether book\.client-firm\.test has a Cloud Run domain mapping was not read \(.*\)\. Put that right and run the stage again\. Nothing was written$/],
          ['the mapping is not ready', 'notready', /the Cloud Run domain mapping of book\.client-firm\.test exists but is not ready \(Ready not True, CertificateProvisioned not True\)\. Put that right and run the stage again\. Nothing was written$/],
          ['the mapping names another service', 'other', /the Cloud Run domain mapping of book\.client-firm\.test names "another-service", not svpcac\. Put that right/],
        ])('--adopt when %s: NO-GO — read-only and --apply — no POST, the row as it was', async (_n, mapping, re) => {
          await served();
          const before = await whole();
          for (const extra of [[], ['--apply']]) {
            const r = await adopt(extra, { mapping });
            expect(r.ok).toBe(false);
            expect(r.verdict).toMatch(re);
            expect(r.changing).toEqual([]);
            expect(pz.saas.posts).toEqual([]);
            expect(await whole()).toEqual(before);
          }
        });

        // S1: "missing" is ONE answer — NOT_FOUND naming this host and the kind DOMAIN_MAPPING. Anything else that says
        // "not found" (another resource, another kind, no resource at all) is unread: the stage stops, it does not conclude
        test.each(['vague-host', 'vague-kind', 'vague-bare'])('--adopt when gcloud answers a "not found" that is not this host\'s mapping (%s): the mapping was NOT READ — never "gcloud finds no domain mapping"', async (mapping) => {
          await served();
          const before = await whole();
          for (const extra of [[], ['--apply']]) {
            const r = await adopt(extra, { mapping });
            expect(r.ok).toBe(false);
            expect(r.verdict).toMatch(/^NO-GO — --adopt attaches .* and whether book\.client-firm\.test has a Cloud Run domain mapping was not read \(gcloud: .*\)\. Put that right and run the stage again\. Nothing was written$/);
            expect(r.verdict).not.toMatch(/finds no Cloud Run domain mapping/);
            expect(pz.saas.posts).toEqual([]);
            expect(await whole()).toEqual(before);
          }
        });

        // S4: `gcloud beta` is never run on a guess — a gcloud asked for a command group it lacks installs it by itself when prompts are off
        test.each([
          ['is not installed', 'missing', /^NO-GO — --adopt attaches .* was not read \(gcloud's beta component is not installed — install it once, by hand: gcloud components install beta \(this script never installs it, and never runs `gcloud beta` without it\)\)\. Put that right and run the stage again\. Nothing was written$/],
          ['could not be looked up', 'unread', /was not read \(whether gcloud's beta component is installed was not read, so the mapping was not asked \(gcloud: .*\)\)\. Put that right/],
        ])('gcloud\'s beta component %s: the mapping is unread, the line says how to install it, and `gcloud beta` is NOT run — read-only and --apply', async (_n, beta, re) => {
          await served();
          const before = await whole();
          for (const extra of [[], ['--apply']]) {
            const r = await adopt(extra, { ...OWN, beta });
            expect(r.ok).toBe(false);
            expect(r.verdict).toMatch(re);
            expect(r.calls.filter((c) => /^gcloud /.test(c) && !/run services describe/.test(c))).toEqual(['gcloud info --format=json(installation.components)']);
            expect(pz.saas.posts).toEqual([]);
            expect(await whole()).toEqual(before);
          }
        });

        test('the component is looked up ONCE a run, with a command that is local and installs nothing, before the first `gcloud beta` — and every gcloud child runs with prompts off', async () => {
          await served();
          const r = await adopt(['--apply']);
          expect(r.ok).toBe(true);
          const g = r.calls.filter((c) => /^gcloud (info|beta)/.test(c));
          expect(g[0]).toBe('gcloud info --format=json(installation.components)');
          expect(g.filter((c) => /^gcloud info/.test(c))).toHaveLength(1);
          expect(g.filter((c) => /^gcloud beta/.test(c)).length).toBeGreaterThanOrEqual(1);
          expect(childEnvs.filter((c) => c.cmd === 'gcloud').every((c) => c.env.CLOUDSDK_CORE_DISABLE_PROMPTS === '1')).toBe(true);
        });

        test.each([
          ['there is no row', () => {}, /has no hosts row — --adopt attaches a row that EXISTS: an active public row \(a host the app already serves\) or an active portal row/],
          ['the row is pending', () => host(H, 'public', 'pending', 7, 0, null), /status 'pending' \(id \d+\), not active/],
          ['the row is off', () => host(H, 'public', 'off', 7, 0, null), /status 'off'/],
          ['the row is an app row', () => host(H, 'app', 'active', null), /role 'app'/],
        ])('--adopt when %s: NO-GO before Cloudflare is asked to create anything — read-only and --apply', async (_n, setup, re) => {
          await setup();
          const before = await rows();
          for (const extra of [[], ['--apply']]) {
            const r = await adopt(extra);
            expect(r.verdict).toMatch(re);
            expect(r.changing).toEqual([]);
            expect(pz.saas.posts).toEqual([]);
            expect(await rows()).toEqual(before);
          }
        });

        test('a plain add (no --adopt) of a served host is refused and NAMES --adopt; nothing is created', async () => {
          await served({ brandId: 7 });
          const r = await add(['--apply'], OWN);
          expect(r.verdict).toMatch(/an active public row with no custom hostname id .* A host the app already serves on a road of its own is attached AS IT STANDS by hostname add --adopt, which writes the id and the adoption mark and nothing else; nothing was written/);
          expect(pz.saas.posts).toEqual([]);
        });

        test('the hostname is created and the id cannot be written: NO-GO that says the row is as it was and names both ways on; the next run writes only the id', async () => {
          await served();
          const before = await whole();
          const wrapConn = (c) => ({ ...c, query: async (sql, params) => { if (/^UPDATE hosts SET cf_custom_hostname_id/.test(sql)) throw new Error('Lost connection to MySQL server during query'); return c.query(sql, params); }, end: async () => {} });
          let r = await adopt(['--apply'], { ...OWN, wrapConn });
          expect(r.verdict).toMatch(new RegExp(`^NO-GO — the database write failed \\(Lost connection to MySQL server during query\\)\\. The custom hostname ${RH} EXISTS at Cloudflare \\(id ${cf().id}\\) and the row does not hold its id; the row is as it was, and the app serves ${RH} as before\\. Run ${CMD} hostname add --host ${RH} --adopt --apply again \\(it finds the hostname and writes only the id and the adoption mark\\), or ${CMD} hostname release --host ${RH} --apply to delete the custom hostname again$`));
          expect(await whole()).toEqual(before);
          // S2: the half-way state is SAID by the read-only stages — an active public row with no id, and a custom hostname of its name at Cloudflare
          const half = new RegExp(`^NO-GO — ${RH} is an active public row with NO custom hostname id, and Cloudflare HAS a custom hostname of that name \\(id ${cf().id}, status "pending"\\) — an adoption that stopped half-way: the hostname was created and the row was not written\\. The app serves the name as before\\. ${CMD} hostname add --host ${RH} --adopt --apply goes on from there \\(it finds the hostname and writes only the row\\); ${CMD} hostname release --host ${RH} --apply deletes the custom hostname and leaves the row as it is\\. Nothing was written$`);
          for (const extra of [[], ['--apply']]) {
            const s = await status(extra, OWN);
            expect(s.verdict).toMatch(half);
            expect(s.changing).toEqual([]);
            expect(s.verdict).not.toMatch(/hostname remove/);
          }
          expect(await whole()).toEqual(before);
          r = await adopt(['--apply']);
          expect(r.changing).toEqual([]);
          expect((await whole()).cf_custom_hostname_id).toBe(cf().id);
          expect(pz.saas.hostnames).toHaveLength(1);
        });

        describe('status of an adopted row: two statuses reported, never a write', () => {
          test('attached by HTTP, the DNS not pointed: GO that says ATTACHED and NOT READY, and why — the row untouched, read-only and --apply', async () => {
            await served();
            await adopt(['--apply']);
            const before = await whole();
            for (const extra of [[], ['--apply']]) {
              const r = await status(extra, OWN);
              expect(r.verdict).toMatch(new RegExp(`^GO — ${RH} is ATTACHED at Cloudflare and the tenant's DNS is not pointed at the platform \\(Cloudflare: status "pending"\\): the app serves it on its own road, and its row is untouched \\(id \\d+, active, primary\\)\\. the certificate is NOT READY \\(ssl\\.status "initializing"\\)\\. The name's own record is NOT changed yet\\. With HTTP validation the certificate is issued only AFTER the name points at the platform — a gap at the cutover; to have it first, release the hostname and adopt it again with --dcv txt\\. Next: ${CMD} hostname status --host ${RH} again$`));
              expect(r.text).toMatch(/Cloudflare: status "pending" \(the hostname\), ssl\.status "initializing" \(the certificate, validated by http\)/);
              expect(r.changing).toEqual([]);
              expect(r.calls.some((c) => /^git /.test(c))).toBe(false);
              expect(await whole()).toEqual(before);
            }
          });

          test('attached by TXT: the TXT record is printed WHOLE (its value is public DNS data, never masked) and the verdict reads NOT READY until ssl.status is active; then READY and the record the tenant may now change', async () => {
            await served();
            await adopt(['--dcv', 'txt', '--apply']);
            const before = await whole();
            let r = await status([], OWN);
            expect(r.verdict).toMatch(/NOT READY \(ssl\.status "initializing"\)\. The name's own record is NOT changed yet\. Cloudflare has not answered the TXT validation record yet/);
            expect(stub.walk(cf())).toEqual(['pending', 'pending_validation']);
            const txt = cf().ssl.validation_records[0];
            expect(txt.txt_value).toMatch(/^[0-9a-f]{32}$/);                  // the shape the masker's hex rule would shred
            r = await status([], OWN);
            expect(r.text).toContain(`      _acme-challenge.${H}  TXT  ${txt.txt_value}   [pending]`);
            expect(r.text).toMatch(/→ the certificate's TXT validation record, to create in the tenant's DNS as written/);
            expect(r.verdict).toMatch(new RegExp(`the certificate is NOT READY \\(ssl\\.status "pending_validation"\\)\\. The name's own record is NOT changed yet\\. Next: the tenant creates the TXT record printed above; then ${CMD} hostname status --host ${RH} until the certificate reads READY$`));
            expect(r.verdict).not.toMatch(/may now REPLACE/);
            expect(await whole()).toEqual(before);
            // the tenant created the TXT record: the certificate is issued while the hostname itself is still pending
            expect(stub.txtIssue(cf())).toEqual(['pending', 'active']);
            for (const extra of [[], ['--apply']]) {
              r = await status(extra, OWN);
              expect(r.verdict).toMatch(new RegExp(`the certificate is READY \\(ssl\\.status "active"\\)\\. The tenant may now REPLACE the name's present record with ${RECORD.replace(/\./g, '\\.')} — DNS only; that change is the cutover, and putting the old record back is its undo\\. Next: after the DNS change: ${CMD} hostname status --host ${RH}, then ${CMD} check --host ${RH}$`));
              expect(r.text).not.toMatch(/TXT validation record/);
              expect(r.changing).toEqual([]);
              expect(await whole()).toEqual(before);
            }
          });

          test.each(['own', 'none', 'unread', 'other'])('the same Cloudflare state on a row WITHOUT the mark is a fault, not "attached": NO-GO naming remove — whatever gcloud would say of a mapping ("%s"), which is not asked', async (mapping) => {
            stub.seedHostname(pz, H, { id: ID, status: 'pending', ssl: { status: 'initializing', method: 'http', type: 'dv' } });
            await host(H, 'public', 'active', 7, 1, ID);
            const r = await status([], { mapping });
            expect(r.verdict).toMatch(new RegExp(`^NO-GO — ${RH} is an ACTIVE client hostname .* not a hostname in service: .* if it does not come back: ${CMD} hostname remove --host ${RH} --apply$`));
            expect(r.verdict).not.toMatch(/release/);
            expect(r.calls.some((c) => /^gcloud (info|beta)/.test(c))).toBe(false);
          });

          test.each([
            ['none', /and gcloud finds no Cloud Run domain mapping of book\.client-firm\.test: the platform is the name's only road to the app — until the tenant's DNS points at the platform, nothing is shown to serve the name\. Its row is untouched \(id \d+, active\) and this script never switches it off\. Put the domain mapping right \(.*\), or — if the name is to be served by the platform alone — go on to the tenant's DNS change once the certificate reads READY\.$/],
            ['notready', /and the Cloud Run domain mapping of book\.client-firm\.test exists but is not ready .* Put the domain mapping right /],
            ['other', /names "another-service", not svpcac — until the tenant's DNS points at the platform, nothing is shown to serve the name/],
            ['unread', /and whether book\.client-firm\.test has a Cloud Run domain mapping was not read \(.*\) — .* this script never switches it off\. Put the read right and run node scripts\/frontDoor\.js hostname status --host book\.client-firm\.test again\.$/],
          ])('an ADOPTED row, attached, whose own road is "%s": the mark still says what the row is — a NO-GO about the road that never names remove, and nothing is written (read-only and --apply)', async (mapping, re) => {
            await served();
            await adopt(['--apply']);
            const before = await whole();
            for (const extra of [[], ['--apply']]) {
              const r = await status(extra, { mapping });
              expect(r.ok).toBe(false);
              expect(r.verdict).toMatch(new RegExp(`^NO-GO — ${RH} is an ADOPTED host, ATTACHED at Cloudflare \\(status "pending"; the certificate is NOT READY \\(ssl\\.status "initializing"\\)\\), and `));
              expect(r.verdict).toMatch(re);
              expect(r.text).not.toMatch(/hostname remove/);
              expect(r.changing).toEqual([]);
              expect(await whole()).toEqual(before);
            }
          });

          // the three ways Cloudflare stops holding an adopted host's hostname as ours: the way out is release, by the mark
          test.each([
            ['Cloudflare has none of that name', () => { pz.saas.hostnames.splice(0); }, /^NO-GO — Cloudflare has NO custom hostname book\.client-firm\.test any more, and its row is active \(id \d+\) — the app still counts it as a host\. /],
            ['Cloudflare reports it moved', () => { cf().status = 'moved'; }, /^NO-GO — Cloudflare reports book\.client-firm\.test "moved" — /],
            ['Cloudflare holds ANOTHER id under the name', () => { cf().id = ID2; }, /^NO-GO — the row of book\.client-firm\.test \(id \d+\) holds the id of another custom hostname than the one Cloudflare has under that name — an earlier one\. /],
          ])('an ADOPTED row and %s: status is a NO-GO naming release — never remove — with the own road standing, gone or unread alike', async (_n, arrange, re) => {
            await served();
            await adopt(['--apply']);
            const before = await whole();
            arrange();
            for (const mapping of ['own', 'none', 'unread']) {
              const r = await status([], { mapping });
              expect(r.verdict).toMatch(re);
              expect(r.verdict).toMatch(new RegExp(`it is an ADOPTED host, so its row stays active: ${CMD} hostname release --host ${RH} --apply deletes the custom hostname and clears the id and the adoption mark \\(the undo of the adoption\\)$`));
              expect(r.text).not.toContain('remove');
              expect(await whole()).toEqual(before);
            }
          });

          test.each([
            ['a primary', 'GET', {}],
            ['a row that redirects to its primary', 'POST', { brandId: 7, primary: 0, redirect: 1 }],
          ])('after the DNS change, both statuses active, on %s: status and primary are NOT changed (read-only and --apply), and the name is reported arriving through the Worker — asked without a key, by %s', async (_n, verb, kind) => {
            if (kind.redirect) await host('main.brand-site.test', 'public', 'active', 7, 1);
            await served(kind);
            await adopt(['--apply']);
            const before = await whole();
            ready();
            stub.app.on = pointed(kind.redirect ? { canonical: 'main.brand-site.test' } : {});
            for (const extra of [[], ['--apply']]) {
              const r = await status(extra, OWN);
              expect(r.verdict).toMatch(new RegExp(`^GO — ${RH} is an active client hostname \\(row id \\d+${kind.redirect ? '' : ', primary'}\\) and Cloudflare reports both statuses active; nothing to write\\. Next: ${CMD} check --host ${RH}$`));
              expect(r.text).toMatch(new RegExp(`✓ IPv4: without a key ${RH}/api/readonly/front-door answers 401${verb === 'POST' ? ' to a POST' : ''} — the app's key gate, through Cloudflare: the name ARRIVES through the Worker`));
              // (the bridge has no IPv6 road: that family is "untested", and one question reaches the name)
              expect(viaHost(r).map((q) => `${q.method} ${q.url}`)).toEqual([`${verb} /api/readonly/front-door`]);
              expect(viaHost(r).some((q) => 'x-readonly-api-key' in q.headers || 'authorization' in q.headers)).toBe(false);
              expect(r.reqs.filter((q) => q.method !== 'GET' && q.url.startsWith('/client/v4'))).toEqual([]);   // nothing at Cloudflare was changed (the keyless POST went to the name)
              expect(await whole()).toEqual(before);
            }
          });

          test('both statuses active and the name NOT arriving from this machine: said as a ! — the verdict and the row do not change', async () => {
            await served();
            await adopt(['--apply']);
            const before = await whole();
            ready();
            const r = await status([], OWN);                                 // stub.app.on is still the name's own road
            expect(r.ok).toBe(true);
            expect(r.text).toMatch(/! IPv4: book\.client-firm\.test\/api\/readonly\/front-door .* — from this machine the name does NOT arrive through the Worker \(no cf-ray: the tenant's DNS is not pointed at the platform, or a resolver still holds the old record for its TTL\)/);
            expect(await whole()).toEqual(before);
          });
        });

        describe('remove never switches an adopted row off: the MARK on the row decides, and nothing outside the database is asked', () => {
          const REFUSED = new RegExp(`^NO-GO — ${RH} is an ADOPTED host \\(id \\d+: cf_adopted_at is set\\) — a host the app served before it was attached as a custom hostname\\. Its row is NEVER switched off by this script: the name would go on arriving with no active row, and every link sent on it would be dead\\. It is taken off the platform by hostname release, which deletes the custom hostname and leaves the row active — and which refuses too when the name's Cloud Run domain mapping is gone: ref/FRONT_DOOR_RUNBOOK\\.md, under "A client's own hostname \\(Cloudflare for SaaS\\)" — "An adopted host whose domain mapping is gone has no scripted way off" says what is left then: ${CMD} hostname release --host ${RH} --apply\\. Nothing was written$`);
          /** every statement the stage sent that could change a row */
          const writes = () => { const seen = []; return { seen, wrapConn: (c) => ({ ...c, query: async (sql, params) => { if (/^\s*(UPDATE|INSERT|DELETE|REPLACE|ALTER)/i.test(sql)) seen.push(sql); return c.query(sql, params); }, end: async () => {} }) }; };
          const neverSwitchedOff = async (o, before) => {
            for (const extra of [[], ['--apply']]) {
              const w = writes();
              const r = await remove(extra, { ...o, wrapConn: w.wrapConn });
              expect(r.ok).toBe(false);
              expect(r.verdict).toMatch(REFUSED);
              expect(r.verdict).not.toMatch(/remove/);                       // (the banner names the stage; no line names remove as a way on)
              expect(r.text.split('\n').slice(1).join('\n')).not.toMatch(/remove --apply|hostname remove/);
              expect(w.seen).toEqual([]);                                  // no UPDATE
              expect(r.changing).toEqual([]);
              expect(pz.saas.deletes).toEqual([]);                           // no DELETE at Cloudflare
              expect(r.sent).toEqual([]);                                    // Cloudflare was asked nothing at all
              expect(r.calls.filter((c) => /^gcloud |^git /.test(c))).toEqual([]);   // nor gcloud, nor the tree
              expect(await whole()).toEqual(before);
              expect((await whole()).status).toBe('active');
            }
          };

          // M1, the state the review found: an adopted host whose Cloud Run domain mapping was later DELETED
          test.each(['none', 'own', 'unread', 'notready', 'other', 'vague-bare'])('an adopted row whose mapping now reads "%s": NO-GO naming release — read-only and --apply — the row stays active, no DELETE, no UPDATE, gcloud not asked', async (mapping) => {
            await served();
            await adopt(['--apply']);
            await neverSwitchedOff({ mapping }, await whole());
          });

          test('…and with gcloud\'s beta component missing, or gcloud down altogether: the same refusal — it never depended on gcloud', async () => {
            await served();
            await adopt(['--apply']);
            const before = await whole();
            await neverSwitchedOff({ mapping: 'none', beta: 'missing' }, before);
            await neverSwitchedOff({ mapping: 'none', gcloud: 'no', beta: 'unread' }, before);
          });

          test.each([
            ['pending (attached, the DNS not pointed)', () => {}],
            ['moved', () => { cf().status = 'moved'; }],
            ['active', () => { ready(); }],
            ['held under ANOTHER id', () => { cf().id = ID2; }],
            ['gone', () => { pz.saas.hostnames.splice(0); }],
          ])('the mapping deleted AND Cloudflare reporting the hostname %s: remove is refused the same way — and neither status nor remove prints "remove --apply" for the row', async (_n, arrange) => {
            await served();
            await adopt(['--apply']);
            const before = await whole();
            arrange();
            await neverSwitchedOff({ mapping: 'none' }, before);
            const s = await status([], { mapping: 'none' });
            expect(s.text).not.toMatch(/remove --apply|hostname remove/);
            expect(await whole()).toEqual(before);
          });

          test('a PENDING row and an OFF row ask gcloud nothing about a mapping: their removal does not depend on it', async () => {
            await add(['--apply']);
            let r = await remove(['--apply'], { mapping: 'unread' });
            expect(r.ok).toBe(true);
            expect(r.calls.some((c) => /domain-mappings|gcloud info/.test(c))).toBe(false);
            r = await remove(['--apply'], { mapping: 'unread' });
            expect(r.ok).toBe(true);
            expect(r.calls.some((c) => /domain-mappings|gcloud info/.test(c))).toBe(false);
          });

          // a row WITHOUT the mark is a client hostname born pending: removed as before — and what gcloud would say of a
          // mapping of that name (its own, another service's, unread) has no part in it: it is not asked
          test.each(['none', 'own', 'other', 'unread', 'notready'])('an ACTIVE client hostname WITHOUT the mark is removed — the row off, ONE DELETE — whatever a mapping of its name would read ("%s"): gcloud is not asked', async (mapping) => {
            await live();
            const ro = await remove([], { mapping });
            expect(ro.verdict).toMatch(/^GO — CHECK passed, nothing written\. --apply will: switch the row off \(id \d+; the app stops serving book\.client-firm\.test within 60 s\); then delete the custom hostname at Cloudflare /);
            const r = await remove(['--apply'], { mapping, beta: 'missing' });
            expect(r.ok).toBe(true);
            expect(r.changing).toEqual([`DELETE /custom_hostnames/${ID}`]);
            expect([...ro.calls, ...r.calls].filter((c) => /domain-mappings|gcloud info/.test(c))).toEqual([]);
            expect((await rowOf()).status).toBe('off');
          });
        });

        // round 3, MUST 1: a PLAIN add (no --adopt) on a row that carries the mark never names its removal
        describe('plain hostname add on an ADOPTED row: refused from the row, before Cloudflare is asked what it holds — and no line names remove', () => {
          const plainAdd = (extra, o) => run(['hostname', 'add', '--host', H, ...extra], o);
          const NOT_ADDED = new RegExp(`^NO-GO — ${RH} is an ADOPTED host \\(id \\d+, status 'active': cf_adopted_at is set\\) — a host the app served before it was attached as a custom hostname: there is nothing to add, and this stage writes nothing to such a row\\. hostname status says where it stands; its way off the platform is hostname release; nothing was written$`);
          const sqlWrites = () => { const seen = []; return { seen, wrapConn: (c) => ({ ...c, query: async (sql, params) => { if (/^\s*(UPDATE|INSERT|DELETE|REPLACE|ALTER)/i.test(sql)) seen.push(sql); return c.query(sql, params); }, end: async () => {} }) }; };
          test.each([
            ['as the adoption left it (pending at Cloudflare)', () => {}],
            ['moved', () => { cf().status = 'moved'; }],
            ['held under ANOTHER id', () => { cf().id = ID2; }],
            ['gone', () => { pz.saas.hostnames.splice(0); }],
            ['in service', () => { ready(); }],
          ])('Cloudflare reporting the hostname %s: NO-GO naming status and release — read-only and --apply, with and without --brand — the row whole, nothing sent to Cloudflare that changes anything', async (_n, arrange) => {
            await served();
            await adopt(['--apply']);
            const before = await whole();
            arrange();
            const posts = pz.saas.posts.length;
            for (const mapping of ['own', 'none']) {
              for (const extra of [[], ['--apply'], ['--brand', '7'], ['--brand', '7', '--apply'], ['--dcv', 'txt', '--apply']]) {
                const w = sqlWrites();
                const r = await plainAdd(extra, { mapping, wrapConn: w.wrapConn });
                expect(r.ok).toBe(false);
                expect(r.verdict).toMatch(NOT_ADDED);
                expect(r.text.split('\n').slice(1).join('\n')).not.toMatch(/remove/);
                expect(w.seen).toEqual([]);
                expect(r.changing).toEqual([]);
                expect(r.sent.filter((q) => /custom_hostnames/.test(q.url))).toEqual([]);   // refused before Cloudflare is asked what it holds
                expect(await whole()).toEqual(before);
              }
            }
            expect(pz.saas.posts.length).toBe(posts);
            expect(pz.saas.deletes).toEqual([]);
          });

          test('add --adopt again with another validation method than the hostname has: the ! line says release and adopt again — for an adopted row it never says remove', async () => {
            await served();
            await adopt(['--apply']);
            for (const extra of [[], ['--apply']]) {
              const r = await adopt(['--dcv', 'txt', ...extra]);
              expect(r.text).toMatch(/! Cloudflare's custom hostname validates its certificate by "http", not by txt as asked here — this stage does not change it \(release it and adopt it again for another method\)/);
              expect(r.text.split('\n').slice(1).join('\n')).not.toMatch(/remove/);
            }
            // a client hostname born pending is told the other way
            pz.saas.hostnames.splice(0);
            await conn.query('DELETE FROM hosts WHERE hostname = ?', [H]);
            await add(['--apply']);
            expect((await add(['--dcv', 'txt'])).text).toMatch(/this stage does not change it \(remove it and add it again for another method\)/);
          });

          test('a row adopted BETWEEN this run\'s plan and its write: the NO-GO after the custom hostname was found says the row is an adopted host and names hostname status — not "remove --apply to take it back out"', async () => {
            await host(H, 'public', 'pending', 7, 0, null);
            stub.seedHostname(pz, H, { id: ID, status: 'pending', ssl: { status: 'initializing', method: 'http', type: 'dv' } });
            // the mark lands as the write's transaction opens (a hand edit: no stage of this script marks a pending row)
            const wrapConn = (c) => ({ ...c, query: async (sql, params) => { if (/^START TRANSACTION/.test(sql)) await c.query('UPDATE hosts SET cf_adopted_at = ? WHERE hostname = ?', [ADOPTED_AT, H]); return c.query(sql, params); }, end: async () => {} });
            const r = await add(['--apply'], { wrapConn });
            expect(r.verdict).toMatch(new RegExp(`^NO-GO — ${RH} is an ADOPTED host \\(id \\d+, status 'pending': cf_adopted_at is set\\) .*; nothing was written\\. The custom hostname ${RH} EXISTS at Cloudflare \\(id ${ID}\\), and the row of ${RH} is an ADOPTED host this stage did not write: ${CMD} hostname status --host ${RH} says where it stands$`));
            expect(r.text.split('\n').slice(1).join('\n')).not.toMatch(/remove/);
            expect(r.changing).toEqual([]);
            expect((await whole()).cf_custom_hostname_id).toBe(null);
          });

          test('the write fails and the row cannot be read again: the NO-GO names hostname status and NO way out — the row may be anything', async () => {
            stub.seedHostname(pz, H, { id: ID, status: 'pending', ssl: { status: 'initializing', method: 'http', type: 'dv' } });
            let dead = false;
            const wrapConn = (c) => ({ ...c, query: async (sql, params) => { if (/^INSERT INTO hosts/.test(sql)) dead = true; if (dead && !/^ROLLBACK/.test(sql)) throw new Error('Lost connection to MySQL server during query'); return c.query(sql, params); }, end: async () => {} });
            const r = await add(['--apply'], { wrapConn });
            expect(r.verdict).toBe(`NO-GO — the database write failed (Lost connection to MySQL server during query). The custom hostname ${H} EXISTS at Cloudflare (id ${ID}), and the row of ${H} could not be read again: ${CMD} hostname status --host ${H} says where it stands and names the way on`);
            expect(r.verdict).not.toMatch(/remove|release/);
            expect(await rows()).toEqual([]);
          });
        });

        // round 3, item 2: a hand-made row — the mark, status pending — is written by neither stage that writes a pending row
        describe('a PENDING row that carries the mark (a hand state): hostname add and hostname status refuse it and write nothing', () => {
          const HAND = new RegExp(`^NO-GO — ${RH} carries the adoption mark \\(cf_adopted_at\\) and its row has status 'pending' \\(id \\d+\\), not active — a state no stage of this script writes, and none undoes: release acts on an ACTIVE row only, and a marked row is never switched off or turned on here\\. Look at the row in the SU db console and put it right there \\(an adopted host is an active row\\)\\. Nothing was written$`);
          test.each([['no id', null, () => {}], ['its id, Cloudflare reporting both statuses active', ID, () => { stub.seedHostname(pz, H, { id: ID, status: 'active', ssl: { status: 'active', method: 'http', type: 'dv' } }); }]])('%s: add --apply and status --apply are NO-GOs, the row whole, nothing changed at Cloudflare', async (_n, id, arrange) => {
            await host(H, 'public', 'pending', 7, 0, id);
            await mark();
            arrange();
            const before = await whole();
            for (const extra of [[], ['--apply']]) {
              let r = await add(extra);
              expect(r.verdict).toMatch(new RegExp(`^NO-GO — ${RH} is an ADOPTED host \\(id \\d+, status 'pending': cf_adopted_at is set\\) .* nothing to add`));
              expect(r.changing).toEqual([]);
              r = await status(extra);
              expect(r.verdict).toMatch(HAND);
              expect(r.changing).toEqual([]);
              expect(r.sent).toEqual([]);                                   // said from the row, before anything is asked
              for (const stage of [remove, release]) {
                r = await stage(extra);
                expect(r.verdict).toMatch(HAND);
                expect(r.changing).toEqual([]);
              }
              expect(await whole()).toEqual(before);
            }
            expect(pz.saas.posts).toEqual([]);
          });
        });

        // round 3, nit 5: the mark on a row that was switched OFF by hand
        test('an adopted row switched OFF by hand: status, release and remove say that state as it is — never "its row stays active", never a release or a remove command', async () => {
          await served();
          await adopt(['--apply']);
          await conn.query("UPDATE hosts SET status = 'off' WHERE hostname = ?", [H]);
          const before = await whole();
          const HAND = new RegExp(`^NO-GO — ${RH} carries the adoption mark \\(cf_adopted_at\\) and its row has status 'off' \\(id \\d+\\), not active — a state no stage of this script writes, and none undoes: .* \\(an adopted host is an active row\\)\\. Nothing was written$`);
          for (const arrange of [() => {}, () => { cf().status = 'moved'; }, () => { pz.saas.hostnames.splice(0); }]) {
            arrange();
            for (const stage of [status, release, remove]) {
              for (const extra of [[], ['--apply']]) {
                const r = await stage(extra, OWN);
                expect(r.verdict).toMatch(HAND);
                expect(r.text.split('\n').slice(1).join('\n')).not.toMatch(/stays active|remove|release --host|was removed/);
                expect(r.changing).toEqual([]);
                expect(await whole()).toEqual(before);
              }
            }
          }
        });

        // round 3, nit 4: Cloudflare asked about a half-way adoption and not answering is SAID
        test.each([
          ['the API does not answer', (inner) => async (url, opts) => { if (/custom_hostnames/.test(url)) throw new Error('no answer within 20 s'); return inner(url, opts); }],
          ['the API answers 500', (inner) => async (url, opts) => { if (/custom_hostnames/.test(url)) return { status: 500, headers: {}, body: Buffer.from(JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Internal error' }], result: null })) }; return inner(url, opts); }],
          ['the zone list does not answer', (inner) => async (url, opts) => { if (/\/zones\?name=/.test(url)) throw new Error('no answer within 20 s'); return inner(url, opts); }],
        ])('status of an ACTIVE public row with no id when %s: NO-GO "Cloudflare was not read" — never "a host attached by path routes", which nobody has shown', async (_n, wrap) => {
          await served();
          const before = await whole();
          for (const extra of [[], ['--apply']]) {
            const r = await status(extra, { ...OWN, wrap });
            expect(r.verdict).toMatch(new RegExp(`^NO-GO — ${RH} is an active public row with no custom hostname id \\(id \\d+\\), and Cloudflare was not read \\(.+\\) — whether it is a host attached by path routes or an adoption that stopped half-way, with a custom hostname of that name left at Cloudflare, is not shown\\. Nothing was written$`));
            expect(r.verdict).not.toMatch(/not a client hostname|remove/);
            expect(r.changing).toEqual([]);
          }
          expect(await whole()).toEqual(before);
          // answered, with none of that name: the row is what it looks like
          expect((await status([], OWN)).verdict).toMatch(/a host attached by path routes, not a client hostname\. Nothing was written$/);
        });

        describe('release: the undo of an adoption — the custom hostname deleted, the id cleared, the row left ACTIVE', () => {
          const adopted = async (kind = {}) => { await served(kind); await adopt(['--apply']); return whole(); };

          test('read-only: both steps in order and what stays; nothing is changed', async () => {
            const before = await adopted();
            const r = await release();
            expect(r.verdict).toMatch(new RegExp(`^GO — CHECK passed, nothing written\\. --apply will: delete the custom hostname at Cloudflare \\(id ${cf().id}; its certificate is revoked\\); then clear the custom hostname id and the adoption mark of the row \\(id \\d+\\)\\. The row stays ACTIVE — status, is_primary, redirect_to_primary and brand_id are not written — and the app goes on serving ${RH} on its own road\\. Next: ${CMD} hostname release --host ${RH} --apply$`));
            expect(r.text).toMatch(/✓ asked without a key over IPv4, book\.client-firm\.test does not answer through Cloudflare \(no cf-ray\): from here the name is on its own road/);
            expect(viaHost(r).map((q) => `${q.method} ${q.url}`)).toEqual(['GET /api/readonly/front-door']);
            expect(viaHost(r).some((q) => 'x-readonly-api-key' in q.headers)).toBe(false);
            expect(r.changing).toEqual([]);
            expect(await whole()).toEqual(before);
            expect(r.calls.some((c) => /^git /.test(c))).toBe(false);
          });

          test.each([
            ['the firm\'s primary', {}],
            ['a brand\'s redirecting second name', { brandId: 7, primary: 0, redirect: 1 }],
          ])('--apply on %s: ONE DELETE by the id, sent BEFORE the row is written; then the id and the adoption mark are NULL and the whole row is otherwise what it was — still active', async (_n, kind) => {
            const before = await adopted(kind);
            const id = cf().id;
            let idAtDelete = 'unseen';
            const wrap = (inner) => async (url, opts = {}) => {
              if (opts.method === 'DELETE') idAtDelete = (await other.query('SELECT cf_custom_hostname_id AS cf FROM hosts WHERE hostname = ?', [H]))[0][0].cf;
              return inner(url, opts);
            };
            const r = await release(['--apply'], { ...OWN, wrap });
            expect(r.ok).toBe(true);
            expect(idAtDelete).toBe(id);
            expect(r.changing).toEqual([`DELETE /custom_hostnames/${id}`]);
            expect(r.reqs.find((q) => q.method === 'DELETE').headers.authorization).toBe('Bearer ' + API_TOKEN);
            const after = await whole();
            expect(before.cf_adopted_at).toBeInstanceOf(Date);
            expect(after.cf_custom_hostname_id).toBe(null);
            expect(after.cf_adopted_at).toBe(null);
            expect(after.status).toBe('active');
            expect(butId(after)).toEqual(butId(before));
            expect(cf()).toBe(null);
            expect(r.verdict).toMatch(new RegExp(`^GO — ${RH} is released: Cloudflare has no custom hostname of that name and the row holds no id\\. The row stays ACTIVE — .* Next: ${CMD} check --host ${RH}$`));
            expect(r.text.indexOf('a clean checkout of')).toBeLessThan(r.text.indexOf('→ DELETE the custom hostname'));
            await nothingHeld();
            // again: nothing to do, nothing sent that changes anything
            const again = await release(['--apply']);
            expect(again.verdict).toMatch(/^GO — nothing to release: book\.client-firm\.test is an active public row with no custom hostname id, and Cloudflare has no custom hostname of that name\./);
            expect(again.changing).toEqual([]);
            expect(await whole()).toEqual(after);
          });

          test('the name STILL arrives through Cloudflare (the tenant\'s DNS points at the platform): NO-GO — read-only and --apply — no DELETE, the row keeps its id', async () => {
            const before = await adopted();
            ready();
            stub.app.on = pointed();
            for (const extra of [[], ['--apply']]) {
              const r = await release(extra);
              expect(r.verdict).toMatch(/^NO-GO — over IPv4, book\.client-firm\.test still answers THROUGH Cloudflare \(a cf-ray header, status 401\): the tenant's DNS points at the platform, and deleting the custom hostname now would leave the name with nobody to serve it\. First the tenant puts the name's old record back \(the undo of the cutover\) and its TTL passes; then run this again\. Nothing was written\.$/);
              expect(r.changing).toEqual([]);
              expect(pz.saas.deletes).toEqual([]);
              expect(await whole()).toEqual(before);
            }
          });

          test('the name gives this machine no answer at all: that it no longer arrives through Cloudflare is NOT shown — NO-GO, no DELETE', async () => {
            const before = await adopted();
            const dead = (code) => (inner) => async (url, opts) => { if (!String(url).includes('/client/v4') && new URL(url).host === H) throw Object.assign(new Error('x ' + code), { code }); return inner(url, opts); };
            let r = await release(['--apply'], { ...OWN, wrap: dead('ENOTFOUND') });
            expect(r.verdict).toMatch(/^NO-GO — book\.client-firm\.test was not reachable over either address family from this machine — that the name no longer arrives through Cloudflare is not shown\. Nothing was written\.$/);
            r = await release(['--apply'], { ...OWN, wrap: dead('ECONNRESET') });
            expect(r.verdict).toMatch(/^NO-GO — over IPv4, book\.client-firm\.test asked without a key ended in ECONNRESET — that the name no longer arrives through Cloudflare is not shown\. Nothing was written\.$/);
            expect(pz.saas.deletes).toEqual([]);
            expect(await whole()).toEqual(before);
          });

          test.each([
            ['the adopted host\'s own road is gone (its mapping was deleted): put it back, or leave the hostname attached — never remove', 'none', /^NO-GO — release leaves book\.client-firm\.test an ACTIVE host of the app without its custom hostname — right only for a name that reaches the app on a road of its own, and gcloud finds no Cloud Run domain mapping of book\.client-firm\.test: the platform is the name's only road to the app\. The row is not switched off by this script either: put the domain mapping back first \(.*\), or leave the hostname attached — the platform is then the name's only road\. Nothing was written$/],
            ['gcloud says "not found" of something that is not this mapping: unread, never "there is none"', 'vague-kind', /^NO-GO — release leaves .* was not read \(.*\)\. Put that right and run the stage again\. Nothing was written$/],
            ['the mapping was not read', 'unread', /^NO-GO — release leaves .* was not read \(.*\)\. Put that right and run the stage again\. Nothing was written$/],
            ['the mapping is not ready', 'notready', /exists but is not ready .*\. Put that right and run the stage again\. Nothing was written$/],
          ])('%s: NO-GO — read-only and --apply — no DELETE, the row keeps its id', async (_n, mapping, re) => {
            const before = await adopted();
            for (const extra of [[], ['--apply']]) {
              const r = await release(extra, { mapping });
              expect(r.ok).toBe(false);
              expect(r.verdict).toMatch(re);
              expect(r.text).not.toMatch(/hostname remove/);
              expect(r.changing).toEqual([]);
              expect(await whole()).toEqual(before);
            }
          });

          test.each([
            ['there is no row', () => {}, /^NO-GO — there is no hosts row of that name\. Nothing was written$/],
            ['a PENDING client hostname', () => host(H, 'public', 'pending', 7, 0, ID), /^NO-GO — book\.client-firm\.test is a row with status 'pending' \(id \d+\), not active — release is the undo of an adoption and leaves an ACTIVE row behind; a pending or an off client hostname is taken out by hostname remove\. Nothing was written$/],
            ['an OFF row', () => host(H, 'public', 'off', 7, 0, ID), /status 'off' \(id \d+\), not active/],
            ['an app row', () => host(H, 'app', 'active', null), /role 'app' \(id \d+\), not a client hostname\. Nothing was written$/],
            ['an ACTIVE client hostname that was NOT adopted (an id, no mark)', () => host(H, 'public', 'active', 7, 1, ID), /^NO-GO — book\.client-firm\.test is an active client hostname that was NOT adopted \(id \d+: no cf_adopted_at\) — it was born pending and turned on, and the platform is its only road: release would leave an active host nothing can reach\. Such a hostname is taken out by hostname remove\. Nothing was written$/],
          ])('%s: NO-GO before gcloud or Cloudflare is asked anything — read-only and --apply', async (_n, setup, re) => {
            await setup();
            stub.seedHostname(pz, H, { id: ID });
            const before = await rows();
            for (const extra of [[], ['--apply']]) {
              const r = await release(extra);
              expect(r.verdict).toMatch(re);
              expect(r.reqs).toEqual([]);
              expect(r.calls.some((c) => /domain-mappings|gcloud info/.test(c))).toBe(false);
              expect(await rows()).toEqual(before);
            }
          });

          test.each([
            ['uncommitted changes', { dirty: true }, /has uncommitted changes — hostname release only from a clean checkout of a landed commit; nothing was changed/],
            ['a commit that is not on origin/main', { unlanded: true }, /is not on origin\/main — hostname release only what has landed; nothing was changed/],
          ])('--apply from a tree with %s: NO-GO before the DELETE and before the row', async (_n, git, re) => {
            const before = await adopted();
            const r = await release(['--apply'], { ...OWN, git });
            expect(r.verdict).toMatch(re);
            expect(r.changing).toEqual([]);
            expect(await whole()).toEqual(before);
          });

          test('Cloudflare keeps the hostname after the DELETE: NO-GO, and the row was NOT written — it still holds its id; the next run finishes', async () => {
            const before = await adopted();
            pz.saas.deleteKeeps = 1;
            let r = await release(['--apply']);
            expect(r.verdict).toMatch(new RegExp(`^NO-GO — the custom hostname ${RH} is still at Cloudflare \\(the DELETE: answered 200; it reads "pending"\\)\\. The row was not written: it is active and holds its id, as before\\. Run ${CMD} hostname release --host ${RH} --apply again\\.$`));
            expect(await whole()).toEqual(before);
            r = await release(['--apply']);
            expect(r.ok).toBe(true);
            expect((await whole()).cf_custom_hostname_id).toBe(null);
            expect((await whole()).status).toBe('active');
          });

          test('the hostname is deleted and the id cannot be cleared: NO-GO that says so; status then names the way out, and the next release clears the id without a second DELETE', async () => {
            const before = await adopted();
            const wrapConn = (c) => ({ ...c, query: async (sql, params) => { if (/^UPDATE hosts SET cf_custom_hostname_id = NULL/.test(sql)) throw new Error('Lost connection to MySQL server during query'); return c.query(sql, params); }, end: async () => {} });
            let r = await release(['--apply'], { ...OWN, wrapConn });
            expect(r.verdict).toMatch(new RegExp(`^NO-GO — the database write failed \\(Lost connection to MySQL server during query\\)\\. The custom hostname is gone at Cloudflare and the row of ${RH} still holds its id; the row is active and the app serves the name as before\\. Run ${CMD} hostname release --host ${RH} --apply again: it clears the id$`));
            expect(await whole()).toEqual(before);
            expect(cf()).toBe(null);
            r = await status([], OWN);
            expect(r.verdict).toMatch(new RegExp(`^NO-GO — Cloudflare has NO custom hostname ${RH} any more, and its row is active \\(id \\d+\\) — the app still counts it as a host\\. it is an ADOPTED host, so its row stays active: ${CMD} hostname release --host ${RH} --apply deletes the custom hostname and clears the id and the adoption mark \\(the undo of the adoption\\)$`));
            r = await release(['--apply']);
            expect(r.ok).toBe(true);
            expect(r.changing).toEqual([]);
            expect((await whole()).cf_custom_hostname_id).toBe(null);
            expect((await whole()).cf_adopted_at).toBe(null);
            expect(butId(await whole())).toEqual(butId(before));
          });

          test('an adoption that stopped half-way (a custom hostname, and an active row without its id): release deletes the hostname and writes no row', async () => {
            await served();
            const before = await whole();
            stub.seedHostname(pz, H, { id: ID });
            const r = await release(['--apply']);
            expect(r.ok).toBe(true);
            expect(r.changing).toEqual([`DELETE /custom_hostnames/${ID}`]);
            expect(await whole()).toEqual(before);
          });
        });

        // ── hosts-s12: a PORTAL row attached as a custom hostname — the same path, with no road of its own ──
        describe('a PORTAL row (made by host --portal) through add --adopt | status | release | remove: attached as it stands, no Cloud Run road asked for, the tenant ADDS the record', () => {
          const PORTAL_OWNERS = [['the firm\'s portal row', null, 'the firm \\(no brand\\)'], ['a brand\'s portal row', 7, 'brand 7']];
          const portalRow = (brandId = null) => host(H, 'portal', 'active', brandId);
          // the app as it answers a portal host through the front door: the allowlist, the key gate with a cf-ray
          const portalOn = (brand = null, over = {}) => ({ key: 'never-sent', host: H, kind: 'portal', portal: true, brand, mode: 'accept', throughHost: `127.0.0.1:${port}`, cache: null, ...over });
          // gcloud would say there is NO domain mapping, and its beta component is missing: a portal row asks neither
          const NO_ROAD = { mapping: 'none', beta: 'missing' };
          const gcloudAsked = (r) => r.calls.filter((c) => /^gcloud (beta|info)/.test(c));
          const REC = RECORD.replace(/\./g, '\\.');
          const sqlSpy = () => { const seen = []; return { seen, wrapConn: (c) => ({ ...c, query: async (sql, params) => { if (/^\s*(UPDATE|INSERT|DELETE|REPLACE|ALTER)/i.test(sql)) seen.push(sql); return c.query(sql, params); }, end: async () => {} }) }; };
          // the DNS seam: the name's A / AAAA questions, answered per type — an Error is thrown, a list returned
          const dnsSpy = (answers) => { const asked = []; const fn = async (servers, name, type) => { asked.push([servers, name, type]); const a = answers[type]; if (a instanceof Error) throw a; if (a === undefined) throw new Error('UNSTUBBED dns ' + type); return a; }; fn.asked = asked; return fn; };
          const none = (code) => Object.assign(new Error(`query ${code} ${H}`), { code });
          const GONE_DNS = () => dnsSpy({ A: none('ENOTFOUND'), AAAA: none('ENODATA') });
          const attachedPortal = async (brandId = null, extra = []) => { await portalRow(brandId); const r = await adopt([...extra, '--apply'], NO_ROAD); expect(r.ok).toBe(true); return whole(); };
          beforeEach(() => { stub.app.on = portalOn(); });

          test.each(PORTAL_OWNERS)('add --adopt read-only on %s: the two columns --apply writes, the record the tenant ADDS — gcloud is not asked for a road, no POST, the row untouched', async (_n, brandId, owner) => {
            await portalRow(brandId);
            const before = await whole();
            const r = await adopt([], NO_ROAD);
            expect(r.verdict).toMatch(new RegExp(`^GO — CHECK passed, nothing written\\. --apply will: create the custom hostname at Cloudflare \\(a certificate by HTTP validation\\); write Cloudflare's id and the adoption mark into the ACTIVE portal row \\(id \\d+\\) and nothing else of it — status, is_primary, redirect_to_primary and brand_id stay as they are\\. Nothing serves ${RH} until the tenant ADDS one DNS record — ${REC}, DNS only: a portal row has no road of its own, so there is no present record to replace\\. Next: ${CMD} hostname add --host ${RH} --adopt --apply$`));
            expect(r.text).toMatch(new RegExp(`· .*: ${RH} is an active portal row \\(id \\d+\\) of ${owner}$`, 'm'));
            expect(r.text).toMatch(/✓ no zone of the platform's Cloudflare account holds book\.client-firm\.test \(asked by name: book\.client-firm\.test, client-firm\.test\): it cannot take a Custom Domain or a route of the Worker, and is attached as a custom hostname/);
            // every suffix of two labels or more is asked, by name and account — the host itself first
            expect(r.sent.filter((q) => /\/zones\?name=/.test(q.url)).map((q) => new URL(q.url).searchParams.get('name')).filter((n) => n.endsWith('client-firm.test'))).toEqual([H, 'client-firm.test']);
            expect(r.text).toMatch(/· a portal row has no road of its own, and none is asked for: nothing serves book\.client-firm\.test until the tenant's DNS record points at the platform/);
            expect(r.text).not.toMatch(/Cloud Run domain mapping|on its own road|replaces the name's present one|is an active public row/);
            expect(gcloudAsked(r)).toEqual([]);
            expect(r.sent.some((q) => /\/zones\?name=client-firm\.test&/.test(q.url))).toBe(true);
            expect(r.changing).toEqual([]);
            expect(pz.saas.posts).toEqual([]);
            expect(viaHost(r)).toEqual([]);
            expect(await whole()).toEqual(before);
          });

          test.each([
            ['the firm\'s portal row, by HTTP', null, 'http', []],
            ['a brand\'s portal row, by TXT', 7, 'txt', ['--dcv', 'txt']],
          ])('add --adopt --apply on %s: ONE POST, then ONE statement on the row — the id and the adoption mark; the whole row differs in those two alone and stays an active portal row; the registry is not written', async (_n, brandId, method, extra) => {
            await host('other.brand-site.test', 'public', 'active', 7, 1);
            await portalRow(brandId);
            const before = await whole();
            const otherBefore = await whole('other.brand-site.test');
            const w = sqlSpy();
            const r = await adopt([...extra, '--apply'], { ...NO_ROAD, wrapConn: w.wrapConn });
            expect(r.ok).toBe(true);
            expect(r.changing).toEqual(['POST /custom_hostnames']);
            expect(JSON.parse(r.reqs.find((q) => q.method === 'POST').body.toString())).toEqual({ hostname: H, ssl: { method, type: 'dv' } });
            expect(w.seen).toEqual(["UPDATE hosts SET cf_custom_hostname_id = ?, cf_adopted_at = UTC_TIMESTAMP() WHERE id = ? AND status = 'active' AND cf_custom_hostname_id IS NULL AND cf_adopted_at IS NULL"]);
            const after = await whole();
            expect(after.cf_custom_hostname_id).toBe(cf().id);
            expect(after.cf_adopted_at).toBeInstanceOf(Date);
            expect(butId(after)).toEqual(butId(before));
            expect(after).toMatchObject({ role: 'portal', status: 'active', brand_id: brandId, is_primary: 0, redirect_to_primary: 0 });
            expect(await whole('other.brand-site.test')).toEqual(otherBefore);
            expect(r.verdict).toMatch(new RegExp(`^GO — ${RH} is ATTACHED at Cloudflare \\(custom hostname ${cf().id}\\) and its portal row is what it was but for that id and the adoption mark \\(row id \\d+, active\\)\\. Nothing serves the name until the tenant's DNS record points at the platform\\. Next: ${CMD} hostname status --host ${RH} — the certificate, and the record the tenant adds: ${REC}$`));
            expect(r.text).toMatch(new RegExp(`· nothing serves ${RH} yet\\. The ONE DNS record the tenant ADDS, at whoever runs their DNS \\(there is no present record to replace\\):   ${REC}$`, 'm'));
            expect(r.text).toMatch(method === 'txt' ? /prints the TXT record the certificate is validated by: with it in place the certificate is ready before the name resolves\. Deleting the record is the undo\.$/m : /With HTTP validation the certificate is issued only after the record is added: until it is, https on the name fails — nothing is served there today, so nothing is interrupted\. Deleting the record is the undo\.$/m);
            expect(r.text).not.toMatch(/REPLACES the name's present record|serves it on its own road|Cloud Run domain mapping/);
            expect(gcloudAsked(r)).toEqual([]);
            expect(viaHost(r)).toEqual([]);
            await nothingHeld();
            // again: no second POST, nothing written, and the account question is not asked of a row that is attached
            const w2 = sqlSpy();
            const again = await adopt([...extra, '--apply'], { ...NO_ROAD, wrapConn: w2.wrapConn });
            expect(again.ok).toBe(true);
            expect(again.changing).toEqual([]);
            expect(w2.seen).toEqual([]);
            expect(again.text).toMatch(/the row holds that id and the adoption mark already \(id \d+, active\); nothing was written to it/);
            expect(again.sent.some((q) => /\/zones\?name=client-firm\.test&/.test(q.url))).toBe(false);
            expect(await whole()).toEqual(after);
            const ro = await adopt(extra, NO_ROAD);
            expect(ro.verdict).toMatch(/^GO — CHECK passed: book\.client-firm\.test is attached as a custom hostname already \(row id \d+, active; Cloudflare: status "pending", ssl\.status "initializing"\); nothing left to write\. Next: .*hostname status --host/);
          });

          test('a PUBLIC row is asked for its road exactly as before, and never the portal\'s account question', async () => {
            await served();
            const r = await adopt([], OWN);
            expect(r.ok).toBe(true);
            expect(gcloudAsked(r).some((c) => /^gcloud beta run domain-mappings describe/.test(c))).toBe(true);
            expect(r.sent.some((q) => /\/zones\?name=client-firm\.test&/.test(q.url))).toBe(false);
            expect(r.text).not.toMatch(/portal/);
            const no = await adopt([], { mapping: 'none' });
            expect(no.verdict).toMatch(/^NO-GO — --adopt attaches a host the app serves on a road of its own and keeps that road as the undo, and gcloud finds no Cloud Run domain mapping/);
          });

          describe('refused before anything is created: a portal host whose zone is in the platform\'s own account, or not shown to be outside it', () => {
            const ours = () => stub.addZone('client-firm.test');
            test.each([
              ['the zone is in the account', () => { ours(); }, /^NO-GO — book\.client-firm\.test is under client-firm\.test, a zone of the platform's own Cloudflare account — a portal host there goes to the Worker by a Custom Domain or the route book\.client-firm\.test\/\* \(runbook, "A portal host"\), not by a custom hostname: that is for a name whose zone is in another account\. Nothing was written\.$/],
              ['…and the host is a Custom Domain of the Worker already', () => { const z = ours(); stub.domains.push({ id: 'd'.repeat(32), hostname: H, service: 'yc-front-door', zone_id: z.id, zone_name: z.name }); }, /a zone of the platform's own Cloudflare account, and book\.client-firm\.test is a Custom Domain of yc-front-door already — a portal host there/],
              ['…and a route of the Worker takes the whole host already', () => { const z = ours(); z.routes.push({ id: '2'.repeat(32), pattern: `${H}/*`, script: 'yc-front-door' }); }, /a zone of the platform's own Cloudflare account, and a route of yc-front-door takes the whole host already \(book\.client-firm\.test\/\*\) — a portal host there/],
              ['the zone is in the account and not active', () => { ours().status = 'pending'; }, /^NO-GO — book\.client-firm\.test is under client-firm\.test, a zone of the platform's own Cloudflare account — a portal host there/],
              ['a zone of THREE labels in the account (the host\'s own name is a zone there), the two-label name no zone of ours', () => { stub.addZone(H); }, /^NO-GO — book\.client-firm\.test is under book\.client-firm\.test, a zone of the platform's own Cloudflare account — a portal host there goes to the Worker by a Custom Domain or the route book\.client-firm\.test\/\* /],
              ['Cloudflare RETURNS the zone to the account-filtered question with no account in the answer', () => { ours().account = null; }, /^NO-GO — whether the zone of book\.client-firm\.test is in the platform's own Cloudflare account was not shown \(Cloudflare returned the zone client-firm\.test to a question about the configured account and lists it under another account, or under none\) — a portal host there is routed by a Custom Domain or a route, never attached as a custom hostname\. Put the read right and run the stage again\. Nothing was written\.$/],
              ['…or with ANOTHER account\'s id in the answer', () => { ours().account = { id: 'b2'.repeat(16) }; }, /^NO-GO — whether the zone of book\.client-firm\.test is in the platform's own Cloudflare account was not shown \(Cloudflare returned the zone client-firm\.test to a question about the configured account and lists it under another account, or under none\)/],
              ['…or answers the question with another zone\'s name', () => { const z = ours(); z.name = 'elsewhere.test'; }, /^NO-GO — whether the zone of book\.client-firm\.test is in the platform's own Cloudflare account was not shown \(zone client-firm\.test unread \(Cloudflare answered with another zone's name\)\)/],
            ])('%s: NO-GO — read-only and --apply — no POST, the row as it was', async (_n, arrange, re) => {
              await portalRow(7);
              arrange();
              const before = await whole();
              for (const extra of [[], ['--apply']]) {
                const r = await adopt(extra, NO_ROAD);
                expect(r.ok).toBe(false);
                expect(r.verdict).toMatch(re);
                expect(r.changing).toEqual([]);
                expect(pz.saas.posts).toEqual([]);
                expect(await whole()).toEqual(before);
              }
            });

            test('the zone list does not answer: "not in our account" is never assumed — NO-GO, no POST', async () => {
              await portalRow();
              const before = await whole();
              const wrap = (inner) => async (url, opts = {}) => { if (/\/zones\?name=client-firm\.test&/.test(String(url))) return { status: 500, headers: {}, body: Buffer.from(JSON.stringify({ success: false, errors: [{ code: 10000, message: 'stand-in' }] })) }; return inner(url, opts); };
              for (const extra of [[], ['--apply']]) {
                const r = await adopt(extra, { ...NO_ROAD, wrap });
                expect(r.verdict).toMatch(/^NO-GO — whether the zone of book\.client-firm\.test is in the platform's own Cloudflare account was not shown \(.*zone client-firm\.test unread \(HTTP 500\).*\)/);
                expect(pz.saas.posts).toEqual([]);
                expect(await whole()).toEqual(before);
              }
            });

            test('the zone list does not answer for the LONGER suffix only: still "not shown" — NO-GO, no POST', async () => {
              await portalRow();
              const wrap = (inner) => async (url, opts = {}) => { if (/\/zones\?name=book\.client-firm\.test&/.test(String(url))) return { status: 500, headers: {}, body: Buffer.from(JSON.stringify({ success: false, errors: [{ code: 10000, message: 'stand-in' }] })) }; return inner(url, opts); };
              const r = await adopt(['--apply'], { ...NO_ROAD, wrap });
              expect(r.verdict).toMatch(/^NO-GO — whether the zone of book\.client-firm\.test is in the platform's own Cloudflare account was not shown \(zone book\.client-firm\.test unread \(HTTP 500\)\)/);
              expect(pz.saas.posts).toEqual([]);
            });

            test.each([['a PORTAL row', 'portal', () => NO_ROAD], ['a PUBLIC row', 'public', () => OWN]])('a hand state — %s that carries the adoption mark and NO id: add --adopt, status and release refuse it in ONE sentence; status no longer calls it an add that stopped half-way; nothing sent for the name, nothing written', async (_n, role, how) => {
              await host(H, role, 'active', null);
              await mark();
              const before = await whole();
              const SAID = `^NO-GO — ${RH} \\(id \\d+\\) carries the adoption mark \\(cf_adopted_at\\) and no custom hostname id — not a state this script writes\\. Look at the row before anything is added to it[.;] [Nn]othing was written`;
              const runs = [['add --adopt', await adopt(['--apply'], how())], ['status', await status([], how())], ['status --apply', await status(['--apply'], how())], ['release', await release(['--apply'], how())]];
              for (const [name, r] of runs) {
                expect([name, r.ok]).toEqual([name, false]);
                expect([name, r.verdict]).toEqual([name, expect.stringMatching(new RegExp(SAID))]);
                expect(r.verdict).not.toMatch(/has no custom hostname id yet|stopped half-way|path routes|nothing to release|hostname add --host .* --apply fills it/);
                expect([name, r.changing]).toEqual([name, []]);
              }
              expect(pz.saas.posts).toEqual([]);
              expect(pz.saas.deletes).toEqual([]);
              expect(await whole()).toEqual(before);
            });

            test('a hand state — an ACTIVE portal row that holds an id and NO mark: status says what release says of it, not "role \'portal\'"; nothing written', async () => {
              await portalRow();
              const [u] = await conn.query('UPDATE hosts SET cf_custom_hostname_id = ? WHERE hostname = ?', [ID, H]);
              expect(u.affectedRows).toBe(1);
              const before = await whole();
              const SAID = `${RH} is an active portal row that holds a custom hostname id and no adoption mark \\(id \\d+: no cf_adopted_at\\) — not a state this script writes, and none undoes it: look at the row in the SU db console`;
              for (const extra of [[], ['--apply']]) {
                const r = await status(extra, NO_ROAD);
                expect(r.ok).toBe(false);
                expect(r.verdict).toMatch(new RegExp(`^NO-GO — ${SAID}\\. Nothing was written$`));
                expect(r.verdict).not.toMatch(/role 'portal'|not a client hostname/);
                expect(r.changing).toEqual([]);
              }
              const r = await release(['--apply'], NO_ROAD);
              expect(r.verdict).toMatch(new RegExp(`^NO-GO — ${SAID}`));
              expect(pz.saas.deletes).toEqual([]);
              expect(await whole()).toEqual(before);
            });

            test('--apex with a portal row: refused — a zone\'s apex is not handed to a portal host; nothing created', async () => {
              await portalRow();
              const before = await whole();
              for (const extra of [[], ['--apply']]) {
                const r = await adopt(['--apex', ...extra], { ...NO_ROAD, dns: async () => ['ada.ns.cloudflare.com'] });
                expect(r.verdict).toBe(`NO-GO — ${H} is a portal row, and --apex is for a public host that is its zone's apex: a portal host serves the client portal and nothing else, and a zone's apex is not handed to it. Nothing was written`);
                expect(pz.saas.posts).toEqual([]);
                expect(await whole()).toEqual(before);
              }
            });

            test('plain hostname add (no --adopt) on an active portal row: refused, and the refusal NAMES --adopt; nothing is created', async () => {
              await portalRow(7);
              const before = await whole();
              for (const argv of [['hostname', 'add', '--host', H], ['hostname', 'add', '--host', H, '--brand', '7', '--apply']]) {
                const r = await run(argv, NO_ROAD);
                expect(r.verdict).toMatch(/^NO-GO — book\.client-firm\.test is an active portal row \(id \d+\) — plain hostname add writes a PUBLIC client hostname, born pending, and a host has one role\. A portal row is attached AS IT STANDS by hostname add --adopt, which writes the id and the adoption mark and nothing else; nothing was written$/);
                expect(pz.saas.posts).toEqual([]);
                expect(await whole()).toEqual(before);
              }
            });
          });

          describe('status of an adopted portal row', () => {
            test.each(['none', 'unread', 'own'])('attached by HTTP, the tenant\'s record not added (a mapping would read "%s"): the normal waiting state with NO road — a GO naming the record the tenant ADDS; gcloud is not asked, the name is asked nothing, nothing written', async (mapping) => {
              const before = await attachedPortal();
              for (const extra of [[], ['--apply']]) {
                const r = await status(extra, { mapping, beta: 'missing' });
                expect(r.verdict).toMatch(new RegExp(`^GO — ${RH} is a PORTAL host ATTACHED at Cloudflare, and the tenant's DNS is not pointed at the platform \\(Cloudflare: status "pending"\\): nothing serves the name yet — a portal row has no road of its own — and its row is untouched \\(id \\d+, active\\)\\. the certificate is NOT READY \\(ssl\\.status "initializing"\\)\\. With HTTP validation the certificate is issued only AFTER the name points at the platform, and nothing is served on the name today, so nothing is interrupted: the tenant ADDS the record ${REC} — DNS only; there is no present record to replace, the name is served from the moment it resolves, and deleting the record is the undo\\. Until the certificate is issued, https on the name fails; to have it first, release the hostname and adopt it again with --dcv txt\\. Next: after the DNS change: ${CMD} hostname status --host ${RH} until both statuses read active, then ${CMD} check --host ${RH}$`));
                expect(r.text).toMatch(new RegExp(`· .*: ${RH} is a active portal row \\(id \\d+\\) of the firm \\(no brand\\)$`, 'm'));
                expect(r.text).not.toMatch(/nothing is shown to serve the name|on its own road|REPLACE|minted|primary|Cloud Run/);
                expect(gcloudAsked(r)).toEqual([]);
                expect(viaHost(r)).toEqual([]);
                expect(r.changing).toEqual([]);
                expect(await whole()).toEqual(before);
              }
            });

            test('attached by TXT: the TXT record printed whole and the name\'s record NOT added yet; once ssl.status is active, READY and the record the tenant ADDS', async () => {
              const before = await attachedPortal(7, ['--dcv', 'txt']);
              let r = await status([], NO_ROAD);
              expect(r.verdict).toMatch(/a portal row has no road of its own — and its row is untouched \(id \d+, active\)\. the certificate is NOT READY \(ssl\.status "initializing"\)\. The name's own record is NOT added yet\. Cloudflare has not answered the TXT validation record yet: it is ready a few seconds after the hostname is created\. Next: node scripts\/frontDoor\.js hostname status --host book\.client-firm\.test again$/);
              expect(stub.walk(cf())).toEqual(['pending', 'pending_validation']);
              const txt = cf().ssl.validation_records[0];
              r = await status([], NO_ROAD);
              expect(r.ok).toBe(true);
              expect(r.text).toContain(`      _acme-challenge.${H}  TXT  ${txt.txt_value}   [pending]`);
              expect(r.text).toMatch(/→ the certificate's TXT validation record/);
              expect(r.verdict).toMatch(new RegExp(`a portal row has no road of its own — and its row is untouched \\(id \\d+, active\\)\\. the certificate is NOT READY \\(ssl\\.status "[a-z_]+"\\)\\. The name's own record is NOT added yet\\. Next: the tenant creates the TXT records? printed above; then ${CMD} hostname status --host ${RH} until the certificate reads READY, and only then the tenant ADDS the record ${REC} — DNS only;`));
              stub.txtIssue(cf());
              r = await status(['--apply'], NO_ROAD);
              expect(r.verdict).toMatch(new RegExp(`^GO — ${RH} is a PORTAL host ATTACHED at Cloudflare, and the tenant's DNS is not pointed at the platform \\(Cloudflare: status "pending"\\): nothing serves the name yet — a portal row has no road of its own — and its row is untouched \\(id \\d+, active\\)\\. the certificate is READY \\(ssl\\.status "active"\\)\\. Now the tenant ADDS the record ${REC} — DNS only; there is no present record to replace, the name is served from the moment it resolves, and deleting the record is the undo\\. Next: after the DNS change: ${CMD} hostname status --host ${RH}, then ${CMD} check --host ${RH}$`));
              expect(gcloudAsked(r)).toEqual([]);
              expect(r.changing).toEqual([]);
              expect(await whole()).toEqual(before);
            });

            test('the record added, the certificate still on its way (hostname active, ssl not): a GO that leaves the row — said of a portal host, not of a client hostname', async () => {
              const before = await attachedPortal();
              cf().status = 'active';
              const r = await status(['--apply'], NO_ROAD);
              expect(r.verdict).toMatch(new RegExp(`^GO — ${RH} is an active portal host attached as a custom hostname \\(row id \\d+\\); Cloudflare reports status "active", ssl\\.status "initializing" — the hostname is in service and its certificate is not active at this moment, as while one is issued, renewed or redeployed\\. The row is left as it is\\.`));
              expect(r.verdict).not.toMatch(/client hostname \(/);
              expect(await whole()).toEqual(before);
            });

            test('both statuses active: the name asked without a key ARRIVES through the Worker (the portal host\'s key gate) — GO, nothing written; no "primary", no "minted"', async () => {
              const before = await attachedPortal(7);
              ready();
              stub.app.on = portalOn(7);
              const r = await status(['--apply'], NO_ROAD);
              expect(r.verdict).toMatch(new RegExp(`^GO — ${RH} is an active portal host attached as a custom hostname \\(row id \\d+\\) and Cloudflare reports both statuses active; nothing to write\\. Next: ${CMD} check --host ${RH}$`));
              expect(r.text).toMatch(/✓ IPv4: without a key book\.client-firm\.test\/api\/readonly\/front-door answers 401 — the app's key gate, through Cloudflare: the name ARRIVES through the Worker/);
              expect(viaHost(r).every((q) => q.method === 'GET' && q.url === '/api/readonly/front-door' && !('x-readonly-api-key' in q.headers))).toBe(true);
              expect(r.text).not.toMatch(/primary|minted|client hostname \(/);
              expect(gcloudAsked(r)).toEqual([]);
              expect(r.changing).toEqual([]);
              expect(await whole()).toEqual(before);
            });

            test('Cloudflare reports the hostname moved: NO-GO naming release — "a portal host", never links minted, never remove', async () => {
              await attachedPortal();
              cf().status = 'moved';
              const r = await status([], NO_ROAD);
              expect(r.verdict).toMatch(/^NO-GO — Cloudflare reports book\.client-firm\.test "moved" — .*\. Its row is active \(id \d+\): the app still counts it as a portal host\. it is an ADOPTED host, so its row stays active: node scripts\/frontDoor\.js hostname release --host book\.client-firm\.test --apply deletes the custom hostname and clears the id and the adoption mark \(the undo of the adoption\)$/);
              expect(r.text).not.toMatch(/minted|hostname remove/);
            });

            test('an adoption that stopped half-way (the hostname at Cloudflare, the portal row without its id): status says so and names both ways on; add --adopt --apply then writes only the row', async () => {
              await portalRow(7);
              stub.seedHostname(pz, H, { id: ID, status: 'pending', ssl: { status: 'initializing', method: 'http', type: 'dv' } });
              const before = await whole();
              const r = await status([], NO_ROAD);
              expect(r.verdict).toBe(`NO-GO — ${H} is an active portal row with NO custom hostname id, and Cloudflare HAS a custom hostname of that name (id ${ID}, status "pending") — an adoption that stopped half-way: the hostname was created and the row was not written. The row is as it was. ${CMD} hostname add --host ${H} --adopt --apply goes on from there (it finds the hostname and writes only the row); ${CMD} hostname release --host ${H} --apply deletes the custom hostname and leaves the row as it is. Nothing was written`);
              expect(await whole()).toEqual(before);
              const on = await adopt(['--apply'], NO_ROAD);
              expect(on.ok).toBe(true);
              expect(on.changing).toEqual([]);
              expect((await whole()).cf_custom_hostname_id).toBe(ID);
            });

            test('a portal row that was never attached (no id, no mark, nothing at Cloudflare): not a client hostname — as before', async () => {
              await portalRow();
              const before = await whole();
              const r = await status([], NO_ROAD);
              expect(r.verdict).toMatch(/^NO-GO — book\.client-firm\.test is a hosts row with role 'portal' \(id \d+\), not a client hostname\. Nothing was written$/);
              expect(r.changing).toEqual([]);
              expect(await whole()).toEqual(before);
            });

            test('…and when Cloudflare cannot be read for it: said, never "not a client hostname" on a guess', async () => {
              await portalRow();
              const wrap = (inner) => async (url, opts = {}) => { if (String(url).includes(`custom_hostnames?hostname=${H}`)) throw new Error('no answer within 20 s'); return inner(url, opts); };
              const r = await status([], { ...NO_ROAD, wrap });
              expect(r.verdict).toMatch(/^NO-GO — book\.client-firm\.test is an active portal row with no custom hostname id \(id \d+\), and Cloudflare was not read \(.*\) — whether it is a portal host routed in the platform's own account or an adoption that stopped half-way, with a custom hostname of that name left at Cloudflare, is not shown\. Nothing was written$/);
            });
          });

          describe('release of an adopted portal row: no road of its own is asked for, and a name that no longer resolves is shown not to arrive', () => {
            test('read-only, the tenant\'s record deleted (the name resolves over neither family): GO — both steps, the row stays ACTIVE and reached by nothing, the last step named; the name is sent NOTHING and gcloud is not asked', async () => {
              const before = await attachedPortal();
              const dns = GONE_DNS();
              const r = await release([], { ...NO_ROAD, dns });
              expect(r.verdict).toMatch(new RegExp(`^GO — CHECK passed, nothing written\\. --apply will: delete the custom hostname at Cloudflare \\(id ${cf().id}; its certificate is revoked\\); then clear the custom hostname id and the adoption mark of the row \\(id \\d+\\)\\. The row stays ACTIVE — status, is_primary, redirect_to_primary and brand_id are not written — and NOTHING reaches ${RH}: a portal row has no road of its own\\. Switching the row off is the last step of the portal undo, by hand in the SU db console \\(runbook, "A portal host"\\)\\. Next: ${CMD} hostname release --host ${RH} --apply$`));
              expect(r.text).toMatch(new RegExp(`· .*: ${RH} is an active portal row \\(id \\d+\\) of the firm \\(no brand\\); custom hostname id ${cf().id}$`, 'm'));
              expect(r.text).toMatch(/· a portal row has no road of its own, and release asks for none: once released the row stays ACTIVE and nothing reaches book\.client-firm\.test\./);
              expect(r.text).toMatch(/· IPv4: book\.client-firm\.test has no A answer in DNS — it does not resolve over it, so nothing arrives there/);
              expect(r.text).toMatch(/· IPv6: book\.client-firm\.test has no AAAA answer in DNS/);
              expect(r.text).toMatch(/✓ book\.client-firm\.test does not resolve over IPv4 or IPv6 \(no A and no AAAA answer\): the tenant's record is gone, and from here the name arrives nowhere — not through Cloudflare/);
              expect(dns.asked).toEqual([[null, H, 'A'], [null, H, 'AAAA']]);
              expect(viaHost(r)).toEqual([]);
              expect(gcloudAsked(r)).toEqual([]);
              expect(r.text).not.toMatch(/Cloud Run|goes on serving|on its own road/);
              expect(r.changing).toEqual([]);
              expect(await whole()).toEqual(before);
            });

            test.each(PORTAL_OWNERS)('--apply on %s: ONE DELETE, then the id and the mark are NULL and the row is otherwise what it was — still an ACTIVE portal row; the verdict names the last step, by hand', async (_n, brandId) => {
              const before = await attachedPortal(brandId);
              const id = cf().id;
              const w = sqlSpy();
              const r = await release(['--apply'], { ...NO_ROAD, dns: GONE_DNS(), wrapConn: w.wrapConn });
              expect(r.ok).toBe(true);
              expect(r.changing).toEqual([`DELETE /custom_hostnames/${id}`]);
              expect(w.seen).toEqual(["UPDATE hosts SET cf_custom_hostname_id = NULL, cf_adopted_at = NULL WHERE id = ? AND status = 'active' AND cf_custom_hostname_id = ? AND cf_adopted_at IS NOT NULL"]);
              const after = await whole();
              expect(after.cf_custom_hostname_id).toBe(null);
              expect(after.cf_adopted_at).toBe(null);
              expect(butId(after)).toEqual(butId(before));
              expect(after).toMatchObject({ role: 'portal', status: 'active', brand_id: brandId });
              expect(cf()).toBe(null);
              expect(r.verdict).toMatch(new RegExp(`^GO — ${RH} is released: Cloudflare has no custom hostname of that name and the row holds no id\\. The row stays ACTIVE — status, is_primary, redirect_to_primary and brand_id are not written — and NOTHING reaches ${RH}: a portal row has no road of its own\\. Switching the row off is the last step of the portal undo, by hand in the SU db console \\(runbook, "A portal host"\\)\\. Next: Fred: switch the row of ${RH} off in the SU db console unless the host is to be attached again \\(runbook, "A portal host"\\)$`));
              expect(gcloudAsked(r)).toEqual([]);
              await nothingHeld();
              const again = await release(['--apply'], NO_ROAD);
              expect(again.verdict).toMatch(/^GO — nothing to release: book\.client-firm\.test is an active portal row with no custom hostname id, and Cloudflare has no custom hostname of that name\./);
              expect(again.changing).toEqual([]);
              expect(await whole()).toEqual(after);
            });

            test('the name still RESOLVES and answers through Cloudflare (the tenant\'s record is still there): NO-GO — read-only and --apply — no DELETE, the row keeps its id', async () => {
              const before = await attachedPortal();
              ready();
              for (const extra of [[], ['--apply']]) {
                const r = await release(extra, { ...NO_ROAD, dns: dnsSpy({ A: ['192.0.2.1'], AAAA: none('ENODATA') }) });
                expect(r.verdict).toMatch(/^NO-GO — over IPv4, book\.client-firm\.test still answers THROUGH Cloudflare \(a cf-ray header, status 401\): the tenant's DNS points at the platform, and deleting the custom hostname now would leave the name with nobody to serve it\. First the tenant DELETES the name's record \(a portal host attached this way has no older record to put back\) and its TTL passes; then run this again\./);
                expect(r.verdict).not.toMatch(/old record back|undo of the cutover/);
                expect(pz.saas.deletes).toEqual([]);
                expect(await whole()).toEqual(before);
              }
            });

            test('one family does not resolve and the other answers WITHOUT a cf-ray: shown not to arrive through Cloudflare — and nothing is said of a road of its own', async () => {
              await attachedPortal();
              stub.app.on = portalOn(null, { keyless: 'nocf' });
              const r = await release([], { ...NO_ROAD, dns: dnsSpy({ A: ['192.0.2.1'], AAAA: none('ENODATA') }) });
              expect(r.ok).toBe(true);
              expect(r.text).toMatch(/✓ asked without a key over IPv4, book\.client-firm\.test does not answer through Cloudflare \(no cf-ray\)$/m);
              expect(viaHost(r).map((q) => `${q.method} ${q.url}`)).toEqual(['GET /api/readonly/front-door']);
            });

            test.each([
              ['a DNS question that FAILED (a timeout) is not "does not resolve": the family is asked over https, and no answer there is "not shown"', { A: none('ETIMEOUT'), AAAA: none('ECONNREFUSED') }, 'ENOTFOUND', /^NO-GO — book\.client-firm\.test was not reachable over either address family from this machine — that the name no longer arrives through Cloudflare is not shown\. Nothing was written\.$/],
              ['one family does not resolve and the other has no road from this machine: not shown', { A: none('ENOTFOUND'), AAAA: ['2001:db8::1'] }, 'EHOSTUNREACH', /^NO-GO — book\.client-firm\.test was not reachable over either address family from this machine — that the name no longer arrives through Cloudflare is not shown\. Nothing was written\.$/],
              ['one family does not resolve and the other ends in a reset: not shown', { A: none('ENODATA'), AAAA: ['2001:db8::1'] }, 'ECONNRESET', /^NO-GO — over IPv6, book\.client-firm\.test asked without a key ended in ECONNRESET — that the name no longer arrives through Cloudflare is not shown\. Nothing was written\.$/],
            ])('%s — NO-GO, no DELETE, the row keeps its id', async (_n, answers, code, re) => {
              const before = await attachedPortal();
              const dead = (inner) => async (url, opts) => { if (!String(url).includes('/client/v4') && new URL(url).host === H) throw Object.assign(new Error('x ' + code), { code }); return inner(url, opts); };
              const r = await release(['--apply'], { ...NO_ROAD, dns: dnsSpy(answers), wrap: dead });
              expect(r.verdict).toMatch(re);
              expect(pz.saas.deletes).toEqual([]);
              expect(await whole()).toEqual(before);
            });

            test('a PUBLIC adopted row is never asked of DNS: a name that does not resolve is "not shown" for it, exactly as before', async () => {
              await served();
              await adopt(['--apply']);
              const before = await whole();
              const dns = GONE_DNS();
              const dead = (inner) => async (url, opts) => { if (!String(url).includes('/client/v4') && new URL(url).host === H) throw Object.assign(new Error('x ENOTFOUND'), { code: 'ENOTFOUND' }); return inner(url, opts); };
              const r = await release(['--apply'], { ...OWN, dns, wrap: dead });
              expect(r.verdict).toMatch(/^NO-GO — book\.client-firm\.test was not reachable over either address family from this machine — that the name no longer arrives through Cloudflare is not shown\. Nothing was written\.$/);
              expect(dns.asked).toEqual([]);
              expect(await whole()).toEqual(before);
            });

            test('an adoption of a portal row that stopped half-way (the hostname at Cloudflare, the row without its id): release deletes the hostname and writes no row', async () => {
              await portalRow(7);
              stub.seedHostname(pz, H, { id: ID, status: 'pending', ssl: { status: 'initializing', method: 'http', type: 'dv' } });
              const before = await whole();
              const w = sqlSpy();
              const r = await release(['--apply'], { ...NO_ROAD, dns: GONE_DNS(), wrapConn: w.wrapConn });
              expect(r.ok).toBe(true);
              expect(r.changing).toEqual([`DELETE /custom_hostnames/${ID}`]);
              expect(w.seen).toEqual([]);
              expect(await whole()).toEqual(before);
            });

            test('a database write that fails between the two steps, of add --adopt and of release: each NO-GO says what a PORTAL row is left as — never that the app serves the name', async () => {
              await portalRow(7);
              const start = await whole();
              const failing = (re) => (c) => ({ ...c, query: async (sql, params) => { if (re.test(sql)) throw new Error('Lost connection to MySQL server during query'); return c.query(sql, params); }, end: async () => {} });
              let r = await adopt(['--apply'], { ...NO_ROAD, wrapConn: failing(/^UPDATE hosts SET cf_custom_hostname_id/) });
              expect(r.verdict).toMatch(new RegExp(`^NO-GO — the database write failed \\(Lost connection to MySQL server during query\\)\\. The custom hostname ${RH} EXISTS at Cloudflare \\(id ${cf().id}\\) and the row does not hold its id; the row is as it was\\. Run ${CMD} hostname add --host ${RH} --adopt --apply again `));
              expect(r.verdict).not.toMatch(/the app serves/);
              expect(await whole()).toEqual(start);
              r = await adopt(['--apply'], NO_ROAD);
              expect(r.ok).toBe(true);
              const before = await whole();
              r = await release(['--apply'], { ...NO_ROAD, dns: GONE_DNS(), wrapConn: failing(/^UPDATE hosts SET cf_custom_hostname_id = NULL/) });
              expect(r.verdict).toMatch(new RegExp(`^NO-GO — the database write failed \\(Lost connection to MySQL server during query\\)\\. The custom hostname is gone at Cloudflare and the row of ${RH} still holds its id; the row is active\\. Run ${CMD} hostname release --host ${RH} --apply again: it clears the id$`));
              expect(r.verdict).not.toMatch(/the app serves/);
              expect(await whole()).toEqual(before);
              expect(cf()).toBe(null);
              r = await release(['--apply'], NO_ROAD);
              expect(r.ok).toBe(true);
              expect(await whole()).toMatchObject({ cf_custom_hostname_id: null, cf_adopted_at: null, status: 'active', role: 'portal' });
            });

            test('an adopted portal row whose custom hostname Cloudflare no longer has: release clears the id and the mark, sends no DELETE and asks the name nothing', async () => {
              await portalRow();
              await conn.query('UPDATE hosts SET cf_custom_hostname_id = ? WHERE hostname = ?', [ID, H]);
              await mark();
              const r = await release(['--apply'], NO_ROAD);
              expect(r.ok).toBe(true);
              expect(r.changing).toEqual([]);
              expect(viaHost(r)).toEqual([]);
              expect(await whole()).toMatchObject({ cf_custom_hostname_id: null, cf_adopted_at: null, status: 'active', role: 'portal' });
            });
          });

          describe('remove', () => {
            test('an ADOPTED portal row is never switched off: NO-GO naming release — read-only and --apply — no UPDATE, no DELETE, Cloudflare and gcloud asked nothing', async () => {
              const before = await attachedPortal(7);
              for (const extra of [[], ['--apply']]) {
                const w = sqlSpy();
                const r = await remove(extra, { ...NO_ROAD, wrapConn: w.wrapConn });
                expect(r.verdict).toBe(`NO-GO — ${H} is an ADOPTED portal host (id ${before.id}: cf_adopted_at is set) — a portal row attached as a custom hostname. Its row is NEVER switched off by this script. It is taken off the platform by hostname release, which deletes the custom hostname and leaves the row active and reached by nothing; switching the row off afterwards is the portal undo of the runbook ("A portal host"), in the SU db console: ${CMD} hostname release --host ${H} --apply. Nothing was written`);
                expect(w.seen).toEqual([]);
                expect(r.changing).toEqual([]);
                expect(r.sent).toEqual([]);
                expect(r.calls.filter((c) => /^gcloud |^git /.test(c))).toEqual([]);
                expect(await whole()).toEqual(before);
              }
            });

            test('a portal row that is NOT adopted stays "not a client hostname": NO-GO, nothing written, nothing deleted', async () => {
              await portalRow(7);
              const before = await whole();
              for (const extra of [[], ['--apply']]) {
                const w = sqlSpy();
                const r = await remove(extra, { ...NO_ROAD, wrapConn: w.wrapConn });
                expect(r.verdict).toMatch(/^NO-GO — book\.client-firm\.test is a hosts row with role 'portal' \(id \d+\), not a client hostname — this stage removes a client's hostname and nothing else/);
                expect(w.seen).toEqual([]);
                expect(pz.saas.deletes).toEqual([]);
                expect(await whole()).toEqual(before);
              }
            });
          });
        });

        describe('--apex: an apex is attached only when its public NS records are all Cloudflare\'s', () => {
          const APEX = 'client-firm.test';
          const APEX_RECORD = `${APEX}  CNAME  hosts.${PZ}   (at the zone's apex, "@": DNS only — Cloudflare flattens it)`;
          const CF_NS = ['ada.ns.cloudflare.com', 'Bob.NS.Cloudflare.com.'];
          const dnsOf = (answer, asked = []) => async (servers, name, type) => { asked.push([servers, name, type]); if (answer instanceof Error) throw answer; return answer; };
          const apexAdd = (extra, o) => run(['hostname', 'add', '--host', APEX, ...extra], o);

          test('without --apex an apex is refused before the token, the database or Cloudflare — and the refusal names the flag and its condition', async () => {
            const asked = [];
            const r = await apexAdd(['--adopt', '--apply'], { ...OWN, dns: dnsOf(CF_NS, asked) });
            expect(r.verdict).toMatch(/fewer than three labels.* The one exception is an apex whose zone is hosted AT Cloudflare \(a CNAME at the apex is flattened there\): add --apex, and the stage goes on only when the name's public NS records all end in \.ns\.cloudflare\.com\. Nothing was written$/);
            expect(r.reqs).toEqual([]);
            expect(asked).toEqual([]);
          });

          test('--apex with Cloudflare\'s name servers: the stage goes on — the NS question is asked once, of the name itself, and the record is the apex CNAME', async () => {
            await host(APEX, 'public', 'active', null, 1);
            const asked = [];
            let r = await apexAdd(['--adopt', '--apex'], { ...OWN, dns: dnsOf(CF_NS, asked) });
            expect(r.ok).toBe(true);
            expect(asked).toEqual([[null, APEX, 'NS']]);
            expect(r.text).toMatch(/✓ client-firm\.test is the apex of a zone hosted at Cloudflare \(public NS: ada\.ns\.cloudflare\.com, bob\.ns\.cloudflare\.com\): a CNAME at the apex is flattened there/);
            expect(r.verdict).toContain(`the record ${APEX_RECORD} replaces the name's present one`);
            expect(r.verdict).toMatch(/Next: node scripts\/frontDoor\.js hostname add --host client-firm\.test --adopt --apex --apply$/);
            r = await apexAdd(['--adopt', '--apex', '--dcv', 'txt', '--apply'], { ...OWN, dns: dnsOf(CF_NS) });
            expect(r.ok).toBe(true);
            expect(r.changing).toEqual(['POST /custom_hostnames']);
            expect(JSON.parse(r.reqs.find((q) => q.method === 'POST').body.toString())).toEqual({ hostname: APEX, ssl: { method: 'txt', type: 'dv' } });
            // status names the apex record too
            stub.txtIssue(pz.saas.hostnames.find((x) => x.hostname === APEX));
            r = await run(['hostname', 'status', '--host', APEX], OWN);
            expect(r.verdict).toContain(`The tenant may now REPLACE the name's present record with ${APEX_RECORD} — DNS only`);
            expect(r.text).not.toMatch(/No row stores which it is/);       // two labels ARE an apex: nothing left to say
          });

          // nit 1: only `add` is told --apex, and no row stores it. A THREE-label apex (their-firm.co.test) cannot be told from a
          // subdomain by counting labels — so later stages name the record by its full name and add, on its own line, what
          // it is called at a zone's apex. Nothing is guessed either way.
          test('a three-label apex added with --apex: add says the apex record (it was told); status names the record by its full name and adds the note — never an apex claim from a label count', async () => {
            const A3 = 'their-firm.co.test';
            const NOTE = `if ${A3} is its zone's apex (a name added with --apex), that record is the "@" of the zone: DNS only, and Cloudflare flattens it. No row stores which it is, and the number of labels does not say`;
            await host(A3, 'public', 'active', null, 1);
            let r = await run(['hostname', 'add', '--host', A3, '--adopt', '--apex', '--dcv', 'txt', '--apply'], { ...OWN, dns: dnsOf(CF_NS) });
            expect(r.ok).toBe(true);
            expect(r.verdict).toContain(`${A3}  CNAME  hosts.${PZ}   (at the zone's apex, "@": DNS only — Cloudflare flattens it)`);
            stub.txtIssue(pz.saas.hostnames.find((x) => x.hostname === A3));
            stub.app.on = { ...direct(), host: A3 };
            r = await run(['hostname', 'status', '--host', A3], OWN);
            expect(r.verdict).toContain(`The tenant may now REPLACE the name's present record with ${A3}  CNAME  hosts.${PZ} — DNS only`);
            expect(r.verdict).not.toMatch(/at the zone's apex/);
            expect(r.text).toContain(`  · the tenant's record is ${A3}  CNAME  hosts.${PZ} — ${NOTE}`);
            // …and an ordinary client hostname of three labels gets the same note, once, beside its record
            await add(['--apply']);
            r = await status();
            expect(r.text).toContain(`  → the ONE DNS record the client adds, at whoever runs their DNS:   ${RECORD}\n  · if ${H} is its zone's apex (a name added with --apex), that record is the "@" of the zone`);
            expect(r.verdict).not.toMatch(/zone's apex/);
          });

          test.each([
            ['one name server is not Cloudflare\'s', ['ada.ns.cloudflare.com', 'ns1.registrar.test'], /^NO-GO — --apex: the zone of client-firm\.test is not hosted at Cloudflare — its public NS records name ada\.ns\.cloudflare\.com, ns1\.registrar\.test\. An apex can point a CNAME at us only where its DNS host flattens it; .* Nothing was written\.$/],
            ['a name that only LOOKS like Cloudflare\'s', ['ada.ns.cloudflare.com.evil.test'], /is not hosted at Cloudflare/],
            ['a deeper name under ns.cloudflare.com', ['a.b.ns.cloudflare.com'], /is not hosted at Cloudflare/],
            ['the answer is empty', [], /^NO-GO — --apex: the public NS answer for client-firm\.test is empty — that its zone is hosted at Cloudflare is not shown\. Nothing was written\.$/],
            ['the name has no NS records (ENODATA)', Object.assign(new Error('queryNs ENODATA'), { code: 'ENODATA' }), /^NO-GO — --apex: client-firm\.test has no NS records of its own \(ENODATA\) — it is not the apex of a zone, or the zone does not resolve\..* Nothing was written\.$/],
            ['the question failed (a timeout)', Object.assign(new Error('queryNs ETIMEOUT'), { code: 'ETIMEOUT' }), /^NO-GO — --apex: the public NS records of client-firm\.test were not read \(ETIMEOUT\) — that its zone is hosted at Cloudflare is not shown, and an apex is attached only when it is\. Nothing was written\.$/],
          ])('--apex when %s: NO-GO — read-only and --apply — nothing is created and no row is written', async (_n, answer, re) => {
            await host(APEX, 'public', 'active', null, 1);
            const before = await rows();
            for (const adoptFlag of [['--adopt'], []]) {
              for (const extra of [[], ['--apply']]) {
                const r = await apexAdd([...adoptFlag, '--apex', ...extra], { ...OWN, dns: dnsOf(answer) });
                expect(r.ok).toBe(false);
                if (adoptFlag.length) expect(r.verdict).toMatch(re);
                expect(r.changing).toEqual([]);
                expect(pz.saas.posts).toEqual([]);
                expect(await rows()).toEqual(before);
              }
            }
          });

          test('a NEW apex (no row) with --apex is born pending like any client hostname, its record the apex CNAME', async () => {
            const r = await apexAdd(['--apex', '--brand', '7', '--apply'], { dns: dnsOf(CF_NS) });
            expect(r.ok).toBe(true);
            expect(r.verdict).toContain(`The client adds ONE DNS record: ${APEX_RECORD}.`);
            expect(await rowOf(APEX)).toMatchObject({ status: 'pending', brand_id: 7, is_primary: 0 });
          });
        });

        test('the whole pass: adopt → status → the tenant\'s DNS changes → status → the DNS goes back → release. The only changing requests are ONE POST and ONE DELETE, the row differs from its start in NOTHING, and no request carried a session key', async () => {
          await served();
          const start = await whole();
          const all = [];
          const steps = [
            () => adopt(), () => adopt(['--dcv', 'txt', '--apply']), () => status([], OWN),
            () => { stub.walk(cf()); stub.txtIssue(cf()); return status([], OWN); },
            () => { ready(); stub.app.on = pointed(); return status(['--apply'], OWN); },
            () => { stub.app.on = direct(); return release(); }, () => release(['--apply']), () => release(),
          ];
          for (const step of steps) {
            const r = await step();
            expect(r.ok).toBe(true);
            all.push(...r.changing);
            expect((await whole()).status).toBe('active');
            expect(butId(await whole())).toEqual(butId(start));
          }
          expect(all).toEqual(['POST /custom_hostnames', expect.stringMatching(/^DELETE \/custom_hostnames\/[0-9a-f-]{36}$/)]);
          expect((await whole()).cf_custom_hostname_id).toBe(null);
          expect(pz.saas.hostnames).toEqual([]);
          expect(stub.unmodelled).toEqual([]);
          expect([...new Set(childEnvs.map((c) => c.cmd))].sort()).toEqual(['gcloud', 'git', 'npx']);
          expect(stub.requests.length).toBeGreaterThan(20);
          expect(stub.requests.some((q) => 'x-readonly-api-key' in q.headers)).toBe(false);
          // the API token went to custom-hostname paths and nowhere else — never to the name itself
          expect(stub.requests.filter((q) => JSON.stringify(q.headers).includes(API_TOKEN)).every((q) => /^\/client\/v4\/zones\/[0-9a-f]{32}\/custom_hostnames/.test(q.url))).toBe(true);
        });
      });

      test('on a hosts table that has the id column and NOT the adoption mark every hostname stage is a NO-GO naming scripts/hostsS5eAdoptedAt.js — never the engine\'s error, never a judgement from the road; nothing is asked of Cloudflare or of gcloud, nothing written', async () => {
        await live();
        await testDb.withoutAdoptedColumn(conn);
        const before = await rows();
        const release = (extra = [], o) => run(['hostname', 'release', '--host', H, ...extra], o);
        const adopt = (extra = [], o) => run(['hostname', 'add', '--host', H, '--adopt', ...extra], o);
        for (const stage of [add, adopt, status, remove, release]) {
          for (const extra of [[], ['--apply']]) {
            const r = await stage(extra, { mapping: 'own' });
            expect(r.verdict).toMatch(/^NO-GO — hosts has no column `cf_adopted_at` — the migration that marks an adopted host has not run on this database: node scripts\/hostsS5eAdoptedAt\.js \(a read-only CHECK\), then node scripts\/hostsS5eAdoptedAt\.js --apply\. Until it has, no stage reads or writes a client hostname's row: whether a row is an adopted host is not something to guess\. Nothing was written$/);
            expect(r.text.split('\n').slice(1).join('\n')).not.toMatch(/Unknown column|ER_BAD_FIELD_ERROR|remove --apply|release --apply/);
            expect(r.sent).toEqual([]);
            expect(r.calls.filter((c) => /^gcloud (info|beta)|^git /.test(c))).toEqual([]);
            expect(await rows()).toEqual(before);
          }
        }
        // the library's own entry points refuse the same way, whoever calls them
        for (const fn of [() => L.switchOffClientHost(conn, H), () => L.adoptClientHost(conn, H, ID), () => L.releaseClientHost(conn, H, ID), () => L.readClientHost(conn, H), () => L.planAdoption(conn, H),
          () => L.planClientHost(conn, H, 7), () => L.ensureClientHost(conn, H, 7, ID), () => L.planActivation(conn, H, ID), () => L.activateClientHost(conn, H, ID)]) {
          await expect(fn()).rejects.toBeInstanceOf(L.Stop);
          await expect(fn()).rejects.toThrow(/hosts has no column `cf_adopted_at` — .* node scripts\/hostsS5eAdoptedAt\.js --apply/);
        }
        expect(await rows()).toEqual(before);
      });

      // round 3, item 2: the statements that fill a pending row's id and turn it active now NAME cf_adopted_at — on a
      // table without it they are never sent: the rows that would reach them stop at the migration's NO-GO
      test.each([
        ['a pending row with no id, its hostname at Cloudflare (add --apply would fill the id)', null, ['hostname', 'add', '--host', H, '--brand', '7', '--apply'], () => L.ensureClientHost(conn, H, 7, ID)],
        ['a pending row with its id, both statuses active (status --apply would turn it on)', ID, ['hostname', 'status', '--host', H, '--apply'], () => L.activateClientHost(conn, H, ID)],
      ])('on a hosts table WITHOUT the adoption mark, %s: the migration\'s NO-GO — the UPDATE that names the column is never sent, the engine\'s error never seen', async (_n, id, argv, direct) => {
        stub.seedHostname(pz, H, { id: ID, status: 'active', ssl: { status: 'active', method: 'http', type: 'dv' } });
        await host(H, 'public', 'pending', 7, 0, id);
        await testDb.withoutAdoptedColumn(conn);
        const before = await rows();
        const seen = [];
        const wrapConn = (c) => ({ ...c, query: async (sql, params) => { seen.push(sql); return c.query(sql, params); }, end: async () => {} });
        const out = await run(argv, { wrapConn });
        expect(out.verdict).toMatch(/^NO-GO — hosts has no column `cf_adopted_at` — .* node scripts\/hostsS5eAdoptedAt\.js --apply/);
        expect(out.text).not.toMatch(/Unknown column|ER_BAD_FIELD_ERROR/);
        expect(seen.filter((s) => /^\s*(UPDATE|INSERT)/i.test(s))).toEqual([]);
        expect(out.changing).toEqual([]);
        await expect(direct()).rejects.toBeInstanceOf(L.Stop);
        await expect(direct()).rejects.toThrow(/hosts has no column `cf_adopted_at` — .* node scripts\/hostsS5eAdoptedAt\.js --apply/);
        expect(await rows()).toEqual(before);
      });

      test('on a hosts table without the column every stage is a NO-GO naming the migration, and Cloudflare is asked nothing', async () => {
        await testDb.withoutCustomHostnameColumn(conn);
        for (const step of [() => add(['--apply']), () => status(['--apply']), () => remove(['--apply'])]) {
          const r = await step();
          expect(r.verdict).toMatch(/^NO-GO — hosts has no column `cf_custom_hostname_id` — this slice's migration has not run on this database: node scripts\/hostsS5bCustomHostname\.js/);
          expect(r.sent).toEqual([]);
        }
      });
    });
  });
});
