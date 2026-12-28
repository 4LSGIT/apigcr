/**
 * Migadu-native FK1 on real MySQL — scripts/migaduFk1SendCredential.js, and
 * what services/mailboxService.js answers once the foreign key is there.
 *
 * Gated: YC_TEST_MYSQL_URL names a scratch `*_test` database (never the
 * production proxy port). Give it its OWN database: it drops and rebuilds the
 * TABLES below, from ref/database.sql with their keys, and drops them when done.
 * The foreign key and its index are dropped first when the dump already holds
 * them, so the script is always proven from "absent". Nothing is stubbed.
 *
 *   script   CHECK writes nothing; a link to a sender that is not there stops
 *            both modes and stays as it was; --apply adds the key, a second run
 *            changes nothing; keys, columns and indexes of another shape; the
 *            server's own check; a table in use is given up on, not waited for;
 *   service  the delete and the link answered as before, whoever says no first:
 *            the code's own look, the foreign key (1451, 1452), or a deadlock.
 *
 * Run (three ways — the URL unset, a URL the gate refuses such as a database
 * not named *_test, and the scratch server):
 *   npx jest tests/migaduFk1.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_migadu_fk1 npx jest tests/migaduFk1.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_migadu_fk1_test npx jest tests/migaduFk1.mysql.test.js --runInBand
 */
'use strict';

