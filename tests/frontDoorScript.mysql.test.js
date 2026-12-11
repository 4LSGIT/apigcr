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
        expect([...(await L.clientHostIds(conn))]).toEqual([[H, { cf: ID, status: 'pending' }], ['www.client-two.test', { cf: ID2, status: 'active' }], ['gone.client.test', { cf: '0a1b2c3d-0000-4000-8000-00000000abcf', status: 'off' }]]);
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
        ['a portal row of that name', () => host(H, 'portal', 'active', 7), /role 'portal'/],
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

      test('removalRefusal, row by row', () => {
        const row = (o) => ({ id: 3, hostname: H, role: 'public', status: 'active', cf_custom_hostname_id: ID, ...o });
        expect(L.removalRefusal(null)).toBe(null);
        expect(L.removalRefusal(row({}))).toBe(null);
        expect(L.removalRefusal(row({ status: 'pending', cf_custom_hostname_id: null }))).toBe(null);
        expect(L.removalRefusal(row({ status: 'off' }))).toBe(null);
        expect(L.removalRefusal(row({ role: 'PUBLIC ' }))).toBe(null);
        expect(L.removalRefusal(row({ cf_custom_hostname_id: null }))).toMatch(/no custom hostname id/);
        expect(L.removalRefusal(row({ role: 'app' }))).toMatch(/role 'app'/);
        expect(L.removalRefusal(row({ role: 'portal' }))).toMatch(/role 'portal'/);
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

    // ── the stages, through main() ────────────────────────────────────────────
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
          expect(JSON.stringify(c.env)).not.toContain(API_TOKEN);
        }
        // whatever the stages printed, the API token was in none of it
        for (const t of texts) { expect(t).not.toContain(API_TOKEN); expect(t).not.toContain('TTTT'); }
      });
      const configFile = () => {
        const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-fd-saas-')), 'front-door.env');
        fs.writeFileSync(f, `CLOUDFLARE_ACCOUNT_ID=${ACCOUNT}\nFRONT_DOOR_OTHER_ACCOUNT_ID=${OTHER}\nWRANGLER_VERSION=4.168.0\nFRONT_DOOR_APP_ZONE=${ZONE}\nFRONT_DOOR_PLATFORM_ZONE=${PZ}\n`);
        return f;
      };
      /**
       * One stage through main(): the REAL connection; git and wrangler at the
       * script's seam; every request bridged to the stand-in. `git` bends the
       * tree check, `wrap` one request, `wrapConn` the connection.
       */
      async function run(argv, { git = {}, wrap = null, wrapConn = null, env = { FRONT_DOOR_CF_API_TOKEN: API_TOKEN }, gcloud = 'ok', serviceEnv = [] } = {}) {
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
          unstubbed.push('child ' + line.slice(0, 120));
          throw new Error('no rule for ' + line);
        };
        const sent = [];
        const bridge = S.bridgeRequest(port, FD.request, { sent });
        const request = wrap ? wrap(bridge) : bridge;
        const mark = stub.requests.length;
        const lines = [];
        const r = await FD.main([...argv, '--config', configFile()], { write: (s) => lines.push(s), env, runChild, request, sleep: async () => {}, connect: async () => (wrapConn ? wrapConn(conn) : conn) });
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
