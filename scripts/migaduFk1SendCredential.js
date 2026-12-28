#!/usr/bin/env node
// scripts/migaduFk1SendCredential.js
//
/**
 * Migadu-native FK1 — a sender a mailbox sends through cannot be deleted under
 * it, whatever tries: a foreign key from mailboxes.send_credential_id to
 * email_credentials.id. One statement (ref/migrations/
 * 2026-12-28_migadu_fk1_mailbox_send_credential.sql holds the same text;
 * tests/migaduFk1.migrate.test.js keeps the two together):
 *
 *   ALTER TABLE mailboxes ADD KEY idx_mailboxes_send_credential (send_credential_id),
 *     ADD CONSTRAINT fk_mailboxes_send_credential FOREIGN KEY (send_credential_id)
 *     REFERENCES email_credentials (id) ON DELETE RESTRICT
 *
 * THE INDEX IS NAMED. A foreign key needs one on its column; left out, MySQL
 * makes it and gives it the constraint's name. Named, it is what the schema
 * dump calls it by house style. It is left out of the statement only when the
 * column already leads an index: that one serves.
 *
 * foreign_key_checks STAYS ON, so the server itself checks every link as it
 * adds the key (a link that went dangling after this script's own count fails
 * the ALTER, and nothing is added). That makes it a table copy: mailboxes held
 * 17 rows on 2026-12-28, and writes to it wait for that moment.
 *
 * NO DATA IS WRITTEN. A mailbox linked to a sender that does not exist is a
 * NO-GO that lists the mailbox id and the id it names; which sender it should
 * have, or none, is a person's decision, never this script's.
 *
 * DEPLOY ORDER: either way round. Without the key the slice's code runs as it
 * did: what it adds answers three errors that only the key brings (a refused
 * delete, a refused link, a deadlock between the two). With the key and the code
 * before it, such a race is a 500 instead of a plain refusal; the data is right
 * in both.
 *
 * USAGE (repo root, .env reaches production — same setup as npm run db:ref):
 *   node scripts/migaduFk1SendCredential.js           # CHECK — read-only, prints the plan
 *   node scripts/migaduFk1SendCredential.js --apply   # add the key, verify it
 *
 * Both end with ONE line: GO or NO-GO, naming the next command. RE-RUNNABLE:
 * every run reads the live state first, and a key already there as written is
 * "nothing to do". A key of that name, or another key on that column, in any
 * other shape is a NO-GO, never altered. One connection, lock_wait_timeout 5:
 * an ALTER queued behind a long transaction would stall every query on the
 * table for as long as it waited, and the global default is a year.
 */
'use strict';

const SELF = 'node scripts/migaduFk1SendCredential.js';
const CHILD = 'mailboxes';
const COLUMN = 'send_credential_id';
const PARENT = 'email_credentials';
const FK = 'fk_mailboxes_send_credential';
const INDEX = 'idx_mailboxes_send_credential';

const ADD_INDEX = `ADD KEY ${INDEX} (${COLUMN})`;
const ADD_FK = `ADD CONSTRAINT ${FK} FOREIGN KEY (${COLUMN}) REFERENCES ${PARENT} (id) ON DELETE RESTRICT`;
const alterSql = (withIndex) => `ALTER TABLE ${CHILD} ${withIndex ? `${ADD_INDEX}, ` : ''}${ADD_FK}`;
const ALTER = alterSql(true);

/** Both tables and both columns, live → { lines, problems } (no problem = the key can be made of them). */
async function baseState(conn) {
  const lines = [];
  const problems = [];
  const [tables] = await conn.query(
    `SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_TYPE = 'BASE TABLE' AND TABLE_NAME IN (?, ?)`, [CHILD, PARENT]);
  for (const name of [CHILD, PARENT]) {
    const t = tables.find((x) => x.name === name);
    if (!t) problems.push(`the table ${name} does not exist in this database`);
    else if (t.engine !== 'InnoDB') problems.push(`${name} is ${t.engine}, not InnoDB — it holds no foreign key`);
  }
  const [cols] = await conn.query(
    `SELECT TABLE_NAME AS tbl, LOWER(COLUMN_TYPE) AS type, IS_NULLABLE AS nullable, COLUMN_KEY AS k
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND ((TABLE_NAME = ? AND COLUMN_NAME = ?) OR (TABLE_NAME = ? AND COLUMN_NAME = 'id'))`,
    [CHILD, COLUMN, PARENT]);
  const child = cols.find((c) => c.tbl === CHILD);
  const parent = cols.find((c) => c.tbl === PARENT);
  if (!child) problems.push(`${CHILD}.${COLUMN} does not exist`);
  if (!parent) problems.push(`${PARENT}.id does not exist`);
  if (child && parent) {
    const same = child.type === parent.type;
    lines.push(`${CHILD}.${COLUMN} is ${child.type}, ${PARENT}.id is ${parent.type}: ${same ? 'they match' : 'they do NOT match'}`);
    if (!same) problems.push('the two columns have different types: a foreign key needs the same one');
    if (child.nullable !== 'YES') problems.push(`${CHILD}.${COLUMN} is NOT NULL — a mailbox that sends through nothing is NULL`);
    if (parent.k !== 'PRI') problems.push(`${PARENT}.id is not the primary key`);
  }
  return { lines, problems };
}

