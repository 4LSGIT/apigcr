// tests/hostsS5eAdoptedAt.mysql.test.js
//
/**
 * Hosts-routes S5e — scripts/hostsS5eAdoptedAt.js on the REAL engine: the
 * column `hosts`.`cf_adopted_at`, the mark of a host the app already served
 * that was attached as a client hostname (scripts/frontDoor.js
 * `hostname add --adopt`); and lib/publicHosts.js reading the migrated table.
 *
 * Gated: YC_TEST_MYSQL_URL_HOSTSS5E=mysql://root@127.0.0.1:<port>/yc_hostss5e_test
 * (a local scratch MySQL 8.4 — never 3306, which is production on a dev
 * machine, and never the shared YC_TEST_MYSQL_URL, the front-door twin's
 * database or the S5b twin's: this twin drops and rebuilds `hosts`). It runs
 * only in a database named exactly yc_hostss5e_test; any other URL skips the
 * suite. `hosts` is built from ref/database.sql (keys and AUTO_INCREMENT
 * included); the column is then dropped when the dump carries it, so the
 * twin starts from the same place whichever state the dump holds today.
 *
 * What a mock cannot show, and this does:
 *   · the ADD COLUMN is INSTANT (no table rebuild — the engine's own row
 *     version counter moves), lands last, NULL in every row, and changes
 *     nothing else the engine stores — every other column's type, character
 *     set, collation, default, nullability, position and comment, the keys,
 *     the rows;
 *   · CHECK writes nothing; a rerun has nothing to do; a column of that name
 *     with another shape, place or comment is refused untouched; a table
 *     without S5b's column is refused;
 *   · the column holds what `UTC_TIMESTAMP()` writes and reads back a Date;
 *   · the app's reader loads an adopted row as it loads any active row.
 * The pure halves (the texts, the record, the URL refusals) run ungated.
 *
 * Mutation-checked (S5e fixes report).
 *
 * Run:  YC_TEST_MYSQL_URL_HOSTSS5E=… npx jest tests/hostsS5eAdoptedAt.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const mysql = require('mysql2/promise');
const s5e = require('../scripts/hostsS5eAdoptedAt');
const publicHosts = require('../lib/publicHosts');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'hostsS5eAdoptedAt.js');
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const OWN_DB = 'yc_hostss5e_test';
const { COLUMN, NEEDS } = s5e;
const CMD = 'node scripts/hostsS5eAdoptedAt.js';
const NOGO = 'NO-GO — stopped. A ✓ above is what landed; rerun to resume.';

/** This twin DROPS `hosts`: only ever in its own database — local, not port 3306, named exactly OWN_DB. */
function ownDatabase(raw) {
  let url;
  try { url = new URL(raw); } catch (_) { return null; }
  if (url.pathname !== '/' + OWN_DB || !['127.0.0.1', 'localhost'].includes(url.hostname) || Number(url.port || 3306) === 3306) return null;
  return url;
}
const URL_ = process.env.YC_TEST_MYSQL_URL_HOSTSS5E;
const suite = URL_ && ownDatabase(URL_) ? describe : describe.skip;

function tableDdl(name) {
  const lines = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8').split('\n');
  const i = lines.findIndex((l) => l.startsWith('CREATE TABLE `' + name + '`'));
  if (i < 0) throw new Error(name + ' missing from ref/database.sql');
  const out = [];
  for (let j = i; j < lines.length; j++) { out.push(lines[j]); if (/^\) ENGINE=.*;$/.test(lines[j])) break; }
  return out.join('\n').replace(/;$/, '');
}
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

