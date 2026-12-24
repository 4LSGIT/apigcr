// tests/mailboxPassword.mysql.test.js
//
/**
 * Changing a hosted mailbox's password, on the REAL ENGINE: the predicates of
 * services/mailboxLoginService.js changeProviderPassword that decide whether
 * YisraCase would stop working, and the `provider_password` read.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * A scratch MySQL 8.4 and a `*_test` database of this twin's own. It builds the
 * TABLES below from ref/database.sql (dropping them first) and drops them when
 * done.
 *
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/<name>_test npx jest --runInBand tests/mailboxPassword.mysql.test.js
 *
 * Real: the service, mailboxService, the Migadu driver over the credentials /
 * app_settings tables, dbLock, the audit row. Stubbed: global.fetch and
 * imapTransport.listFolders, lib/alerting. No network.
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'b'.repeat(64);

jest.mock('../services/mailbox/imapTransport', () => ({ ...jest.requireActual('../services/mailbox/imapTransport'), listFolders: jest.fn(async () => ({ folders: [] })) }));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(async () => {}) }));

const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[mailboxPassword.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;

const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['mailboxes', 'email_credentials', 'channel_grants', 'admin_audit_log', 'app_settings', 'credentials', 'users'];

maybe('changing a mailbox password on real MySQL', () => {
  const fs = require('fs');
  const path = require('path');
  const mysql = require('mysql2/promise');
  const { encrypt } = require('../lib/credentialCrypto');
  const { changeProviderPassword } = require('../services/mailboxLoginService');
  const { listMailboxesFor } = require('../services/mailboxService');

  const NEW = 'Correct-Horse-Battery-9';
  const ACTOR = { tool: 'mailboxes', userId: 5, username: 'mgr', route: '/x', method: 'POST', ip: '1.1.1.1', userAgent: 'jest' };
  let pool; let puts; let identities;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const change = () => changeProviderPassword(pool, 1, NEW, ACTOR, { su: true, pauseMs: 1, timeoutMs: 500 });

  function ddl(table) {
    const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
    const create = new RegExp('CREATE TABLE `' + table + '` \\([\\s\\S]*?\\n\\) ENGINE[^\\n]*;').exec(dump);
    if (!create) throw new Error(`mailboxPassword.mysql: no CREATE TABLE for ${table} in ref/database.sql`);
    const alters = [...dump.matchAll(new RegExp('ALTER TABLE `' + table + '`\\n[\\s\\S]*?;\\n', 'g'))].map((m) => m[0]).filter((a) => !/ADD CONSTRAINT/.test(a));
    return [create[0], ...alters].map((s) => s.trim().replace(/;$/, ''));
  }
  const addBox = (over) => q('INSERT INTO mailboxes SET ?', [{
    address: 'x@firm.test', domain: 'firm.test', imap_host: 'imap.migadu.com', imap_port: 993, imap_user: 'x@firm.test',
    imap_secret: encrypt('stored'), ingest_folders: '{"INBOX": {"emit_to_rules": true}}', ...over,
  }]);
  const addSender = (over) => q('INSERT INTO email_credentials SET ?', [{
    email: 'x@firm.test', provider: 'smtp', smtp_host: 'smtp.migadu.com', smtp_port: 465, smtp_user: 'x@firm.test', smtp_pass: encrypt('stored'), from_name: 'X', ...over,
  }]);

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

  beforeEach(async () => {
    for (const t of TABLES) await q(`DELETE FROM \`${t}\``);
    await addBox({ id: 1, address: 'shoshana@firm.test', imap_user: 'yc-shoshana@firm.test', send_credential_id: 3 });
    await addSender({ id: 3, email: 'shoshana@firm.test', smtp_user: 'yc-shoshana@firm.test' });
    await q('INSERT INTO credentials SET ?', [{ id: 7, name: 'mail host', type: 'basic', config: JSON.stringify({ username: 'u', password: 'k' }), allowed_urls: JSON.stringify(['https://api.migadu.com/*']) }]);
    await q("INSERT INTO app_settings (`key`, `value`) VALUES ('mail_provider_credential_id', '7')");
    puts = [];
    identities = [];
    for (const k of ['log', 'warn', 'error']) jest.spyOn(console, k).mockImplementation(() => {});
    global.fetch = jest.fn(async (url, { method, body }) => {
      if (method === 'PUT') puts.push([url, JSON.parse(body)]);
      return { ok: true, status: 200, text: async () => JSON.stringify(method === 'GET' ? { identities } : {}) };
    });
  });
  afterEach(() => jest.restoreAllMocks());

  const refused = async (who) => {
    await expect(change()).rejects.toMatchObject({ status: 409, message: expect.stringContaining(`password for ${who}`) });
    expect(puts).toEqual([]);
    expect(await q('SELECT id FROM admin_audit_log')).toEqual([]);
  };
  const allowed = async () => {
    await expect(change()).resolves.toMatchObject({ status: 'success' });
    expect(puts).toEqual([['https://api.migadu.com/v1/domains/firm.test/mailboxes/shoshana', { password: NEW }]]);
    puts = [];
    await q('DELETE FROM admin_audit_log');
  };

  test('nothing here uses it: changed, one audit row, no other row touched, the password in no table', async () => {
    const state = async () => JSON.stringify(await Promise.all(['mailboxes', 'email_credentials', 'app_settings', 'credentials'].map((t) => q(`SELECT * FROM \`${t}\` ORDER BY 1`))));
    const before = await state();
    await expect(change()).resolves.toMatchObject({ status: 'success' });
    expect(await state()).toBe(before);
    const audit = await q('SELECT * FROM admin_audit_log');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ tool: 'mailboxes', user_id: 5, status: 'success', details: { action: 'mailbox_provider_password', mailbox_id: 1, address: 'shoshana@firm.test', outcome: 'success' } });
    expect(JSON.stringify(audit)).not.toContain(NEW);
  });

  test('this mailbox itself, in any case', async () => {
    await q('UPDATE mailboxes SET imap_user = ? WHERE id = 1', ['SHOSHANA@Firm.test']);
    await refused('mailbox #1 (shoshana@firm.test)');
  });

  test('another mailbox at the host, in any case; its alias copy and the same name at another host are not', async () => {
    await addBox({ id: 8, address: 'office@firm.test', imap_host: 'IMAP.Migadu.com', imap_user: 'Shoshana@FIRM.test' });
    await refused('mailbox #8 (office@firm.test)');
    await q('UPDATE mailboxes SET alias_of = 1 WHERE id = 8');
    await allowed();
    await q("UPDATE mailboxes SET alias_of = NULL, imap_host = 'imap.other.test' WHERE id = 8");
    await allowed();
    await q("UPDATE mailboxes SET imap_host = 'imap.migadu.com', active = 0, ingest_enabled = 0 WHERE id = 8");
    await refused('mailbox #8 (office@firm.test)');      // switched off is still set up to use it
  });

  test('a sender at the host, in any case and of the first id; another host is not', async () => {
    await addSender({ id: 21, email: 'b@firm.test', smtp_user: 'shoshana@firm.test' });
    await addSender({ id: 20, email: 'news@firm.test', smtp_host: 'SMTP.Migadu.com', smtp_user: 'Shoshana@FIRM.test' });
    await refused('sender #20 (news@firm.test)');
    await q("UPDATE email_credentials SET smtp_host = 'smtp.other.test' WHERE id IN (20, 21)");
    await allowed();
  });

  test('an extra login on the mailbox\'s password: refused only when a row signs in with it, an alias copy aside', async () => {
    identities = [{ local_part: 'send', password_use: 'mailbox' }, { local_part: 'yc-shoshana', password_use: 'custom' }];
    await allowed();
    await addBox({ id: 8, address: 'rena@firm.test', imap_user: 'send@firm.test', alias_of: 1 });
    await allowed();
    await q("UPDATE email_credentials SET smtp_user = 'SEND@firm.test' WHERE id = 3");
    await refused('sender #3 (shoshana@firm.test), through the extra login send@firm.test');
    await q("UPDATE email_credentials SET smtp_user = 'yc-shoshana@firm.test' WHERE id = 3");
    await q('UPDATE mailboxes SET alias_of = NULL WHERE id = 8');
    await refused('mailbox #8 (rena@firm.test), through the extra login send@firm.test');
  });

  test('the read: provider_password on what the caller manages, by staff grant and by attorney role; no host or login', async () => {
    await q("INSERT INTO users (user, username, user_auth, roles) VALUES (5, 'mgr', 'authorized', ''), (4, 'att', 'authorized', 'attorney'), (6, 'it', 'authorized', 'su')");
    await addBox({ id: 2, address: 'b@firm.test', imap_user: 'B@firm.test' });
    await addBox({ id: 3, address: 'c@firm.test', imap_user: 'yc-c@firm.test' });
    await addBox({ id: 4, address: 'd@firm.test', imap_user: 'yc-shoshana@firm.test', alias_of: 1 });
    for (const user of [4, 5]) {
      for (const id of [1, 2, 4]) await q('INSERT INTO channel_grants SET ?', [{ user, channel_type: 'mailbox', channel_id: id, can_read: 1, can_manage: 1, granted_by: 6 }]);
      await q('INSERT INTO channel_grants SET ?', [{ user, channel_type: 'mailbox', channel_id: 3, can_read: 1, granted_by: 6 }]);
      const { su, mailboxes } = await listMailboxesFor(pool, user);
      expect([su, mailboxes.map((m) => [m.id, m.provider_password])]).toEqual([false, [[2, false], [3, undefined], [4, false], [1, true]]]);
      expect(JSON.stringify(mailboxes)).not.toMatch(/imap|migadu|yc-|alias/i);
    }
    const all = await listMailboxesFor(pool, 6);
    expect(all.mailboxes.map((m) => [m.id, m.provider_password])).toEqual([[2, false], [3, true], [4, false], [1, true]]);
  });
});