/** The key, live → { exists, problems }: absent, or there and compared with what this script adds. */
async function keyState(conn) {
  const [rows] = await conn.query(
    `SELECT k.CONSTRAINT_NAME AS name, k.TABLE_NAME AS tbl, k.COLUMN_NAME AS col,
            k.REFERENCED_TABLE_SCHEMA = DATABASE() AS here, k.REFERENCED_TABLE_NAME AS ref, k.REFERENCED_COLUMN_NAME AS refcol,
            r.DELETE_RULE AS del, r.UPDATE_RULE AS upd
       FROM information_schema.KEY_COLUMN_USAGE k
       JOIN information_schema.REFERENTIAL_CONSTRAINTS r
         ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME
      WHERE k.CONSTRAINT_SCHEMA = DATABASE() AND k.REFERENCED_TABLE_NAME IS NOT NULL
        AND (k.CONSTRAINT_NAME = ? OR (k.TABLE_NAME = ? AND k.COLUMN_NAME = ?))
      ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`, [FK, CHILD, COLUMN]);
  const problems = [];
  const said = (r) => `${r.name}: ${r.tbl}.${r.col} → ${Number(r.here) === 1 ? '' : 'another database\'s '}${r.ref}.${r.refcol}, ON DELETE ${r.del}, ON UPDATE ${r.upd}`;
  const ours = rows.filter((r) => r.name === FK);
  // ON UPDATE is not written, which reads back as NO ACTION; to InnoDB that and RESTRICT are one rule.
  const right = (r) => r.tbl === CHILD && r.col === COLUMN && Number(r.here) === 1 && r.ref === PARENT && r.refcol === 'id'
    && r.del === 'RESTRICT' && ['NO ACTION', 'RESTRICT'].includes(r.upd);
  if (ours.some((r) => !right(r))) problems.push(...ours.map((r) => `a key of this name is there with another definition — ${said(r)}`));
  problems.push(...rows.filter((r) => r.name !== FK).map((r) => `another foreign key is on that column — ${said(r)}`));
  return { exists: ours.length > 0, problems };
}

/** What indexes the column, live → { leads: the index it leads, or null; problems }. */
async function indexState(conn) {
  const [rows] = await conn.query(
    `SELECT INDEX_NAME AS name, SEQ_IN_INDEX AS seq, COLUMN_NAME AS col FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND (COLUMN_NAME = ? OR INDEX_NAME = ?)
      ORDER BY INDEX_NAME, SEQ_IN_INDEX`, [CHILD, COLUMN, INDEX]);
  const lead = rows.find((r) => r.col === COLUMN && Number(r.seq) === 1);
  const taken = !lead && rows.some((r) => r.name === INDEX);
  return { leads: lead ? lead.name : null, problems: taken ? [`an index named ${INDEX} is there on other columns`] : [] };
}

/** Links to a sender that does not exist → [{ id, link }]. Ids only: an address is no use to the decision. */
async function orphans(conn) {
  const [rows] = await conn.query(
    `SELECT m.id AS id, m.${COLUMN} AS link FROM ${CHILD} m LEFT JOIN ${PARENT} e ON e.id = m.${COLUMN}
      WHERE m.${COLUMN} IS NOT NULL AND e.id IS NULL ORDER BY m.id`);
  return rows;
}

