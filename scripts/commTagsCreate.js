#!/usr/bin/env node
// scripts/commTagsCreate.js
//
/**
 * Migadu-native T2 — tags on a conversation: three new tables.
 * Record: ref/migrations/2026-12-31_comm_tags.sql (the same statements).
 *
 *   1. comm_tags        the firm's one shared list of tags
 *   2. comm_tag_links   which conversation carries which tag now
 *   3. comm_tag_events  who put a tag on or took it off, and when (append-only)
 *
 * CREATE TABLE only: no existing table is read for data or altered. No foreign
 * key: a conversation is a key, not a row, and its messages may be pruned.
 *
 *   node scripts/tenants.js migrate scripts/commTagsCreate.js            # CHECK, every tenant (read-only)
 *   node scripts/tenants.js migrate scripts/commTagsCreate.js --apply
 *
 * DEPLOY ORDER: this first, then the backend. A backend that came first reads
 * mail as before, with no tags and a [commTags] warning per page; the tag
 * list, setting, removing and filtering by a tag answer 500, nothing written.
 *
 * ONE connection, lock_wait_timeout 5, no app module. A rerun creates only
 * what is absent. A table of one of these names with any other shape or
 * comment is a NO-GO before anything is created, never altered. Ends on ONE
 * GO / NO-GO line.
 */
'use strict';

const path = require('path');
const { tableState, normType } = require('./mcpOauthP1a1Migrate');   // the read-back of one table against a shape (information_schema only)

const GC = 'utf8mb4_general_ci';
const TEXT = `CHARACTER SET utf8mb4 COLLATE ${GC}`;
const KIND_COMMENT = 'What sort of conversation conv_key names: email | message | phone (services/commTagService.js). App-validated';
const KEY_COMMENT = 'The conversation. email: mail_messages.thread_key, as stored (same collation, so two keys that are one conversation to the mail list are one here). '
  + 'message: mail_messages.id in digits, for a message with no thread_key — it is its own conversation; a kind of its own because a sender chooses the text of a thread_key. '
  + 'phone (not written yet): phone_event_log.line_number, a vertical bar, other_party. No FK: the messages may be pruned';

const TABLES = Object.freeze([
  {
    name: 'comm_tags',
    comment: 'The firm\'s one shared list of conversation tags (Comms). Everyone sees every tag; any signed-in person may add one. Never deleted or renamed by the app today. Separate from Gmail labels (mail_messages.gmail_labels)',
    columns: [
      { name: 'id', type: 'int', notNull: true, auto: true, comment: 'Surrogate key' },
      { name: 'name', type: 'varchar(30)', notNull: true, comment: 'As typed, trimmed, 1–30 characters, at least one of them visible and none hidden (app-validated). Unique without regard to letter case or accents; general_ci also holds any two emoji equal, so a fire and a rocket before the same word are one name' },
      { name: 'colour', type: 'varchar(16)', notNull: true, comment: 'A key of the fixed palette in lib/commTagPalette.js, never CSS. The page paints a key it does not know as gray' },
      { name: 'created_by', type: 'tinyint', notNull: true, comment: 'users.user of the person who added it to the list' },
      { name: 'created_at', type: 'datetime', notNull: true, dflt: 'CURRENT_TIMESTAMP', comment: 'When it was added (UTC)' },
    ],
    indexes: { PRIMARY: { cols: ['id'], unique: true }, uq_comm_tags_name: { cols: ['name'], unique: true } },
  },
  {
    name: 'comm_tag_links',
    comment: 'The tags a conversation carries now: one row per conversation and tag, shared by everyone who can read the conversation. Taking a tag off deletes the row; comm_tag_events keeps who and when',
    columns: [
      { name: 'kind', type: 'varchar(10)', notNull: true, comment: KIND_COMMENT },
      { name: 'conv_key', type: 'varchar(512)', notNull: true, comment: KEY_COMMENT },
      { name: 'tag_id', type: 'int', notNull: true, comment: 'comm_tags.id' },
      { name: 'set_by', type: 'tinyint', notNull: true, comment: 'users.user of the person who put it on. Setting a tag that is already there changes nothing here' },
      { name: 'set_at', type: 'datetime', notNull: true, dflt: 'CURRENT_TIMESTAMP', comment: 'When it was put on (UTC)' },
    ],
    indexes: { PRIMARY: { cols: ['kind', 'conv_key', 'tag_id'], unique: true } },
  },
  {
    name: 'comm_tag_events',
    comment: 'Who put a tag on a conversation or took it off, and when: append-only, one row per real change, written in the same transaction as comm_tag_links. A repeat that changed nothing writes none',
    columns: [
      { name: 'id', type: 'bigint unsigned', notNull: true, auto: true, comment: 'Surrogate key; the order of events' },
      { name: 'kind', type: 'varchar(10)', notNull: true, comment: 'As comm_tag_links.kind' },
      { name: 'conv_key', type: 'varchar(512)', notNull: true, comment: 'As comm_tag_links.conv_key' },
      { name: 'tag_id', type: 'int', notNull: true, comment: 'comm_tags.id' },
      { name: 'action', type: 'varchar(10)', notNull: true, comment: 'set | removed. App-validated' },
      { name: 'user', type: 'tinyint', notNull: true, comment: 'users.user of the person who did it' },
      { name: 'at', type: 'datetime', notNull: true, dflt: 'CURRENT_TIMESTAMP', comment: 'When (UTC)' },
    ],
    indexes: { PRIMARY: { cols: ['id'], unique: true }, idx_comm_tag_events_conv: { cols: ['kind', 'conv_key', 'id'], unique: false } },
  },
]);

