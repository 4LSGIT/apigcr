// tests/aiUserB2Comments.mysql.test.js
//
// scripts/aiUserB2Comments.js on REAL MySQL, on the production definitions of
// mcp_grants, mcp_snippets and mcp_snippet_openers (ref/database.sql: the
// CREATE, the keys, the AUTO_INCREMENT and the foreign key from mcp_snippets
// to mcp_grants): the seven comments are rewritten and nothing else moves —
// and the two older scripts that hold the old texts
// (scripts/mcpSnippetsS3Migrate.js, scripts/mcpSnippetOpenersS4Migrate.js)
// count the new ones as in place and never write an old one back.
//
// ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
//   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/mcp_b2c_test npx jest --runTestsByPath tests/aiUserB2Comments.mysql.test.js --runInBand
// The URL is judged by tests/helpers/twinUrl.js (an explicit port that is not
// 3306, a database ending in _test): on a dev machine 127.0.0.1:3306 is
// production. The database must exist. This suite DROPS and recreates the
// three tables above before every test and drops them when it ends. Give it
// its OWN database: the other snippet and mcpOauth twins drop the same
// tables. It sets no server global.
//
// The dump is the live schema as of its last commit, so it holds the OLD
// comments until the migration has run and the NEW ones after. The tables are
// built from it and the seven comments are then set to the OLD texts by
// statements written out HERE (not the script's), so the suite starts from
// the same state on either dump.
//
// WHAT IS LOCKED
//   - the engine takes each statement as written: MODIFY COLUMN … ALGORITHM=
//     INSTANT, and a table comment with ALGORITHM=INPLACE, LOCK=NONE (8.4
//     refuses INSTANT for a table comment — pinned here, so the day a server
//     takes it the choice can be looked at again);
//   - CHECK writes nothing; --apply rewrites the seven comments and every
//     column's definition is byte-identical before and after
//     (information_schema.COLUMNS whole, and SHOW CREATE TABLE differing in
//     the seven comment literals alone); keys, the foreign key and rows too;
//   - a second --apply sends no statement; a half-done run resumes;
//   - a column of another shape and a comment that is neither text are a
//     NO-GO with nothing written, the other six comments included;
//   - WHY the shape is asserted: a MODIFY COLUMN that leaves NOT NULL out is
//     REFUSED by this engine while the statement says ALGORITHM=INSTANT
//     (changing nullability is not an instant change), and without that
//     clause it makes the column nullable — which the script's read-back
//     catches;
//   - lock_wait_timeout reaches the ALTER: behind an open transaction on the
//     table the statement gives up after 5 s (the server default is a year),
//     the run is a NO-GO, and a re-run finishes;
//   - AFTER this migration, whole or half done, the S3 script's CHECK and
//     --apply find nothing to do and send no statement, and where one of its
//     two comments is neither text its statement rewrites that one alone;
//     the S4 script's CHECK is GO. A third text is still refused by both.
//
// Every wait is bounded: each query, each run of a script and each close goes
// through `bounded` below. Every name is made up; hosts are example.test.
// Only `//` comments in this file.
'use strict';

