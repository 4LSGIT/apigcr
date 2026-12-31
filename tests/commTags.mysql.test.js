// tests/commTags.mysql.test.js
//
/**
 * Migadu-native T2 on REAL MySQL:
 *   - scripts/commTagsCreate.js: CHECK writes nothing; --apply; a rerun; each
 *     half state resumes; a table of another shape is a NO-GO with nothing
 *     created; the command line and its exit codes;
 *   - the code before the migration: mail reads as it did, tag writes say so;
 *   - tags over the real routes: which keys are one conversation (the engine's
 *     collation), who sees what, the filter and its pages, the history;
 *   - many people at once on one tag and one conversation: one row, no 500;
 *   - the plans, over 20,000 messages and 20,000 links.
 *
 * Gated on YC_TEST_MYSQL_URL (tests/helpers/twinUrl.js). Its tables come from
 * ref/database.sql; the three tag tables are always made by the script.
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/t2_tags_test npx jest --runInBand tests/commTags.mysql.test.js
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'comm-tags-twin-secret';
process.env.EMAIL_DOMAINS = 'firm.test';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { checkTwinUrl } = require('./helpers/twinUrl');
const { schemaFor } = require('./helpers/commsArchiveSchema');
const mig = require('../scripts/commTagsCreate');
const migrating = require('../services/platform/migrateTenants');

const ROOT = path.join(__dirname, '..');
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[commTags.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the gated half is skipped, nothing connected`);
}
const maybe = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['users', 'mailboxes', 'channel_grants', 'mail_messages', 'mail_read_state', 'inbox_views', 'log', 'cases', 'case_relate', 'mail_sends', 'mail_image_senders',
  'mail_attachment_filings', 'email_ingest_executions', 'email_ingest_sources', 'email_log', 'app_settings', 'contacts', 'contact_emails', 'tasks', 'jwt_api_audit_log'];
const NAMES = mig.TABLES.map((t) => t.name);

// twin: db-free — runs with no URL; it builds no connection
describe('the migration script, without a database', () => {
  test('it can be run on every tenant: schema and port from the environment, an --apply mode, no app module', () => {
    const src = fs.readFileSync(path.join(ROOT, 'scripts', 'commTagsCreate.js'), 'utf8');
    expect([migrating.takesSchemaFromEnv(src), migrating.readsPortFromEnv(src), migrating.hasApplyMode(src), migrating.usesAppModules(src)]).toEqual([true, true, true, false]);
  });
  test('ref/migrations holds exactly its three statements; every column says what it is, within the engine\'s limits', () => {
    const sql = fs.readFileSync(path.join(ROOT, 'ref', 'migrations', '2026-12-31_comm_tags.sql'), 'utf8');
    expect(sql.slice(sql.indexOf('CREATE TABLE'))).toBe(`${mig.TABLES.map((t) => `${mig.createSql(t)};`).join('\n\n')}\n`);
    for (const t of mig.TABLES) {
      expect(t.comment.length).toBeLessThanOrEqual(2048);
      for (const c of t.columns) expect([c.name, c.comment.length > 0 && c.comment.length <= 1024]).toEqual([c.name, true]);
    }
  });
});

maybe('conversation tags on real MySQL', () => {
  jest.setTimeout(120_000);
  const mysql = require('mysql2/promise');
  const express = require('express');
  const jwt = require('jsonwebtoken');

  let pool; let conn; let server; let base;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const SS = 1; const READER = 5; const OTHER = 6; const NOBODY = 9;
  const quiet = (apply) => mig.run(conn, { apply, say: () => {} });
  const there = async () => (await q('SELECT TABLE_NAME AS n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?) ORDER BY 1', [NAMES])).map((r) => r.n);
  const define = async () => { const out = []; for (const t of await there()) out.push((await q(`SHOW CREATE TABLE ${t}`))[0]['Create Table']); return out.join('\n'); };
  const before = async () => { for (const t of NAMES) await q(`DROP TABLE IF EXISTS ${t}`); };

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 12 });
    pool.pool.on('connection', (c) => c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    const { creates, alters } = schemaFor(TABLES);
    expect(creates.length).toBe(TABLES.length);
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    for (const s of [...creates, ...alters]) await conn.query(s);
    await before();
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = pool; next(); });
    for (const r of ['api.commTags', 'api.mail']) app.use(require(`../routes/${r}`));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (conn) await conn.end();
    if (pool) await pool.end();
  });

  const message = (id, mb, key, over = {}) => q(`INSERT INTO mail_messages (id, mailbox_id, folder, uid, message_id, thread_key, from_addr, to_addrs, subject, date, snippet, body_text, attachments, ingested_at)
    VALUES (?, ?, 'INBOX', ?, ?, ?, 'C <client@outside.test>', 'billing@firm.test', ?, ?, 's', 'b', '[]', '2026-10-02 00:00:00')`,
  [id, mb, id, `m${id}@x.test`, key, over.subject || 's', new Date(Date.UTC(2026, 9, 1, 12, id % 60))]);

  beforeEach(async () => {
    for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
    require('../routes/api.commTags')._resetCreateLimit();
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of ['users', 'mailboxes', 'channel_grants', 'mail_messages', 'mail_read_state', 'inbox_views']) await conn.query(`DELETE FROM ${t}`);
    for (const [id, initials, roles] of [[SS, 'SS', 'staff,attorney'], [READER, 'RR', 'staff'], [OTHER, 'OO', 'staff'], [NOBODY, 'NN', 'staff']]) {
      await q(`INSERT INTO users (user, username, user_type, user_name, user_fname, user_lname, user_initials, user_auth, ringcentral, roles)
               VALUES (?, ?, 1, ?, 'f', 'l', ?, 'authorized', 0, ?)`, [id, `u${id}`, `User ${id}`, initials, roles]);
    }
    await q(`INSERT INTO mailboxes (id, address, domain, imap_host, imap_user, ingest_folders) VALUES
      (1, 'billing@firm.test', 'firm.test', 'h', 'u', '{"INBOX":{"emit_to_rules":true}}'), (2, 'intake@firm.test', 'firm.test', 'h', 'u', '{"INBOX":{"emit_to_rules":true}}')`);
    await q("INSERT INTO channel_grants (user, channel_type, channel_id, can_read, can_send, can_manage, granted_by) VALUES (?, 'mailbox', 1, 1, 0, 0, 6), (?, 'mailbox', 2, 1, 0, 0, 6)", [READER, OTHER]);
    for (const [id, mb, key] of [[101, 1, 'root@x.test'], [102, 1, 'ROOT@x.test'], [103, 1, 'm103@x.test'], [104, 1, null], [105, 1, null], [106, 1, '104'], [201, 2, 'Root@x.test'], [202, 2, 'm202@x.test']]) await message(id, mb, key);
    if ((await there()).length === 3) for (const t of NAMES) await q(`TRUNCATE TABLE ${t}`);
  });
  afterEach(() => jest.restoreAllMocks());

  const http = async (method, url, user, body) => {
    const t = jwt.sign({ sub: String(user), username: `u${user}`, user_auth: 'authorized', roles: [], aud: 'staff' }, process.env.JWT_SECRET);
    const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${t}` }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json() };
  };
  const list = async (user, qs = '') => Object.fromEntries((await http('GET', `/api/mail/messages${qs}`, user)).json.messages.map((m) => [m.id, m.tags && m.tags.map((t) => t.name)]));
  const put = (user, id, tag) => http('POST', `/api/mail/messages/${id}/tags`, user, { tag_id: tag });
  const take = (user, id, tag) => http('DELETE', `/api/mail/messages/${id}/tags/${tag}`, user);

  describe('the migration', () => {
    beforeEach(before);

    test('the code first: mail reads as it did, with no tags; every tag route is an error, and nothing else', async () => {
      expect(await list(READER)).toMatchObject({ 101: undefined, 104: undefined });
      const t = await http('GET', '/api/mail/threads/root%40x.test', READER);
      expect([t.status, t.json.messages.length, t.json.tags]).toEqual([200, 2, undefined]);
      for (const [m, url, body] of [['GET', '/api/comm-tags'], ['POST', '/api/comm-tags', { name: 'a', colour: 'red' }], ['GET', '/api/mail/messages/101/tags'], ['POST', '/api/mail/messages/101/tags', { tag_id: 1 }], ['DELETE', '/api/mail/messages/101/tags/1'], ['GET', '/api/mail/messages?tag_id=1']]) {
        expect([m, url, (await http(m, url, READER, body)).status]).toEqual([m, url, 500]);
      }
    });

    test('CHECK writes nothing; --apply makes the three; a rerun does nothing; each half state resumes to the same', async () => {
      expect(await quiet(false)).toEqual({ ok: true, changed: [] });
      expect(await there()).toEqual([]);
      expect(await quiet(true)).toEqual({ ok: true, changed: NAMES });
      const want = await define();
      expect(await quiet(true)).toEqual({ ok: true, changed: [] });
      expect(await quiet(false)).toEqual({ ok: true, changed: [] });
      expect(await define()).toBe(want);
      for (const gone of [[0], [1], [2], [0, 1], [0, 2], [1, 2]]) {
        for (const i of gone) await q(`DROP TABLE ${NAMES[i]}`);
        expect((await quiet(true)).changed).toEqual(gone.map((i) => NAMES[i]));
        expect(await define()).toBe(want);
      }
    });

    test.each([
      ['another type', 'comm_tags', 'ALTER TABLE comm_tags MODIFY name varchar(40) NOT NULL'],
      ['a column more', 'comm_tag_links', 'ALTER TABLE comm_tag_links ADD COLUMN note int NULL'],
      ['another collation', 'comm_tag_links', 'ALTER TABLE comm_tag_links CONVERT TO CHARACTER SET utf8mb4 COLLATE utf8mb4_bin'],
      ['no unique name', 'comm_tags', 'ALTER TABLE comm_tags DROP INDEX uq_comm_tags_name'],
      ['another key', 'comm_tag_links', 'ALTER TABLE comm_tag_links DROP PRIMARY KEY, ADD PRIMARY KEY (tag_id, kind, conv_key)'],
      ['a key over part of the conversation', 'comm_tag_links', 'ALTER TABLE comm_tag_links DROP PRIMARY KEY, ADD PRIMARY KEY (kind, conv_key(100), tag_id)'],
      ['a name unique by its first letters', 'comm_tags', 'ALTER TABLE comm_tags DROP INDEX uq_comm_tags_name, ADD UNIQUE KEY uq_comm_tags_name (name(5))'],
      ['an index nobody may use', 'comm_tag_events', 'ALTER TABLE comm_tag_events ALTER INDEX idx_comm_tag_events_conv INVISIBLE'],
      ['another comment', 'comm_tag_events', "ALTER TABLE comm_tag_events COMMENT = 'mine'"],
    ])('a table of the name with %s: NO-GO, and nothing is created or altered', async (_n, table, sql) => {
      await quiet(true);
      await q(sql);
      for (const t of NAMES) if (t !== table) await q(`DROP TABLE ${t}`);
      const def = await define();
      await expect(quiet(true)).rejects.toThrow('another shape');
      await expect(quiet(false)).rejects.toThrow(table);
      expect([await there(), await define()]).toEqual([[table], def]);
    });

    test('the end state is read again: a table gone right after it was made is a NO-GO', async () => {
      const last = mig.createSql(mig.TABLES[2]);
      const gone = { query: async (sql, p) => { const r = await conn.query(sql, p); if (sql === last) await q('DROP TABLE comm_tags'); return r; } };
      await expect(mig.run(gone, { apply: true, say: () => {} })).rejects.toThrow('still absent: comm_tags');
    });

    /** The script as an operator runs it → [exit code, last line]. A run past 25 s is killed: exit null. */
    const cli = (args, over = {}) => {
      const c = TWIN.config;
      const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'commTagsCreate.js'), ...args], {
        encoding: 'utf8', timeout: 25_000,
        env: { PATH: process.env.PATH, host: c.host, port: String(c.port), user: c.user, password: c.password || '', database: c.database, DEV_SQL_PROXY_INSTANCE: '', ...over },
      });
      return [r.status, r.stdout.trim().split('\n').pop()];
    };
    test('its command line: CHECK, a refused argument, --apply, again; a wrong table, a schema that is not one, no server: exit 1', async () => {
      expect(cli([])).toEqual([0, expect.stringMatching(/^GO — CHECK passed, nothing written/)]);
      expect(cli(['--force'])).toEqual([1, expect.stringMatching(/^NO-GO/)]);
      expect(await there()).toEqual([]);
      expect(cli(['--apply'])).toEqual([0, expect.stringMatching(/^GO — the three tables are in place/)]);
      expect(await there()).toHaveLength(3);
      expect(cli(['--apply'])).toEqual([0, expect.stringMatching(/nothing to do/)]);
      await q('ALTER TABLE comm_tags DROP INDEX uq_comm_tags_name, ADD UNIQUE KEY uq_comm_tags_name (name(5))');
      const def = await define();
      for (const args of [[], ['--apply']]) expect([args, cli(args)]).toEqual([args, [1, expect.stringMatching(/^NO-GO — stopped/)]]);
      expect(await define()).toBe(def);
      await q('ALTER TABLE comm_tags ADD COLUMN x int NULL');
      for (const args of [[], ['--apply']]) expect([args, cli(args)]).toEqual([args, [1, expect.stringMatching(/^NO-GO — stopped/)]]);
      expect(cli([], { database: 'information_schema' })).toEqual([1, expect.stringMatching(/^NO-GO — stopped/)]);
      expect(cli([], { port: '1' })).toEqual([1, expect.stringMatching(/^NO-GO — stopped/)]);
    });
  });

  describe('the migration, what it refuses to wait for or to build on', () => {
    beforeEach(before);

    test('somebody else is making a table of that name: --apply gives up in seconds, NO-GO and exit 1', async () => {
      const other = await mysql.createConnection({ ...TWIN.config });
      const id = other.threadId;
      const making = other.query('CREATE TABLE comm_tags AS SELECT SLEEP(40) AS x').then(() => 'made', () => 'stopped');   // holds the name while it runs
      try {
        for (let i = 0; ; i++) {
          if ((await q("SELECT 1 FROM information_schema.PROCESSLIST WHERE ID = ? AND STATE = 'User sleep'", [id])).length) break;
          if (i > 50) throw new Error('the other session never started');
          await new Promise((ok) => setTimeout(ok, 100));
        }
        const c = TWIN.config; const t0 = Date.now();
        const r = await new Promise((ok) => {
          const p = require('child_process').execFile(process.execPath, [path.join(ROOT, 'scripts', 'commTagsCreate.js'), '--apply'], { timeout: 20_000,
            env: { PATH: process.env.PATH, host: c.host, port: String(c.port), user: c.user, password: c.password || '', database: c.database, DEV_SQL_PROXY_INSTANCE: '' } },
          (_e, out) => ok({ code: p.exitCode, out }));
        });
        expect([r.code, r.out.trim().split('\n').pop()]).toEqual([1, expect.stringMatching(/^NO-GO — stopped/)]);
        expect(r.out).toContain('Lock wait timeout exceeded');
        expect(Date.now() - t0).toBeLessThan(15_000);
      } finally { await q(`KILL ${Number(id)}`).catch(() => {}); await making; other.destroy(); }
      expect((await there()).filter((n) => n !== 'comm_tags')).toEqual([]);     // comm_tags, if there, is the other session's
    });

    test('a schema without users.user, or with a wider one: NO-GO, nothing made', async () => {
      await conn.query('RENAME TABLE users TO users_kept');
      try {
        await expect(quiet(true)).rejects.toThrow('users.user is not here: not a YisraCase schema');
        await conn.query('CREATE TABLE users (user int NOT NULL)');
        await expect(quiet(true)).rejects.toThrow(/users\.user is int.*, expected tinyint/);
        expect(await there()).toEqual([]);
      } finally { await conn.query('DROP TABLE IF EXISTS users'); await conn.query('RENAME TABLE users_kept TO users'); }
    });
  });

  describe('after it', () => {
    let urgent; let billing;
    /** Bounded: the whole batch settles in 30 s or the test fails. */
    const within = (ps) => { let t; return Promise.race([Promise.all(ps), new Promise((_, no) => { t = setTimeout(() => no(new Error('not settled in 30 s')), 30_000); })]).finally(() => clearTimeout(t)); };
    beforeAll(async () => { await before(); await quiet(true); });
    beforeEach(async () => {
      urgent = (await http('POST', '/api/comm-tags', READER, { name: 'Urgent', colour: 'red' })).json.tag.id;
      billing = (await http('POST', '/api/comm-tags', READER, { name: 'billing', colour: 'blue' })).json.tag.id;
    });

    test('one list, unique whatever the case or the accents; ids and names back as made', async () => {
      expect((await http('GET', '/api/comm-tags', NOBODY)).json.tags).toEqual([{ id: billing, name: 'billing', colour: 'blue' }, { id: urgent, name: 'Urgent', colour: 'red' }]);
      const mid = (await http('POST', '/api/comm-tags', OTHER, { name: 'Done', colour: 'green' })).json.tag.id;
      for (const t of [mid, urgent, billing]) await put(READER, 101, t);
      expect([(await http('GET', '/api/comm-tags', NOBODY)).json.tags.map((t) => t.name), (await list(READER))[101], (await http('GET', '/api/mail/messages/101/tags', READER)).json.tags.map((t) => t.name)])
        .toEqual(Array(3).fill(['billing', 'Done', 'Urgent']));                 // by name, everywhere
      for (const name of ['URGENT', 'urgent ', 'Ürgent']) {
        const r = await http('POST', '/api/comm-tags', OTHER, { name, colour: 'pink' });
        expect([name, r.status, r.json.message]).toEqual([name, 409, 'There is already a tag "Urgent". Pick it from the list.']);
      }
      const many = await Promise.all(Array.from({ length: 8 }, () => http('POST', '/api/comm-tags', OTHER, { name: 'Same moment', colour: 'pink' })));
      expect(many.map((r) => r.status).sort()).toEqual([201, 409, 409, 409, 409, 409, 409, 409]);
      expect(await q('SELECT created_by FROM comm_tags WHERE name = ?', ['Same moment'])).toEqual([{ created_by: OTHER }]);
    });

    test('a name is plain text: an emoji, a pictograph or anything above U+FFFF is refused, nothing written', async () => {
      const [same] = await q("SELECT _utf8mb4 X'F09F94A5' COLLATE utf8mb4_general_ci = _utf8mb4 X'F09F9A80' AS one");
      expect(same.one).toBe(1);                                   // why: above U+FFFF the engine holds any two equal
      for (const name of ['\u{1D400}', '\u{1F525} Hot', '\u2600 Hot', '\u2764', '\u2764\ufe0f', '\u{1F1FA}\u{1F1F8}', '1\ufe0f\u20e3', '1\u20e3']) {
        const r = await http('POST', '/api/comm-tags', OTHER, { name, colour: 'pink' });
        expect([name, r.status, r.json.message]).toEqual([name, 400, 'Tag names are plain text: no emoji, picture symbols or rare characters.']);
      }
      expect(await q('SELECT COUNT(*) AS n FROM comm_tags')).toEqual([{ n: 2 }]);
      const plain = ['A#', 'A&', 'A$', 'A%', 'A+', 'A\u00b0', 'A\u00a7', 'A\u20ac', 'A\u2713', '\u05d3\u05d7\u05d5\u05e3'];   // no two of them one name
      for (const name of plain) expect([name, (await http('POST', '/api/comm-tags', OTHER, { name, colour: 'pink' })).status]).toEqual([name, 201]);
    });

    test('letter case and accents make one name; so do sharp s and one s, not two', async () => {
      const add = async (name) => (await http('POST', '/api/comm-tags', OTHER, { name, colour: 'pink' })).json;
      expect((await add('Hot')).tag.name).toBe('Hot');
      for (const n of ['hot', 'H\u00f3t']) expect((await add(n)).message).toContain('already a tag "Hot"');
      expect([(await add('Strasse')).status, (await add('Stra\u00dfe')).status, (await add('Strase')).status]).toEqual(['success', 'success', 'error']);
    });

    test('the list holds at 300 however many add at once, on either side of the last place', async () => {
      const { TAGS_MAX } = require('../services/commTagService');
      const svc = require('../services/commTagService');
      const have = (await q('SELECT COUNT(*) AS n FROM comm_tags'))[0].n;
      await q('INSERT INTO comm_tags (name, colour, created_by) VALUES ?', [Array.from({ length: TAGS_MAX - 3 - have }, (_, i) => [`seed ${i}`, 'gray', 1])]);
      const out = await within(Array.from({ length: 19 }, (_, i) => svc.createTag(pool, READER, { name: `at once ${i}`, colour: 'red' }).then(() => 201, (e) => e.status || e.message)));
      expect([out.filter((s) => s === 201).length, out.filter((s) => s === 409).length]).toEqual([3, 16]);
      expect(await q('SELECT COUNT(*) AS n FROM comm_tags')).toEqual([{ n: TAGS_MAX }]);
      expect((await q('SELECT IS_FREE_LOCK(?) AS free', [require('../lib/dbLock').lockName('comm_tags_create', TWIN.config.database)]))[0].free).toBe(1);
    });

    test('a conversation is what the mail list groups by: other letter case, another mailbox; a message without a key is its own', async () => {
      const r = await put(READER, 102, urgent);
      expect(r.json).toMatchObject({ id: 102, thread_key: 'ROOT@x.test', changed: true, tags: [{ id: urgent, name: 'Urgent', colour: 'red', by: { id: READER, name: 'User 5', initials: 'RR' } }] });
      expect(Math.abs(new Date(r.json.tags[0].at) - Date.now())).toBeLessThan(60_000);
      expect((await http('GET', '/api/mail/messages/201/tags', OTHER)).json.tags.map((t) => t.by.id)).toEqual([READER]);
      expect(await put(READER, 104, billing)).toMatchObject({ status: 200, json: { thread_key: null } });
      expect(await list(READER)).toEqual({ 101: ['Urgent'], 102: ['Urgent'], 103: [], 104: ['billing'], 105: [], 106: [] });   // 106's key is the text "104"
      expect((await http('GET', '/api/mail/threads/root%40x.test', READER)).json.tags.map((t) => t.name)).toEqual(['Urgent']);
      expect((await http('GET', '/api/mail/messages/104', READER)).json.tags.map((t) => t.name)).toEqual(['billing']);
      // a link kept for a message's id is that message's only while it has no key
      await q("INSERT INTO comm_tag_links (kind, conv_key, tag_id, set_by) VALUES ('message', '103', ?, 1)", [billing]);
      expect([(await list(READER))[103], Object.keys(await list(READER, `?tag_id=${billing}`))]).toEqual([[], ['104']]);
      await q("DELETE FROM comm_tag_links WHERE conv_key = '103'");
      expect(await q('SELECT kind, conv_key FROM comm_tag_links ORDER BY kind')).toEqual([{ kind: 'email', conv_key: 'ROOT@x.test' }, { kind: 'message', conv_key: '104' }]);
    });

    test('a key of 512 characters is held whole, and is not the one that differs at its end', async () => {
      const long = 'k'.repeat(511);
      await message(110, 1, `${long}a`); await message(111, 1, `${long}b`);
      await put(READER, 110, urgent);
      expect(await list(READER)).toMatchObject({ 110: ['Urgent'], 111: [] });
      expect(Object.keys(await list(READER, `?tag_id=${urgent}`))).toEqual(['110']);
      expect(await q('SELECT CHAR_LENGTH(conv_key) AS n FROM comm_tag_links')).toEqual([{ n: 512 }]);
    });

    test('another reader takes it off; the history keeps both and outlives the link; a repeat writes none; a deleted account is a number', async () => {
      await put(READER, 101, urgent);
      expect((await put(OTHER, 201, urgent)).json).toMatchObject({ changed: false, tags: [{ by: { id: READER } }] });
      expect((await take(OTHER, 201, urgent)).json).toMatchObject({ changed: true, tags: [], history: [{ action: 'removed', tag: 'Urgent', by: { id: OTHER } }, { action: 'set', by: { id: READER } }] });
      expect((await take(OTHER, 201, urgent)).json).toMatchObject({ changed: false, tags: [] });
      expect(await q('SELECT action, user FROM comm_tag_events ORDER BY id')).toEqual([{ action: 'set', user: READER }, { action: 'removed', user: OTHER }]);
      await put(OTHER, 202, urgent);
      await q('DELETE FROM users WHERE user = ?', [OTHER]);
      expect((await list(SS))[202]).toEqual(['Urgent']);
      expect((await http('GET', '/api/mail/messages/202/tags', SS)).json.tags[0].by).toEqual({ id: OTHER, name: null, initials: null });
      expect((await http('GET', '/api/mail/messages/101/tags', READER)).json.history[0].by).toEqual({ id: OTHER, name: null, initials: null });
      for (let i = 0; i < 12; i++) { await put(READER, 101, billing); await take(READER, 101, billing); }
      const h = (await http('GET', '/api/mail/messages/101/tags', READER)).json.history;
      expect([h.length, h[0].action, h[1].action]).toEqual([20, 'removed', 'set']);
    });

    test('no read, no such message: the same 404, nothing written', async () => {
      await put(SS, 202, urgent);
      for (const [who, id] of [[READER, 202], [READER, 9999], [NOBODY, 101]]) {
        for (const r of [await http('GET', `/api/mail/messages/${id}/tags`, who), await put(who, id, billing), await take(who, id, urgent)]) {
          expect([who, id, r]).toEqual([who, id, { status: 404, json: { status: 'error', message: 'Message not found' } }]);
        }
      }
      expect(await q('SELECT COUNT(*) AS n FROM comm_tag_events')).toEqual([{ n: 1 }]);
    });

    test('the filter: its conversations, only the person\'s own mailboxes, page by page, with the counts and Mark all read of a view on it', async () => {
      await put(SS, 101, urgent); await put(SS, 104, urgent); await put(SS, 202, urgent); await put(SS, 103, billing);
      const f = `?tag_id=${urgent}`;
      expect([Object.keys(await list(READER, f)), Object.keys(await list(OTHER, f)), Object.keys(await list(NOBODY, f)), Object.keys(await list(SS, f))]).toEqual([['101', '102', '104'], ['201', '202'], [], ['101', '102', '104', '201', '202']]);
      const seen = []; let cursor = null;
      for (let i = 0; i < 6; i++) {
        const r = (await http('GET', `/api/mail/messages${f}&limit=1${cursor ? `&cursor=${cursor}` : ''}`, READER)).json;
        seen.push(...r.messages.map((m) => m.id)); cursor = r.next_cursor;
        if (!cursor) break;
      }
      expect(seen).toEqual([104, 102, 101]);
      const view = (await http('POST', '/api/mail/views', READER, { name: 'u', filters: { tag_id: urgent } })).json.view;
      expect((await http('GET', '/api/mail/views/counts', READER)).json.counts).toEqual({ [view.id]: 3 });
      expect((await http('POST', '/api/mail/read', READER, { all: true, filters: { tag_id: urgent } })).json.marked).toBe(3);
      expect(Object.keys(await list(READER, '?unread_only=1'))).toEqual(['103', '105', '106']);
    });

    test('many people at once: one link, one event; set against remove ends as its own history says, with no 500', async () => {
      const all = await within(Array.from({ length: 20 }, (_, i) => put(i % 2 ? READER : SS, 101, urgent)));
      expect(all.map((r) => r.status)).toEqual(Array(20).fill(200));
      expect(all.filter((r) => r.json.changed)).toHaveLength(1);
      expect(await q('SELECT COUNT(*) AS n FROM comm_tag_links')).toEqual([{ n: 1 }]);
      expect(await q('SELECT COUNT(*) AS n FROM comm_tag_events')).toEqual([{ n: 1 }]);
      for (let round = 0; round < 5; round++) {
        const mixed = await within(Array.from({ length: 24 }, (_, i) => (i % 2 ? put : take)(READER, [101, 102, 104, 103][i % 4], i % 3 ? urgent : billing)));
        expect(mixed.map((r) => r.status)).toEqual(Array(24).fill(200));
      }
      // per tag and conversation the events alternate, and the last one is the state
      const events = await q('SELECT tag_id, kind, LOWER(conv_key) AS k, action FROM comm_tag_events ORDER BY id');
      const last = new Map();
      for (const e of events) { const k = `${e.tag_id}|${e.kind}|${e.k}`; expect([k, e.action]).not.toEqual([k, last.get(k)]); last.set(k, e.action); }
      const links = await q('SELECT tag_id, kind, LOWER(conv_key) AS k FROM comm_tag_links');
      expect(links.map((l) => `${l.tag_id}|${l.kind}|${l.k}`).sort()).toEqual([...last].filter(([, a]) => a === 'set').map(([k]) => k).sort());
    });

    test('a change waits for the tag\'s own row: two people on one tag go one after the other, and a tag cannot go away under one', async () => {
      await conn.query('START TRANSACTION');
      let done = false; let r;
      try {
        await conn.query('SELECT id FROM comm_tags WHERE id = ? FOR UPDATE', [urgent]);
        r = put(READER, 103, urgent).then((x) => { done = true; return x; });
        await new Promise((ok) => setTimeout(ok, 400));
        expect(done).toBe(false);
      } finally { await conn.query('COMMIT'); }
      expect((await within([r]))[0]).toMatchObject({ status: 200, json: { changed: true } });
    });

    test('the plans, over 20,000 messages and 20,000 links: every tag lookup by its key, the list still a walk with no sort', async () => {
      const N = 20_000;
      const many = Array.from({ length: N }, (_, i) => [1000 + i, 1 + (i % 2), 'INBOX', 1000 + i, `b${i}@x.test`, i % 50 ? `t${Math.floor(i / 3)}@x.test` : null, 'a@x.test', 's', new Date(Date.UTC(2026, 0, 1) + i * 60_000), '[]', '2026-10-02 00:00:00']);
      for (let i = 0; i < N; i += 2000) await q('INSERT INTO mail_messages (id, mailbox_id, folder, uid, message_id, thread_key, from_addr, subject, date, attachments, ingested_at) VALUES ?', [many.slice(i, i + 2000)]);
      const links = Array.from({ length: N }, (_, i) => ['email', `t${i}@x.test`, i % 40 ? 900 : urgent, SS]);
      for (let i = 0; i < N; i += 2000) await q('INSERT INTO comm_tag_links (kind, conv_key, tag_id, set_by) VALUES ?', [links.slice(i, i + 2000)]);
      await q('ANALYZE TABLE mail_messages, comm_tag_links, comm_tags, comm_tag_events');
      const real = pool.query.bind(pool); const seen = [];
      jest.spyOn(pool, 'query').mockImplementation((sql, p) => { if (/comm_tag_links|comm_tag_events/.test(sql)) seen.push([sql, p]); return real(sql, p); });
      expect(Object.keys(await list(READER, `?tag_id=${urgent}&limit=50`)).length).toBe(50);
      await http('GET', '/api/mail/messages/101/tags', READER);
      expect(seen).toHaveLength(4);                     // the filtered list, its page's tags, the conversation's tags, its history
      const plan = async ([sql, p]) => (await real(`EXPLAIN ${sql}`, p))[0].filter((r) => r.table && !r.table.startsWith('<'));
      const [filtered, page, now, history] = await Promise.all(seen.map(plan));
      const say = (rows) => rows.map((r) => [r.table, r.type, r.key, r.rows, r.Extra]);
      process.stdout.write(`${JSON.stringify({ filtered: say(filtered), page: say(page), now: say(now), history: say(history) }, null, 1)}\n`);
      const walk = filtered.find((r) => r.table === 'm');
      expect([walk.key, /filesort/i.test(walk.Extra || '')]).toEqual(['idx_mail_messages_mailbox_inbox_date', false]);
      expect(filtered.filter((r) => r.table === 'tl').map((r) => [r.type, r.key])).toEqual([['eq_ref', 'PRIMARY'], ['eq_ref', 'PRIMARY']]);
      for (const r of page.filter((x) => x.table === 'tl' || x.table === 'm')) expect([r.table, r.key, ['ref', 'range', 'eq_ref'].includes(r.type)]).toEqual([r.table, 'PRIMARY', true]);
      expect(now.find((r) => r.table === 'tl')).toMatchObject({ type: 'ref', key: 'PRIMARY' });
      expect(history.find((r) => r.table === 'e')).toMatchObject({ type: 'ref', key: 'idx_comm_tag_events_conv' });
      expect(history.some((r) => /filesort|temporary/i.test(r.Extra || ''))).toBe(false);
      // the walk's worst case: a tag nobody has put on anything reads every message of the mailbox
      const t0 = Date.now(); expect(await list(READER, `?tag_id=${billing}&limit=50`)).toEqual({});
      process.stdout.write(`a tag on nothing, over ${N / 2} readable messages: ${Date.now() - t0} ms\n`);
    });
  });
});
