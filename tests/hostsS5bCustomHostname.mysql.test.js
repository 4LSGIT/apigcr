// tests/hostsS5bCustomHostname.mysql.test.js
//
/**
 * Hosts-routes S5b — scripts/hostsS5bCustomHostname.js on the REAL engine:
 * the column `hosts`.`cf_custom_hostname_id` (Cloudflare's id of a client's
 * custom hostname) and the comment of `status`, which gains `pending`; and
 * lib/publicHosts.js reading a table that holds a pending row with its own
 * statement.
 *
 * Gated: YC_TEST_MYSQL_URL_HOSTSS5B=mysql://root@127.0.0.1:<port>/yc_hostss5b_test
 * (a local scratch MySQL 8.4 — never 3306, which is production on a dev
 * machine, and never the shared YC_TEST_MYSQL_URL nor the front-door twin's
 * database: this twin drops and rebuilds `hosts`). It runs only in a database
 * named exactly yc_hostss5b_test; any other URL skips the suite. `hosts` is
 * built from ref/database.sql (keys and AUTO_INCREMENT included); the column
 * is then dropped when the dump carries it and the `status` comment set to
 * the one before S5b, so the twin starts from the same place whichever state
 * the dump holds today.
 *
 * What a mock cannot show, and this does:
 *   · the ADD COLUMN is INSTANT (no table rebuild — the engine's own row
 *     version counter moves), lands last, NULL in every row, and changes
 *     nothing else the engine stores — every other column's type, character
 *     set, collation, default, nullability, position and comment, the keys,
 *     the rows;
 *   · the MODIFY changes the comment of `status` and nothing else;
 *   · CHECK writes nothing; a rerun has nothing to do; a run that stopped
 *     after either step goes on at the other; a column of that name with
 *     another shape or place, and a hand-edited comment, are refused untouched;
 *   · the app's reader does not load a pending row, as the new comment says.
 * The pure halves (the texts, the record, the URL refusals) run ungated.
 *
 * Mutation-checked (S5b report).
 *
 * Run:  YC_TEST_MYSQL_URL_HOSTSS5B=… npx jest tests/hostsS5bCustomHostname.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const mysql = require('mysql2/promise');
const s5b = require('../scripts/hostsS5bCustomHostname');
const publicHosts = require('../lib/publicHosts');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'hostsS5bCustomHostname.js');
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const OWN_DB = 'yc_hostss5b_test';
const { COLUMN, STATUS } = s5b;
const CMD = 'node scripts/hostsS5bCustomHostname.js';

/** This twin DROPS `hosts`: only ever in its own database — local, not port 3306, named exactly OWN_DB. */
function ownDatabase(raw) {
  let url;
  try { url = new URL(raw); } catch (_) { return null; }
  if (url.pathname !== '/' + OWN_DB || !['127.0.0.1', 'localhost'].includes(url.hostname) || Number(url.port || 3306) === 3306) return null;
  return url;
}
const URL_ = process.env.YC_TEST_MYSQL_URL_HOSTSS5B;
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
  test('the column: varchar(64), NULL by default, the table\'s own collation; the comment says who writes and reads it', () => {
    expect(COLUMN.name).toBe('cf_custom_hostname_id');
    expect(COLUMN.ddl).toBe('varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL');
    expect([COLUMN.short, COLUMN.collation]).toEqual(['varchar(64)|YES|NULL', 'utf8mb4_general_ci']);
    expect(COLUMN.comment).toMatch(/^Cloudflare's id of this host's custom hostname on the platform zone/);
    expect(COLUMN.comment).toMatch(/NULL = not attached that way/);
    expect(COLUMN.comment).toMatch(/the app does not read it$/);
    expect(COLUMN.comment.length).toBeLessThanOrEqual(1024);          // a column comment's limit
  });

  test('status: the same definition, and a comment that names the third value and who reads it', () => {
    expect(STATUS.name).toBe('status');
    expect(STATUS.ddl).toBe("varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'active'");
    expect(STATUS.short).toBe('varchar(16)|NO|active');
    expect(STATUS.old).toMatch(/^active \| off \(app-validated\)\. /);
    expect(STATUS.new).toMatch(/^active \| pending \| off \(app-validated\)\. pending = inserted for a client hostname that Cloudflare has not finished validating/);
    expect(STATUS.new).toMatch(/not a host of the app: lib\/publicHosts\.js loads active rows only/);
    // what the old comment said of `off` still stands, word for word
    expect(STATUS.new.endsWith(STATUS.old.slice(STATUS.old.indexOf('off = ')))).toBe(true);
    expect(STATUS.new.length).toBeLessThanOrEqual(1024);
  });

  test('the dump carries the comment of status before S5b or S5b\'s; the column, when it is there, is the script\'s', () => {
    const ddl = tableDdl('hosts').split('\n');
    const st = /^\s*`status` varchar\(16\) (?:CHARACTER SET utf8mb4 )?COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'active' COMMENT '(.*)',$/.exec(ddl.find((l) => l.trim().startsWith('`status` ')));
    expect(st).not.toBeNull();
    expect([STATUS.old, STATUS.new]).toContain(st[1].replace(/''/g, "'"));
    const col = ddl.find((l) => l.trim().startsWith('`cf_custom_hostname_id` '));
    if (col) expect(col.trim().replace(/,$/, '')).toBe('`cf_custom_hostname_id` ' + COLUMN.ddl + " COMMENT '" + COLUMN.comment.replace(/'/g, "''") + "'");
  });

  test('the migration record carries both statements, word for word, and no other', () => {
    const record = fs.readFileSync(path.join(ROOT, 'ref', 'migrations', '2026-12-10_hosts_s5b_custom_hostname.sql'), 'utf8');
    const add = 'ALTER TABLE `hosts` ADD COLUMN `cf_custom_hostname_id` ' + COLUMN.ddl + "\n  COMMENT '" + COLUMN.comment.replace(/'/g, "''") + "', ALGORITHM=INSTANT;";
    const mod = 'ALTER TABLE `hosts` MODIFY COLUMN `status` ' + STATUS.ddl + "\n  COMMENT '" + STATUS.new.replace(/'/g, "''") + "', ALGORITHM=INSTANT;";
    expect(record.includes(add)).toBe(true);
    expect(record.includes(mod)).toBe(true);
    expect(record.indexOf(add)).toBeLessThan(record.indexOf(mod));
    expect(record.match(/^ALTER TABLE/gm)).toHaveLength(2);
    // and the script sends both with ALGORITHM=INSTANT: a statement that would rebuild the table is refused, not run
    const src = fs.readFileSync(path.join(ROOT, 'scripts', 'hostsS5bCustomHostname.js'), 'utf8');
    const alters = src.match(/await conn\.query\(`ALTER TABLE[^\n]*/g);
    expect(alters).toHaveLength(2);
    for (const a of alters) expect(a).toMatch(/COMMENT \?, ALGORITHM=INSTANT`, \[/);
  });

  test('what the comment says is what the code does: the app\'s reader loads active rows only', () => {
    expect(publicHosts.SELECT_SQL).toMatch(/AND status = 'active'/);
    expect(publicHosts.SELECT_SQL).not.toMatch(/pending|cf_custom_hostname_id/);
  });

  test('the script adds the column INSTANT (it fails rather than rebuild the table), sets a short lock wait, and checks the test URL before it connects', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    expect(src).toMatch(/ADD COLUMN \\`\$\{COLUMN\.name\}\\` \$\{COLUMN\.ddl\} COMMENT \?, ALGORITHM=INSTANT`/);
    expect(src).toMatch(/SET SESSION lock_wait_timeout = 5/);
    expect(src).toMatch(/if \(testUrl\) \{\n\s+assertTestUrl\(testUrl\);\n\s+conn = /);
    expect(src).toMatch(/const testUrl = process\.env\.HOSTS_S5B_TEST_DB_URL;/);
  });
});

describe('the test-database override cannot name production', () => {
  test.each([
    'mysql://root@127.0.0.1:3306/yc_hostss5b_test', 'mysql://root@127.0.0.1/yc_hostss5b_test', 'mysql://root@127.0.0.1:3379/yc_hostss5b',
    'mysql://root@127.0.0.1:3379/yc_test_hostss5b', 'mysql://root@db.example.com:3379/yc_hostss5b_test', 'nope',
  ])('%s is refused', (url) => {
    expect(() => s5b.assertTestUrl(url)).toThrow(/HOSTS_S5B_TEST_DB_URL must name a local \*_test database on a port other than 3306 \(3306 is production here\)/);
  });
  test('a local *_test database on another port is accepted', () => {
    expect(s5b.assertTestUrl('mysql://root@127.0.0.1:3379/yc_hostss5b_test').port).toBe('3379');
  });
  test('the CLI refuses a production-shaped URL before any connection, on one NO-GO line', () => {
    const r = spawnSync(process.execPath, [SCRIPT, '--apply'], { cwd: ROOT, encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH, HOME: process.env.HOME, HOSTS_S5B_TEST_DB_URL: 'mysql://nobody_zz@db.invalid:3379/nonexistent_zz' } });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/HOSTS_S5B_TEST_DB_URL must name a local \*_test database on a port other than 3306/);
    expect(r.stdout.trim().split('\n').pop()).toBe('NO-GO — stopped. A ✓ above is what landed; rerun to resume.');
  });
  test('the twin itself runs only in its own database', () => {
    for (const url of ['mysql://root@127.0.0.1:3379/yc_hosts_test', 'mysql://root@127.0.0.1:3379/yc_frontdoor_test', 'mysql://root@127.0.0.1:3379/x_yc_hostss5b_test', 'mysql://root@127.0.0.1:3379/yc_hostss5b_test2',
      'mysql://root@127.0.0.1:3306/yc_hostss5b_test', 'mysql://root@127.0.0.1/yc_hostss5b_test', 'mysql://root@db.example.com:3379/yc_hostss5b_test', 'nope']) {
      expect([url, ownDatabase(url)]).toEqual([url, null]);
    }
    expect(ownDatabase('mysql://root@127.0.0.1:3379/yc_hostss5b_test').pathname).toBe('/yc_hostss5b_test');
  });
});

suite('hosts on the real engine', () => {
  jest.setTimeout(30000);
  let conn;
  const crun = async (opts = {}) => {
    const log = [];
    let err = null;
    let res = null;
    try { res = await s5b.run(conn, { log: (x) => log.push(x), ...opts }); } catch (e) { err = e; }
    return { log: log.join('\n'), err, res };
  };
  const cols = async () => (await conn.query(
    "SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra, ORDINAL_POSITION AS pos, CHARACTER_SET_NAME AS cs, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' ORDER BY ORDINAL_POSITION"))[0];
  const keys = async () => (await conn.query(
    "SELECT INDEX_NAME AS n, NON_UNIQUE AS nu, SEQ_IN_INDEX AS q, COLUMN_NAME AS c FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' ORDER BY INDEX_NAME, SEQ_IN_INDEX"))[0];
  const hosts = async () => (await conn.query('SELECT id, hostname, role, is_primary, redirect_to_primary, brand_id, status, created_at FROM hosts ORDER BY id'))[0];
  const rowVersions = async () => Number((await conn.query("SELECT TOTAL_ROW_VERSIONS AS v FROM information_schema.INNODB_TABLES WHERE NAME = CONCAT(DATABASE(), '/hosts')"))[0][0].v);
  const col = async (name) => (await cols()).find((c) => c.name === name) || null;
  const cli = (args) => {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 20000, env: { PATH: process.env.PATH, HOME: process.env.HOME, HOSTS_S5B_TEST_DB_URL: URL_ } });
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
    // the table as it stands BEFORE S5b, whatever the dump of the day holds
    if (await col(COLUMN.name)) await conn.query(`ALTER TABLE hosts DROP COLUMN \`${COLUMN.name}\``);
    await conn.query(`ALTER TABLE hosts MODIFY COLUMN \`status\` ${STATUS.ddl} COMMENT ?`, [STATUS.old]);
    await conn.query("INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary, brand_id) VALUES ('4lsg.com', 'public', 1, 0, NULL), ('www.4lsg.com', 'public', 0, 1, NULL), ('app.4lsg.com', 'app', 1, 0, NULL)");
  });

  test('the table starts as production has it: no such column, the comment before S5b, the stated definition of status', async () => {
    expect(await col(COLUMN.name)).toBeNull();
    const live = await col('status');
    expect(live.comment).toBe(STATUS.old);
    expect([live.type, live.nullable, live.dflt, live.cs, live.collation]).toEqual(['varchar(16)', 'NO', 'active', 'utf8mb4', 'utf8mb4_general_ci']);
  });

  test('CHECK writes nothing and names both steps', async () => {
    const before = await cols();
    const r = await crun();
    expect(r.err).toBeNull();
    expect(r.res).toEqual({ ok: true, changed: [] });
    expect(r.log).toMatch(/^hosts: 3 row\(s\); to do — add the column cf_custom_hostname_id; rewrite the comment of status$/m);
    expect(r.log).toMatch(new RegExp(`GO — CHECK passed, nothing written\\. --apply will add the column cf_custom_hostname_id and rewrite the comment of status \\(no other change\\)\\. Next: ${CMD} --apply$`));
    expect(await cols()).toEqual(before);
  });

  test('--apply adds the column last, NULL in every row, INSTANT — and every other column, key and row is as before', async () => {
    const [before, keysBefore, rowsBefore, versions] = [await cols(), await keys(), await hosts(), await rowVersions()];
    const r = await crun({ apply: true });
    expect(r.err).toBeNull();
    expect(r.res).toEqual({ ok: true, changed: ['column', 'status'] });
    expect(r.log).toMatch(/ {2}✓ cf_custom_hostname_id \(every row NULL\)$/m);
    expect(r.log).toMatch(/ {2}✓ status comment$/m);
    expect(r.log).toMatch(/GO — done: add the column cf_custom_hostname_id and rewrite the comment of status; nothing else changed\. Next: node scripts\/frontDoor\.js platform$/);
    const after = await cols();
    expect(after).toHaveLength(before.length + 1);
    const added = after[after.length - 1];
    expect(added).toEqual({ name: COLUMN.name, type: 'varchar(64)', nullable: 'YES', dflt: null, extra: '', pos: before.length + 1, cs: 'utf8mb4', collation: 'utf8mb4_general_ci', comment: COLUMN.comment });
    for (const b of before) {
      const a = after.find((c) => c.name === b.name);
      expect(a).toEqual(b.name === 'status' ? { ...b, comment: STATUS.new } : b);
    }
    expect(await keys()).toEqual(keysBefore);
    expect(await hosts()).toEqual(rowsBefore);
    expect((await conn.query('SELECT COUNT(*) AS n FROM hosts WHERE cf_custom_hostname_id IS NOT NULL'))[0][0].n).toBe(0);
    // INSTANT: the engine added a row version instead of rebuilding the table
    expect(await rowVersions()).toBe(versions + 1);
    // the column takes a 36-character id, and the defaults still apply to a row that names neither
    await conn.query("INSERT INTO hosts (hostname, cf_custom_hostname_id) VALUES ('book.client.example', '0a1b2c3d-0000-4000-8000-00000000abcd')");
    await conn.query("INSERT INTO hosts (hostname) VALUES ('dflt.4lsg.com')");
    const rows = (await conn.query("SELECT hostname, status, role, cf_custom_hostname_id AS cf FROM hosts WHERE hostname IN ('book.client.example', 'dflt.4lsg.com') ORDER BY hostname"))[0];
    expect(rows).toEqual([{ hostname: 'book.client.example', status: 'active', role: 'public', cf: '0a1b2c3d-0000-4000-8000-00000000abcd' }, { hostname: 'dflt.4lsg.com', status: 'active', role: 'public', cf: null }]);
  });

  test('a second run has nothing to do — CHECK and --apply', async () => {
    expect((await crun({ apply: true })).err).toBeNull();
    const before = await cols();
    for (const apply of [false, true]) {
      const again = await crun({ apply });
      expect(again.err).toBeNull();
      expect(again.res).toEqual({ ok: true, changed: [] });
      expect(again.log).toMatch(/to do — nothing/);
      expect(again.log).toMatch(/GO — hosts has cf_custom_hostname_id and the comment of status names pending; nothing to do\.$/);
    }
    expect(await cols()).toEqual(before);
  });

  test('a run that stopped after the column goes on at the comment; one that has only the comment goes on at the column', async () => {
    await addColumnByHand();
    let r = await crun();
    expect(r.log).toMatch(/to do — rewrite the comment of status$/m);
    r = await crun({ apply: true });
    expect(r.err).toBeNull();
    expect(r.res.changed).toEqual(['status']);
    expect(r.log).not.toMatch(/✓ cf_custom_hostname_id/);
    expect((await col('status')).comment).toBe(STATUS.new);

    await conn.query(`ALTER TABLE hosts DROP COLUMN \`${COLUMN.name}\``);
    r = await crun();
    expect(r.log).toMatch(/to do — add the column cf_custom_hostname_id$/m);
    r = await crun({ apply: true });
    expect(r.err).toBeNull();
    expect(r.res.changed).toEqual(['column']);
    expect(r.log).not.toMatch(/✓ status comment/);
    expect((await col(COLUMN.name)).comment).toBe(COLUMN.comment);
  });

  test('the table AFTER scripts/hostsS5eAdoptedAt.js — cf_adopted_at standing after the column — is still a run with nothing to do; any OTHER column after it is refused as before', async () => {
    expect((await crun({ apply: true })).err).toBeNull();
    await conn.query('ALTER TABLE hosts ADD COLUMN `cf_adopted_at` datetime DEFAULT NULL');
    const before = await cols();
    for (const apply of [false, true]) {
      const again = await crun({ apply });
      expect(again.err).toBeNull();
      expect(again.log).toMatch(/GO — hosts has cf_custom_hostname_id and the comment of status names pending; nothing to do\.$/);
    }
    expect(await cols()).toEqual(before);
    await conn.query('ALTER TABLE hosts ADD COLUMN `somebody_elses` int DEFAULT NULL');
    for (const apply of [false, true]) {
      const r = await crun({ apply });
      expect(r.err && r.err.message).toMatch(/exists but is not the last column/);
      expect(r.log).not.toMatch(/GO —/);
    }
    // …and a column standing between the two is not "the mark after it" either
    await conn.query('ALTER TABLE hosts DROP COLUMN `somebody_elses`, DROP COLUMN `cf_adopted_at`');
    await conn.query('ALTER TABLE hosts ADD COLUMN `between` int DEFAULT NULL, ADD COLUMN `cf_adopted_at` datetime DEFAULT NULL');
    expect(((await crun()).err || {}).message).toMatch(/exists but is not the last column/);
  });

  test.each([
    ['another length', 'varchar(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL', COLUMN.comment, '', /exists as varchar\(36\)\|YES\|NULL/],
    ['NOT NULL', "varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT ''", COLUMN.comment, '', /exists as varchar\(64\)\|NO\|/],
    ['another collation', 'varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin DEFAULT NULL', COLUMN.comment, '', /exists as varchar\(64\)\|YES\|NULL \(utf8mb4_bin\)/],
    ['another place', COLUMN.ddl, COLUMN.comment, 'AFTER `hostname`', /exists but is not the last column/],
    ['another comment', COLUMN.ddl, 'somebody else\'s column', '', /exists with another comment than this script writes/],
  ])('a column of that name with %s is refused untouched — CHECK and --apply — and the comment of status is not rewritten either', async (_n, ddl, comment, where, re) => {
    await addColumnByHand(ddl, comment, where);
    const before = await cols();
    for (const apply of [false, true]) {
      const r = await crun({ apply });
      expect(r.err && r.err.message).toMatch(re);
      expect(r.log).not.toMatch(/GO —/);
      expect(await cols()).toEqual(before);
    }
  });

  test('a comment of status that is neither the one before S5b nor S5b\'s is refused, and NOTHING is written — not even the column', async () => {
    await conn.query(`ALTER TABLE hosts MODIFY COLUMN \`status\` ${STATUS.ddl} COMMENT ?`, ['someone edited this by hand']);
    const before = await cols();
    for (const apply of [false, true]) {
      const r = await crun({ apply });
      expect(r.err && r.err.message).toMatch(/hosts\.status has a comment that is neither the one before S5b nor S5b's/);
      expect(r.log).not.toMatch(/GO —|✓/);
      expect(await cols()).toEqual(before);
    }
  });

  test('status of another shape is refused, nothing written', async () => {
    await conn.query("ALTER TABLE hosts MODIFY COLUMN `status` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'off' COMMENT ?", [STATUS.old]);
    const before = await cols();
    const r = await crun({ apply: true });
    expect(r.err && r.err.message).toMatch(/hosts\.status is varchar\(16\)\|NO\|off, expected varchar\(16\)\|NO\|active/);
    expect(await cols()).toEqual(before);
  });

  test.each([
    ['another collation', "varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL DEFAULT 'active'", /hosts\.status is utf8mb4 \/ utf8mb4_bin, expected utf8mb4 \/ utf8mb4_general_ci — the MODIFY that rewrites its comment restates both and would change them; not touching it/],
    ['another character set', "varchar(16) CHARACTER SET latin1 COLLATE latin1_swedish_ci NOT NULL DEFAULT 'active'", /hosts\.status is latin1 \/ latin1_swedish_ci, expected utf8mb4 \/ utf8mb4_general_ci/],
  ])('status with %s is refused BEFORE the MODIFY — CHECK and --apply — and nothing is written: its collation is not changed', async (_what, ddl, re) => {
    await conn.query(`ALTER TABLE hosts MODIFY COLUMN \`status\` ${ddl} COMMENT ?`, [STATUS.old]);
    const before = await cols();
    for (const apply of [false, true]) {
      const r = await crun({ apply });
      expect(r.err && r.err.message).toMatch(re);
      expect(r.log).not.toMatch(/GO —|✓/);
      expect(await cols()).toEqual(before);
    }
  });

  test.each([
    ['the default', "varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'off'"],
  ])('a MODIFY that changed more than the comment (%s) is caught by the script itself', async (_what, bad) => {
    const good = STATUS.ddl;
    STATUS.ddl = bad;
    try {
      const r = await crun({ apply: true });
      expect(r.err && r.err.message).toMatch(/hosts changed shape at status/);
      expect(r.log).not.toMatch(/GO —/);
    } finally { STATUS.ddl = good; }
  });

  // ALGORITHM=INSTANT: a MODIFY that would rebuild the table (or change what the column holds) is refused by
  // the engine itself, before anything changes — the status column is left exactly as it was
  test.each([
    ['the collation', "varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL DEFAULT 'active'"],
    ['the length', "varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'active'"],
    ['the nullability', "varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT 'active'"],
  ])('a MODIFY that would change more than the comment (%s) is refused by the engine: ALGORITHM=INSTANT', async (_what, bad) => {
    const statusCol = async () => (await cols()).find((c) => c.COLUMN_NAME === 'status' || c.name === 'status');
    const before = await statusCol();
    expect(before).toBeTruthy();
    const good = STATUS.ddl;
    STATUS.ddl = bad;
    try {
      const r = await crun({ apply: true });
      expect(r.err && r.err.message).toMatch(/ALGORITHM=INSTANT is not supported/);
      expect(r.log).not.toMatch(/GO —/);
      expect(await statusCol()).toEqual(before);
    } finally { STATUS.ddl = good; }
  });

  test('an ADD that is not the column the script describes is caught by the script itself', async () => {
    const good = COLUMN.ddl;
    COLUMN.ddl = 'varchar(36) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL';
    try {
      const r = await crun({ apply: true });
      expect(r.err && r.err.message).toMatch(/exists as varchar\(36\)\|YES\|NULL/);
      expect(r.log).not.toMatch(/GO —|✓/);
    } finally { COLUMN.ddl = good; }
  });

  test('no hosts table: refused', async () => {
    await conn.query('DROP TABLE hosts');
    const r = await crun({ apply: true });
    expect(r.err && r.err.message).toMatch(/no hosts table here/);
  });

  test('as Fred runs it: CHECK, --apply, CHECK each end on ONE GO line; an unknown flag is refused, not read as CHECK', async () => {
    const chk = cli([]);
    expect([chk.code, chk.lastLine]).toEqual([0, `GO — CHECK passed, nothing written. --apply will add the column cf_custom_hostname_id and rewrite the comment of status (no other change). Next: ${CMD} --apply`]);
    expect(await col(COLUMN.name)).toBeNull();
    const typo = cli(['--aply']);
    expect([typo.code, typo.lastLine]).toEqual([1, 'NO-GO — stopped. A ✓ above is what landed; rerun to resume.']);
    expect(typo.out).toMatch(/unknown argument --aply/);
    expect(await col(COLUMN.name)).toBeNull();
    const app = cli(['--apply']);
    expect([app.code, app.lastLine]).toEqual([0, 'GO — done: add the column cf_custom_hostname_id and rewrite the comment of status; nothing else changed. Next: node scripts/frontDoor.js platform']);
    expect((await col(COLUMN.name)).comment).toBe(COLUMN.comment);
    expect((await col('status')).comment).toBe(STATUS.new);
    const chk2 = cli([]);
    expect([chk2.code, chk2.lastLine]).toEqual([0, 'GO — hosts has cf_custom_hostname_id and the comment of status names pending; nothing to do.']);
    for (const r of [chk, typo, app, chk2]) expect(r.out.match(/^(GO|NO-GO) — /gm)).toHaveLength(1);
  });

  test('lib/publicHosts.js on the migrated table: a PENDING client hostname is no host of the app — not public, not primary, no brand\'s host; active, it is', async () => {
    expect((await crun({ apply: true })).err).toBeNull();
    await conn.query(`INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary, brand_id, status, cf_custom_hostname_id) VALUES
      ('book.client.example', 'public', 0, 0, 7, 'pending', '0a1b2c3d-0000-4000-8000-00000000abcd'),
      ('gone.client.example', 'public', 1, 0, 8, 'off', '0a1b2c3d-0000-4000-8000-00000000abce')`);
    publicHosts._test({ db: conn, resetCache: true });
    try {
      await publicHosts.prime();
      expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com']);
      expect([publicHosts.primaryFor(7), publicHosts.brandOfHost('book.client.example'), publicHosts.primaryFor(8)]).toEqual([null, null, null]);
      await conn.query("UPDATE hosts SET status = 'active', is_primary = 1 WHERE hostname = 'book.client.example'");
      publicHosts._test({ db: conn, resetCache: true });
      await publicHosts.prime();
      expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com', 'book.client.example']);
      expect([publicHosts.primaryFor(7), publicHosts.brandOfHost('book.client.example'), publicHosts.primary()]).toEqual(['book.client.example', 7, '4lsg.com']);
    } finally { publicHosts._test({ db: null, resetCache: true }); }
  });
});
