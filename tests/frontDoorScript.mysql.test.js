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
      expect(firmConfig.cfg('front_door_secret')).toBe(secret);
      expect(frontDoor.sameSecret(secret, firmConfig.cfg('front_door_secret'))).toBe(true);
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
  // The stages, through main(), on the real connection
  // ───────────────────────────────────────────────────────────────────────────
  describe('the secret and rotate stages (main)', () => {
    function configFile(extra = 'FRONT_DOOR_APP_ZONE=example-platform.test\n') {
      const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-fd-twin-')), 'front-door.env');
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
      const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-fd-cli-')), 'front-door.env');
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
      const NEXT = (h) => `Next: Fred: runbook, "A portal host" (the Cache Rule, then the Custom Domain or the route ${h}/*), then node scripts/frontDoor.js check --host ${h}`;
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
});
