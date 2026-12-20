// tests/caseyS6c.mysql.test.js
//
/**
 * Casey v2 S6c on REAL MySQL — scripts/caseyS6cDropV1Tables.js run end to end
 * on one connection, CHECK and --apply, against the three tables built from
 * ref/database.sql's DDL as it stood before the drop (frozen below once the
 * regenerated dump no longer has them), a users parent and app_settings.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_casey_s6c_test npx jest tests/caseyS6c.mysql.test.js --runInBand
 * The database name must end in _test; this suite DROPS and recreates the
 * tables it touches in it (its own DB — no sibling twin shares it). Sessions
 * run the LIVE global sql_mode (no STRICT_TRANS_TABLES).
 *
 * WHAT IS LOCKED
 *   - CHECK writes nothing and says GO on the live shape (the three own
 *     foreign keys present, the stored-definition sweep running against the
 *     real tables' real columns — a column the schema lacks would error here);
 *   - --apply writes the archive (every row, each table's real SHOW CREATE
 *     TABLE, the 24 settings rows) BEFORE dropping, drops the three in ONE
 *     statement, deletes exactly the retired rows and no other, leaves users
 *     intact; a second run is a no-op GO;
 *   - a trigger on another table naming a v1 table, a view over one, a
 *     report definition naming one → NO-GO with nothing changed (real
 *     information_schema bodies, real stored rows);
 *   - lock_wait_timeout = 5 is real, and the DROP is atomic: an open
 *     transaction that merely READ `users` (the FK parent of two of the three)
 *     makes --apply fail fast with the archive written and ALL THREE tables
 *     standing — the S6c review's scenario, where one-statement-per-table
 *     left a half-dropped state no rerun could archive whole;
 *   - the archive restores: its CREATE TABLE statements and rows put the
 *     three tables back with the same counts, and CHECK is GO again.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const mysql = require('mysql2/promise');
const S = require('../scripts/caseyS6cDropV1Tables');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[caseyS6c.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const ROOT = path.join(__dirname, '..');
const LIVE_MODE = 'NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const quiet = { log: () => {} };
const RETIRED = () => ({ kinds: Object.fromEntries(S.RETIRED_KEYS.map((k) => [k, 'retired'])), error: null });

/** CREATE TABLE + its ALTER blocks for one table, from a database.sql text — line-based (COMMENTs hold ';'). */
function cloneDdl(sqlText, table) {
  const lines = sqlText.split('\n'), out = [];
  for (let i = 0; i < lines.length; i++) {
    const head = lines[i];
    if (head === 'CREATE TABLE `' + table + '` (' || head === 'ALTER TABLE `' + table + '`') {
      const blk = [head];
      const end = head.startsWith('CREATE') ? /^\) ENGINE=.*;$/ : /;$/;
      while (!end.test(lines[i])) blk.push(lines[++i]);
      out.push(blk.join('\n').replace(/;$/, ''));
    }
  }
  return out;
}

