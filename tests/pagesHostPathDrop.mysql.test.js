// tests/pagesHostPathDrop.mysql.test.js
//
/**
 * Hosts-routes S2c — scripts/pagesHostPathDrop.js on the REAL engine, and
 * services/pageService.js on a `pages` table that no longer has the columns.
 *
 * Gated: YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:<port>/<name>_test (a local
 * scratch MySQL — never 3306, which is production on a dev machine). The twin
 * builds every table it touches and drops them first AND last — so give it a
 * database of its own, never one a whole-dump twin
 * (tests/pageLandingSubmit.mysql.test.js) expects `pages` to survive in;
 * `pages` comes from
 * ref/database.sql, with host / path ADDED BACK when that file no longer has
 * them (it will not, once the drop has run on production).
 *
 * What a mock cannot show, and this does:
 *   · the DROP itself, its resume, and the end-state checks;
 *   · every sweep refusal against real information_schema rows — a value, an
 *     index, a trigger, a view, a stored definition — each leaving the columns
 *     in place (the gate is the script's thrown NO-GO, asserted, not printed);
 *   · the app's INSERT / SELECT / UPDATE succeed on the table after the drop.
 * The code-check half (does a given pageService still name the columns) is
 * plain string logic and runs ungated, below.
 *
 * Mutation-checked (S2c report).
 *
 * Run:  YC_TEST_MYSQL_URL=… npx jest tests/pagesHostPathDrop.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const pageService = require('../services/pageService');
const drop = require('../scripts/pagesHostPathDrop');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL. This twin's own
// rule, a LOCAL server, is on the gate too. What is marked db-free runs
// without it, in CI.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[pagesHostPathDrop.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const LOCAL = ['127.0.0.1', 'localhost'];
if (TWIN.ok && !LOCAL.includes(TWIN.config.host)) {
  console.warn(`[pagesHostPathDrop.mysql] host ${TWIN.config.host} is not local — the suite is skipped, nothing connected`);
}
const suite = TWIN.ok && LOCAL.includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

function tableDdl(name) {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const i = lines.findIndex((l) => l.startsWith('CREATE TABLE `' + name + '`'));
  if (i < 0) throw new Error(name + ' missing from ref/database.sql');
  const out = [];
  for (let j = i; j < lines.length; j++) { out.push(lines[j]); if (/^\) ENGINE=.*;$/.test(lines[j])) break; }
  return out.join('\n').replace(/;$/, '');
}

/** The ALTER TABLE blocks ref/database.sql keeps apart from the CREATE: keys, then AUTO_INCREMENT. */
function tableAlters(name) {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const out = [];
  lines.forEach((l, i) => {
    if (l !== 'ALTER TABLE `' + name + '`') return;
    const stmt = [];
    for (let j = i; j < lines.length; j++) { stmt.push(lines[j]); if (/;$/.test(lines[j])) break; }
    out.push(stmt.join('\n').replace(/;$/, ''));
  });
  if (out.length < 2) throw new Error(name + ': expected its key and AUTO_INCREMENT blocks in ref/database.sql');
  return out;
}

// twin: db-free — runs with no URL; it builds no connection
describe('the code check: does a pageService still name the columns', () => {
  const SRC = fs.readFileSync(path.join(__dirname, '..', 'services', 'pageService.js'), 'utf8');

  test('this checkout passes', () => {
    expect(() => drop.assertCodeDoesNotNameColumns(SRC, 'this checkout')).not.toThrow();
  });

  test('a service that selects them, or writes them, or shows no column list, is refused', () => {
    const selects = SRC.replace('const LEAN_COLS = `id, slug, status,', 'const LEAN_COLS = `id, slug, host, path, status,');
    expect(selects).not.toBe(SRC);
    expect(() => drop.assertCodeDoesNotNameColumns(selects, 'production (abc1234)')).toThrow(/production \(abc1234\) still selects pages\.host \/ pages\.path/);
    for (const write of ['  data.host = null;\n', '  if (data.path === undefined) data.path = null;\n', '    out[k] = null;\n']) {
      expect(() => drop.assertCodeDoesNotNameColumns(SRC + write, 'x')).toThrow(/still writes pages\.host \/ pages\.path/);
    }
    expect(() => drop.assertCodeDoesNotNameColumns('module.exports = {};', 'x')).toThrow(/has no LEAN_COLS/);
  });
});

