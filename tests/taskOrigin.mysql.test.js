// tests/taskOrigin.mysql.test.js
//
/**
 * Migadu-native T1 on a real MySQL 8.4: what a task was made from.
 *   - scripts/taskOriginColumns.js: CHECK writes nothing; --apply; a rerun; each
 *     half state; a column, comment or index of another shape is a NO-GO (exit 1)
 *     and is not altered; a table held by a transaction; a change made meanwhile; the stored rows, the other columns and both triggers stay;
 *     through its command line, as scripts/tenants.js runs it;
 *   - over HTTP: a task made from an email and from a conversation, read back by
 *     another person; every copy of an email; a task linked before the origin
 *     existed; deleted ones left out; a pruned message; who is refused;
 *   - before the migration: mail and texts read as they did, a task with no
 *     origin is created, one with an origin is refused and not half written;
 *   - the plans: each lookup goes through its index.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — THE ENGINE HALF IS SKIPPED OTHERWISE ───────
 * tests/helpers/twinUrl.js judges the URL. The suite builds the tables it
 * touches from ref/database.sql and DROPS them first: give it a database of its
 * own, never one a suite that loads the whole dump uses.
 *
 *   mysql -uroot -e "CREATE DATABASE t1_origin_test CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci"
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/t1_origin_test npx jest --runInBand tests/taskOrigin.mysql.test.js
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'task-origin-test-secret';
process.env.EMAIL_DOMAINS = 'firm.test';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { checkTwinUrl } = require('./helpers/twinUrl');
const { schemaFor } = require('./helpers/commsArchiveSchema');
const mig = require('../scripts/taskOriginColumns');
const migrating = require('../services/platform/migrateTenants');

const ROOT = path.join(__dirname, '..');
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[taskOrigin.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the gated half is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['users', 'mailboxes', 'channel_grants', 'mail_messages', 'mail_read_state', 'inbox_views', 'log', 'cases', 'case_relate', 'mail_sends', 'mail_image_senders',
  'email_ingest_executions', 'email_ingest_sources', 'email_log', 'app_settings', 'contacts', 'contact_emails', 'contact_phones', 'phone_lines', 'phone_event_log', 'phone_read_state',
  'comms_media', 'comms_transcripts', 'tasks', 'events', 'appts', 'scheduled_jobs', 'job_results'];

// twin: db-free — runs with no URL; it builds no connection
describe('the migration script, without a database', () => {
  test('it can be run on every tenant: schema and port from the environment, an --apply mode, no app module', () => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts', 'taskOriginColumns.js'), 'utf8');
    expect([migrating.takesSchemaFromEnv(src), migrating.readsPortFromEnv(src), migrating.hasApplyMode(src), migrating.usesAppModules(src)]).toEqual([true, true, true, false]);
  });
  test('ref/migrations holds exactly its two statements; the comments fit', () => {
    const sql = fs.readFileSync(path.join(ROOT, 'ref', 'migrations', '2026-12-30_task_origin.sql'), 'utf8');
    expect(sql.slice(sql.indexOf('ALTER TABLE'))).toBe(`${mig.addColumnsSql()};\n\n${mig.ADD_INDEX_SQL};\n`);
    for (const c of mig.COLUMNS) expect(c.comment.length).toBeLessThanOrEqual(1024);
  });
});

maybe('a task\'s origin on real MySQL', () => {
  jest.setTimeout(90_000);
  const mysql = require('mysql2/promise');
  const express = require('express');
  const jwt = require('jsonwebtoken');

  let pool; let conn; let server; let base;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const SS = 1; const READER = 5; const NOBODY = 9;
  const L1 = '2485550101'; const L2 = '2485550102'; const X = '3135550111'; const Y = '3135550112';
  const quiet = (apply) => mig.run(conn, { apply, say: () => {} });
  const define = async () => (await q('SHOW CREATE TABLE tasks'))[0]['Create Table'].replace(/ AUTO_INCREMENT=\d+/, '').replace(/,$/gm, '');
  const triggers = () => q("SELECT TRIGGER_NAME AS n, ACTION_STATEMENT AS b FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE = 'tasks' ORDER BY 1");
  /** The table as it was before the migration, whatever the dump holds. */
  async function before() {
    const def = await define();
    if (def.includes(mig.INDEX)) await q(`ALTER TABLE tasks DROP INDEX ${mig.INDEX}`);
    for (const c of mig.COLUMNS) if (def.includes(`\`${c.name}\` `)) await q(`ALTER TABLE tasks DROP COLUMN ${c.name}`);
  }

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 6 });
    pool.pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    const { creates, alters } = schemaFor(TABLES);
    expect(creates.length).toBe(TABLES.length);
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    for (const s of [...creates, ...alters]) await conn.query(s);
    const dump = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8');
    const trg = [...dump.matchAll(/^(CREATE TRIGGER `\w+` BEFORE \w+ ON `tasks` [\s\S]*?^END)$/gm)].map((m) => m[1]);
    expect(trg).toHaveLength(2);
    for (const s of trg) await conn.query(s);
    await before();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = pool; next(); });
    for (const r of ['api.tasks', 'api.mail', 'api.phoneComms']) app.use(require(`../routes/${r}`));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (conn) await conn.end();
    if (pool) await pool.end();
  });

  beforeEach(async () => {
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of ['users', 'mailboxes', 'channel_grants', 'mail_messages', 'phone_lines', 'phone_event_log', 'tasks', 'log', 'scheduled_jobs']) await conn.query(`DELETE FROM ${t}`);
    for (const [id, n] of [[1, L1], [2, L2]]) await conn.query("INSERT INTO phone_lines (id, phone_number, provider, display_name, active, credential_id) VALUES (?, ?, 'quo', ?, 1, 1)", [id, n, `Line ${id}`]);
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
    for (const [id, initials, roles] of [[SS, 'SS', 'staff,attorney'], [READER, 'RR', 'staff'], [NOBODY, 'NN', 'staff']]) {
      await q(`INSERT INTO users (user, username, user_type, user_name, user_fname, user_lname, user_initials, user_auth, ringcentral, roles)
               VALUES (?, ?, 1, ?, 'f', 'l', ?, 'authorized', 0, ?)`, [id, `u${id}`, `User ${id}`, initials, roles]);
    }
    await q(`INSERT INTO mailboxes (id, address, domain, imap_host, imap_user, ingest_folders) VALUES
      (1, 'billing@firm.test', 'firm.test', 'h', 'u', '{"INBOX":{"emit_to_rules":true}}'), (2, 'intake@firm.test', 'firm.test', 'h', 'u', '{"INBOX":{"emit_to_rules":true}}')`);
    await q("INSERT INTO channel_grants (user, channel_type, channel_id, can_read, can_send, can_manage, granted_by) VALUES (?, 'mailbox', 1, 1, 0, 0, 6), (?, 'phone_line', 1, 1, 0, 0, 6)", [READER, READER]);
    // 101 and 102 one conversation; 201 the copy of 102 in the other box (another letter case); 103 with no Message-ID
    for (const [id, mb, mid, key] of [[101, 1, 'root@x.test', 'root@x.test'], [102, 1, 'reply@x.test', 'root@x.test'], [103, 1, null, 'm103@x.test'], [201, 2, 'Reply@x.test', 'root@x.test'], [202, 2, 'm202@x.test', 'm202@x.test']]) {
      await q(`INSERT INTO mail_messages (id, mailbox_id, folder, uid, message_id, thread_key, from_addr, to_addrs, subject, date, snippet, body_text, attachments, ingested_at)
               VALUES (?, ?, 'INBOX', ?, ?, ?, 'C <client@outside.test>', 'billing@firm.test', 's', ?, 's', 'b', '[]', '2026-10-02 00:00:00')`, [id, mb, id, mid, key, new Date(Date.UTC(2026, 9, 1, 12, id % 60))]);
    }
    for (const [id, line, party] of [[1, L1, X], [2, L2, X], [3, L1, Y], [4, L1, X]]) {
      await q(`INSERT INTO phone_event_log (id, provider, provider_ref, event_type, direction, from_number, to_number, other_party, body, suppressed, raw_extra, processed_at)
               VALUES (?, 'quo', ?, 'sms', 'incoming', ?, ?, ?, 'x', 0, NULL, ?)`, [id, `r${id}`, party, line, party, new Date(Date.UTC(2026, 10, 1, 0, id))]);
    }
  });
  afterEach(() => jest.restoreAllMocks());

  const http = async (method, url, user, body) => {
    const t = jwt.sign({ sub: String(user), username: `u${user}`, user_auth: 'authorized', roles: [], aud: 'staff' }, process.env.JWT_SECRET);
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  };
  const create = (user, over) => http('POST', '/api/tasks', user, { to: READER, title: 'Made', source: 'comms', send_assignment_email: false, ...over });
  const inThread = async (user) => Object.fromEntries((await http('GET', '/api/mail/threads/root%40x.test', user)).json.messages.map((m) => [m.id, m.tasks && m.tasks.map((t) => t.id)]));
  const inList = async (user) => Object.fromEntries((await http('GET', '/api/mail/messages', user)).json.messages.map((m) => [m.id, m.task_counts]));

  describe('before the migration', () => {
    beforeEach(before);

    test('the code first: mail and texts read as they did; a task with an origin is refused whole, one without is made', async () => {
      expect(await inThread(READER)).toEqual({ 101: undefined, 102: undefined });
      expect(await inList(READER)).toEqual({ 101: undefined, 102: undefined, 103: undefined });
      const phone = await http('GET', `/api/phone-lines/1/conversations/${X}`, READER);
      expect([phone.status, phone.json.messages.length, phone.json.tasks]).toEqual([200, 2, undefined]);
      expect((await create(READER, { origin_type: 'email', origin_id: 101 })).status).toBe(500);
      expect(await q('SELECT COUNT(*) AS n FROM tasks')).toEqual([{ n: 0 }]);
      expect((await create(READER, {})).status).toBe(200);
      expect((await http('GET', '/api/tasks?status=All', READER)).json.data).toHaveLength(1);
    });

    test('CHECK writes nothing; --apply adds the three; a rerun does nothing; rows, other columns and triggers stay', async () => {
      await q("INSERT INTO tasks (task_status, task_from, task_to, task_link, task_link_type, task_link_id, task_title, task_desc) VALUES ('Pending', 1, 5, '101', 'email', '101', 'Old', '')");
      const rows = await q('SELECT * FROM tasks');
      const def = await define();
      const trg = await triggers();
      expect(await quiet(false)).toEqual({ ok: true, changed: [] });
      expect(await define()).toBe(def);
      expect(await quiet(true)).toEqual({ ok: true, changed: ['task_origin_type', 'task_origin_id', mig.INDEX] });
      const after = await define();
      const added = after.split('\n').filter((l) => !def.split('\n').includes(l)).join('\n');
      expect(added).toContain('`task_origin_type` varchar(10)');
      expect(added).toContain('`task_origin_id` bigint unsigned DEFAULT NULL');
      expect(added).toContain('KEY `idx_tasks_origin` (`task_origin_type`,`task_origin_id`)');
      expect(def.split('\n').filter((l) => !after.split('\n').includes(l))).toEqual([]);
      expect(await q('SELECT * FROM tasks')).toEqual(rows.map((r) => ({ ...r, task_origin_type: null, task_origin_id: null })));
      expect(await triggers()).toEqual(trg);
      expect(trg).toHaveLength(2);
      await q("UPDATE tasks SET task_due = '1000-01-01'");
      expect(await q('SELECT task_due FROM tasks')).toEqual([{ task_due: null }]);          // the update trigger still runs
      expect(await quiet(true)).toEqual({ ok: true, changed: [] });
      expect(await define()).toBe(after);
    });

    test('each half state resumes to the same table', async () => {
      await quiet(true);
      const want = await define();
      await q(`ALTER TABLE tasks DROP INDEX ${mig.INDEX}`);
      expect((await quiet(true)).changed).toEqual([mig.INDEX]);
      expect(await define()).toBe(want);
      await before();
      await q(mig.addColumnsSql([mig.COLUMNS[0]]));
      expect((await quiet(true)).changed).toEqual(['task_origin_id', mig.INDEX]);
      expect(await define()).toBe(want);
    });

    test.each([
      ['a column of another type', 'ALTER TABLE tasks ADD COLUMN task_origin_type varchar(20) NULL', /task_origin_type is varchar\(20\)/],
      ['a column with another comment', "ALTER TABLE tasks ADD COLUMN task_origin_id bigint unsigned NULL COMMENT 'mine'", /task_origin_id has another comment/],
      ['an index of that name on something else', 'ALTER TABLE tasks ADD INDEX idx_tasks_origin (task_to)', /index idx_tasks_origin is/],
      ['a unique index of that name', 'ALTER TABLE tasks ADD UNIQUE INDEX idx_tasks_origin (task_id)', /index idx_tasks_origin is/],
    ])('%s: NO-GO, and nothing is altered', async (_name, sql, message) => {
      await q(sql);
      const def = await define();
      await expect(quiet(true)).rejects.toThrow(message);
      expect(await define()).toBe(def);
    });

    /** The script as an operator runs it → [exit code, last line, all of it]. A run past 25 s is killed: exit null. */
    const run = (...args) => {
      const c = TWIN.config;
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'taskOriginColumns.js'), ...args], {
        encoding: 'utf8', timeout: 25_000,
        env: { PATH: process.env.PATH, host: c.host, port: String(c.port), user: c.user, password: c.password || '', database: c.database, DEV_SQL_PROXY_INSTANCE: '' },
      });
      return [r.status, r.stdout.trim().split('\n').pop(), r.stdout];
    };
    const cli = (...args) => run(...args).slice(0, 2);

    test('its command line on a column of another type: NO-GO and exit 1, for CHECK and --apply', async () => {
      await q('ALTER TABLE tasks ADD COLUMN task_origin_type varchar(20) NULL');
      const def = await define();
      for (const args of [[], ['--apply']]) expect([args, cli(...args)]).toEqual([args, [1, expect.stringMatching(/^NO-GO — stopped/)]]);
      expect(await define()).toBe(def);
    });

    test('a transaction that holds the table: --apply gives up in seconds, NO-GO and exit 1, nothing changed', async () => {
      const def = await define();
      const holder = await pool.getConnection();
      try {
        await holder.beginTransaction();
        await holder.query('SELECT COUNT(*) FROM tasks');                 // its metadata lock lasts as long as the transaction
        const [status, last, out] = run('--apply');
        expect([status, last]).toEqual([1, expect.stringMatching(/^NO-GO — stopped/)]);
        expect(out).toContain('Lock wait timeout exceeded');
      } finally { await holder.rollback(); holder.release(); }
      expect(await define()).toBe(def);
    });

    /** The script's connection; `meanwhile` runs on another one right after its index ALTER, before it checks the end state. */
    const interrupted = (meanwhile) => ({
      query: async (sql, p) => { const r = await conn.query(sql, p); if (sql === mig.ADD_INDEX_SQL) await q(meanwhile); return r; },
    });
    test('the end state is read again: an index gone since, or another column changed since, is a NO-GO', async () => {
      await expect(mig.run(interrupted(`ALTER TABLE tasks DROP INDEX ${mig.INDEX}`), { apply: true, say: () => {} })).rejects.toThrow(`still absent: ${mig.INDEX}`);
      await before();
      try {
        await expect(mig.run(interrupted("ALTER TABLE tasks ALTER COLUMN task_source SET DEFAULT 'x'"), { apply: true, say: () => {} })).rejects.toThrow('something else on tasks changed');
      } finally { await q('ALTER TABLE tasks ALTER COLUMN task_source SET DEFAULT NULL'); }
    });

    test('its command line: CHECK, --apply, a refused argument; one last line each', async () => {
      const def = await define();
      expect(cli()).toEqual([0, expect.stringMatching(/^GO — CHECK passed, nothing written/)]);
      expect(cli('--force')).toEqual([1, expect.stringMatching(/^NO-GO/)]);
      expect(await define()).toBe(def);
      expect(cli('--apply')).toEqual([0, expect.stringMatching(/^GO — the columns, their comments and the index are in place/)]);
      expect(await define()).not.toBe(def);
      expect(cli()).toEqual([0, expect.stringMatching(/nothing to do/)]);
    });
  });

  describe('after it', () => {
    beforeAll(() => quiet(true));

    test('made from an email by one person, seen by another: once, with its assignee, status and due day; the case link is its own', async () => {
      const made = await create(READER, { origin_type: 'email', origin_id: '101', link_type: 'case', link_id: 'ABCD2345', due: '2031-01-05', title: 'Call them' });
      expect(made.status).toBe(200);
      const id = made.json.task_id;
      expect(await q('SELECT task_link_type, task_link_id, task_origin_type, task_origin_id FROM tasks')).toEqual([{ task_link_type: 'case', task_link_id: 'ABCD2345', task_origin_type: 'email', task_origin_id: 101 }]);
      const seen = (await http('GET', '/api/mail/threads/root%40x.test', SS)).json.messages;
      expect(seen.find((m) => m.id === 101).tasks).toEqual([{ id, title: 'Call them', to: { id: READER, name: 'User 5' }, status: 'Pending', open: true, due: '2031-01-05' }]);
      expect(await inList(SS)).toMatchObject({ 101: { open: 1, done: 0 }, 103: null });
      // the task's own link changed since: still made from the message
      expect((await http('PATCH', `/api/tasks/${id}`, SS, { task_link_type: 'contact', task_link_id: '7' })).status).toBe(200);
      expect((await inThread(READER))[101]).toEqual([id]);
      expect((await http('PATCH', `/api/tasks/${id}/complete`, SS, {})).status).toBe(200);
      expect(await inList(READER)).toMatchObject({ 101: { open: 0, done: 1 } });
    });

    test('a task LINKED to an email is created, changed, transferred, completed, reopened and deleted: its log rows name the task and no address', async () => {
      const made = await create(READER, { link_type: 'email', link_id: '101' });
      expect([made.status, made.json.message]).toEqual([200, 'Task successfully created']);
      const id = made.json.task_id;
      for (const [url, body] of [['', { task_title: 'Changed' }], ['/transfer', { to: SS }], ['/complete', {}], ['/reopen', {}], ['/delete', {}]]) {
        expect([url, (await http('PATCH', `/api/tasks/${id}${url}`, READER, body)).status]).toEqual([url, 200]);
      }
      const log = await q("SELECT log_link_type AS t, log_link_id AS i, log_data AS d FROM log WHERE log_type = 'task' ORDER BY log_id");
      expect(log.map((l) => [l.t, l.i, Number(JSON.parse(l.d).task_id)])).toEqual(Array.from({ length: 6 }, () => [null, null, id]));
    });

    test('an email link: one task, by the link, by the origin and by both; every copy of the email counts', async () => {
      const both = (await create(READER, { link_type: 'email', link_id: '102' })).json.task_id;
      expect(await q('SELECT task_link_type, task_link_id, task_origin_type, task_origin_id FROM tasks')).toEqual([{ task_link_type: 'email', task_link_id: '102', task_origin_type: 'email', task_origin_id: 102 }]);
      const other = (await create(SS, { origin_type: 'email', origin_id: 201 })).json.task_id;   // from the copy in the other box
      await q("INSERT INTO tasks (task_status, task_from, task_to, task_link, task_link_type, task_link_id, task_title, task_desc) VALUES ('Completed', 1, 5, '102', 'email', '102', 'Old', ''), ('Pending', 1, 5, 'x', 'email', '', 'no id', ''), ('Pending', 1, 5, '102', 'case', '102', 'a case', '')");
      const [{ old }] = await q("SELECT task_id AS old FROM tasks WHERE task_title = 'Old'");
      expect(await inThread(READER)).toEqual({ 101: [], 102: [other, both, old] });
      const merged = (await http('GET', '/api/mail/threads/root%40x.test', SS)).json.messages;      // one card for both copies
      expect(merged.map((m) => [m.copies.map((c) => c.id).sort(), m.tasks.map((t) => t.id)]).sort((x, y) => x[0][0] - y[0][0])).toEqual([[[101], []], [[102, 201], [other, both, old]]]);
      expect((await inList(READER))[102]).toEqual({ open: 2, done: 1 });
    });

    test('a message with no Message-ID has only its own; a deleted task is left out; a pruned message leaves the task in the list', async () => {
      const a = (await create(READER, { origin_type: 'email', origin_id: 103 })).json.task_id;
      const b = (await create(READER, { origin_type: 'email', origin_id: 103 })).json.task_id;
      await q("UPDATE tasks SET task_status = 'Deleted' WHERE task_id = ?", [b]);
      expect((await http('GET', '/api/mail/messages/103', READER)).json.messages.map((m) => m.tasks.map((t) => t.id))).toEqual([[a]]);
      // another message with no Message-ID on the same page is another email
      await q(`INSERT INTO mail_messages (id, mailbox_id, folder, uid, message_id, thread_key, from_addr, to_addrs, subject, date, snippet, body_text, attachments, ingested_at)
               VALUES (104, 1, 'INBOX', 104, NULL, 'm104@x.test', 'C <client@outside.test>', 'billing@firm.test', 's', '2026-10-01 13:00:00', 's', 'b', '[]', '2026-10-02 00:00:00')`);
      expect(await inList(READER)).toMatchObject({ 103: { open: 1, done: 0 }, 104: null });
      await q('DELETE FROM mail_messages WHERE id = 103');
      expect((await http('GET', '/api/mail/messages/103', READER)).status).toBe(404);
      expect((await http('GET', '/api/mail/messages', READER)).status).toBe(200);
      expect((await http('GET', '/api/tasks?status=All', READER)).json.data.map((t) => t.id)).toContain(a);
      expect((await http('GET', `/api/tasks/${a}`, READER)).status).toBe(200);
    });

    test('a conversation is a line and a number; a pruned event leaves its task, on no conversation', async () => {
      const one = (await create(READER, { origin_type: 'phone', origin_id: 1 })).json.task_id;
      const two = (await create(SS, { origin_type: 'phone', origin_id: 2 })).json.task_id;
      const mail = (await create(READER, { origin_type: 'email', origin_id: 101 })).json.task_id;
      await q("UPDATE tasks SET task_origin_id = 4 WHERE task_id = ?", [mail]);                    // an email id that is also an event's
      const ids = async (user, line, party) => (await http('GET', `/api/phone-lines/${line}/conversations/${party}`, user)).json.tasks.map((t) => t.id);
      expect(await ids(READER, 1, X)).toEqual([one]);
      expect(await ids(READER, 'all', X)).toEqual([one]);
      expect(await ids(SS, 2, X)).toEqual([two]);
      expect(await ids(SS, 'all', X)).toEqual([two, one]);
      expect(await ids(READER, 1, Y)).toEqual([]);
      const list = async (user, line) => Object.fromEntries((await http('GET', `/api/phone-lines/${line}/conversations`, user)).json.conversations.map((c) => [c.other_party, c.task_counts]));
      expect(await list(READER, 1)).toEqual({ [X]: { open: 1, done: 0 }, [Y]: null });
      expect(await list(READER, 'all')).toEqual({ [X]: { open: 1, done: 0 }, [Y]: null });
      expect(await list(SS, 'all')).toEqual({ [X]: { open: 2, done: 0 }, [Y]: null });
      await q("UPDATE tasks SET task_status = 'Deleted' WHERE task_id = ?", [two]);
      expect(await ids(SS, 'all', X)).toEqual([one]);
      await q('UPDATE tasks SET task_to = 200 WHERE task_id = ?', [one]);                          // its holder's account is gone
      expect((await http('GET', `/api/phone-lines/1/conversations/${X}`, READER)).json.tasks.map((t) => [t.id, t.to])).toEqual([[one, { id: 200, name: null }]]);
      await q('DELETE FROM phone_event_log WHERE id = 1');
      expect(await ids(READER, 1, X)).toEqual([]);
      expect((await http('GET', `/api/tasks/${one}`, READER)).status).toBe(200);
    });

    test('refused: a message or a line the person cannot read, one that is not there, a hidden event; nothing is written', async () => {
      await q('UPDATE phone_event_log SET suppressed = 1 WHERE id = 3');
      for (const [who, origin_type, origin_id, status] of [[READER, 'email', 202, 404], [READER, 'email', 9999, 404], [NOBODY, 'email', 101, 404],
        [READER, 'phone', 2, 404], [READER, 'phone', 3, 404], [READER, 'phone', 9999, 404], [NOBODY, 'phone', 1, 404], [READER, 'email', [101], 400]]) {
        expect([who, origin_type, origin_id, (await create(who, { origin_type, origin_id })).status]).toEqual([who, origin_type, origin_id, status]);
      }
      expect(await q('SELECT COUNT(*) AS n FROM tasks')).toEqual([{ n: 0 }]);
    });

    test('the plans, over 4000 tasks: both ways in by their index, the task and the event by their key', async () => {
      const many = Array.from({ length: 4000 }, (_, i) => ['Pending', 1, 5, 'x', i % 2 ? 'case' : 'email', String(500000 + i), 't', '', i % 3 ? 'email' : 'phone', 500000 + i]);
      await q('INSERT INTO tasks (task_status, task_from, task_to, task_link, task_link_type, task_link_id, task_title, task_desc, task_origin_type, task_origin_id) VALUES ?', [many]);
      await create(READER, { origin_type: 'email', origin_id: 101 });
      await create(READER, { origin_type: 'phone', origin_id: 1 });
      await q('ANALYZE TABLE tasks, phone_event_log, mail_messages');
      const seen = [];
      const real = pool.query.bind(pool);
      jest.spyOn(pool, 'query').mockImplementation((sql, p) => { if (/FROM tasks|FROM\s+\(SELECT task_id|SELECT id, message_id FROM/.test(sql)) seen.push([sql, p]); return real(sql, p); });
      await http('GET', '/api/mail/messages', READER);
      await http('GET', `/api/phone-lines/1/conversations/${X}`, READER);
      expect(seen).toHaveLength(3);
      const plan = async ([sql, p]) => (await real(`EXPLAIN ${sql}`, p))[0].filter((r) => r.table && !r.table.startsWith('<')).map((r) => [r.table, r.type === 'ALL' || r.type === 'index' ? 'SCAN' : 'probe', r.key]);
      expect(await plan(seen[1])).toEqual(expect.arrayContaining([['tasks', 'probe', 'idx_tasks_origin'], ['tasks', 'probe', 'idx_task_link_type_id'], ['t', 'probe', 'PRIMARY']]));
      const phone = await plan(seen[2]);
      expect(phone.find((r) => r[0] === 't')).toEqual(['t', 'probe', 'idx_tasks_origin']);
      expect(phone.find((r) => r[0] === 'e')[1]).toBe('probe');
    });
  });
});