const lit = (s) => `'${s.replace(/\\/g, '\\\\').replace(/'/g, "''")}'`;
const isText = (c) => c.type.startsWith('varchar');
const cols = (list) => list.map((c) => `\`${c}\``).join(', ');

function createSql(t) {
  const lines = t.columns.map((c) => `  \`${c.name}\` ${c.type}${isText(c) ? ` ${TEXT}` : ''} NOT NULL${c.auto ? ' AUTO_INCREMENT' : ''}${c.dflt ? ` DEFAULT ${c.dflt}` : ''}\n    COMMENT ${lit(c.comment)}`);
  for (const [name, ix] of Object.entries(t.indexes)) {
    lines.push(name === 'PRIMARY' ? `  PRIMARY KEY (${cols(ix.cols)})` : `  ${ix.unique ? 'UNIQUE ' : ''}KEY \`${name}\` (${cols(ix.cols)})`);
  }
  return `CREATE TABLE \`${t.name}\` (\n${lines.join(',\n')}\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=${GC}\n  COMMENT=${lit(t.comment)}`;
}

/** What the table must read back as (scripts/mcpOauthP1a1Migrate.js tableState). */
const shapeOf = (t) => ({
  comment: t.comment,
  columns: t.columns.map((c) => ({
    name: c.name, type: c.type, nullable: 'NO', dflt: c.dflt || null, coll: isText(c) ? GC : null,
    extra: c.auto ? 'auto_increment' : c.dflt ? 'DEFAULT_GENERATED' : '', comment: c.comment,
  })),
  indexes: t.indexes,
  fks: {},
});

/** What tableState does not read of an index: a key over the first characters of a column only (SUB_PART), or one the optimizer is told to ignore. */
async function indexProblems(conn, table) {
  const [rows] = await conn.query(`SELECT INDEX_NAME AS name, COLUMN_NAME AS col, SUB_PART AS part, IS_VISIBLE AS visible
      FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`, [table]);
  return rows.flatMap((r) => [
    ...(r.part == null ? [] : [`${table}: index ${r.name} holds only the first ${r.part} characters of ${r.col}, expected all of it`]),
    ...(r.visible === 'YES' ? [] : [`${table}: index ${r.name} is invisible`]),
  ]);
}

/** The names of the tables that are absent. Throws on one of another shape. */
async function state(conn) {
  const missing = [];
  const problems = [];
  for (const t of TABLES) {
    const st = await tableState(conn, t.name, shapeOf(t));
    if (!st.exists) missing.push(t.name);
    problems.push(...st.problems, ...await indexProblems(conn, t.name));
  }
  if (problems.length) throw new Error(`a table is there with another shape:\n  ${problems.join('\n  ')}`);
  return missing;
}

async function run(conn, { apply = false, say = console.log } = {}) {
  await conn.query('SET SESSION lock_wait_timeout = 5');
  const [[u]] = await conn.query("SELECT COLUMN_TYPE AS type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'user'");
  if (!u) throw new Error('users.user is not here: not a YisraCase schema');
  if (normType(u.type) !== 'tinyint') throw new Error(`users.user is ${u.type}, expected tinyint: the columns that hold a person's id would not fit it`);
  const missing = await state(conn);
  say(`tables to create: ${missing.join(', ') || 'none'}`);
  if (!missing.length) { say('\nGO — the three tables are in place as expected; nothing to do.'); return { ok: true, changed: [] }; }
  if (!apply) { say('\nGO — CHECK passed, nothing written. --apply creates what is named above and nothing else.'); return { ok: true, changed: [] }; }
  const changed = [];
  for (const t of TABLES.filter((x) => missing.includes(x.name))) {
    await conn.query(createSql(t));
    changed.push(t.name);
    say(`  ✓ ${t.name} created`);
  }
  const still = await state(conn);
  if (still.length) throw new Error(`after the CREATEs something is still absent: ${still.join(', ')}`);
  say('\nGO — the three tables are in place and read back as written.');
  return { ok: true, changed };
}

module.exports = { run, state, TABLES, createSql };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const argv = process.argv.slice(2);
  if (argv.some((a) => a !== '--apply') || argv.length > 1) {
    console.log(`Unknown arguments: ${argv.join(' ')}\n\nNO-GO — pass nothing (CHECK) or --apply. Nothing was changed.`);
    process.exit(1);
  }
  (async () => {
    let conn;
    try {
      const proxy = await ensureSqlProxy();
      if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      for (const k of ['host', 'user', 'database']) {
        if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
      }
      if (process.env.password == null) throw new Error('missing env var "password" (is .env present?)');
      conn = mysql.createConnection({
        host: process.env.host, port: process.env.port ? Number(process.env.port) : undefined,
        user: process.env.user, password: process.env.password,
        database: process.env.database, timezone: 'Z', connectTimeout: 15_000,
      }).promise();
      const r = await run(conn, { apply: argv.length === 1 });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — stopped. A ✓ above is what landed; rerun to resume.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}
