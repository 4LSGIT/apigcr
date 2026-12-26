// tests/mailboxAdd.mysql.test.js
//
/**
 * "Add to YisraCase" on the REAL ENGINE: addProviderMailbox's one transaction
 * and its predicates (services/mailboxLoginService.js).
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * A scratch MySQL 8.4 and a `*_test` database of this twin's own. It builds the
 * TABLES below from ref/database.sql (dropping them first) and drops them when
 * done.
 *
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/<name>_test npx jest --runInBand tests/mailboxAdd.mysql.test.js
 *
 * Real: the service, mailboxService, the Migadu driver over the credentials /
 * app_settings tables, dbLock. Stubbed: global.fetch (a small
 * stateful provider), imapTransport.listFolders, nodemailer. No network.
 */
'use strict';

process.env.CREDENTIALS_ENCRYPTION_KEY = process.env.CREDENTIALS_ENCRYPTION_KEY || 'b'.repeat(64);

jest.mock('../services/mailbox/imapTransport', () => ({ ...jest.requireActual('../services/mailbox/imapTransport'), listFolders: jest.fn(async () => ({ folders: [] })) }));
jest.mock('nodemailer', () => ({ ...jest.requireActual('nodemailer'), createTransport: jest.fn(() => ({ verify: async () => true, close: () => {} })) }));
jest.mock('../lib/alerting', () => ({ alert: jest.fn(async () => {}) }));

const { checkTwinUrl } = require('./helpers/twinUrl');

