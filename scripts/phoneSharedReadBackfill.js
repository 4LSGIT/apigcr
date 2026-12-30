#!/usr/bin/env node
// scripts/phoneSharedReadBackfill.js
//
/**
 * Migadu-native E3b — the SHARED rows of phone_read_state, from the rows of the
 * people who read the texts and calls while read state was one person's own.
 * The rows whose user is -1 (SHARED_READER in lib/mailReadState.js; spelled out
 * here, a test holds the two equal, so this file loads no app module) decide
 * read / unread for everyone. This writes shared rows and nothing else: no
 * person's row is written, changed or deleted.
 *
 *   node scripts/tenants.js migrate scripts/phoneSharedReadBackfill.js            # CHECK, every tenant (read-only)
 *   node scripts/tenants.js migrate scripts/phoneSharedReadBackfill.js --apply    # write
 *
 * THE RULE: read by anybody = read for everyone. How far one person has read a
 * conversation is the rule of the code before E3b: their own row for it when
 * there is one (0 in it = marked unread by hand), else the larger of their row
 * for the line (Mark all read) and their global row, else 0. A conversation is
 * read for everyone through the LARGEST of those; one person's hand-marked
 * unread loses to anybody else's read, and stands when everybody has it unread.
 * The rows that say so:
 *   global        the largest global row of anybody;
 *   line          the largest row anybody has for that line, when it is above
 *                 the shared global one;
 *   conversation  for a conversation somebody has a row of their own for, when
 *                 its value is not what the shared line / global rows give it.
 *                 It may be LOWER than they are: the person whose Mark all read
 *                 made the line's row had marked this one unread since.
 * A shared row's read_at is the newest read_at of the people's rows it came
 * from, not the time of the run (WHEN needs it).
 *
 * WHEN. Once BEFORE the backend deploys: the code before E3b binds a real user
 * id in every statement on this table, so it does not see these rows. And once
 * RIGHT AFTER the deploy, the same command, for what people read through the
 * old code in between. Every run reconciles, so more runs do no harm:
 *   - a run only ever RAISES a shared value, never lowers one;
 *   - a conversation with a shared row is raised only by a person's row written
 *     AFTER that shared row. The new code writes the person's row first and the
 *     shared one second, so its own marks never qualify: a conversation
 *     somebody marked unread through it stays unread, and the run counts it.
 *
 * WHAT A RUN CANNOT PUT RIGHT, all of it only between the first run and the
 * deploy. The first leaves a conversation read that somebody wanted unread, the
 * others one unread that somebody had read; Mark unread / opening it settles each:
 *   - marked UNREAD through the old code after the first run: it stays read for
 *     everyone. The old code changes only that person's row, which looks the
 *     same as a hand-marked unread that lost to another person's read;
 *   - read through the old code and then marked through the new code by somebody
 *     whose page had not yet shown the newest text: the new mark stands;
 *   - read through the old code in the same second as the shared row's time.
 *
 * CHECK (default) prints the people's rows and the shared rows by level and what
 * would be written. --apply writes in ONE transaction that first locks the
 * shared global row, as every mark of the new code does, and recomputes inside
 * it: before it commits, a second look must find nothing left to write, else it
 * rolls back. A stopped run wrote all of it or nothing. ONE connection from the
 * environment, session UTC, lock_wait_timeout and innodb_lock_wait_timeout 10.
 * Ends on ONE GO / NO-GO line.
 */
'use strict';

const path = require('path');

const SHARED_READER = -1; // = lib/mailReadState.js (tests/phoneSharedRead.mysql.test.js)
const ALL = '*';
const LEVELS = ['global', 'line', 'conversation'];
const levelOf = (line, party) => (line === ALL ? 'global' : party === ALL ? 'line' : 'conversation');

/** Every row of the table as { user, line, party, value, at }. */
async function readTable(conn) {
  const [rows] = await conn.query(
    `SELECT user, line_number, other_party, read_through_id, DATE_FORMAT(read_at, '%Y-%m-%d %H:%i:%s') AS at
       FROM phone_read_state ORDER BY user, line_number, other_party`);
  return rows.map((r) => ({ user: Number(r.user), line: String(r.line_number), party: String(r.other_party), value: Number(r.read_through_id), at: String(r.at) }));
}

