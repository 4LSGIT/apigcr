// tests/hostsS3aMigrate.mysql.test.js
//
/**
 * Hosts-routes S3a — scripts/hostsS3aMigrate.js on the REAL engine, and
 * lib/publicHosts.js reading the table it creates.
 *
 * Gated: YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:<port>/yc_hosts_test (a
 * local scratch MySQL — never 3306, which is production on a dev machine).
 * The twin builds every table it touches (app_settings, host_routes and
 * brands from ref/database.sql, keys included; `hosts` by the script itself)
 * and drops them first AND last — tables other twins use — so it runs ONLY in
 * a database named exactly yc_hosts_test (ownConfig() below refuses any
 * other; the suite is skipped before a connection is opened).
 *
 * What a mock cannot show, and this does:
 *   · the CREATE as the engine stores it (types, defaults, keys, collation),
 *     and that CHECK writes nothing;
 *   · the seed, its rerun, its resume, and every refusal — rows that differ
 *     from the setting, an address on a host that is not public — each
 *     leaving the database as it was (asserted, not printed);
 *   · --retire-setting: refused on a stale build, on a mismatch and before
 *     the seed; then exactly one row of app_settings gone;
 *   · the reader's own statement against real rows — mysql2 hands tinyint
 *     back as 1 / 0, and the lib's booleans come from that.
 * The pure halves (the setting's parse, the seed shape, the code check, the
 * CLI's refusal of a production-shaped URL) run ungated, below.
 *
 * Mutation-checked (S3a report).
 *
 * Run:  YC_TEST_MYSQL_URL=… npx jest tests/hostsS3aMigrate.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const mysql = require('mysql2/promise');
const migrate = require('../scripts/hostsS3aMigrate');
const publicHosts = require('../lib/publicHosts');

const { checkTwinUrl, vettedUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL, and the scripts'
// CLIs are handed vettedUrl(TWIN.config), never the environment value. This
// twin's own rule (its own database, on a local server — ownConfig below) is
// on the gate too. What is marked db-free runs without it, in CI.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[hostsS3aMigrate.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'hostsS3aMigrate.js');

function tableDdl(name) {
  const lines = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8').split('\n');
  const i = lines.findIndex((l) => l.startsWith('CREATE TABLE `' + name + '`'));
  if (i < 0) throw new Error(name + ' missing from ref/database.sql');
  const out = [];
  for (let j = i; j < lines.length; j++) { out.push(lines[j]); if (/^\) ENGINE=.*;$/.test(lines[j])) break; }
  return out.join('\n').replace(/;$/, '');
}

/** The ALTER TABLE blocks ref/database.sql keeps apart from the CREATE: keys, then AUTO_INCREMENT. */
function tableAlters(name, atLeast) {
  const lines = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8').split('\n');
  const out = [];
  lines.forEach((l, i) => {
    if (l !== 'ALTER TABLE `' + name + '`') return;
    const stmt = [];
    for (let j = i; j < lines.length; j++) { stmt.push(lines[j]); if (/;$/.test(lines[j])) break; }
    out.push(stmt.join('\n').replace(/;$/, ''));
  });
  if (out.length < atLeast) throw new Error(`${name}: expected ${atLeast} ALTER block(s) in ref/database.sql, found ${out.length}`);
  return out;
}

/**
 * This twin DROPS app_settings, host_routes and brands. It may only ever do
 * that in its own database: local, not port 3306, named exactly OWN_DB.
 */
const OWN_DB = 'yc_hosts_test';
/** The vetted config of a checkTwinUrl verdict naming this twin's own database on a local server; else it throws. */
function ownConfig(verdict) {
  if (!verdict.ok || verdict.config.database !== OWN_DB || !['127.0.0.1', 'localhost'].includes(verdict.config.host)) {
    throw new Error(`this twin drops shared tables: it runs only in a local database named ${OWN_DB}, on a port other than 3306`);
  }
  return verdict.config;
}
/** The same rule on a URL (the refusal tests below). */
function ownDatabase(raw) { return ownConfig(checkTwinUrl(raw)); }
function isOwn(verdict) { try { ownConfig(verdict); return true; } catch (_) { return false; } }
if (TWIN.ok && !isOwn(TWIN)) {
  console.warn(`[hostsS3aMigrate.mysql] database ${TWIN.config.database} on ${TWIN.config.host} is not this twin's own (${OWN_DB}, local) — the suite is skipped, nothing connected`);
}
const suite = TWIN.ok && isOwn(TWIN) ? describe : describe.skip;
const OLD_HOST_COMMENT = 'a registered public host, lower-case, no scheme or port (landing_hosts today); never the app host';
const HOST_DDL = 'varchar(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL';

/** Run the script as Fred would. Bounded; never throws. */
function cli(args, url) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 20000,
    env: { ...process.env, HOSTS_S3A_TEST_DB_URL: url },
  });
  return { code: r.status, out: String(r.stdout || ''), lastLine: String(r.stdout || '').trim().split('\n').pop() };
}

// twin: db-free — runs with no URL; it builds no connection
describe('the setting → the host list → the seed', () => {
  test('hostsOfSetting reads the value the way the code read it: split, normalized, blanks and repeats dropped', () => {
    expect(migrate.hostsOfSetting('4lsg.com,www.4lsg.com')).toEqual(['4lsg.com', 'www.4lsg.com']);
    expect(migrate.hostsOfSetting(' HTTPS://4LSG.com:443/x , www.4lsg.com ,, 4lsg.com ')).toEqual(['4lsg.com', 'www.4lsg.com']);
    expect(migrate.hostsOfSetting('')).toEqual([]);
    expect(migrate.hostsOfSetting(null)).toEqual([]);
  });

  test('seedRows: the first host is the primary and serves in place; every other redirects to it', () => {
    expect(migrate.seedRows(['a.example', 'b.example', 'c.example'])).toEqual([
      { hostname: 'a.example', role: 'public', is_primary: 1, redirect_to_primary: 0, status: 'active' },
      { hostname: 'b.example', role: 'public', is_primary: 0, redirect_to_primary: 1, status: 'active' },
      { hostname: 'c.example', role: 'public', is_primary: 0, redirect_to_primary: 1, status: 'active' },
    ]);
    expect(migrate.seedRows([])).toEqual([]);
  });
});

// twin: db-free — runs with no URL; it builds no connection
describe('the code check: does a firmConfig still read the setting', () => {
  const SRC = fs.readFileSync(path.join(ROOT, 'lib', 'firmConfig.js'), 'utf8');

  test('this checkout passes', () => {
    expect(() => migrate.assertCodeDoesNotReadSetting(SRC, 'this checkout')).not.toThrow();
  });

  test('a firmConfig with the registry key, or that reads the list, or with no REGISTRY, is refused', () => {
    const withKey = SRC.replace("  'landing_redirect':", "  'landing_hosts':     { env: 'LANDING_HOSTS' },\n  'landing_redirect':");
    expect(withKey).not.toBe(SRC);
    expect(() => migrate.assertCodeDoesNotReadSetting(withKey, 'production (abc1234)')).toThrow(/production \(abc1234\) still reads the landing_hosts setting/);
    expect(() => migrate.assertCodeDoesNotReadSetting(SRC + '\nconst h = cfgList("landing_hosts")[0];\n', 'x')).toThrow(/still reads the landing_hosts setting/);
    expect(() => migrate.assertCodeDoesNotReadSetting('module.exports = {};', 'x')).toThrow(/has no REGISTRY/);
  });

  test('the revision this slice is cut from (the last one reading the setting) is refused', () => {
    const r = spawnSync('git', ['show', 'fe3daf9:lib/firmConfig.js'], { cwd: ROOT, encoding: 'utf8', timeout: 15000 });
    if (r.status !== 0) return;      // a shallow clone without that commit (CI): the synthetic case above stands
    expect(() => migrate.assertCodeDoesNotReadSetting(r.stdout, 'production (fe3daf9)')).toThrow(/still reads the landing_hosts setting/);
  });
});

// The script is the record of its run: it keeps the reader's statement as it
// was at S3a instead of importing the live one, which S3c changed.
// twin: db-free — runs with no URL; it builds no connection
describe('the S3a script reads with its own frozen statement', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'hostsS3aMigrate.js'), 'utf8');
  test('it does not import SELECT_SQL from the live reader, and its own is the S3a one', () => {
    expect(src).not.toMatch(/SELECT_SQL[^\n]*require\('\.\.\/lib\/publicHosts'\)/);
    expect(src).toContain(`"SELECT id, hostname, is_primary, redirect_to_primary FROM hosts " +\n  "WHERE role = 'public' AND status = 'active' ORDER BY is_primary DESC, id";`);
    expect(publicHosts.SELECT_SQL).toMatch(/brand_id/);       // the live one has moved on
  });
});