jest.setTimeout(60000);

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const M = require('../scripts/aiUserB2Comments');
const S3 = require('../scripts/mcpSnippetsS3Migrate');
const S4 = require('../scripts/mcpSnippetOpenersS4Migrate');
const { checkTwinUrl } = require('./helpers/twinUrl');

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[aiUserB2Comments.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const LIVE_MODE = 'NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

// Child first: mcp_snippets holds the foreign key to mcp_grants.
const TABLES = ['mcp_snippet_openers', 'mcp_snippets', 'mcp_grants'];
const [SNIP_USER, SNIP_TABLE, OPENERS_TABLE, GRANT_USER, WITHDRAWN, REVIEW_STARTED, OPENERS_OWNER] = M.TARGETS;
const LABELS = ['mcp_snippets.user_id', 'mcp_snippets (table)', 'mcp_snippet_openers (table)', 'mcp_grants.user_id',
  'mcp_snippets.withdrawn_at', 'mcp_snippets.review_started_at', 'mcp_snippet_openers.owner_user_id'];
const flat = (x) => String(x).replace(/\s+/g, ' ').trim();
const lit = (s) => "'" + s.replace(/'/g, "''") + "'";

// CREATE + index / auto-increment / constraint ALTER blocks for `tables`, line-based (COMMENTs carry ';'). A foreign
// key is kept only when the table it points at is one of `tables` (mcp_grants → mcp_clients is left out).
function schemaFor(tables) {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const creates = []; const alters = []; const fks = [];
  for (let i = 0; i < lines.length; i++) {
    const c = lines[i].match(/^CREATE TABLE `([^`]+)` \($/);
    const a = lines[i].match(/^ALTER TABLE `([^`]+)`$/);
    if ((c && tables.includes(c[1])) || (a && tables.includes(a[1]))) {
      const buf = [];
      for (; i < lines.length; i++) { buf.push(lines[i]); if (c ? /^\) ENGINE=.*;$/.test(lines[i]) : /;$/.test(lines[i])) break; }
      const s = buf.join('\n');
      if (c) creates.push(s);
      else if (!/ADD CONSTRAINT/.test(s)) alters.push(s);
      else if (tables.some((t) => s.includes('REFERENCES `' + t + '`'))) fks.push(s);
    }
  }
  return { creates, alters, fks };
}

d('scripts/aiUserB2Comments.js on a real MySQL', () => {
  let conn; let other;
  const bounded = (p, ms, what) => Promise.race([p, new Promise((_, no) => { setTimeout(() => no(new Error(`${what} got no answer in ${ms} ms`)), ms).unref(); })]);
  const q = async (sql, p) => (await bounded(conn.query(sql, p), 15000, 'a query'))[0];
  const o = (sql) => bounded(other.query(sql), 15000, 'a query on the second connection');
  const runOf = async (script, c, apply) => { const out = []; const r = await bounded(script.run(c, { apply, say: (l) => out.push(String(l)) }), 30000, 'the script'); return { ...r, out: out.join('\n') }; };
  const run = (c, apply) => runOf(M, c, apply);
  // A connection that records what the script sends, and may rewrite a statement on its way to the engine.
  const tap = (rewrite = (s) => s) => { const sent = []; return { sent, query: (sql, params) => { const s = rewrite(String(sql)); sent.push(s.replace(/\s+/g, ' ').trim()); return conn.query(s, params); } }; };
  const writes = (t) => t.sent.filter((s) => !/^(SET SESSION|SELECT) /.test(s));

  // Everything information_schema says of every column of the three tables, and the engine's own CREATE TABLE text.
  const columns = () => q(`SELECT * FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?) ORDER BY TABLE_NAME, ORDINAL_POSITION`, [TABLES]);
  const creates = async () => { const out = {}; for (const t of TABLES) out[t] = (await q('SHOW CREATE TABLE `' + t + '`'))[0]['Create Table']; return out; };
  const rows = async () => { const out = {}; for (const t of TABLES) out[t] = await q('SELECT * FROM `' + t + '` ORDER BY 1, 2'); return out; };
  const keys = () => q(`SELECT TABLE_NAME, INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?) ORDER BY 1, 2, 4`, [TABLES]);
  const fkeys = () => q(`SELECT TABLE_NAME, CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?) AND REFERENCED_TABLE_NAME IS NOT NULL ORDER BY 1, 2`, [TABLES]);
  const snapshot = async () => ({ columns: await columns(), creates: await creates(), rows: await rows(), keys: await keys(), fkeys: await fkeys() });
  // The seven comments, live, in the order of M.TARGETS.
  const seven = async () => {
    const out = [];
    for (const t of M.TARGETS) {
      const [r] = t.column
        ? await q('SELECT COLUMN_COMMENT AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [t.table, t.column])
        : await q('SELECT TABLE_COMMENT AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', [t.table]);
      out.push(r.c);
    }
    return out;
  };
  const OLD = M.TARGETS.map((t) => t.old);
  const NEW = M.TARGETS.map((t) => t.new);
  // The columns of a snapshot with the five target comments taken out: what must be byte-identical before and after.
  const isTarget = (c) => M.TARGETS.some((t) => t.table === c.TABLE_NAME && t.column === c.COLUMN_NAME);
  const defs = (cols) => cols.map((c) => (isTarget(c) ? { ...c, COLUMN_COMMENT: '(the target)' } : c));
  // A CREATE TABLE text with every new comment literal put back to its old one.
  const asOld = (ddl) => M.TARGETS.reduce((s, t) => s.split(lit(t.new)).join(lit(t.old)), ddl);

  beforeAll(async () => {
    conn = await bounded(mysql.createConnection({ ...TWIN.config, timezone: 'Z', connectTimeout: 10000 }), 15000, 'a connection');
    other = await bounded(mysql.createConnection({ ...TWIN.config, timezone: 'Z', connectTimeout: 10000 }), 15000, 'a connection');
    for (const c of [conn, other]) await bounded(c.query(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00'`), 15000, 'a query');
    await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');     // production's default
  });

  beforeEach(async () => {
    await o('ROLLBACK');
    for (const t of TABLES) await q('DROP TABLE IF EXISTS `' + t + '`');
    const ddl = schemaFor(TABLES);
    expect([ddl.creates.length, ddl.fks.length]).toEqual([3, 1]);       // every table was found in the dump, and the one foreign key among them
    expect(ddl.fks[0]).toContain('ADD CONSTRAINT `fk_mcp_snippets_grant` FOREIGN KEY (`grant_id`) REFERENCES `mcp_grants` (`id`)');
    for (const s of [...ddl.creates, ...ddl.alters, ...ddl.fks]) await q(s);
    // the seven comments as they were before this migration, whatever the dump holds today — written out here, not taken from the script's statements
    await q('ALTER TABLE mcp_snippets MODIFY COLUMN user_id tinyint NOT NULL COMMENT ?', [SNIP_USER.old]);
    await q('ALTER TABLE mcp_snippets COMMENT = ?', [SNIP_TABLE.old]);
    await q('ALTER TABLE mcp_snippet_openers COMMENT = ?', [OPENERS_TABLE.old]);
    await q('ALTER TABLE mcp_grants MODIFY COLUMN user_id tinyint NOT NULL COMMENT ?', [GRANT_USER.old]);
    await q('ALTER TABLE mcp_snippets MODIFY COLUMN withdrawn_at datetime DEFAULT NULL COMMENT ?', [WITHDRAWN.old]);
    await q('ALTER TABLE mcp_snippets MODIFY COLUMN review_started_at datetime DEFAULT NULL COMMENT ?', [REVIEW_STARTED.old]);
    await q('ALTER TABLE mcp_snippet_openers MODIFY COLUMN owner_user_id int NOT NULL COMMENT ?', [OPENERS_OWNER.old]);
    // rows: a person's grant and an AI user's (approved by 6), a snippet on each, one named person
    await q(`INSERT INTO mcp_grants (id, user_id, mcp_client_id, redirect_uri, resource, host, jwt_version, approved_by) VALUES
      (1, 6, 3, 'https://ai.example.test/callback', 'https://app.example.test/mcp', 'app.example.test', 1, NULL),
      (2, 20, 3, 'https://ai.example.test/callback', 'https://app.example.test/mcp', 'app.example.test', 1, 6)`);
    await q(`INSERT INTO mcp_snippets (id, user_id, grant_id, client_name, title, purpose, code, code_sha256) VALUES
      (1, 6, 1, 'Example AI', 'A made-up title', 'p', 'return 1;', REPEAT('a', 64)), (2, 20, 2, 'Example AI', 'Another made-up title', 'p', 'return 2;', REPEAT('b', 64))`);
    await q('INSERT INTO mcp_snippet_openers (owner_user_id, opener_user_id, added_at) VALUES (6, 7, UTC_TIMESTAMP())');
  });

  afterAll(async () => {
    if (other) { await o('ROLLBACK').catch(() => {}); await bounded(other.end(), 5000, 'closing a connection').catch(() => {}); }
    if (conn) {
      for (const t of TABLES) await q('DROP TABLE IF EXISTS `' + t + '`').catch(() => {});
      await bounded(conn.end(), 5000, 'closing a connection').catch(() => {});
    }
  });

  test('the fixture is production\'s: the five columns are what the statements restate; the seven comments are the old ones', async () => {
    const cols = await q(`SELECT TABLE_NAME AS t, COLUMN_TYPE AS type, IS_NULLABLE AS n, COLUMN_DEFAULT AS dflt, EXTRA AS extra, CHARACTER_SET_NAME AS cs, COLLATION_NAME AS coll, GENERATION_EXPRESSION AS gen, COLUMN_KEY AS k
      FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN ('mcp_grants', 'mcp_snippets') AND COLUMN_NAME = 'user_id' ORDER BY TABLE_NAME`);
    expect(cols.map((c) => [c.t, c.type, c.n, c.dflt, c.extra, c.cs, c.coll, c.gen, c.k])).toEqual([
      ['mcp_grants', 'tinyint', 'NO', null, '', null, null, '', 'MUL'], ['mcp_snippets', 'tinyint', 'NO', null, '', null, null, '', 'MUL']]);
    const more = await q(`SELECT TABLE_NAME AS t, COLUMN_NAME AS c, COLUMN_TYPE AS type, IS_NULLABLE AS n, COLUMN_DEFAULT AS dflt, EXTRA AS extra, COLLATION_NAME AS coll, GENERATION_EXPRESSION AS gen, COLUMN_KEY AS k
      FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME IN ('withdrawn_at', 'review_started_at', 'owner_user_id') AND TABLE_NAME IN (?) ORDER BY TABLE_NAME, COLUMN_NAME`, [TABLES]);
    expect(more.map((c) => [c.t, c.c, c.type, c.n, c.dflt, c.extra, c.coll, c.gen, c.k])).toEqual([
      ['mcp_snippet_openers', 'owner_user_id', 'int', 'NO', null, '', null, '', 'PRI'],
      ['mcp_snippets', 'review_started_at', 'datetime', 'YES', null, '', null, '', ''],
      ['mcp_snippets', 'withdrawn_at', 'datetime', 'YES', null, '', null, '', '']]);
    expect(await seven()).toEqual(OLD);
    expect((await fkeys()).map((f) => f.CONSTRAINT_NAME)).toEqual(['fk_mcp_snippets_grant']);
    expect((await q("SHOW COLUMNS FROM mcp_grants LIKE 'approved_by'"))).toHaveLength(1);
  });

  test('CHECK writes nothing: every statement it sends is a SET SESSION or a SELECT, and the schema and rows are as they were', async () => {
    const before = await snapshot();
    const t = tap();
    const r = await run(t, false);
    expect([r.ok, r.changed, r.line]).toEqual([true, [], 'GO — CHECK passed, nothing written. Next: node scripts/tenants.js migrate scripts/aiUserB2Comments.js --apply']);
    expect(r.out).toContain('Plan (7 statements, comments only):');
    expect(writes(t)).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  test('--apply rewrites the seven comments, and every column definition is byte-identical before and after', async () => {
    const before = await snapshot();
    const t = tap();
    const r = await run(t, true);
    expect([r.ok, r.changed]).toEqual([true, LABELS]);
    expect(r.line).toMatch(/^GO — comments rewritten: mcp_snippets\.user_id, mcp_snippets \(table\), mcp_snippet_openers \(table\), mcp_grants\.user_id, mcp_snippets\.withdrawn_at, mcp_snippets\.review_started_at, mcp_snippet_openers\.owner_user_id; nothing else changed\. /);
    expect(writes(t)).toEqual(M.ALTERS);                       // the engine took each statement as written: INSTANT, and INPLACE with LOCK=NONE
    const after = await snapshot();
    expect(await seven()).toEqual(NEW);
    // information_schema.COLUMNS, whole, for every column of the three tables: only the five target comments differ
    expect(defs(after.columns)).toEqual(defs(before.columns));
    expect(after.columns).not.toEqual(before.columns);
    // the engine's own words: each CREATE TABLE text is the old one once the new comment literals are put back
    for (const table of TABLES) {
      expect(asOld(after.creates[table])).toBe(before.creates[table]);
      expect(after.creates[table]).not.toBe(before.creates[table]);
    }
    expect(after.creates.mcp_snippets).toContain('  `user_id` tinyint NOT NULL COMMENT ' + lit(SNIP_USER.new) + ',\n');
    expect(after.creates.mcp_grants).toContain('  `user_id` tinyint NOT NULL COMMENT ' + lit(GRANT_USER.new) + ',\n');
    expect(after.creates.mcp_snippets).toContain('  `withdrawn_at` datetime DEFAULT NULL COMMENT ' + lit(WITHDRAWN.new) + ',\n');
    expect(after.creates.mcp_snippets).toContain('  `review_started_at` datetime DEFAULT NULL COMMENT ' + lit(REVIEW_STARTED.new) + ',\n');
    expect(after.creates.mcp_snippet_openers).toContain('  `owner_user_id` int NOT NULL COMMENT ' + lit(OPENERS_OWNER.new) + ',\n');
    expect(after.keys).toEqual(before.keys);
    expect(after.fkeys).toEqual(before.fkeys);
    expect(after.rows).toEqual(before.rows);
    expect([after.rows.mcp_grants.length, after.rows.mcp_snippets.length, after.rows.mcp_snippet_openers.length]).toEqual([2, 2, 1]);
  });

  test('a second run, --apply or CHECK, sends no statement that writes', async () => {
    await run(conn, true);
    const first = await snapshot();
    for (const apply of [true, false]) {
      const t = tap();
      const r = await run(t, apply);
      expect([r.ok, r.changed, r.line]).toEqual([true, [], 'GO — the seven comments are the new ones; nothing to apply.']);
      expect(writes(t)).toEqual([]);
    }
    expect(await snapshot()).toEqual(first);
    expect(await seven()).toEqual(NEW);
  });

  test('a half-done run resumes: only the comments that still differ are written', async () => {
    await q(M.ALTERS[0]);
    await q(M.ALTERS[2]);
    const t = tap();
    const r = await run(t, true);
    expect([r.ok, r.changed]).toEqual([true, [LABELS[1], ...LABELS.slice(3)]]);
    expect(writes(t)).toEqual([M.ALTERS[1], ...M.ALTERS.slice(3)]);
    expect(await seven()).toEqual(NEW);
  });

  test('a table comment is not an INSTANT change on this engine, which is why the statement says INPLACE, LOCK=NONE', async () => {
    await expect(q('ALTER TABLE mcp_snippets COMMENT = \'x\', ALGORITHM=INSTANT')).rejects.toMatchObject({ code: 'ER_ALTER_OPERATION_NOT_SUPPORTED' });
    expect((await seven())[1]).toBe(SNIP_TABLE.old);
  });

  test.each([
    ['nullable', 'tinyint NULL', /mcp_grants\.user_id is nullable, and the statement restates it as tinyint NOT NULL/],
    ['with a default', "tinyint NOT NULL DEFAULT '0'", /mcp_grants\.user_id has the default "0", and the statement restates it as tinyint NOT NULL/],
    ['of another type', 'smallint NOT NULL', /mcp_grants\.user_id is smallint, not tinyint/],
    ['unsigned', 'tinyint unsigned NOT NULL', /mcp_grants\.user_id is tinyint unsigned, not tinyint/],
  ])('mcp_grants.user_id %s: NO-GO in CHECK and in --apply, and none of the seven comments is rewritten', async (_name, ddl, says) => {
    await q(`ALTER TABLE mcp_grants MODIFY COLUMN user_id ${ddl} COMMENT ?`, [GRANT_USER.old]);
    const before = await snapshot();
    for (const apply of [false, true]) {
      const t = tap();
      const r = await run(t, apply);
      expect([r.ok, r.changed, r.line]).toEqual([false, [], 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.']);
      expect(r.out).toMatch(says);
      expect(writes(t)).toEqual([]);
    }
    expect(await snapshot()).toEqual(before);
  });

  test('user_id out of its key: refused (not the table this was written for)', async () => {
    await q('ALTER TABLE mcp_grants DROP KEY idx_mcp_grants_user');
    const r = await run(conn, true);
    expect(r.ok).toBe(false);
    expect(r.out).toContain('  ✗ mcp_grants.user_id has the key "", not "MUL"');
    expect(await seven()).toEqual(OLD);
  });

  test.each([
    ['mcp_snippets.withdrawn_at with a default', "ALTER TABLE mcp_snippets MODIFY COLUMN withdrawn_at datetime DEFAULT '2000-01-01 00:00:00' COMMENT ?", WITHDRAWN.old, /mcp_snippets\.withdrawn_at has the default "2000-01-01 00:00:00", and the statement restates it as datetime DEFAULT NULL/],
    ['mcp_snippets.review_started_at as a timestamp', 'ALTER TABLE mcp_snippets MODIFY COLUMN review_started_at timestamp NULL DEFAULT NULL COMMENT ?', REVIEW_STARTED.old, /mcp_snippets\.review_started_at is timestamp, not datetime/],
    ['mcp_snippet_openers.owner_user_id as a tinyint', 'ALTER TABLE mcp_snippet_openers MODIFY COLUMN owner_user_id tinyint NOT NULL COMMENT ?', OPENERS_OWNER.old, /mcp_snippet_openers\.owner_user_id is tinyint, not int/],
  ])('%s: NO-GO, and none of the seven comments is rewritten', async (_name, bend, comment, says) => {
    await q(bend, [comment]);
    const before = await snapshot();
    const t = tap();
    const r = await run(t, true);
    expect([r.ok, r.changed, r.line]).toEqual([false, [], 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.']);
    expect(r.out).toMatch(says);
    expect(writes(t)).toEqual([]);
    expect(await snapshot()).toEqual(before);
  });

  test('a comment that is neither text is refused, in CHECK and in --apply, and left as it is — with the other six', async () => {
    await q("ALTER TABLE mcp_snippet_openers COMMENT = 'somebody wrote this by hand'");
    for (const apply of [false, true]) {
      const t = tap();
      const r = await run(t, apply);
      expect([r.ok, r.changed]).toEqual([false, []]);
      expect(r.out).toContain('  ✗ mcp_snippet_openers (table) carries a comment that is neither the old text nor the new one — read it before changing it: "somebody wrote this by hand"');
      expect(writes(t)).toEqual([]);
    }
    expect(await seven()).toEqual([OLD[0], OLD[1], 'somebody wrote this by hand', ...OLD.slice(3)]);
  });

  test('a missing table: refused, nothing written', async () => {
    await q('DROP TABLE mcp_snippet_openers');
    const t = tap();
    const r = await run(t, true);
    expect([r.ok, r.changed]).toEqual([false, []]);
    expect(r.out).toContain('  ✗ the table mcp_snippet_openers does not exist in this database');
    expect(writes(t)).toEqual([]);
    // nothing was written on the two tables that are there: their five comments, read straight from the engine
    const col = async (table, name) => (await q('SELECT COLUMN_COMMENT AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, name]))[0].c;
    expect([await col('mcp_snippets', 'user_id'), await col('mcp_snippets', 'withdrawn_at'), await col('mcp_snippets', 'review_started_at'), await col('mcp_grants', 'user_id')])
      .toEqual([SNIP_USER.old, WITHDRAWN.old, REVIEW_STARTED.old, GRANT_USER.old]);
    expect((await q("SELECT TABLE_COMMENT AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_snippets'"))[0].c).toBe(SNIP_TABLE.old);
  });

  test('WHY the shape is asserted, first guard: with ALGORITHM=INSTANT written out the engine REFUSES a MODIFY that leaves NOT NULL out — NO-GO, nothing changed', async () => {
    // the script's own statement, with NOT NULL taken out on its way to the engine
    const bent = M.ALTERS[0].replace('tinyint NOT NULL COMMENT', 'tinyint COMMENT');
    expect(bent).not.toBe(M.ALTERS[0]);
    const before = await snapshot();
    const t = tap((s) => (s === M.ALTERS[0] ? bent : s));
    const r = await run(t, true);
    expect([r.ok, r.changed]).toEqual([false, []]);
    expect(t.sent.filter((s) => /^ALTER/.test(s))).toEqual([bent]);        // and nothing was sent after it
    expect(r.line).toMatch(/^NO-GO — could not rewrite the comment of mcp_snippets\.user_id: ER_ALTER_OPERATION_NOT_SUPPORTED ALGORITHM=INSTANT is not supported/);
    expect(r.line).toContain('A failed ALTER changes nothing. Nothing was changed.');
    expect(await snapshot()).toEqual(before);
  });

  test('WHY the shape is asserted, second guard: without the algorithm clause the same MODIFY makes the column nullable — and the read-back catches it', async () => {
    // NOT NULL and the algorithm both taken out: what a hand-typed MODIFY in a console would be
    const bent = M.ALTERS[0].replace('tinyint NOT NULL COMMENT', 'tinyint COMMENT').replace(/, ALGORITHM=INSTANT$/, '');
    const t = tap((s) => (s === M.ALTERS[0] ? bent : s));
    const r = await run(t, true);
    expect(r.ok).toBe(false);
    expect(t.sent.filter((s) => /^ALTER/.test(s))).toEqual([bent]);        // and nothing was sent after it
    expect(r.out).toMatch(/mcp_snippets changed beyond the comment of mcp_snippets\.user_id/);
    expect(r.line).toMatch(/^NO-GO — the result does not verify at mcp_snippets\.user_id \(above\)\. Statements this run sent: mcp_snippets\.user_id\. /);
    expect(r.out).not.toContain('  ✓ mcp_snippets.user_id');
    // the engine did what the statement said: the comment is the new one and the column is nullable now
    const [c] = await q("SELECT IS_NULLABLE AS n, COLUMN_COMMENT AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_snippets' AND COLUMN_NAME = 'user_id'");
    expect([c.n, c.c]).toEqual(['YES', SNIP_USER.new]);
    // and a re-run refuses that column instead of calling it done
    const again = await run(conn, true);
    expect([again.ok, again.changed]).toEqual([false, []]);
    expect(again.out).toContain('  ✗ mcp_snippets.user_id is nullable, and the statement restates it as tinyint NOT NULL');
  });

  test('lock_wait_timeout reaches the ALTER: behind an open transaction on the table it gives up after 5 s, NO-GO, and a re-run finishes', async () => {
    expect((await q('SELECT @@GLOBAL.lock_wait_timeout AS n'))[0].n).toBeGreaterThan(60);     // the server would wait far longer by itself (read only, never set)
    await o('START TRANSACTION');
    await o('SELECT COUNT(*) FROM mcp_grants');           // holds a shared metadata lock on mcp_grants until it ends
    const started = Date.now();
    const r = await run(conn, true);
    const took = Date.now() - started;
    expect((await q('SELECT @@SESSION.lock_wait_timeout AS n'))[0].n).toBe(5);
    expect([r.ok, r.changed]).toEqual([false, LABELS.slice(0, 3)]);
    expect(r.line).toMatch(/^NO-GO — could not rewrite the comment of mcp_grants\.user_id: ER_LOCK_WAIT_TIMEOUT .* A failed ALTER changes nothing\. Statements this run sent: mcp_snippets\.user_id, mcp_snippets \(table\), mcp_snippet_openers \(table\)\. /);
    expect(took).toBeGreaterThanOrEqual(4000);
    expect(took).toBeLessThan(20000);
    expect(r.line).toContain('Re-run node scripts/tenants.js migrate scripts/aiUserB2Comments.js (CHECK), then --apply.');
    expect(await seven()).toEqual([NEW[0], NEW[1], NEW[2], ...OLD.slice(3)]);       // and nothing after the refused statement was sent
    await o('ROLLBACK');
    const again = await run(conn, true);
    expect([again.ok, again.changed]).toEqual([true, LABELS.slice(3)]);
    expect(await seven()).toEqual(NEW);
  });

  // ── the two older scripts that hold the old texts ───────────────────────────
  const S3_DONE = 'GO — everything is in place; nothing to apply. Next: land + deploy snippet box S3.';
  const S4_DONE = 'GO — mcp_snippet_openers is in place as expected; nothing to apply. Next: land + deploy snippet box S4.';

  test('before this migration both older scripts find their own texts in place (the state they have always called done)', async () => {
    for (const apply of [false, true]) {
      const a = tap(); const b = tap();
      expect((await runOf(S3, a, apply)).line).toBe(S3_DONE);
      expect((await runOf(S4, b, apply)).line).toBe(S4_DONE);
      expect([writes(a), writes(b)]).toEqual([[], []]);
    }
    expect(await seven()).toEqual(OLD);
  });

  test('AFTER this migration: S3 CHECK and --apply say nothing to do and send no statement — the new comments are not written back to the old ones', async () => {
    await run(conn, true);
    const before = await snapshot();
    for (const apply of [false, true]) {
      const t = tap();
      const r = await runOf(S3, t, apply);
      expect([r.ok, r.did, r.line]).toEqual([true, [], S3_DONE]);
      expect(r.out).toContain('2. the two comments (table, withdrawn_at): as expected');
      expect(r.out).toContain('   left as it is — the later text of scripts/aiUserB2Comments.js is in place: the table, withdrawn_at, review_started_at');
      expect(r.out).not.toContain('Plan:');
      expect(writes(t)).toEqual([]);
    }
    expect(await snapshot()).toEqual(before);
    expect(await seven()).toEqual(NEW);
  });

  test('AFTER this migration: S4 CHECK and --apply are GO, the table is in place, nothing is sent', async () => {
    await run(conn, true);
    const before = await snapshot();
    for (const apply of [false, true]) {
      const t = tap();
      const r = await runOf(S4, t, apply);
      expect([r.ok, r.created, r.line]).toEqual([true, false, S4_DONE]);
      expect(r.out).toContain('mcp_snippet_openers: present, as expected');
      expect(r.out).toContain('   the later text of scripts/aiUserB2Comments.js is in place: the table, owner_user_id');
      expect(writes(t)).toEqual([]);
    }
    expect(await snapshot()).toEqual(before);
  });

  test.each([[[1]], [[4]], [[5]], [[1, 4]], [[4, 5]], [[2]], [[6]]])('HALF WAY through this migration (statements %j taken): both older scripts are still done, and send nothing', async (taken) => {
    for (const i of taken) await q(M.ALTERS[i]);
    const before = await seven();
    const a = tap(); const b = tap();
    expect((await runOf(S3, a, true)).line).toBe(S3_DONE);
    expect((await runOf(S4, b, true)).line).toBe(S4_DONE);
    expect([writes(a), writes(b)]).toEqual([[], []]);
    expect(await seven()).toEqual(before);
  });

  test('S3, one of its two comments neither text and the other the NEW one: its statement rewrites that one alone, and the new one stays', async () => {
    await run(conn, true);
    // the table comment is somebody's own; withdrawn_at holds this migration's text
    await q("ALTER TABLE mcp_snippets COMMENT = 'as before S3'");
    const chk = await runOf(S3, conn, false);
    expect(chk.line).toBe('GO — CHECK passed, nothing written. Next: node scripts/mcpSnippetsS3Migrate.js --apply');
    expect(chk.out).toContain("2. the two comments (table, withdrawn_at): to do: rewrite (the table's only)");
    expect(chk.out).toContain(S3.commentSql({ withdrawn: false, table: true }));
    expect(chk.out).not.toContain('MODIFY COLUMN withdrawn_at');
    const t = tap();
    const r = await runOf(S3, t, true);
    expect([r.ok, r.did]).toEqual([true, [2]]);
    expect(writes(t)).toEqual([flat(S3.commentSql({ withdrawn: false, table: true }))]);
    expect(writes(t)[0]).not.toContain('MODIFY COLUMN');
    const now = await seven();
    expect([now[1], now[4], now[5]]).toEqual([S3.TABLE_COMMENT, WITHDRAWN.new, REVIEW_STARTED.new]);     // S3 wrote its own table text; the newer column text was not touched

    // the mirror: withdrawn_at is somebody's own, the table holds this migration's text
    await q(M.ALTERS[1]);
    await q("ALTER TABLE mcp_snippets MODIFY COLUMN withdrawn_at datetime DEFAULT NULL COMMENT 'as before S3'");
    const t2 = tap();
    const r2 = await runOf(S3, t2, true);
    expect([r2.ok, r2.did]).toEqual([true, [2]]);
    expect(writes(t2)).toEqual([flat(S3.commentSql({ withdrawn: true, table: false }))]);
    expect(writes(t2)[0]).not.toContain(' COMMENT=');
    const then = await seven();
    expect([then[1], then[4]]).toEqual([SNIP_TABLE.new, S3.WITHDRAWN_COMMENT]);
    // and this migration then finishes the one S3 put back to its own text
    const fin = await run(conn, true);
    expect([fin.ok, fin.changed]).toEqual([true, [LABELS[4]]]);
    expect(await seven()).toEqual(NEW);
  });

  test('a THIRD text is still refused by both older scripts: review_started_at for S3, owner_user_id and the table for S4', async () => {
    await run(conn, true);
    await q("ALTER TABLE mcp_snippets MODIFY COLUMN review_started_at datetime DEFAULT NULL COMMENT 'somebody wrote this by hand'");
    const s3 = await runOf(S3, conn, true);
    expect([s3.ok, s3.did, s3.line]).toEqual([false, [], 'NO-GO — mcp_snippets is not in a state this script expects (above). Nothing was changed.']);
    expect(s3.out).toContain('  ✗ mcp_snippets.review_started_at comment differs from this file');
    await q("ALTER TABLE mcp_snippet_openers MODIFY COLUMN owner_user_id int NOT NULL COMMENT 'somebody wrote this by hand'");
    const s4 = await runOf(S4, conn, true);
    expect([s4.ok, s4.created, s4.line]).toEqual([false, false, 'NO-GO — mcp_snippet_openers is there with another shape (above); this script never alters a table. Nothing was changed.']);
    expect(s4.out).toContain('  ✗ mcp_snippet_openers.owner_user_id comment differs from the migration file');
    await q(M.ALTERS[6]);
    await q("ALTER TABLE mcp_snippet_openers COMMENT = 'somebody wrote this by hand'");
    const s4b = await runOf(S4, conn, false);
    expect(s4b.ok).toBe(false);
    expect(s4b.out).toContain('  ✗ mcp_snippet_openers table comment differs from the migration file');
    // a shape problem beside a NEW comment is still a NO-GO: the later texts excuse nothing but themselves
    await q(M.ALTERS[2]);
    await q('ALTER TABLE mcp_snippet_openers ADD KEY extra_key (opener_user_id)');
    const s4c = await runOf(S4, conn, false);
    expect(s4c.ok).toBe(false);
    expect(s4c.out).toMatch(/unexpected index extra_key/);
  });
});
