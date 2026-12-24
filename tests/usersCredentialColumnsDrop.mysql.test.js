// tests/usersCredentialColumnsDrop.mysql.test.js
//
/**
 * scripts/usersCredentialColumnsDrop.js on REAL MySQL 8.4 — run() end to end on
 * one connection, CHECK and --apply. The live-code check is a stand-in here;
 * its own tests, and the script's paths without a database, are in
 * tests/usersCredentialColumnsDrop.test.js.
 *
 * GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE. Give it a DB of its own (the
 * name must end in _test): it drops and rebuilds users, user_secrets,
 * request_idempotency, workflow_steps and pages, and makes and drops two accounts.
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_usersecrets_c2_test npx jest tests/usersCredentialColumnsDrop.mysql.test.js
 *
 * The tables come from ref/database.sql as it stands; helpers/usersLegacyColumns
 * puts the three columns back once the dump no longer has them. Every name,
 * hash and token is made up.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const S = require('../scripts/usersCredentialColumnsDrop');
const { schemaFor } = require('./helpers/commsArchiveSchema');
const { withLegacyColumns } = require('./helpers/usersLegacyColumns');
const { checkTwinUrl } = require('./helpers/twinUrl');

// Judged ONCE, here (tests/helpers/twinUrl.js): refused, the suite is skipped — no hook runs, nothing connects.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[usersCredentialColumnsDrop.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only (it makes accounts).
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;

// The production foreign keys onto users, from the dump (schemaFor leaves constraints out).
const USERS_FKS = [...fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').matchAll(/^ALTER TABLE `(\w+)`\n((?: {2}ADD CONSTRAINT [^\n]*\n?)+)/gm)]
  .flatMap(([, t, body]) => body.split('\n').filter((l) => /REFERENCES `users` /.test(l)).map((l) => `ALTER TABLE \`${t}\` ${l.trim().replace(/[,;]$/, '')}`));

const MODE = 'NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const LIVE_OK = async () => ({ ok: true, detail: 'stand-in: the new code is live' });
const LONG_WAIT = 10;      // seconds; stands for the global default, a year: a script that sets none waits this out, and the suite still ends
const GRANTEE = "'yc_credrop_grantee'@'%'";
const LIMITED = 'yc_credrop_limited';

suite('dropping the credential columns of users — real engine', () => {
  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const columns = async () => (await q("SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' ORDER BY ORDINAL_POSITION")).map((r) => r.c);
  const comment = async () => (await q("SELECT COLUMN_COMMENT AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'password_version'"))[0].c;
  const indexes = async () => (await q("SELECT DISTINCT INDEX_NAME AS i FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' ORDER BY 1")).map((r) => r.i);
  const tableId = async () => Number((await q("SELECT TABLE_ID AS id FROM information_schema.INNODB_TABLES WHERE NAME = CONCAT(DATABASE(), '/users')"))[0].id);
  const children = async () => Number((await q('SELECT COUNT(*) AS n FROM request_idempotency'))[0].n);
  const everything = async () => JSON.stringify([await q('SELECT * FROM users ORDER BY user'), await q('SELECT * FROM user_secrets ORDER BY user'), await columns(), await indexes(), await comment()]);

  /** run() on one connection. before(sql, conn): called with each statement, on its way. */
  async function go({ before, ...opts } = {}) {
    const c = await pool.getConnection();
    const log = []; const sent = [];
    const conn = {
      beginTransaction: () => c.beginTransaction(), rollback: () => c.rollback(),
      query: async (o, p) => { const sql = typeof o === 'string' ? o : o.sql; sent.push(sql); if (before) await before(sql, c); return c.query(o, p); },
    };
    try { return { ...await S.run(conn, { live: LIVE_OK, log: (l) => log.push(l), ...opts }), log: () => log.join('\n'), sent }; } finally { await c.query(`SET SESSION lock_wait_timeout = ${LONG_WAIT}`); c.release(); }
  }
  const altered = (r) => r.sent.filter((s) => /^\s*(ALTER|UPDATE|DELETE|INSERT|DROP|CREATE)\b/i.test(s));

  async function clean() {
    for (const s of ['DROP TRIGGER IF EXISTS credrop_t', 'DROP VIEW IF EXISTS v_credrop', 'DROP PROCEDURE IF EXISTS p_credrop', 'DROP EVENT IF EXISTS e_credrop',
      'DROP TABLE IF EXISTS credrop_child', 'DROP TABLE IF EXISTS workflow_steps', 'DROP TABLE IF EXISTS pages', 'DROP TABLE IF EXISTS request_idempotency', 'DROP TABLE IF EXISTS user_secrets', 'DROP TABLE IF EXISTS users',
      `DROP USER IF EXISTS ${GRANTEE}`, `DROP USER IF EXISTS '${LIMITED}'@'%'`]) await q(s);
  }

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 4, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${MODE},NO_AUTO_VALUE_ON_ZERO', lock_wait_timeout = ${LONG_WAIT}`));     // the live row 0 exists
  });
  afterAll(async () => { if (pool) { await clean(); await pool.end(); } });

  beforeEach(async () => {
    await clean();
    const s = schemaFor(['users', 'user_secrets', 'request_idempotency']);
    for (const sql of [...s.creates, ...s.alters]) await q(sql);
    for (const fk of USERS_FKS) await q(fk);
    await withLegacyColumns(q);
    await q(`ALTER TABLE users MODIFY COLUMN password_version int unsigned NOT NULL DEFAULT 0 COMMENT ${mysql.escape(S.VERSION_OLD)}`);
    await q(`INSERT INTO users (user, username, user_name, user_fname, user_lname, user_initials, user_auth, ringcentral, roles, password_version, password_hash, reset_token) VALUES
      (0, 'automations', 'Automations', 'A', 'x', 'XX', 'authorized', 0, 'automation', 0, NULL, NULL),
      (6, 'root.person', 'Root', 'R', 'x', 'XX', 'authorized', 0, 'it,su', 4, 'not-a-real-hash-6-old', NULL),
      (7, 'staff.person', 'Staff', 'S', 'x', 'XX', 'authorized', 0, 'staff', 1, 'not-a-real-hash-7', 'NotARealLinkInUsers')`);
    await q("INSERT INTO user_secrets (user, password_hash) VALUES (0, NULL), (6, 'not-a-real-hash-6'), (7, 'not-a-real-hash-7')");   // 6 has a new password since
    await q("INSERT INTO request_idempotency (user_id, scope, idem_key) VALUES (6, 'fixture', 'k1'), (7, 'fixture', 'k2')");
  });

  test('the frozen definitions are the ones the dump has or had; the foreign key is there', async () => {
    const st = await S.readState(await pool);
    expect(S.plan(st).problems).toEqual([]);
    expect([st.left, st.index, st.people]).toEqual([S.COLUMNS, true, { n: 3, missing: 0 }]);
    expect(USERS_FKS).toEqual([expect.stringMatching(/^ALTER TABLE `request_idempotency` ADD CONSTRAINT .* ON DELETE CASCADE$/)]);
    await expect(q("INSERT INTO request_idempotency (user_id, scope, idem_key) VALUES (55, 'fixture', 'k3')")).rejects.toMatchObject({ code: 'ER_NO_REFERENCED_ROW_2' });
  });

  test('CHECK: GO, names --apply, writes nothing — though the values of the two tables differ', async () => {
    const before = await everything();
    const r = await go();
    expect([r.ok, r.state, r.line]).toEqual([true, 'check', expect.stringMatching(/^CHECK OK — GO\. Next: node scripts\/usersCredentialColumnsDrop\.js --apply — after it no build .* no way back$/)]);
    expect(r.sent.every((s) => /^\s*(\/\*.*?\*\/\s*)?(SELECT|SHOW GRANTS)\b/.test(s))).toBe(true);
    expect(await everything()).toBe(before);
    expect(r.log()).not.toMatch(/not-a-real-hash|NotARealLink|\.person/);
  });

  test('--apply: the three and their index go in one rebuild, the comment is corrected, everything else is as before; a second run does nothing', async () => {
    const [cols, id] = [await columns(), await tableId()];
    const people = () => q('SELECT user, username, roles, password_version FROM users ORDER BY user');
    const before = [await people(), await q('SELECT * FROM user_secrets ORDER BY user')];
    const r = await go({ apply: true });
    expect([r.ok, r.state]).toEqual([true, 'applied-now']);
    expect(r.sent.filter((s) => /^ALTER/.test(s))).toEqual([S.SQL.drop, S.SQL.comment]);
    expect(r.sent.indexOf(S.SQL.lockWait)).toBeGreaterThan(-1);
    expect(r.sent.indexOf(S.SQL.lockWait)).toBeLessThan(r.sent.indexOf(S.SQL.drop));
    expect(await columns()).toEqual(cols.filter((c) => !S.COLUMNS.includes(c)));
    expect([await comment(), (await indexes()).includes(S.INDEX)]).toEqual([S.VERSION_NEW, false]);
    expect([await people(), await q('SELECT * FROM user_secrets ORDER BY user')]).toEqual(before);     // the smoke's +1 was rolled back
    expect(await tableId()).not.toBe(id);                               // rebuilt — not a metadata-only drop
    expect(await children()).toBe(2);
    await q('DELETE FROM users WHERE user = 7');                        // the foreign key still works on the rebuilt table
    expect(await children()).toBe(1);
    expect(r.log()).not.toMatch(/not-a-real-hash|NotARealLink|\.person/);
    const again = await go({ apply: true, live: async () => { throw new Error('not consulted'); } });
    expect([again.ok, again.state, altered(again)]).toEqual([true, 'applied', []]);
  });

  test.each([
    ['a user with no user_secrets row', ['DELETE FROM user_secrets WHERE user = 6'], /1 of 3 users have no user_secrets row/],
    ['no user_secrets table', ['DROP TABLE user_secrets'], /user_secrets is not there/],
    ['a user_secrets table of another shape', ['ALTER TABLE user_secrets DROP COLUMN reset_expires'], /user_secrets is not there with its columns/],
    ['one column already gone', ['ALTER TABLE users DROP COLUMN reset_expires'], /only password_hash, reset_token left/],
    ['a column of another type', ['ALTER TABLE users MODIFY COLUMN password_hash varchar(300) NULL'], /users\.password_hash COLUMN_TYPE is "varchar\(300\)"/],
    ['no password_version', ['ALTER TABLE users DROP COLUMN password_version'], /password_version is not there/],
    ['another comment on password_version', ["ALTER TABLE users MODIFY COLUMN password_version int unsigned NOT NULL DEFAULT 0 COMMENT 'a later one'"], /someone changed it/],
    ['a trigger naming one', ['CREATE TRIGGER credrop_t BEFORE UPDATE ON users FOR EACH ROW SET NEW.reset_token = OLD.reset_token'], /trigger credrop_t \(on users\)/],
    ['a view', ['CREATE VIEW v_credrop AS SELECT user, password_hash FROM users'], /view v_credrop/],
    ['a routine', ['CREATE PROCEDURE p_credrop() SELECT reset_expires FROM users'], /routine p_credrop/],
    ['an event', ['CREATE EVENT e_credrop ON SCHEDULE EVERY 1 DAY DISABLE DO UPDATE users SET reset_token = NULL'], /event e_credrop/],
    ['a generated column', ['ALTER TABLE users ADD COLUMN gen_x int GENERATED ALWAYS AS (char_length(password_hash)) VIRTUAL'], /generated column users\.gen_x/],
    ['a CHECK', ['ALTER TABLE users ADD CONSTRAINT chk_credrop CHECK (reset_token IS NULL OR char_length(reset_token) > 3)'], /CHECK constraint chk_credrop/],
    ['another index', ['ALTER TABLE users ADD KEY ix_credrop (user_auth, reset_expires)'], /index ix_credrop/],
    ['an index on an expression', ['ALTER TABLE users ADD KEY ix_credrop ((char_length(password_hash)))'], /index ix_credrop/],
    ['a trigger that takes every column of users', ['CREATE TRIGGER credrop_t AFTER UPDATE ON user_secrets FOR EACH ROW INSERT INTO request_idempotency (user_id, scope, idem_key) SELECT u.user, \'x\', UUID() FROM (SELECT * FROM users) u LIMIT 1'], /trigger credrop_t \(on user_secrets\) — it names users together with a \*/],
    ['a routine that does', ['CREATE PROCEDURE p_credrop() SELECT * FROM users'], /routine p_credrop — it names users together/],
    ['an event that does', ['CREATE EVENT e_credrop ON SCHEDULE EVERY 1 DAY DISABLE DO CREATE TABLE x AS SELECT * FROM users'], /event e_credrop — it names users together/],
    ['a routine with TABLE users', ['CREATE PROCEDURE p_credrop() TABLE users'], /routine p_credrop — it names users together with a \*, TABLE or NATURAL/],
    ['a routine with a NATURAL JOIN', ['CREATE PROCEDURE p_credrop() SELECT user FROM user_secrets NATURAL JOIN users'], /routine p_credrop — it names users together/],
    ['a foreign key', ["CREATE TABLE credrop_child (tok varchar(64) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin, FOREIGN KEY fk_credrop (tok) REFERENCES users (reset_token))"], /foreign key credrop_child_ibfk_1|foreign key fk_credrop/],
    ['a stored definition', ['CREATE TABLE workflow_steps (id int PRIMARY KEY, config json)', `INSERT INTO workflow_steps VALUES (1, '{"sql":"SELECT user_name FROM users"}'), (2, '{"sql":"SELECT Password_Hash FROM users"}')`], /stored definition workflow_steps\.config \(1 row\(s\)[\s\S]*\n {4}SELECT `id` FROM `workflow_steps` WHERE /],
  ])('%s → NO-GO, CHECK and --apply alike, nothing changed', async (_n, make, says) => {
    const c = await pool.getConnection();
    try {
      await c.query('SET SESSION restrict_fk_on_non_standard_key = OFF');      // reset_token's index is not unique
      for (const sql of make) await c.query(sql);
    } finally { await c.query('SET SESSION restrict_fk_on_non_standard_key = ON'); c.release(); }
    const cols = await columns();
    for (const apply of [false, true]) {
      const r = await go({ apply });
      expect([apply, r.ok, r.state, altered(r)]).toEqual([apply, false, 'blocked', []]);
      expect(r.log()).toMatch(says);
      expect(r.line).toMatch(/^NO-GO — \d+ problem\(s\) above\. Nothing was changed\. Once they are settled: node scripts\/usersCredentialColumnsDrop\.js$/);
    }
    expect(await columns()).toEqual(cols);
  });

  test('names that only contain one are not hits', async () => {
    await q('CREATE TABLE workflow_steps (id int PRIMARY KEY, config json)');
    await q(`INSERT INTO workflow_steps VALUES (1, '{"a":"password_hashes","b":"my_reset_token","c":"reset_expires_at","d":"password_version"}')`);
    await q('CREATE TRIGGER credrop_t BEFORE UPDATE ON users FOR EACH ROW SET NEW.password_version = NEW.password_version');
    const r = await go({ apply: true });
    expect([r.ok, r.state]).toEqual([true, 'applied-now']);
    expect((await q('UPDATE users SET user_name = user_name WHERE user = 6')).affectedRows).toBe(1);      // the trigger still fires
  });

  test('the new code not confirmed live → NO-GO, nothing changed', async () => {
    const before = await everything();
    const r = await go({ apply: true, live: async () => ({ ok: false, detail: 'an older build' }) });
    expect([r.ok, r.state, altered(r)]).toEqual([false, 'blocked', []]);
    expect(await everything()).toBe(before);
  });

  test('a person left without a row between CHECK and the write → NO-GO changed, nothing dropped', async () => {
    const r = await go({ apply: true, before: async (sql) => { if (sql === S.SQL.lockWait) await q('DELETE FROM user_secrets WHERE user = 7'); } });
    expect([r.ok, r.state, altered(r)]).toEqual([false, 'changed', []]);
    expect((await columns()).filter((c) => S.COLUMNS.includes(c))).toHaveLength(3);
  });

  test('stopped between the two ALTERs: CHECK says what is left, the next --apply writes the comment alone', async () => {
    const cut = await go({ apply: true, before: (sql) => { if (sql === S.SQL.comment) throw new Error('connection lost'); } });
    expect([cut.ok, cut.state, cut.line]).toEqual([false, 'stopped-dropped', 'NO-GO — the columns ARE dropped; the comment on users.password_version failed (connection lost). Rerun to finish: node scripts/usersCredentialColumnsDrop.js --apply']);
    expect([(await columns()).filter((c) => S.COLUMNS.includes(c)), await comment()]).toEqual([[], S.VERSION_OLD]);
    const check = await go();
    expect([check.ok, check.state, /already dropped; the comment on password_version: to rewrite/.test(check.log())]).toEqual([true, 'check', true]);
    const r = await go({ apply: true });
    expect([r.ok, r.state, r.sent.filter((s) => /^ALTER/.test(s))]).toEqual([true, 'applied-now', [S.SQL.comment]]);
    expect(await comment()).toBe(S.VERSION_NEW);
    expect((await go()).state).toBe('applied');
  });

  test('lock_wait_timeout is real: a transaction holding users makes the ALTER fail in ~5 s with everything still there, and the next --apply finishes', async () => {
    const holder = await pool.getConnection();
    let no; let took;
    try {
      await holder.query('START TRANSACTION');
      await holder.query('SELECT * FROM users LIMIT 1');                 // a shared metadata lock until commit
      const t0 = Date.now();
      no = await go({ apply: true });
      took = Date.now() - t0;
    } finally { await holder.query('COMMIT'); holder.release(); }
    expect([no.ok, no.state]).toEqual([false, 'stopped']);
    expect(no.line).toMatch(/^NO-GO — the DROP failed \(ER_LOCK_WAIT_TIMEOUT: .*\. The columns are NOT dropped\./);
    expect(took).toBeGreaterThan(4000);
    expect(took).toBeLessThan(9000);
    expect((await columns()).filter((c) => S.COLUMNS.includes(c))).toHaveLength(3);
    expect((await go({ apply: true })).state).toBe('applied-now');
  }, 30000);

  test('column grants on the dropped names: counted, with what to run as root; none → nothing to do', async () => {
    await q(`CREATE USER ${GRANTEE} IDENTIFIED BY 'scratch-only-not-a-secret'`);
    await q(`GRANT SELECT (user, username, reset_token) ON users TO ${GRANTEE}`);
    const r = await go({ apply: true });
    expect([r.ok, r.state]).toEqual([true, 'applied-now']);
    expect(r.log()).toMatch(/column grants: 1 still name the three\n {2}as root: {2}SELECT Db, User, Host, Column_name FROM mysql\.columns_priv WHERE Db = '[\s\S]*reportGrantUserProvision\.js --apply --rotate/);
    expect(r.line).toMatch(/clean up the 1 column grant\(s\) above\.$/);
    await q(`DROP USER ${GRANTEE}`);
    const again = await go();
    expect(again.log()).toMatch(/column grants: none name the three/);
    expect(again.line).toBe('ALREADY APPLIED — GO. Nothing to do; the next commit regenerates ref/database.sql.');
  });

  test('an account that cannot read the grants table or a routine: the first is said with the GO, the second is a NO-GO', async () => {
    const [{ db }] = await q('SELECT DATABASE() AS db');
    await q(`CREATE USER '${LIMITED}'@'%' IDENTIFIED BY 'scratch-only-not-a-secret'`);
    await q(`GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, DROP, INDEX, REFERENCES, EXECUTE, TRIGGER, EVENT, SHOW VIEW ON \`${db}\`.* TO '${LIMITED}'@'%'`);
    const c = await mysql.createConnection({ ...TWIN.config, user: LIMITED, password: 'scratch-only-not-a-secret', timezone: 'Z' });   // secret-scan: allow
    try {
      await q('CREATE PROCEDURE p_credrop() SELECT 1');
      const log = [];
      const no = await S.run(c, { live: LIVE_OK, log: (l) => log.push(l) });
      expect([no.state, /routine p_credrop — its definition is not readable/.test(log.join('\n'))]).toEqual(['blocked', true]);
      await q('DROP PROCEDURE p_credrop');
      const r = await S.run(c, { apply: true, live: LIVE_OK, log: (l) => log.push(l) });
      expect([r.ok, r.state]).toEqual([true, 'applied-now']);
      expect(log.join('\n')).toMatch(/column grants: this account cannot read mysql\.columns_priv/);
      expect(r.line).toMatch(/Then, as root, the column-grant query above \(an empty answer = nothing to do\)\.$/);
    } finally { await c.end(); }
  });

  test('the query printed for a stored definition finds its row, by key', async () => {
    await q('CREATE TABLE workflow_steps (id int PRIMARY KEY, config json)');
    await q(`INSERT INTO workflow_steps VALUES (1, '{"sql":"SELECT user_name FROM users"}'), (2, '{"sql":"SELECT Password_Hash FROM users"}')`);
    const line = (await go()).log().split('\n').find((l) => /^ {4}SELECT /.test(l));
    expect(await q(line)).toEqual([{ id: 2 }]);
  });

  // JSON read as text spells a control character out, so the character before the name can be a letter
  test('a name after an escape, in a JSON column and in a text column holding JSON: found, by the count and by the printed query; part of a longer name is not', async () => {
    const leads = ['\n', '\t', '\r\n', '\b', '\f', '\u0001', '\u000b', '\u001f', '%20', '%0A', '%250a'];
    const longer = ['my_reset_token', 'reset_token_sent', 'inreset_token', 'password_hashes', '\nmy_reset_expires', '\nreset_expires_at'];
    await q('CREATE TABLE workflow_steps (id int PRIMARY KEY, config json, error_policy mediumtext)');
    const put = async (text) => { await q('DELETE FROM workflow_steps'); await q('INSERT INTO workflow_steps VALUES (1, ?, ?)', [text, text]); };
    const seen = async (c) => [Number((await q(S.defCountSql('workflow_steps', c), [S.DEF_PATTERN]))[0].n), (await q(S.findSql('workflow_steps', c, ['id']))).length];
    for (const lead of leads) for (const name of S.COLUMNS) for (const n of [name, name.toUpperCase()]) {
      await put(JSON.stringify({ sql: `SELECT user,${lead}${n} FROM users` }));
      for (const c of ['config', 'error_policy']) expect([lead, n, c, await seen(c)]).toEqual([lead, n, c, [1, 1]]);
    }
    for (const raw of ['\\v', '\\0', '\\x0a', '\\u000a']) {                  // code as text, not JSON
      await q('UPDATE workflow_steps SET error_policy = ?', [`a${raw}reset_token`]);
      expect([raw, await seen('error_policy')]).toEqual([raw, [1, 1]]);
    }
    for (const text of longer) {
      await put(JSON.stringify({ sql: text }));
      for (const c of ['config', 'error_policy']) expect([text, c, await seen(c)]).toEqual([text, c, [0, 0]]);
    }
    await put(JSON.stringify({ sql: 'SELECT user,\npassword_hash FROM users' }));
    expect((await go()).log()).toMatch(/stored definition workflow_steps\.config \(1 row/);
  });

  test('the plain look before the pattern is never narrower, whatever the connection compares by', async () => {
    await q('CREATE TABLE workflow_steps (id int PRIMARY KEY, config json, error_policy mediumtext CHARACTER SET utf8mb4 COLLATE utf8mb4_bin)');
    await q(`INSERT INTO workflow_steps VALUES (1, '{"x":"Password_HASH"}', 'RESET_Token')`);
    const c = await pool.getConnection();
    try {
      for (const coll of ['utf8mb4_bin', 'utf8mb4_general_ci', 'utf8mb4_0900_ai_ci']) {
        await c.query(`SET NAMES utf8mb4 COLLATE ${coll}`);
        for (const col of ['config', 'error_policy']) {
          expect([coll, col, Number((await c.query(S.defCountSql('workflow_steps', col), [S.DEF_PATTERN]))[0][0].n)]).toEqual([coll, col, 1]);
          expect([coll, col, Number((await c.query(S.defLooseSql('workflow_steps', col)))[0][0].n)]).toEqual([coll, col, 1]);
        }
      }
    } finally { c.destroy(); }
  });

  test('3 MB of text: without the names GO, soon; with one deep inside, found; too many near misses to match, the plain look decides', async () => {
    await q('CREATE TABLE pages (id int PRIMARY KEY, html longtext)');
    const html = '<div class="x">A few words, {{contacts.name}} &amp; more</div>\n'.repeat(50_000);
    expect(html.length).toBeGreaterThan(3_000_000);
    const put = (text) => q('REPLACE INTO pages VALUES (1, ?)', [text]);
    await put(html);
    const t0 = Date.now();
    const clean = await go();
    expect(clean.state).toBe('check');
    expect(clean.sent.filter((x) => x === S.defLooseSql('pages', 'html'))).toEqual([]);      // the pattern was never tried on it
    expect(Date.now() - t0).toBeLessThan(10_000);
    await put(`${html}<b>{{users.reset_token}}</b>${html}`);
    const hit = await go();
    expect(hit.state).toBe('blocked');
    expect(hit.log()).toMatch(/stored definition pages\.html \(1 row\(s\)/);
    expect(await q(hit.log().split('\n').find((l) => /^ {4}SELECT /.test(l)))).toEqual([{ id: 1 }]);
    await put('my_reset_tokens in password_hashes '.repeat(90_000));
    const near = await go();
    expect(near.state).toBe('blocked');
    expect(near.log()).toMatch(/stored definition pages\.html \(1 row\(s\); too long for MySQL/);
    expect(await q(near.log().split('\n').find((l) => /^ {4}SELECT /.test(l)))).toEqual([{ id: 1 }]);
    const page = html.slice(0, 300_000);                               // an ordinary long page is still read by whole names
    await put(`${page}my_reset_token${page}`);
    expect((await go()).state).toBe('check');
    await put(`${page} reset_token${page}`);
    expect((await go()).log()).toMatch(/stored definition pages\.html \(1 row\(s\)\)/);
  }, 30000);

  test('two schema grants that both fit are not added up: ALL on one spelling and less on the other, a trigger planted → NO-GO', async () => {
    const [{ db }] = await q('SELECT DATABASE() AS db');
    await q(`CREATE USER '${LIMITED}'@'%' IDENTIFIED BY 'scratch-only-not-a-secret'`);
    await q(`GRANT ALL PRIVILEGES ON \`${db}\`.* TO '${LIMITED}'@'%'`);
    await q(`GRANT SELECT, SHOW VIEW, EVENT, EXECUTE ON \`${db.replace(/_/g, '\\_')}\`.* TO '${LIMITED}'@'%'`);
    await q('CREATE TRIGGER credrop_t BEFORE UPDATE ON users FOR EACH ROW SET NEW.reset_token = OLD.reset_token');
    const c = await mysql.createConnection({ ...TWIN.config, user: LIMITED, password: 'scratch-only-not-a-secret', timezone: 'Z' });   // secret-scan: allow
    const log = [];
    try { for (const apply of [false, true]) expect((await S.run(c, { apply, live: LIVE_OK, log: (l) => log.push(l) })).state).toBe('blocked'); } finally { await c.end(); }
    expect(log.join('\n')).toMatch(/does not show one plain grant \(/);
    expect((await columns()).filter((x) => S.COLUMNS.includes(x))).toHaveLength(3);
  });

  // information_schema leaves out what an account has no privilege on, without a word
  const EVERY = ['SELECT', 'SHOW VIEW', 'TRIGGER', 'EVENT', 'EXECUTE'];
  test.each([
    ['TRIGGER', 'CREATE TRIGGER credrop_t BEFORE UPDATE ON users FOR EACH ROW SET NEW.reset_token = OLD.reset_token', 'triggers', 'TRIGGER'],
    ['EVENT', 'CREATE EVENT e_credrop ON SCHEDULE EVERY 1 DAY DISABLE DO UPDATE users SET reset_token = NULL', 'events', 'EVENT'],
    ['EXECUTE', 'CREATE PROCEDURE p_credrop() SELECT reset_expires FROM users', 'routines', 'one of EXECUTE'],
  ])('an account without %s does not see what is planted → NO-GO that says so, nothing dropped; shown the lot it is not stopped for that', async (without, plant, key, says) => {
    const [{ db }] = await q('SELECT DATABASE() AS db');
    const rest = 'INSERT, UPDATE, DELETE, CREATE, ALTER, DROP, INDEX, REFERENCES';
    await q(`CREATE USER '${LIMITED}'@'%' IDENTIFIED BY 'scratch-only-not-a-secret'`);
    await q(`GRANT ${rest}, ${EVERY.filter((p) => p !== without).join(', ')} ON \`${db}\`.* TO '${LIMITED}'@'%'`);
    await q(plant);
    const as = async (apply) => {
      const c = await mysql.createConnection({ ...TWIN.config, user: LIMITED, password: 'scratch-only-not-a-secret', timezone: 'Z' });   // secret-scan: allow
      const log = [];
      try { return { hidden: (await c.query(S.SQL[key]))[0].length === 0, ...await S.run(c, { apply, live: LIVE_OK, log: (l) => log.push(l) }), log: log.join('\n') }; } finally { await c.end(); }
    };
    for (const apply of [false, true]) {
      const r = await as(apply);
      expect([r.hidden, r.state]).toEqual([true, 'blocked']);              // hidden: the sweep alone would have said GO
      expect(r.log).toContain(`does not show ${says}`);
      expect((await columns()).filter((c) => S.COLUMNS.includes(c))).toHaveLength(3);
    }
    await q(`GRANT ${without} ON \`${db}\`.* TO '${LIMITED}'@'%'`);
    const r = await as(false);
    expect([r.hidden, /does not show/.test(r.log), r.state]).toEqual([false, false, 'blocked']);     // now it is seen
  });

  test('ALL PRIVILEGES on the schema is enough, and the server spells it as lacking() reads it', async () => {
    const [{ db }] = await q('SELECT DATABASE() AS db');
    await q(`CREATE USER '${LIMITED}'@'%' IDENTIFIED BY 'scratch-only-not-a-secret'`);
    for (const name of [db, db.replace(/_/g, '\\_')]) {
      await q(`GRANT ALL PRIVILEGES ON \`${name}\`.* TO '${LIMITED}'@'%'`);
      const c = await mysql.createConnection({ ...TWIN.config, user: LIMITED, password: 'scratch-only-not-a-secret', timezone: 'Z' });   // secret-scan: allow
      try { expect([name, (await S.run(c, { live: LIVE_OK, log: () => {} })).state]).toEqual([name, 'check']); } finally { await c.end(); }
      await q(`REVOKE ALL PRIVILEGES ON \`${name}\`.* FROM '${LIMITED}'@'%'`);
    }
  });
});