// The three tables as ref/database.sql held them before the drop (c1a9e1b).
// Read from the checkout's dump while it still has them, else from this copy.
const FROZEN = `
CREATE TABLE \`assistant_action_ledger\` (
  \`user_id\` tinyint NOT NULL,
  \`draft_id\` char(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  \`kind\` varchar(64) COLLATE utf8mb4_general_ci NOT NULL,
  \`status\` enum('in_flight','applied') COLLATE utf8mb4_general_ci DEFAULT NULL,
  \`claim_token\` char(36) CHARACTER SET ascii COLLATE ascii_bin DEFAULT NULL,
  \`result\` json DEFAULT NULL,
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
CREATE TABLE \`assistant_chat_messages\` (
  \`id\` bigint unsigned NOT NULL,
  \`chat_id\` bigint unsigned NOT NULL,
  \`role\` enum('user','assistant') COLLATE utf8mb4_general_ci NOT NULL,
  \`message_text\` mediumtext COLLATE utf8mb4_general_ci NOT NULL,
  \`payload\` json DEFAULT NULL,
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
CREATE TABLE \`assistant_chats\` (
  \`id\` bigint unsigned NOT NULL,
  \`user_id\` tinyint NOT NULL,
  \`title\` varchar(120) COLLATE utf8mb4_general_ci NOT NULL,
  \`model_mode\` enum('better_quality','faster_speed') COLLATE utf8mb4_general_ci NOT NULL DEFAULT 'better_quality',
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci;
ALTER TABLE \`assistant_action_ledger\`
  ADD PRIMARY KEY (\`user_id\`,\`draft_id\`);
ALTER TABLE \`assistant_chat_messages\`
  ADD PRIMARY KEY (\`id\`),
  ADD KEY \`idx_assistant_chat_messages_chat\` (\`chat_id\`,\`id\`);
ALTER TABLE \`assistant_chats\`
  ADD PRIMARY KEY (\`id\`),
  ADD KEY \`idx_assistant_chats_user_recent\` (\`user_id\`,\`updated_at\` DESC,\`id\` DESC);
ALTER TABLE \`assistant_chat_messages\`
  MODIFY \`id\` bigint unsigned NOT NULL AUTO_INCREMENT;
ALTER TABLE \`assistant_chats\`
  MODIFY \`id\` bigint unsigned NOT NULL AUTO_INCREMENT;
ALTER TABLE \`assistant_action_ledger\`
  ADD CONSTRAINT \`fk_assistant_action_ledger_user\` FOREIGN KEY (\`user_id\`) REFERENCES \`users\` (\`user\`) ON DELETE CASCADE;
ALTER TABLE \`assistant_chat_messages\`
  ADD CONSTRAINT \`fk_assistant_chat_messages_chat\` FOREIGN KEY (\`chat_id\`) REFERENCES \`assistant_chats\` (\`id\`) ON DELETE CASCADE;
ALTER TABLE \`assistant_chats\`
  ADD CONSTRAINT \`fk_assistant_chats_user\` FOREIGN KEY (\`user_id\`) REFERENCES \`users\` (\`user\`) ON DELETE CASCADE;
`;

/** CREATEs, then the ALTERs in the dump's own phase order: keys, AUTO_INCREMENT, then foreign keys (a FK needs the referenced PK first). */
function ordered(stmts) {
  const phase = (x) => (x.startsWith('CREATE') ? 0 : /ADD PRIMARY KEY|ADD (UNIQUE )?KEY/.test(x) ? 1 : /MODIFY/.test(x) ? 2 : 3);
  return stmts.map((x, i) => [x, i]).sort((a, b) => phase(a[0]) - phase(b[0]) || a[1] - b[1]).map(([x]) => x);
}
function v1Ddl() {
  const dump = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8');
  const fromDump = S.TABLES.flatMap((t) => cloneDdl(dump, t));
  if (fromDump.filter((x) => x.startsWith('CREATE')).length === 3) return ordered(fromDump);
  return ordered(FROZEN.split(';\n').map((s) => s.trim()).filter(Boolean));
}