const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[mailboxAdd.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;

const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['mailboxes', 'email_credentials', 'channel_grants', 'admin_audit_log', 'app_settings', 'credentials'];

maybe('adding a mailbox on real MySQL', () => {
  const fs = require('fs');
  const path = require('path');
  const mysql = require('mysql2/promise');
  const { decrypt } = require('../lib/credentialCrypto');
  const { addProviderMailbox } = require('../services/mailboxLoginService');

  const ADDRESS = 'shoshana@firm.test';
  const LOGIN = 'yc-shoshana@firm.test';
  const ACTOR = { userId: 6, username: 'it', route: '/x', method: 'POST', ip: '1.1.1.1', userAgent: 'jest' };
  let pool; let atProvider; let name;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const add = (at = { domain: 'firm.test', local: 'shoshana' }) => addProviderMailbox(pool, at, ACTOR, { pauseMs: 1, timeoutMs: 500 });

  function ddl(table) {
    const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
    const create = new RegExp('CREATE TABLE `' + table + '` \\([\\s\\S]*?\\n\\) ENGINE[^\\n]*;').exec(dump);
    if (!create) throw new Error(`mailboxAdd.mysql: no CREATE TABLE for ${table} in ref/database.sql`);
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

  beforeEach(async () => {
    await q('DROP TRIGGER IF EXISTS t_fail');
    for (const t of TABLES) await q(`DELETE FROM \`${t}\``);
    await q('INSERT INTO credentials SET ?', [{ id: 7, name: 'mail host', type: 'basic', config: JSON.stringify({ username: 'u', password: 'k' }), allowed_urls: JSON.stringify(['https://api.migadu.com/*']) }]);
    await q("INSERT INTO app_settings (`key`, `value`) VALUES ('mail_provider_credential_id', '7')");
    atProvider = new Map();
    name = 'Shoshana R';
    for (const k of ['log', 'warn', 'error']) jest.spyOn(console, k).mockImplementation(() => {});
    global.fetch = jest.fn(async (url, { method, body }) => {
      const say = (status, o) => ({ ok: status < 300, status, text: async () => JSON.stringify(o) });
      if (method === 'GET' && url === 'https://api.migadu.com/v1/domains/firm.test/mailboxes') {
        return say(200, { mailboxes: [{
          address: ADDRESS, local_part: 'shoshana', name, is_active: true, may_send: true, may_receive: true, may_access_imap: true,
          forwardings: [], identities: [...atProvider.keys()].map((l) => ({ local_part: l })),
        }] });
      }
      const m = /^https:\/\/api\.migadu\.com\/v1\/domains\/firm\.test\/mailboxes\/shoshana\/identities(?:\/([^/]+))?$/.exec(url);
      if (!m) return say(404, { error: 'no such mailbox' });
      if (method === 'POST') { const b = JSON.parse(body); atProvider.set(b.local_part, b.password); return say(200, {}); }
      if (!atProvider.has(m[1])) return say(404, { error: 'no such identity' });
      if (method === 'PUT') atProvider.set(m[1], JSON.parse(body).password);
      if (method === 'DELETE') atProvider.delete(m[1]);
      return say(200, {});
    });
  });
  afterEach(() => jest.restoreAllMocks());

  const POLLED = 'SELECT id FROM mailboxes WHERE active = 1 AND ingest_enabled = 1';
  const nothingElse = async () => {
    expect(await q('SELECT id FROM email_credentials')).toEqual([]);
    expect(await q('SELECT * FROM channel_grants')).toEqual([]);
  };

  test('one row: the provider\'s login and password, reading off, not polled; no sender, no grant; audited', async () => {
    const out = await add();
    const rows = await q('SELECT * FROM mailboxes');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: out.mailbox.id, address: ADDRESS, domain: 'firm.test', display_name: 'Shoshana R', imap_host: 'imap.migadu.com', imap_port: 993, imap_user: LOGIN,
      send_credential_id: null, alias_of: null, active: 1, ingest_enabled: 0,
    });
    expect(decrypt(rows[0].imap_secret)).toBe(atProvider.get('yc-shoshana'));
    expect(await q(POLLED)).toEqual([]);
    await nothingElse();
    const [a, ...more] = await q('SELECT tool, status, route, details FROM admin_audit_log');
    expect(more).toEqual([]);
    expect(a).toEqual({ tool: 'mailboxes', status: 'success', route: '/x', details: { action: 'mailbox_provider_add', address: ADDRESS, outcome: 'success', mailbox_id: out.mailbox.id, imap_user: LOGIN } });
    // Switched on, that same predicate picks it: the check above can fail.
    await q('UPDATE mailboxes SET ingest_enabled = 1');
    expect(await q(POLLED)).toHaveLength(1);
  });

  test('a 128-character name with an emoji is stored whole, by the engine\'s own count', async () => {
    name = `${'x'.repeat(126)}\u{1F600}yyy`;
    await add();
    const [r] = await q('SELECT display_name, CHAR_LENGTH(display_name) AS n FROM mailboxes');
    expect([r.display_name, r.n]).toEqual([`${'x'.repeat(126)}\u{1F600}`, 127]);
  });

  test('a row with the address in another case: refused, the provider not asked, the row as it was', async () => {
    await q('INSERT INTO mailboxes SET ?', [{ id: 4, address: 'Shoshana@FIRM.test', domain: 'firm.test', imap_host: 'h', imap_user: 'u', active: 0, ingest_folders: '{}' }]);
    await expect(add()).rejects.toMatchObject({ status: 409, message: `${ADDRESS} is already in YisraCase, as mailbox #4 (switched off).` });
    expect(global.fetch).not.toHaveBeenCalled();
    expect((await q('SELECT id, address, imap_user FROM mailboxes'))).toEqual([{ id: 4, address: 'Shoshana@FIRM.test', imap_user: 'u' }]);
    expect((await q('SELECT status FROM admin_audit_log'))).toEqual([{ status: 'refused' }]);
  });

  test('a sender for the address in another case: found, not linked, not touched', async () => {
    await q('INSERT INTO email_credentials SET ?', [{ id: 8, email: 'Shoshana@FIRM.test', provider: 'smtp', smtp_host: 'h', smtp_user: 'u', smtp_pass: 'p', from_name: 'X' }]);
    const before = await q('SELECT * FROM email_credentials');
    expect((await add()).did[2]).toMatch(/^The mailbox is not linked to a sender.*\(#8\)/);
    expect(await q('SELECT * FROM email_credentials')).toEqual(before);
    expect((await q('SELECT send_credential_id FROM mailboxes'))).toEqual([{ send_credential_id: null }]);
  });

  test('a marketing sender for the address is not one staff can send through', async () => {
    await q('INSERT INTO email_credentials SET ?', [{ id: 8, email: ADDRESS, provider: 'smtp', smtp_host: 'h', smtp_user: 'u', smtp_pass: 'p', from_name: 'X', bulk_ok: 1 }]);
    expect((await add()).did[2]).toBe('It cannot send from YisraCase yet: no sender is set up for it.');
  });

  test('the provider\'s list: a 500, no answer in time, a domain that is gone — each said, no login asked for, nothing written', async () => {
    const list = (status) => async () => ({ ok: false, status, text: async () => '{"error":"said"}' });
    for (const [answer, message] of [
      [list(500), `What Migadu says about ${ADDRESS} could not be read. Try again.`],
      [async () => { throw Object.assign(new Error('late'), { name: 'TimeoutError' }); }, 'Migadu did not answer.'],
      [list(404), 'Migadu does not list the domain firm.test any more.'],
    ]) {
      global.fetch = jest.fn(answer);
      await expect(add()).rejects.toMatchObject({ message, done: [], not_done: [`${ADDRESS} was not added to YisraCase by this press.`] });
      expect(global.fetch.mock.calls.map(([, o]) => o.method)).toEqual(['GET']);
    }
    expect(await q('SELECT id FROM mailboxes')).toEqual([]);
  });

  test('the INSERT fails after the login exists: no row, the login gone; a second press ends with one of everything', async () => {
    await q("CREATE TRIGGER t_fail AFTER INSERT ON mailboxes FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'no'");
    await expect(add()).rejects.toMatchObject({ status: 500, done: [], not_done: [`${ADDRESS} was not added to YisraCase by this press.`] });
    expect(await q('SELECT id FROM mailboxes')).toEqual([]);
    expect(atProvider.size).toBe(0);
    await q('DROP TRIGGER t_fail');
    await add();
    expect((await q('SELECT imap_user FROM mailboxes'))).toEqual([{ imap_user: LOGIN }]);
    expect([...atProvider.keys()]).toEqual(['yc-shoshana']);
    await nothingElse();
  });

  test('a row somebody else commits between the check and the INSERT: refused, one row, the login gone', async () => {
    const imap = require('../services/mailbox/imapTransport');
    imap.listFolders.mockImplementationOnce(async () => {
      await q('INSERT INTO mailboxes SET ?', [{ id: 9, address: ADDRESS, domain: 'firm.test', imap_host: 'h', imap_user: 'u', ingest_folders: '{}' }]);
      return { folders: [] };
    });
    await expect(add()).rejects.toMatchObject({ status: 409 });
    expect(await q('SELECT id FROM mailboxes')).toEqual([{ id: 9 }]);
    expect(atProvider.size).toBe(0);
  });

  test('a commit whose answer is lost while it is still being applied: waited for, then a success', async () => {
    const get = pool.getConnection.bind(pool);
    let landed = false; let nth = 0;
    jest.spyOn(pool, 'getConnection').mockImplementation(async () => {
      const c = await get();
      if (++nth !== 2) return c;                           // 1 = the lock's connection, 2 = the transaction's
      const commit = c.commit.bind(c); const rollback = c.rollback.bind(c); const release = c.release.bind(c);
      c.commit = async () => {
        c.rollback = async () => {};
        c.release = () => {};
        setTimeout(async () => { await commit(); landed = true; Object.assign(c, { commit, rollback, release }); release(); }, 300);
        throw Object.assign(new Error('gone'), { code: 'PROTOCOL_CONNECTION_LOST' });
      };
      return c;
    });
    const out = await add();
    expect(landed).toBe(true);
    expect(out.mailbox).toMatchObject({ address: ADDRESS, id: expect.any(Number) });
    expect((await q('SELECT imap_user FROM mailboxes'))).toEqual([{ imap_user: LOGIN }]);
    expect(atProvider.has('yc-shoshana')).toBe(true);
  });

  test('two at once, in different case: one is refused; one row, one login; the lock was given back', async () => {
    const out = await Promise.allSettled([add(), add({ domain: 'Firm.Test', local: 'Shoshana' })]);
    expect(out.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(out.find((r) => r.status === 'rejected').reason).toMatchObject({ status: 409, message: `${ADDRESS} is being added right now. Wait a minute, then reload the page.` });
    expect(await q('SELECT id FROM mailboxes')).toHaveLength(1);
    expect([...atProvider.keys()]).toEqual(['yc-shoshana']);
    await expect(add()).rejects.toMatchObject({ status: 409, message: expect.stringMatching(/already in YisraCase/) });
  });
});
