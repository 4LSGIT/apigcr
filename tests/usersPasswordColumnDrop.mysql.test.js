// tests/usersPasswordColumnDrop.mysql.test.js
//
/**
 * scripts/usersPasswordColumnDrop.js on REAL MySQL — run end to end on one
 * connection, CHECK and --apply, against the live shape; and
 * routes/admin.users.js's INSERT run on both sides of the drop.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_pwcol_test npx jest tests/usersPasswordColumnDrop.mysql.test.js --runInBand
 * The database name must end in _test; this suite DROPS and recreates `users`
 * in it from ref/database.sql (putting `password` back after allow_sms once
 * the regenerated dump no longer has it). Sessions run the LIVE global
 * sql_mode. Every "password" below is a made-up fixture string.
 *
 * WHAT IS LOCKED
 *   - the INSERT, as shipped, works WITH the column and WITHOUT it;
 *   - CHECK writes nothing and says GO; --apply clears and drops the column,
 *     REBUILDING the table (a new InnoDB table id — an INSTANT drop would keep
 *     the id and leave the old values in the pages), keeps every other column
 *     and row (the hashes included), and a second run is a no-op GO;
 *   - a user holding a value with no hash, a trigger or a view naming the
 *     column → NO-GO, nothing changed (the sweep reads real information_schema
 *     bodies); a trigger that names only password_hash is not a hit;
 *   - the production foreign key is there (request_idempotency → users): the
 *     child's rows survive the rebuild and the cascade still works after it;
 *     a stored definition (workflow_steps.config) that says "password" → NO-GO;
 *   - lock_wait_timeout = 5 is real: an open transaction holding a metadata
 *     lock on users makes the ALTER fail fast — after the clear, so the column
 *     is still there, empty — and the next --apply finishes the job.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const S = require('../scripts/usersPasswordColumnDrop');

const { checkTwinUrl } = require('./helpers/twinUrl');
const { withLegacyColumns } = require('./helpers/usersLegacyColumns');   // users as it stood when the script ran

// Judged ONCE, here (tests/helpers/twinUrl.js): refused, the suite is skipped — no hook runs, nothing connects.
// Nothing in the describe body below dereferences TWIN.config outside a hook or a test.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[usersPasswordColumnDrop.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const ROOT = path.join(__dirname, '..');
const LIVE_MODE = 'NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const LIVE_OK = async () => ({ ok: true, detail: 'stand-in: the new backend is live' });
const quiet = { log: () => {} };

/** CREATE TABLE + its ALTER blocks for one table, from ref/database.sql — line-based (COMMENTs hold ';'). */
function cloneDdl(sqlText, table) {
  const lines = sqlText.split('\n'), out = [];
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i];
    if (head === 'CREATE TABLE `' + table + '` (' || head === 'ALTER TABLE `' + table + '`') {
      const blk = [head];
      const end = head.startsWith('CREATE') ? /^\) ENGINE=.*;$/ : /;$/;
      while (!end.test(lines[i])) blk.push(lines[++i]);
      out.push(blk.join('\n').replace(/;$/, ''));
    }
  }
  if (!out.length || !out[0].startsWith('CREATE')) throw new Error('no DDL for ' + table);
  return out;
}

// routes/admin.users.js's INSERT, as shipped, and a parameter row for it (17 fields + the hash)
const ROUTE = fs.readFileSync(path.join(ROOT, 'routes', 'admin.users.js'), 'utf8');
const INSERT = ROUTE.match(/`(INSERT INTO users[\s\S]*?)`/)[1];
const insertParams = (n) => [`new${n}`, 1, null, `New${n}`, 'New', 'User', 'NU', 'authorized', 'staff', null, null, null, null,
  0, 0, 0, null];   // the hash is not in it: lib/userSecrets.js createCredentials
const SEED = [[0, 'Automations', 'automation'], [1, 'Stuart', 'admin,staff,attorney'], [3, 'Rivka', 'staff'],
  [5, 'Shoshana', 'staff'], [6, 'Fred', 'it,admin,form_dev,su'], [22, 'Rena', 'staff']];