d('Casey v2 S6c on MySQL', () => {
  jest.setTimeout(120_000);
  let conn, dir;

  const settingsRows = () => conn.query('SELECT `key`, `value` FROM app_settings ORDER BY `key`').then(([r]) => r);
  const tablesPresent = () => conn.query('SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE \'assistant\\_%\' ORDER BY 1')
    .then(([r]) => r.map((x) => x.t));

  async function build() {
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of ['assistant_chat_messages', 'assistant_action_ledger', 'assistant_chats', 'app_settings', 'users', 'report_definitions',
      'report_definition_versions', 'admin_saved_queries', 'trigger_rules', 'trigger_rule_actions', 'email_ingest_rule_actions',
      'phone_ingest_rule_actions', 'hooks', 'scheduled_jobs', 'workflow_steps', 'sequence_steps', 'hook_targets', 'campaign_segments',
      'tools', 'other_t']) {
      await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    }
    await conn.query('DROP VIEW IF EXISTS v_s6c');
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
    await conn.query('CREATE TABLE users (`user` tinyint NOT NULL AUTO_INCREMENT PRIMARY KEY, user_name varchar(20) NOT NULL) ENGINE=InnoDB');
    await conn.query("INSERT INTO users (`user`, user_name) VALUES (1, 'SS'), (6, 'Fred')");
    await conn.query('CREATE TABLE app_settings (`key` varchar(100) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL PRIMARY KEY, ' +
      '`value` text, is_secret tinyint(1) NOT NULL DEFAULT 0, updated_at timestamp NULL DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB');
    for (const k of S.RETIRED_KEYS) await conn.query('INSERT INTO app_settings (`key`, `value`) VALUES (?, ?)', [k, k === 'casey_v2_enabled' ? '1' : '0']);
    await conn.query("INSERT INTO app_settings (`key`, `value`) VALUES ('firm_name', '4LSG'), ('casey_v2_model', 'claude-sonnet-5-5')");
    for (const stmt of v1Ddl()) await conn.query(stmt);
    for (let i = 1; i <= 3; i++) await conn.query('INSERT INTO assistant_chats (user_id, title) VALUES (6, ?)', [`chat ${i}`]);
    for (let i = 1; i <= 7; i++) await conn.query("INSERT INTO assistant_chat_messages (chat_id, role, message_text, payload) VALUES (?, 'user', ?, JSON_OBJECT('n', ?))", [1 + (i % 3), `m ${i}`, i]);
    await conn.query("INSERT INTO assistant_action_ledger (user_id, draft_id, kind, status) VALUES (6, 'd1', 'task.create.v1', 'applied'), (1, 'd2', 'task.create.v1', NULL)");
    // the stored-definition tables, with their real columns
    await conn.query('CREATE TABLE report_definitions (id int PRIMARY KEY AUTO_INCREMENT, description text, sql_text mediumtext, params json, columns_meta json, viz json, caveats text)');
    await conn.query('CREATE TABLE report_definition_versions (id int PRIMARY KEY AUTO_INCREMENT, description text, sql_text mediumtext, params json, columns_meta json, viz json, caveats text)');
    await conn.query('CREATE TABLE admin_saved_queries (id int PRIMARY KEY AUTO_INCREMENT, query_text text)');
    await conn.query('CREATE TABLE trigger_rules (id int PRIMARY KEY AUTO_INCREMENT, description text, match_config json, transform_config json)');
    await conn.query('CREATE TABLE trigger_rule_actions (id int PRIMARY KEY AUTO_INCREMENT, config json)');
    await conn.query('CREATE TABLE email_ingest_rule_actions (id int PRIMARY KEY AUTO_INCREMENT, config json)');
    await conn.query('CREATE TABLE phone_ingest_rule_actions (id int PRIMARY KEY AUTO_INCREMENT, config json)');
    await conn.query('CREATE TABLE hooks (id int PRIMARY KEY AUTO_INCREMENT, description text, filter_config json, transform_config json)');
    await conn.query('CREATE TABLE scheduled_jobs (id int PRIMARY KEY AUTO_INCREMENT, description text, data json)');
    await conn.query('CREATE TABLE workflow_steps (id int PRIMARY KEY AUTO_INCREMENT, note text, config json, error_policy json)');
    await conn.query('CREATE TABLE sequence_steps (id int PRIMARY KEY AUTO_INCREMENT, action_config json, timing json, `condition` json, fire_guard json, error_policy json)');
    await conn.query('CREATE TABLE hook_targets (id int PRIMARY KEY AUTO_INCREMENT, headers json, body_template text, config json, conditions json, transform_config json)');
    await conn.query('CREATE TABLE campaign_segments (id int PRIMARY KEY AUTO_INCREMENT, filter_json json)');
    await conn.query('CREATE TABLE tools (id int PRIMARY KEY AUTO_INCREMENT, visible_to json, html mediumtext)');
    // the sweep's LIKE is deliberately coarse — any `assistant_` reference — so the seeds here carry none
    await conn.query("INSERT INTO report_definitions (sql_text) VALUES ('SELECT 1 FROM cases'), ('SELECT assistant FROM cases')");
    await conn.query('CREATE TABLE other_t (id int PRIMARY KEY)');
  }

  beforeAll(async () => {
    conn = await mysql.createConnection({ host: TWIN.config.host, port: TWIN.config.port, user: (TWIN.config.user || 'root'),
      password: TWIN.config.password, database: TWIN.config.database, multipleStatements: false, timezone: 'Z' });
    await conn.query(`SET SESSION sql_mode = '${LIVE_MODE}'`);
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 's6c-mysql-'));
    await build();
  });
  afterAll(async () => {
    if (conn) await conn.end().catch(() => {});
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  test('CHECK on the live shape: GO, nothing changed, the sweep ran on real columns', async () => {
    const log = [];
    const r = await S.run(conn, { log: (x) => log.push(x), registry: RETIRED() });
    expect(r).toMatchObject({ ok: true, state: 'check' });
    expect(log.join('\n')).toMatch(/assistant_chat_messages: 7 rows; assistant_action_ledger: 2 rows; assistant_chats: 3 rows; 24 of 24 retired/);
    expect(log.join('\n')).toMatch(/own foreign keys .*fk_assistant_action_ledger_user, fk_assistant_chat_messages_chat, fk_assistant_chats_user/);
    expect(await tablesPresent()).toEqual(['assistant_action_ledger', 'assistant_chat_messages', 'assistant_chats']);
    expect((await settingsRows()).length).toBe(26);
  });

  test('a trigger on another table naming a v1 table → NO-GO, nothing changed', async () => {
    await conn.query('CREATE TRIGGER trg_s6c AFTER INSERT ON other_t FOR EACH ROW DELETE FROM assistant_action_ledger WHERE 0');
    try {
      const log = [];
      const r = await S.run(conn, { log: (x) => log.push(x), registry: RETIRED(), apply: true, archiveFile: path.join(dir, 'never.json') });
      expect(r).toMatchObject({ ok: false, state: 'blocked' });
      expect(log.join('\n')).toMatch(/trigger trg_s6c \(on other_t\)/);
      expect(fs.existsSync(path.join(dir, 'never.json'))).toBe(false);
      expect(await tablesPresent()).toHaveLength(3);
    } finally {
      await conn.query('DROP TRIGGER trg_s6c');
    }
  });

  test('a view over a v1 table → NO-GO; a report definition naming one → NO-GO', async () => {
    await conn.query('CREATE VIEW v_s6c AS SELECT id FROM assistant_chats');
    try {
      const log = [];
      const r = await S.run(conn, { log: (x) => log.push(x), registry: RETIRED() });
      expect(r.state).toBe('blocked');
      expect(log.join('\n')).toMatch(/view v_s6c/);
    } finally {
      await conn.query('DROP VIEW v_s6c');
    }
    await conn.query("INSERT INTO report_definitions (id, sql_text) VALUES (99, 'SELECT COUNT(*) FROM `assistant_chats`')");
    try {
      const log = [];
      const r = await S.run(conn, { log: (x) => log.push(x), registry: RETIRED() });
      expect(r.state).toBe('blocked');
      expect(log.join('\n')).toMatch(/report_definitions: 1 row/);
    } finally {
      await conn.query('DELETE FROM report_definitions WHERE id = 99');
    }
    expect((await S.run(conn, { ...quiet, registry: RETIRED() })).state).toBe('check');
  });

  test('lock_wait_timeout = 5 is real and the DROP is atomic: a transaction that read `users` fails --apply fast, archive written, ALL THREE tables standing', async () => {
    const other = await mysql.createConnection({ host: TWIN.config.host, port: TWIN.config.port, user: (TWIN.config.user || 'root'),
      password: TWIN.config.password, database: TWIN.config.database, timezone: 'Z' });
    const file = path.join(dir, 'locked.json');
    try {
      await other.beginTransaction();
      await other.query('SELECT COUNT(*) FROM users');   // a shared metadata lock on the FK PARENT until commit — blocks the ledger's and the chats' drop, not the messages'
      const t0 = Date.now();
      await expect(S.run(conn, { ...quiet, registry: RETIRED(), apply: true, archiveFile: file })).rejects.toThrow(/Lock wait timeout/);
      expect(Date.now() - t0).toBeLessThan(30_000);
      expect(fs.existsSync(file)).toBe(true);     // the archive is written before the DROP
      expect(await tablesPresent()).toEqual(['assistant_action_ledger', 'assistant_chat_messages', 'assistant_chats']);   // ONE statement: all stand
      const [[m0]] = await conn.query('SELECT COUNT(*) AS n FROM assistant_chat_messages');
      expect(Number(m0.n)).toBe(7);
      expect((await settingsRows()).length).toBe(26);
    } finally {
      await other.rollback().catch(() => {});
      await other.end().catch(() => {});
    }
    // the failed run's connection is still usable: the lock is gone, CHECK is GO
    expect((await S.run(conn, { ...quiet, registry: RETIRED() })).state).toBe('check');
  });

  test('--apply: archive first, ONE DROP, delete exactly the retired rows, verify; second run a no-op; the archive restores', async () => {
    const file = path.join(dir, 'casey_v1.json');
    const log = [];
    const r = await S.run(conn, { log: (x) => log.push(x), registry: RETIRED(), apply: true, archiveFile: file });
    expect(r).toMatchObject({ ok: true, state: 'applied-now', archive: file });
    expect(log.join('\n')).toMatch(/✓ DROP TABLE `assistant_chat_messages`, `assistant_action_ledger`, `assistant_chats`/);
    expect(log.join('\n')).toMatch(/archived 7 assistant_chat_messages, 2 assistant_action_ledger, 3 assistant_chats and 24 settings row/);
    expect(await tablesPresent()).toEqual([]);
    const left = await settingsRows();
    expect(left.map((x) => x.key)).toEqual(['casey_v2_model', 'firm_name']);
    const [[u]] = await conn.query('SELECT COUNT(*) AS n FROM users');
    expect(Number(u.n)).toBe(2);
    const [fk] = await conn.query("SELECT CONSTRAINT_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE() AND CONSTRAINT_NAME LIKE 'fk_assistant%'");
    expect(fk).toEqual([]);

    const a = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(a.tables.assistant_chat_messages.rows).toHaveLength(7);
    expect(a.tables.assistant_action_ledger.rows).toHaveLength(2);
    expect(a.tables.assistant_chats.rows).toHaveLength(3);
    expect(a.tables.assistant_chats.create).toMatch(/^CREATE TABLE `assistant_chats` \(/);
    expect(a.tables.assistant_chat_messages.create).toMatch(/CONSTRAINT `fk_assistant_chat_messages_chat`/);
    expect(a.tables.assistant_chat_messages.rows[0].payload).toEqual({ n: 1 });
    expect(a.app_settings).toHaveLength(24);
    expect(a.app_settings.find((x) => x.key === 'casey_v2_enabled').value).toBe('1');

    const r2 = await S.run(conn, { ...quiet, registry: RETIRED(), apply: true, archiveFile: path.join(dir, 'second.json') });
    expect(r2).toMatchObject({ ok: true, state: 'applied' });
    expect(fs.existsSync(path.join(dir, 'second.json'))).toBe(false);

    // ROLLBACK from the archive: parents first, then rows
    for (const t of ['assistant_chats', 'assistant_action_ledger', 'assistant_chat_messages']) await conn.query(a.tables[t].create);
    for (const t of ['assistant_chats', 'assistant_action_ledger', 'assistant_chat_messages']) {
      for (const row of a.tables[t].rows) {
        const cols = Object.keys(row);
        const vals = cols.map((c) => (row[c] !== null && typeof row[c] === 'object' && !(row[c] instanceof Date) ? JSON.stringify(row[c]) : row[c]));
        await conn.query(`INSERT INTO \`${t}\` (${cols.map((c) => `\`${c}\``).join(',')}) VALUES (${cols.map(() => '?').join(',')})`, vals);
      }
    }
    for (const row of a.app_settings) await conn.query('INSERT INTO app_settings (`key`, `value`, is_secret) VALUES (?, ?, ?)', [row.key, row.value, row.is_secret]);
    const [[m]] = await conn.query('SELECT (SELECT COUNT(*) FROM assistant_chats) c, (SELECT COUNT(*) FROM assistant_chat_messages) m, (SELECT COUNT(*) FROM assistant_action_ledger) l');
    expect([Number(m.c), Number(m.m), Number(m.l)]).toEqual([3, 7, 2]);
    expect((await settingsRows()).length).toBe(26);
    expect((await S.run(conn, { ...quiet, registry: RETIRED() })).state).toBe('check');
  });
});