/** CHECK (apply:false) or add + verify (apply:true). → { ok, line, added } */
async function run(conn, { apply = false, say = console.log } = {}) {
  let added = false;
  const end = (ok, line) => { say(line); return { ok, line, added }; };
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 5');
  await conn.query('SET SESSION innodb_lock_wait_timeout = 5');
  await conn.query('SET SESSION foreign_key_checks = 1');
  const [[who]] = await conn.query('SELECT CURRENT_USER() AS cu, DATABASE() AS db, VERSION() AS v');
  say(`\n=== Migadu-native FK1 — ${CHILD}.${COLUMN} → ${PARENT}.id — ${apply ? 'APPLY' : 'CHECK (read-only)'} ===\n`);
  say(`database ${who.db} on MySQL ${who.v}, connected as ${who.cu}`);

  const base = await baseState(conn);
  base.lines.forEach((x) => say(`  · ${x}`));
  if (base.problems.length) {
    base.problems.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the database is not in a state this script expects (above). Nothing was changed.');
  }

  const key = await keyState(conn);
  const index = await indexState(conn);
  const wrong = [...key.problems, ...(key.exists ? [] : index.problems)];
  say(`${FK}: ${key.problems.length ? 'NOT as expected' : key.exists ? 'present, as expected' : 'absent — to do: add'}`);
  say(`index on ${COLUMN}: ${index.leads || 'none'}`);
  if (wrong.length) {
    wrong.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — a key or an index is there in another shape (above); this script never alters one. Nothing was changed.');
  }

  const [[n]] = await conn.query(`SELECT COUNT(*) AS boxes, COUNT(${COLUMN}) AS linked FROM ${CHILD}`);
  const lost = await orphans(conn);
  say(`mailboxes: ${n.boxes}, linked to a sender: ${n.linked}, linked to one that does not exist: ${lost.length}`);
  if (lost.length) {
    lost.forEach((r) => say(`  ✗ mailbox ${r.id} names sender ${r.link}, which does not exist`));
    return end(false, `NO-GO — ${lost.length} mailbox${lost.length === 1 ? ' names a sender that does' : 'es name senders that do'} not exist (above). Choose a sender for each, or switch its sending off, then run ${SELF} again. Nothing was changed.`);
  }
  if (key.exists) return end(true, 'GO — nothing to do: the foreign key is in place as expected.');

  const sql = alterSql(!index.leads);
  if (!apply) {
    say(`\nPlan (1 statement):\n${sql};\n`);
    return end(true, `GO — CHECK passed, nothing written. Next: ${SELF} --apply`);
  }

  try {
    await conn.query(sql);
  } catch (err) {
    return end(false, `NO-GO — adding ${FK} failed: ${err.code || ''} ${err.message}. A failed ALTER adds nothing. Re-run ${SELF} (CHECK), then --apply.`);
  }
  added = true;
  say(`  ✓ added ${FK}`);

  const after = await keyState(conn);
  const left = [...after.problems, ...(after.exists ? [] : [`${FK} is still absent`])];
  const afterIndex = await indexState(conn);
  if (!afterIndex.leads) left.push(`no index leads with ${COLUMN}`);
  if (left.length) {
    left.forEach((x) => say(`  ✗ ${x}`));
    return end(false, 'NO-GO — the result does not verify (above). Paste this output to Claude.');
  }
  say(`  ✓ verified: ${CHILD}.${COLUMN} → ${PARENT}.id, ON DELETE RESTRICT, on the index ${afterIndex.leads}`);
  return end(true, 'GO — migration applied. Next: land + deploy migadu-native FK1 if it is not live yet (any commit regenerates ref/database.sql).');
}

module.exports = { run, baseState, keyState, indexState, orphans, alterSql, ALTER, FK, INDEX };

// ─────────────────────────────────────────────────────────────
// CLI
// ─────────────────────────────────────────────────────────────

if (require.main === module) {
  const path = require('path');
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const argv = process.argv.slice(2);
  if (argv.some((a) => a !== '--apply') || argv.length > 1) {
    console.log(`Unknown flags: ${argv.join(' ')}\n\nNO-GO — pass nothing (CHECK) or --apply. Nothing was changed.`);
    process.exit(1);
  }
  const apply = argv[0] === '--apply';
  (async () => {
    let conn;
    try {
      const proxy = await ensureSqlProxy();
      if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
      for (const k of ['host', 'user', 'password', 'database']) {
        if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
      }
      conn = mysql.createConnection({
        host: process.env.host, user: process.env.user, password: process.env.password,
        database: process.env.database, timezone: 'Z', connectTimeout: 15_000,
      }).promise();
      const r = await run(conn, { apply });
      process.exitCode = r.ok ? 0 : 1;
    } catch (err) {
      console.log(`\n${err.message}\n\nNO-GO — could not ${conn ? 'finish' : 'connect'}. Nothing was changed unless a line above says ✓.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}
