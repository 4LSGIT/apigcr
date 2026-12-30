// tests/mcpDrafts.mysql.test.js
//
// Message drafts D1 on REAL MySQL — a connection files one email or one text
// for its person (services/mcp/draftTools.js and services/mcpDrafts.js through
// services/mcp/grantTools.js callFor; scripts/mcpDraftsD1Migrate.js).
//
// ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
//   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/mcp_drafts_d1_test npx jest --runTestsByPath tests/mcpDrafts.mysql.test.js --runInBand
// A scratch server only (tests/helpers/twinUrl.js: an explicit port that is
// not 3306, a *_test database). This suite DROPS and recreates mcp_drafts,
// mcp_grants, mcp_call_log, app_settings, users, channel_grants, mailboxes,
// email_credentials, phone_lines and mail_messages (those nine: production DDL
// from ref/database.sql, no foreign keys; mcp_drafts: by the migration script
// itself, never from the dump — so this suite passes whether or not the dump
// holds the table). It changes no server global — one test changes THIS
// database's default collation and puts it back — and makes no account. Give
// it a database of its own: it shares table names with
// tests/mcpSnippetTools.mysql.test.js and tests/mcpActTools.mysql.test.js.
//
// WHAT IS LOCKED
//   - DEPLOY ORDER: with the setting on and no table, the tool answers
//     NOT_SET_UP and writes nothing.
//   - The migration's run(): CHECK writes nothing; --apply creates the table
//     and it reads back exactly; again → nothing to do; a table with another
//     shape, a database on another collation, a missing parent → NO-GO,
//     nothing created or altered.
//   - The engine's own refusals: a channel that is not exactly email | sms
//     (another case, a trailing space, another word); sent and discarded
//     together; a text with a subject or a reply target; a draft of no
//     connection (the foreign key).
//   - A field that is a list, an object or a number where text is expected is
//     refused before any row is written — through the tool and at the
//     service's own door (the engine would take [0] as 0).
//   - A draft round-trips: the recipients as JSON in the send body's shape,
//     the body byte for byte, NULL where nothing was given, both end columns
//     and the sent reference NULL.
//   - May the person send from it, on the real grant tables: no access and no
//     such mailbox or line are ONE answer; read-only; a box or line that
//     cannot send.
//   - The superuser's path (mcpDrafts.js superuserSender): a superuser with
//     no grant row files; a missing mailbox or line and one that cannot send
//     are refused, judged exactly as the send route judges them for a
//     signed-in superuser; it opens for nobody else (other roles, a
//     switched-off superuser, an AI user holding the role, another person's
//     connection); a list for an id never reaches the engine.
//   - A reply: a stored message the person can read; one they cannot and one
//     that does not exist are one answer.
//   - The limit: 20 an hour per CONNECTION, counted in the table; rows older
//     than an hour do not count; another connection of the same person has
//     its own; two calls at once at 19 → exactly one is filed.
//   - The cap: 50 drafts waiting per PERSON; two connections of one person
//     at once at 49 → exactly one is filed.
//   - ONE connection per filing: the transaction runs on the connection that
//     holds the person's lock; an INSERT the engine refuses, and a refusal at
//     a limit, leave no transaction open and no lock held (asked by the name
//     lib/dbLock writes); four filings at once on a pool of two all answer.
//   - A reply's derived subject holds no hidden character of the parent's.
//   - The setting gate on the engine's own value.
// Hosts are example.test only.
'use strict';

jest.setTimeout(60000);

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const script = require('../scripts/mcpDraftsD1Migrate');
const G = require('../services/mcp/grantTools');
const T = require('../services/mcp/draftTools');
const S = require('../services/mcpDrafts');
const grantContext = require('../lib/mcpGrantContext');
const { checkTwinUrl } = require('./helpers/twinUrl');

// Judged ONCE, here: refused, the suite is skipped — no hook runs, nothing connects. TWIN.config is read only inside hooks.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[mcpDrafts.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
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