describe('the texts', () => {
  test('the column: datetime, NULL by default; the comment says UTC, when it is set, what it forbids, who clears it and who reads it', () => {
    expect(COLUMN.name).toBe('cf_adopted_at');
    expect(COLUMN.ddl).toBe('datetime DEFAULT NULL');
    expect(COLUMN.short).toBe('datetime|YES|NULL');
    expect(NEEDS).toBe('cf_custom_hostname_id');
    expect(COLUMN.comment).toMatch(/^UTC\. Set when a host the app already served \(an active row\) was attached as a client hostname/);
    expect(COLUMN.comment).toMatch(/While set, that script never switches the row off: hostname remove refuses it\./);
    expect(COLUMN.comment).toMatch(/Cleared, with the id, by hostname release\. NULL = not adopted\./);
    expect(COLUMN.comment).toMatch(/the app does not read it$/);
    expect(COLUMN.comment.length).toBeLessThanOrEqual(1024);          // a column comment's limit
  });

  test('the dump carries S5b\'s column; this column, when it is there, is the script\'s', () => {
    const ddl = tableDdl('hosts').split('\n');
    expect(ddl.some((l) => l.trim().startsWith('`' + NEEDS + '` '))).toBe(true);
    const col = ddl.find((l) => l.trim().startsWith('`cf_adopted_at` '));
    // the script's comment, or the one scripts/hostsS12AdoptedAtComment.js rewrites it to (the dump follows the live schema)
    const later = require('../scripts/hostsS12AdoptedAtComment').TARGETS[0];
    expect(later.old).toBe(COLUMN.comment);
    if (col) expect([COLUMN.comment, later.now].map((c) => '`cf_adopted_at` ' + COLUMN.ddl + " COMMENT '" + c.replace(/'/g, "''") + "'")).toContain(col.trim().replace(/,$/, ''));
  });

  test('the migration record carries the statement, word for word, and no other', () => {
    const record = fs.readFileSync(path.join(ROOT, 'ref', 'migrations', '2026-12-16_hosts_s5e_adopted_at.sql'), 'utf8');
    const add = 'ALTER TABLE `hosts` ADD COLUMN `cf_adopted_at` ' + COLUMN.ddl + "\n  COMMENT '" + COLUMN.comment.replace(/'/g, "''") + "', ALGORITHM=INSTANT;";
    expect(record.includes(add)).toBe(true);
    expect(record.match(/^ALTER TABLE/gm)).toHaveLength(1);
    const src = fs.readFileSync(SCRIPT, 'utf8');
    const alters = src.match(/await conn\.query\(`ALTER TABLE[^\n]*/g);
    expect(alters).toHaveLength(1);
    expect(alters[0]).toMatch(/ADD COLUMN \\`\$\{COLUMN\.name\}\\` \$\{COLUMN\.ddl\} COMMENT \?, ALGORITHM=INSTANT`, \[/);
  });

  test('the app does not need the column: its one reader of hosts selects named columns, and not this one', () => {
    expect(publicHosts.SELECT_SQL).toMatch(/^\s*SELECT (?!\*)/);
    expect(publicHosts.SELECT_SQL).not.toMatch(/\*/);
    expect(publicHosts.SELECT_SQL).not.toMatch(/cf_adopted_at|cf_custom_hostname_id/);
  });

  test('the script sets a short lock wait and checks the test URL before it connects', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    expect(src).toMatch(/SET SESSION lock_wait_timeout = 5/);
    expect(src).toMatch(/if \(testUrl\) \{\n\s+assertTestUrl\(testUrl\);\n\s+conn = /);
    expect(src).toMatch(/const testUrl = process\.env\.HOSTS_S5E_TEST_DB_URL;/);
  });
});

describe('the test-database override cannot name production', () => {
  test.each([
    'mysql://root@127.0.0.1:3306/yc_hostss5e_test', 'mysql://root@127.0.0.1/yc_hostss5e_test', 'mysql://root@127.0.0.1:3379/yc_hostss5e',
    'mysql://root@127.0.0.1:3379/yc_test_hostss5e', 'mysql://root@db.example.com:3379/yc_hostss5e_test', 'nope',
  ])('%s is refused', (url) => {
    expect(() => s5e.assertTestUrl(url)).toThrow(/HOSTS_S5E_TEST_DB_URL must name a local \*_test database on a port other than 3306 \(3306 is production here\)/);
  });
  test('a local *_test database on another port is accepted', () => {
    expect(s5e.assertTestUrl('mysql://root@127.0.0.1:3379/yc_hostss5e_test').port).toBe('3379');
  });
  test('the CLI refuses a production-shaped URL before any connection, on one NO-GO line', () => {
    const r = spawnSync(process.execPath, [SCRIPT, '--apply'], { cwd: ROOT, encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH, HOME: process.env.HOME, HOSTS_S5E_TEST_DB_URL: 'mysql://nobody_zz@db.invalid:3379/nonexistent_zz' } });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/HOSTS_S5E_TEST_DB_URL must name a local \*_test database on a port other than 3306/);
    expect(r.stdout.trim().split('\n').pop()).toBe(NOGO);
  });
  test('the twin itself runs only in its own database', () => {
    for (const url of ['mysql://root@127.0.0.1:3379/yc_hosts_test', 'mysql://root@127.0.0.1:3379/yc_frontdoor_test', 'mysql://root@127.0.0.1:3379/yc_hostss5b_test', 'mysql://root@127.0.0.1:3379/yc_hostss5e_test2',
      'mysql://root@127.0.0.1:3306/yc_hostss5e_test', 'mysql://root@127.0.0.1/yc_hostss5e_test', 'mysql://root@db.example.com:3379/yc_hostss5e_test', 'nope']) {
      expect([url, ownDatabase(url)]).toEqual([url, null]);
    }
    expect(ownDatabase('mysql://root@127.0.0.1:3379/yc_hostss5e_test').pathname).toBe('/yc_hostss5e_test');
  });
});

suite('hosts on the real engine', () => {
  jest.setTimeout(30000);
  let conn;
  const crun = async (opts = {}) => {
    const log = [];
    let err = null;
    let res = null;
    try { res = await s5e.run(conn, { log: (x) => log.push(x), ...opts }); } catch (e) { err = e; }
    return { log: log.join('\n'), err, res };
  };
  const cols = async () => (await conn.query(
    "SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra, ORDINAL_POSITION AS pos, CHARACTER_SET_NAME AS cs, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' ORDER BY ORDINAL_POSITION"))[0];
  const keys = async () => (await conn.query(
    "SELECT INDEX_NAME AS n, NON_UNIQUE AS nu, SEQ_IN_INDEX AS q, COLUMN_NAME AS c FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' ORDER BY INDEX_NAME, SEQ_IN_INDEX"))[0];
  const hosts = async () => (await conn.query('SELECT id, hostname, role, is_primary, redirect_to_primary, brand_id, status, created_at, updated_at, cf_custom_hostname_id FROM hosts ORDER BY id'))[0];
  const rowVersions = async () => Number((await conn.query("SELECT TOTAL_ROW_VERSIONS AS v FROM information_schema.INNODB_TABLES WHERE NAME = CONCAT(DATABASE(), '/hosts')"))[0][0].v);
  const col = async (name) => (await cols()).find((c) => c.name === name) || null;
  const cli = (args) => {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH, HOME: process.env.HOME, HOSTS_S5E_TEST_DB_URL: URL_ } });
    return { code: r.status, out: String(r.stdout || ''), lastLine: String(r.stdout || '').trim().split('\n').pop() };
  };
  const addColumnByHand = (ddl = COLUMN.ddl, comment = COLUMN.comment, where = '') => conn.query(`ALTER TABLE hosts ADD COLUMN \`${COLUMN.name}\` ${ddl} COMMENT ? ${where}`, [comment]);

  beforeAll(async () => {
    const url = ownDatabase(URL_);
    if (!url) throw new Error(`this twin drops hosts: it runs only in a local database named ${OWN_DB}, on a port other than 3306`);
    const admin = await mysql.createConnection({ host: url.hostname, port: Number(url.port), user: decodeURIComponent(url.username), password: decodeURIComponent(url.password) });
    await admin.query('CREATE DATABASE IF NOT EXISTS `' + OWN_DB + '` CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');
    await admin.end();
    conn = await mysql.createConnection({ uri: URL_, timezone: 'Z' });
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
  });
  afterAll(async () => {
    publicHosts._test({ db: null, resetCache: true });
    if (!conn) return;
    await conn.query('DROP TABLE IF EXISTS `hosts`');
    await conn.end();
  });
  beforeEach(async () => {
    await conn.query('DROP TABLE IF EXISTS `hosts`');
    await conn.query(tableDdl('hosts'));
    for (const a of tableAlters('hosts', 2)) await conn.query(a);          // keys, AUTO_INCREMENT
    // the table as it stands BEFORE S5e, whatever the dump of the day holds
    if (await col(COLUMN.name)) await conn.query(`ALTER TABLE hosts DROP COLUMN \`${COLUMN.name}\``);
    await conn.query("INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary, brand_id, cf_custom_hostname_id) VALUES ('firm-site.test', 'public', 1, 0, NULL, NULL), ('www.firm-site.test', 'public', 0, 1, NULL, NULL), ('app.firm-site.test', 'app', 1, 0, NULL, NULL), ('book.client-firm.test', 'public', 1, 0, 7, '0a1b2c3d-0000-4000-8000-00000000abcd')");
  });

  test('the table starts as production has it: S5b\'s column last, no cf_adopted_at', async () => {
    expect(await col(COLUMN.name)).toBeNull();
    const all = await cols();
    expect(all[all.length - 1].name).toBe(NEEDS);
  });

  test('CHECK writes nothing and names the step', async () => {
    const before = await cols();
    const r = await crun();
    expect(r.err).toBeNull();
    expect(r.res).toEqual({ ok: true, changed: false });
    expect(r.log).toMatch(/^hosts: 4 row\(s\); to do — add the column cf_adopted_at$/m);
    expect(r.log).toMatch(new RegExp(`GO — CHECK passed, nothing written\\. --apply will add the column cf_adopted_at \\(no other change\\)\\. Next: ${CMD} --apply$`));
    expect(await cols()).toEqual(before);
  });

  test('--apply adds the column last, NULL in every row, INSTANT — and every other column, key and row is as before', async () => {
    const [before, keysBefore, rowsBefore, versions] = [await cols(), await keys(), await hosts(), await rowVersions()];
    const r = await crun({ apply: true });
    expect(r.err).toBeNull();
    expect(r.res).toEqual({ ok: true, changed: true });
    expect(r.log).toMatch(/ {2}✓ cf_adopted_at \(every row NULL\)$/m);
    expect(r.log).toMatch(/GO — done: add the column cf_adopted_at; nothing else changed\. Next: node scripts\/frontDoor\.js platform$/);
    const after = await cols();
    expect(after).toHaveLength(before.length + 1);
    expect(after[after.length - 1]).toEqual({ name: COLUMN.name, type: 'datetime', nullable: 'YES', dflt: null, extra: '', pos: before.length + 1, cs: null, collation: null, comment: COLUMN.comment });
    for (const b of before) expect(after.find((c) => c.name === b.name)).toEqual(b);
    expect(await keys()).toEqual(keysBefore);
    expect(await hosts()).toEqual(rowsBefore);                             // updated_at too: no row was written
    expect((await conn.query('SELECT COUNT(*) AS n FROM hosts WHERE cf_adopted_at IS NOT NULL'))[0][0].n).toBe(0);
    // INSTANT: the engine added a row version instead of rebuilding the table
    expect(await rowVersions()).toBe(versions + 1);
    // what the rollout script writes there, and what it reads back: UTC_TIMESTAMP(), a Date
    await conn.query("UPDATE hosts SET cf_adopted_at = UTC_TIMESTAMP() WHERE hostname = 'firm-site.test'");
    const [[row]] = await conn.query("SELECT cf_adopted_at AS at FROM hosts WHERE hostname = 'firm-site.test'");
    expect(row.at).toBeInstanceOf(Date);
    expect(Math.abs(row.at.getTime() - Date.now())).toBeLessThan(60_000);
    await conn.query("INSERT INTO hosts (hostname) VALUES ('dflt.firm-site.test')");
    expect((await conn.query("SELECT status, role, cf_adopted_at AS at FROM hosts WHERE hostname = 'dflt.firm-site.test'"))[0][0]).toEqual({ status: 'active', role: 'public', at: null });
  });

  test('a second run has nothing to do — CHECK and --apply', async () => {
    expect((await crun({ apply: true })).err).toBeNull();
    const before = await cols();
    for (const apply of [false, true]) {
      const again = await crun({ apply });
      expect(again.err).toBeNull();
      expect(again.res).toEqual({ ok: true, changed: false });
      expect(again.log).toMatch(/to do — nothing/);
      expect(again.log).toMatch(/GO — hosts has cf_adopted_at; nothing to do\.$/);
    }
    expect(await cols()).toEqual(before);
  });

  test.each([
    ['another type', 'timestamp NULL DEFAULT NULL', COLUMN.comment, '', /exists as timestamp\|YES\|NULL, expected datetime\|YES\|NULL/],
    ['NOT NULL', "datetime NOT NULL DEFAULT '2026-01-01 00:00:00'", COLUMN.comment, '', /exists as datetime\|NO\|/],
    ['another place', COLUMN.ddl, COLUMN.comment, 'AFTER `hostname`', /exists but is not the last column/],
    ['another comment', COLUMN.ddl, 'somebody else\'s column', '', /exists with another comment than this script writes/],
  ])('a column of that name with %s is refused untouched — CHECK and --apply', async (_n, ddl, comment, where, re) => {
    await addColumnByHand(ddl, comment, where);
    const before = await cols();
    for (const apply of [false, true]) {
      const r = await crun({ apply });
      expect(r.err && r.err.message).toMatch(re);
      expect(r.log).not.toMatch(/GO —/);
      expect(await cols()).toEqual(before);
    }
  });

  test('a table without S5b\'s column is refused, naming that migration — CHECK and --apply — and nothing is added', async () => {
    await conn.query(`ALTER TABLE hosts DROP COLUMN \`${NEEDS}\``);
    const before = await cols();
    for (const apply of [false, true]) {
      const r = await crun({ apply });
      expect(r.err && r.err.message).toMatch(/hosts has no cf_custom_hostname_id column — hosts-routes S5b has not run here: node scripts\/hostsS5bCustomHostname\.js --apply first/);
      expect(r.log).not.toMatch(/GO —|✓/);
      expect(await cols()).toEqual(before);
    }
  });

  test('an ADD that is not the column the script describes is caught by the script itself', async () => {
    const good = COLUMN.ddl;
    COLUMN.ddl = 'timestamp NULL DEFAULT NULL';
    try {
      const r = await crun({ apply: true });
      expect(r.err && r.err.message).toMatch(/exists as timestamp\|YES\|NULL/);
      expect(r.log).not.toMatch(/GO —|✓/);
    } finally { COLUMN.ddl = good; }
  });

  test('an ADD that would rebuild the table is refused by the engine: ALGORITHM=INSTANT', async () => {
    const good = COLUMN.ddl;
    COLUMN.ddl = 'int NOT NULL AUTO_INCREMENT UNIQUE';
    const before = await cols();
    try {
      const r = await crun({ apply: true });
      expect(r.err).not.toBeNull();
      expect(r.log).not.toMatch(/GO —|✓/);
      expect(await cols()).toEqual(before);
    } finally { COLUMN.ddl = good; }
  });

  test('no hosts table: refused', async () => {
    await conn.query('DROP TABLE hosts');
    const r = await crun({ apply: true });
    expect(r.err && r.err.message).toMatch(/no hosts table here/);
  });

  test('as Fred runs it: CHECK, --apply, CHECK each end on ONE GO line; an unknown flag is refused, not read as CHECK', async () => {
    const chk = cli([]);
    expect([chk.code, chk.lastLine]).toEqual([0, `GO — CHECK passed, nothing written. --apply will add the column cf_adopted_at (no other change). Next: ${CMD} --apply`]);
    expect(await col(COLUMN.name)).toBeNull();
    const typo = cli(['--aply']);
    expect([typo.code, typo.lastLine]).toEqual([1, NOGO]);
    expect(typo.out).toMatch(/unknown argument --aply/);
    expect(await col(COLUMN.name)).toBeNull();
    const app = cli(['--apply']);
    expect([app.code, app.lastLine]).toEqual([0, 'GO — done: add the column cf_adopted_at; nothing else changed. Next: node scripts/frontDoor.js platform']);
    expect((await col(COLUMN.name)).comment).toBe(COLUMN.comment);
    const chk2 = cli([]);
    expect([chk2.code, chk2.lastLine]).toEqual([0, 'GO — hosts has cf_adopted_at; nothing to do.']);
    for (const r of [chk, typo, app, chk2]) expect(r.out.match(/^(GO|NO-GO) — /gm)).toHaveLength(1);
  });

  test('lib/publicHosts.js on the migrated table: an ADOPTED row is the host it was — listed, primary, its owner\'s', async () => {
    publicHosts._test({ db: conn, resetCache: true });
    try {
      await publicHosts.prime();
      const before = { list: publicHosts.list(), primary: publicHosts.primary(), brand: publicHosts.primaryFor(7) };
      expect(before).toEqual({ list: ['firm-site.test', 'www.firm-site.test', 'book.client-firm.test'], primary: 'firm-site.test', brand: 'book.client-firm.test' });
      expect((await crun({ apply: true })).err).toBeNull();
      await conn.query("UPDATE hosts SET cf_custom_hostname_id = '0a1b2c3d-0000-4000-8000-00000000abce', cf_adopted_at = UTC_TIMESTAMP() WHERE hostname = 'firm-site.test'");
      publicHosts._test({ db: conn, resetCache: true });
      await publicHosts.prime();
      expect({ list: publicHosts.list(), primary: publicHosts.primary(), brand: publicHosts.primaryFor(7) }).toEqual(before);
    } finally { publicHosts._test({ db: null, resetCache: true }); }
  });

  // scripts/hostsS12AdoptedAtComment.js: the comment says a portal row too (hosts-s12). Comment only.
  describe('the later comment (scripts/hostsS12AdoptedAtComment.js)', () => {
    const s12 = require('../scripts/hostsS12AdoptedAtComment');
    const T = s12.TARGETS[0];
    const srun = async (opts = {}) => {
      const log = [];
      let err = null;
      let res = null;
      try { res = await s12.run(conn, { say: (x) => log.push(x), ...opts }); } catch (e) { err = e; }
      return { log: log.join('\n'), err, res };
    };
    beforeEach(async () => { expect((await crun({ apply: true })).err).toBeNull(); });

    test('CHECK names the comment and writes nothing', async () => {
      const before = await cols();
      const r = await srun();
      expect(r.err).toBeNull();
      expect(r.res).toEqual({ ok: true, changed: [] });
      expect(r.log).toMatch(/^comments to rewrite: hosts\.cf_adopted_at$/m);
      expect(r.log).toMatch(/GO — CHECK passed, nothing written\./);
      expect(await cols()).toEqual(before);
    });

    test('--apply rewrites that one comment: every other column, key and row is as before; a rerun does nothing', async () => {
      const [before, keysBefore, rowsBefore] = [await cols(), await keys(), await hosts()];
      const r = await srun({ apply: true });
      expect(r.err).toBeNull();
      expect(r.res).toEqual({ ok: true, changed: ['hosts.cf_adopted_at'] });
      const after = await cols();
      expect(after).toEqual(before.map((c) => (c.name === 'cf_adopted_at' ? { ...c, comment: T.now } : c)));
      expect(T.now).not.toBe(T.old);
      expect(T.now).toMatch(/or a portal row/);
      expect(await keys()).toEqual(keysBefore);
      expect(await hosts()).toEqual(rowsBefore);
      const again = await srun({ apply: true });
      expect(again.err).toBeNull();
      expect(again.res).toEqual({ ok: true, changed: [] });
      expect(again.log).toMatch(/already names a portal row; nothing to do\./);
      expect(await cols()).toEqual(after);
    });

    test('a comment that is neither text is refused and left', async () => {
      await conn.query('ALTER TABLE hosts MODIFY COLUMN `cf_adopted_at` datetime DEFAULT NULL COMMENT ?', ['somebody else wrote this']);
      const before = await cols();
      const r = await srun({ apply: true });
      expect(String(r.err && r.err.message)).toMatch(/hosts\.cf_adopted_at has a comment that is neither the old nor the new one/);
      expect(await cols()).toEqual(before);
    });

    test('a column of another shape is refused and left', async () => {
      await conn.query('ALTER TABLE hosts MODIFY COLUMN `cf_adopted_at` timestamp NULL DEFAULT NULL COMMENT ?', [T.old]);
      const before = await cols();
      const r = await srun({ apply: true });
      expect(String(r.err && r.err.message)).toMatch(/hosts\.cf_adopted_at is timestamp\|YES\|NULL\|null, expected datetime\|YES\|NULL\|null/);
      expect(await cols()).toEqual(before);
    });

    test('the column\'s own migration reads the rewritten comment as its own: nothing to do, nothing refused', async () => {
      expect((await srun({ apply: true })).err).toBeNull();
      const before = await cols();
      const r = await crun({ apply: true });
      expect(r.err).toBeNull();
      expect(r.res).toEqual({ ok: true, changed: false });
      expect(await cols()).toEqual(before);
    });
  });
});

describe('scripts/hostsS12AdoptedAtComment.js, without a database', () => {
  const s12 = require('../scripts/hostsS12AdoptedAtComment');
  test('one target, the old text is the one the column was added with, the new one fits a column comment', () => {
    expect(s12.TARGETS).toHaveLength(1);
    const T = s12.TARGETS[0];
    expect([T.table, T.column, T.ddl]).toEqual(['hosts', 'cf_adopted_at', COLUMN.ddl]);
    expect(T.old).toBe(COLUMN.comment);
    expect(T.now.length).toBeLessThanOrEqual(1024);
    expect(T.now).toMatch(/^UTC\. Set when an ACTIVE row — a public host the app already served, or a portal row — was attached as a custom hostname/);
    expect(T.now).toMatch(/the app does not read it$/);
  });
  test('the migration record carries the statement, word for word, and no other', () => {
    const T = s12.TARGETS[0];
    const record = fs.readFileSync(path.join(ROOT, 'ref', 'migrations', '2026-12-31_hosts_s12_adopted_at_comment.sql'), 'utf8');
    expect(record.includes('ALTER TABLE `hosts` MODIFY COLUMN `cf_adopted_at` ' + T.ddl + "\n  COMMENT '" + T.now.replace(/'/g, "''") + "', ALGORITHM=INPLACE, LOCK=NONE;")).toBe(true);
    expect(record.match(/^ALTER TABLE/gm)).toHaveLength(1);
  });
});