// twin: db-free — runs with no URL; it builds no connection
describe('the twin refuses any database but its own', () => {
  test.each([
    ['another twin family\'s database', 'mysql://root@127.0.0.1:3379/yc_hostroutes_test'],
    ['a name that only ends like it', 'mysql://root@127.0.0.1:3379/x_yc_hosts_test'],
    ['a name that only starts like it', 'mysql://root@127.0.0.1:3379/yc_hosts_test2'],
    ['the brands twin\'s', 'mysql://root@127.0.0.1:3379/yc_brands_test'],
    ['its own name on port 3306', 'mysql://root@127.0.0.1:3306/yc_hosts_test'],
    ['its own name with no port', 'mysql://root@127.0.0.1/yc_hosts_test'],
    ['its own name on a remote host', 'mysql://root@db.example.com:3379/yc_hosts_test'],
  ])('%s is refused', (_n, url) => {
    expect(() => ownDatabase(url)).toThrow(/runs only in a local database named yc_hosts_test, on a port other than 3306/);
  });

  test('yc_hosts_test on a local scratch port is accepted', () => {
    expect(ownDatabase('mysql://root@127.0.0.1:3379/yc_hosts_test').database).toBe('yc_hosts_test');
    expect(ownDatabase('mysql://root@localhost:3398/yc_hosts_test').port).toBe(3398);
  });

  test('the gated suite opens its connection only after that check', () => {
    const src = fs.readFileSync(__filename, 'utf8');
    expect(src).toContain('const suite = ' + 'TWIN.ok && isOwn(TWIN) ? describe : describe.skip;');
    // (lastIndexOf: this test's own text holds the marker too)
    const body = src.slice(src.lastIndexOf('suite(' + "'hosts on the real engine'"));
    const m = /beforeAll\(async \(\) => \{\n\s+(\S[^\n]*)\n\s+(\S[^\n]*)\n/.exec(body);
    expect(m && m[1]).toBe('ownConfig(' + 'TWIN);');
    expect(m[2]).toMatch(/^conn = await mysql\.createConnection\(/);
    expect(body.match(/createConnection\(/g)).toHaveLength(1);
  });
});

// twin: db-free — runs with no URL; it builds no connection
describe('the test-database override cannot name production', () => {
  // The rule itself, as a function — no connection is ever attempted here.
  test.each([
    ['port 3306', 'mysql://root@127.0.0.1:3306/yc_hosts_test'],
    ['no port (3306 by default)', 'mysql://root@127.0.0.1/yc_hosts_test'],
    ['localhost on 3306', 'mysql://root@localhost:3306/yc_hosts_test'],
    ['a database not named *_test', 'mysql://root@127.0.0.1:3379/yc_hosts'],
    ['a database that only contains _test', 'mysql://root@127.0.0.1:3379/yc_test_hosts'],
    ['a remote host', 'mysql://root@db.example.com:3379/yc_hosts_test'],
    ['not a URL', 'yc_hosts_test'],
  ])('%s is refused', (_n, url) => {
    expect(() => migrate.assertTestUrl(url)).toThrow(/HOSTS_S3A_TEST_DB_URL must name a local \*_test database on a port other than 3306 \(3306 is production here\)/);
  });

  test('a local *_test database on another port is accepted', () => {
    expect(migrate.assertTestUrl('mysql://root@127.0.0.1:3379/yc_hosts_test').port).toBe('3379');
    expect(migrate.assertTestUrl('mysql://root@localhost:3398/x_test').hostname).toBe('localhost');
  });

  // The command line applies it before it opens a connection. (A made-up user
  // and database on a made-up host: a mutated guard meets a DNS failure.)
  test('the script ends NO-GO on such a URL, exit 1', () => {
    const r = cli([], 'mysql://nobody_zz@db.invalid:3379/nonexistent_zz');
    expect(r.out).toMatch(/HOSTS_S3A_TEST_DB_URL must name a local \*_test database on a port other than 3306/);
    expect(r.lastLine).toMatch(/^NO-GO — /);
    expect(r.code).toBe(1);
  });
});

suite('hosts on the real engine', () => {
  jest.setTimeout(30000);
  let conn;
  const TABLES = ['hosts', 'host_routes', 'app_settings', 'brands'];
  const liveOk = async ({ log }) => log('live code: ok');
  const run = async (opts = {}) => {
    const log = [];
    let err = null;
    try { await migrate.run(conn, { log: (s) => log.push(s), liveCheck: liveOk, ...opts }); } catch (e) { err = e; }
    return { log: log.join('\n'), err };
  };
  const hasHosts = async () => Number((await conn.query("SELECT COUNT(*) AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts'"))[0][0].n) === 1;
  const hosts = async () => (await conn.query('SELECT id, hostname, role, is_primary, redirect_to_primary, brand_id, status FROM hosts ORDER BY id'))[0];
  const settings = async () => (await conn.query('SELECT `key`, `value` FROM app_settings ORDER BY `key`'))[0].map((r) => `${r.key}=${r.value}`);
  const setSetting = (v) => conn.query("UPDATE app_settings SET `value` = ? WHERE `key` = 'landing_hosts'", [v]);
  const setHostComment = (c) => conn.query(`ALTER TABLE host_routes MODIFY COLUMN \`host\` ${HOST_DDL} COMMENT ?`, [c]);
  const hostCol = async () => (await conn.query(
    "SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLLATION_NAME AS collation, COLUMN_DEFAULT AS dflt, ORDINAL_POSITION AS pos, COLUMN_COMMENT AS comment FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'host_routes' AND COLUMN_NAME = 'host'"))[0][0];
  const routeKeys = async () => (await conn.query(
    "SELECT INDEX_NAME AS n, NON_UNIQUE AS nu, SEQ_IN_INDEX AS s, COLUMN_NAME AS c FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'host_routes' ORDER BY INDEX_NAME, SEQ_IN_INDEX"))[0].map((i) => `${i.n}/${Number(i.nu)}/${i.s}/${i.c}`);
  const SEEDED = [
    { id: 1, hostname: '4lsg.com', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: null, status: 'active' },
    { id: 2, hostname: 'www.4lsg.com', role: 'public', is_primary: 0, redirect_to_primary: 1, brand_id: null, status: 'active' },
  ];
  const ALL_SETTINGS = ['app_url=https://app.4lsg.com', 'landing_hosts=4lsg.com,www.4lsg.com', 'landing_redirect=1'];

  beforeAll(async () => {
    ownConfig(TWIN);
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
  });
  afterAll(async () => {
    publicHosts._test({ db: null, resetCache: true });
    if (!conn) return;
    for (const t of TABLES) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    await conn.end();
  });

  beforeEach(async () => {
    for (const t of TABLES) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    await conn.query(tableDdl('app_settings'));
    for (const a of tableAlters('app_settings', 1)) await conn.query(a);     // PRIMARY KEY (key)
    await conn.query(tableDdl('host_routes'));
    for (const a of tableAlters('host_routes', 2)) await conn.query(a);      // keys, AUTO_INCREMENT
    // The dump carries whichever comment production has today. Start from the
    // corrected one; the comment tests put the old one back themselves.
    await setHostComment(migrate.HOST_COMMENT);
    await conn.query(tableDdl('brands'));
    for (const a of tableAlters('brands', 2)) await conn.query(a);
    await conn.query("INSERT INTO app_settings (`key`, `value`) VALUES ('app_url', 'https://app.4lsg.com'), ('landing_hosts', '4lsg.com,www.4lsg.com'), ('landing_redirect', '1')");
  });

  test('CHECK is read-only and says what --apply will do', async () => {
    const r = await run();
    expect(r.err).toBeNull();
    expect(r.log).toMatch(/landing_hosts setting: "4lsg\.com,www\.4lsg\.com" → 4lsg\.com, www\.4lsg\.com/);
    expect(r.log).toMatch(/hosts table: to create/);
    expect(r.log).toMatch(/GO — CHECK passed, nothing written\. --apply will create hosts and seed: 4lsg\.com \[active, primary\]; www\.4lsg\.com \[active, redirects to the primary\]\. Next: node scripts\/hostsS3aMigrate\.js --apply$/);
    expect(await hasHosts()).toBe(false);
    expect(await settings()).toEqual(ALL_SETTINGS);
  });

  test('--apply creates the table and seeds it from the setting; the setting is untouched', async () => {
    const r = await run({ apply: true });
    expect(r.err).toBeNull();
    expect(r.log).toMatch(/✓ created hosts/);
    expect(r.log).toMatch(/✓ seeded 2 public host\(s\)/);
    expect(r.log).toMatch(/GO — hosts holds 4lsg\.com, www\.4lsg\.com \(primary first\), as the setting does; the setting is untouched\. Next: land hosts-routes S3a; once it is live: node scripts\/hostsS3aMigrate\.js --retire-setting$/);
    expect(await hosts()).toEqual(SEEDED);
    expect(await settings()).toEqual(ALL_SETTINGS);
  });

  test('the table as the engine stores it: types, defaults, keys, collation, the brand_id note', async () => {
    await run({ apply: true });
    const [cols] = await conn.query(
      "SELECT COLUMN_NAME AS n, COLUMN_TYPE AS t, IS_NULLABLE AS nul, COLUMN_DEFAULT AS d, EXTRA AS x, COLUMN_COMMENT AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' ORDER BY ORDINAL_POSITION");
    expect(cols.map((c) => [c.n, c.t, c.nul, c.d])).toEqual([
      ['id', 'int unsigned', 'NO', null],
      ['hostname', 'varchar(255)', 'NO', null],
      ['role', 'varchar(16)', 'NO', 'public'],
      ['is_primary', 'tinyint(1)', 'NO', '0'],
      ['redirect_to_primary', 'tinyint(1)', 'NO', '0'],
      ['brand_id', 'int unsigned', 'YES', null],
      ['status', 'varchar(16)', 'NO', 'active'],
      ['created_at', 'datetime', 'NO', 'CURRENT_TIMESTAMP'],
      ['updated_at', 'datetime', 'YES', null],
    ]);
    expect(cols[0].x).toMatch(/auto_increment/);
    expect(cols.find((c) => c.n === 'updated_at').x).toMatch(/on update CURRENT_TIMESTAMP/i);
    expect(cols.find((c) => c.n === 'brand_id').c).toMatch(/NOT READ by any code yet/);
    // brand_id has the type of brands.id, as booking_views.brand_id and appts.brand_id do
    const [[b]] = await conn.query("SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'brands' AND COLUMN_NAME = 'id'");
    expect(b.t).toBe('int unsigned');
    const [idx] = await conn.query("SELECT INDEX_NAME AS n, NON_UNIQUE AS nu, COLUMN_NAME AS c FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' ORDER BY INDEX_NAME");
    expect(idx.map((i) => [i.n, Number(i.nu), i.c])).toEqual([['idx_hosts_brand_id', 1, 'brand_id'], ['PRIMARY', 0, 'id'], ['uq_hosts_hostname', 0, 'hostname']]);
    const [[t]] = await conn.query("SELECT TABLE_COLLATION AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts'");
    expect(t.c).toBe('utf8mb4_general_ci');
    const [fk] = await conn.query("SELECT CONSTRAINT_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' AND REFERENCED_TABLE_NAME IS NOT NULL");
    expect(fk).toHaveLength(0);                       // no FK, as its siblings
    // the unique key is real: a second row of the same name, in another case, is refused
    await expect(conn.query("INSERT INTO hosts (hostname) VALUES ('WWW.4lsg.com')")).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
  });

  test('a rerun is a no-op — --apply and CHECK both', async () => {
    await run({ apply: true });
    const before = await hosts();
    const again = await run({ apply: true });
    expect(again.err).toBeNull();
    expect(again.log).not.toMatch(/✓/);
    expect(again.log).toMatch(/hosts table: present, shape correct — public rows: 4lsg\.com \[active, primary\]; www\.4lsg\.com \[active, redirects to the primary\]/);
    expect(again.log).toMatch(/GO — hosts holds 4lsg\.com, www\.4lsg\.com/);
    expect(await hosts()).toEqual(before);
    const chk = await run();
    expect(chk.err).toBeNull();
    expect(chk.log).toMatch(/GO — CHECK passed, hosts matches the setting; nothing left for --apply\. After hosts-routes S3a is live: node scripts\/hostsS3aMigrate\.js --retire-setting$/);
    expect(await hosts()).toEqual(before);
  });

  test('resume: a run that stopped after the CREATE seeds the table that is there', async () => {
    await conn.query(migrate.CREATE_HOSTS);
    const chk = await run();
    expect(chk.log).toMatch(/--apply will seed: 4lsg\.com \[active, primary\]/);
    expect(chk.log).not.toMatch(/create hosts and/);
    expect(await hosts()).toEqual([]);
    const r = await run({ apply: true });
    expect(r.err).toBeNull();
    expect(r.log).not.toMatch(/created hosts/);
    expect(r.log).toMatch(/✓ seeded 2 public host\(s\)/);
    expect(await hosts()).toEqual(SEEDED);
  });

  test('the setting is read normalized, in its own order', async () => {
    await setSetting(' WWW.4lsg.com , https://4LSG.com/ ,, www.4lsg.com');
    const r = await run({ apply: true });
    expect(r.err).toBeNull();
    expect((await hosts()).map((h) => [h.hostname, h.is_primary, h.redirect_to_primary])).toEqual([['www.4lsg.com', 1, 0], ['4lsg.com', 0, 1]]);
  });

  test('app rows and rows of other roles are not the migration\'s business', async () => {
    await conn.query(migrate.CREATE_HOSTS);
    await conn.query("INSERT INTO hosts (hostname, role, is_primary) VALUES ('app.4lsg.com', 'app', 1)");
    const r = await run({ apply: true });
    expect(r.err).toBeNull();
    expect((await hosts()).map((h) => `${h.hostname}/${h.role}`)).toEqual(['app.4lsg.com/app', '4lsg.com/public', 'www.4lsg.com/public']);
  });

  describe('public rows that differ from the setting are refused, both printed, nothing changed', () => {
    const refused = async (mutate, holds) => {
      await run({ apply: true });
      await mutate();
      const before = await hosts();
      for (const apply of [false, true]) {
        const r = await run({ apply });
        expect(r.err).not.toBeNull();
        expect(r.err.message).toMatch(/hosts already holds public rows that differ from the setting/);
        expect(r.err.message).toMatch(/landing_hosts says: 4lsg\.com, www\.4lsg\.com\n\s+which seeds:\s+4lsg\.com \[active, primary\]; www\.4lsg\.com \[active, redirects to the primary\]/);
        expect(r.err.message).toContain('hosts holds:   ' + holds);
        expect(r.log).not.toMatch(/GO —/);
        expect(r.log).not.toMatch(/✓/);
      }
      expect(await hosts()).toEqual(before);
      expect(await settings()).toEqual(ALL_SETTINGS);
    };

    test('an extra public host', () => refused(
      () => conn.query("INSERT INTO hosts (hostname, redirect_to_primary) VALUES ('go.4lsg.com', 1)"),
      '4lsg.com [active, primary]; www.4lsg.com [active, redirects to the primary]; go.4lsg.com [active, redirects to the primary]'));

    test('a missing one', () => refused(
      () => conn.query("DELETE FROM hosts WHERE hostname = 'www.4lsg.com'"),
      '4lsg.com [active, primary]'));

    test('the other host is the primary', () => refused(
      () => conn.query("UPDATE hosts SET is_primary = 1 - is_primary, redirect_to_primary = 1 - redirect_to_primary"),
      'www.4lsg.com [active, primary]; 4lsg.com [active, redirects to the primary]'));

    test('a secondary that does not redirect (behaviour would change at deploy)', () => refused(
      () => conn.query("UPDATE hosts SET redirect_to_primary = 0 WHERE hostname = 'www.4lsg.com'"),
      '4lsg.com [active, primary]; www.4lsg.com [active]'));

    test('a host switched off', () => refused(
      () => conn.query("UPDATE hosts SET status = 'off' WHERE hostname = 'www.4lsg.com'"),
      '4lsg.com [active, primary]; www.4lsg.com [off, redirects to the primary]'));

    test('two primaries', () => refused(
      () => conn.query("UPDATE hosts SET is_primary = 1"),
      '4lsg.com [active, primary]; www.4lsg.com [active, primary, redirects to the primary]'));

    test('the setting changed after the seed', async () => {
      await run({ apply: true });
      await setSetting('4lsg.com');
      const r = await run({ apply: true });
      expect(r.err.message).toMatch(/landing_hosts says: 4lsg\.com\n/);
      expect(await hosts()).toEqual(SEEDED);
    });
  });

  describe('every address (host_routes) must sit on a public host', () => {
    const addRoute = (host) => conn.query("INSERT INTO host_routes (host, path, kind, target) VALUES (?, '/offer', 'page', 'promo')", [host]);

    test('rows on public hosts pass, and are counted', async () => {
      await addRoute('4lsg.com'); await addRoute('www.4lsg.com');
      const r = await run();
      expect(r.err).toBeNull();
      expect(r.log).toMatch(/addresses: 2 row\(s\) in host_routes, every one on a public host/);
    });

    test('a row on another host stops CHECK and --apply before anything is created', async () => {
      await addRoute('4lsg.com'); await addRoute('old.example');
      for (const apply of [false, true]) {
        const r = await run({ apply });
        expect(r.err).not.toBeNull();
        expect(r.err.message).toMatch(/addresses \(host_routes\) sit on a host that is not a public host:\n {2}· old\.example — 1 row\(s\)\nThe public hosts are: 4lsg\.com, www\.4lsg\.com/);
        expect(r.log).not.toMatch(/GO —/);
      }
      expect(await hasHosts()).toBe(false);
    });

    test('…and still does once the table is seeded (CHECK, --apply, --retire-setting)', async () => {
      await run({ apply: true });
      await addRoute('old.example');
      for (const opts of [{}, { apply: true }, { retire: true }]) {
        const r = await run(opts);
        expect(r.err && r.err.message).toMatch(/old\.example — 1 row/);
      }
      expect(await settings()).toEqual(ALL_SETTINGS);
    });
  });

  describe('--retire-setting', () => {
    test('deletes exactly the landing_hosts row, after the live build is seen not to read it', async () => {
      await run({ apply: true });
      let asked = 0;
      const r = await run({ retire: true, liveCheck: async ({ log }) => { asked += 1; log('live code: abc1234 does not read the setting'); } });
      expect(r.err).toBeNull();
      expect(asked).toBe(1);
      expect(r.log).toMatch(/✓ deleted app_settings landing_hosts \(its value was "4lsg\.com,www\.4lsg\.com"\)/);
      expect(r.log).toMatch(/GO — the landing_hosts setting is retired; hosts is the only source \(4lsg\.com, www\.4lsg\.com\)\.$/);
      expect(r.log.indexOf('live code:')).toBeLessThan(r.log.indexOf('✓ deleted'));
      expect(await settings()).toEqual(['app_url=https://app.4lsg.com', 'landing_redirect=1']);
      expect(await hosts()).toEqual(SEEDED);

      // every stage after it: nothing to do, nothing asked of the live code, nothing written
      for (const opts of [{ retire: true }, { apply: true }, {}]) {
        const again = await run({ ...opts, liveCheck: async () => { throw new Error('must not be asked'); } });
        expect(again.err).toBeNull();
        expect(again.log).toMatch(/landing_hosts setting: no row/);
        expect(again.log).toMatch(/GO — .*nothing left to do\.$/);
        expect(again.log).not.toMatch(/✓/);
      }
      expect(await hosts()).toEqual(SEEDED);
      expect(await settings()).toEqual(['app_url=https://app.4lsg.com', 'landing_redirect=1']);
    });

    test('a live build that still reads the setting stops it; the row stays', async () => {
      await run({ apply: true });
      const r = await run({ retire: true, liveCheck: async () => { throw new Error('production (abc1234) still reads the landing_hosts setting'); } });
      expect(r.err && r.err.message).toMatch(/still reads the landing_hosts setting/);
      expect(r.log).not.toMatch(/GO —|✓/);
      expect(await settings()).toEqual(ALL_SETTINGS);
    });

    test('before --apply (no table, or a table not seeded) it refuses; the row stays', async () => {
      const none = await run({ retire: true });
      expect(none.err && none.err.message).toMatch(/hosts is not seeded yet — run node scripts\/hostsS3aMigrate\.js --apply/);
      expect(await hasHosts()).toBe(false);                       // and it created nothing
      await conn.query(migrate.CREATE_HOSTS);
      const empty = await run({ retire: true });
      expect(empty.err && empty.err.message).toMatch(/hosts is not seeded yet/);
      expect(await hosts()).toEqual([]);
      expect(await settings()).toEqual(ALL_SETTINGS);
    });

    test.each([
      ['a host missing', "DELETE FROM hosts WHERE hostname = 'www.4lsg.com'", '4lsg.com [active, primary]'],
      ['a host switched off', "UPDATE hosts SET status = 'off' WHERE hostname = 'www.4lsg.com'", '4lsg.com [active, primary]'],
      ['an extra host', "INSERT INTO hosts (hostname) VALUES ('go.4lsg.com')", '4lsg.com [active, primary]; www.4lsg.com [active, redirects to the primary]; go.4lsg.com [active]'],
      ['another primary first', "UPDATE hosts SET is_primary = 1 - is_primary", 'www.4lsg.com [active, primary, redirects to the primary]; 4lsg.com [active]'],
      ['two primaries', "UPDATE hosts SET is_primary = 1", '4lsg.com [active, primary]; www.4lsg.com [active, primary, redirects to the primary]'],
    ])('hosts no longer saying what the setting says (%s) stops it; the row stays', async (_n, sql, holds) => {
      await run({ apply: true });
      await conn.query(sql);
      const r = await run({ retire: true, liveCheck: async () => { throw new Error('must not be asked'); } });
      expect(r.err && r.err.message).toMatch(/hosts does not say what the setting says/);
      expect(r.err.message).toContain('hosts holds:   ' + holds);
      expect(r.log).not.toMatch(/GO —|✓/);
      expect(await settings()).toEqual(ALL_SETTINGS);
    });

    test('a redirect flag changed since the seed does not block it: the host list is what the setting carried', async () => {
      await run({ apply: true });
      await conn.query("UPDATE hosts SET redirect_to_primary = 0 WHERE hostname = 'www.4lsg.com'");
      const r = await run({ retire: true });
      expect(r.err).toBeNull();
      expect(await settings()).toEqual(['app_url=https://app.4lsg.com', 'landing_redirect=1']);
    });

    test('--apply and --retire-setting together are refused before anything is read', async () => {
      const r = await run({ apply: true, retire: true });
      expect(r.err && r.err.message).toMatch(/two stages — run one at a time/);
      expect(r.log).toBe('');
      expect(await hasHosts()).toBe(false);
    });
  });

  describe('host_routes.host: the comment that named the setting', () => {
    const KEYS = ['PRIMARY/0/1/id', 'uq_host_routes_host_path/0/1/host', 'uq_host_routes_host_path/0/2/path'];
    const SHAPE = { type: 'varchar(255)', nullable: 'NO', collation: 'utf8mb4_general_ci', dflt: null, pos: 2 };
    beforeEach(async () => {
      await setHostComment(OLD_HOST_COMMENT);
      await conn.query("INSERT INTO host_routes (host, path, kind, target) VALUES ('4lsg.com', '/offer', 'page', 'promo'), ('WWW.4lsg.com', '', 'page', 'home')");
    });

    test('ref/database.sql still has the column in the shape the script restates', () => {
      const line = tableDdl('host_routes').split('\n').find((l) => l.trim().startsWith('`host`'));
      expect(line).toMatch(/^\s*`host` varchar\(255\) (CHARACTER SET utf8mb4 )?COLLATE utf8mb4_general_ci NOT NULL COMMENT '/);
    });

    test('CHECK reports it as pending and changes nothing', async () => {
      const r = await run();
      expect(r.err).toBeNull();
      expect(r.log).toMatch(/host_routes\.host comment: still names the landing_hosts setting — --apply corrects it/);
      expect(r.log).toMatch(/GO — CHECK passed, nothing written\. --apply will create hosts and seed: 4lsg\.com \[active, primary\]; www\.4lsg\.com \[active, redirects to the primary\]\. It will also correct the comment of host_routes\.host\. Next: node scripts\/hostsS3aMigrate\.js --apply$/);
      expect(await hostCol()).toEqual({ ...SHAPE, comment: OLD_HOST_COMMENT });
    });

    test('--apply corrects the comment and nothing else: type, collation, nullability, position, keys and rows as before', async () => {
      const keysBefore = await routeKeys();
      expect(keysBefore).toEqual(KEYS);
      const r = await run({ apply: true });
      expect(r.err).toBeNull();
      expect(r.log).toMatch(/✓ corrected the comment of host_routes\.host/);
      expect(await hostCol()).toEqual({ ...SHAPE, comment: 'an active public host (`hosts`), lower-case, no scheme or port; never the app host' });
      expect(await routeKeys()).toEqual(keysBefore);
      expect((await conn.query('SELECT host, path FROM host_routes ORDER BY id'))[0]).toEqual([{ host: '4lsg.com', path: '/offer' }, { host: 'WWW.4lsg.com', path: '' }]);
      // the unique key still works, case-insensitively (the collation is the same)
      await expect(conn.query("INSERT INTO host_routes (host, path, kind, target) VALUES ('www.4LSG.com', '', 'page', 'x')")).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
      expect(await hosts()).toEqual(SEEDED);

      const again = await run({ apply: true });
      expect(again.err).toBeNull();
      expect(again.log).not.toMatch(/✓/);
      expect(again.log).toMatch(/host_routes\.host comment: does not name the setting — left alone/);
    });

    test('with hosts already seeded, CHECK says the comment is what is left, and --apply does just that', async () => {
      await setHostComment(migrate.HOST_COMMENT);
      await run({ apply: true });
      await setHostComment(OLD_HOST_COMMENT);
      const chk = await run();
      expect(chk.log).toMatch(/GO — CHECK passed, nothing written\. hosts matches the setting; --apply will correct the comment of host_routes\.host\. Next: node scripts\/hostsS3aMigrate\.js --apply$/);
      expect((await hostCol()).comment).toBe(OLD_HOST_COMMENT);
      const r = await run({ apply: true });
      expect(r.err).toBeNull();
      expect(r.log.match(/✓[^\n]*/g)).toEqual(['✓ corrected the comment of host_routes.host']);
      expect((await hostCol()).comment).toBe(migrate.HOST_COMMENT);
      expect(await hosts()).toEqual(SEEDED);
    });

    test('after the setting is retired too: CHECK names it, --apply corrects it, --retire-setting leaves it', async () => {
      await setHostComment(migrate.HOST_COMMENT);
      await run({ apply: true });
      await run({ retire: true });
      await setHostComment(OLD_HOST_COMMENT);
      const ret = await run({ retire: true });
      expect(ret.log).toMatch(/GO — the setting is already retired; nothing left to do\.$/);
      expect((await hostCol()).comment).toBe(OLD_HOST_COMMENT);
      const chk = await run();
      expect(chk.log).toMatch(/GO — CHECK passed, nothing written\. The setting is retired and hosts is the source; --apply will correct the comment of host_routes\.host\. Next: node scripts\/hostsS3aMigrate\.js --apply$/);
      expect((await hostCol()).comment).toBe(OLD_HOST_COMMENT);
      const r = await run({ apply: true });
      expect(r.err).toBeNull();
      expect(r.log).toMatch(/GO — the comment of host_routes\.host is corrected; nothing else left to do\.$/);
      expect(await hostCol()).toEqual({ ...SHAPE, comment: migrate.HOST_COMMENT });
    });

    test('--retire-setting does not touch the comment', async () => {
      await setHostComment(migrate.HOST_COMMENT);
      await run({ apply: true });
      await setHostComment(OLD_HOST_COMMENT);
      const r = await run({ retire: true });
      expect(r.err).toBeNull();
      expect(r.log).not.toMatch(/corrected/);
      expect((await hostCol()).comment).toBe(OLD_HOST_COMMENT);
    });

    test('a comment without the old phrase is left alone, whatever it says', async () => {
      await setHostComment('our own words about this column');
      const r = await run({ apply: true });
      expect(r.err).toBeNull();
      expect(r.log).not.toMatch(/corrected/);
      expect((await hostCol()).comment).toBe('our own words about this column');
    });

    test('a column of another shape is refused — CHECK and --apply — and nothing is written at all', async () => {
      await conn.query('ALTER TABLE host_routes MODIFY COLUMN `host` varchar(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL COMMENT ?', [OLD_HOST_COMMENT]);
      for (const apply of [false, true]) {
        const r = await run({ apply });
        expect(r.err && r.err.message).toMatch(/host_routes\.host is not varchar\(255\) utf8mb4_general_ci NOT NULL without a default \(it is varchar\(191\)\|NO\|utf8mb4_bin\|/);
        expect(r.log).not.toMatch(/GO —|✓/);
      }
      expect(await hostCol()).toMatchObject({ type: 'varchar(191)', collation: 'utf8mb4_bin', comment: OLD_HOST_COMMENT });
      expect(await hasHosts()).toBe(false);
    });

    test('a host_routes without its unique key (host, path) is refused, comment untouched', async () => {
      await conn.query('ALTER TABLE host_routes DROP INDEX uq_host_routes_host_path');
      const r = await run({ apply: true });
      expect(r.err && r.err.message).toMatch(/host_routes has no unique key over exactly \(host, path\)/);
      expect((await hostCol()).comment).toBe(OLD_HOST_COMMENT);
      expect(await hasHosts()).toBe(false);
    });
  });

  describe('a database with no landing_hosts row', () => {
    beforeEach(() => conn.query("DELETE FROM app_settings WHERE `key` = 'landing_hosts'"));

    test('CHECK says so; --apply creates the table empty; --retire-setting has nothing to retire', async () => {
      const chk = await run();
      expect(chk.log).toMatch(/GO — CHECK passed, nothing written\. No landing_hosts row: --apply will create hosts EMPTY/);
      const ret = await run({ retire: true, liveCheck: async () => { throw new Error('must not be asked'); } });
      expect(ret.log).toMatch(/GO — there is no landing_hosts row to retire/);
      expect(await hasHosts()).toBe(false);
      const r = await run({ apply: true });
      expect(r.err).toBeNull();
      expect(r.log).toMatch(/✓ created hosts/);
      expect(r.log).not.toMatch(/seeded/);
      expect(r.log).toMatch(/GO — hosts exists, empty: there is no landing_hosts row to seed from \(no public host\)\.$/);
      expect(await hosts()).toEqual([]);
    });
  });

  test('a database that is not the app\'s is refused', async () => {
    await conn.query('DROP TABLE host_routes');
    const r = await run({ apply: true });
    expect(r.err && r.err.message).toMatch(/host_routes is missing — this is not the expected database/);
    expect(await hasHosts()).toBe(false);
  });

  test('a `hosts` table of another shape is refused, not seeded', async () => {
    await conn.query('CREATE TABLE hosts (id int PRIMARY KEY AUTO_INCREMENT, hostname varchar(255) NOT NULL)');
    const r = await run({ apply: true });
    expect(r.err && r.err.message).toMatch(/^hosts (has the collation|exists without the column|\S+ has the wrong shape)/);
    expect(await hosts().catch(() => 'unreadable')).toBe('unreadable');     // (no role column) — and no row went in
    expect(Number((await conn.query('SELECT COUNT(*) AS n FROM hosts'))[0][0].n)).toBe(0);
  });

  describe('lib/publicHosts.js reads the real table', () => {
    beforeEach(() => publicHosts._test({ db: conn, resetCache: true }));
    afterEach(() => publicHosts._test({ db: null, resetCache: true }));

    test('the seeded rows: primary first, booleans from the engine\'s 1 / 0', async () => {
      await run({ apply: true });
      await publicHosts.prime();
      expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com']);
      expect(publicHosts.primary()).toBe('4lsg.com');
      expect(publicHosts.rows()).toEqual([
        { id: 1, hostname: '4lsg.com', is_primary: true, redirect_to_primary: false, brand_id: null },
        { id: 2, hostname: 'www.4lsg.com', is_primary: false, redirect_to_primary: true, brand_id: null },
      ]);
      expect(publicHosts.redirectsToPrimary('www.4lsg.com')).toBe(true);
      expect(publicHosts.redirectsToPrimary('4lsg.com')).toBe(false);
    });

    test('off rows and app rows are not public hosts; the primary leads whatever its id', async () => {
      await conn.query(migrate.CREATE_HOSTS);
      await conn.query(`INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary, status) VALUES
        ('www.4lsg.com', 'public', 0, 1, 'active'),
        ('app.4lsg.com', 'app', 1, 0, 'active'),
        ('old.4lsg.com', 'public', 0, 1, 'off'),
        ('stay.4lsg.com', 'public', 0, 0, 'active'),
        ('4lsg.com', 'public', 1, 0, 'active')`);
      await publicHosts.prime();
      expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com', 'stay.4lsg.com']);
      expect(publicHosts.redirectsToPrimary('stay.4lsg.com')).toBe(false);
      expect(publicHosts.redirectsToPrimary('old.4lsg.com')).toBe(false);
      expect(publicHosts.redirectsToPrimary('app.4lsg.com')).toBe(false);
    });

    // hosts-routes S3c: brand_id from the engine (NULL / an unsigned int), and
    // the statement's own order — the firm's rows before any brand's.
    test('brand groups on the real engine: the firm\'s hosts first whatever the ids; each group\'s primary; a host\'s brand', async () => {
      await conn.query(migrate.CREATE_HOSTS);
      await conn.query(`INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary, brand_id, status) VALUES
        ('vmc.example', 'public', 1, 0, 7, 'active'),
        ('www.vmc.example', 'public', 0, 1, 7, 'active'),
        ('gone.vmc.example', 'public', 1, 0, 7, 'off'),
        ('www.4lsg.com', 'public', 0, 1, NULL, 'active'),
        ('4lsg.com', 'public', 1, 0, NULL, 'active')`);
      const [raw] = await conn.query(publicHosts.SELECT_SQL);
      expect(raw.map((r) => [r.hostname, r.brand_id])).toEqual([['4lsg.com', null], ['www.4lsg.com', null], ['vmc.example', 7], ['www.vmc.example', 7]]);
      await publicHosts.prime();
      expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com', 'vmc.example', 'www.vmc.example']);
      expect([publicHosts.primary(), publicHosts.primaryFor(7), publicHosts.primaryFor(8)]).toEqual(['4lsg.com', 'vmc.example', null]);
      expect([publicHosts.brandOf('www.vmc.example'), publicHosts.brandOf('4lsg.com'), publicHosts.brandOf('gone.vmc.example')]).toEqual([7, null, null]);
      expect([publicHosts.redirectsToPrimary('www.vmc.example'), publicHosts.primaryOfGroup('www.vmc.example')]).toEqual([true, 'vmc.example']);
    });

    // hosts-routes S4a: the statement reads both roles; the reader keeps them apart.
    test('app rows on the real engine: appHosts() has them, list() never does; off rows and other roles are in neither', async () => {
      await conn.query(migrate.CREATE_HOSTS);
      await conn.query(`INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary, brand_id, status) VALUES
        ('app.4lsg.com', 'app', 1, 1, NULL, 'active'),
        ('4lsg.com', 'public', 1, 0, NULL, 'active'),
        ('old-app.4lsg.com', 'app', 0, 0, NULL, 'off'),
        ('4lsg.yisracase.com', 'APP', 0, 0, NULL, 'active'),
        ('api.4lsg.com', 'api', 1, 0, NULL, 'active'),
        ('www.4lsg.com', 'public', 0, 1, NULL, 'active'),
        ('staff.vmc.example', 'app', 1, 0, 7, 'active')`);
      const [raw] = await conn.query(publicHosts.SELECT_SQL);
      // what the engine returns: both roles (matched by its collation), active only, no other role
      expect(raw.map((r) => `${r.hostname}/${r.role}`).sort()).toEqual(
        ['4lsg.com/public', '4lsg.yisracase.com/APP', 'app.4lsg.com/app', 'staff.vmc.example/app', 'www.4lsg.com/public']);
      const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        await publicHosts.prime();
        expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com']);
        expect(publicHosts.appHosts()).toEqual(['app.4lsg.com', '4lsg.yisracase.com', 'staff.vmc.example']);
        expect(publicHosts.primary()).toBe('4lsg.com');
        expect(publicHosts.primaryFor(7)).toBeNull();
        expect(publicHosts.redirectsToPrimary('app.4lsg.com')).toBe(false);
        expect(publicHosts.rows().map((r) => r.hostname)).toEqual(['4lsg.com', 'www.4lsg.com']);
        expect(spy).not.toHaveBeenCalled();     // the app rows marked primary are not a second primary of any group
      } finally { spy.mockRestore(); }
    });

    test('no table yet (the backend ahead of the migration): the first load fails, the list is empty, ready() still settles', async () => {
      const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
      try {
        let timer;
        const state = await Promise.race([publicHosts.ready().then(() => 'settled'), new Promise((r) => { timer = setTimeout(() => r('pending'), 5000); })]);
        clearTimeout(timer);
        expect(state).toBe('settled');
        expect(publicHosts.list()).toEqual([]);
        expect(spy.mock.calls.map((c) => c.join(' ')).join('\n')).toMatch(/\[publicHosts\] refresh failed: Table '.*hosts' doesn't exist/);
      } finally { spy.mockRestore(); }
    });
  });

  describe('the script as Fred runs it (HOSTS_S3A_TEST_DB_URL → this database)', () => {
    test('CHECK, --apply, CHECK, --retire-setting: each ends on one GO line naming the next command', () => {
      const chk = cli([], vettedUrl(TWIN.config));
      expect([chk.code, chk.lastLine]).toEqual([0, 'GO — CHECK passed, nothing written. --apply will create hosts and seed: 4lsg.com [active, primary]; www.4lsg.com [active, redirects to the primary]. Next: node scripts/hostsS3aMigrate.js --apply']);
      const app = cli(['--apply'], vettedUrl(TWIN.config));
      expect([app.code, app.lastLine]).toEqual([0, 'GO — hosts holds 4lsg.com, www.4lsg.com (primary first), as the setting does; the setting is untouched. Next: land hosts-routes S3a; once it is live: node scripts/hostsS3aMigrate.js --retire-setting']);
      const chk2 = cli([], vettedUrl(TWIN.config));
      expect([chk2.code, chk2.lastLine]).toEqual([0, 'GO — CHECK passed, hosts matches the setting; nothing left for --apply. After hosts-routes S3a is live: node scripts/hostsS3aMigrate.js --retire-setting']);
      const ret = cli(['--retire-setting'], vettedUrl(TWIN.config));
      expect(ret.out).toMatch(/live code: \(test database\) this checkout does not read the setting/);
      expect([ret.code, ret.lastLine]).toEqual([0, 'GO — the landing_hosts setting is retired; hosts is the only source (4lsg.com, www.4lsg.com).']);
      for (const r of [chk, app, chk2, ret]) expect(r.out.match(/^(GO|NO-GO) — /gm)).toHaveLength(1);
    });

    test('a refusal ends on one NO-GO line and exit 1; an unknown flag is refused, not read as CHECK', async () => {
      const both = cli(['--apply', '--retire-setting'], vettedUrl(TWIN.config));
      expect([both.code, both.lastLine]).toEqual([1, 'NO-GO — stopped. A ✓ above is what landed; rerun to resume.']);
      expect(both.out).toMatch(/two stages — run one at a time/);
      const typo = cli(['--aply'], vettedUrl(TWIN.config));
      expect(typo.code).toBe(1);
      expect(typo.out).toMatch(/unknown argument --aply/);
      expect(await hasHosts()).toBe(false);
    });
  });

  // hosts-routes S3c — scripts/hostsS3cComments.js rewrites the three column
  // comments S3c made false. Here (same database, same file) because two twin
  // files on one database would run side by side.
  describe('the S3c comment script', () => {
    const comments = require('../scripts/hostsS3cComments');
    const crun = async (opts = {}) => {
      const log = [];
      let err = null;
      try { await comments.run(conn, { log: (x) => log.push(x), ...opts }); } catch (e) { err = e; }
      return { log: log.join('\n'), err };
    };
    const cols = async () => (await conn.query(
      "SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra, ORDINAL_POSITION AS pos, COLUMN_COMMENT AS comment FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' ORDER BY ORDINAL_POSITION"))[0];
    const keys = async () => (await conn.query(
      "SELECT INDEX_NAME AS n, NON_UNIQUE AS nu, SEQ_IN_INDEX AS q, COLUMN_NAME AS c FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' ORDER BY INDEX_NAME, SEQ_IN_INDEX"))[0];
    const noComment = (rows) => rows.map(({ comment, ...rest }) => rest);
    const NAMES = comments.TARGETS.map((t) => t[0]);
    beforeEach(async () => { await run({ apply: true }); });       // the table as S3a's --apply leaves it

    test('the old comments it expects are the ones S3a\'s CREATE wrote', async () => {
      expect(NAMES).toEqual(['is_primary', 'redirect_to_primary', 'brand_id']);
      const live = new Map((await cols()).map((c) => [c.name, c.comment]));
      for (const [name, , , oldComment, newComment] of comments.TARGETS) {
        expect([name, live.get(name)]).toEqual([name, oldComment]);
        expect(newComment).not.toBe(oldComment);
        expect(newComment.length).toBeLessThanOrEqual(1024);       // MySQL's limit for a column comment
      }
    });

    test('CHECK writes nothing and names the three', async () => {
      const before = await cols();
      const r = await crun();
      expect(r.err).toBeNull();
      expect(r.log).toMatch(/comments to rewrite — is_primary, redirect_to_primary, brand_id/);
      expect(r.log).toMatch(/GO — CHECK passed, nothing written\./);
      expect(await cols()).toEqual(before);
    });

    test('--apply rewrites exactly those three comments: every shape, position, key and row is as before', async () => {
      const [before, keysBefore, rowsBefore] = [await cols(), await keys(), await hosts()];
      const r = await crun({ apply: true });
      expect(r.err).toBeNull();
      expect(r.log).toMatch(/GO — the comments of is_primary, redirect_to_primary, brand_id now describe S3c/);
      const after = await cols();
      expect(noComment(after)).toEqual(noComment(before));
      expect(await keys()).toEqual(keysBefore);
      expect(await hosts()).toEqual(rowsBefore);
      const want = new Map(comments.TARGETS.map((t) => [t[0], t[4]]));
      for (const c of after) {
        const was = before.find((b) => b.name === c.name).comment;
        expect([c.name, c.comment]).toEqual([c.name, want.has(c.name) ? want.get(c.name) : was]);
      }
      // and the reader still reads it
      publicHosts._test({ db: conn, resetCache: true });
      await publicHosts.prime();
      expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com']);
      publicHosts._test({ db: null, resetCache: true });
    });

    test('a second run has nothing to do; a run after one column was done finishes the rest', async () => {
      const [name, ddl, , , newComment] = comments.TARGETS[1];
      await conn.query(`ALTER TABLE hosts MODIFY COLUMN \`${name}\` ${ddl} COMMENT ?`, [newComment]);
      const part = await crun();
      expect(part.log).toMatch(/comments to rewrite — is_primary, brand_id$/m);
      expect((await crun({ apply: true })).err).toBeNull();
      const again = await crun({ apply: true });
      expect(again.err).toBeNull();
      expect(again.log).toMatch(/comments to rewrite — none/);
      expect(again.log).toMatch(/GO — the three comments of hosts already describe S3c; nothing to do\./);
    });

    test('a comment that is neither the old nor the new one is refused, nothing rewritten — CHECK and --apply', async () => {
      await conn.query("ALTER TABLE hosts MODIFY COLUMN `brand_id` int unsigned DEFAULT NULL COMMENT 'someone edited this by hand'");
      const before = await cols();
      for (const apply of [false, true]) {
        const r = await crun({ apply });
        expect(r.err && r.err.message).toMatch(/hosts\.brand_id has a comment that is neither S3a's nor S3c's/);
        expect(r.log).not.toMatch(/GO —/);
        expect(await cols()).toEqual(before);
      }
    });

    test('a column of another shape is refused, nothing rewritten', async () => {
      await conn.query(`ALTER TABLE hosts MODIFY COLUMN \`is_primary\` tinyint(1) NOT NULL DEFAULT '1' COMMENT ?`, [comments.TARGETS[0][3]]);
      const before = await cols();
      const r = await crun({ apply: true });
      expect(r.err && r.err.message).toMatch(/hosts\.is_primary is tinyint\(1\)\|NO\|1, expected tinyint\(1\)\|NO\|0/);
      expect(await cols()).toEqual(before);
    });

    test('the new comments are the ones the migration record carries, word for word', () => {
      const record = fs.readFileSync(path.join(__dirname, '..', 'ref', 'migrations', '2026-12-08_hosts_s3c_comments.sql'), 'utf8');
      for (const [name, ddl, , , newComment] of comments.TARGETS) {
        const stmt = 'ALTER TABLE `hosts` MODIFY COLUMN `' + name + '` ' + ddl + "\n  COMMENT '" + newComment.replace(/'/g, "''") + "';";
        expect([name, record.includes(stmt)]).toEqual([name, true]);
      }
      expect(comments.TARGETS[2][4]).not.toMatch(/NOT READ/);
    });

    test('an ALTER that changed more than the comment is caught by the script itself', async () => {
      const t = comments.TARGETS[0];
      const ddl = t[1];
      t[1] = "tinyint(1) NOT NULL DEFAULT '1'";
      try {
        const r = await crun({ apply: true });
        expect(r.err && r.err.message).toMatch(/hosts changed shape at is_primary/);
        expect(r.log).not.toMatch(/GO —/);
      } finally { t[1] = ddl; }
    });

    test('no hosts table: refused', async () => {
      await conn.query('DROP TABLE hosts');
      const r = await crun({ apply: true });
      expect(r.err && r.err.message).toMatch(/no hosts table here/);
    });

    test('its test override cannot name production either', () => {
      for (const url of ['mysql://root@127.0.0.1:3306/yc_hosts_test', 'mysql://root@127.0.0.1/yc_hosts_test', 'mysql://root@127.0.0.1:3379/yc_hosts', 'mysql://root@db.example.com:3379/yc_hosts_test', 'nope']) {
        expect(() => comments.assertTestUrl(url)).toThrow(/HOSTS_S3C_TEST_DB_URL must name a local \*_test database on a port other than 3306/);
      }
      expect(comments.assertTestUrl('mysql://root@127.0.0.1:3379/yc_hosts_test').port).toBe('3379');
    });
  });

  // hosts-routes S4a — scripts/hostsS4aComments.js rewrites the one column
  // comment S4a made false (hosts.role: the app rows are read now). Same
  // database, same file, for the same reason as the S3c block above.
  describe('the S4a comment script (hosts.role)', () => {
    const s4a = require('../scripts/hostsS4aComments');
    const S4A_SCRIPT = path.join(ROOT, 'scripts', 'hostsS4aComments.js');
    const [NAME, DDL, SHORT, OLD, NEW] = s4a.TARGETS[0];
    const crun = async (opts = {}) => {
      const log = [];
      let err = null;
      try { await s4a.run(conn, { log: (x) => log.push(x), ...opts }); } catch (e) { err = e; }
      return { log: log.join('\n'), err };
    };
    const cols = async () => (await conn.query(
      "SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra, ORDINAL_POSITION AS pos, CHARACTER_SET_NAME AS cs, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' ORDER BY ORDINAL_POSITION"))[0];
    const keys = async () => (await conn.query(
      "SELECT INDEX_NAME AS n, NON_UNIQUE AS nu, SEQ_IN_INDEX AS q, COLUMN_NAME AS c FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' ORDER BY INDEX_NAME, SEQ_IN_INDEX"))[0];
    const noComment = (rows) => rows.map(({ comment, ...rest }) => rest);
    const s4aCli = (args) => {
      const r = spawnSync(process.execPath, [S4A_SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 20000, env: { ...process.env, HOSTS_S4A_TEST_DB_URL: vettedUrl(TWIN.config) } });
      return { code: r.status, out: String(r.stdout || ''), lastLine: String(r.stdout || '').trim().split('\n').pop() };
    };
    beforeEach(async () => { await run({ apply: true }); });       // the table as S3a's --apply leaves it

    test('one target, role; the old comment it expects is the one S3a\'s CREATE wrote and the one ref/database.sql carries', async () => {
      expect(s4a.TARGETS).toHaveLength(1);
      expect([NAME, SHORT]).toEqual(['role', 'varchar(16)|NO|public']);
      const live = (await cols()).find((c) => c.name === 'role');
      expect(live.comment).toBe(OLD);
      expect(OLD).toMatch(/Only public rows are read today \(lib\/publicHosts\.js\)$/);
      expect(NEW).not.toMatch(/Only public rows/);
      expect(NEW).toMatch(/appHosts\(\)/);
      expect(NEW.startsWith(OLD.slice(0, OLD.indexOf(' Only public rows')))).toBe(true);     // the first two sentences stand
      expect(NEW.length).toBeLessThanOrEqual(1024);
      // the dump: the column as production has it — the definition the MODIFY restates (the dump names the
      // character set once a MODIFY has stated it), and the comment of whichever script ran there last:
      // S3a's, this one's, or the S4d one that follows it (scripts/hostsS4dPortalRoleComment.js)
      const line = tableDdl('hosts').split('\n').find((l) => l.trim().startsWith('`role` '));
      const m = /^\s*`role` varchar\(16\) (?:CHARACTER SET utf8mb4 )?COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'public' COMMENT '(.*)',$/.exec(line);
      expect(m).not.toBeNull();
      expect([OLD, NEW, require('../scripts/hostsS4dPortalRoleComment').TARGETS[0][4]]).toContain(m[1].replace(/''/g, "'"));
      expect(DDL).toBe("varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'public'");
      expect([live.type, live.nullable, live.dflt, live.cs, live.collation]).toEqual(['varchar(16)', 'NO', 'public', 'utf8mb4', 'utf8mb4_general_ci']);
    });

    test('CHECK writes nothing and names the column', async () => {
      const before = await cols();
      const r = await crun();
      expect(r.err).toBeNull();
      expect(r.log).toMatch(/comments to rewrite — role$/m);
      expect(r.log).toMatch(/GO — CHECK passed, nothing written\. --apply rewrites the comment of role \(no other change\)\. Next: node scripts\/hostsS4aComments\.js --apply$/);
      expect(await cols()).toEqual(before);
    });

    test('--apply rewrites exactly that comment: every shape, collation, position, key and row is as before', async () => {
      await conn.query("INSERT INTO hosts (hostname, role, is_primary) VALUES ('app.4lsg.com', 'app', 1)");
      const [before, keysBefore, rowsBefore] = [await cols(), await keys(), await hosts()];
      const r = await crun({ apply: true });
      expect(r.err).toBeNull();
      expect(r.log).toMatch(/GO — the comment of role now describes S4a; nothing else changed\.$/);
      const after = await cols();
      expect(noComment(after)).toEqual(noComment(before));
      expect(await keys()).toEqual(keysBefore);
      expect(await hosts()).toEqual(rowsBefore);
      for (const c of after) {
        const was = before.find((b) => b.name === c.name).comment;
        expect([c.name, c.comment]).toEqual([c.name, c.name === 'role' ? NEW : was]);
      }
      // the default still applies, and the reader reads both roles
      await conn.query("INSERT INTO hosts (hostname) VALUES ('dflt.4lsg.com')");
      expect((await hosts()).find((h) => h.hostname === 'dflt.4lsg.com').role).toBe('public');
      publicHosts._test({ db: conn, resetCache: true });
      try {
        await publicHosts.prime();
        expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com', 'dflt.4lsg.com']);
        expect(publicHosts.appHosts()).toEqual(['app.4lsg.com']);
      } finally { publicHosts._test({ db: null, resetCache: true }); }
    });

    test('a second run has nothing to do — CHECK and --apply', async () => {
      expect((await crun({ apply: true })).err).toBeNull();
      const before = await cols();
      for (const apply of [false, true]) {
        const again = await crun({ apply });
        expect(again.err).toBeNull();
        expect(again.log).toMatch(/comments to rewrite — none/);
        expect(again.log).toMatch(/GO — the comment of hosts\.role already describes S4a; nothing to do\.$/);
      }
      expect(await cols()).toEqual(before);
    });

    test('it runs after the S3c script and before it alike: each leaves the other\'s columns alone', async () => {
      const s3c = require('../scripts/hostsS3cComments');
      expect((await crun({ apply: true })).err).toBeNull();
      await s3c.run(conn, { apply: true, log: () => {} });
      const live = new Map((await cols()).map((c) => [c.name, c.comment]));
      expect(live.get('role')).toBe(NEW);
      for (const t of s3c.TARGETS) expect([t[0], live.get(t[0])]).toEqual([t[0], t[4]]);
      expect((await crun({ apply: true })).log).toMatch(/comments to rewrite — none/);
    });

    test('a comment that is neither the old nor the new one is refused, nothing rewritten — CHECK and --apply', async () => {
      await conn.query(`ALTER TABLE hosts MODIFY COLUMN \`role\` ${DDL} COMMENT 'someone edited this by hand'`);
      const before = await cols();
      for (const apply of [false, true]) {
        const r = await crun({ apply });
        expect(r.err && r.err.message).toMatch(/hosts\.role has a comment that is neither S3a's nor S4a's/);
        expect(r.log).not.toMatch(/GO —/);
        expect(await cols()).toEqual(before);
      }
    });

    test('a column of another shape is refused, nothing rewritten', async () => {
      await conn.query("ALTER TABLE hosts MODIFY COLUMN `role` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'app' COMMENT ?", [OLD]);
      const before = await cols();
      const r = await crun({ apply: true });
      expect(r.err && r.err.message).toMatch(/hosts\.role is varchar\(16\)\|NO\|app, expected varchar\(16\)\|NO\|public/);
      expect(await cols()).toEqual(before);
    });

    test('the new comment is the one the migration record carries, word for word', () => {
      const record = fs.readFileSync(path.join(ROOT, 'ref', 'migrations', '2026-12-08_hosts_s4a_comments.sql'), 'utf8');
      const stmt = 'ALTER TABLE `hosts` MODIFY COLUMN `role` ' + DDL + "\n  COMMENT '" + NEW.replace(/'/g, "''") + "';";
      expect(record.includes(stmt)).toBe(true);
      expect(record.match(/^ALTER TABLE/gm)).toHaveLength(1);
    });

    test.each([
      ['the default', "varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'app'"],
      ['the collation', "varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL DEFAULT 'public'"],
      ['the length', "varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'public'"],
      ['the nullability', "varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT 'public'"],
    ])('an ALTER that changed more than the comment (%s) is caught by the script itself', async (_what, bad) => {
      const t = s4a.TARGETS[0];
      t[1] = bad;
      try {
        const r = await crun({ apply: true });
        expect(r.err && r.err.message).toMatch(/hosts changed shape at role/);
        expect(r.log).not.toMatch(/GO —/);
      } finally { t[1] = DDL; }
    });

    test('no hosts table: refused', async () => {
      await conn.query('DROP TABLE hosts');
      const r = await crun({ apply: true });
      expect(r.err && r.err.message).toMatch(/no hosts table here/);
    });

    test('as Fred runs it: CHECK, --apply, CHECK each end on ONE GO line; an unknown flag is refused, not read as CHECK', async () => {
      const chk = s4aCli([]);
      expect([chk.code, chk.lastLine]).toEqual([0, 'GO — CHECK passed, nothing written. --apply rewrites the comment of role (no other change). Next: node scripts/hostsS4aComments.js --apply']);
      expect((await cols()).find((c) => c.name === 'role').comment).toBe(OLD);
      const typo = s4aCli(['--aply']);
      expect([typo.code, typo.lastLine]).toEqual([1, 'NO-GO — stopped. A ✓ above is what landed; rerun to resume.']);
      expect(typo.out).toMatch(/unknown argument --aply/);
      expect((await cols()).find((c) => c.name === 'role').comment).toBe(OLD);
      const app = s4aCli(['--apply']);
      expect([app.code, app.lastLine]).toEqual([0, 'GO — the comment of role now describes S4a; nothing else changed.']);
      expect((await cols()).find((c) => c.name === 'role').comment).toBe(NEW);
      const chk2 = s4aCli([]);
      expect([chk2.code, chk2.lastLine]).toEqual([0, 'GO — the comment of hosts.role already describes S4a; nothing to do.']);
      for (const r of [chk, typo, app, chk2]) expect(r.out.match(/^(GO|NO-GO) — /gm)).toHaveLength(1);
    });

    test('its test override cannot name production', () => {
      for (const url of ['mysql://root@127.0.0.1:3306/yc_hosts_test', 'mysql://root@127.0.0.1/yc_hosts_test', 'mysql://root@127.0.0.1:3379/yc_hosts', 'mysql://root@db.example.com:3379/yc_hosts_test', 'nope']) {
        expect(() => s4a.assertTestUrl(url)).toThrow(/HOSTS_S4A_TEST_DB_URL must name a local \*_test database on a port other than 3306/);
      }
      expect(s4a.assertTestUrl('mysql://root@127.0.0.1:3379/yc_hosts_test').port).toBe('3379');
      const src = fs.readFileSync(S4A_SCRIPT, 'utf8');
      expect(src).toMatch(/SET SESSION lock_wait_timeout = 5/);
      expect(src).toMatch(/if \(testUrl\) \{\n\s+assertTestUrl\(testUrl\);/);
    });
  });
});
