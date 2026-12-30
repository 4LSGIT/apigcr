// tests/aiInbox.mysql.test.js
//
// "From your AI", slice A on REAL MySQL (ref/MCP_OAUTH_DESIGN.md §16): the
// migration scripts/mcpItemNoticesMigrate.js and the four routes of
// routes/api.aiInbox.js behind the real staff gate, over the real
// services/aiInbox.js, services/mcpSnippets.js and services/mcpDrafts.js, on
// the production table definitions (ref/database.sql), system_alerts and
// alert_state included. lib/alerting's `alert` is spied on, and in every test
// but one it is replaced by a recorder that stores its row as the helper
// does (INSERT IGNORE by dedup key): what is asked there is HOW MANY alerts a
// flag raises. ONE flow runs the real helper on the real tables.
//
// ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
//   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/mcp_ai_inbox_test npx jest --runTestsByPath tests/aiInbox.mysql.test.js --runInBand
// A scratch server only (tests/helpers/twinUrl.js: an explicit port that is
// not 3306, a *_test database). This suite DROPS and recreates every table in
// TABLES below and mcp_item_notices, and drops them when it ends. It changes
// no server global and makes no account. Give it a database of its OWN: it
// shares table names with the snippet, draft and mcpOauth twins.
//
// WHAT IS LOCKED
//   - THE MIGRATION on the engine: CHECK writes nothing, --apply creates the
//     table and reads it back as written, a second run changes nothing; the
//     three CHECK constraints and the primary key refuse what they name.
//   - WAITING, for a snippet, IS THE SNIPPET ROUTE'S OWN ANSWER: for every
//     person and every snippet here, the list holds it exactly when
//     GET /api/code-box/snippets/:id opens it for that person and it is not
//     withdrawn — the owner, the approver of an AI user's connection, the
//     people either named; not a stranger, not a person on a list held under
//     the AI user's id, not a named person who is no longer active staff.
//   - WAITING, for a draft: the owner's, neither sent nor discarded.
//   - The rows as mysql2 hands them back: times as ISO text, newest first
//     across the two kinds.
//   - NOTICED: written once (the first time is kept), only for what is
//     waiting for the caller, per person.
//   - A FLAG: recorded once with its reason, the item discarded by its own
//     statement in the same transaction; a second call is the item routes'
//     own 404; many flags at once are ONE flag and ONE alert; a flag and the
//     record of a send at once never leave a draft both flagged and sent.
//   - THE ALERT OF A FLAG IS KEPT (alerted_at): an alert that was not raised
//     leaves it NULL, the same person's next flag raises it again and is
//     answered `repeated`, a call after that is the 404; many such calls at
//     once are each answered as a repeat and leave ONE stored alert; nobody
//     else's call reaches it (another person's unalerted flag on the same
//     snippet or draft is not theirs: the 404 bytes, no alert row), a row
//     that is only noticed is no flag, a kind switched off has no repeat,
//     and a snippet that no longer opens for the caller is not described.
//   - "ALERTED" IS THE STORED ROW: on the real lib/alerting, a flag leaves a
//     system_alerts row with its key and alerted_at set; with system_alerts
//     away the same call answers alerted false and records nothing, and the
//     same person's repeat stores the row once the table is back.
//   - A DRAFT'S STARTED SENDS, on the real row, are in the answer and in the
//     alert.
//   - A SNIPPET WHOSE CONNECTION IS NOT LIVE is listed with the snippet
//     view's own `runnable` (false) and is not announced as new.
//   - A request value that is a list never reaches a comparison.
//   - The setting gate on the engine's own value, and the notice table not
//     there.
// Hosts are example.test and numbers 555; every value is made up. Only `//` comments.
'use strict';

