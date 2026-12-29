// tests/mailboxRetire.mysql.test.js
//
/**
 * Retire a mailbox and bring it back on the REAL ENGINE
 * (services/mailboxRetireService.js): which rows each switches, that a failure
 * rolls all of it back, and what every other reader of `active` then does.
 * What names the sender: tests/senderUsage.mysql.test.js.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * A scratch MySQL 8.4 and a `*_test` database of this twin's own. It builds the
 * TABLES below from ref/database.sql (dropping them first) and drops them when
 * done.
 *
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/<name>_test npx jest --runInBand tests/mailboxRetire.mysql.test.js
 *
 * Real: the service, mailboxService, mailboxScheduledSendService, the ingest list,
 * the hub's resolveIdentity. Stubbed: senderUsage (its own twin). No network.
 */
'use strict';

jest.mock('../services/senderUsageService', () => ({ senderUsage: jest.fn(async () => []) }));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(async () => {}) }));

const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[mailboxRetire.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;

const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['mailboxes', 'email_credentials', 'channel_grants', 'scheduled_jobs', 'users'];

maybe('retiring a mailbox on real MySQL', () => {
  const fs = require('fs');
  const path = require('path');
  const mysql = require('mysql2/promise');
  const { senderUsage } = require('../services/senderUsageService');
  const { retireView, retireMailbox, bringBackMailbox } = require('../services/mailboxRetireService');
  const { listIngestMailboxes } = require('../services/mailbox/mailboxIngestService');
  const { resolveIdentity } = require('../services/mailbox/mailboxSendService');

  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];

  function ddl(table) {
    const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
    const create = new RegExp('CREATE TABLE `' + table + '` \\([\\s\\S]*?\\n\\) ENGINE[^\\n]*;').exec(dump);
    if (!create) throw new Error(`mailboxRetire.mysql: no CREATE TABLE for ${table} in ref/database.sql`);
    const alters = [...dump.matchAll(new RegExp('ALTER TABLE `' + table + '`\\n[\\s\\S]*?;\\n', 'g'))].map((m) => m[0]).filter((a) => !/ADD CONSTRAINT/.test(a));
    return [create[0], ...alters].map((s) => s.trim().replace(/;$/, ''));
  }

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectTimeout: 8000, connectionLimit: 4 });
    pool.pool.on('connection', (c) => { c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`); });
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    for (const t of TABLES) for (const s of ddl(t)) await q(s);
  }, 60000);
  afterAll(async () => {
    if (!pool) return;
    try { for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``); } finally { await pool.end(); }
  }, 60000);

  const box = (id, over = {}) => ({
    id, address: `box${id}@firm.test`, domain: 'firm.test', imap_host: 'imap.firm.test', imap_user: `login${id}`, active: 1, ingest_enabled: 1, ingest_folders: '{"INBOX":{"emit_to_rules":true}}', ...over,
  });
  const alias = (id, of, over = {}) => box(id, { imap_host: '', imap_user: '', ingest_enabled: 0, ingest_folders: null, alias_of: of, ...over });

  // 1 = the mailbox, 2 and 3 its active aliases, 4 a retired one; 5 another mailbox with alias 6 (active) and 7 (retired).
  beforeEach(async () => {
    await q('DROP TRIGGER IF EXISTS t_fail');
    for (const t of TABLES) await q(`DELETE FROM \`${t}\``);
    for (const r of [box(1), alias(2, 1), alias(3, 1), alias(4, 1, { active: 0 }), box(5), alias(6, 5), alias(7, 5, { active: 0 })]) await q('INSERT INTO mailboxes SET ?', [r]);
    senderUsage.mockReset().mockImplementation(async () => []);
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  /** The pool, with `fn` run just before a statement that switches rows is sent. */
  const before = (fn) => {
    const watch = (c) => new Proxy(c, { get(t, k) {
      if (k === 'getConnection') return async () => watch(await t.getConnection());
      if (k === 'query') return async (sql, p) => { if (/^UPDATE mailboxes SET active/.test(sql)) await fn(); return t.query(sql, p); };
      const v = t[k];
      return typeof v === 'function' ? v.bind(t) : v;
    } });
    return watch(pool);
  };
  const held = async (ids) => Promise.all(ids.map((id) => pool.query('SELECT id FROM mailboxes WHERE id = ? FOR UPDATE NOWAIT', [id]).then(() => 'free', (e) => e.code)));

  const on = async () => (await q('SELECT id FROM mailboxes WHERE active = 1 ORDER BY id')).map((r) => r.id);
  const everything = async () => q('SELECT * FROM mailboxes ORDER BY id');
  const without = (rows, ...keys) => rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !keys.includes(k))));

  describe('retire', () => {
    test('switches the mailbox and exactly its active aliases off, and no other column', async () => {
      const before = await everything();
      const out = await retireMailbox(pool, 1);
      expect(out).toEqual({ mailbox: { id: 1, address: 'box1@firm.test' }, switched: [1, 2, 3].map((id) => ({ id, address: `box${id}@firm.test` })) });
      expect(await on()).toEqual([5, 6]);
      expect(without(await everything(), 'active', 'updated_at')).toEqual(without(before, 'active', 'updated_at'));
    });
    test('an alias alone: only that row', async () => {
      expect((await retireMailbox(pool, 2)).switched).toEqual([{ id: 2, address: 'box2@firm.test' }]);
      expect(await on()).toEqual([1, 3, 5, 6]);
    });
    test('a retired one is refused by name, and its active alias is left alone; an unknown one is a 404', async () => {
      await q('UPDATE mailboxes SET active = 0 WHERE id = 1');
      await expect(retireMailbox(pool, 1)).rejects.toMatchObject({ status: 409, message: 'box1@firm.test is already retired.' });
      await expect(retireMailbox(pool, 99)).rejects.toMatchObject({ status: 404 });
      expect(await on()).toEqual([2, 3, 5, 6]);
    });
    test('an alias that cannot be written: the whole of it is rolled back', async () => {
      await q("CREATE TRIGGER t_fail BEFORE UPDATE ON mailboxes FOR EACH ROW IF NEW.id = 3 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'no'; END IF");
      await expect(retireMailbox(pool, 1)).rejects.toThrow('no');
      expect(await on()).toEqual([1, 2, 3, 5, 6]);
    });
    test('what it read stays locked until it is written: the mailbox and its aliases', async () => {
      const got = [];
      await retireMailbox(before(async () => { got.push(await held([1, 2, 3])); }), 1);
      expect(got).toEqual([['ER_LOCK_NOWAIT', 'ER_LOCK_NOWAIT', 'ER_LOCK_NOWAIT']]);
      expect(await held([1, 2, 3])).toEqual(['free', 'free', 'free']);
    });
    test('two presses at once: one retires it, the other is told', async () => {
      const got = await Promise.allSettled([retireMailbox(pool, 1), retireMailbox(pool, 1)]);
      expect(got.map((g) => g.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(got.find((g) => g.status === 'rejected').reason).toMatchObject({ status: 409 });
    });
  });

  describe('bring back', () => {
    beforeEach(() => retireMailbox(pool, 1));

    test('the mailbox and the aliases named, and no others', async () => {
      const out = await bringBackMailbox(pool, 1, [3]);
      expect(out).toEqual({ mailbox: { id: 1, address: 'box1@firm.test' }, switched: [{ id: 1, address: 'box1@firm.test' }, { id: 3, address: 'box3@firm.test' }], reading: true });
      expect(await on()).toEqual([1, 3, 5, 6]);
    });
    test('none named, none brought back; one named twice counts once; reading as it was stored', async () => {
      await q('UPDATE mailboxes SET ingest_enabled = 0 WHERE id = 1');
      expect(await bringBackMailbox(pool, 1)).toMatchObject({ switched: [{ id: 1 }], reading: false });
      await retireMailbox(pool, 1);
      expect((await bringBackMailbox(pool, 1, [2, 2])).switched.map((r) => r.id)).toEqual([1, 2]);
    });
    test.each([
      ["another mailbox's retired alias", [2, 7]],
      ["another mailbox's active alias", [6]],
      ['a mailbox, not an alias', [5]],
      ['the mailbox itself', [1]],
      ['no such row', [2, 99]],
    ])('%s among the ids: refused, nothing written', async (_, ids) => {
      const before = await everything();
      await expect(bringBackMailbox(pool, 1, ids)).rejects.toMatchObject({ status: 409, message: 'Not every address named is a retired send-as address of box1@firm.test. Nothing was brought back.' });
      expect(await everything()).toEqual(before);
    });
    test('an active alias of its own among the ids: refused, nothing written', async () => {
      await q('UPDATE mailboxes SET active = 1 WHERE id = 2');
      await expect(bringBackMailbox(pool, 1, [2, 3])).rejects.toMatchObject({ status: 409 });
      expect(await on()).toEqual([2, 5, 6]);
    });
    test.each([
      ['a string', '2'], ['a number alone', 2], ['null', null], ['an object', { 0: 2 }], ['a string in the list', ['2']], ['a list in the list', [[2]]],
      ['a boolean in it', [true]], ['null in it', [null]], ['zero', [0]], ['a negative id', [-2]], ['a fraction', [2.5]], ['past a safe integer', [2 ** 53]], ['over the cap', Array.from({ length: 501 }, () => 2)],
    ])('%s where the ids are expected: 400, nothing written', async (_, ids) => {
      await expect(bringBackMailbox(pool, 1, ids)).rejects.toMatchObject({ status: 400, message: 'alias_ids must be a list of mailbox ids (numbers)' });
      expect(await on()).toEqual([5, 6]);
    });
    test('what it read stays locked until it is written: an alias, and the mailbox it needs', async () => {
      await bringBackMailbox(pool, 1);
      const got = [];
      await bringBackMailbox(before(async () => { got.push(await held([1, 2])); }), 2);
      expect(got).toEqual([['ER_LOCK_NOWAIT', 'ER_LOCK_NOWAIT']]);
    });
    test('an active one is refused by name; an unknown one is a 404', async () => {
      await expect(bringBackMailbox(pool, 5, [7])).rejects.toMatchObject({ status: 409, message: 'box5@firm.test is not retired.' });
      await expect(bringBackMailbox(pool, 99)).rejects.toMatchObject({ status: 404 });
      expect(await on()).toEqual([5, 6]);
    });
    test('an alias alone, its mailbox retired: refused until that is back', async () => {
      await expect(bringBackMailbox(pool, 2)).rejects.toMatchObject({ status: 409, message: 'Bring back box1@firm.test first.' });
      expect(await on()).toEqual([5, 6]);
      await bringBackMailbox(pool, 1);
      expect((await bringBackMailbox(pool, 2)).switched).toEqual([{ id: 2, address: 'box2@firm.test' }]);
      expect(await on()).toEqual([1, 2, 5, 6]);
    });
    test('an alias that cannot be written: the whole of it is rolled back', async () => {
      await q("CREATE TRIGGER t_fail BEFORE UPDATE ON mailboxes FOR EACH ROW IF NEW.id = 3 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'no'; END IF");
      await expect(bringBackMailbox(pool, 1, [2, 3])).rejects.toThrow('no');
      expect(await on()).toEqual([5, 6]);
    });
    test('another mailbox reads the same account now: refused in plain words, nothing written; with reading off on it, allowed', async () => {
      await q("UPDATE mailboxes SET imap_user = 'login1' WHERE id = 5");
      await expect(bringBackMailbox(pool, 1, [2])).rejects.toMatchObject({
        status: 409,
        message: 'box1@firm.test was not brought back: box5@firm.test already reads the same account, so every message would be stored twice. Switch "Ingest enabled" off on one of the two (Edit on its row), then try again.',
      });
      expect(await on()).toEqual([5, 6]);
      await q('UPDATE mailboxes SET ingest_enabled = 0 WHERE id = 1');
      await bringBackMailbox(pool, 1, [2]);
      expect(await on()).toEqual([1, 2, 5, 6]);
    });
  });

  test('two mailboxes of one account brought back at once: one of them is', async () => {
    await q("UPDATE mailboxes SET active = 0, imap_user = 'login1' WHERE id IN (1, 5)");
    for (let i = 0; i < 10; i++) {
      const got = await Promise.allSettled([bringBackMailbox(pool, 1), bringBackMailbox(pool, 5)]);
      expect(got.map((g) => g.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(got.find((g) => g.status === 'rejected').reason).toMatchObject({ status: 409, message: expect.stringMatching(/already reads the same account/) });
      await q('UPDATE mailboxes SET active = 0 WHERE id IN (1, 5)');
    }
  });

  describe('what the dialog is told', () => {
    const job = (over, data) => q('INSERT INTO scheduled_jobs SET ?', [{ type: 'one_time', status: 'pending', scheduled_time: '2027-01-01', ...over, data: JSON.stringify({ type: 'mailbox_send', mailbox_id: 1, ...data }) }]);
    test('an active mailbox: its active aliases, the scheduled sends that wait on any of them, the senders of all of them', async () => {
      await q('INSERT INTO email_credentials (id, email, smtp_host, smtp_port, smtp_user, smtp_pass, from_name, bulk_ok) VALUES ?', [[
        [11, 'box1@firm.test', 'h', 465, 'u', 'p', '', 0], [12, 'BOX2@firm.test', 'h', 465, 'u', 'p', '', 0], [13, 'relay@firm.test', 'h', 465, 'u', 'p', '', 0],
        [14, 'box3@firm.test', 'h', 465, 'u', 'p', '', 1], [15, 'box4@firm.test', 'h', 465, 'u', 'p', '', 0], [16, 'box5@firm.test', 'h', 465, 'u', 'p', '', 0]]]);
      await q('UPDATE mailboxes SET send_credential_id = 13 WHERE id = 3');
      senderUsage.mockImplementation(async () => [{ sender_id: 11, address: 'box1@firm.test', uses: [], more: [] }]);
      const { JOB_TYPE } = require('../services/mailbox/mailboxScheduledSendService');
      await job({}, { type: JOB_TYPE });
      await job({}, { type: JOB_TYPE, mailbox_id: 3 });
      for (const [over, data] of [[{ status: 'completed' }, {}], [{ status: 'cancelled' }, {}], [{}, { mailbox_id: 5 }], [{}, { mailbox_id: 4 }], [{}, { type: 'something_else' }], [{ type: 'recurring' }, {}]]) await job(over, { type: JOB_TYPE, ...data });
      expect(await retireView(pool, 1)).toEqual({
        mailbox: { id: 1, address: 'box1@firm.test', active: true, alias: false, reading: true },
        aliases: [{ id: 2, address: 'box2@firm.test' }, { id: 3, address: 'box3@firm.test' }],
        scheduled: 2,
        senders: [{ sender_id: 11, address: 'box1@firm.test', uses: [], more: [] }],
      });
      // Linked or by address, a marketing one too (14); not a retired alias's or another mailbox's.
      expect(senderUsage.mock.calls.map((c) => c.slice(1))).toEqual([[[11, 12, 13, 14], { exceptMailboxes: [1, 2, 3] }]]);
    });
    test('what uses the sender cannot be read: null, and the rest stands', async () => {
      senderUsage.mockImplementation(async () => { throw new Error('gone'); });
      expect(await retireView(pool, 1)).toMatchObject({ mailbox: { id: 1 }, scheduled: 0, senders: null });
    });
    test('a retired one: its retired aliases, and no parent', async () => {
      await retireMailbox(pool, 1);
      await q('UPDATE mailboxes SET active = 1 WHERE id = 4');
      expect(await retireView(pool, 1)).toEqual({
        mailbox: { id: 1, address: 'box1@firm.test', active: false, alias: false, reading: true },
        aliases: [{ id: 2, address: 'box2@firm.test' }, { id: 3, address: 'box3@firm.test' }], parent: null,
      });
      expect(senderUsage).not.toHaveBeenCalled();
    });
    test('a retired alias names its mailbox only while that is retired too', async () => {
      expect(await retireView(pool, 7)).toEqual({ mailbox: { id: 7, address: 'box7@firm.test', active: false, alias: true, reading: false }, aliases: [], parent: null });
      await retireMailbox(pool, 5);
      expect((await retireView(pool, 7)).parent).toEqual({ id: 5, address: 'box5@firm.test' });
      await expect(retireView(pool, 99)).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('a send-as address and a retired mailbox', () => {
    const { createMailbox, updateMailbox } = require('../services/mailboxService');
    const NO = { status: 409, message: 'box1@firm.test is retired, so it cannot take a send-as address. Bring it back first, or choose another mailbox.' };
    const parentOf = async (id) => (await q('SELECT alias_of FROM mailboxes WHERE id = ?', [id]))[0].alias_of;
    test('none is made under one, and none is moved to one', async () => {
      const made = async (n, of) => createMailbox(pool, { address: `new${n}@firm.test`, alias_of: of });
      await retireMailbox(pool, 1);
      await expect(made(1, 1)).rejects.toMatchObject(NO);
      await expect(updateMailbox(pool, 6, { alias_of: 1 }, { su: true })).rejects.toMatchObject(NO);
      expect([(await q('SELECT COUNT(*) AS n FROM mailboxes'))[0].n, await parentOf(6)]).toEqual([7, 5]);
      await bringBackMailbox(pool, 1);
      const { id } = await made(1, 1);
      await updateMailbox(pool, 6, { alias_of: 1 }, { su: true });
      expect([await parentOf(id), await parentOf(6)]).toEqual([1, 1]);
    });
    test('one already under it keeps it through an edit that names it, and can be moved away', async () => {
      await retireMailbox(pool, 1);
      await updateMailbox(pool, 2, { alias_of: 1, display_name: 'Desk' }, { su: true });
      expect([await parentOf(2), (await q('SELECT display_name AS n FROM mailboxes WHERE id = 2'))[0].n]).toEqual([1, 'Desk']);
      await updateMailbox(pool, 2, { alias_of: 5 }, { su: true });
      expect(await parentOf(2)).toBe(5);
    });
  });

  describe('what a retired mailbox is to the rest', () => {
    test('it is not polled, and is again once it is back', async () => {
      const polled = async () => (await listIngestMailboxes(pool)).map((r) => Number(r.id));
      expect(await polled()).toEqual([1, 5]);
      await retireMailbox(pool, 1);
      expect(await polled()).toEqual([5]);
      await bringBackMailbox(pool, 1);
      expect(await polled()).toEqual([1, 5]);
    });
    test('nobody sends from it in Comms, nor from the alias that went with it', async () => {
      await q('INSERT INTO email_credentials (id, email, smtp_host, smtp_port, smtp_user, smtp_pass, from_name) VALUES ?', [[[11, 'box1@firm.test', 'h', 465, 'u', 'p', ''], [12, 'box2@firm.test', 'h', 465, 'u', 'p', '']]]);
      await q('UPDATE mailboxes SET send_credential_id = id + 10 WHERE id IN (1, 2)');
      await q('INSERT INTO users SET ?', [{ user: 3, username: 'r', user_name: 'Rina', user_fname: 'R', user_lname: 'R', user_initials: 'R', user_auth: 'authorized', ringcentral: 0, roles: 'staff' }]);
      await q("INSERT INTO channel_grants (user, channel_type, channel_id, can_read, can_send, can_manage) VALUES (3, 'mailbox', 1, 1, 1, 0), (3, 'mailbox', 2, 1, 1, 0)");
      for (const id of [1, 2]) await expect(resolveIdentity(pool, 3, id)).resolves.toBeTruthy();
      await retireMailbox(pool, 1);
      for (const id of [1, 2]) await expect(resolveIdentity(pool, 3, id)).rejects.toMatchObject({ status: 409, code: 'inactive' });
      await bringBackMailbox(pool, 1, [2]);
      for (const id of [1, 2]) await expect(resolveIdentity(pool, 3, id)).resolves.toBeTruthy();
    });
  });
});