suite('dropping pages.host / pages.path on the real engine', () => {
  jest.setTimeout(30000);     // each test rebuilds the table and runs the script up to four times
  let conn;
  const EXTRA = ['admin_saved_queries', 'report_definitions'];
  const liveOk = async () => {};
  const cols = async () => (await conn.query("SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pages' ORDER BY ORDINAL_POSITION"))[0].map((r) => r.n);
  const indexes = async () => (await conn.query("SELECT DISTINCT INDEX_NAME AS n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'pages'"))[0].map((r) => r.n);
  const run = async (apply, extra = {}) => {
    const log = [];
    let err = null;
    try { await drop.run(conn, { apply, log: (s) => log.push(s), liveCheck: liveOk, ...extra }); } catch (e) { err = e; }
    return { log: log.join('\n'), err };
  };

  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
  });
  afterAll(async () => {
    if (!conn) return;
    await conn.query('DROP VIEW IF EXISTS v_pages_addr');
    for (const t of ['pages', ...EXTRA]) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    await conn.end();
  });

  beforeEach(async () => {
    await conn.query('DROP VIEW IF EXISTS v_pages_addr');
    for (const t of ['pages', ...EXTRA]) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    await conn.query(tableDdl('pages'));
    const have = await cols();
    if (!have.includes('host')) await conn.query('ALTER TABLE pages ADD COLUMN `host` varchar(255) DEFAULT NULL AFTER `slug`');
    if (!have.includes('path')) await conn.query('ALTER TABLE pages ADD COLUMN `path` varchar(255) DEFAULT NULL AFTER `host`');
    for (const alter of tableAlters('pages')) await conn.query(alter);   // PRIMARY KEY, uq_pages_slug, AUTO_INCREMENT
    // production's own index on the pair, when ref/database.sql no longer carries it
    if (!(await indexes()).includes('idx_pages_host_path')) await conn.query('CREATE INDEX idx_pages_host_path ON pages (host, path)');
    await conn.query("INSERT INTO pages (id, slug, html, status) VALUES (1, 'promo', '<h1>x</h1>', 'live'), (2, 'ch7', '<h1>y</h1>', 'draft')");
  });

  test('CHECK is read-only and says what --apply will do', async () => {
    const before = await cols();
    const r = await run(false);
    expect(r.err).toBeNull();
    expect(r.log).toMatch(/pages: to drop — host, path/);
    expect(r.log).toMatch(/sweep: clean/);
    expect(r.log).toMatch(/GO — CHECK passed, nothing written\. Next: node scripts\/pagesHostPathDrop\.js --apply$/);
    expect(await cols()).toEqual(before);
  });

  test('--apply drops both, keeps every row, and the app\'s reads and writes work on what is left', async () => {
    const before = await cols();
    const r = await run(true);
    expect(r.err).toBeNull();
    expect(r.log).toMatch(/✓ dropped host, path/);
    expect(r.log).toMatch(/GO — pages\.host and pages\.path are dropped; 2 rows/);
    expect(await cols()).toEqual(before.filter((c) => c !== 'host' && c !== 'path'));
    expect(await indexes()).not.toContain('idx_pages_host_path');      // their own index went with them
    expect((await indexes()).sort()).toEqual(['PRIMARY', 'uq_pages_slug']);   // the rest stay

    // services/pageService.js against the table as it now is
    const list = await pageService.listPages(conn);
    expect(list.map((p) => p.slug).sort()).toEqual(['ch7', 'promo']);
    expect(Object.keys(list[0])).not.toEqual(expect.arrayContaining(['host']));
    const made = await pageService.createPage(conn, { slug: 'fresh', html: '<p>new</p>', host: '', path: null });
    expect(made).toMatchObject({ id: 3, slug: 'fresh', status: 'draft', html: '<p>new</p>' });
    expect((await pageService.getPageBySlug(conn, 'fresh')).id).toBe(made.id);
    const upd = await pageService.updatePage(conn, made.id, { status: 'live', host: '', path: '' });
    expect(upd.status).toBe('live');
    expect(await pageService.deletePage(conn, made.id)).toBeTruthy();

    // a second run has nothing to do — and asks nothing of the live code
    const again = await run(true, { liveCheck: async () => { throw new Error('must not be asked'); } });
    expect(again.err).toBeNull();
    expect(again.log).toMatch(/both columns already gone/);
    expect(again.log).toMatch(/GO — nothing left to do\.$/);
    const chk = await run(false, { liveCheck: async () => { throw new Error('must not be asked'); } });
    expect(chk.log).toMatch(/GO — CHECK passed, nothing left to do\.$/);
  });

  test('resume: with one column already gone, --apply drops the other', async () => {
    await conn.query('ALTER TABLE pages DROP COLUMN `host`');
    const r = await run(true);
    expect(r.err).toBeNull();
    expect(r.log).toMatch(/pages: to drop — path/);
    expect(await cols()).not.toEqual(expect.arrayContaining(['path']));
    expect(await indexes()).not.toContain('idx_pages_host_path');
  });

  test('production still naming the columns stops CHECK and --apply before anything is dropped', async () => {
    const before = await cols();
    for (const apply of [false, true]) {
      const r = await run(apply, { liveCheck: async () => { throw new Error('production (abc1234) still selects pages.host / pages.path'); } });
      expect(r.err && r.err.message).toMatch(/still selects/);
      expect(r.log).not.toMatch(/GO —/);
      expect(await cols()).toEqual(before);
    }
  });

  describe('the sweep refuses, and the columns stay', () => {
    const refusedWith = async (re) => {
      const before = await cols();
      for (const apply of [false, true]) {
        const r = await run(apply);
        expect(r.err).not.toBeNull();
        expect(r.err.message).toMatch(/the sweep is not clean/);
        expect(r.err.message).toMatch(re);
        expect(r.log).not.toMatch(/GO —/);
      }
      expect(await cols()).toEqual(before);
    };

    test('a row that still holds a value', async () => {
      await conn.query("UPDATE pages SET path = '/old' WHERE id = 2");
      await refusedWith(/1 row\(s\) of pages hold a value in host \/ path/);
    });

    test('another index on one of the columns', async () => {
      await conn.query('CREATE INDEX idx_pages_host ON pages (host)');
      await refusedWith(/index idx_pages_host is on a column to drop/);
    });

    test('their own index grown to cover a column that stays', async () => {
      await conn.query('DROP INDEX idx_pages_host_path ON pages');
      await conn.query('CREATE INDEX idx_pages_host_path ON pages (host, path, status)');
      await refusedWith(/index idx_pages_host_path is on a column to drop/);
    });

    test('a trigger that names one (the DROP would succeed and every UPDATE on pages then fail)', async () => {
      await conn.query("CREATE TRIGGER trg_pages_path BEFORE UPDATE ON pages FOR EACH ROW SET NEW.meta_title = IFNULL(NEW.path, NEW.meta_title)");
      await refusedWith(/trigger trg_pages_path names pages and one of the columns/);
    });

    test('a view that selects one', async () => {
      await conn.query('CREATE VIEW v_pages_addr AS SELECT id, host FROM pages');
      await refusedWith(/view v_pages_addr names pages and one of the columns/);
    });

    test('a stored definition that runs SQL against pages — a saved query, a report', async () => {
      await conn.query('CREATE TABLE admin_saved_queries (id int PRIMARY KEY AUTO_INCREMENT, query_text text)');
      await conn.query("INSERT INTO admin_saved_queries (query_text) VALUES ('select 1'), ('SELECT slug, host\\nFROM   `pages` WHERE status = \"live\"')");
      await refusedWith(/1 row\(s\) of admin_saved_queries\.query_text mention pages/);
      await conn.query('DROP TABLE admin_saved_queries');
      await conn.query('CREATE TABLE report_definitions (id int PRIMARY KEY AUTO_INCREMENT, sql_text mediumtext)');
      await conn.query("INSERT INTO report_definitions (sql_text) VALUES ('select p.path from cases c join pages p on p.id = c.x')");
      await refusedWith(/1 row\(s\) of report_definitions\.sql_text mention pages/);
    });

    // A column that holds only SQL: the word anywhere is a hit — every shape a keyword pattern misses.
    test.each([
      ['a comma join', 'select p.host from cases c, pages p'],
      ['a comma join, no space', 'select p.host from cases c,pages p'],
      ['a schema-qualified name', 'select host from `lsg`.`pages`'],
      ['parentheses', 'select host from (pages)'],
      ['a comment before the table', 'select host from /* x */ pages'],
      ['ALTER TABLE', 'ALTER TABLE pages ADD COLUMN x int'],
      ['DESCRIBE', 'describe pages'],
    ])('a saved query that reaches pages by %s', async (_label, sql) => {
      await conn.query('CREATE TABLE admin_saved_queries (id int PRIMARY KEY AUTO_INCREMENT, query_text text)');
      await conn.query('INSERT INTO admin_saved_queries (query_text) VALUES (?)', [sql]);
      await refusedWith(/1 row\(s\) of admin_saved_queries\.query_text mention pages/);
    });

    test('a saved query on another table whose name only contains "pages" is not a hit', async () => {
      await conn.query('CREATE TABLE admin_saved_queries (id int PRIMARY KEY AUTO_INCREMENT, query_text text)');
      await conn.query("INSERT INTO admin_saved_queries (query_text) VALUES ('select * from pages_archive'), ('select * from landing_pages'), ('select total_pages from documents')");
      const r = await run(false);
      expect(r.err).toBeNull();
    });

    // A JSON config column: a newline inside a string reads as the two characters \n there.
    test.each([
      ['a newline inside a JSON string', { sql: 'select host from\npages where id = 1' }],
      ['a tab', { sql: 'select host\tfrom\tpages' }],
      ['a backticked name right after the keyword', { query: 'select 1 from`pages`' }],
      ['a comment before the table', { query: 'delete from /* all */ pages' }],
      ['a schema-qualified, backticked name', { query: 'update `lsg`.`pages` set status = "live"' }],
      ['a structured table reference', { from: 'pages', select: ['host'] }],
    ])('a workflow step whose config reaches pages by %s', async (_label, config) => {
      await conn.query('DROP TABLE IF EXISTS workflow_steps');
      await conn.query('CREATE TABLE workflow_steps (id int PRIMARY KEY AUTO_INCREMENT, config json)');
      try {
        await conn.query('INSERT INTO workflow_steps (config) VALUES (?), (?)', [JSON.stringify({ note: 'fine' }), JSON.stringify(config)]);
        await refusedWith(/1 row\(s\) of workflow_steps\.config run SQL against pages/);
      } finally { await conn.query('DROP TABLE IF EXISTS workflow_steps'); }
    });

    test('prose and labels that only say "pages" in a config or a tool are not a hit', async () => {
      await conn.query('DROP TABLE IF EXISTS ui_config');
      await conn.query('CREATE TABLE ui_config (id int PRIMARY KEY AUTO_INCREMENT, config json)');
      await conn.query('CREATE TABLE IF NOT EXISTS tools (id int PRIMARY KEY AUTO_INCREMENT, html mediumtext)');
      try {
        await conn.query('INSERT INTO ui_config (config) VALUES (?)', [JSON.stringify({ tiles: [{ label: 'Landing Pages' }, { label: 'Reports, pages and more' }], note: 'the pages moved to tabs' })]);
        await conn.query("INSERT INTO tools (html) VALUES ('<p>Print these pages, then update pages_printed.</p><h2>Pages</h2><script>function gap(from, to, pages) { return Array.from(pages); }</script>')");
        const r = await run(false);
        expect(r.err).toBeNull();
      } finally { await conn.query('DROP TABLE IF EXISTS ui_config'); await conn.query('DROP TABLE IF EXISTS tools'); }
    });
  });
});