jest.setTimeout(90000);
process.env.JWT_SECRET = 'ai-inbox-twin-test-secret';   // secret-scan: allow — a made-up test value
process.env.JWT_VERSION = '1';

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const mysql = require('mysql2/promise');
const { checkTwinUrl } = require('./helpers/twinUrl');
const M = require('../scripts/mcpItemNoticesMigrate');
const D2 = require('../scripts/mcpDraftsD2Migrate');
const alerting = require('../lib/alerting');

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[aiInbox.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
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

d('"From your AI" slice A on real MySQL', () => {
  let pool; let server; let port; let alertSpy;
  // Every wait here is bounded: a query or a request that never answers fails the run, it does not hang it.
  const bounded = (p, ms, what) => Promise.race([p, new Promise((_, no) => { setTimeout(() => no(new Error(`${what} got no answer in ${ms} ms`)), ms).unref(); })]);
  const q = async (sql, p) => (await bounded(pool.query(sql, p), 15000, 'a query'))[0];
  // The notice table is the script's own to make; every other table comes from the dump.
  const TABLES = ['mcp_snippet_openers', 'mcp_snippets', 'mcp_drafts', 'mcp_grants', 'mcp_clients', 'mcp_tokens', 'app_settings', 'users', 'jwt_api_audit_log', 'system_alerts', 'alert_state'];
  // 6: a superuser, the approver of the AI user's connection. 7: plain staff, on 6's list. 9: plain staff, who owns a
  // snippet and drafts and has a list of their own. 10: plain staff, on 9's list and on a list written by hand under
  // the AI user's id. 11: plain staff, a stranger. 12: plain staff on 6's list who was disabled. 20: the AI user.
  const ROOT = 6; const NAMED = 7; const PLAIN = 9; const WRONG_LIST = 10; const STRANGER = 11; const GONE = 12; const BOT = 20;
  const PEOPLE = [ROOT, NAMED, PLAIN, WRONG_LIST, STRANGER, GONE];
  const USERS = [
    [ROOT, 'Rae Root', 1, 'authorized', 'it,staff,su'], [NAMED, 'Nat Named', 1, 'authorized', 'staff'], [PLAIN, 'Pat Plain', 1, 'authorized', 'staff'],
    [WRONG_LIST, 'Wes Wrong', 1, 'authorized', 'staff'], [STRANGER, 'Abe Other', 1, 'authorized', 'staff'], [GONE, 'Gus Gone', 1, 'disabled', 'staff'],
    [BOT, 'Intake Bot', 2, 'authorized', 'staff'],
  ];
  const GRANT = {};
  const SNIPPET_404 = '{"status":"error","message":"Snippet not found"}';
  const DRAFT_404 = '{"status":"error","message":"Draft not found"}';

  const token = (sub, roles = ['staff']) => jwt.sign({ sub, username: `staff${sub}`, user_type: 1, user_auth: 'authorized', roles, aud: 'staff', ver: 1 }, process.env.JWT_SECRET, { expiresIn: '1h' });
  // → { status, body (parsed), text (the bytes as sent) }
  const call = (who, method, url, body) => bounded(new Promise((resolve, reject) => {
    const payload = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: url,
      headers: { ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }), Authorization: 'Bearer ' + token(who, who === ROOT ? ['su', 'staff'] : ['staff']) } }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => { let b = null; try { b = data ? JSON.parse(data) : null; } catch (_) { b = data; } resolve({ status: res.statusCode, body: b, text: data }); });
    });
    req.on('error', reject);
    req.end(payload === null ? undefined : payload);
  }), 20000, `${method} ${url}`);
  const list = async (who) => { const r = await call(who, 'GET', '/api/ai-inbox'); expect([r.status, r.body && r.body.status]).toEqual([200, 'success']); return r.body.items; };
  const fresh = async (who) => { const r = await call(who, 'GET', '/api/ai-inbox/new'); expect(r.status).toBe(200); return r.body; };
  const noticed = (who, items) => call(who, 'POST', '/api/ai-inbox/noticed', { items });
  const flag = (who, kind, id, reason = 'wrong') => call(who, 'POST', '/api/ai-inbox/flag', { kind, id, reason });
  const keys = (items) => items.map((i) => `${i.kind}:${i.id}`);

  const snippet = async (userId, grantId, over = {}) => (await q('INSERT INTO mcp_snippets SET ?', [{
    user_id: userId, grant_id: grantId, client_name: 'Example AI', title: 'A filed snippet', purpose: 'It says what it does.', code: 'return 1;',
    code_sha256: require('crypto').createHash('sha256').update('return 1;').digest('hex'), ...over }])).insertId;
  const draft = async (userId, grantId, over = {}) => (await q('INSERT INTO mcp_drafts SET ?', [{
    grant_id: grantId, user_id: userId, channel: 'email', from_id: 5, recipients: JSON.stringify({ to: ['client@example.test'], cc: [] }), subject: 'Your hearing',
    body: 'Dear client,\nyour hearing is on Monday.', in_reply_to_message_fk: null, ...over }])).insertId;
  const text = (userId, grantId, over = {}) => draft(userId, grantId, { channel: 'sms', from_id: 2, recipients: JSON.stringify({ to: '2485550123' }), subject: null, body: 'See you Monday.', ...over });
  const noticeOf = async (userId, kind, id) => (await q('SELECT noticed_at, flagged_at, flag_reason, alerted_at FROM mcp_item_notices WHERE user_id = ? AND kind = ? AND item_id = ?', [userId, kind, id]))[0] || null;
  const sha = (s) => require('crypto').createHash('sha256').update(s).digest('hex');
  // A connection is live while it holds a key: one made-up key per connection, put back before every test.
  const giveKeys = async () => {
    await q('DELETE FROM mcp_tokens');
    for (const id of Object.values(GRANT)) await q("INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at) VALUES (?, 'refresh', ?, UTC_TIMESTAMP() + INTERVAL 30 DAY)", [sha(`made-up-key-of-grant-${id}`), id]);
  };
  // The recorder's store, as the helper stores: one row per dedup key, a repeated key writes nothing.
  const storeAlert = (o) => q('INSERT IGNORE INTO system_alerts (source, kind, group_key, severity, title, message, ref_table, ref_id, dedup_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [o.source, o.kind, o.group_key, o.severity, o.title, o.message, o.ref_table, o.ref_id, o.dedup_key]);
  const recorder = async (_db, o) => { await storeAlert(o); };
  const alertRows = () => q('SELECT kind, severity, group_key, dedup_key, ref_table, ref_id FROM system_alerts ORDER BY id');
  let realAlert;
  const setting = async (key, v) => {
    await q('DELETE FROM app_settings WHERE `key` = ?', [key]);
    if (v !== undefined) await q('INSERT INTO app_settings (`key`, `value`) VALUES (?, ?)', [key, v]);
  };
  const buildNotices = async () => {
    const conn = await pool.getConnection();
    try { const r = await M.run(conn, { apply: true, say: () => {} }); if (!r.ok) throw new Error('the notice table was not made: ' + r.line); } finally { conn.release(); }
  };

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 12, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00', innodb_lock_wait_timeout = 10`));
    await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');     // production's default
    await q('DROP TABLE IF EXISTS mcp_item_notices');
    await q('DROP TABLE IF EXISTS mcp_drafts_away');     // left by a run that was killed inside the test that renames mcp_drafts
    await q('DROP TABLE IF EXISTS system_alerts_away');  // … or inside the one that renames system_alerts
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    const ddl = schemaFor(TABLES);
    if (ddl.filter((s) => /^CREATE TABLE/.test(s)).length !== TABLES.length) throw new Error('a table of TABLES is not in ref/database.sql');
    for (const s of ddl) await q(s);
    // The dump is the live schema as of its last commit: a column a later migration added is added here by that
    // migration's own statement when the dump does not hold it yet.
    if ((await q("SHOW COLUMNS FROM mcp_grants LIKE 'approved_by'")).length === 0) await q('ALTER TABLE mcp_grants ADD COLUMN approved_by tinyint DEFAULT NULL');
    if ((await q("SHOW COLUMNS FROM mcp_drafts LIKE 'send_starts'")).length === 0) await q(D2.ALTER_SQL);
    for (const [user, name, type, user_auth, roles] of USERS) {
      await q('INSERT INTO users (`user`, username, user_name, user_fname, user_lname, user_initials, user_type, user_auth, ringcentral, roles) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)',
        [user, 'staff' + user, name, 'F', 'L', 'S' + user, type, user_auth, roles]);
    }
    await q("INSERT INTO mcp_clients (id, client_id, client_name, redirect_uris, fetched_at) VALUES (3, 'https://ai.example.test/client.json', 'Example AI', '[\"https://ai.example.test/callback\"]', UTC_TIMESTAMP())");
    const grant = async (name, userId, approver) => {
      const r = await q(`INSERT INTO mcp_grants (user_id, mcp_client_id, redirect_uri, resource, host, jwt_version, approved_by)
        VALUES (?, 3, 'https://ai.example.test/callback', 'https://app.example.test/mcp', 'app.example.test', 1, ?)`, [userId, approver]);
      GRANT[name] = r.insertId;
    };
    await grant('root', ROOT, null); await grant('plain', PLAIN, null); await grant('stranger', STRANGER, null); await grant('bot', BOT, ROOT);
    await q('INSERT INTO mcp_snippet_openers (owner_user_id, opener_user_id) VALUES (?, ?), (?, ?), (?, ?), (?, ?)', [ROOT, NAMED, ROOT, GONE, PLAIN, WRONG_LIST, BOT, WRONG_LIST]);

    const app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use((req, _res, next) => { req.db = pool; next(); });
    app.use(require('../routes/api.aiInbox'));
    app.use(require('../routes/api.codeBox'));
    server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    port = server.address().port;
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(process.env.AI_INBOX_TWIN_LOUD ? (...a) => process.stderr.write(a.join(' ') + '\n') : () => {});
    realAlert = alerting.alert;
    alertSpy = jest.spyOn(alerting, 'alert').mockImplementation(recorder);
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    if (server) await bounded(new Promise((r) => server.close(r)), 5000, 'closing the server').catch(() => {});
    if (pool) {
      await q('DROP TABLE IF EXISTS mcp_item_notices').catch(() => {});
      await q('DROP TABLE IF EXISTS system_alerts_away').catch(() => {});
      for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``).catch(() => {});
      await bounded(pool.end(), 5000, 'closing the pool').catch(() => {});
    }
  });
  let clock = Date.now();
  beforeEach(async () => {
    // The routes' two limiters count in this process: every test starts in a window of its own.
    clock += 3 * 60 * 60 * 1000;
    jest.spyOn(Date, 'now').mockImplementation(() => clock);
    alertSpy.mockClear();
    await q('DROP TABLE IF EXISTS mcp_item_notices');
    await buildNotices();
    await q('DELETE FROM mcp_drafts');
    await q('DELETE FROM mcp_snippets');
    await giveKeys();
    await q('DELETE FROM system_alerts'); await q('DELETE FROM alert_state');
    alertSpy.mockReset(); alertSpy.mockImplementation(recorder);
    await setting('mcp_snippets_enabled', '1');
    await setting('mcp_drafts_enabled', '1');
    await setting('casey_snippet_review', '0');
  });

  describe('the migration, on the engine', () => {
    test('CHECK writes nothing; --apply creates the table and reads it back as written; a second run changes nothing', async () => {
      await q('DROP TABLE mcp_item_notices');
      const conn = await pool.getConnection();
      try {
        const say = [];
        const check = await M.run(conn, { apply: false, say: (l) => say.push(String(l)) });
        expect([check.ok, check.created, check.line]).toEqual([true, false, 'GO — CHECK passed, nothing written. Next: node scripts/mcpItemNoticesMigrate.js --apply']);
        expect(await q("SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_item_notices'")).toEqual([{ n: 0 }]);
        const applied = await M.run(conn, { apply: true, say: () => {} });
        expect([applied.ok, applied.created]).toEqual([true, true]);
        expect(applied.line).toMatch(/^GO — migration applied\./);
        const again = await M.run(conn, { apply: true, say: () => {} });
        expect([again.ok, again.created, again.line]).toEqual([true, false, 'GO — mcp_item_notices is in place as expected; nothing to apply.']);
        expect((await M.noticesState(conn)).problems).toEqual([]);
        // the lock wait it set for itself, on its own connection
        expect((await conn.query('SELECT @@SESSION.lock_wait_timeout AS t'))[0][0].t).toBe(5);
      } finally { conn.release(); }
    });

    test('a table of another shape is a NO-GO and is not altered', async () => {
      await q('ALTER TABLE mcp_item_notices ADD COLUMN extra int NULL');
      const conn = await pool.getConnection();
      try {
        const r = await M.run(conn, { apply: true, say: () => {} });
        expect([r.ok, r.created, r.line]).toEqual([false, false, 'NO-GO — mcp_item_notices is there with another shape (above); this script never alters a table. Nothing was changed.']);
        expect((await q("SHOW COLUMNS FROM mcp_item_notices LIKE 'extra'"))).toHaveLength(1);
      } finally { conn.release(); }
    });

    test('the CHECK constraints and the key refuse what they name, under the relaxed sql_mode', async () => {
      const ins = (row) => q('INSERT INTO mcp_item_notices SET ?', [{ user_id: PLAIN, item_id: 1, ...row }]);
      const refused = async (row, name) => { await expect(ins(row)).rejects.toMatchObject({ code: 'ER_CHECK_CONSTRAINT_VIOLATED', sqlMessage: expect.stringContaining(name) }); };
      await refused({ kind: 'task' }, 'ck_mcp_item_notices_kind');
      await refused({ kind: 'Draft' }, 'ck_mcp_item_notices_kind');          // bytes: no other letter case
      await refused({ kind: 'draft ' }, 'ck_mcp_item_notices_kind');         // … and no trailing space
      await refused({ kind: '' }, 'ck_mcp_item_notices_kind');
      await refused({ kind: 'draft', flagged_at: '2026-12-30 10:00:00', flag_reason: 'because' }, 'ck_mcp_item_notices_reason');
      await refused({ kind: 'draft', flagged_at: '2026-12-30 10:00:00', flag_reason: 'Wrong' }, 'ck_mcp_item_notices_reason');
      await refused({ kind: 'draft', flagged_at: '2026-12-30 10:00:00' }, 'ck_mcp_item_notices_flag');      // a flag with no reason
      await refused({ kind: 'draft', flag_reason: 'wrong' }, 'ck_mcp_item_notices_flag');                    // a reason with no flag
      expect(await q('SELECT COUNT(*) n FROM mcp_item_notices')).toEqual([{ n: 0 }]);
      for (const reason of M.REASONS) await ins({ kind: 'draft', item_id: 10 + M.REASONS.indexOf(reason), flagged_at: '2026-12-30 10:00:00', flag_reason: reason });
      await ins({ kind: 'snippet' }); await ins({ kind: 'draft' });          // the same id under each kind: two rows
      await expect(ins({ kind: 'draft' })).rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
      await ins({ kind: 'draft', user_id: NAMED });                          // … and one per person
      await expect(q("UPDATE mcp_item_notices SET flag_reason = 'nope' WHERE flag_reason = 'other'")).rejects.toMatchObject({ code: 'ER_CHECK_CONSTRAINT_VIOLATED' });
    });
  });

  describe('what is waiting', () => {
    test('a snippet is in a person\'s list exactly when the snippet route opens it for that person and it is not withdrawn', async () => {
      const ids = {
        plain: await snippet(PLAIN, GRANT.plain), plainGone: await snippet(PLAIN, GRANT.plain, { withdrawn_at: '2026-12-29 10:00:00' }),
        root: await snippet(ROOT, GRANT.root), bot: await snippet(BOT, GRANT.bot), botGone: await snippet(BOT, GRANT.bot, { withdrawn_at: '2026-12-29 10:00:00' }),
        stranger: await snippet(STRANGER, GRANT.stranger),
      };
      const expected = {
        [ROOT]: [ids.bot, ids.root], [NAMED]: [ids.bot, ids.root], [PLAIN]: [ids.plain], [WRONG_LIST]: [ids.plain], [STRANGER]: [ids.stranger], [GONE]: [],
      };
      let opened = 0;
      for (const who of PEOPLE) {
        const mine = (await list(who)).filter((i) => i.kind === 'snippet');
        expect([who, mine.map((i) => i.id)]).toEqual([who, expected[who]]);
        // the snippet route's own answer, for every snippet there is
        for (const id of Object.values(ids)) {
          const r = await call(who, 'GET', '/api/code-box/snippets/' + id);
          const opens = r.status === 200 && r.body.snippet.withdrawn === false;
          if (r.status !== 200) expect(r.text).toBe(SNIPPET_404);
          if (opens) opened += 1;
          expect([who, id, mine.some((i) => i.id === id)]).toEqual([who, id, opens]);
          // may_discard is the route's own may-discard: the owner, or the approver of an AI user's connection
          if (opens) expect([who, id, mine.find((i) => i.id === id).may_discard]).toEqual([who, id, r.body.snippet.mine === true || r.body.snippet.may_discard === true]);
        }
      }
      expect(opened).toBe(7);   // the comparison above ran against real opens, not against nothing
      expect((await list(NAMED)).map((i) => [i.id, i.may_discard])).toEqual([[ids.bot, false], [ids.root, false]]);
      expect((await list(ROOT)).map((i) => [i.id, i.may_discard, i.app])).toEqual([[ids.bot, true, 'Example AI'], [ids.root, true, 'Example AI']]);
    });

    test('the states of the grant and of the people, read now: a list changed, an approver changed, a person disabled', async () => {
      const root = await snippet(ROOT, GRANT.root);
      const bot = await snippet(BOT, GRANT.bot);
      expect(keys(await list(NAMED))).toEqual([`snippet:${bot}`, `snippet:${root}`]);
      await q('DELETE FROM mcp_snippet_openers WHERE owner_user_id = ? AND opener_user_id = ?', [ROOT, NAMED]);
      try {
        expect(await list(NAMED)).toEqual([]);
      } finally { await q('INSERT INTO mcp_snippet_openers (owner_user_id, opener_user_id) VALUES (?, ?)', [ROOT, NAMED]); }
      await q('UPDATE mcp_grants SET approved_by = NULL WHERE id = ?', [GRANT.bot]);     // an AI user's grant with no approver opens for nobody
      try {
        expect(keys(await list(ROOT))).toEqual([`snippet:${root}`]);
        expect(keys(await list(NAMED))).toEqual([`snippet:${root}`]);
      } finally { await q('UPDATE mcp_grants SET approved_by = ? WHERE id = ?', [ROOT, GRANT.bot]); }
      await q("UPDATE users SET user_auth = 'disabled' WHERE user = ?", [NAMED]);
      try {
        expect(await list(NAMED)).toEqual([]);
      } finally { await q("UPDATE users SET user_auth = 'authorized' WHERE user = ?", [NAMED]); }
      expect(keys(await list(NAMED))).toEqual([`snippet:${bot}`, `snippet:${root}`]);
    });

    test('a draft: the owner\'s, neither sent nor discarded; both kinds in one list, newest first, as mysql2 hands the rows back', async () => {
      const s = await snippet(PLAIN, GRANT.plain, { title: 'Count <b>open</b> cases', created_at: '2026-12-29 12:00:00' });
      const e = await draft(PLAIN, GRANT.plain, { created_at: '2026-12-29 15:04:05' });
      const t = await text(PLAIN, GRANT.plain, { created_at: '2026-12-29 09:00:00' });
      await draft(PLAIN, GRANT.plain, { sent_at: '2026-12-29 16:00:00' });
      await draft(PLAIN, GRANT.plain, { discarded_at: '2026-12-29 16:00:00' });
      const other = await draft(STRANGER, GRANT.stranger);
      const r = await call(PLAIN, 'GET', '/api/ai-inbox');
      expect(r.body).toEqual({ status: 'success', more: false, items: [
        { kind: 'draft', id: e, title: 'Your hearing', app: 'Example AI', filed_at: '2026-12-29T15:04:05.000Z', channel: 'email', review_status: null, runnable: null, noticed: false, flagged: false, may_discard: true },
        { kind: 'snippet', id: s, title: 'Count <b>open</b> cases', app: 'Example AI', filed_at: '2026-12-29T12:00:00.000Z', channel: null, review_status: null, runnable: true, noticed: false, flagged: false, may_discard: true },
        { kind: 'draft', id: t, title: 'Text message', app: 'Example AI', filed_at: '2026-12-29T09:00:00.000Z', channel: 'sms', review_status: null, runnable: null, noticed: false, flagged: false, may_discard: true },
      ] });
      for (const secret of ['return 1;', 'It says what it does.', 'Dear client', 'See you Monday.', 'client@example.test', '2485550123']) expect(r.text).not.toContain(secret);
      expect(keys(await list(STRANGER))).toEqual([`draft:${other}`]);
      expect(await list(WRONG_LIST)).toEqual([{ kind: 'snippet', id: s, title: 'Count <b>open</b> cases', app: 'Example AI', filed_at: '2026-12-29T12:00:00.000Z', channel: null, review_status: null, runnable: true, noticed: false, flagged: false, may_discard: false }]);
    });

    test('Casey\'s read, when it is on: the one word the snippet\'s own view shows', async () => {
      await setting('casey_snippet_review', '1');
      const ok = JSON.stringify({ verdict: 'caution', summary: 'It reads cases.', calls: [], concerns: ['It reads many rows.'] });
      const a = await snippet(PLAIN, GRANT.plain, { review_status: 'caution', review_json: ok, reviewed_at: '2026-12-29 10:00:00' });
      const b = await snippet(PLAIN, GRANT.plain, { review_status: 'ok', review_json: '{broken', reviewed_at: '2026-12-29 10:00:00' });
      const c = await snippet(PLAIN, GRANT.plain, { review_status: 'pending', review_started_at: '2026-12-29 10:00:00' });
      const e = await snippet(PLAIN, GRANT.plain);
      const got = Object.fromEntries((await list(PLAIN)).map((i) => [i.id, i.review_status]));
      expect(got).toEqual({ [a]: 'caution', [b]: 'failed', [c]: 'pending', [e]: null });
      for (const id of [a, b, c, e]) {
        const view = (await call(PLAIN, 'GET', '/api/code-box/snippets/' + id)).body;
        expect([id, got[id]]).toEqual([id, view.review ? view.review.status : null]);
      }
    });

    test('the settings, on the engine\'s own values: a kind that is off contributes nothing and cannot be noticed or flagged', async () => {
      const s = await snippet(PLAIN, GRANT.plain, { created_at: '2026-12-29 12:00:00' });
      const e = await draft(PLAIN, GRANT.plain, { created_at: '2026-12-29 15:00:00' });
      for (const [snippetsOn, draftsOn] of [['0', '1'], [undefined, '1'], ['1', '0'], ['1', undefined], ['true', '1'], ['1', ' 1'], [undefined, undefined]]) {
        await setting('mcp_snippets_enabled', snippetsOn); await setting('mcp_drafts_enabled', draftsOn);
        const want = [...(draftsOn === '1' ? [`draft:${e}`] : []), ...(snippetsOn === '1' ? [`snippet:${s}`] : [])];
        expect([snippetsOn, draftsOn, keys(await list(PLAIN))]).toEqual([snippetsOn, draftsOn, want]);
        expect([snippetsOn, draftsOn, keys((await fresh(PLAIN)).items)]).toEqual([snippetsOn, draftsOn, want]);
        expect((await noticed(PLAIN, [{ kind: 'snippet', id: s }, { kind: 'draft', id: e }])).body).toEqual({ status: 'success', noticed: want.length });
        await q('DELETE FROM mcp_item_notices');
        if (snippetsOn !== '1') expect((await flag(PLAIN, 'snippet', s)).text).toBe(SNIPPET_404);
        if (draftsOn !== '1') expect((await flag(PLAIN, 'draft', e)).text).toBe(DRAFT_404);
      }
      expect(await q('SELECT COUNT(*) n FROM mcp_item_notices')).toEqual([{ n: 0 }]);
      expect(alertSpy).not.toHaveBeenCalled();
    });
  });

  describe('where to look, and a kind that is not there', () => {
    test('openScopeFor names the people who named the caller and the AI connections one of them, or the caller, approved — no other connection', async () => {
      const S = require('../services/mcpSnippets');
      expect(await S.openScopeFor(pool, ROOT)).toEqual({ owners: [], grants: [GRANT.bot] });
      expect(await S.openScopeFor(pool, NAMED)).toEqual({ owners: [ROOT], grants: [GRANT.bot] });
      expect(await S.openScopeFor(pool, PLAIN)).toEqual({ owners: [], grants: [] });
      expect(await S.openScopeFor(pool, STRANGER)).toEqual({ owners: [], grants: [] });
      expect(await S.openScopeFor(pool, WRONG_LIST)).toEqual({ owners: [PLAIN, BOT], grants: [] });
    });

    test('more than "new" answers at once: twenty, and it says there are more', async () => {
      for (let i = 0; i < 21; i++) await draft(PLAIN, GRANT.plain);
      const r = await fresh(PLAIN);
      expect([r.count, r.items.length, r.more]).toEqual([20, 20, true]);
    });

    test('a kind whose table is not there: its items are not waiting, and the other kind is as before', async () => {
      const s = await snippet(PLAIN, GRANT.plain);
      const e = await draft(PLAIN, GRANT.plain);
      await q('RENAME TABLE mcp_drafts TO mcp_drafts_away');
      try {
        expect(keys(await list(PLAIN))).toEqual([`snippet:${s}`]);
        expect((await noticed(PLAIN, [{ kind: 'draft', id: e }, { kind: 'snippet', id: s }])).body).toEqual({ status: 'success', noticed: 1 });
        const r = await flag(PLAIN, 'draft', e);
        expect([r.status, r.text]).toEqual([404, DRAFT_404]);
      } finally {
        await q('RENAME TABLE mcp_drafts_away TO mcp_drafts');
      }
      expect(await noticeOf(PLAIN, 'draft', e)).toBeNull();
      expect(alertSpy).not.toHaveBeenCalled();
    });
  });

  describe('noticed', () => {
    test('new until noticed; written once, in UTC, only for what is waiting for the caller; the first time is kept', async () => {
      const s = await snippet(PLAIN, GRANT.plain, { created_at: '2026-12-29 12:00:00' });
      const e = await draft(PLAIN, GRANT.plain, { created_at: '2026-12-29 15:00:00' });
      const sent = await draft(PLAIN, GRANT.plain, { sent_at: '2026-12-29 16:00:00' });
      const gone = await snippet(PLAIN, GRANT.plain, { withdrawn_at: '2026-12-29 16:00:00' });
      const other = await draft(STRANGER, GRANT.stranger);
      const hidden = await snippet(STRANGER, GRANT.stranger);
      expect(await fresh(PLAIN)).toEqual({ status: 'success', count: 2, more: false, items: [{ kind: 'draft', id: e, title: 'Your hearing', app: 'Example AI' }, { kind: 'snippet', id: s, title: 'A filed snippet', app: 'Example AI' }] });
      const r = await noticed(PLAIN, [{ kind: 'draft', id: e }, { kind: 'draft', id: sent }, { kind: 'snippet', id: gone }, { kind: 'draft', id: other }, { kind: 'snippet', id: hidden }, { kind: 'draft', id: 999999 }, { kind: 'snippet', id: e }]);
      expect(r.body).toEqual({ status: 'success', noticed: 1 });
      expect(await q('SELECT user_id, kind, item_id FROM mcp_item_notices')).toEqual([{ user_id: PLAIN, kind: 'draft', item_id: e }]);
      const first = await noticeOf(PLAIN, 'draft', e);
      const [[now]] = [await q('SELECT UTC_TIMESTAMP() AS t')];
      expect(Math.abs(now.t.getTime() - first.noticed_at.getTime())).toBeLessThan(60000);
      expect([first.flagged_at, first.flag_reason]).toEqual([null, null]);
      expect(keys((await fresh(PLAIN)).items)).toEqual([`snippet:${s}`]);
      // the first time is kept: put it in the past, notice again with a new one beside it
      await q("UPDATE mcp_item_notices SET noticed_at = '2026-01-01 00:00:00' WHERE item_id = ?", [e]);
      expect((await noticed(PLAIN, [{ kind: 'draft', id: e }, { kind: 'snippet', id: s }])).body).toEqual({ status: 'success', noticed: 2 });
      expect((await noticeOf(PLAIN, 'draft', e)).noticed_at.toISOString()).toBe('2026-01-01T00:00:00.000Z');
      expect((await fresh(PLAIN)).count).toBe(0);
      expect((await list(PLAIN)).map((i) => i.noticed)).toEqual([true, true]);
      // many at once: one row, one time
      await q('DELETE FROM mcp_item_notices');
      const all = await Promise.all(Array.from({ length: 8 }, () => noticed(PLAIN, [{ kind: 'draft', id: e }])));
      expect(all.map((x) => x.status)).toEqual(Array(8).fill(200));
      expect(await q('SELECT COUNT(*) n FROM mcp_item_notices')).toEqual([{ n: 1 }]);
    });

    test('per person: a named person\'s notice is their own row and says nothing of the owner\'s', async () => {
      const root = await snippet(ROOT, GRANT.root);
      expect((await noticed(NAMED, [{ kind: 'snippet', id: root }])).body.noticed).toBe(1);
      expect((await fresh(NAMED)).count).toBe(0);
      expect(keys((await fresh(ROOT)).items)).toEqual([`snippet:${root}`]);
      expect((await noticed(STRANGER, [{ kind: 'snippet', id: root }])).body.noticed).toBe(0);
      expect(await q('SELECT user_id FROM mcp_item_notices')).toEqual([{ user_id: NAMED }]);
    });

    test('a value that is a list never reaches a comparison', async () => {
      const e = await draft(PLAIN, GRANT.plain);
      for (const items of [[{ kind: 'draft', id: [e] }], [{ kind: ['draft'], id: e }], [{ kind: 'draft', id: String(e) }], [[e]], { kind: 'draft', id: e }]) {
        expect((await noticed(PLAIN, items)).status).toBe(400);
      }
      for (const body of [{ kind: 'draft', id: [e], reason: 'wrong' }, { kind: ['draft'], id: e, reason: 'wrong' }, { kind: 'draft', id: e, reason: ['wrong'] }, { kind: 'draft', id: String(e), reason: 'wrong' }, { kind: 'draft', id: [0], reason: 'wrong' }]) {
        expect((await call(PLAIN, 'POST', '/api/ai-inbox/flag', body)).status).toBe(400);
      }
      expect(await q('SELECT COUNT(*) n FROM mcp_item_notices')).toEqual([{ n: 0 }]);
      expect((await q('SELECT discarded_at FROM mcp_drafts WHERE id = ?', [e]))[0].discarded_at).toBeNull();
    });
  });

  describe('a flag', () => {
    test('a draft: recorded once with its reason, discarded, ONE alert; a second call is the draft routes\' own 404', async () => {
      const e = await draft(PLAIN, GRANT.plain);
      const r = await flag(PLAIN, 'draft', e, 'not_asked');
      expect(r.body).toEqual({ status: 'success', kind: 'draft', id: e, flagged: true, dismissed: true, alerted: true, send_starts: 0, send_started_at: null });
      const n = await noticeOf(PLAIN, 'draft', e);
      expect([n.flag_reason, n.flagged_at instanceof Date, n.noticed_at instanceof Date, n.alerted_at instanceof Date]).toEqual(['not_asked', true, true, true]);
      const row = (await q('SELECT sent_at, discarded_at FROM mcp_drafts WHERE id = ?', [e]))[0];
      expect([row.sent_at, row.discarded_at instanceof Date]).toEqual([null, true]);
      expect(alertSpy).toHaveBeenCalledTimes(1);
      expect(alertSpy.mock.calls[0][1]).toMatchObject({ kind: 'ai_inbox_flag', severity: 'error', ref_table: 'mcp_drafts', ref_id: e, group_key: `ai_inbox:flag:draft:${e}:${PLAIN}`, dedup_key: `ai_inbox:flag:draft:${e}:${PLAIN}` });
      expect(alertSpy.mock.calls[0][1].message).toContain(`filed through AI connection ${GRANT.plain}: user ${PLAIN} flagged it with the reason "not_asked"`);
      expect(alertSpy.mock.calls[0][1].message).toContain('The name the app gives itself (unverified): "Example AI"');
      for (const secret of ['Your hearing', 'Dear client', 'client@example.test']) expect(JSON.stringify(alertSpy.mock.calls[0][1])).not.toContain(secret);
      expect(await list(PLAIN)).toEqual([]);
      const again = await flag(PLAIN, 'draft', e, 'wrong');
      expect([again.status, again.text]).toEqual([404, DRAFT_404]);
      expect((await noticeOf(PLAIN, 'draft', e)).flag_reason).toBe('not_asked');
      expect(alertSpy).toHaveBeenCalledTimes(1);
      // … the bytes of a draft that does not exist, of another person's and of one already sent
      const sent = await draft(PLAIN, GRANT.plain, { sent_at: '2026-12-29 16:00:00' });
      const other = await draft(STRANGER, GRANT.stranger);
      for (const id of [999999, sent, other]) expect([id, (await flag(PLAIN, 'draft', id)).text]).toEqual([id, DRAFT_404]);
      expect(await q('SELECT COUNT(*) n FROM mcp_item_notices')).toEqual([{ n: 1 }]);
      expect((await q('SELECT discarded_at FROM mcp_drafts WHERE id = ?', [other]))[0].discarded_at).toBeNull();
    });

    test('a snippet: the owner\'s flag withdraws it; the approver\'s flag withdraws an AI user\'s; a named person\'s flag is recorded and withdraws nothing', async () => {
      const own = await snippet(PLAIN, GRANT.plain);
      const bot = await snippet(BOT, GRANT.bot);
      const bot2 = await snippet(BOT, GRANT.bot);
      const root = await snippet(ROOT, GRANT.root);
      const withdrawn = async (id) => (await q('SELECT withdrawn_at FROM mcp_snippets WHERE id = ?', [id]))[0].withdrawn_at != null;
      expect((await flag(PLAIN, 'snippet', own)).body).toEqual({ status: 'success', kind: 'snippet', id: own, flagged: true, dismissed: true, alerted: true });
      expect(await withdrawn(own)).toBe(true);
      expect((await flag(PLAIN, 'snippet', own)).text).toBe(SNIPPET_404);
      expect((await flag(ROOT, 'snippet', bot, 'other')).body.dismissed).toBe(true);
      expect(await withdrawn(bot)).toBe(true);
      // a named person: the owner's snippet and the AI user's one both stay
      for (const id of [root, bot2]) {
        expect((await flag(NAMED, 'snippet', id, 'not_asked')).body).toEqual({ status: 'success', kind: 'snippet', id, flagged: true, dismissed: false, alerted: true });
        expect(await withdrawn(id)).toBe(false);
        expect((await flag(NAMED, 'snippet', id, 'wrong')).text).toBe(SNIPPET_404);
      }
      expect((await list(NAMED)).map((i) => [i.id, i.flagged, i.noticed])).toEqual([[root, true, true], [bot2, true, true]]);
      expect((await list(ROOT)).map((i) => [i.id, i.flagged])).toEqual([[root, false], [bot2, false]]);
      expect((await call(NAMED, 'GET', '/api/code-box/snippets/' + root)).status).toBe(200);
      // the owner may still flag what a named person flagged: each person's flag is their own, and each alerts once
      expect((await flag(ROOT, 'snippet', root)).body.dismissed).toBe(true);
      expect(alertSpy).toHaveBeenCalledTimes(5);
      // a stranger, and a person on a list held under the AI user's id: the one 404, nothing written
      const before = (await q('SELECT COUNT(*) n FROM mcp_item_notices'))[0].n;
      for (const who of [STRANGER, WRONG_LIST]) expect((await flag(who, 'snippet', bot2)).text).toBe(SNIPPET_404);
      expect((await q('SELECT COUNT(*) n FROM mcp_item_notices'))[0].n).toBe(before);
      expect(alertSpy).toHaveBeenCalledTimes(5);
    });

    test('many flags of one item at once: ONE flag is recorded and ONE alert is stored; every other call is the 404 or says `repeated`', async () => {
      for (let round = 0; round < 3; round++) {
        alertSpy.mockClear();
        await q('DELETE FROM mcp_item_notices');
        const e = await draft(PLAIN, GRANT.plain);
        const s = await snippet(ROOT, GRANT.root);
        const reasons = ['not_asked', 'wrong', 'other'];
        const [drafts, snippets, named] = await Promise.all([
          Promise.all(Array.from({ length: 5 }, (_, i) => flag(PLAIN, 'draft', e, reasons[i % 3]))),
          Promise.all(Array.from({ length: 5 }, (_, i) => flag(ROOT, 'snippet', s, reasons[i % 3]))),
          Promise.all(Array.from({ length: 4 }, (_, i) => flag(NAMED, 'snippet', s, reasons[i % 3]))),
        ]);
        // One call wrote the flag. A call that came while that one's alert was not yet recorded finds the person's own
        // flag with no alert recorded, and is answered as a repeat (the stored alert is found, or the one stored row is
        // asked for again); any later call is the 404.
        const first = (rs) => rs.filter((r) => r.status === 200 && r.body.repeated === undefined);
        const others = (rs, text) => rs.filter((r) => !first(rs).includes(r)).every((r) => (r.status === 404 && r.text === text) || (r.status === 200 && r.body.repeated === true && r.body.flagged === true));
        expect([first(drafts).length, others(drafts, DRAFT_404)]).toEqual([1, true]);
        expect([first(snippets).length, others(snippets, SNIPPET_404)]).toEqual([1, true]);
        // the named person raced the owner's discard: flagged once while it was still open, or not at all
        expect(first(named).length).toBeLessThanOrEqual(1);
        expect(others(named, SNIPPET_404)).toBe(true);
        if (!first(named).length) expect(named.every((r) => r.text === SNIPPET_404)).toBe(true);
        const won = first(drafts)[0];
        const n = await noticeOf(PLAIN, 'draft', e);
        expect(n.flagged_at instanceof Date).toBe(true);
        expect(reasons.includes(n.flag_reason)).toBe(true);
        expect(won.body.dismissed).toBe(true);
        expect((await q('SELECT COUNT(*) n FROM mcp_item_notices WHERE item_id IN (?, ?) AND flagged_at IS NOT NULL', [e, s]))[0].n).toBe(2 + first(named).length);
        // what is stored: one alert for each flag, whatever number of calls asked
        const want = [`ai_inbox:flag:draft:${e}:${PLAIN}`, ...(first(named).length ? [`ai_inbox:flag:snippet:${s}:${NAMED}`] : []), `ai_inbox:flag:snippet:${s}:${ROOT}`].sort();
        expect((await q('SELECT dedup_key FROM system_alerts WHERE ref_id IN (?, ?) ORDER BY dedup_key', [e, s])).map((a) => a.dedup_key)).toEqual(want);
        expect([...new Set(alertSpy.mock.calls.map((c) => c[1].dedup_key))].sort()).toEqual(want);
        // every flag that was recorded has its alert recorded, and no other row has one
        expect((await q('SELECT COUNT(*) n FROM mcp_item_notices WHERE (flagged_at IS NULL) <> (alerted_at IS NULL)'))[0].n).toBe(0);
      }
    });

    test('a flag and the record of a send at once: a draft is never both flagged and sent, and a flag that lost raises no alert', async () => {
      const D = require('../services/mcpDrafts');
      let flaggedWins = 0; let sentWins = 0;
      for (let round = 0; round < 12; round++) {
        alertSpy.mockClear();
        const e = await draft(PLAIN, GRANT.plain);
        const [f] = await Promise.all([flag(PLAIN, 'draft', e), D.markSentOwned(pool, { id: e, userId: PLAIN, reference: null })]);
        const row = (await q('SELECT sent_at, discarded_at FROM mcp_drafts WHERE id = ?', [e]))[0];
        const n = await noticeOf(PLAIN, 'draft', e);
        expect((row.sent_at != null) !== (row.discarded_at != null)).toBe(true);                 // exactly one end
        if (row.sent_at != null) {
          sentWins += 1;
          expect([f.status, f.text, n === null || n.flagged_at === null, alertSpy.mock.calls.length]).toEqual([404, DRAFT_404, true, 0]);
        } else {
          flaggedWins += 1;
          expect([f.status, n.flag_reason, alertSpy.mock.calls.length]).toEqual([200, 'wrong', 1]);
        }
      }
      expect(flaggedWins + sentWins).toBe(12);
    });

    test('without the notice table: the list answers with nothing noticed, nothing is new, noticed writes nothing, and a flag is 503 that discards nothing', async () => {
      const e = await draft(PLAIN, GRANT.plain, { created_at: '2026-12-29 15:00:00' });
      const s = await snippet(PLAIN, GRANT.plain, { created_at: '2026-12-29 12:00:00' });
      await q('DROP TABLE mcp_item_notices');
      expect((await list(PLAIN)).map((i) => [i.kind, i.id, i.noticed, i.flagged])).toEqual([['draft', e, false, false], ['snippet', s, false, false]]);
      expect(await fresh(PLAIN)).toEqual({ status: 'success', count: 0, items: [], more: false });
      expect((await noticed(PLAIN, [{ kind: 'draft', id: e }])).body).toEqual({ status: 'success', noticed: 0 });
      for (const [kind, id] of [['draft', e], ['snippet', s]]) {
        const r = await flag(PLAIN, kind, id);
        expect([r.status, r.body.code]).toEqual([503, 'ai_inbox_not_set_up']);
      }
      expect((await q('SELECT discarded_at FROM mcp_drafts WHERE id = ?', [e]))[0].discarded_at).toBeNull();
      expect((await q('SELECT withdrawn_at FROM mcp_snippets WHERE id = ?', [s]))[0].withdrawn_at).toBeNull();
      expect(alertSpy).not.toHaveBeenCalled();
    });
  });

  describe('the alert of a flag is kept', () => {
    const down = () => Promise.reject(Object.assign(new Error('the alert path is down'), { code: 'E_MADE_UP' }));
    const quiet = async () => undefined;     // what the helper does when its row could not be written: it answers, and nothing is stored

    test('a draft: an alert that was not raised leaves alerted_at NULL; the same person\'s next flag raises it again, once; after that the 404', async () => {
      const e = await draft(PLAIN, GRANT.plain);
      // before any flag: nobody else's call reaches it — the bytes to compare with below
      const before = [];
      for (const who of [STRANGER, WRONG_LIST, ROOT]) before.push((await flag(who, 'draft', e)).text);
      expect(before).toEqual([DRAFT_404, DRAFT_404, DRAFT_404]);
      alertSpy.mockImplementationOnce(quiet);
      const first = await flag(PLAIN, 'draft', e, 'not_asked');
      expect([first.status, first.body]).toEqual([200, { status: 'success', kind: 'draft', id: e, flagged: true, dismissed: true, alerted: false, send_starts: 0, send_started_at: null }]);
      const n1 = await noticeOf(PLAIN, 'draft', e);
      expect([n1.flagged_at instanceof Date, n1.flag_reason, n1.alerted_at]).toEqual([true, 'not_asked', null]);
      expect((await q('SELECT discarded_at FROM mcp_drafts WHERE id = ?', [e]))[0].discarded_at instanceof Date).toBe(true);
      expect(alertSpy).toHaveBeenCalledTimes(1);
      // the row is there, flagged and with no alert: for anybody else the answer is the same bytes as before it, nothing is raised, nothing written
      for (const who of [STRANGER, WRONG_LIST, ROOT]) {
        const r = await flag(who, 'draft', e);
        expect([who, r.status, r.text]).toEqual([who, 404, DRAFT_404]);
      }
      expect(alertSpy).toHaveBeenCalledTimes(1);
      expect(await q('SELECT user_id, alerted_at FROM mcp_item_notices')).toEqual([{ user_id: PLAIN, alerted_at: null }]);
      // a second failure writes nothing
      alertSpy.mockImplementationOnce(down);
      const failed = await flag(PLAIN, 'draft', e, 'wrong');
      expect([failed.status, failed.body.alerted, failed.body.repeated]).toEqual([200, false, true]);
      expect((await noticeOf(PLAIN, 'draft', e)).alerted_at).toBeNull();
      // the same person again: raised once more, under the same key; the flag itself is as it was
      const again = await flag(PLAIN, 'draft', e, 'other');
      expect([again.status, again.body]).toEqual([200, { status: 'success', kind: 'draft', id: e, flagged: true, dismissed: true, alerted: true, send_starts: 0, send_started_at: null, repeated: true }]);
      const n2 = await noticeOf(PLAIN, 'draft', e);
      expect([n2.flag_reason, n2.flagged_at.getTime(), n2.alerted_at instanceof Date]).toEqual(['not_asked', n1.flagged_at.getTime(), true]);
      expect(alertSpy).toHaveBeenCalledTimes(3);
      expect(alertSpy.mock.calls.map((c) => c[1].dedup_key)).toEqual(Array(3).fill(`ai_inbox:flag:draft:${e}:${PLAIN}`));
      expect(alertSpy.mock.calls[2][1].message).toContain('flagged it with the reason "not_asked"');
      expect(alertSpy.mock.calls[2][1].message).toContain('This alert is raised again: the first one was not recorded as raised. The item is discarded now.');
      // recorded: the item 404 again, nothing raised, the time kept
      const third = await flag(PLAIN, 'draft', e, 'wrong');
      expect([third.status, third.text]).toEqual([404, DRAFT_404]);
      expect(alertSpy).toHaveBeenCalledTimes(3);
      expect((await noticeOf(PLAIN, 'draft', e)).alerted_at.getTime()).toBe(n2.alerted_at.getTime());
    });

    test('a snippet: the owner\'s (withdrawn by the flag) and a named person\'s (still open) are raised again the same way, each for its own person only', async () => {
      const own = await snippet(PLAIN, GRANT.plain);
      const root = await snippet(ROOT, GRANT.root);
      alertSpy.mockImplementationOnce(quiet).mockImplementationOnce(down);
      expect((await flag(PLAIN, 'snippet', own)).body).toEqual({ status: 'success', kind: 'snippet', id: own, flagged: true, dismissed: true, alerted: false });
      expect((await flag(NAMED, 'snippet', root, 'not_asked')).body).toEqual({ status: 'success', kind: 'snippet', id: root, flagged: true, dismissed: false, alerted: false });
      expect([(await noticeOf(PLAIN, 'snippet', own)).alerted_at, (await noticeOf(NAMED, 'snippet', root)).alerted_at]).toEqual([null, null]);
      // WRONG_LIST is on PLAIN's list and could open `own` while it was open: PLAIN's unraised alert is not theirs to raise
      for (const who of [WRONG_LIST, STRANGER, NAMED]) expect([who, (await flag(who, 'snippet', own)).text]).toEqual([who, SNIPPET_404]);
      expect(alertSpy).toHaveBeenCalledTimes(2);
      // the owner of `root` flags it for the first time: their own flag and alert, and the named person's stays unraised
      expect((await flag(ROOT, 'snippet', root)).body).toEqual({ status: 'success', kind: 'snippet', id: root, flagged: true, dismissed: true, alerted: true });
      expect((await noticeOf(NAMED, 'snippet', root)).alerted_at).toBeNull();
      expect((await flag(PLAIN, 'snippet', own, 'other')).body).toEqual({ status: 'success', kind: 'snippet', id: own, flagged: true, dismissed: true, alerted: true, repeated: true });
      // the named person's snippet was withdrawn by its owner meanwhile: their alert is still raised, and says how it stands now
      expect((await flag(NAMED, 'snippet', root, 'wrong')).body).toEqual({ status: 'success', kind: 'snippet', id: root, flagged: true, dismissed: true, alerted: true, repeated: true });
      const keysRaised = alertSpy.mock.calls.map((c) => c[1].dedup_key);
      expect(keysRaised).toEqual([`ai_inbox:flag:snippet:${own}:${PLAIN}`, `ai_inbox:flag:snippet:${root}:${NAMED}`, `ai_inbox:flag:snippet:${root}:${ROOT}`, `ai_inbox:flag:snippet:${own}:${PLAIN}`, `ai_inbox:flag:snippet:${root}:${NAMED}`]);
      expect(alertSpy.mock.calls[4][1].message).toContain('user ' + NAMED + ' flagged it with the reason "not_asked"');
      expect(alertSpy.mock.calls[4][1].message).toContain('The item is discarded now.');
      for (const [who, id] of [[PLAIN, own], [NAMED, root], [ROOT, root]]) {
        expect([who, (await flag(who, 'snippet', id)).text]).toEqual([who, SNIPPET_404]);
        expect([who, (await noticeOf(who, 'snippet', id)).alerted_at instanceof Date]).toEqual([who, true]);
      }
      expect(alertSpy).toHaveBeenCalledTimes(5);
    });

    test('many repeats at once: each is answered as a repeat, ONE alert row is stored, it is recorded, and after that the item is the 404', async () => {
      for (let round = 0; round < 4; round++) {
        clock += 3 * 60 * 60 * 1000;   // a window of its own for each round: the hourly limit of flags is not what is asked here
        const e = await draft(PLAIN, GRANT.plain);
        const s = await snippet(ROOT, GRANT.root);
        alertSpy.mockReset(); alertSpy.mockImplementation(round % 2 ? down : quiet);
        expect([(await flag(PLAIN, 'draft', e)).body.alerted, (await flag(ROOT, 'snippet', s)).body.alerted]).toEqual([false, false]);
        alertSpy.mockReset();
        // every alert of this round answers only after all the calls are in: nothing is recorded while they race
        let open; const gate = new Promise((r) => { open = r; });
        alertSpy.mockImplementation((_db, o) => gate.then(() => storeAlert(o)));
        const calls = Promise.all([
          Promise.all(Array.from({ length: 6 }, () => flag(PLAIN, 'draft', e))),
          Promise.all(Array.from({ length: 6 }, () => flag(ROOT, 'snippet', s))),
        ]);
        await new Promise((r) => setTimeout(r, 400));   // a real timer, well inside the route's own wait
        open();
        const [dr, sn] = await calls;
        // none of them saw a stored row before asking, so each asked the helper; the key is unique, so one row each
        for (const rs of [dr, sn]) expect(rs.map((r) => [r.status, r.body.repeated, r.body.alerted, r.body.flagged])).toEqual(Array(6).fill([200, true, true, true]));
        expect(alertSpy).toHaveBeenCalledTimes(12);
        expect((await q('SELECT dedup_key, COUNT(*) n FROM system_alerts WHERE ref_id IN (?, ?) GROUP BY dedup_key ORDER BY dedup_key', [e, s])).map((r) => [r.dedup_key, Number(r.n)]))
          .toEqual([[`ai_inbox:flag:draft:${e}:${PLAIN}`, 1], [`ai_inbox:flag:snippet:${s}:${ROOT}`, 1]]);
        expect((await q('SELECT COUNT(*) n FROM mcp_item_notices WHERE item_id IN (?, ?) AND flagged_at IS NOT NULL', [e, s]))[0].n).toBe(2);
        expect([(await flag(PLAIN, 'draft', e)).text, (await flag(ROOT, 'snippet', s)).text]).toEqual([DRAFT_404, SNIPPET_404]);
        expect([(await noticeOf(PLAIN, 'draft', e)).alerted_at instanceof Date, (await noticeOf(ROOT, 'snippet', s)).alerted_at instanceof Date]).toEqual([true, true]);
        expect((await q('SELECT COUNT(*) n FROM system_alerts WHERE dedup_key IN (?, ?)', [`ai_inbox:flag:draft:${e}:${PLAIN}`, `ai_inbox:flag:snippet:${s}:${ROOT}`]))[0].n).toBe(2);
      }
    });

    test('another person\'s unalerted flag is not the caller\'s: on the same snippet and on a draft, the caller\'s 404 bytes and no alert row; the owner\'s call is a first flag', async () => {
      const root = await snippet(ROOT, GRANT.root);
      const own = await snippet(PLAIN, GRANT.plain);
      const e = await draft(PLAIN, GRANT.plain);
      alertSpy.mockImplementation(quiet);
      expect((await flag(NAMED, 'snippet', root, 'not_asked')).body).toMatchObject({ dismissed: false, alerted: false });
      expect((await flag(PLAIN, 'snippet', own)).body).toMatchObject({ dismissed: true, alerted: false });
      expect((await flag(PLAIN, 'draft', e)).body).toMatchObject({ dismissed: true, alerted: false });
      const rows = () => q('SELECT user_id, kind, item_id, flagged_at IS NOT NULL AS f, alerted_at FROM mcp_item_notices ORDER BY user_id, kind');
      const before = await rows();
      expect(before.map((r) => [r.user_id, r.kind, r.item_id, r.f, r.alerted_at])).toEqual([[NAMED, 'snippet', root, 1, null], [PLAIN, 'draft', e, 1, null], [PLAIN, 'snippet', own, 1, null]]);
      alertSpy.mockReset(); alertSpy.mockImplementation(recorder);
      // nobody for whom the item does not wait reaches another person's row
      for (const [who, kind, id, text] of [
        [STRANGER, 'snippet', root, SNIPPET_404], [WRONG_LIST, 'snippet', root, SNIPPET_404], [PLAIN, 'snippet', root, SNIPPET_404], [GONE, 'snippet', root, SNIPPET_404],
        [STRANGER, 'snippet', own, SNIPPET_404], [WRONG_LIST, 'snippet', own, SNIPPET_404], [ROOT, 'snippet', own, SNIPPET_404], [NAMED, 'snippet', own, SNIPPET_404],
        [STRANGER, 'draft', e, DRAFT_404], [WRONG_LIST, 'draft', e, DRAFT_404], [ROOT, 'draft', e, DRAFT_404], [NAMED, 'draft', e, DRAFT_404],
      ]) {
        const r = await flag(who, kind, id);
        expect([who, kind, id, r.status, r.text]).toEqual([who, kind, id, 404, text]);
      }
      expect(alertSpy).not.toHaveBeenCalled();
      expect(await q('SELECT COUNT(*) n FROM system_alerts')).toEqual([{ n: 0 }]);
      expect(await rows()).toEqual(before);
      // the owner of `root`, for whom it still waits: a first flag of their own, under their own key; the named person's row is as it was
      const mine = await flag(ROOT, 'snippet', root);
      expect(mine.body).toEqual({ status: 'success', kind: 'snippet', id: root, flagged: true, dismissed: true, alerted: true });
      expect((await q('SELECT dedup_key FROM system_alerts')).map((a) => a.dedup_key)).toEqual([`ai_inbox:flag:snippet:${root}:${ROOT}`]);
      expect((await noticeOf(NAMED, 'snippet', root)).alerted_at).toBeNull();
    });

    test('a row that is only noticed is no flag: a waiting item is flagged for the first time, and one that no longer waits is the 404', async () => {
      const e = await draft(PLAIN, GRANT.plain);
      const gone = await draft(PLAIN, GRANT.plain);
      const s = await snippet(PLAIN, GRANT.plain);
      expect((await noticed(PLAIN, [{ kind: 'draft', id: e }, { kind: 'draft', id: gone }, { kind: 'snippet', id: s }])).body.noticed).toBe(3);
      // discarded and withdrawn by their own services, not by a flag: the notice rows stay, noticed and unflagged, alerted_at NULL
      const D = require('../services/mcpDrafts'); const S = require('../services/mcpSnippets');
      expect((await D.discardOwned(pool, { id: gone, userId: PLAIN })).discarded_at instanceof Date).toBe(true);
      expect(await S.withdrawOwned(pool, { id: s, userId: PLAIN })).toBeTruthy();
      expect([(await noticeOf(PLAIN, 'draft', gone)).flagged_at, (await noticeOf(PLAIN, 'draft', gone)).alerted_at, (await noticeOf(PLAIN, 'snippet', s)).flagged_at]).toEqual([null, null, null]);
      expect([(await flag(PLAIN, 'draft', gone)).text, (await flag(PLAIN, 'snippet', s)).text]).toEqual([DRAFT_404, SNIPPET_404]);
      expect(alertSpy).not.toHaveBeenCalled();
      expect(await q('SELECT COUNT(*) n FROM system_alerts')).toEqual([{ n: 0 }]);
      // the one that waits: the first flag, not a repeat
      const r = await flag(PLAIN, 'draft', e, 'other');
      expect(r.body).toEqual({ status: 'success', kind: 'draft', id: e, flagged: true, dismissed: true, alerted: true, send_starts: 0, send_started_at: null });
      expect((await noticeOf(PLAIN, 'draft', e)).flag_reason).toBe('other');
      expect(alertSpy).toHaveBeenCalledTimes(1);
      expect(alertSpy.mock.calls[0][1].message).toContain('It was discarded for them at the same moment.');
    });

    test('a kind switched off has no repeat; and a snippet that no longer opens for the caller is not described to them', async () => {
      const e = await draft(PLAIN, GRANT.plain);
      const root = await snippet(ROOT, GRANT.root);
      alertSpy.mockImplementation(quiet);
      await flag(PLAIN, 'draft', e);
      await flag(NAMED, 'snippet', root, 'not_asked');
      alertSpy.mockReset(); alertSpy.mockImplementation(recorder);
      await setting('mcp_drafts_enabled', '0'); await setting('mcp_snippets_enabled', '0');
      expect([(await flag(PLAIN, 'draft', e)).text, (await flag(NAMED, 'snippet', root)).text]).toEqual([DRAFT_404, SNIPPET_404]);
      expect(alertSpy).not.toHaveBeenCalled();
      expect([(await noticeOf(PLAIN, 'draft', e)).alerted_at, (await noticeOf(NAMED, 'snippet', root)).alerted_at]).toEqual([null, null]);
      await setting('mcp_drafts_enabled', '1'); await setting('mcp_snippets_enabled', '1');
      expect((await flag(PLAIN, 'draft', e)).body).toMatchObject({ repeated: true, alerted: true, dismissed: true });
      // the named person is taken off the owner's list: the repeat still raises their alert, and says nothing of how the snippet stands
      await q('DELETE FROM mcp_snippet_openers WHERE owner_user_id = ? AND opener_user_id = ?', [ROOT, NAMED]);
      try {
        expect((await call(NAMED, 'GET', '/api/code-box/snippets/' + root)).text).toBe(SNIPPET_404);
        const answers = [];
        for (const withdrawn of [false, true]) {
          await q('UPDATE mcp_snippets SET withdrawn_at = ? WHERE id = ?', [withdrawn ? '2026-12-29 18:00:00' : null, root]);
          await q('UPDATE mcp_item_notices SET alerted_at = NULL WHERE user_id = ?', [NAMED]);
          await q('DELETE FROM system_alerts WHERE dedup_key = ?', [`ai_inbox:flag:snippet:${root}:${NAMED}`]);
          alertSpy.mockClear();
          const r = await flag(NAMED, 'snippet', root, 'wrong');
          expect([r.status, r.body]).toEqual([200, { status: 'success', kind: 'snippet', id: root, flagged: true, alerted: true, repeated: true }]);
          const m = alertSpy.mock.calls[0][1].message;
          expect(m).toContain(`filed through AI connection ${GRANT.root}: user ${NAMED} flagged it with the reason "not_asked"`);
          expect(m).toContain('The item is no longer open to them.');
          expect(m).not.toMatch(/discarded/);
          answers.push([r.text, m]);
        }
        expect(answers[0]).toEqual(answers[1]);
      } finally { await q('INSERT INTO mcp_snippet_openers (owner_user_id, opener_user_id) VALUES (?, ?)', [ROOT, NAMED]); }
    });

    test('on the REAL lib/alerting and the real system_alerts: a flag stores its row and is recorded; with the table away it is not, and the same person\'s repeat stores it', async () => {
      alertSpy.mockImplementation((...a) => realAlert(...a));
      const e = await draft(PLAIN, GRANT.plain);
      const s = await snippet(PLAIN, GRANT.plain);
      const key = `ai_inbox:flag:draft:${e}:${PLAIN}`;
      const r = await flag(PLAIN, 'draft', e, 'not_asked');
      expect(r.body).toEqual({ status: 'success', kind: 'draft', id: e, flagged: true, dismissed: true, alerted: true, send_starts: 0, send_started_at: null });
      expect(await alertRows()).toEqual([{ kind: 'ai_inbox_flag', severity: 'error', group_key: key, dedup_key: key, ref_table: 'mcp_drafts', ref_id: e }]);
      const stored = (await q('SELECT source, title, message FROM system_alerts'))[0];
      expect([stored.source, stored.title]).toEqual(['app', 'A person flagged an item an AI app filed for them']);
      expect(stored.message).toContain(`Message draft ${e} (mcp_drafts), filed through AI connection ${GRANT.plain}: user ${PLAIN} flagged it with the reason "not_asked"`);
      for (const secret of ['Your hearing', 'Dear client', 'client@example.test']) expect(stored.message).not.toContain(secret);
      expect((await noticeOf(PLAIN, 'draft', e)).alerted_at instanceof Date).toBe(true);
      expect((await flag(PLAIN, 'draft', e)).text).toBe(DRAFT_404);
      expect(await q('SELECT COUNT(*) n FROM system_alerts')).toEqual([{ n: 1 }]);
      // the table is away: the helper answers as always and stores nothing
      const skey = `ai_inbox:flag:snippet:${s}:${PLAIN}`;
      await q('RENAME TABLE system_alerts TO system_alerts_away');
      let lost;
      try {
        lost = await flag(PLAIN, 'snippet', s, 'wrong');
        expect([lost.status, lost.body]).toEqual([200, { status: 'success', kind: 'snippet', id: s, flagged: true, dismissed: true, alerted: false }]);
        const n = await noticeOf(PLAIN, 'snippet', s);
        expect([n.flagged_at instanceof Date, n.flag_reason, n.alerted_at]).toEqual([true, 'wrong', null]);
        // again while it is away: still 200, still not recorded, the claim given back
        const still = await flag(PLAIN, 'snippet', s, 'wrong');
        expect([still.status, still.body.alerted, still.body.repeated]).toEqual([200, false, true]);
        expect((await noticeOf(PLAIN, 'snippet', s)).alerted_at).toBeNull();
      } finally { await q('RENAME TABLE system_alerts_away TO system_alerts'); }
      expect(await q('SELECT COUNT(*) n FROM system_alerts WHERE dedup_key = ?', [skey])).toEqual([{ n: 0 }]);
      // the table is back: the same person's repeat stores the row, and it is recorded
      const again = await flag(PLAIN, 'snippet', s, 'other');
      expect([again.status, again.body]).toEqual([200, { status: 'success', kind: 'snippet', id: s, flagged: true, dismissed: true, alerted: true, repeated: true }]);
      expect((await alertRows()).filter((a) => a.dedup_key === skey)).toEqual([{ kind: 'ai_inbox_flag', severity: 'error', group_key: skey, dedup_key: skey, ref_table: 'mcp_snippets', ref_id: s }]);
      expect((await noticeOf(PLAIN, 'snippet', s)).alerted_at instanceof Date).toBe(true);
      expect((await flag(PLAIN, 'snippet', s)).text).toBe(SNIPPET_404);
      expect(await q('SELECT COUNT(*) n FROM system_alerts')).toEqual([{ n: 2 }]);
      // a row stored whose record was lost: the next flag raises nothing and records it
      const e2 = await draft(PLAIN, GRANT.plain);
      expect((await flag(PLAIN, 'draft', e2)).body.alerted).toBe(true);
      await q("UPDATE mcp_item_notices SET alerted_at = NULL WHERE kind = 'draft' AND item_id = ?", [e2]);
      alertSpy.mockClear();
      const found = await flag(PLAIN, 'draft', e2);
      expect([found.status, found.body.alerted, found.body.repeated, alertSpy.mock.calls.length]).toEqual([200, true, true, 0]);
      expect((await noticeOf(PLAIN, 'draft', e2)).alerted_at instanceof Date).toBe(true);
      expect(await q('SELECT COUNT(*) n FROM system_alerts')).toEqual([{ n: 3 }]);
    });

    test('a draft\'s started sends, on the real row: in the answer as the draft\'s own discard gives them, and in the alert as a number', async () => {
      const e = await draft(PLAIN, GRANT.plain, { send_starts: 3, send_started_at: '2026-12-29 16:00:07' });
      const none = await draft(PLAIN, GRANT.plain);
      alertSpy.mockImplementationOnce(down);
      const r = await flag(PLAIN, 'draft', e);
      expect(r.body).toEqual({ status: 'success', kind: 'draft', id: e, flagged: true, dismissed: true, alerted: false, send_starts: 3, send_started_at: '2026-12-29T16:00:07.000Z' });
      expect(alertSpy.mock.calls[0][1].message).toContain(' A send was started 3 time(s) from it before the flag.');
      // raised again: the same numbers, read from the row
      const again = await flag(PLAIN, 'draft', e);
      expect(again.body).toEqual({ status: 'success', kind: 'draft', id: e, flagged: true, dismissed: true, alerted: true, send_starts: 3, send_started_at: '2026-12-29T16:00:07.000Z', repeated: true });
      expect(alertSpy.mock.calls[1][1].message).toContain(' A send was started 3 time(s) from it before the flag.');
      const zero = await flag(PLAIN, 'draft', none);
      expect([zero.body.send_starts, zero.body.send_started_at]).toEqual([0, null]);
      expect(alertSpy.mock.calls[2][1].message).toContain(' A send was started 0 time(s) from it before the flag.');
      // the draft's own discard route answers the same two facts of a like row
      const like = await draft(PLAIN, GRANT.plain, { send_starts: 3, send_started_at: '2026-12-29 16:00:07' });
      const D = require('../services/mcpDrafts');
      const end = await D.discardOwned(pool, { id: like, userId: PLAIN });
      expect([end.send_starts, end.send_started_at.toISOString()]).toEqual([r.body.send_starts, r.body.send_started_at]);
      // a snippet's alert and answer say nothing of sends
      const s = await snippet(PLAIN, GRANT.plain);
      expect(Object.keys((await flag(PLAIN, 'snippet', s)).body).sort()).toEqual(['alerted', 'dismissed', 'flagged', 'id', 'kind', 'status']);
      expect(alertSpy.mock.calls[3][1].message).not.toContain('send was started');
    });
  });

  describe('a snippet whose connection is no longer live', () => {
    test('it is listed with the snippet view\'s own `runnable`, and it is not announced as new; a live one beside it is', async () => {
      const live = await snippet(PLAIN, GRANT.plain, { created_at: '2026-12-29 12:00:00' });
      const root = await snippet(ROOT, GRANT.root, { created_at: '2026-12-29 11:00:00' });
      const bot = await snippet(BOT, GRANT.bot, { created_at: '2026-12-29 10:00:00' });
      const e = await draft(ROOT, GRANT.root, { created_at: '2026-12-29 09:00:00' });
      const viewOf = async (who, id) => (await call(who, 'GET', '/api/code-box/snippets/' + id)).body.snippet.runnable;
      const state = async (who) => ({ list: (await list(who)).map((i) => [i.kind, i.id, i.runnable]), fresh: keys((await fresh(who)).items) });
      const same = async (who, ids) => { for (const id of ids) expect([who, id, (await list(who)).find((i) => i.kind === 'snippet' && i.id === id).runnable]).toEqual([who, id, await viewOf(who, id)]); };
      expect(await state(ROOT)).toEqual({ list: [['snippet', root, true], ['snippet', bot, true], ['draft', e, null]], fresh: [`snippet:${root}`, `snippet:${bot}`, `draft:${e}`] });
      await same(ROOT, [root, bot]);
      // 1. the connection holds no key any more
      await q('DELETE FROM mcp_tokens WHERE grant_id = ?', [GRANT.root]);
      expect(await state(ROOT)).toEqual({ list: [['snippet', root, false], ['snippet', bot, true], ['draft', e, null]], fresh: [`snippet:${bot}`, `draft:${e}`] });
      expect(await state(NAMED)).toEqual({ list: [['snippet', root, false], ['snippet', bot, true]], fresh: [`snippet:${bot}`] });
      await same(ROOT, [root, bot]); await same(NAMED, [root, bot]);
      expect(await viewOf(ROOT, root)).toBe(false);
      await giveKeys();
      expect((await state(ROOT)).fresh).toEqual([`snippet:${root}`, `snippet:${bot}`, `draft:${e}`]);
      // 2. the connection was ended
      await q('UPDATE mcp_grants SET revoked_at = UTC_TIMESTAMP() WHERE id = ?', [GRANT.bot]);
      try {
        expect(await state(ROOT)).toEqual({ list: [['snippet', root, true], ['snippet', bot, false], ['draft', e, null]], fresh: [`snippet:${root}`, `draft:${e}`] });
        await same(ROOT, [root, bot]);
        expect(await viewOf(ROOT, bot)).toBe(false);
      } finally { await q('UPDATE mcp_grants SET revoked_at = NULL WHERE id = ?', [GRANT.bot]); }
      // 3. everyone was signed out since it was approved
      await q('UPDATE mcp_grants SET jwt_version = 0 WHERE id = ?', [GRANT.plain]);
      try {
        expect(await state(PLAIN)).toEqual({ list: [['snippet', live, false]], fresh: [] });
        expect((await fresh(PLAIN)).count).toBe(0);
        await same(PLAIN, [live]);
        // not announced, and still there to be noticed and flagged
        expect((await noticed(PLAIN, [{ kind: 'snippet', id: live }])).body).toEqual({ status: 'success', noticed: 1 });
        expect((await flag(PLAIN, 'snippet', live)).body).toEqual({ status: 'success', kind: 'snippet', id: live, flagged: true, dismissed: true, alerted: true });
      } finally { await q('UPDATE mcp_grants SET jwt_version = 1 WHERE id = ?', [GRANT.plain]); }
      expect(await state(ROOT)).toEqual({ list: [['snippet', root, true], ['snippet', bot, true], ['draft', e, null]], fresh: [`snippet:${root}`, `snippet:${bot}`, `draft:${e}`] });
    });
  });
});
