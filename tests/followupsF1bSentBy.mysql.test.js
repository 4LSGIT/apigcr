/**
 * Follow-ups F1b — rc_messages_log.sent_by and email_log.sent_by on the real
 * engine: the migration (scripts/followupsF1bSentBy.js) and the writes.
 *
 * The tables are lifted from ref/database.sql as it stands (without sent_by —
 * the dump gains it once the migration has run live), keys and AUTO_INCREMENT
 * included, so this proves what a mock cannot:
 *   - the ADD COLUMN is accepted ALGORITHM=INSTANT on both real definitions
 *     (InnoDB's row-version count moves by exactly one: no rebuild), lands
 *     typed like users.user, every existing row NULL; CHECK writes nothing;
 *     --apply resumes and refuses a column of the wrong shape;
 *   - the REAL phoneService and emailService (through the smtp, gmail and
 *     pabbly adapters) write the value: a user id, 0 stored as 0 and NOT as
 *     NULL (mysql2 and a falsy value is the trap), NULL when omitted, on the
 *     success AND the failure row; a bad value throws before anything is sent;
 *     a null options argument is no sender (NULL), not a TypeError;
 *   - BACKEND BEFORE MIGRATION (F1b review): with the column gone, every log
 *     INSERT is refused — the send still succeeds, and each writer raises ONE
 *     error-severity system_alerts row per table per day (lib/logWriteAlert),
 *     however many sends; a missing system_alerts table does not break a send.
 * Only the providers are stubbed: the phone adapter's HTTP call, nodemailer's
 * transport, the Gmail/Pabbly fetch, the SMTP password decrypt and the Gmail
 * OAuth header lookup.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Give it its OWN local *_test DB: it drops and rebuilds users, rc_messages_log,
 * email_log, phone_lines, credentials, email_credentials, app_settings,
 * system_alerts and alert_state.
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_followups_f1b_test npx jest tests/followupsF1bSentBy.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

jest.mock('../services/adapters/phone/ringcentral', () => ({
  ...jest.requireActual('../services/adapters/phone/ringcentral'),
  sendSms: jest.fn(async () => ({ id: 'rc-sms-1' })),
  sendMms: jest.fn(async () => ({ id: 'rc-mms-1' })),
}));
const mockSendMail = jest.fn();
jest.mock('nodemailer', () => ({ createTransport: () => ({ sendMail: (...a) => mockSendMail(...a) }) }));
jest.mock('../lib/credentialCrypto', () => ({
  ...jest.requireActual('../lib/credentialCrypto'),
  isEncrypted: () => true,
  decrypt: () => 'pw',
}));
jest.mock('../lib/credentialInjection', () => ({
  ...jest.requireActual('../lib/credentialInjection'),
  buildHeadersForCredential: jest.fn(async () => ({ Authorization: 'Bearer test' })),
}));

const migrate = require('../scripts/followupsF1bSentBy');
const rcAdapter = require('../services/adapters/phone/ringcentral');
const injection = require('../lib/credentialInjection');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[followupsF1bSentBy.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const DUMP = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
const LINES = DUMP.split('\n');
const TABLES = ['users', 'rc_messages_log', 'email_log', 'phone_lines', 'credentials', 'email_credentials', 'app_settings', 'system_alerts', 'alert_state'];

/** CREATE TABLE <t> from the dump, WITHOUT sent_by. */
function createSql(table) {
  const i = LINES.findIndex((l) => l.startsWith(`CREATE TABLE \`${table}\``));
  if (i < 0) throw new Error(`${table} missing from ref/database.sql`);
  const out = [];
  for (let j = i; j < LINES.length; j++) { out.push(LINES[j]); if (/^\) ENGINE=.*;$/.test(LINES[j])) break; }
  const kept = out.filter((l) => !l.trim().startsWith('`sent_by`'));
  kept[kept.length - 2] = kept[kept.length - 2].replace(/,\s*$/, '');
  return kept.join('\n').replace(/;$/, '');
}
/** The dump's own ALTER TABLE <t> statements (keys, AUTO_INCREMENT), no FKs, no counter. */
function alterSqls(table) {
  const re = new RegExp('^ALTER TABLE `' + table + '`\\n[\\s\\S]*?;$', 'gm');
  return (DUMP.match(re) || [])
    .filter((s) => !/ADD CONSTRAINT/.test(s))
    .map((s) => s.replace(/,\s*AUTO_INCREMENT=\d+/, '').replace(/;$/, ''));
}