const mysql = require('mysql2/promise');
const { build } = require('./helpers/commsArchiveSchema');
const { checkTwinUrl } = require('./helpers/twinUrl');
const mbx = require('../services/mailboxService');
const M = require('../scripts/migaduFk1SendCredential');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[migaduFk1.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['mailboxes', 'email_credentials', 'users', 'channel_grants'];
const OURS = [{ name: M.FK, col: 'send_credential_id', ref: 'email_credentials', refcol: 'id', del: 'RESTRICT', upd: 'NO ACTION' }];

d('migadu FK1 on real MySQL', () => {
  let pool; let rcPool; let admin;
  const q = async (sql, p) => (await admin.query(sql, p))[0];
  const sender = (id, email) => q('INSERT INTO email_credentials SET ?', [{ id, email, smtp_host: 'h', smtp_port: 587, smtp_user: 'u', smtp_pass: 'cipher', from_name: `N${id}` }]);
  const box = (id, address, link = null) => q('INSERT INTO mailboxes SET ?', [{ id, address, domain: 'firm.test', imap_host: 'h', imap_user: 'u', send_credential_id: link, ingest_folders: '{}', updated_at: '2026-01-02 03:04:05' }]);
  const links = async () => (await q('SELECT id, send_credential_id AS link FROM mailboxes ORDER BY id')).map((r) => [r.id, r.link]);
  const senders = async () => (await q('SELECT id FROM email_credentials ORDER BY id')).map((r) => r.id);
  const keys = () => q(`SELECT k.CONSTRAINT_NAME AS name, k.COLUMN_NAME AS col, k.REFERENCED_TABLE_NAME AS ref, k.REFERENCED_COLUMN_NAME AS refcol, r.DELETE_RULE AS del, r.UPDATE_RULE AS upd
      FROM information_schema.KEY_COLUMN_USAGE k JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME
     WHERE k.TABLE_SCHEMA = DATABASE() AND k.TABLE_NAME = 'mailboxes' AND k.REFERENCED_TABLE_NAME IS NOT NULL ORDER BY 1`);
  const indexes = async () => (await q("SELECT DISTINCT INDEX_NAME AS n FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mailboxes' AND COLUMN_NAME = 'send_credential_id' ORDER BY 1")).map((r) => r.n);
  /** Back to a schema without the key, whatever a test left. */
  const dropKeys = async () => {
    for (const { name } of await keys()) await q(`ALTER TABLE mailboxes DROP FOREIGN KEY \`${name}\``);
    for (const n of await indexes()) await q(`ALTER TABLE mailboxes DROP INDEX \`${n}\``);
  };
  const ddl = async () => (await q('SHOW CREATE TABLE mailboxes'))[0]['Create Table'].replace(/ AUTO_INCREMENT=\d+/, '');
  const run = async (apply, wrap = (c) => c) => {
    const said = [];
    const c = await mysql.createConnection({ ...TWIN.config, timezone: 'Z', connectTimeout: 8000 });
    try { const r = await M.run(wrap(c), { apply, say: (x) => said.push(String(x)) }); return { ...r, said: said.join('\n') }; } finally { await c.end(); }
  };

  beforeAll(async () => {
    const { database, ...server } = TWIN.config;
    const root = await mysql.createConnection({ ...server, connectTimeout: 8000 });
    await root.query(`CREATE DATABASE IF NOT EXISTS \`${database}\``);
    await root.end();
    admin = await mysql.createConnection({ ...TWIN.config, timezone: 'Z', connectTimeout: 8000 });
    await q(`SET SESSION sql_mode = '${PROD_SQL_MODE}', innodb_lock_wait_timeout = 5, lock_wait_timeout = 10`);
    await q('DROP TABLE IF EXISTS fk1_probe');
    await build(admin, TABLES);                                  // leaves foreign_key_checks 0
    await q('SET SESSION foreign_key_checks = 1');
    const open = (isolation) => {
      const p = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectTimeout: 8000, connectionLimit: 4 });
      p.pool.on('connection', (c) => { c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}', innodb_lock_wait_timeout = 5, transaction_isolation = '${isolation}'`); });
      return p;
    };
    pool = open('REPEATABLE-READ');                              // production's
    rcPool = open('READ-COMMITTED');
  }, 60000);
  afterAll(async () => {
    for (const p of [pool, rcPool]) if (p) await p.end();
    if (!admin) return;
    try {
      await q('SET SESSION foreign_key_checks = 0');
      for (const t of [...TABLES, 'fk1_probe']) await q(`DROP TABLE IF EXISTS \`${t}\``);
    } finally { await admin.end(); }
  }, 60000);
  beforeEach(async () => { await q('DELETE FROM mailboxes'); await q('DELETE FROM email_credentials'); });

  describe('scripts/migaduFk1SendCredential.js', () => {
    beforeEach(async () => {
      await dropKeys();
      await sender(1, 'office@firm.test'); await sender(2, 'print@firm.test');
      await box(1, 'office@firm.test', 1); await box(2, 'b@firm.test', 1); await box(3, 'c@firm.test');
    });
    afterEach(async () => { await dropKeys(); await q('ALTER TABLE mailboxes MODIFY send_credential_id int unsigned DEFAULT NULL'); });

    test('CHECK on clean data: GO with the plan, and nothing is written', async () => {
      const was = await ddl();
      const r = await run(false);
      expect([r.ok, r.added, r.line]).toEqual([true, false, 'GO — CHECK passed, nothing written. Next: node scripts/migaduFk1SendCredential.js --apply']);
      expect(r.said).toContain('mailboxes: 3, linked to a sender: 2, linked to one that does not exist: 0');
      expect(r.said).toContain(`${M.ALTER};`);
      expect(await ddl()).toBe(was);
    });

    test('a link to a sender that is not there: both modes NO-GO, ids and no address, nothing altered', async () => {
      await box(4, 'lost@firm.test', 99); await box(5, 'lost2@firm.test', 41);
      const was = [await ddl(), await links()];
      for (const apply of [false, true]) {
        const r = await run(apply);
        expect([apply, r.ok, r.added]).toEqual([apply, false, false]);
        expect(r.line).toMatch(/^NO-GO — 2 mailboxes name senders that do not exist \(above\)\./);
        expect(r.said).toContain('✗ mailbox 4 names sender 99, which does not exist\n  ✗ mailbox 5 names sender 41, which does not exist');
        expect(r.said).not.toContain('@firm.test');
        expect([await ddl(), await links()]).toEqual(was);
      }
    });

    test('--apply adds the key on its named index and touches no row; run again, in either mode, nothing to do', async () => {
      const rows = await q('SELECT * FROM mailboxes ORDER BY id');
      const r = await run(true);
      expect([r.ok, r.added]).toEqual([true, true]);
      expect(r.line).toMatch(/^GO — migration applied\./);
      expect([await keys(), await indexes()]).toEqual([OURS, [M.INDEX]]);
      expect(await q('SELECT * FROM mailboxes ORDER BY id')).toEqual(rows);
      const was = await ddl();
      for (const apply of [true, false]) {
        const again = await run(apply);
        expect([again.ok, again.added, again.line]).toEqual([true, false, 'GO — nothing to do: the foreign key is in place as expected.']);
      }
      expect(await ddl()).toBe(was);
    });

    test('the plain statement run by hand (MySQL names the index) is the same key: nothing to do', async () => {
      await q(M.alterSql(false));
      expect(await indexes()).toEqual([M.FK]);
      expect((await run(true)).line).toBe('GO — nothing to do: the foreign key is in place as expected.');
      // and an index left behind without the key is used, not doubled
      await q(`ALTER TABLE mailboxes DROP FOREIGN KEY ${M.FK}`);
      expect((await run(true)).added).toBe(true);
      expect([await keys(), await indexes()]).toEqual([OURS, [M.FK]]);
    });

    test.each([
      ['the name with another delete rule', `ADD CONSTRAINT ${M.FK} FOREIGN KEY (send_credential_id) REFERENCES email_credentials (id) ON DELETE SET NULL`, 'ON DELETE SET NULL'],
      ['the name on another column', `ADD CONSTRAINT ${M.FK} FOREIGN KEY (alias_of) REFERENCES mailboxes (id) ON DELETE RESTRICT`, 'mailboxes.alias_of → mailboxes.id'],
      ['another key on the column', 'ADD CONSTRAINT by_hand FOREIGN KEY (send_credential_id) REFERENCES email_credentials (id)', 'another foreign key is on that column — by_hand'],
      ['the index name on another column', `ADD KEY ${M.INDEX} (active)`, 'is there on other columns'],
      ['a signed link column', 'MODIFY send_credential_id int DEFAULT NULL', 'they do NOT match'],
    ])('%s: NO-GO in both modes, left as it is', async (_, change, says) => {
      await q(`ALTER TABLE mailboxes ${change}`);
      const was = await ddl();
      try {
        for (const apply of [false, true]) {
          const r = await run(apply);
          expect([apply, r.ok, r.added, r.line.startsWith('NO-GO — '), r.said.includes(says)]).toEqual([apply, false, false, true, true]);
        }
        expect(await ddl()).toBe(was);
      } finally {
        if (/ADD KEY/.test(change)) await q(`ALTER TABLE mailboxes DROP INDEX ${M.INDEX}`);
        if (/alias_of/.test(change)) { await q(`ALTER TABLE mailboxes DROP FOREIGN KEY ${M.FK}`); await q(`ALTER TABLE mailboxes DROP INDEX ${M.FK}`); }
      }
    });

    test('a link that goes dangling after the count: the server refuses the key itself, and nothing is added', async () => {
      const was = await ddl();
      const r = await run(true, (c) => ({ query: async (sql, p) => { if (/^ALTER/.test(sql)) await box(9, 'late@firm.test', 99); return c.query(sql, p); } }));
      expect([r.ok, r.added]).toEqual([false, false]);
      expect(r.line).toMatch(/^NO-GO — adding fk_mailboxes_send_credential failed: ER_NO_REFERENCED_ROW_2 /);
      expect(await ddl()).toBe(was);
    });

    test('mailboxes held by an open transaction: given up on in seconds, nothing added', async () => {
      const holder = await pool.getConnection();
      try {
        await holder.beginTransaction();
        await holder.query('SELECT id FROM mailboxes');
        const at = Date.now();
        const r = await run(true);
        expect([r.ok, r.added, Date.now() - at < 12000]).toEqual([false, false, true]);
        expect(r.line).toMatch(/^NO-GO — adding fk_mailboxes_send_credential failed: ER_LOCK_WAIT_TIMEOUT /);
      } finally { await holder.rollback(); holder.release(); }
      expect(await keys()).toEqual([]);
    }, 30000);
  });

  describe('services/mailboxService.js with the key in place', () => {
    const ROW = { id: 1, email: 'office@firm.test' };
    const LINKED = { status: 409, message: 'office@firm.test is the sender of the mailbox a@firm.test, so it was not deleted. Choose another sender for that mailbox, or switch its sending off, first.' };
    const GONE = { status: 400, message: 'send_credential_id 1 is not an email_credentials row' };
    const outcome = (p) => p.then((v) => ({ v }), (e) => ({ status: e.status, code: e.code, message: e.message }));
    const link = (db) => mbx.updateMailbox(db, 1, { send_credential_id: 1 }, { su: true });
    const create = (db) => mbx.createMailbox(db, { address: 'a@firm.test', imap_host: 'imap.firm.test', imap_user: 'u', send_credential_id: 1 });

    beforeAll(async () => {
      await q('DELETE FROM mailboxes');
      await dropKeys();
      expect((await run(true)).ok).toBe(true);
    });
    beforeEach(async () => { await sender(1, 'office@firm.test'); await sender(2, 'print@firm.test'); });
    afterEach(async () => { await q('DROP TABLE IF EXISTS fk1_probe'); });

    /** `on`, but the FIRST time a transaction comes to the statement `re` matches it runs `act` first, handed its connection. */
    const before = (on, re, act) => {
      const seen = { times: 0 };
      const db = {
        query: (...a) => on.query(...a),
        getConnection: async () => {
          const c = await on.getConnection();
          return {
            beginTransaction: () => c.beginTransaction(), commit: () => c.commit(), rollback: () => c.rollback(), release: () => c.release(), destroy: () => c.destroy(),
            query: async (sql, p) => { if (re.test(sql) && seen.times++ === 0) await act(c); return c.query(sql, p); },
          };
        },
      };
      return { db, seen };
    };

    test('a linked sender: the engine refuses its delete (1451), the service with a 409 that names the mailbox', async () => {
      await box(1, 'a@firm.test', 1);
      await expect(q('DELETE FROM email_credentials WHERE id = 1')).rejects.toMatchObject({ errno: 1451, code: 'ER_ROW_IS_REFERENCED_2' });
      expect(await outcome(mbx.deleteSender(pool, ROW))).toMatchObject(LINKED);
      expect([await senders(), await links()]).toEqual([[1, 2], [[1, 1]]]);
    });

    test('a link to a sender that is not there: the engine refuses it (1452), the service with a 400', async () => {
      await box(1, 'a@firm.test', 1);
      await expect(q('UPDATE mailboxes SET send_credential_id = 77 WHERE id = 1')).rejects.toMatchObject({ errno: 1452, code: 'ER_NO_REFERENCED_ROW_2' });
      for (const p of [mbx.updateMailbox(pool, 1, { send_credential_id: 77 }, { su: true }),
        mbx.createMailbox(pool, { address: 'n@firm.test', imap_host: 'imap.firm.test', imap_user: 'u', send_credential_id: 77 })]) {
        expect(await outcome(p)).toMatchObject({ status: 400, message: 'send_credential_id 77 is not an email_credentials row' });
      }
      expect(await links()).toEqual([[1, 1]]);
    });

    test('a sender nothing links to, or no longer: deleted; an ordinary link and create still work', async () => {
      await box(1, 'office@firm.test');
      expect(await mbx.deleteSender(pool, { id: 2, email: 'print@firm.test' })).toBe(true);
      expect((await link(pool)).mailbox.sender.state).toBe('linked');
      expect((await create(pool)).mailbox.send_credential_id).toBe(1);
      await q('DELETE FROM mailboxes WHERE id <> 1');
      expect((await outcome(mbx.deleteSender(pool, ROW))).status).toBe(409);
      expect((await mbx.updateMailbox(pool, 1, { send_credential_id: null }, { su: true })).mailbox.sender.state).toBe('unlinked_same_address');
      expect(await mbx.deleteSender(pool, ROW)).toBe(true);
      expect(await mbx.deleteSender(pool, ROW)).toBe(false);
      expect(await senders()).toEqual([]);
    });

    test.each([['a link', link, true], ['a new mailbox', create, false]])('the sender deleted between the check and the write of %s: 1452 is the same 400, nothing written', async (_, act, there) => {
      if (there) await box(1, 'a@firm.test');
      const { db, seen } = before(pool, /^(UPDATE|INSERT INTO) mailboxes/, () => q('DELETE FROM email_credentials WHERE id = 1'));
      expect(await outcome(act(db))).toEqual({ ...GONE, code: undefined });
      expect([seen.times, await links()]).toEqual([1, there ? [[1, null]] : []]);
    });

    test('a link that gets in between the delete\'s look and the delete: 1451 is the same 409, naming the mailbox', async () => {
      // READ COMMITTED keeps no hold on the empty place in the index, so the link goes through
      await box(1, 'a@firm.test');
      const { db, seen } = before(rcPool, /^DELETE FROM email_credentials/, () => link(pool));
      expect(await outcome(mbx.deleteSender(db, ROW))).toEqual({ ...LINKED, code: undefined });
      expect([seen.times, await senders(), await links()]).toEqual([1, [1, 2], [[1, 1]]]);
    });

    test('held by something that is no mailbox: a plain 409', async () => {
      await q('CREATE TABLE fk1_probe (s int unsigned, CONSTRAINT fk1_probe_s FOREIGN KEY (s) REFERENCES email_credentials (id))');
      await q('INSERT INTO fk1_probe VALUES (1)');
      expect(await outcome(mbx.deleteSender(pool, ROW))).toEqual({ status: 409, code: undefined, message: 'office@firm.test is still in use, so it was not deleted.' });
      expect(await senders()).toEqual([1, 2]);
    });

    test.each([
      ['a link', link, true, 'delete'], ['a new mailbox', create, false, 'delete'],
      ['a link', link, true, 'write'], ['a new mailbox', create, false, 'write'],
    ])('%s and a delete at once deadlock in the engine, which rolls back the one that changed less: it is run again, and each answers plainly (case %#)', async (_, act, there, loser) => {
      if (there) await box(1, 'a@firm.test');
      await q('CREATE TABLE fk1_probe (n int)');
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        let other;
        const { db } = before(pool, /^DELETE FROM email_credentials/, async (c) => {
          // the engine rolls back the one that has changed less
          if (loser === 'write') await c.query('INSERT INTO fk1_probe VALUES ?', [Array.from({ length: 50 }, (_x, i) => [i])]);
          other = outcome(act(pool));
          // until the write waits for the delete's hold on the index
          for (let i = 0; ; i++) {
            const [[w]] = await admin.query("SELECT COUNT(*) AS n FROM performance_schema.data_locks WHERE LOCK_STATUS = 'WAITING' AND OBJECT_SCHEMA = DATABASE()");
            if (Number(w.n) > 0) break;
            if (i > 200) throw new Error('the write never waited');
            await new Promise((r) => setTimeout(r, 20));
          }
        });
        const del = await outcome(mbx.deleteSender(db, ROW));
        const wrote = await other;
        expect(warn.mock.calls.flat().join()).toContain('deadlock — re-running the span once');
        expect(warn).toHaveBeenCalledTimes(1);
        if (loser === 'write') {
          expect(del).toEqual({ v: true });
          expect(wrote).toEqual({ ...GONE, code: undefined });
          expect([await senders(), await links()]).toEqual([[2], there ? [[1, null]] : []]);
        } else {
          expect(del).toEqual({ ...LINKED, code: undefined });
          expect([wrote.v.mailbox.send_credential_id, await senders()]).toEqual([1, [1, 2]]);
        }
      } finally { warn.mockRestore(); }
    }, 20000);
  });
});
