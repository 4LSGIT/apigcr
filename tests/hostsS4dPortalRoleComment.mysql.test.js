// tests/hostsS4dPortalRoleComment.mysql.test.js
//
/**
 * Hosts-routes S4d — scripts/hostsS4dPortalRoleComment.js on the REAL engine
 * (the one column comment S4d made false: `hosts`.`role` now has three read
 * values), and lib/publicHosts.js reading role 'portal' rows from a real
 * table with its own statement.
 *
 * Gated: YC_TEST_MYSQL_URL_HOSTSPORTAL=mysql://root@127.0.0.1:<port>/yc_hostsportal_test
 * (a local scratch MySQL 8.4 — never 3306, which is production on a dev
 * machine, and never the shared YC_TEST_MYSQL_URL: this twin drops and
 * rebuilds `hosts`, which the hosts twin owns in yc_hosts_test). It runs
 * only in a database named exactly yc_hostsportal_test; any other URL skips
 * the suite. `hosts` is built from ref/database.sql (keys and AUTO_INCREMENT
 * included) and its role comment is then set to S4a's, so the twin starts
 * from the same place whichever comment the dump carries today.
 *
 * What a mock cannot show, and this does:
 *   · the MODIFY changes the comment and nothing else the engine stores —
 *     type, character set, collation, default, nullability, position, keys,
 *     rows, every other comment;
 *   · CHECK writes nothing; a rerun has nothing to do; a hand-edited comment
 *     and a column of another shape are refused untouched;
 *   · the reader's statement against real rows: the collation matches a role
 *     whatever its case, an inactive portal row is not a portal host.
 * The pure halves (the texts, the record, the URL refusals) run ungated.
 *
 * Mutation-checked (S4d-1 report).
 *
 * Run:  YC_TEST_MYSQL_URL_HOSTSPORTAL=… npx jest tests/hostsS4dPortalRoleComment.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const mysql = require('mysql2/promise');
const s4d = require('../scripts/hostsS4dPortalRoleComment');
const s4a = require('../scripts/hostsS4aComments');
const publicHosts = require('../lib/publicHosts');

const ROOT = path.join(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'hostsS4dPortalRoleComment.js');
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const OWN_DB = 'yc_hostsportal_test';
const [NAME, DDL, SHORT, OLD, NEW] = s4d.TARGETS[0];

/** This twin DROPS `hosts`: only ever in its own database — local, not port 3306, named exactly OWN_DB. */
function ownDatabase(raw) {
  let url;
  try { url = new URL(raw); } catch (_) { return null; }
  if (url.pathname !== '/' + OWN_DB || !['127.0.0.1', 'localhost'].includes(url.hostname) || Number(url.port || 3306) === 3306) return null;
  return url;
}
const URL_ = process.env.YC_TEST_MYSQL_URL_HOSTSPORTAL;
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
  test('one target, role; the comment it expects is the one S4a\'s script wrote; the new one names the three roles', () => {
    expect(s4d.TARGETS).toHaveLength(1);
    expect([NAME, SHORT]).toEqual(['role', 'varchar(16)|NO|public']);
    expect(DDL).toBe("varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'public'");
    expect(DDL).toBe(s4a.TARGETS[0][1]);
    expect(OLD).toBe(s4a.TARGETS[0][4]);
    expect(NEW).toMatch(/^public \| app \| portal \(app-validated\)\. /);
    expect(NEW).toMatch(/public = a host the firm's client-facing surface is served on \(the landing origin\); app = a host of the staff app; portal = a host of the client portal/);
    expect(NEW).toMatch(/serves only \/portal and \/api\/portal \(routes\/pageLanding\.js\)/);
    expect(NEW).toMatch(/All three are read \(lib\/publicHosts\.js\)/);
    expect(NEW).toMatch(/A row with any other role is ignored$/);
    expect(NEW).not.toMatch(/Both are read/);
    expect(NEW.length).toBeLessThanOrEqual(1024);                  // a column comment's limit
  });

  test('the dump carries one of the two (S4a\'s until --apply has run on the live database)', () => {
    const line = tableDdl('hosts').split('\n').find((l) => l.trim().startsWith('`role` '));
    const m = /^\s*`role` varchar\(16\) (?:CHARACTER SET utf8mb4 )?COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'public' COMMENT '(.*)',$/.exec(line);
    expect(m).not.toBeNull();
    expect([OLD, NEW]).toContain(m[1].replace(/''/g, "'"));
  });

  test('the new comment is the one the migration record carries, word for word', () => {
    const record = fs.readFileSync(path.join(ROOT, 'ref', 'migrations', '2026-12-10_hosts_s4d_portal_role_comment.sql'), 'utf8');
    const stmt = 'ALTER TABLE `hosts` MODIFY COLUMN `role` ' + DDL + "\n  COMMENT '" + NEW.replace(/'/g, "''") + "';";
    expect(record.includes(stmt)).toBe(true);
    expect(record.match(/^ALTER TABLE/gm)).toHaveLength(1);
  });

  test('what the comment says is what the code does: the reader\'s statement names the three roles', () => {
    expect(publicHosts.SELECT_SQL).toMatch(/WHERE role IN \('public', 'app', 'portal'\) AND status = 'active'/);
  });
});