d('message drafts D1: filing a draft for the person, on real MySQL', () => {
  let pool;
  // Every wait here is bounded: a query or a call that never answers fails the run, it does not hang it.
  const bounded = (p, ms, what) => Promise.race([p, new Promise((_, no) => { setTimeout(() => no(new Error(`${what} got no answer in ${ms} ms`)), ms).unref(); })]);
  const q = async (sql, p) => (await bounded(pool.query(sql, p), 15000, 'a query'))[0];
  const PROD = ['mcp_grants', 'mcp_call_log', 'app_settings', 'users', 'channel_grants', 'mailboxes', 'email_credentials', 'phone_lines', 'mail_messages'];
  const GRANT = {};   // name → mcp_grants.id
  const ROOT = 6; const DANA = 7; const FRED = 9; const ROBOT = 12;
  const BOX = 5; const READ_BOX = 6; const OTHER_BOX = 7; const OFF_BOX = 8; const NOCRED_BOX = 9; const LOSTCRED_BOX = 10; const BULK_BOX = 11; const NO_BOX = 999;
  const LINE = 2; const READ_LINE = 3; const OTHER_LINE = 4; const OFF_LINE = 5; const NO_LINE = 99;
  const MSG = 900; const OTHER_MSG = 901; const NO_MSG = 999;

  // The context routes/mcp.js grantCtx builds, for person `userId` on connection `grantId`.
  const ctxOf = (userId, grantId, user_type = 1) => ({
    db: pool, auth: { type: 'jwt', userId, username: `user${userId}`, user_type, mcpGrant: { id: grantId, clientId: 3, levels: ['read'] } },
    ip: '198.51.100.9', userAgent: 'jest', headers: {}, connection: { clientName: 'Example AI' },
  });
  // As the request runs it: inside the grant's context (lib/auth.requireAuth.js).
  const call = (c, args) => bounded(grantContext.run({ id: c.auth.mcpGrant.id, levels: ['read'] }, () => G.callFor(c.auth, c, 'draft_message', args)), 20000, 'the draft_message call');
  const textOf = (r) => r.content[0].text;
  const dataOf = (r) => { const t = textOf(r); return JSON.parse(t.slice(t.indexOf('{'))); };
  const me = () => ctxOf(DANA, GRANT.dana1);
  const EMAIL = { channel: 'email', from_id: BOX, to: ['client@example.test'], subject: 'Your hearing', body: 'Dear client,\nyour hearing is on Monday.' };
  const SMS = { channel: 'sms', from_id: LINE, to: ['(248) 555-0123'], body: 'Your hearing is on Monday.' };
  const rows = () => q('SELECT * FROM mcp_drafts ORDER BY id');
  const count = async () => (await q('SELECT COUNT(*) n FROM mcp_drafts'))[0].n;
  const exists = async () => (await q("SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_drafts'"))[0].n === 1;
  const setting = async (v) => {
    await q("DELETE FROM app_settings WHERE `key` = 'mcp_drafts_enabled'");
    if (v !== undefined) await q("INSERT INTO app_settings (`key`, `value`) VALUES ('mcp_drafts_enabled', ?)", [v]);
  };
  // `n` drafts written straight to the table for a connection, `minutesAgo` old.
  const filed = async (userId, grantId, n, minutesAgo = 1, end = null) => {
    if (!n) return;
    const one = [grantId, userId, 'sms', LINE, '{"to": "2485550123"}', 'x', end === 'sent' ? new Date() : null, end === 'discarded' ? new Date() : null];
    await q(`INSERT INTO mcp_drafts (grant_id, user_id, channel, from_id, recipients, body, sent_at, discarded_at, created_at)
      VALUES ${Array.from({ length: n }, () => '(?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP() - INTERVAL ? MINUTE)').join(', ')}`,
    Array.from({ length: n }, () => [...one, minutesAgo]).flat());
  };
  // One row written straight to the table → the engine's error code, or 'ok'.
  const raw = async (over = {}) => {
    const r = { grant_id: GRANT.dana1, user_id: DANA, channel: 'email', from_id: BOX, recipients: '{"to": ["a@example.test"], "cc": []}', subject: 's', body: 'b', in_reply_to_message_fk: null, sent_at: null, discarded_at: null, ...over };
    try { await q('INSERT INTO mcp_drafts SET ?', [r]); return 'ok'; } catch (e) { return e.code; }
  };
  async function runOn(opts) {
    const c = await pool.getConnection();
    const out = [];
    try { const r = await script.run(c, { say: (x) => out.push(String(x)), ...opts }); return { ...r, out: out.join('\n') }; } finally { c.release(); }
  }
  const onConn = async (fn) => { const c = await pool.getConnection(); try { return await fn(c); } finally { c.release(); } };
  // Transactions open in THIS database's sessions. Asked on a connection of its own, outside the pool: asked through the
  // pool, the question could land on the very session that was handed back with a transaction open, and not see it.
  let watcher;
  // INNODB_TRX is a snapshot the server refreshes at most every 0.1 s, so one read can be stale either way: the
  // question is asked until it gives `want` or two seconds have passed, and the last answer is returned. A
  // transaction that was really left open is still there after two seconds; one that was ended is not.
  const openTransactions = async (want = 0) => {
    let n;
    for (let k = 0; k < 20; k++) {
      n = (await bounded(watcher.query(`SELECT COUNT(*) n FROM information_schema.INNODB_TRX t JOIN information_schema.PROCESSLIST p ON p.ID = t.trx_mysql_thread_id WHERE p.DB = DATABASE() AND p.ID <> CONNECTION_ID()`), 15000, 'the watcher'))[0][0].n;
      if (n === want) return n;
      await new Promise((go) => { setTimeout(go, 100); });
    }
    return n;
  };
  const lockOf = (userId) => require('../lib/dbLock').lockName(S.lockName(userId), TWIN.config.database);   // the name as lib/dbLock writes it for this database
  const lockFree = async (userId) => (await q('SELECT IS_FREE_LOCK(?) AS free', [lockOf(userId)]))[0].free;
  const HELD = T.tooManyWaiting(50);
  const RATE = 'RATE_LIMIT: 20 drafts per connection per rolling hour. Nothing was filed. Wait, and tell the person.';

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 10, timezone: 'Z' });
    pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00', innodb_lock_wait_timeout = 10`));
    watcher = await mysql.createConnection({ ...TWIN.config });
    await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');     // production's default
    await q('DROP TABLE IF EXISTS mcp_drafts');                                     // the child first: it holds a foreign key to mcp_grants
    await q('DROP TABLE IF EXISTS mcp_snippets');                                   // a sibling's child of mcp_grants, were it left behind
    for (const t of PROD) await q(`DROP TABLE IF EXISTS \`${t}\``);
    for (const s of schemaFor(PROD)) await q(s);
    const grant = async (name, userId, host = 'app.example.test') => {
      const r = await q(`INSERT INTO mcp_grants (user_id, mcp_client_id, redirect_uri, resource, host, jwt_version)
        VALUES (?, 3, 'https://ai.example.test/callback', ?, ?, 1)`, [userId, `https://${host}/mcp`, host]);
      GRANT[name] = r.insertId;
    };
    await grant('filler', ROOT); await grant('root', ROOT); await grant('dana1', DANA); await grant('dana2', DANA, 'firm-two.example.test'); await grant('fred', FRED); await grant('robot', ROBOT);
    await q(`INSERT INTO users (user, user_name, username, user_fname, user_lname, user_initials, user_type, user_auth, roles, email, ringcentral) VALUES
      (6, 'Root', 'root.person', 'Root', 'Person', 'RP', 1, 'authorized', 'su,staff', 'root@example.test', 0),
      (7, 'Dana', 'dana', 'Dana', 'Example', 'DE', 1, 'authorized - 2fa', 'staff', 'dana@example.test', 0),
      (9, 'Fred', 'fred', 'Fred', 'Example', 'FE', 1, 'authorized', 'staff', 'fred@example.test', 0),
      (12, 'Robot', 'robot', 'Robot', 'Example', 'RE', 2, 'authorized', 'staff', 'robot@example.test', 0)`);
    await q("INSERT INTO email_credentials (id, email, smtp_host, smtp_port, smtp_user, smtp_pass, from_name, bulk_ok) VALUES (3, 'office@example.test', 'smtp.example.test', 465, 'u', 'made-up', 'Office', 0)");
    await q(`INSERT INTO mailboxes (id, address, domain, imap_host, imap_user, active, send_credential_id) VALUES
      (?, 'office@example.test', 'example.test', 'imap.example.test', 'u', 1, 3),
      (?, 'records@example.test', 'example.test', 'imap.example.test', 'u', 1, 3),
      (?, 'partner@example.test', 'example.test', 'imap.example.test', 'u', 1, 3),
      (?, 'old@example.test', 'example.test', 'imap.example.test', 'u', 0, 3),
      (?, 'nosender@example.test', 'example.test', 'imap.example.test', 'u', 1, NULL),
      (?, 'lostsender@example.test', 'example.test', 'imap.example.test', 'u', 1, 404),
      (?, 'news@example.test', 'example.test', 'imap.example.test', 'u', 1, 4)`, [BOX, READ_BOX, OTHER_BOX, OFF_BOX, NOCRED_BOX, LOSTCRED_BOX, BULK_BOX]);
    await q("INSERT INTO email_credentials (id, email, smtp_host, smtp_port, smtp_user, smtp_pass, from_name, bulk_ok) VALUES (4, 'news@example.test', 'smtp.example.test', 465, 'u', 'made-up', 'News', 1)");
    await q(`INSERT INTO phone_lines (id, phone_number, provider, credential_id, active) VALUES
      (?, '2485550100', 'ringcentral', 1, 1), (?, '2485550101', 'ringcentral', 1, 1), (?, '2485550102', 'ringcentral', 1, 1), (?, '2485550103', 'ringcentral', 1, 0)`, [LINE, READ_LINE, OTHER_LINE, OFF_LINE]);
    // Dana: send on BOX, OFF_BOX, LINE, OFF_LINE; read only on READ_BOX and READ_LINE; nothing on the OTHER ones. Fred: nothing at all.
    await q(`INSERT INTO channel_grants (user, channel_type, channel_id, can_read, can_send, can_manage, granted_by) VALUES
      (7, 'mailbox', ?, 1, 1, 0, 6), (7, 'mailbox', ?, 1, 1, 0, 6), (7, 'mailbox', ?, 1, 0, 0, 6),
      (7, 'phone_line', ?, 1, 1, 0, 6), (7, 'phone_line', ?, 1, 1, 0, 6), (7, 'phone_line', ?, 1, 0, 0, 6)`, [BOX, OFF_BOX, READ_BOX, LINE, OFF_LINE, READ_LINE]);
    await q("INSERT INTO mail_messages (id, mailbox_id, folder, subject) VALUES (?, ?, 'INBOX', 'Your hearing date'), (?, ?, 'INBOX', 'Partner only')", [MSG, BOX, OTHER_MSG, OTHER_BOX]);
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    if (watcher) await bounded(watcher.end(), 5000, 'closing the watcher').catch(() => {});
    if (pool) {
      await q('DROP TABLE IF EXISTS mcp_drafts').catch(() => {});
      for (const t of PROD) await q(`DROP TABLE IF EXISTS \`${t}\``).catch(() => {});
      await bounded(pool.end(), 5000, 'closing the pool').catch(() => {});
    }
  });
  beforeEach(async () => {
    await q('DELETE FROM mcp_call_log');
    if (await exists()) await q('DELETE FROM mcp_drafts');
    await setting('1');
  });

  // ── deploy order: the setting on before the table exists ───────────────────
  describe('before the migration (no table)', () => {
    test('the tool says drafts are not set up, and nothing is written', async () => {
      expect(await exists()).toBe(false);
      for (const args of [EMAIL, SMS]) {
        const r = await call(me(), args);
        expect([r.isError, textOf(r)]).toEqual([true, T.NOT_SET_UP]);
      }
      expect(await exists()).toBe(false);
      expect((await q("SELECT COUNT(*) n FROM mcp_call_log WHERE outcome = 'ok'"))[0].n).toBe(0);
    });
  });

  // ── the migration ──────────────────────────────────────────────────────────
  describe('scripts/mcpDraftsD1Migrate.js', () => {
    test('a database on another default collation → NO-GO, nothing created', async () => {
      await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci');
      try {
        const r = await runOn({ apply: true });
        expect([r.ok, r.created, await exists()]).toEqual([false, false, false]);
        expect(r.out).toMatch(/default collation is utf8mb4_0900_ai_ci, not utf8mb4_general_ci/);
        expect(r.line).toMatch(/^NO-GO — /);
      } finally {
        await q('ALTER DATABASE CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci');
      }
    });

    test('the parent table missing → NO-GO, nothing created', async () => {
      await q('RENAME TABLE mcp_grants TO mcp_grants_aside');
      try {
        const r = await runOn({ apply: true });
        expect([r.ok, r.created, await exists()]).toEqual([false, false, false]);
        expect(r.out).toMatch(/mcp_grants\.id is not there/);
      } finally {
        await q('RENAME TABLE mcp_grants_aside TO mcp_grants');
      }
    });

    test('CHECK writes nothing; --apply creates the table as written; again there is nothing to do', async () => {
      const check = await runOn({});
      expect([check.ok, check.created, await exists()]).toEqual([true, false, false]);
      expect(check.line).toMatch(/^GO — CHECK passed, nothing written\./);

      const applied = await runOn({ apply: true });
      expect([applied.ok, applied.created, await exists()]).toEqual([true, true, true]);
      expect(applied.line).toMatch(/^GO — migration applied\./);
      const c = await pool.getConnection();
      try { expect(await script.draftsState(c)).toEqual({ exists: true, problems: [], d2: false }); } finally { c.release(); }
      // the engine enforces each CHECK it was given
      const checks = await q("SELECT CONSTRAINT_NAME AS n, ENFORCED AS e FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_drafts' AND CONSTRAINT_TYPE = 'CHECK' ORDER BY 1");
      expect(checks.map((x) => `${x.n} ${x.e}`)).toEqual(['ck_mcp_drafts_channel YES', 'ck_mcp_drafts_email_only YES', 'ck_mcp_drafts_one_end YES']);

      for (const opts of [{}, { apply: true }]) {
        const again = await runOn(opts);
        expect([again.ok, again.created]).toEqual([true, false]);
        expect(again.line).toMatch(/^GO — mcp_drafts is in place as expected; nothing to apply\./);
      }
    });

    test('a table with another shape → NO-GO, and it is left as it was', async () => {
      await q('ALTER TABLE mcp_drafts DROP CHECK ck_mcp_drafts_one_end');
      try {
        const r = await runOn({ apply: true });
        expect([r.ok, r.created]).toEqual([false, false]);
        expect(r.line).toMatch(/^NO-GO — mcp_drafts is there with another shape/);
        expect(r.out).toMatch(/ck_mcp_drafts_one_end/);
        expect((await q("SELECT COUNT(*) n FROM information_schema.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_drafts' AND CONSTRAINT_TYPE = 'CHECK'"))[0].n).toBe(2);
      } finally {
        await q('ALTER TABLE mcp_drafts ADD CONSTRAINT ck_mcp_drafts_one_end CHECK (sent_at IS NULL OR discarded_at IS NULL)');
      }
      expect((await runOn({})).ok).toBe(true);
    });

    // The later migration (scripts/mcpDraftsD2Migrate.js: mcp_drafts.send_started_at and send_starts), on the engine, over the table
    // exactly as this script made it. From here on every test below runs on the table WITH the two columns.
    test('the later migration adds its two columns instantly, in one statement; then THIS script still says GO and alters nothing', async () => {
      const D2 = require('../scripts/mcpDraftsD2Migrate');
      const runD2 = async (opts) => { const c = await pool.getConnection(); const out = []; try { const r = await D2.run(c, { ...opts, say: (l) => out.push(String(l)) }); return { ...r, out: out.join('\n') }; } finally { c.release(); } };
      const columns = async () => (await q("SELECT COLUMN_NAME AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'mcp_drafts' ORDER BY ORDINAL_POSITION")).map((r) => r.n);
      await q(`INSERT INTO mcp_drafts (grant_id, user_id, channel, from_id, recipients, body, created_at) VALUES (?, ?, 'sms', ?, '{"to": "2485550123"}', 'kept', UTC_TIMESTAMP())`, [GRANT.dana1, DANA, LINE]);

      // a table of another shape is not altered
      await q('ALTER TABLE mcp_drafts DROP CHECK ck_mcp_drafts_one_end');
      try {
        const no = await runD2({ apply: true });
        expect([no.ok, no.added]).toEqual([false, false]);
        expect(no.line).toMatch(/^NO-GO — mcp_drafts is neither as scripts\/mcpDraftsD1Migrate\.js creates it nor that with send_started_at and send_starts after created_at/);
        expect(await columns()).toEqual(script.COLUMNS.map((c) => c.name));
      } finally {
        await q('ALTER TABLE mcp_drafts ADD CONSTRAINT ck_mcp_drafts_one_end CHECK (sent_at IS NULL OR discarded_at IS NULL)');
      }

      const check = await runD2({});
      expect([check.ok, check.added]).toEqual([true, false]);
      expect(check.line).toMatch(/^GO — CHECK passed, nothing written\./);
      expect(await columns()).toEqual(script.COLUMNS.map((c) => c.name));

      const applied = await runD2({ apply: true });
      expect([applied.ok, applied.added]).toEqual([true, true]);
      expect(applied.line).toMatch(/^GO — migration applied\./);
      expect(await columns()).toEqual(script.COLUMNS_D2.map((c) => c.name));
      // instantly: the table was not rebuilt (one new row version, the engine's own count), and the row it held is as it was
      const [meta] = await q("SELECT TOTAL_ROW_VERSIONS AS v FROM information_schema.INNODB_TABLES WHERE NAME = CONCAT(DATABASE(), '/mcp_drafts')");
      expect(Number(meta.v)).toBe(1);
      expect(await q('SELECT body, send_started_at, send_starts, sent_at, discarded_at FROM mcp_drafts')).toEqual([{ body: 'kept', send_started_at: null, send_starts: 0, sent_at: null, discarded_at: null }]);

      for (const opts of [{}, { apply: true }]) {
        const again = await runD2(opts);
        expect([again.ok, again.added, again.line]).toEqual([true, false, 'GO — the two columns are in place as expected; nothing to apply. Next: land + deploy message drafts D2.']);
      }
      // and the script that made the table: GO, nothing created, nothing altered — in CHECK and in --apply
      for (const opts of [{}, { apply: true }]) {
        const d1 = await runOn(opts);
        expect([d1.ok, d1.created, d1.line]).toEqual([true, false, 'GO — mcp_drafts is in place as expected, with the columns send_started_at and send_starts that scripts/mcpDraftsD2Migrate.js adds; nothing to apply, nothing altered.']);
      }
      expect(await columns()).toEqual(script.COLUMNS_D2.map((c) => c.name));
      // one of the two without the other is a shape NEITHER script knows: both refuse, neither alters
      for (const alone of ['send_started_at', 'send_starts']) {
        await q(`ALTER TABLE mcp_drafts DROP COLUMN ${alone === 'send_started_at' ? 'send_starts' : 'send_started_at'}`);
        const left = await columns();
        const no2 = await runD2({ apply: true });
        const no1 = await runOn({ apply: true });
        expect([alone, no2.ok, no2.added, no1.ok, no1.created]).toEqual([alone, false, false, false, false]);
        expect(no1.line).toBe('NO-GO — mcp_drafts is there with another shape (above); this script never alters a table. Nothing was changed.');
        expect(await columns()).toEqual(left);
        // back to the first shape, and the migration again: the pair, as before
        await q(`ALTER TABLE mcp_drafts DROP COLUMN ${alone}`);
        expect((await runD2({ apply: true })).ok).toBe(true);
        expect(await columns()).toEqual(script.COLUMNS_D2.map((c) => c.name));
      }
      const c = await pool.getConnection();
      try { expect(await script.draftsState(c)).toEqual({ exists: true, problems: [], d2: true }); } finally { c.release(); }
      await q('DELETE FROM mcp_drafts');
    });
  });

  // ── what the engine itself refuses ─────────────────────────────────────────
  describe('the table refuses what no writer should send', () => {
    test('a good row is taken (the control)', async () => {
      expect(await raw()).toBe('ok');
      expect(await raw({ channel: 'sms', subject: null, recipients: '{"to": "2485550123"}' })).toBe('ok');
      expect(await raw({ sent_at: new Date() })).toBe('ok');
      expect(await raw({ discarded_at: new Date() })).toBe('ok');
    });
    test.each([['EMAIL'], ['Sms'], ['sms '], ['fax'], ['']])('channel %j is refused', async (channel) => {
      expect(await raw({ channel, subject: null })).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
      expect(await count()).toBe(0);
    });
    test('sent and discarded together are refused, at INSERT and at UPDATE', async () => {
      expect(await raw({ sent_at: new Date(), discarded_at: new Date() })).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
      expect(await raw({ sent_at: new Date() })).toBe('ok');
      let code = 'ok';
      try { await q('UPDATE mcp_drafts SET discarded_at = UTC_TIMESTAMP()'); } catch (e) { code = e.code; }
      expect(code).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
      expect((await rows()).map((r) => r.discarded_at)).toEqual([null]);
    });
    test('a text with a subject, or with a message it answers, is refused', async () => {
      expect(await raw({ channel: 'sms', subject: 's' })).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
      expect(await raw({ channel: 'sms', subject: null, in_reply_to_message_fk: MSG })).toBe('ER_CHECK_CONSTRAINT_VIOLATED');
      expect(await count()).toBe(0);
    });
    test('a draft of no connection is refused, and a connection that holds drafts cannot be deleted', async () => {
      expect(await raw({ grant_id: 999999 })).toBe('ER_NO_REFERENCED_ROW_2');
      expect(await raw()).toBe('ok');
      let code = 'ok';
      try { await q('DELETE FROM mcp_grants WHERE id = ?', [GRANT.dana1]); } catch (e) { code = e.code; }
      expect(code).toBe('ER_ROW_IS_REFERENCED_2');
      expect(await count()).toBe(1);
    });
  });

  // ── a list where text is expected ──────────────────────────────────────────
  describe('a field of the wrong type never reaches a statement on mcp_drafts', () => {
    const BAD = [
      ['channel a list', { channel: ['email'] }], ['channel a number', { channel: 0 }],
      ['from_id a list', { from_id: [BOX] }], ['from_id text', { from_id: String(BOX) }], ['from_id an object', { from_id: { id: BOX } }],
      ['to text', { to: 'client@example.test' }], ['to a list of lists', { to: [['client@example.test']] }], ['to a list of numbers', { to: [0] }],
      ['cc a list of numbers', { cc: [0] }], ['cc text', { cc: 'x@example.test' }],
      ['subject a list', { subject: [0] }], ['subject a number', { subject: 0 }],
      ['body a list', { body: [0] }], ['body a list of text', { body: ['Dear client'] }], ['body an object', { body: { text: 'x' } }],
      ['in_reply_to_message_fk a list', { in_reply_to_message_fk: [MSG] }], ['in_reply_to_message_fk text', { in_reply_to_message_fk: String(MSG) }],
    ];
    test.each(BAD)('%s → BAD_INPUT, no row', async (_n, over) => {
      const r = await call(me(), { ...EMAIL, ...over });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/^BAD_INPUT: /);
      expect(await count()).toBe(0);
    });
    test('the control: the same call with nothing wrong files one', async () => {
      const r = await call(me(), EMAIL);
      expect(r.isError).toBeFalsy();
      expect(await count()).toBe(1);
    });
    test('the service refuses the same at its own door, on a real connection — and refuses a pool', async () => {
      const good = { userId: DANA, grantId: GRANT.dana1, channel: 'email', fromId: BOX, recipients: { to: ['a@example.test'], cc: [] }, subject: 's', body: 'b', inReplyTo: null };
      for (const over of [{ userId: [DANA] }, { grantId: [GRANT.dana1] }, { channel: ['email'] }, { fromId: [BOX] }, { subject: [0] }, { subject: '' }, { body: [0] }, { body: '' }, { inReplyTo: [MSG] },
        { recipients: { to: [[0]], cc: [] } }, { recipients: { to: 'a@example.test', cc: [] } }, { channel: 'sms', subject: null, recipients: { to: [0] } }]) {
        await expect(onConn((c) => S.fileWithinLimit(c, { ...good, ...over }))).rejects.toThrow(/^mcp_drafts: /);
      }
      await expect(S.fileWithinLimit(pool, good)).rejects.toThrow(/not a pool/);
      expect(await count()).toBe(0);
      expect(await openTransactions()).toBe(0);
      expect((await onConn((c) => S.fileWithinLimit(c, good))).id).toBeGreaterThan(0);
      expect(await openTransactions()).toBe(0);
    });
  });

  // ── the row as stored ──────────────────────────────────────────────────────
  describe('a draft round-trips', () => {
    test('an email: recipients in the send body\'s shape, the body byte for byte, the ends NULL', async () => {
      const body = 'Dear Ms. O\'Neil,\n\n  "Quoted" <b>not html</b> & 50% \\ done — 2 × 3.\n\tTabbed line.\nRegards';
      const r = await call(me(), { ...EMAIL, to: ['Client@Example.TEST', 'second@example.test'], cc: ['copy@example.test'], body });
      expect(r.isError).toBeFalsy();
      const out = dataOf(r);
      const [row] = await rows();
      expect(out).toEqual({ id: row.id, link: `https://app.example.test/?draft=${row.id}`, note: T.FILED_NOTE });
      expect(row).toMatchObject({
        grant_id: GRANT.dana1, user_id: DANA, channel: 'email', from_id: BOX, subject: 'Your hearing', body,
        in_reply_to_message_fk: null, sent_at: null, discarded_at: null, provider_message_id: null,
      });
      expect(row.recipients).toEqual({ to: ['client@example.test', 'second@example.test'], cc: ['copy@example.test'] });
      expect(row.created_at).toBeInstanceOf(Date);
      expect(Math.abs(Date.now() - row.created_at.getTime())).toBeLessThan(60000);   // UTC, as the limit counts it
      const [e] = await q('SELECT OCTET_LENGTH(body) AS n, JSON_TYPE(recipients) AS t, JSON_LENGTH(recipients, \'$.to\') AS tos FROM mcp_drafts');
      expect([e.n, e.t, e.tos]).toEqual([Buffer.byteLength(body, 'utf8'), 'OBJECT', 2]);
    });
    test('a text: one ten-digit number, no subject, no reply target', async () => {
      const r = await call(me(), SMS);
      expect(r.isError).toBeFalsy();
      const [row] = await rows();
      expect(row).toMatchObject({ channel: 'sms', from_id: LINE, subject: null, body: SMS.body, in_reply_to_message_fk: null, sent_at: null, discarded_at: null, provider_message_id: null });
      expect(row.recipients).toEqual({ to: '2485550123' });
    });
    test('the link is on the connection\'s own host', async () => {
      const r = await call(ctxOf(DANA, GRANT.dana2), EMAIL);
      const [row] = await rows();
      expect(dataOf(r).link).toBe(`https://firm-two.example.test/?draft=${row.id}`);
      expect(row.grant_id).toBe(GRANT.dana2);
    });
    test('the call log holds no text, subject or recipient of it', async () => {
      await call(me(), { ...EMAIL, to: ['secret-person@example.test'], subject: 'Zebra subject', body: 'Quokka body' });
      const log = JSON.stringify(await q('SELECT * FROM mcp_call_log'));
      expect(log).toMatch(/draft_message/);
      for (const w of ['secret-person', 'Zebra', 'Quokka']) expect(log).not.toContain(w);
    });
  });

  // ── may the person send from it ────────────────────────────────────────────
  describe('who may file, on the real grant tables', () => {
    const refusedWith = async (c, args, text) => {
      const r = await call(c, args);
      expect([r.isError, textOf(r)]).toEqual([true, text]);
      expect(await count()).toBe(0);
    };
    test('email: no access and no such mailbox are one answer', async () => {
      await refusedWith(me(), { ...EMAIL, from_id: OTHER_BOX }, T.NOT_FOUND.email);
      await refusedWith(me(), { ...EMAIL, from_id: NO_BOX }, T.NOT_FOUND.email);
      await refusedWith(ctxOf(FRED, GRANT.fred), EMAIL, T.NOT_FOUND.email);
    });
    test('email: read without send is refused as such; a box that is switched off cannot send', async () => {
      await refusedWith(me(), { ...EMAIL, from_id: READ_BOX }, T.NO_SEND.email);
      const r = await call(me(), { ...EMAIL, from_id: OFF_BOX });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/^CANNOT_SEND: .* Nothing was filed\.$/);
      expect(await count()).toBe(0);
    });
    test('sms: no access and no such line are one answer; read-only; an inactive line', async () => {
      await refusedWith(me(), { ...SMS, from_id: OTHER_LINE }, T.NOT_FOUND.sms);
      await refusedWith(me(), { ...SMS, from_id: NO_LINE }, T.NOT_FOUND.sms);
      await refusedWith(ctxOf(FRED, GRANT.fred), SMS, T.NOT_FOUND.sms);
      await refusedWith(me(), { ...SMS, from_id: READ_LINE }, T.NO_SEND.sms);
      await refusedWith(me(), { ...SMS, from_id: OFF_LINE }, T.LINE_INACTIVE);
    });
    // The ordinary check gives a superuser nothing inside a connection (lib/mcpGrantContext.js); the path that
    // opens for one is services/mcpDrafts.js superuserSender, on the grant's own users row.
    test('a superuser with no grant row files from a mailbox and a line that can send', async () => {
      const root = ctxOf(ROOT, GRANT.root);
      expect((await q('SELECT COUNT(*) n FROM channel_grants WHERE user = ?', [ROOT]))[0].n).toBe(0);
      expect((await call(root, EMAIL)).isError).toBeFalsy();
      expect((await call(root, { ...EMAIL, from_id: OTHER_BOX })).isError).toBeFalsy();
      expect((await call(root, SMS)).isError).toBeFalsy();
      expect((await rows()).map((r) => [r.user_id, r.grant_id, r.channel, r.from_id])).toEqual([[ROOT, GRANT.root, 'email', BOX], [ROOT, GRANT.root, 'email', OTHER_BOX], [ROOT, GRANT.root, 'sms', LINE]]);
    });
    test('a superuser: no such mailbox or line, and one that cannot send, are still refused', async () => {
      const root = ctxOf(ROOT, GRANT.root);
      await refusedWith(root, { ...EMAIL, from_id: NO_BOX }, T.NOT_FOUND.email);
      await refusedWith(root, { ...SMS, from_id: NO_LINE }, T.NOT_FOUND.sms);
      await refusedWith(root, { ...SMS, from_id: OFF_LINE }, T.LINE_INACTIVE);
      const send = require('../services/mailbox/mailboxSendService');
      await refusedWith(root, { ...EMAIL, from_id: OFF_BOX }, `CANNOT_SEND: ${send.REASON_TEXT.inactive} Nothing was filed.`);
      await refusedWith(root, { ...EMAIL, from_id: NOCRED_BOX }, `CANNOT_SEND: ${send.REASON_TEXT.no_send_credential} Nothing was filed.`);
      await refusedWith(root, { ...EMAIL, from_id: LOSTCRED_BOX }, `CANNOT_SEND: ${send.REASON_TEXT.credential_missing} Nothing was filed.`);
      await refusedWith(root, { ...EMAIL, from_id: BULK_BOX }, `CANNOT_SEND: ${send.REASON_TEXT.bulk_transport} Nothing was filed.`);
    });
    test('the path judges a mailbox exactly as the send route judges it for a signed-in superuser', async () => {
      const send = require('../services/mailbox/mailboxSendService');
      for (const id of [BOX, READ_BOX, OTHER_BOX, OFF_BOX, NOCRED_BOX, LOSTCRED_BOX, BULK_BOX, NO_BOX]) {
        // outside a connection's request: the bypass itself
        let route;
        try { await send.resolveIdentity(pool, ROOT, id); route = { ok: true }; } catch (e) { route = e.status === 404 ? { missing: true } : { reason: e.code }; }
        expect([id, await S.superuserSender(pool, { grantId: GRANT.root, userId: ROOT, channel: 'email', fromId: id })]).toEqual([id, route]);
      }
    });
    test('the path does not open for anyone who is not an enabled person holding su', async () => {
      // Dana and Fred are staff; neither gains anything
      await refusedWith(me(), { ...EMAIL, from_id: OTHER_BOX }, T.NOT_FOUND.email);
      await refusedWith(me(), { ...EMAIL, from_id: READ_BOX }, T.NO_SEND.email);
      await refusedWith(ctxOf(FRED, GRANT.fred), SMS, T.NOT_FOUND.sms);
      expect(await S.superuserSender(pool, { grantId: GRANT.dana1, userId: DANA, channel: 'email', fromId: BOX })).toBe(null);
      // every other role, on the engine's own SET value
      await q("UPDATE users SET roles = 'it,admin,staff,attorney' WHERE user = ?", [FRED]);
      try {
        expect(await S.superuserSender(pool, { grantId: GRANT.fred, userId: FRED, channel: 'email', fromId: BOX })).toBe(null);
      } finally { await q("UPDATE users SET roles = 'staff' WHERE user = ?", [FRED]); }
      // a superuser's id with another person's connection, and the other way round
      expect(await S.superuserSender(pool, { grantId: GRANT.dana1, userId: ROOT, channel: 'email', fromId: BOX })).toBe(null);
      expect(await S.superuserSender(pool, { grantId: GRANT.root, userId: DANA, channel: 'email', fromId: BOX })).toBe(null);
      // a superuser who has been switched off (the gate ends such a connection first; the path is shut by itself)
      await q("UPDATE users SET user_auth = 'disabled' WHERE user = ?", [ROOT]);
      try {
        expect(await S.superuserSender(pool, { grantId: GRANT.root, userId: ROOT, channel: 'email', fromId: BOX })).toBe(null);
        await refusedWith(ctxOf(ROOT, GRANT.root), EMAIL, T.NOT_FOUND.email);
        await refusedWith(ctxOf(ROOT, GRANT.root), SMS, T.NOT_FOUND.sms);
      } finally { await q("UPDATE users SET user_auth = 'authorized' WHERE user = ?", [ROOT]); }
      // an AI user whose row holds the role
      await q("UPDATE users SET roles = 'su,staff' WHERE user = ?", [ROBOT]);
      try {
        expect(await S.superuserSender(pool, { grantId: GRANT.robot, userId: ROBOT, channel: 'email', fromId: BOX })).toBe(null);
        await refusedWith(ctxOf(ROBOT, GRANT.robot, 1), EMAIL, T.NOT_FOR_AI);
      } finally { await q("UPDATE users SET roles = 'staff' WHERE user = ?", [ROBOT]); }
      expect(await S.superuserSender(pool, { grantId: GRANT.root, userId: ROOT, channel: 'email', fromId: BOX })).toEqual({ ok: true });   // the control
    });
    test('a list or an odd value for an id never reaches the engine (which would read [0] as 0)', async () => {
      const good = { grantId: GRANT.root, userId: ROOT, channel: 'email', fromId: BOX };
      const spy = jest.spyOn(pool, 'query');
      try {
        for (const over of [{ grantId: [GRANT.root] }, { userId: [ROOT] }, { fromId: [BOX] }, { fromId: String(BOX) }, { userId: String(ROOT) }, { grantId: { id: 1 } }, { channel: ['email'] }, { channel: 'EMAIL' }]) {
          expect([over, await S.superuserSender(pool, { ...good, ...over })]).toEqual([over, null]);
        }
        expect(spy).not.toHaveBeenCalled();
      } finally { spy.mockRestore(); }
    });
    test('a superuser\'s reply still needs a message they can read as the connection reads', async () => {
      const root = ctxOf(ROOT, GRANT.root);
      await refusedWith(root, { ...EMAIL, in_reply_to_message_fk: MSG }, T.NOT_FOUND_REPLY);
    });
    test('an AI user\'s connection files nothing — by the request\'s kind, and by the users row when the request carried none', async () => {
      await q("INSERT INTO channel_grants (user, channel_type, channel_id, can_read, can_send, can_manage, granted_by) VALUES (12, 'mailbox', ?, 1, 1, 0, 6)", [BOX]);
      try {
        await refusedWith(ctxOf(ROBOT, GRANT.robot, 2), EMAIL, T.NOT_FOR_AI);
        await refusedWith(ctxOf(ROBOT, GRANT.robot, 1), EMAIL, T.NOT_FOR_AI);       // a claim of 'person' the row does not bear out
        await refusedWith(ctxOf(DANA, GRANT.fred), EMAIL, T.NOT_FOR_AI);           // a connection that is not this person's
      } finally {
        await q('DELETE FROM channel_grants WHERE user = 12');
      }
    });
  });

  // ── a reply ────────────────────────────────────────────────────────────────
  describe('an email that answers a stored message', () => {
    test('a message the person can read: stored, with the subject the send route would write', async () => {
      const { subject, ...noSubject } = EMAIL;
      expect((await call(me(), { ...noSubject, in_reply_to_message_fk: MSG })).isError).toBeFalsy();
      expect((await call(me(), { ...EMAIL, in_reply_to_message_fk: MSG })).isError).toBeFalsy();
      expect((await rows()).map((r) => [r.in_reply_to_message_fk, r.subject])).toEqual([[MSG, 'Re: Your hearing date'], [MSG, subject]]);
    });
    test('a parent subject with a direction override and a zero-width space: filed, and the stored subject holds neither', async () => {
      await q('UPDATE mail_messages SET subject = ? WHERE id = ?', ['Invoice \u202Efdp.exe\u200B due', MSG]);
      try {
        const { subject, ...noSubject } = EMAIL;   // eslint-disable-line no-unused-vars
        expect((await call(me(), { ...noSubject, in_reply_to_message_fk: MSG })).isError).toBeFalsy();
        const [row] = await q('SELECT subject, HEX(subject) AS h FROM mcp_drafts');
        expect(row.subject).toBe('Re: Invoice fdp.exe due');
        expect(/E280AE|E2808B/.test(row.h)).toBe(false);                  // the bytes of U+202E and U+200B
      } finally {
        await q("UPDATE mail_messages SET subject = 'Your hearing date' WHERE id = ?", [MSG]);
      }
    });
    test('a message they cannot read and one that does not exist are one answer, and nothing is filed', async () => {
      for (const id of [OTHER_MSG, NO_MSG]) {
        const r = await call(me(), { ...EMAIL, in_reply_to_message_fk: id });
        expect([r.isError, textOf(r)]).toEqual([true, T.NOT_FOUND_REPLY]);
      }
      expect(await count()).toBe(0);
    });
  });

  // ── the limit ──────────────────────────────────────────────────────────────
  describe('20 an hour per connection, counted in the table', () => {
    test('the 20th is filed, the 21st refused; whatever became of the earlier ones', async () => {
      await filed(DANA, GRANT.dana1, 10); await filed(DANA, GRANT.dana1, 5, 1, 'sent'); await filed(DANA, GRANT.dana1, 4, 59, 'discarded');
      expect((await call(me(), EMAIL)).isError).toBeFalsy();
      const r = await call(me(), EMAIL);
      expect([r.isError, textOf(r)]).toEqual([true, RATE]);
      expect(await count()).toBe(20);
    });
    test('rows older than an hour do not count', async () => {
      await filed(DANA, GRANT.dana1, 25, 61);
      expect((await call(me(), SMS)).isError).toBeFalsy();
      expect(await count()).toBe(26);
    });
    test('it is the connection\'s limit: another connection of the same person, and another person, file on', async () => {
      await filed(DANA, GRANT.dana1, 20);
      expect(textOf(await call(me(), EMAIL))).toBe(RATE);
      expect((await call(ctxOf(DANA, GRANT.dana2), EMAIL)).isError).toBeFalsy();
      expect(await count()).toBe(21);
    });
    test('two calls at once at 19 → exactly one is filed', async () => {
      for (let round = 0; round < 3; round++) {
        await q('DELETE FROM mcp_drafts');
        await filed(DANA, GRANT.dana1, 19);
        const out = await Promise.all([call(me(), EMAIL), call(me(), SMS)]);
        expect(out.map((r) => (r.isError ? textOf(r) : 'filed')).sort()).toEqual([RATE, 'filed'].sort());
        expect(await count()).toBe(20);
      }
    });
    test('five at once at 18 → exactly two are filed', async () => {
      await filed(DANA, GRANT.dana1, 18);
      const out = await Promise.all(Array.from({ length: 5 }, () => call(me(), EMAIL)));
      expect(out.filter((r) => !r.isError).length).toBe(2);
      expect(out.filter((r) => r.isError).map(textOf)).toEqual([RATE, RATE, RATE]);
      expect(await count()).toBe(20);
    });
    test('no lock is left held, and no transaction open', async () => {
      await call(me(), EMAIL);
      expect(await lockFree(DANA)).toBe(1);
      expect(await openTransactions()).toBe(0);
      // the control: the same question sees a lock that IS held, and a filing then answers BUSY
      const c = await pool.getConnection();
      try {
        await c.query('SELECT GET_LOCK(?, 0)', [lockOf(DANA)]);
        expect(await lockFree(DANA)).toBe(0);
        const r = await call(me(), EMAIL);
        expect([r.isError, textOf(r)]).toEqual([true, T.BUSY]);
        // and the control for the other question: a transaction that IS open is seen
        await c.beginTransaction();
        await c.query('SELECT COUNT(*) FROM mcp_drafts');
        expect(await openTransactions(1)).toBe(1);
        await c.rollback();
      } finally {
        await c.query('SELECT RELEASE_LOCK(?)', [lockOf(DANA)]);
        c.release();
      }
      expect(await count()).toBe(1);
      expect(await openTransactions()).toBe(0);
    });
    test('an INSERT the engine refuses: one fixed sentence, nothing stored, no transaction left open, no lock held, and the next call files', async () => {
      await q("CREATE TRIGGER mcp_drafts_refuse BEFORE INSERT ON mcp_drafts FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'refused by the test'");
      try {
        for (let k = 0; k < 12; k++) {                       // more calls than the pool has connections: none is left wedged
          const r = await call(me(), k % 2 ? EMAIL : SMS);
          expect([r.isError, textOf(r)]).toEqual([true, `TOOL_FAILED: ${T.FILE_FAILED}`]);
        }
        expect([await count(), await openTransactions(), await lockFree(DANA)]).toEqual([0, 0, 1]);
      } finally {
        await q('DROP TRIGGER IF EXISTS mcp_drafts_refuse');
      }
      expect((await call(me(), EMAIL)).isError).toBeFalsy();
      expect([await count(), await openTransactions(), await lockFree(DANA)]).toEqual([1, 0, 1]);
    });
    test('a refusal at a limit leaves no transaction open and no lock held', async () => {
      await filed(DANA, GRANT.dana1, 20);
      expect(textOf(await call(me(), EMAIL))).toBe(RATE);
      expect([await openTransactions(), await lockFree(DANA)]).toEqual([0, 1]);
    });
    test('one connection per filing: as many calls at once as the pool holds connections, each for another person, all answer', async () => {
      // A pool of TWO, and four filings at once for three people. With the lock on one connection and the transaction on a
      // second, two calls would each hold one and wait for the other's for ever; here every call needs exactly one.
      const small = mysql.createPool({ ...TWIN.config, connectionLimit: 2, timezone: 'Z' });
      small.on('connection', (c) => c.query(`SET SESSION sql_mode = '${LIVE_MODE}', time_zone = '+00:00', innodb_lock_wait_timeout = 10`));
      await q("INSERT INTO channel_grants (user, channel_type, channel_id, can_read, can_send, can_manage, granted_by) VALUES (9, 'mailbox', ?, 1, 1, 0, 6)", [BOX]);
      try {
        // the service's part alone, so that nothing but the lock and the transaction asks the small pool for a connection
        const A = require('../services/mcp/actTools');
        const dbLock = require('../lib/dbLock');
        const one = async (userId, grantId) => {
          const conn = await A.lockFor({ db: small }, S.lockName(userId));
          try { return await S.fileWithinLimit(conn, { userId, grantId, channel: 'sms', fromId: LINE, recipients: { to: '2485550123' }, subject: null, body: 'x', inReplyTo: null }); }
          finally { await dbLock.releaseName(conn, S.lockName(userId)); conn.release(); }
        };
        let acquired = 0;
        const real = small.getConnection.bind(small);
        small.getConnection = async () => { acquired += 1; return real(); };
        const out = await bounded(Promise.all([one(DANA, GRANT.dana1), one(FRED, GRANT.fred), one(ROOT, GRANT.root), one(FRED, GRANT.fred)].map((p) => p.catch((e) => ({ threw: e.message })))), 15000, 'four filings on a pool of two');
        expect(out.filter((o) => o && o.id > 0).length + out.filter((o) => o === null || (o && o.threw)).length).toBe(4);
        expect(out.filter((o) => o && o.id > 0).length).toBeGreaterThanOrEqual(3);     // the fourth is Fred's second: filed, or his lock was busy
        expect(await openTransactions()).toBe(0);
        // and the whole tool on the small pool, one call after another: one connection asked for by the filing itself
        acquired = 0;
        const c = { ...me(), db: small };
        const lockSpy = jest.spyOn(A, 'lockFor');
        expect((await call(c, EMAIL)).isError).toBeFalsy();
        expect(lockSpy).toHaveBeenCalledTimes(1);
        expect(acquired).toBe(1);                                 // the lock's; every other statement of the call went through small.query
        lockSpy.mockRestore();
      } finally {
        await q('DELETE FROM channel_grants WHERE user = 9');
        await bounded(small.end(), 5000, 'closing the small pool').catch(() => {});
      }
    });
  });

  // ── the person's cap on drafts held ────────────────────────────────────────
  describe('50 drafts waiting per person, counted in the table', () => {
    test('at 49 waiting the 50th is filed; at 50 it is refused — sent and discarded ones do not count, nor another person\'s', async () => {
      await filed(DANA, GRANT.dana1, 49, 120);
      await filed(DANA, GRANT.dana1, 30, 120, 'sent'); await filed(DANA, GRANT.dana2, 30, 120, 'discarded'); await filed(FRED, GRANT.fred, 60, 120);
      expect((await call(me(), EMAIL)).isError).toBeFalsy();
      const r = await call(me(), SMS);
      expect([r.isError, textOf(r)]).toEqual([true, HELD]);
      expect((await q('SELECT COUNT(*) n FROM mcp_drafts WHERE user_id = ? AND sent_at IS NULL AND discarded_at IS NULL', [DANA]))[0].n).toBe(50);
      expect([await openTransactions(), await lockFree(DANA)]).toEqual([0, 1]);
    });
    test('it is the person\'s cap: waiting drafts of their other connection count, and that connection is refused too', async () => {
      await filed(DANA, GRANT.dana2, 50, 120);
      expect(textOf(await call(me(), EMAIL))).toBe(HELD);
      expect(textOf(await call(ctxOf(DANA, GRANT.dana2), EMAIL))).toBe(HELD);
      await q('UPDATE mcp_drafts SET discarded_at = UTC_TIMESTAMP() LIMIT 1');
      expect((await call(me(), EMAIL)).isError).toBeFalsy();          // one discarded: room for one
      expect(textOf(await call(me(), EMAIL))).toBe(HELD);
    });
    test('two connections of one person at once at 49 → exactly one is filed (the lock is the person\'s)', async () => {
      for (let round = 0; round < 3; round++) {
        await q('DELETE FROM mcp_drafts');
        await filed(DANA, GRANT.dana1, 49, 120);
        const out = await Promise.all([call(me(), EMAIL), call(ctxOf(DANA, GRANT.dana2), SMS)]);
        expect(out.map((x) => (x.isError ? textOf(x) : 'filed')).sort()).toEqual([HELD, 'filed'].sort());
        expect((await q('SELECT COUNT(*) n FROM mcp_drafts WHERE user_id = ? AND sent_at IS NULL AND discarded_at IS NULL', [DANA]))[0].n).toBe(50);
      }
    });
    test('over both: the hourly limit is the answer', async () => {
      await filed(DANA, GRANT.dana1, 50, 1);
      expect(textOf(await call(me(), EMAIL))).toBe(RATE);
    });
  });

  // ── the setting ────────────────────────────────────────────────────────────
  describe('the setting gate, on the engine\'s own value', () => {
    test.each([[undefined], ['0'], ['true'], [' 1'], ['']])('value %j → not listed, a call is refused, nothing filed', async (v) => {
      await setting(v);
      const c = me();
      expect(G.definitionsFor(c.auth, await G.readyFor(c)).map((t) => t.name)).not.toContain('draft_message');
      const r = await call(c, EMAIL);
      expect([r.isError, textOf(r)]).toEqual([true, T.NOT_ENABLED]);
      expect(await count()).toBe(0);
    });
    test('exactly \'1\' → listed', async () => {
      const c = me();
      expect(G.definitionsFor(c.auth, await G.readyFor(c)).map((t) => t.name)).toContain('draft_message');
    });
  });
});
