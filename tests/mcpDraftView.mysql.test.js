// tests/mcpDraftView.mysql.test.js
//
// Message drafts D2 on REAL MySQL — the person's own routes for one filed
// draft (routes/api.mcpDrafts.js over services/mcpDrafts.js), with the REAL
// services that say what a mailbox, a phone line, a stored message and a
// contact are to that person (mailboxSendService, mailboxService,
// phoneCommsService). Nothing is mocked: the router runs behind the real staff
// gate over http, on a pool to the scratch engine.
//
// ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
//   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/mcp_drafts_s2_test npx jest --runTestsByPath tests/mcpDraftView.mysql.test.js --runInBand
// A scratch server only (tests/helpers/twinUrl.js: an explicit port that is
// not 3306, a *_test database). This suite DROPS and recreates mcp_drafts,
// mcp_grants, mcp_clients, app_settings, users, channel_grants, mailboxes,
// email_credentials, phone_lines, mail_messages, contacts, contact_emails,
// contact_phones and jwt_api_audit_log (production DDL from ref/database.sql:
// columns, keys and CHECKs; no foreign keys, no triggers), and drops them when
// it ends. It changes no server global and makes no account. Give it a
// database of its own: it shares table names with tests/mcpDrafts.mysql.test.js.
//
// WHAT IS LOCKED
//   - OWNER ONLY, on the engine: the owner reads the draft; another person
//     gets the one 404 from all five routes, byte for byte the answer for a
//     draft that does not exist, and changes nothing.
//   - The row as mysql2 hands it back: recipients (a JSON column) as the send
//     body's shape, the times (DATETIME, UTC) as ISO text, the filing app's
//     name through the join.
//   - Can the person STILL send, on the real grant tables: yes; read only; no
//     grant and no such mailbox are ONE answer with no address; a mailbox
//     switched off; a superuser with no grant row (their own sign-in); the
//     same four for a phone line.
//   - A reply: the stored message when the person can read it; one in a
//     mailbox they cannot read and one that does not exist are one answer.
//   - Whose a recipient is, by the statements on the real column types: an
//     address in any case; an ended address and
//     an ended number belong to nobody; a number in any spelling.
//   - A request value that is a list never reaches a comparison.
//   - Discard and the send record AT ONCE: exactly one wins, the other is told
//     so, and the row never holds both ends; the same call twice at once is
//     one change.
//   - The mark of a started send (send_started_at, the column
//     scripts/mcpDraftsD2Migrate.js adds — added here by the script's own
//     statement when ref/database.sql does not hold it yet): written once, in
//     UTC, by the first of many calls at once; answered the same ever after;
//     refused for a sent or discarded draft; another person's is the one 404.
//   - A schema WITHOUT that column (the code deployed before its migration):
//     every route is a clean 500, on the engine's own ER_BAD_FIELD_ERROR, and
//     nothing is written.
//   - The setting gate on the engine's own value, and the table not there.
// Hosts are example.test and numbers 555; every value is made up.
'use strict';

jest.setTimeout(60000);
process.env.JWT_SECRET = 'mcp-draft-view-twin-test-secret';   // secret-scan: allow — a made-up test value
process.env.JWT_VERSION = '1';

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const mysql = require('mysql2/promise');
const { checkTwinUrl } = require('./helpers/twinUrl');
const D1 = require('../scripts/mcpDraftsD1Migrate');
const D2 = require('../scripts/mcpDraftsD2Migrate');

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[mcpDraftView.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const LIVE_MODE = 'NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

// CREATE + index/auto-increment ALTER blocks for `tables`, line-based (COMMENTs carry ';'). No triggers, no foreign keys.
function schemaFor(tables) {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const c = lines[i].match(/^CREATE TABLE `([^`]+)` \($/);
    const a = lines[i].match(/^ALTER TABLE `([^`]+)`$/);
    if ((c && tables.includes(c[1])) || (a && tables.includes(a[1]))) {
      const buf = [];
      for (; i < lines.length; i++) { buf.push(lines[i]); if (c ? /^\) ENGINE=.*;$/.test(lines[i]) : /;$/.test(lines[i])) break; }
      const s = buf.join('\n');
      if (!/ADD CONSTRAINT/.test(s)) out.push(s);
    }
  }
  return out;
}