/** What the rule says, from the rows alone: { writes: [{level, line, party, value, at}], kept_unread, lost_unread }. */
function plan(rows) {
  const key = (line, party) => `${line}|${party}`;
  const shared = new Map();
  const people = new Map(); // user → Map key → row
  for (const r of rows) {
    if (r.user === SHARED_READER) { shared.set(key(r.line, r.party), r); continue; }
    if (!people.has(r.user)) people.set(r.user, new Map());
    people.get(r.user).set(key(r.line, r.party), r);
  }
  const own = rows.filter((r) => r.user !== SHARED_READER);
  const valueOf = (m, k) => (m.get(k) ? m.get(k).value : 0);
  const writes = [];

  // the two baselines: the largest anybody has, never below what is there
  const newest = (list) => list.reduce((a, r) => (r.at > a ? r.at : a), '');
  const curGlobal = valueOf(shared, key(ALL, ALL));
  const globals = own.filter((r) => r.line === ALL && r.party === ALL);
  const global = Math.max(curGlobal, ...globals.map((r) => r.value));
  if (global > curGlobal) writes.push({ level: 'global', line: ALL, party: ALL, value: global, at: newest(globals) });
  const lineValue = new Map();
  for (const line of new Set(rows.filter((r) => r.line !== ALL).map((r) => r.line))) {
    const cur = valueOf(shared, key(line, ALL));
    const theirs = own.filter((r) => r.line === line && r.party === ALL);
    const top = Math.max(0, ...theirs.map((r) => r.value));
    const raise = top > Math.max(cur, global);
    lineValue.set(line, raise ? top : cur);
    if (raise) writes.push({ level: 'line', line, party: ALL, value: top, at: newest(theirs) });
  }

  // each conversation somebody, or the shared state, has a row of its own for
  let keptUnread = 0;
  let lostUnread = 0;
  const seen = new Set();
  for (const r of rows) {
    const k = key(r.line, r.party);
    if (levelOf(r.line, r.party) !== 'conversation' || seen.has(k)) continue;
    seen.add(k);
    const row = shared.get(k);
    const now = row ? row.value : Math.max(valueOf(shared, key(r.line, ALL)), curGlobal);
    let value = now;
    let blocked = 0;
    let at = '';
    for (const m of people.values()) {
      const l = m.get(key(r.line, ALL));
      const g = m.get(key(ALL, ALL));
      const decider = m.get(k) || (l && (!g || l.value >= g.value) ? l : g);
      if (!decider) continue;
      if (row && decider.at <= row.at) { blocked = Math.max(blocked, decider.value); continue; } // what the shared row says came later
      if (decider.at > at) at = decider.at;
      value = Math.max(value, decider.value);
    }
    const base = Math.max(lineValue.get(r.line), global);
    if (row ? value > row.value : value !== base) writes.push({ level: 'conversation', line: r.line, party: r.party, value, at });
    if (row && row.value === 0 && value === 0 && blocked > 0) keptUnread += 1;
    if (!row && value > 0 && own.some((x) => key(x.line, x.party) === k && x.value === 0)) lostUnread += 1;
  }
  return { writes, kept_unread: keptUnread, lost_unread: lostUnread };
}

const perLevel = (list) => LEVELS.map((n) => `${n} ${list.filter((x) => (x.level || levelOf(x.line, x.party)) === n).length}`).join(', ');

/** CHECK (apply:false) or write (apply:true). → { ok, line, written } */
async function run(conn, { apply = false, say = console.log } = {}) {
  const done = (ok, line, written = 0) => { say(`\n${line}`); return { ok, line, written }; };
  await conn.query("SET SESSION time_zone = '+00:00'");
  await conn.query('SET SESSION lock_wait_timeout = 10');
  await conn.query('SET SESSION innodb_lock_wait_timeout = 10');
  await conn.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');

  const rows = await readTable(conn);
  const own = rows.filter((r) => r.user !== SHARED_READER);
  const first = plan(rows);
  say(`people with rows: ${new Set(own.map((r) => r.user)).size}`);
  say(`their rows: ${perLevel(own)}`);
  say(`shared rows present: ${perLevel(rows.filter((r) => r.user === SHARED_READER))}`);
  say(`shared rows to write: ${perLevel(first.writes)}`);
  say(`conversations one person marked unread and another had read (read for everyone): ${first.lost_unread}`);
  say(`conversations marked unread for everyone since they were read (left unread): ${first.kept_unread}`);

  const again = 'Run the same command once more right after the backend is deployed.';
  if (!first.writes.length) return done(true, `GO — nothing to write. ${again}`);
  if (!apply) return done(true, `GO — CHECK passed, nothing written. --apply writes ${first.writes.length} shared row(s).`);

  let written = 0;
  await conn.beginTransaction();
  try {
    await conn.query(
      `INSERT INTO phone_read_state (user, line_number, other_party, read_through_id, read_at)
       VALUES (?, '*', '*', 0, '2000-01-01 00:00:00')
       ON DUPLICATE KEY UPDATE read_through_id = read_through_id`, [SHARED_READER]);
    for (const w of plan(await readTable(conn)).writes) {
      await conn.query(
        `INSERT INTO phone_read_state (user, line_number, other_party, read_through_id, read_at) VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE read_through_id = ?, read_at = ?`,
        [SHARED_READER, w.line, w.party, w.value, w.at, w.value, w.at]);
      written += 1;
    }
    const left = plan(await readTable(conn)).writes;
    if (left.length) {
      await conn.rollback();
      return done(false, `NO-GO — ${left.length} shared row(s) were still not what the rule says after writing. Rolled back, nothing was changed.`);
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback().catch(() => {});
    throw err;
  }
  say(`  ✓ ${written} shared row(s) written`);
  say(`shared rows present: ${perLevel((await readTable(conn)).filter((r) => r.user === SHARED_READER))}`);
  return done(true, `GO — every conversation is read for everyone as far as anybody has read it. ${again}`, written);
}

module.exports = { run, plan, SHARED_READER };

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
      console.log(`\n${err.message}\n\nNO-GO — could not ${conn ? 'finish' : 'connect'}. Nothing was changed unless a line above says ✓.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
  })();
}