describe('the test-database override cannot name production', () => {
  test.each([
    'mysql://root@127.0.0.1:3306/yc_hostsportal_test', 'mysql://root@127.0.0.1/yc_hostsportal_test', 'mysql://root@127.0.0.1:3379/yc_hostsportal',
    'mysql://root@127.0.0.1:3379/yc_test_hostsportal', 'mysql://root@db.example.com:3379/yc_hostsportal_test', 'nope',
  ])('%s is refused', (url) => {
    expect(() => s4d.assertTestUrl(url)).toThrow(/HOSTS_S4D_TEST_DB_URL must name a local \*_test database on a port other than 3306 \(3306 is production here\)/);
  });
  test('a local *_test database on another port is accepted; the script sets a short lock wait and checks the URL before it connects', () => {
    expect(s4d.assertTestUrl('mysql://root@127.0.0.1:3379/yc_hostsportal_test').port).toBe('3379');
    const src = fs.readFileSync(SCRIPT, 'utf8');
    expect(src).toMatch(/SET SESSION lock_wait_timeout = 5/);
    expect(src).toMatch(/if \(testUrl\) \{\n\s+assertTestUrl\(testUrl\);\n\s+conn = /);
    expect(src).toMatch(/const testUrl = process\.env\.HOSTS_S4D_TEST_DB_URL;/);
  });
  test('the CLI refuses a production-shaped URL before any connection, on one NO-GO line', () => {
    const r = spawnSync(process.execPath, [SCRIPT, '--apply'], { cwd: ROOT, encoding: 'utf8', timeout: 20000, env: { ...process.env, HOSTS_S4D_TEST_DB_URL: 'mysql://nobody_zz@db.invalid:3379/nonexistent_zz' } });
    expect(r.status).toBe(1);
    expect(r.stdout).toMatch(/HOSTS_S4D_TEST_DB_URL must name a local \*_test database on a port other than 3306/);
    expect(r.stdout.trim().split('\n').pop()).toBe('NO-GO — stopped. A ✓ above is what landed; rerun to resume.');
  });
  test('the twin itself runs only in its own database', () => {
    for (const url of ['mysql://root@127.0.0.1:3379/yc_hosts_test', 'mysql://root@127.0.0.1:3379/x_yc_hostsportal_test', 'mysql://root@127.0.0.1:3379/yc_hostsportal_test2',
      'mysql://root@127.0.0.1:3306/yc_hostsportal_test', 'mysql://root@127.0.0.1/yc_hostsportal_test', 'mysql://root@db.example.com:3379/yc_hostsportal_test', 'nope']) {
      expect([url, ownDatabase(url)]).toEqual([url, null]);
    }
    expect(ownDatabase('mysql://root@127.0.0.1:3379/yc_hostsportal_test').pathname).toBe('/yc_hostsportal_test');
  });
});

suite('hosts.role on the real engine', () => {
  jest.setTimeout(30000);
  let conn;
  const crun = async (opts = {}) => {
    const log = [];
    let err = null;
    try { await s4d.run(conn, { log: (x) => log.push(x), ...opts }); } catch (e) { err = e; }
    return { log: log.join('\n'), err };
  };
  const cols = async () => (await conn.query(
    "SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, EXTRA AS extra, ORDINAL_POSITION AS pos, CHARACTER_SET_NAME AS cs, COLLATION_NAME AS collation, COLUMN_COMMENT AS comment FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' ORDER BY ORDINAL_POSITION"))[0];
  const keys = async () => (await conn.query(
    "SELECT INDEX_NAME AS n, NON_UNIQUE AS nu, SEQ_IN_INDEX AS q, COLUMN_NAME AS c FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'hosts' ORDER BY INDEX_NAME, SEQ_IN_INDEX"))[0];
  const hosts = async () => (await conn.query('SELECT id, hostname, role, is_primary, redirect_to_primary, brand_id, status FROM hosts ORDER BY id'))[0];
  const roleComment = async () => (await cols()).find((c) => c.name === 'role').comment;
  const noComment = (rows) => rows.map(({ comment, ...rest }) => rest);
  const cli = (args) => {
    const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8', timeout: 20000, env: { ...process.env, HOSTS_S4D_TEST_DB_URL: URL_ } });
    return { code: r.status, out: String(r.stdout || ''), lastLine: String(r.stdout || '').trim().split('\n').pop() };
  };

  beforeAll(async () => {
    if (!ownDatabase(URL_)) throw new Error(`this twin drops hosts: it runs only in a local database named ${OWN_DB}, on a port other than 3306`);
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
    await conn.query(`ALTER TABLE hosts MODIFY COLUMN \`role\` ${DDL} COMMENT ?`, [OLD]);
    await conn.query("INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary, brand_id) VALUES ('4lsg.com', 'public', 1, 0, NULL), ('www.4lsg.com', 'public', 0, 1, NULL), ('app.4lsg.com', 'app', 1, 0, NULL)");
  });

  test('the table starts as production has it: the S4a comment, the stated definition', async () => {
    const live = (await cols()).find((c) => c.name === 'role');
    expect(live.comment).toBe(OLD);
    expect([live.type, live.nullable, live.dflt, live.cs, live.collation]).toEqual(['varchar(16)', 'NO', 'public', 'utf8mb4', 'utf8mb4_general_ci']);
  });

  test('CHECK writes nothing and names the column', async () => {
    const before = await cols();
    const r = await crun();
    expect(r.err).toBeNull();
    expect(r.log).toMatch(/^hosts: 3 row\(s\); comments to rewrite — role$/m);
    expect(r.log).toMatch(/GO — CHECK passed, nothing written\. --apply rewrites the comment of role \(no other change\)\. Next: node scripts\/hostsS4dPortalRoleComment\.js --apply$/);
    expect(await cols()).toEqual(before);
  });

  test('--apply rewrites exactly that comment: every shape, collation, position, key and row is as before', async () => {
    const [before, keysBefore, rowsBefore] = [await cols(), await keys(), await hosts()];
    const r = await crun({ apply: true });
    expect(r.err).toBeNull();
    expect(r.log).toMatch(/ {2}✓ role$/m);
    expect(r.log).toMatch(/GO — the comment of role now describes S4d; nothing else changed\.$/);
    const after = await cols();
    expect(noComment(after)).toEqual(noComment(before));
    expect(await keys()).toEqual(keysBefore);
    expect(await hosts()).toEqual(rowsBefore);
    for (const c of after) {
      const was = before.find((b) => b.name === c.name).comment;
      expect([c.name, c.comment]).toEqual([c.name, c.name === 'role' ? NEW : was]);
    }
    await conn.query("INSERT INTO hosts (hostname) VALUES ('dflt.4lsg.com')");
    expect((await hosts()).find((h) => h.hostname === 'dflt.4lsg.com').role).toBe('public');   // the default still applies
  });

  test('a second run has nothing to do — CHECK and --apply', async () => {
    expect((await crun({ apply: true })).err).toBeNull();
    const before = await cols();
    for (const apply of [false, true]) {
      const again = await crun({ apply });
      expect(again.err).toBeNull();
      expect(again.log).toMatch(/comments to rewrite — none/);
      expect(again.log).toMatch(/GO — the comment of hosts\.role already describes S4d; nothing to do\.$/);
    }
    expect(await cols()).toEqual(before);
  });

  test('a comment that is neither S4a\'s nor S4d\'s is refused, nothing rewritten — CHECK and --apply (S3a\'s too: S4a\'s script runs first)', async () => {
    for (const other of ['someone edited this by hand', s4a.TARGETS[0][3]]) {
      await conn.query(`ALTER TABLE hosts MODIFY COLUMN \`role\` ${DDL} COMMENT ?`, [other]);
      const before = await cols();
      for (const apply of [false, true]) {
        const r = await crun({ apply });
        expect(r.err && r.err.message).toMatch(/hosts\.role has a comment that is neither S4a's nor S4d's/);
        expect(r.log).not.toMatch(/GO —/);
        expect(await cols()).toEqual(before);
      }
    }
  });

  test('it runs after S4a\'s script: S3a\'s comment → S4a\'s → S4d\'s', async () => {
    await conn.query(`ALTER TABLE hosts MODIFY COLUMN \`role\` ${DDL} COMMENT ?`, [s4a.TARGETS[0][3]]);
    await s4a.run(conn, { apply: true, log: () => {} });
    expect(await roleComment()).toBe(OLD);
    expect((await crun({ apply: true })).err).toBeNull();
    expect(await roleComment()).toBe(NEW);
  });

  test('a column of another shape is refused, nothing rewritten', async () => {
    await conn.query("ALTER TABLE hosts MODIFY COLUMN `role` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'app' COMMENT ?", [OLD]);
    const before = await cols();
    const r = await crun({ apply: true });
    expect(r.err && r.err.message).toMatch(/hosts\.role is varchar\(16\)\|NO\|app, expected varchar\(16\)\|NO\|public/);
    expect(await cols()).toEqual(before);
  });

  test.each([
    ['the default', "varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'app'"],
    ['the collation', "varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin NOT NULL DEFAULT 'public'"],
    ['the length', "varchar(32) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'public'"],
    ['the nullability', "varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT 'public'"],
  ])('an ALTER that changed more than the comment (%s) is caught by the script itself', async (_what, bad) => {
    const t = s4d.TARGETS[0];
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
    const chk = cli([]);
    expect([chk.code, chk.lastLine]).toEqual([0, 'GO — CHECK passed, nothing written. --apply rewrites the comment of role (no other change). Next: node scripts/hostsS4dPortalRoleComment.js --apply']);
    expect(await roleComment()).toBe(OLD);
    const typo = cli(['--aply']);
    expect([typo.code, typo.lastLine]).toEqual([1, 'NO-GO — stopped. A ✓ above is what landed; rerun to resume.']);
    expect(typo.out).toMatch(/unknown argument --aply/);
    expect(await roleComment()).toBe(OLD);
    const app = cli(['--apply']);
    expect([app.code, app.lastLine]).toEqual([0, 'GO — the comment of role now describes S4d; nothing else changed.']);
    expect(await roleComment()).toBe(NEW);
    const chk2 = cli([]);
    expect([chk2.code, chk2.lastLine]).toEqual([0, 'GO — the comment of hosts.role already describes S4d; nothing to do.']);
    for (const r of [chk, typo, app, chk2]) expect(r.out.match(/^(GO|NO-GO) — /gm)).toHaveLength(1);
  });

  test('lib/publicHosts.js reads the portal rows from the real table: by status, whatever the role\'s case, apart from the other two', async () => {
    await conn.query(`INSERT INTO hosts (hostname, role, is_primary, redirect_to_primary, brand_id, status) VALUES
      ('vmc.example', 'public', 1, 0, 7, 'active'),
      ('portal.vmc.example', 'portal', 1, 1, 7, 'active'),
      ('portal.4lsg.com', 'PORTAL', 0, 0, NULL, 'active'),
      ('portal.off.example', 'portal', 0, 0, 7, 'off'),
      ('api.4lsg.com', 'api', 0, 0, 7, 'active')`);
    publicHosts._test({ db: conn, resetCache: true });
    try {
      await publicHosts.prime();
      expect(publicHosts.portalHosts()).toEqual(['portal.vmc.example', 'portal.4lsg.com']);
      expect(publicHosts.list()).toEqual(['4lsg.com', 'www.4lsg.com', 'vmc.example']);
      expect(publicHosts.appHosts()).toEqual(['app.4lsg.com']);
      expect([publicHosts.isPortal('portal.vmc.example'), publicHosts.isPortal('portal.off.example'), publicHosts.isPortal('api.4lsg.com')]).toEqual([true, false, false]);
      expect([publicHosts.brandOfHost('portal.vmc.example'), publicHosts.brandOfHost('portal.4lsg.com'), publicHosts.brandOfHost('vmc.example'), publicHosts.brandOfHost('portal.off.example')]).toEqual([7, null, 7, null]);
      expect([publicHosts.brandOf('portal.vmc.example'), publicHosts.primaryFor(7), publicHosts.primary()]).toEqual([null, 'vmc.example', '4lsg.com']);
      expect(publicHosts.redirectsToPrimary('portal.vmc.example')).toBe(false);
    } finally { publicHosts._test({ db: null, resetCache: true }); }
  });
});