const col = async (conn, table, name) => (await conn.query(
  `SELECT COLUMN_TYPE t, IS_NULLABLE n, COLUMN_DEFAULT d, COLUMN_COMMENT c, ORDINAL_POSITION p
     FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [table, name]))[0][0];
const lastCol = async (conn, table) => (await conn.query(
  'SELECT COLUMN_NAME n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION DESC LIMIT 1', [table]))[0][0].n;
const versions = async (conn, table) => Number((await conn.query(
  'SELECT TOTAL_ROW_VERSIONS v FROM information_schema.INNODB_TABLES WHERE NAME = CONCAT(DATABASE(), ?)', [`/${table}`]))[0][0].v);
const quiet = { log: () => {} };

/** Fire-and-forget log writes land a moment later: a bounded wait for N rows. */
async function rowsOf(pool, table, where, params, n = 1) {
  for (let i = 0; i < 100; i++) {
    const [rows] = await pool.query(`SELECT * FROM \`${table}\` WHERE ${where} ORDER BY id`, params);
    if (rows.length >= n) return rows;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`no ${table} row for ${where} ${JSON.stringify(params)} within 2 s`);
}

suite('F1b sent_by on the real engine', () => {
  let conn; let pool;
  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
    for (const t of TABLES) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    for (const t of TABLES) {
      await conn.query(createSql(t));
      for (const a of alterSqls(t)) await conn.query(a);
    }
    // Rows that exist before the migration: they must stay NULL.
    await conn.query("INSERT INTO rc_messages_log (type, from_number, to_number, message, status) VALUES ('sms', '2485550001', '+13135550155', 'old', 'success')");
    await conn.query("INSERT INTO email_log (source, message_id, from_email, processed_at) VALUES ('outbound-smtp', 'old-1', 'a@firm.test', NOW()), ('gmail-firm', 'old-2', 'b@firm.test', NOW())");
  });
  afterAll(async () => { if (pool) await pool.end(); if (conn) await conn.end(); });

  describe('the migration', () => {
    test('the lift is the tables before the migration', async () => {
      for (const t of migrate.TABLES) expect(await col(conn, t, 'sent_by')).toBeUndefined();
      expect((await col(conn, 'users', 'user')).t).toBe('tinyint');
    });

    test('without the Automations user as users.user 0 it refuses, in CHECK and in --apply, and adds nothing', async () => {
      await conn.query("INSERT INTO users (username, user_name, user_fname, user_lname, user_initials, user_auth, user, ringcentral) VALUES ('someone', 'S', 'S', 'S', 'S', 'authorized', 6, 0)");
      for (const apply of [false, true]) await expect(migrate.run(conn, { apply, ...quiet })).rejects.toThrow(/users\.user 0 is not the "automations" user/);
      for (const t of migrate.TABLES) expect(await col(conn, t, 'sent_by')).toBeUndefined();
      await conn.query("SET SESSION sql_mode = CONCAT(@@session.sql_mode, ',NO_AUTO_VALUE_ON_ZERO')");
      await conn.query("INSERT INTO users (username, user_name, user_fname, user_lname, user_initials, user_auth, user, ringcentral, roles) VALUES ('automations', 'Automations', 'A', 'A', 'AU', 'authorized', 0, 0, 'automation')");
      await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
    });

    test('CHECK reads and writes nothing', async () => {
      const out = [];
      await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
      expect(out.join('\n')).toMatch(/rc_messages_log\.sent_by: to add \(1 rows/);
      expect(out.join('\n')).toMatch(/email_log\.sent_by: to add \(2 rows/);
      expect(out[out.length - 1]).toMatch(/^\nGO — CHECK passed, nothing written\. Next: node scripts\/followupsF1bSentBy\.js --apply$/);
      for (const t of migrate.TABLES) expect(await col(conn, t, 'sent_by')).toBeUndefined();
    });

    test('the session waits at most 5 s for a metadata lock (the global default is a year)', async () => {
      await conn.query('SET SESSION lock_wait_timeout = 31536000');
      await migrate.run(conn, { apply: false, ...quiet });
      const [[r]] = await conn.query('SELECT @@session.lock_wait_timeout AS w');
      expect(Number(r.w)).toBe(5);
    });

    test('--apply adds both, INSTANT, typed like users.user, last, every existing row NULL', async () => {
      const before = {};
      for (const t of migrate.TABLES) before[t] = await versions(conn, t);
      const out = [];
      await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
      expect(out[out.length - 1]).toMatch(/^\nGO — rc_messages_log\.sent_by and email_log\.sent_by are live/);
      for (const t of migrate.TABLES) {
        const c = await col(conn, t, 'sent_by');
        expect([c.t, c.n, c.d]).toEqual(['tinyint', 'YES', null]);
        expect(c.c).toBe(migrate.COMMENTS[t]);
        expect(c.c).toMatch(/users\.user of the signed-in staff member/);
        expect(c.c).toMatch(/0 = an automation or an API-key caller/);
        expect(c.c).toMatch(/NULL = written before F1b/);
        expect(await lastCol(conn, t)).toBe('sent_by');
        expect(await versions(conn, t)).toBe(before[t] + 1);   // an instant column, not a rebuild (a rebuild resets it to 0)
        const [[r]] = await conn.query(`SELECT COUNT(*) n, COUNT(sent_by) stated FROM \`${t}\``);
        expect(Number(r.stated)).toBe(0);
      }
    });

    test('a second --apply and a CHECK find nothing left to do', async () => {
      const out = [];
      await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
      expect(out[out.length - 1]).toBe('\nGO — nothing left to do.');
      await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
      expect(out[out.length - 1]).toBe('\nGO — CHECK passed, nothing left to do.');
    });

    test('a sent_by of the wrong shape is refused and not touched', async () => {
      await conn.query('ALTER TABLE email_log MODIFY sent_by int DEFAULT NULL');
      await expect(migrate.run(conn, { apply: true, ...quiet })).rejects.toThrow(/email_log\.sent_by exists with the wrong shape \(type int, a comment this script did not write\)/);
      expect((await col(conn, 'email_log', 'sent_by')).t).toBe('int');
      await conn.query(`ALTER TABLE email_log MODIFY sent_by tinyint DEFAULT NULL COMMENT ${conn.escape(migrate.COMMENTS.email_log)}`);
      await expect(migrate.run(conn, { apply: false, ...quiet })).resolves.toEqual({ ok: true });
    });
  });

  describe('the writes (after the migration)', () => {
    const phoneService = require('../services/phoneService');
    const emailService = require('../services/emailService');
    let fetchSpy;

    beforeAll(async () => {
      pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 4 });
      await conn.query("INSERT INTO credentials (id, name, type) VALUES (1, 'rc', 'bearer'), (2, 'gmail', 'oauth2')");
      await conn.query("INSERT INTO phone_lines (phone_number, provider, credential_id, active, mms_capable) VALUES ('2485550001', 'ringcentral', 1, 1, 1)");
      await conn.query(`INSERT INTO email_credentials (email, smtp_host, smtp_port, smtp_user, smtp_pass, from_name, provider, credential_id) VALUES
        ('smtp@firm.test', 'smtp.firm.test', 587, 'u', 'ENCv1:x', 'Firm', 'smtp', NULL),
        ('gm@firm.test', '', 0, '', '', 'Firm', 'gmail', 2),
        ('pb@firm.test', '', 0, '', '', 'Firm', 'pabbly', NULL)`);
      await conn.query("INSERT INTO app_settings (`key`, `value`) VALUES ('pabbly_internal_url', 'https://pabbly.test/hook')");
      fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (url) => {
        if (String(url).startsWith('https://gmail.googleapis.com')) return { ok: true, status: 200, json: async () => ({ id: 'gm-id-1', threadId: 't1' }), text: async () => '' };
        return { ok: true, status: 200, json: async () => ({}), text: async () => '' };
      });
    });
    afterAll(() => { if (fetchSpy) fetchSpy.mockRestore(); });
    beforeEach(() => {
      mockSendMail.mockReset();
      mockSendMail.mockImplementation(async (o) => ({ messageId: o.messageId || `<m-${Math.random()}@firm.test>`, response: '250 ok', accepted: [o.to], rejected: [] }));
    });

    test('sendSms: a staff id lands as itself', async () => {
      await phoneService.sendSms(pool, '2485550001', '3135550101', 'staff text', { sentBy: 6 });
      const [row] = await rowsOf(pool, 'rc_messages_log', 'message = ?', ['staff text']);
      expect(row.sent_by).toBe(6);
    });

    test('sendSms: 0 is stored as 0, not NULL', async () => {
      await phoneService.sendSms(pool, '2485550001', '3135550102', 'automation text', { sentBy: 0 });
      const [row] = await rowsOf(pool, 'rc_messages_log', 'message = ?', ['automation text']);
      expect(row.sent_by).toBe(0);
      expect(row.sent_by).not.toBeNull();
      const [[n]] = await pool.query("SELECT COUNT(*) c FROM rc_messages_log WHERE message = 'automation text' AND sent_by = 0");
      expect(Number(n.c)).toBe(1);
    });

    test('sendSms: omitted → NULL (no default inside the service)', async () => {
      await phoneService.sendSms(pool, '2485550001', '3135550103', 'unstated text');
      const [row] = await rowsOf(pool, 'rc_messages_log', 'message = ?', ['unstated text']);
      expect(row.sent_by).toBeNull();
    });

    test('sendSms: the provider refuses — the error row carries the value too', async () => {
      rcAdapter.sendSms.mockRejectedValueOnce(new Error('provider down'));
      await expect(phoneService.sendSms(pool, '2485550001', '3135550104', 'refused text', { sentBy: 0 })).rejects.toThrow('provider down');
      const [row] = await rowsOf(pool, 'rc_messages_log', 'message = ?', ['refused text']);
      expect([row.status, row.sent_by]).toEqual(['error', 0]);
    });

    test('sendMms: the value lands on the mms row', async () => {
      await phoneService.sendMms(pool, '2485550001', '3135550105', 'mms text', 'https://files.test/a.png', { sentBy: 6 });
      const [row] = await rowsOf(pool, 'rc_messages_log', 'message = ?', ['mms text']);
      expect([row.type, row.sent_by]).toEqual(['mms', 6]);
    });

    test.each([['a string id', '6'], ['out of range', 300], ['negative', -1], ['a fraction', 1.5], ['a boolean', true]])(
      'a bad sentBy (%s) throws before anything is sent, and writes no row', async (_n, bad) => {
        rcAdapter.sendSms.mockClear();
        await expect(phoneService.sendSms(pool, '2485550001', '3135550106', `bad ${String(bad)}`, { sentBy: bad })).rejects.toThrow(/sentBy must be a users\.user/);
        expect(rcAdapter.sendSms).not.toHaveBeenCalled();
        rcAdapter.sendMms.mockClear();
        await expect(phoneService.sendMms(pool, '2485550001', '3135550106', `bad ${String(bad)}`, 'https://files.test/b.png', { sentBy: bad })).rejects.toThrow(/sentBy must be a users\.user/);
        expect(rcAdapter.sendMms).not.toHaveBeenCalled();
        mockSendMail.mockClear();
        await expect(emailService.sendEmail(pool, { from: 'smtp@firm.test', to: 'x@y.test', subject: `bad ${String(bad)}`, text: 't', sent_by: bad })).rejects.toThrow(/sentBy must be a users\.user/);
        expect(mockSendMail).not.toHaveBeenCalled();
        await new Promise((r) => setTimeout(r, 60));
        const [[n]] = await pool.query('SELECT (SELECT COUNT(*) FROM rc_messages_log WHERE message = ?) + (SELECT COUNT(*) FROM email_log WHERE subject = ?) c', [`bad ${String(bad)}`, `bad ${String(bad)}`]);
        expect(Number(n.c)).toBe(0);
      });

    test('sendEmail (smtp): a staff id, 0, and omitted', async () => {
      await emailService.sendEmail(pool, { from: 'smtp@firm.test', to: 'x@y.test', subject: 'smtp staff', text: 't', sent_by: 6 });
      await emailService.sendEmail(pool, { from: 'smtp@firm.test', to: 'x@y.test', subject: 'smtp auto', text: 't', sent_by: 0 });
      await emailService.sendEmail(pool, { from: 'smtp@firm.test', to: 'x@y.test', subject: 'smtp unstated', text: 't' });
      const by = async (s) => (await rowsOf(pool, 'email_log', 'subject = ?', [s]))[0];
      expect([(await by('smtp staff')).source, (await by('smtp staff')).sent_by]).toEqual(['outbound-smtp', 6]);
      expect((await by('smtp auto')).sent_by).toBe(0);
      expect((await by('smtp unstated')).sent_by).toBeNull();
    });

    test('sendEmail (smtp): the relay refuses — the FAILED row carries the value', async () => {
      mockSendMail.mockRejectedValueOnce(Object.assign(new Error('Invalid login: 535'), { responseCode: 535 }));
      await expect(emailService.sendEmail(pool, { from: 'smtp@firm.test', to: 'x@y.test', subject: 'smtp refused', text: 't', sent_by: 0 })).rejects.toThrow('535');
      const [row] = await rowsOf(pool, 'email_log', 'subject = ?', ['smtp refused']);
      expect(row.message_id).toMatch(/^FAILED-/);
      expect(row.sent_by).toBe(0);
    });

    test('sendEmailDirect (gmail — the comms hub path): the value lands on the outbound-gmail row; the auth-failed row too', async () => {
      const [[row]] = await pool.query("SELECT * FROM email_credentials WHERE email = 'gm@firm.test'");
      await emailService.sendEmailDirect(pool, row, { from: 'gm@firm.test', to: 'x@y.test', subject: 'gmail staff', text: 't', sent_by: 6 });
      const [sent] = await rowsOf(pool, 'email_log', 'subject = ?', ['gmail staff']);
      expect([sent.source, sent.message_id, sent.sent_by]).toEqual(['outbound-gmail', 'gm-id-1', 6]);
      injection.buildHeadersForCredential.mockResolvedValueOnce({});
      await expect(emailService.sendEmailDirect(pool, row, { from: 'gm@firm.test', to: 'x@y.test', subject: 'gmail noauth', text: 't', sent_by: 0 })).rejects.toThrow();
      const [failed] = await rowsOf(pool, 'email_log', 'subject = ?', ['gmail noauth']);
      expect([failed.message_id.startsWith('FAILED-'), failed.sent_by]).toEqual([true, 0]);
    });

    test('sendEmail (pabbly): 0 lands as 0, omitted as NULL', async () => {
      await emailService.sendEmail(pool, { from: 'pb@firm.test', to: 'x@y.test', subject: 'pabbly auto', text: 't', sent_by: 0 });
      // pabbly's message_id is PABBLY-<ms>, UNIQUE with source: two sends in one millisecond lose the second
      // row (pre-existing, not F1b's) — so the second send waits past the millisecond.
      await new Promise((r) => setTimeout(r, 5));
      await emailService.sendEmail(pool, { from: 'pb@firm.test', to: 'x@y.test', subject: 'pabbly unstated', text: 't' });
      const [a] = await rowsOf(pool, 'email_log', 'subject = ?', ['pabbly auto']);
      const [u] = await rowsOf(pool, 'email_log', 'subject = ?', ['pabbly unstated']);
      expect([a.source, a.sent_by, u.sent_by]).toEqual(['outbound-pabbly', 0, null]);
    });

    test('the rows written before the migration are still NULL', async () => {
      const [rows] = await pool.query("SELECT sent_by FROM email_log WHERE message_id IN ('old-1', 'old-2') UNION ALL SELECT sent_by FROM rc_messages_log WHERE message = 'old'");
      expect(rows.map((r) => r.sent_by)).toEqual([null, null, null]);
    });

    test('a null options argument is no sender (NULL), not a TypeError', async () => {
      await phoneService.sendSms(pool, '2485550001', '3135550107', 'null opts sms', null);
      await phoneService.sendMms(pool, '2485550001', '3135550107', 'null opts mms', 'https://files.test/c.png', null);
      const [a] = await rowsOf(pool, 'rc_messages_log', 'message = ?', ['null opts sms']);
      const [b] = await rowsOf(pool, 'rc_messages_log', 'message = ?', ['null opts mms']);
      expect([a.sent_by, b.sent_by]).toEqual([null, null]);
    });

    test('a bad value is refused under the name of the function that was called', async () => {
      const [[row]] = await pool.query("SELECT * FROM email_credentials WHERE email = 'smtp@firm.test'");
      await expect(emailService.sendEmail(pool, { from: 'smtp@firm.test', to: 'x@y.test', subject: 'label a', text: 't', sent_by: 'x' }))
        .rejects.toThrow(/^emailService\.sendEmail: sentBy must be/);
      await expect(emailService.sendEmailDirect(pool, row, { from: 'smtp@firm.test', to: 'x@y.test', subject: 'label b', text: 't', sent_by: 'x' }))
        .rejects.toThrow(/^emailService\.sendEmailDirect: sentBy must be/);
      await expect(phoneService.sendMms(pool, '2485550001', '3135550108', 'label c', 'https://files.test/d.png', { sentBy: 'x' }))
        .rejects.toThrow(/^phoneService\.sendMms: sentBy must be/);
    });

    describe('backend before migration: the column is missing', () => {
      /** Bounded wait for the fire-and-forget alert, then a settle so a second (wrong) row would show. */
      async function alertsFor(table) {
        for (let i = 0; i < 100; i++) {
          const [r] = await pool.query('SELECT * FROM system_alerts WHERE group_key = ?', [`log_write_missing_column:${table}`]);
          if (r.length) break;
          await new Promise((res) => setTimeout(res, 20));
        }
        await new Promise((res) => setTimeout(res, 150));
        const [rows] = await pool.query('SELECT * FROM system_alerts WHERE group_key = ? ORDER BY id', [`log_write_missing_column:${table}`]);
        return rows;
      }
      const one = (rows, table) => {
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ severity: 'error', source: 'send_log', kind: 'log_write_missing_column' });
        expect(rows[0].dedup_key).toBe(`log_write_missing_column:${table}:error:${new Date().toISOString().slice(0, 10)}`);
      };
      beforeAll(async () => {
        await conn.query('ALTER TABLE rc_messages_log DROP COLUMN sent_by');
        await conn.query('ALTER TABLE email_log DROP COLUMN sent_by');
      });
      beforeEach(async () => { await pool.query('DELETE FROM system_alerts'); await pool.query('DELETE FROM alert_state'); });

      test('phoneService: three sends go out, no row is written, ONE error alert for rc_messages_log', async () => {
        rcAdapter.sendSms.mockClear();
        rcAdapter.sendMms.mockClear();
        await phoneService.sendSms(pool, '2485550001', '3135550110', 'nocol 1', { sentBy: 6 });
        await phoneService.sendSms(pool, '2485550001', '3135550110', 'nocol 2', { sentBy: 0 });
        await phoneService.sendMms(pool, '2485550001', '3135550110', 'nocol 3', 'https://files.test/e.png');
        expect([rcAdapter.sendSms.mock.calls.length, rcAdapter.sendMms.mock.calls.length]).toEqual([2, 1]);
        one(await alertsFor('rc_messages_log'), 'rc_messages_log');
        const [[n]] = await pool.query("SELECT COUNT(*) c FROM rc_messages_log WHERE message LIKE 'nocol %'");
        expect(Number(n.c)).toBe(0);
        expect(await alertsFor('email_log')).toHaveLength(0);
      });

      test('the smtp adapter: two sends go out, ONE error alert for email_log', async () => {
        await emailService.sendEmail(pool, { from: 'smtp@firm.test', to: 'x@y.test', subject: 'nocol smtp 1', text: 't', sent_by: 6 });
        await emailService.sendEmail(pool, { from: 'smtp@firm.test', to: 'x@y.test', subject: 'nocol smtp 2', text: 't' });
        expect(mockSendMail).toHaveBeenCalledTimes(2);
        one(await alertsFor('email_log'), 'email_log');
      });

      test('the gmail adapter: the send goes out, ONE error alert for email_log', async () => {
        const [[row]] = await pool.query("SELECT * FROM email_credentials WHERE email = 'gm@firm.test'");
        await expect(emailService.sendEmailDirect(pool, row, { from: 'gm@firm.test', to: 'x@y.test', subject: 'nocol gmail', text: 't', sent_by: 6 })).resolves.toBeTruthy();
        one(await alertsFor('email_log'), 'email_log');
      });

      test('the pabbly adapter: the send goes out, ONE error alert for email_log', async () => {
        await expect(emailService.sendEmail(pool, { from: 'pb@firm.test', to: 'x@y.test', subject: 'nocol pabbly', text: 't', sent_by: 0 })).resolves.toBeTruthy();
        one(await alertsFor('email_log'), 'email_log');
      });

      test('with system_alerts missing too, a send still succeeds (the alert never throws into the send path)', async () => {
        await conn.query('RENAME TABLE system_alerts TO system_alerts_away');
        try {
          await expect(phoneService.sendSms(pool, '2485550001', '3135550111', 'nocol noalert', { sentBy: 6 })).resolves.toBeTruthy();
          await expect(emailService.sendEmail(pool, { from: 'smtp@firm.test', to: 'x@y.test', subject: 'nocol noalert', text: 't' })).resolves.toBeTruthy();
          await new Promise((res) => setTimeout(res, 150));
        } finally {
          await conn.query('RENAME TABLE system_alerts_away TO system_alerts');
        }
      });
    });
  });
});