d('message drafts D2: the person\'s own routes for one draft, on real MySQL', () => {
  let pool; let server; let port;
  // Every wait here is bounded: a query or a request that never answers fails the run, it does not hang it.
  const bounded = (p, ms, what) => Promise.race([p, new Promise((_, no) => { setTimeout(() => no(new Error(`${what} got no answer in ${ms} ms`)), ms).unref(); })]);
  const q = async (sql, p) => (await bounded(pool.query(sql, p), 15000, 'a query'))[0];
  const TABLES = ['mcp_drafts', 'mcp_grants', 'mcp_clients', 'app_settings', 'users', 'channel_grants', 'mailboxes', 'email_credentials', 'phone_lines', 'mail_messages',
    'contacts', 'contact_emails', 'contact_phones', 'jwt_api_audit_log'];
  const ROOT = 6; const DANA = 7; const FRED = 9;
  const BOX = 5; const READ_BOX = 6; const OTHER_BOX = 7; const OFF_BOX = 8; const NO_BOX = 999;
  const LINE = 2; const READ_LINE = 3; const OTHER_LINE = 4; const OFF_LINE = 5; const NO_LINE = 99;
  const MSG = 900; const OTHER_MSG = 901; const NO_MSG = 999;
  const GRANT = {};
  const NOT_FOUND = '{"status":"error","message":"Draft not found"}';

  const token = (sub, roles = ['staff']) => jwt.sign({ sub, username: `user${sub}`, user_type: 1, user_auth: 'authorized', roles, aud: 'staff', ver: 1 }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const TOKENS = {};
  // → { status, body (parsed), text (the bytes as sent) }
  const call = (who, method, url, body) => bounded(new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: url,
      headers: { ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }), Authorization: 'Bearer ' + TOKENS[who] } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { let b = null; try { b = data ? JSON.parse(data) : null; } catch (_) { b = data; } resolve({ status: res.statusCode, body: b, text: data }); });
    });
    req.on('error', reject);
    req.end(payload === null ? undefined : payload);
  }), 20000, `${method} ${url}`);
  const get = (who, id) => call(who, 'GET', '/api/mcp-drafts/' + id);
  const draftOf = async (who, id) => { const r = await get(who, id); expect([r.status, r.body && r.body.status]).toEqual([200, 'success']); return r.body.draft; };

  // One draft written straight to the table → its id.
  const file = async (over = {}) => {
    const r = { grant_id: GRANT.dana, user_id: DANA, channel: 'email', from_id: BOX, recipients: JSON.stringify({ to: ['client@example.test'], cc: [] }), subject: 'Your hearing',
      body: 'Dear client,\nyour hearing is on Monday.', in_reply_to_message_fk: null, ...over };
    return (await q('INSERT INTO mcp_drafts SET ?', [r])).insertId;
  };
  const text = (over = {}) => file({ channel: 'sms', from_id: LINE, recipients: JSON.stringify({ to: '2485550123' }), subject: null, body: 'Your hearing is on Monday.', ...over });
  const rowOf = async (id) => (await q('SELECT sent_at, discarded_at, provider_message_id FROM mcp_drafts WHERE id = ?', [id]))[0];
  const hasMark = async () => (await q("SELECT COUNT(*) n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_drafts' AND COLUMN_NAME IN ('send_started_at', 'send_starts')"))[0].n === 2;
  const markOf = async (id) => (await q('SELECT send_started_at FROM mcp_drafts WHERE id = ?', [id]))[0].send_started_at;
  const startsOf = async (id) => (await q('SELECT send_starts FROM mcp_drafts WHERE id = ?', [id]))[0].send_starts;
  const mark = (who, id, body = {}) => call(who, 'POST', `/api/mcp-drafts/${id}/sending`, body);
  const setting = async (v) => {
    await q("DELETE FROM app_settings WHERE `key` = 'mcp_drafts_enabled'");
    if (v !== undefined) await q("INSERT INTO app_settings (`key`, `value`) VALUES ('mcp_drafts_enabled', ?)", [v]);
  };

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 10, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00', innodb_lock_wait_timeout = 10`));
    await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');     // production's default
    await q('DROP TABLE IF EXISTS mcp_snippets');                                   // a sibling's child of mcp_grants, were it left behind
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    for (const s of schemaFor(TABLES)) await q(s);
    // The table in the shape the code needs. ref/database.sql holds send_started_at and send_starts only once the migration has run on
    // production and a commit has regenerated the dump: until then the script's own statement adds it here.
    if (!(await hasMark())) await q(D2.ALTER_SQL);
    const cols = (await q("SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_drafts' ORDER BY ORDINAL_POSITION")).map((r) => r.n);
    if (cols.join(',') !== D1.COLUMNS_D2.map((c) => c.name).join(',')) throw new Error('mcp_drafts was not built in the shape with send_started_at and send_starts: ' + cols.join(','));
    await q("INSERT INTO mcp_clients (id, client_id, client_name, redirect_uris) VALUES (3, 'made-up-client', 'Example AI', '[\"https://ai.example.test/callback\"]')").catch(async () => {
      // the columns this test relies on, whatever else the table asks for
      await q("INSERT INTO mcp_clients SET id = 3, client_name = 'Example AI'");
    });
    const grant = async (name, userId) => {
      const r = await q(`INSERT INTO mcp_grants (user_id, mcp_client_id, redirect_uri, resource, host, jwt_version)
        VALUES (?, 3, 'https://ai.example.test/callback', 'https://app.example.test/mcp', 'app.example.test', 1)`, [userId]);
      GRANT[name] = r.insertId;
    };
    await grant('root', ROOT); await grant('dana', DANA); await grant('fred', FRED);
    await q(`INSERT INTO users (user, user_name, username, user_fname, user_lname, user_initials, user_type, user_auth, roles, email, ringcentral) VALUES
      (6, 'Root', 'root.person', 'Root', 'Person', 'RP', 1, 'authorized', 'su,staff', 'root@example.test', 0),
      (7, 'Dana', 'dana', 'Dana', 'Example', 'DE', 1, 'authorized', 'staff', 'dana@example.test', 0),
      (9, 'Fred', 'fred', 'Fred', 'Example', 'FE', 1, 'authorized', 'staff', 'fred@example.test', 0)`);
    await q("INSERT INTO email_credentials (id, email, smtp_host, smtp_port, smtp_user, smtp_pass, from_name, bulk_ok) VALUES (3, 'office@example.test', 'smtp.example.test', 465, 'u', 'made-up', 'Office', 0)");
    await q(`INSERT INTO mailboxes (id, address, display_name, domain, imap_host, imap_user, active, send_credential_id) VALUES
      (?, 'office@example.test', 'Office', 'example.test', 'imap.example.test', 'u', 1, 3),
      (?, 'records@example.test', 'Records', 'example.test', 'imap.example.test', 'u', 1, 3),
      (?, 'partner@example.test', NULL, 'example.test', 'imap.example.test', 'u', 1, 3),
      (?, 'old@example.test', NULL, 'example.test', 'imap.example.test', 'u', 0, 3)`, [BOX, READ_BOX, OTHER_BOX, OFF_BOX]);
    await q(`INSERT INTO phone_lines (id, phone_number, display_name, provider, credential_id, active) VALUES
      (?, '2485550100', 'Front desk', 'ringcentral', 1, 1), (?, '2485550101', NULL, 'ringcentral', 1, 1), (?, '2485550102', NULL, 'ringcentral', 1, 1), (?, '2485550103', NULL, 'ringcentral', 1, 0)`, [LINE, READ_LINE, OTHER_LINE, OFF_LINE]);
    // Dana: send on BOX, OFF_BOX, LINE, OFF_LINE; read only on READ_BOX and READ_LINE; nothing on the OTHER ones. Root: no row at all.
    await q(`INSERT INTO channel_grants (user, channel_type, channel_id, can_read, can_send, can_manage, granted_by) VALUES
      (7, 'mailbox', ?, 1, 1, 0, 6), (7, 'mailbox', ?, 1, 1, 0, 6), (7, 'mailbox', ?, 1, 0, 0, 6),
      (7, 'phone_line', ?, 1, 1, 0, 6), (7, 'phone_line', ?, 1, 1, 0, 6), (7, 'phone_line', ?, 1, 0, 0, 6)`, [BOX, OFF_BOX, READ_BOX, LINE, OFF_LINE, READ_LINE]);
    await q(`INSERT INTO mail_messages (id, mailbox_id, folder, from_addr, subject, date) VALUES
      (?, ?, 'INBOX', 'Jane Client <client@example.test>', 'Your question', '2026-12-28 09:30:00'), (?, ?, 'INBOX', 'x@example.test', 'Partner only', '2026-12-28 10:00:00')`, [MSG, BOX, OTHER_MSG, OTHER_BOX]);
    // Contacts: 41 Jane (client@, 2485550123), 42 John (john@; once held old@ and 2485550199), 43 with no name (noname@).
    // An ACTIVE address or number has one holder (uk_email_active, uk_phone_active), so a recipient has at most one contact here.
    await q("INSERT INTO contacts (contact_id, contact_name, contact_fname, contact_lname) VALUES (41, 'Jane Client', 'Jane', 'Client'), (42, 'John Client', 'John', 'Client'), (43, '', '', '')");
    await q(`INSERT INTO contact_emails (contact_id, email, end_date) VALUES (41, 'Client@Example.test', NULL), (42, 'john@example.test', NULL), (42, 'old@example.test', '2026-01-01'), (43, 'noname@example.test', NULL)`);
    await q(`INSERT INTO contact_phones (contact_id, phone, end_date) VALUES (41, '2485550123', NULL), (42, '2485550199', '2026-01-01')`);
    TOKENS.dana = token(DANA); TOKENS.fred = token(FRED); TOKENS.root = token(ROOT, ['su', 'staff']);

    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use((req, _res, next) => { req.db = pool; next(); });
    app.use(require('../routes/api.mcpDrafts'));
    server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    port = server.address().port;
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    if (server) await bounded(new Promise((r) => server.close(r)), 5000, 'closing the server').catch(() => {});
    if (pool) {
      for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``).catch(() => {});
      await bounded(pool.end(), 5000, 'closing the pool').catch(() => {});
    }
  });
  beforeEach(async () => {
    await q('DELETE FROM mcp_drafts');
    await setting('1');
  });

  describe('owner only', () => {
    test('the owner reads the draft as the engine holds it: the JSON column, the times, the filing app\'s name, the contacts', async () => {
      const id = await file({ recipients: JSON.stringify({ to: ['client@example.test', 'nobody@example.test'], cc: ['noname@example.test'] }) });
      await q("UPDATE mcp_drafts SET created_at = '2026-12-29 15:04:05' WHERE id = ?", [id]);
      const r = await get('dana', id);
      expect(r.status).toBe(200);
      expect(r.body).toEqual({ status: 'success', draft: {
        id, channel: 'email', state: 'waiting', created_at: '2026-12-29T15:04:05.000Z', sent_at: null, discarded_at: null, send_started_at: null, send_starts: 0, client_name: 'Example AI',
        from: { id: BOX, address: 'office@example.test', name: 'Office', can_send: true, why: null, why_text: null, signature: expect.any(Boolean) },
        recipients: { to: ['client@example.test', 'nobody@example.test'], cc: ['noname@example.test'] },
        who: [
          { value: 'client@example.test', contacts: [{ contact_id: 41, name: 'Jane Client' }] },
          { value: 'nobody@example.test', contacts: null },
          { value: 'noname@example.test', contacts: [{ contact_id: 43, name: null }] },
        ],
        subject: 'Your hearing', body: 'Dear client,\nyour hearing is on Monday.', in_reply_to_message_fk: null, reply: null,
        limits: { recipients_max: 5, subject_max: 500, body_max: 200000 },
      } });
    });

    test('another person gets the one 404 from all five routes — the bytes of a draft that does not exist — and changes nothing', async () => {
      const id = await file();
      const calls = (who, n) => [['GET', `/api/mcp-drafts/${n}`, undefined], ['POST', `/api/mcp-drafts/${n}/who`, { values: ['client@example.test'] }],
        ['POST', `/api/mcp-drafts/${n}/sending`, {}], ['POST', `/api/mcp-drafts/${n}/discard`, {}], ['POST', `/api/mcp-drafts/${n}/sent`, { provider_message_id: 'x' }]].map(([m, u, b]) => call(who, m, u, b));
      const other = await Promise.all(calls('fred', id));
      const none = await Promise.all(calls('fred', id + 1000));
      expect(other.map((r) => [r.status, r.text])).toEqual([[404, NOT_FOUND], [404, NOT_FOUND], [404, NOT_FOUND], [404, NOT_FOUND], [404, NOT_FOUND]]);
      expect(none.map((r) => [r.status, r.text])).toEqual(other.map((r) => [r.status, r.text]));
      expect(await rowOf(id)).toEqual({ sent_at: null, discarded_at: null, provider_message_id: null });
      // a superuser is not the owner either
      expect((await Promise.all(calls('root', id))).map((r) => r.status)).toEqual([404, 404, 404, 404, 404]);
      expect(await rowOf(id)).toEqual({ sent_at: null, discarded_at: null, provider_message_id: null });
      expect(await markOf(id)).toBeNull();
      // and the owner's own id, with a draft filed for Fred, is not Dana's
      const freds = await file({ grant_id: GRANT.fred, user_id: FRED });
      expect([(await get('dana', freds)).text, (await get('fred', freds)).status]).toEqual([NOT_FOUND, 200]);
    });
  });

  describe('can the person still send from it, on the real grant tables', () => {
    const fromOf = async (who, over) => (await draftOf(who, await file(over))).from;
    const noAccess = (id) => ({ id, address: null, name: null, can_send: false, why: 'no_access', why_text: null });
    test('a mailbox: read only; no grant and no such mailbox are one answer that names nothing; switched off', async () => {
      expect(await fromOf('dana', { from_id: READ_BOX })).toEqual({ id: READ_BOX, address: 'records@example.test', name: 'Records', can_send: false, why: 'read_only', why_text: null, signature: false });
      expect(await fromOf('dana', { from_id: OTHER_BOX })).toEqual(noAccess(OTHER_BOX));
      expect(await fromOf('dana', { from_id: NO_BOX })).toEqual(noAccess(NO_BOX));
      const off = await fromOf('dana', { from_id: OFF_BOX });
      expect([off.can_send, off.why, off.address]).toEqual([false, expect.stringMatching(/^(cannot_send|read_only)$/), 'old@example.test']);
      // access taken away after the draft was filed
      const id = await file();
      expect((await draftOf('dana', id)).from.can_send).toBe(true);
      await q("UPDATE channel_grants SET can_send = 0 WHERE user = 7 AND channel_type = 'mailbox' AND channel_id = ?", [BOX]);
      try { expect((await draftOf('dana', id)).from).toMatchObject({ can_send: false, why: 'read_only', address: 'office@example.test' }); }
      finally { await q("UPDATE channel_grants SET can_send = 1 WHERE user = 7 AND channel_type = 'mailbox' AND channel_id = ?", [BOX]); }
    });
    test('a phone line: yes; read only; none and no such line are one answer; switched off', async () => {
      const lineDraft = (from_id) => ({ channel: 'sms', from_id, recipients: JSON.stringify({ to: '2485550123' }), subject: null, body: 'x' });
      expect(await fromOf('dana', lineDraft(LINE))).toEqual({ id: LINE, address: '2485550100', name: 'Front desk', can_send: true, why: null, why_text: null });
      expect(await fromOf('dana', lineDraft(READ_LINE))).toEqual({ id: READ_LINE, address: '2485550101', name: null, can_send: false, why: 'read_only', why_text: null });
      expect(await fromOf('dana', lineDraft(OTHER_LINE))).toEqual(noAccess(OTHER_LINE));
      expect(await fromOf('dana', lineDraft(NO_LINE))).toEqual(noAccess(NO_LINE));
      expect(await fromOf('dana', lineDraft(OFF_LINE))).toEqual({ id: OFF_LINE, address: '2485550103', name: null, can_send: false, why: 'cannot_send', why_text: 'This phone line is inactive — it cannot send.' });
    });
    test('a superuser with no grant row can send from their own draft\'s mailbox and line: it is their own sign-in', async () => {
      expect(await fromOf('root', { grant_id: GRANT.root, user_id: ROOT, from_id: OTHER_BOX })).toMatchObject({ id: OTHER_BOX, address: 'partner@example.test', can_send: true, why: null });
      expect(await fromOf('root', { grant_id: GRANT.root, user_id: ROOT, channel: 'sms', from_id: OTHER_LINE, recipients: JSON.stringify({ to: '2485550123' }), subject: null, body: 'x' }))
        .toEqual({ id: OTHER_LINE, address: '2485550102', name: null, can_send: true, why: null, why_text: null });
      expect(await fromOf('root', { grant_id: GRANT.root, user_id: ROOT, from_id: NO_BOX })).toEqual(noAccess(NO_BOX));
    });
  });

  describe('a reply', () => {
    test('the stored message when the person can read it; one they cannot read and one that does not exist are one answer', async () => {
      const mine = await draftOf('dana', await file({ in_reply_to_message_fk: MSG, subject: 'Re: Your question' }));
      expect([mine.in_reply_to_message_fk, mine.reply]).toEqual([MSG, { from: 'Jane Client <client@example.test>', subject: 'Your question', date: '2026-12-28T09:30:00.000Z' }]);
      const hidden = await draftOf('dana', await file({ in_reply_to_message_fk: OTHER_MSG }));
      const gone = await draftOf('dana', await file({ in_reply_to_message_fk: NO_MSG }));
      expect([hidden.reply, gone.reply]).toEqual([{ unavailable: true }, { unavailable: true }]);
      expect(JSON.stringify(hidden)).not.toContain('Partner only');
    });
  });

  describe('whose a recipient is, by the statements on the real columns', () => {
    test('an address in any case and with spaces around it; an ended one and an unknown one belong to nobody', async () => {
      const id = await file();
      const r = await call('dana', 'POST', `/api/mcp-drafts/${id}/who`, { values: ['CLIENT@example.TEST', ' client@example.test ', 'old@example.test', 'nobody@example.test', 'client@example.tes'] });
      expect(r.status).toBe(200);
      const both = [{ contact_id: 41, name: 'Jane Client' }];
      expect(r.body.who).toEqual([
        { value: 'CLIENT@example.TEST', contacts: both }, { value: ' client@example.test ', contacts: both },
        { value: 'old@example.test', contacts: null }, { value: 'nobody@example.test', contacts: null }, { value: 'client@example.tes', contacts: null }]);
    });
    test('a number in any spelling is its active owner\'s; an ended number, a wildcard and a word are nobody\'s', async () => {
      const id = await text();
      expect((await draftOf('dana', id)).who).toEqual([{ value: '2485550123', contacts: [{ contact_id: 41, name: 'Jane Client' }] }]);
      const r = await call('dana', 'POST', `/api/mcp-drafts/${id}/who`, { values: ['(248) 555-0123', '+1 248 555 0199', '%', '248555012_', 'client@example.test'] });
      expect(r.body.who).toEqual([
        { value: '(248) 555-0123', contacts: [{ contact_id: 41, name: 'Jane Client' }] }, { value: '+1 248 555 0199', contacts: null },
        { value: '%', contacts: null }, { value: '248555012_', contacts: null }, { value: 'client@example.test', contacts: null }]);
      // an address list asked of an email draft holds no wildcard either
      const mail = await file();
      expect((await call('dana', 'POST', `/api/mcp-drafts/${mail}/who`, { values: ['%', '%@example.test', 'client@example.tes_'] })).body.who.map((w) => w.contacts)).toEqual([null, null, null]);
    });
    test('a value that is a list or a number is refused before any comparison (the engine would read [0] as 0)', async () => {
      const id = await file();
      await q("INSERT INTO contact_emails (contact_id, email, end_date) VALUES (43, 'zero@example.test', NULL)");
      try {
        for (const values of [[[0]], [0], [['client@example.test']], 'client@example.test', [{ a: 1 }]]) {
          const r = await call('dana', 'POST', `/api/mcp-drafts/${id}/who`, { values });
          expect([JSON.stringify(values), r.status]).toEqual([JSON.stringify(values), 400]);
        }
        // what the engine does with it, were it let through: a text column compared with the number 0 matches every address
        expect((await q('SELECT COUNT(*) n FROM contact_emails WHERE email IN (?)', [[0]]))[0].n).toBeGreaterThan(0);
      } finally { await q("DELETE FROM contact_emails WHERE email = 'zero@example.test'"); }
    });
  });

  describe('discard and the send record', () => {
    test('each is written once, in UTC, and read back; the other is then refused and the row keeps one end', async () => {
      const a = await file(); const b = await file();
      const t0 = Date.now();
      const sent = await call('dana', 'POST', `/api/mcp-drafts/${a}/sent`, { provider_message_id: '<abc-1@example.test>' });
      expect([sent.status, sent.body.state, sent.body.id]).toEqual([200, 'sent', a]);
      expect(Math.abs(Date.parse(sent.body.sent_at) - t0)).toBeLessThan(15000);                // UTC_TIMESTAMP() read back as UTC
      expect(sent.body.sent_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/);
      const again = await call('dana', 'POST', `/api/mcp-drafts/${a}/sent`, { provider_message_id: 'another' });
      expect([again.status, again.body.sent_at]).toEqual([200, sent.body.sent_at]);
      expect((await rowOf(a)).provider_message_id).toBe('<abc-1@example.test>');
      const refused = await call('dana', 'POST', `/api/mcp-drafts/${a}/discard`, {});
      expect([refused.status, refused.body.code, refused.body.sent_at]).toEqual([409, 'draft_sent', sent.body.sent_at]);
      expect((await rowOf(a)).discarded_at).toBeNull();
      expect((await draftOf('dana', a)).state).toBe('sent');

      const gone = await call('dana', 'POST', `/api/mcp-drafts/${b}/discard`, {});
      expect([gone.status, gone.body.state]).toEqual([200, 'discarded']);
      expect((await call('dana', 'POST', `/api/mcp-drafts/${b}/discard`, {})).body.discarded_at).toBe(gone.body.discarded_at);
      const late = await call('dana', 'POST', `/api/mcp-drafts/${b}/sent`, { provider_message_id: 'x' });
      expect([late.status, late.body.code, late.body.discarded_at]).toEqual([409, 'draft_discarded', gone.body.discarded_at]);
      expect(await rowOf(b)).toMatchObject({ sent_at: null, provider_message_id: null });
      expect(await q('SELECT COUNT(*) n FROM mcp_drafts')).toEqual([{ n: 2 }]);              // never a DELETE
    });

    test('a reference that is a list or a number is refused before the statement; the draft is still waiting', async () => {
      const id = await file();
      for (const ref of [[0], ['x'], 0, { a: 1 }, true]) {
        const r = await call('dana', 'POST', `/api/mcp-drafts/${id}/sent`, { provider_message_id: ref });
        expect([JSON.stringify(ref), r.status]).toEqual([JSON.stringify(ref), 400]);
      }
      expect(await rowOf(id)).toEqual({ sent_at: null, discarded_at: null, provider_message_id: null });
      // 512 characters fit the column; one more is refused here, not cut by the engine
      expect((await call('dana', 'POST', `/api/mcp-drafts/${id}/sent`, { provider_message_id: 'r'.repeat(513) })).status).toBe(400);
      expect((await call('dana', 'POST', `/api/mcp-drafts/${id}/sent`, { provider_message_id: 'r'.repeat(512) })).status).toBe(200);
      expect((await rowOf(id)).provider_message_id).toHaveLength(512);
    });

    test('both AT ONCE, twenty times over: exactly one wins, the other is told which, and no row holds both ends', async () => {
      const ids = [];
      for (let k = 0; k < 20; k++) ids.push(await file());
      const rounds = await Promise.all(ids.map(async (id, k) => {
        const pair = [call('dana', 'POST', `/api/mcp-drafts/${id}/sent`, { provider_message_id: 'ref-' + id }), call('dana', 'POST', `/api/mcp-drafts/${id}/discard`, {})];
        const [sent, discard] = await Promise.all(k % 2 ? pair.reverse() : pair).then((r) => (k % 2 ? r.reverse() : r));
        return { id, sent, discard, row: await rowOf(id) };
      }));
      for (const { id, sent, discard, row } of rounds) {
        const statuses = [sent.status, discard.status].sort();
        expect([id, statuses]).toEqual([id, [200, 409]]);
        if (sent.status === 200) {
          expect([discard.body.code, row.sent_at !== null, row.discarded_at, row.provider_message_id]).toEqual(['draft_sent', true, null, 'ref-' + id]);
          expect(discard.body.sent_at).toBe(sent.body.sent_at);
        } else {
          expect([sent.body.code, row.discarded_at !== null, row.sent_at, row.provider_message_id]).toEqual(['draft_discarded', true, null, null]);
          expect(sent.body.discarded_at).toBe(discard.body.discarded_at);
        }
      }
      expect((await q('SELECT COUNT(*) n FROM mcp_drafts WHERE sent_at IS NOT NULL AND discarded_at IS NOT NULL'))[0].n).toBe(0);
      expect((await q('SELECT COUNT(*) n FROM mcp_drafts WHERE sent_at IS NULL AND discarded_at IS NULL'))[0].n).toBe(0);
    });

    test('the same record twice at once is one change: one reference is kept, and both callers read the same answer', async () => {
      const id = await file();
      const [a, b] = await Promise.all([call('dana', 'POST', `/api/mcp-drafts/${id}/sent`, { provider_message_id: 'first' }), call('dana', 'POST', `/api/mcp-drafts/${id}/sent`, { provider_message_id: 'second' })]);
      expect([a.status, b.status, a.body.sent_at]).toEqual([200, 200, b.body.sent_at]);
      expect(['first', 'second']).toContain((await rowOf(id)).provider_message_id);
    });

    test('the engine itself refuses a row with both ends (the CHECK the routes never reach)', async () => {
      const id = await file();
      await expect(q('UPDATE mcp_drafts SET sent_at = UTC_TIMESTAMP(), discarded_at = UTC_TIMESTAMP() WHERE id = ?', [id])).rejects.toMatchObject({ code: 'ER_CHECK_CONSTRAINT_VIOLATED' });
    });
  });

  describe('the mark of a started send', () => {
    test('the time is written once, in UTC, and kept; every call raises the count and is answered its own; GET shows both and the draft still waits', async () => {
      const id = await file();
      const d0 = await draftOf('dana', id);
      expect([d0.send_started_at, d0.send_starts]).toEqual([null, 0]);
      const t0 = Date.now();
      const first = await mark('dana', id);
      expect([first.status, first.body.status, first.body.id, first.body.state, first.body.send_starts]).toEqual([200, 'success', id, 'waiting', 1]);
      expect(first.body.send_started_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.000Z$/);
      expect(Math.abs(Date.parse(first.body.send_started_at) - t0)).toBeLessThan(15000);       // UTC_TIMESTAMP() read back as UTC
      await q("UPDATE mcp_drafts SET send_started_at = '2026-12-01 08:00:00' WHERE id = ?", [id]);   // an older first start: a later call must not move it
      const again = await mark('dana', id, { send_started_at: '2020-01-01T00:00:00Z', send_starts: 77 });
      expect([again.status, again.body.send_started_at, again.body.send_starts]).toEqual([200, '2026-12-01T08:00:00.000Z', 2]);
      const d = await draftOf('dana', id);
      expect([d.state, d.send_started_at, d.send_starts, d.sent_at, d.discarded_at]).toEqual(['waiting', '2026-12-01T08:00:00.000Z', 2, null, null]);
      expect(await rowOf(id)).toEqual({ sent_at: null, discarded_at: null, provider_message_id: null });
    });

    // The count each caller is answered is its OWN, handed over by the statement that wrote it (LAST_INSERT_ID(expr) →
    // the result's insertId). A count read back afterwards could be another caller's: two would then be told the same.
    test('twelve calls at once: twelve DIFFERENT counts, 1 to 12, one time, and the row holds 12', async () => {
      const id = await file();
      const other = await file();
      const all = await Promise.all(Array.from({ length: 12 }, () => mark('dana', id)));
      expect(all.map((r) => r.status)).toEqual(Array(12).fill(200));
      expect(all.map((r) => r.body.send_starts).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
      expect(new Set(all.map((r) => r.body.send_started_at)).size).toBe(1);
      expect(new Date(await markOf(id)).toISOString()).toBe(all[0].body.send_started_at);
      expect([await startsOf(id), await startsOf(other), await markOf(other)]).toEqual([12, 0, null]);
      // and the next one, alone, is the thirteenth
      expect((await mark('dana', id)).body.send_starts).toBe(13);
    });

    test('the limit: the 200th start is answered 200; after it nothing is written, the route says so, and the draft can still be discarded', async () => {
      const id = await file();
      await q("UPDATE mcp_drafts SET send_starts = 199, send_started_at = '2026-12-01 08:00:00' WHERE id = ?", [id]);
      expect((await mark('dana', id)).body.send_starts).toBe(200);
      const two = await Promise.all([mark('dana', id), mark('dana', id)]);
      for (const r of two) {
        expect([r.status, r.body]).toEqual([409, { status: 'error', code: 'draft_start_limit', send_started_at: '2026-12-01T08:00:00.000Z', send_starts: 200,
          message: 'A send was started from this draft 200 times. It cannot be sent from here any more. Discard it and ask your AI app again.' }]);
      }
      expect(await startsOf(id)).toBe(200);
      const d = await call('dana', 'POST', `/api/mcp-drafts/${id}/discard`, {});
      expect([d.status, d.body.state, d.body.send_starts]).toEqual([200, 'discarded', 200]);
    });

    test('a sent draft and a discarded one take no mark; a marked draft is still discarded or recorded as sent, and keeps its mark', async () => {
      const a = await file(); const b = await file(); const c = await file();
      await call('dana', 'POST', `/api/mcp-drafts/${a}/sent`, {});
      await call('dana', 'POST', `/api/mcp-drafts/${b}/discard`, {});
      const ra = await mark('dana', a); const rb = await mark('dana', b);
      expect([ra.status, ra.body.code, rb.status, rb.body.code]).toEqual([409, 'draft_sent', 409, 'draft_discarded']);
      expect([await markOf(a), await markOf(b), await startsOf(a), await startsOf(b)]).toEqual([null, null, 0, 0]);
      const m = await mark('dana', c);
      const sent = await call('dana', 'POST', `/api/mcp-drafts/${c}/sent`, { provider_message_id: 'x' });
      expect([sent.status, sent.body.state]).toEqual([200, 'sent']);
      expect(new Date(await markOf(c)).toISOString()).toBe(m.body.send_started_at);
      expect((await draftOf('dana', c)).send_started_at).toBe(m.body.send_started_at);
      expect([m.body.send_starts, await startsOf(c)]).toEqual([1, 1]);
    });

    test('another person\'s draft, and one that does not exist: the one 404, and no mark is written', async () => {
      const id = await file();
      for (const r of [await mark('fred', id), await mark('root', id), await mark('dana', id + 1000)]) expect([r.status, r.text]).toEqual([404, NOT_FOUND]);
      expect([await markOf(id), await startsOf(id)]).toEqual([null, 0]);
      // the statement itself is by owner, whatever the route checked before it
      const svc = require('../services/mcpDrafts');
      expect(await bounded(svc.markSendingOwned(pool, { id, userId: FRED }), 15000, 'the mark')).toBeNull();
      expect([await markOf(id), await startsOf(id)]).toEqual([null, 0]);
      const mine = await bounded(svc.markSendingOwned(pool, { id, userId: DANA }), 15000, 'the mark');
      expect([mine.wrote, mine.count, mine.send_starts]).toEqual([true, 1, 1]);
    });

    // The code is deployed AFTER scripts/mcpDraftsD2Migrate.js has run. If it ever meets a schema without the
    // two columns, it fails CLOSED: no draft is shown, no mark can be made, so the view has nothing to send.
    test('a schema without the two columns: every route is a clean 500 on the engine\'s own error, and nothing is written', async () => {
      const id = await file();
      await q('ALTER TABLE mcp_drafts DROP COLUMN send_started_at, DROP COLUMN send_starts');
      try {
        expect(await hasMark()).toBe(false);
        await expect(q('SELECT send_started_at FROM mcp_drafts')).rejects.toMatchObject({ code: 'ER_BAD_FIELD_ERROR' });
        const all = [await get('dana', id), await call('dana', 'POST', `/api/mcp-drafts/${id}/who`, { values: ['client@example.test'] }), await mark('dana', id),
          await call('dana', 'POST', `/api/mcp-drafts/${id}/discard`, {}), await call('dana', 'POST', `/api/mcp-drafts/${id}/sent`, {})];
        expect(all.map((r) => [r.status, r.body])).toEqual([
          [500, { status: 'error', message: 'The draft could not be read' }],
          [500, { status: 'error', message: 'The recipients could not be checked' }],
          [500, { status: 'error', message: 'The draft could not be marked' }],
          [500, { status: 'error', message: 'The draft could not be discarded' }],
          [500, { status: 'error', message: 'The send could not be recorded' }],
        ]);
        for (const r of all) expect(r.text).not.toMatch(/send_started_at|send_starts|Unknown column|hearing|example\.test/);
        expect(await rowOf(id)).toEqual({ sent_at: null, discarded_at: null, provider_message_id: null });
        // the script that made the table still calls this shape its own, and the later script would add the column
        const conn = await pool.getConnection();
        try { expect((await D2.state(conn)).has).toBe(false); } finally { conn.release(); }
      } finally {
        await q(D2.ALTER_SQL);
      }
      expect(await hasMark()).toBe(true);
      expect((await get('dana', id)).status).toBe(200);
    });
  });

  describe('the gate', () => {
    test('the setting, on the engine\'s own value: only exactly 1 opens the five routes', async () => {
      const id = await file();
      for (const v of ['0', undefined, 'true', '1 ', ' 1', '01', '']) {
        await setting(v);
        const all = await Promise.all([get('dana', id), call('dana', 'POST', `/api/mcp-drafts/${id}/who`, { values: ['client@example.test'] }),
          mark('dana', id), call('dana', 'POST', `/api/mcp-drafts/${id}/discard`, {}), call('dana', 'POST', `/api/mcp-drafts/${id}/sent`, {})]);
        expect([String(v), all.map((r) => [r.status, r.text])]).toEqual([String(v), [[404, NOT_FOUND], [404, NOT_FOUND], [404, NOT_FOUND], [404, NOT_FOUND], [404, NOT_FOUND]]]);
      }
      expect(await rowOf(id)).toEqual({ sent_at: null, discarded_at: null, provider_message_id: null });
      expect(await markOf(id)).toBeNull();
      await setting('1');
      expect((await get('dana', id)).status).toBe(200);
    });

    // LAST: it takes the table away.
    test('the table not there (the code deployed before its migration): the one 404, not an error', async () => {
      await q('DROP TABLE mcp_drafts');
      const all = await Promise.all([get('dana', 1), call('dana', 'POST', '/api/mcp-drafts/1/who', { values: ['client@example.test'] }),
        mark('dana', 1), call('dana', 'POST', '/api/mcp-drafts/1/discard', {}), call('dana', 'POST', '/api/mcp-drafts/1/sent', {})]);
      expect(all.map((r) => [r.status, r.text])).toEqual([[404, NOT_FOUND], [404, NOT_FOUND], [404, NOT_FOUND], [404, NOT_FOUND], [404, NOT_FOUND]]);
    });
  });
});