d('dropping users.password on real MySQL', () => {
  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const one = () => pool.getConnection();
  const columns = async () => (await q("SELECT COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() " +
    "AND TABLE_NAME = 'users' ORDER BY ORDINAL_POSITION")).map((r) => r.c);
  const hasCol = async () => (await columns()).includes('password');
  const tableId = async () => Number((await q("SELECT TABLE_ID AS id FROM information_schema.INNODB_TABLES WHERE NAME = CONCAT(DATABASE(), '/users')"))[0].id);
  const kept = () => q('SELECT `user`, username, user_name, roles, password_hash FROM users ORDER BY `user`');
  const held = async () => Number((await q('SELECT COALESCE(SUM(password IS NOT NULL), 0) AS n FROM users'))[0].n);

  async function rebuild() {
    await q('DROP TRIGGER IF EXISTS pwdrop_t');
    await q('DROP VIEW IF EXISTS v_pwdrop');
    await q('DROP TABLE IF EXISTS `workflow_steps`');
    await q('DROP TABLE IF EXISTS `request_idempotency`');
    await q('DROP TABLE IF EXISTS `users`');
    const dump = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8');
    for (const st of cloneDdl(dump, 'users')) await q(st);
    // the production child: request_idempotency.user_id → users.user ON DELETE CASCADE (the only FK naming users)
    const child = cloneDdl(dump, 'request_idempotency');
    expect(child.some((st) => /FOREIGN KEY \(`user_id`\) REFERENCES `users` \(`user`\)/.test(st))).toBe(true);
    for (const st of child) await q(st);
    await withLegacyColumns(q);
    if (!await hasCol()) await q('ALTER TABLE `users` ADD COLUMN `password` varchar(255) NULL AFTER `allow_sms`');
    const sc = await one();
    await sc.query(`SET SESSION sql_mode = '${LIVE_MODE},NO_AUTO_VALUE_ON_ZERO'`);     // the live row 0 exists
    for (const [uid, name, roles] of SEED) {
      await sc.query("INSERT INTO users (username, user_name, user_fname, user_lname, user_initials, user_auth, `user`, ringcentral, password, password_hash, roles) " +
        "VALUES (?, ?, ?, 'x', 'XX', 'authorized', ?, 0, ?, ?, ?)", [name.toLowerCase(), name, name, uid, `fixture-plain-${uid}`, `fixture-hash-${uid}`, roles]);
    }
    await sc.query("INSERT INTO request_idempotency (user_id, scope, idem_key) VALUES (6, 'fixture', 'k1'), (3, 'fixture', 'k2')");
    sc.release();
  }
  const children = async () => Number((await q('SELECT COUNT(*) AS n FROM request_idempotency'))[0].n);
  async function runOn(opts) {
    const c = await one();
    try { return await S.run(c, { ...quiet, live: LIVE_OK, ...opts }); } finally { c.release(); }
  }

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 4, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}'`));
    expect((INSERT.match(/\?/g) || []).length).toBe(insertParams(0).length);
  });
  afterAll(async () => {
    if (!pool) return;
    // leave no child behind: a sibling twin sharing this *_test database rebuilds `users` and could not drop it under our FK
    await q('DROP TABLE IF EXISTS `workflow_steps`');
    await q('DROP TABLE IF EXISTS `request_idempotency`');
    await pool.end();
  });

  test('the shipped INSERT works with the column (it leaves it NULL) — then CHECK is GO and writes nothing', async () => {
    await rebuild();
    const r = await q(INSERT, insertParams(1));
    const [row] = await q('SELECT password IS NULL AS n, password_hash IS NULL AS h FROM users WHERE `user` = ?', [r.insertId]);
    expect([Number(row.n), Number(row.h)]).toEqual([1, 1]);
    const before = JSON.stringify(await q('SELECT * FROM users ORDER BY `user`'));
    const res = await runOn({});
    expect([res.ok, res.state]).toEqual([true, 'check']);
    expect(JSON.stringify(await q('SELECT * FROM users ORDER BY `user`'))).toBe(before);
    expect([await hasCol(), await held()]).toEqual([true, SEED.length]);
  });

  test('--apply clears and drops it by REBUILDING the table (every other column, row and hash kept); a second run is a no-op GO; the INSERT works without it', async () => {
    const cols = await columns(), rows = await kept(), id = await tableId();
    const res = await runOn({ apply: true });
    expect([res.ok, res.state]).toEqual([true, 'applied-now']);
    expect(await columns()).toEqual(cols.filter((c) => c !== 'password'));
    expect(await kept()).toEqual(rows);
    expect(rows.map((r) => r.password_hash)).toEqual([...SEED.map(([uid]) => `fixture-hash-${uid}`), null]);
    expect(await tableId()).not.toBe(id);                               // rebuilt — not a metadata-only drop
    expect(await children()).toBe(2);                                   // the FK child's rows survive the parent's rebuild
    await q('DELETE FROM users WHERE `user` = 3');                      // …and the FK still cascades from the rebuilt table
    expect(await children()).toBe(1);
    const again = await runOn({ apply: true });
    expect([again.ok, again.state]).toEqual([true, 'applied']);
    const r = await q(INSERT, insertParams(2));
    expect((await q('SELECT username FROM users WHERE `user` = ?', [r.insertId]))[0].username).toBe('new2');
  });

  test.each([
    ['a user holding a value with no hash', async () => { await q('UPDATE users SET password_hash = NULL WHERE `user` = 3'); }],
    ['a trigger naming it', async () => { await q('CREATE TRIGGER pwdrop_t BEFORE UPDATE ON users FOR EACH ROW SET NEW.password = OLD.password'); }],
    ['a view naming it', async () => { await q('CREATE VIEW v_pwdrop AS SELECT `user`, password FROM users'); }],
  ])('%s → NO-GO, nothing changed', async (_, make) => {
    await rebuild();
    await make();
    const res = await runOn({ apply: true });
    expect([res.ok, res.state]).toEqual([false, 'blocked']);
    expect([await hasCol(), await held()]).toEqual([true, SEED.length]);
    await q('DROP TRIGGER IF EXISTS pwdrop_t');
    await q('DROP VIEW IF EXISTS v_pwdrop');
  });

  test('a stored definition that says "password" → NO-GO, nothing changed; one that says only password_hash does not block', async () => {
    await rebuild();
    await q('CREATE TABLE workflow_steps (id int PRIMARY KEY, config json)');
    await q(`INSERT INTO workflow_steps VALUES (1, '{"sql":"SELECT password_hash FROM users"}')`);
    expect((await runOn({})).state).toBe('check');
    await q(`INSERT INTO workflow_steps VALUES (2, '{"sql":"SELECT user, PASSWORD FROM users"}')`);
    const res = await runOn({ apply: true });
    expect([res.ok, res.state, await hasCol(), await held()]).toEqual([false, 'blocked', true, SEED.length]);
    await q('DROP TABLE workflow_steps');
  });

  test('a trigger and a view that name only password_hash do not block it', async () => {
    await rebuild();
    await q('CREATE TRIGGER pwdrop_t BEFORE UPDATE ON users FOR EACH ROW SET NEW.password_hash = NEW.password_hash');
    await q('CREATE VIEW v_pwdrop AS SELECT `user`, password_hash FROM users');
    const res = await runOn({ apply: true });
    expect([res.ok, res.state, await hasCol()]).toEqual([true, 'applied-now', false]);
    await q('UPDATE users SET user_name = user_name WHERE `user` = 3');   // the trigger still fires fine on the rebuilt table
    await q('DROP TRIGGER IF EXISTS pwdrop_t');
    await q('DROP VIEW IF EXISTS v_pwdrop');
  });

  test('lock_wait_timeout is real: a transaction holding users makes the ALTER fail in ~5 s — cleared, not dropped — and the next --apply finishes', async () => {
    await rebuild();
    const holder = await one();
    await holder.query('START TRANSACTION');
    await holder.query('SELECT * FROM users LIMIT 1');                 // a shared metadata lock until commit
    const t0 = Date.now();
    let err = null;
    try { await runOn({ apply: true }); } catch (e) { err = e; }
    const took = Date.now() - t0;
    await holder.query('COMMIT');
    holder.release();
    expect(err && err.code).toBe('ER_LOCK_WAIT_TIMEOUT');
    expect(took).toBeGreaterThan(4000);
    expect(took).toBeLessThan(20000);
    expect([await hasCol(), await held()]).toEqual([true, 0]);
    const res = await runOn({ apply: true });
    expect([res.ok, res.state, await hasCol()]).toEqual([true, 'applied-now', false]);
  }, 30000);
});
