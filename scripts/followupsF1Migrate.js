#!/usr/bin/env node
// scripts/followupsF1Migrate.js
//
/**
 * Follow-ups F1 — the schema, the settings rows and the job row behind the
 * follow-ups sweep (ref/FOLLOWUPS_DESIGN.md §4, §5, §13), and the dark
 * backfill. Four stages, in this order:
 *
 *   --apply              BEFORE the F1 code lands (SQL → backend): 1–4, 6 below
 *   (land + deploy the F1 code)
 *   --backfill-days 14   the dark backfill (the switch stays '0')
 *   --job                AFTER the deploy: 5 below — refused unless the LIVE
 *                        backend registers followup_sweep
 *   (set followup_sweep_enabled to 1 when the arc says so)
 *
 *   1. followup_items    — one row per party waiting on the firm (open_uniq:
 *                          at most one open / snoozed item per party).
 *   2. followup_events   — every state change of an item.
 *   3. followup_cursors  — one position per source; seeded at "now", so the
 *                          first tick reads only what arrives after this ran.
 *   4. KEY idx_ct_updated (updated_at, id) on comms_transcripts — the sweep's
 *                          keyset (without it the read is a full scan + filesort).
 *   5. scheduled_jobs row "Follow-ups Sweep" (idempotency_key followup_sweep),
 *      every 10 minutes — written ONLY by --job. A tick against a backend
 *      without the function throws "Unknown internal function", records a
 *      failed job_results row and raises an error-severity system alert (an
 *      IT email) every 10 minutes, so --apply never writes it. While the switch
 *      reads '0' a tick takes the lock, reads the settings and returns: no item,
 *      event or cursor is written.
 *   6. app_settings rows, seeded only where absent: followup_sweep_enabled '0'
 *      (dark), followup_mailbox_ids, followup_excluded_lines,
 *      followup_drop_labels, followup_drop_senders, followup_reply_call_min_s.
 *      The seed values are this firm's (SEED below) — data, not code.
 * The applied SQL is recorded in ref/migrations/2026-12-09_followups_f1.sql.
 *
 * --apply RUNS BEFORE the F1 code lands (SQL → backend): nothing reads these
 * tables or keys before then. followup_items / followup_events join lib/sqlGuard's
 * sensitive tier in the same slice; no grant change (not in the report manifest).
 *
 * USAGE (from a checkout of the COMMITTED sha, whose .env reaches production):
 *
 *   node scripts/followupsF1Migrate.js                     # CHECK — read-only, prints the plan
 *   node scripts/followupsF1Migrate.js --apply             # run it (resumable)
 *   node scripts/followupsF1Migrate.js --backfill-days 14  # the dark backfill (after --apply)
 *   node scripts/followupsF1Migrate.js --backfill-resume   # finish a backfill that stopped part-way
 *   node scripts/followupsF1Migrate.js --job               # the scheduled job (after the deploy)
 *
 * Each ends on ONE GO / NO-GO line naming the next command; CHECK prints which
 * stages are done. --apply reads the live state every time and does only what
 * is left; a table that exists with another shape stops it.
 *
 * --job refuses, writing nothing, unless the schema is complete, the switch
 * reads '0' (the job must arrive dark), and the live backend registers the
 * function: it reads the commit the live image was built from
 * (GET https://app.4lsg.com/api/version → commit) and asks THIS checkout's git
 * whether that commit defines followup_sweep in a file the registry loads (a
 * top-level lib/internal_functions/*.js, not index.js, not _-prefixed — the
 * rule in lib/internal_functions/index.js), on a line of its own. A live commit
 * this checkout has not fetched is refused too (git fetch, rerun). A row that
 * is already there is checked the same way before a GO — its fields AND the
 * live backend — so a leftover row never reads as done; a wrong one is a NO-GO
 * naming its id. scheduled_jobs.idempotency_key has no UNIQUE and no index:
 * nothing but this script's own check stops a duplicate row, so --job runs the
 * check and the INSERT under a named lock (GET_LOCK) — a second --job waits,
 * then finds the row — with innodb_lock_wait_timeout 5 on its connection.
 *
 * --backfill-days N moves the three cursors back N days and runs the sweep to
 * the end with the switch still off (runSweep force + untilCaughtUp), then
 * prints the counts by channel, state and close reason and every drop in
 * full. It refuses when followup_items already holds a row (a second backfill
 * would count everything twice) — the flag is the script's, never a
 * function parameter, so the recurring job can never start one. The check and
 * the cursor move run under the sweep's tick lock. A backfill that fails after
 * moving the cursors names --backfill-resume, which sweeps on from where it
 * stopped without moving or refusing anything.
 *
 * WHY A NODE SCRIPT ON ONE CONNECTION: lock_wait_timeout must reach the
 * ALTER on comms_transcripts (the summarize and transcribe sweeps write it
 * every 2 minutes; the global default is a year). The index is
 * ALGORITHM=INPLACE, LOCK=NONE, so a plan that would copy or lock the table
 * fails instead.
 */
'use strict';

const path = require('path');

const T_ITEMS = `CREATE TABLE \`followup_items\` (
  \`id\` int unsigned NOT NULL AUTO_INCREMENT,
  \`party_key\` varchar(300) NOT NULL COMMENT 'who is waiting: contact:<contacts.contact_id> when an ACTIVE contact_phones / contact_emails row (end_date IS NULL) holds the identifier, else phone:<10 digits>, else email:<lowercased bare address>. The sweep re-keys an unknown identifier that became a contact (event rekeyed) or folds it into the contact''s open item (close_reason merged)',
  \`contact_id\` int unsigned DEFAULT NULL COMMENT 'contacts.contact_id (FK by convention) when party_key is contact:<id>; NULL = an unknown number or address',
  \`case_id\` varchar(20) DEFAULT NULL COMMENT 'cases.case_id (FK by convention): the best linked matter. NULL until F2 links it',
  \`state\` varchar(10) NOT NULL DEFAULT 'open' COMMENT 'open | snoozed | done | dismissed — app-validated (services/followupSweepService.js STATES)',
  \`open_uniq\` varchar(300) GENERATED ALWAYS AS (if((\`state\` in (_utf8mb4'open',_utf8mb4'snoozed')),\`party_key\`,NULL)) VIRTUAL COMMENT 'GENERATED: party_key while open or snoozed, else NULL. UNIQUE uk_followup_open = at most ONE open item per party (the contact_phones.is_primary_uniq pattern): a racing second insert fails ER_DUP_ENTRY and the writer re-runs against the winner. Writers lock the open item with SELECT … WHERE open_uniq = ? FOR UPDATE',
  \`opened_at\` datetime NOT NULL COMMENT 'UTC: the first inbound''s time (mail LEAST(date, ingested_at), texts processed_at, calls raw_extra.started_at) — never log.log_date, which is firm-local naive',
  \`last_inbound_at\` datetime DEFAULT NULL COMMENT 'UTC: the latest inbound. An outbound later than this, sent outside YisraCase, closes the item replied',
  \`last_outbound_at\` datetime DEFAULT NULL COMMENT 'UTC: the latest outbound seen to the party while the item was open',
  \`channels\` set('email','sms','call','voicemail','web') NOT NULL DEFAULT '' COMMENT 'every channel the party used since the item opened; voicemail is marked from a transcript, never opens an item',
  \`inbound_count\` int unsigned NOT NULL DEFAULT '0' COMMENT 'inbound messages / calls since opened (a merge adds the loser''s)',
  \`category\` varchar(20) DEFAULT NULL COMMENT 'F2 triage: client | lead | counsel | court_trustee | vendor | staff | spam | personal | unknown. NULL = not triaged',
  \`needs_reply\` tinyint(1) DEFAULT NULL COMMENT 'F2 triage; NULL = not triaged',
  \`want\` varchar(255) DEFAULT NULL COMMENT 'F2 triage: one line, what the person wants (comms content — the table is in the sqlGuard sensitive tier)',
  \`suggested_action\` varchar(255) DEFAULT NULL COMMENT 'F2 triage: one line',
  \`priority\` varchar(16) DEFAULT NULL COMMENT 'F2 triage + rules',
  \`due_at\` datetime DEFAULT NULL COMMENT 'UTC; F2 rules / F5 the promised response time',
  \`owner_user_id\` tinyint DEFAULT NULL COMMENT 'users.user (FK by convention); F2 routing',
  \`snooze_until\` datetime DEFAULT NULL COMMENT 'UTC; set with state snoozed (F4). A new inbound re-opens a snoozed item and clears it',
  \`closed_at\` datetime DEFAULT NULL COMMENT 'UTC: when it closed (for replied, the reply''s own time)',
  \`closed_by\` tinyint DEFAULT NULL COMMENT 'users.user who closed it; NULL with closed_at set = the system',
  \`close_reason\` varchar(20) DEFAULT NULL COMMENT 'replied | manual | dismissed | no_reply_needed | merged — app-validated (CLOSE_REASONS)',
  \`ack_sent_at\` datetime DEFAULT NULL COMMENT 'UTC; F5 acknowledgement bookkeeping',
  \`ack_channel\` varchar(10) DEFAULT NULL COMMENT 'F5: email | sms',
  \`source_refs\` json DEFAULT NULL COMMENT 'the newest 10 sources: [{t: table, id, at: ISO UTC}], newest first',
  \`ai_call_id\` int DEFAULT NULL COMMENT 'ai_calls.id of the latest triage (F2)',
  \`triaged_at\` datetime DEFAULT NULL COMMENT 'UTC (F2)',
  \`triage_hash\` char(64) DEFAULT NULL COMMENT 'F2: hash of the triage inputs; re-triage only when it changes',
  \`created_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP,
  \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`id\`),
  UNIQUE KEY \`uk_followup_open\` (\`open_uniq\`),
  KEY \`idx_followup_state\` (\`state\`,\`last_inbound_at\`),
  KEY \`idx_followup_contact\` (\`contact_id\`),
  KEY \`idx_followup_case\` (\`case_id\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Follow-ups (ref/FOLLOWUPS_DESIGN.md §4): one row per party waiting on the firm, kept by services/followupSweepService.js. Comms content — lib/sqlGuard sensitive tier'`;

const T_EVENTS = `CREATE TABLE \`followup_events\` (
  \`id\` bigint unsigned NOT NULL AUTO_INCREMENT,
  \`item_id\` int unsigned NOT NULL COMMENT 'followup_items.id (FK by convention)',
  \`at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'UTC: when it was written (the pool runs UTC)',
  \`actor\` varchar(16) NOT NULL COMMENT 'system (the sweep) | cta (a digest button, F6) | user:<users.user> (the page, F4) — app-validated',
  \`action\` varchar(24) NOT NULL COMMENT 'opened | inbound | reopened | replied | marked | rekeyed | merged | absorbed (F1, services/followupSweepService.js EVENT_ACTIONS); later slices add theirs — app-validated',
  \`detail\` json DEFAULT NULL COMMENT 'opened / inbound / reopened / replied / marked: {source: {t, id}, channel}; rekeyed: {from, to}; merged: {into, party_key}; absorbed: {from, party_key}',
  PRIMARY KEY (\`id\`),
  KEY \`idx_fe_item\` (\`item_id\`,\`at\`),
  KEY \`idx_fe_at\` (\`at\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Follow-ups: every state change of a followup_items row — the cross-check against yesterday. Comms metadata — lib/sqlGuard sensitive tier'`;

const T_CURSORS = `CREATE TABLE \`followup_cursors\` (
  \`source\` varchar(32) NOT NULL COMMENT 'mail_messages | phone_event_log | comms_transcripts',
  \`last_id\` bigint unsigned NOT NULL DEFAULT '0' COMMENT 'the last processed row''s id (PRIMARY KEY of the source; for comms_transcripts the id half of (updated_at, id))',
  \`last_ts\` datetime DEFAULT NULL COMMENT 'comms_transcripts only: updated_at (UTC) of the last processed row. NULL for the id-keyed sources',
  \`updated_at\` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (\`source\`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_general_ci COMMENT='Follow-ups: the sweep''s position per source. Written with each applied event in one transaction (exactly once); moved back only by scripts/followupsF1Migrate.js --backfill-days'`;

const TABLES = { followup_items: T_ITEMS, followup_events: T_EVENTS, followup_cursors: T_CURSORS };
/** The column list each table must have, in order — a table that exists with another shape stops --apply. */
const SHAPES = {
  followup_items: ['id', 'party_key', 'contact_id', 'case_id', 'state', 'open_uniq', 'opened_at', 'last_inbound_at',
    'last_outbound_at', 'channels', 'inbound_count', 'category', 'needs_reply', 'want', 'suggested_action', 'priority',
    'due_at', 'owner_user_id', 'snooze_until', 'closed_at', 'closed_by', 'close_reason', 'ack_sent_at', 'ack_channel',
    'source_refs', 'ai_call_id', 'triaged_at', 'triage_hash', 'created_at', 'updated_at'],
  followup_events: ['id', 'item_id', 'at', 'actor', 'action', 'detail'],
  followup_cursors: ['source', 'last_id', 'last_ts', 'updated_at'],
};
/** Columns whose type must equal what they point at (checked live before anything is written). */
const POINTS_AT = [
  ['followup_items.contact_id', 'contacts', 'contact_id', 'int unsigned'],
  ['followup_items.case_id', 'cases', 'case_id', 'varchar(20)'],
  ['followup_items.owner_user_id', 'users', 'user', 'tinyint'],
  ['followup_items.ai_call_id', 'ai_calls', 'id', 'int'],
];
const CT_INDEX = 'idx_ct_updated';
const JOB_KEY = 'followup_sweep';
const JOB = {
  name: 'Follow-ups Sweep',
  description: 'Keeps the follow-ups list: reads new mail, texts, calls and call transcripts since the last tick, keeps one open item per person waiting on the firm and closes it when the firm answers outside YisraCase. No AI, no sends. Gated on app_settings followup_sweep_enabled (on unless 0). ref/FOLLOWUPS_DESIGN.md §5.',
  data: '{"type": "internal_function", "params": {}, "function_name": "followup_sweep"}',
  rule: '*/10 * * * *',
};
/** This firm's starting values (Fred's rulings 2026-12-09) — inserted only where the row is absent. */
const SEED = [
  ['followup_sweep_enabled', '0'],
  ['followup_mailbox_ids', '2'],
  ['followup_excluded_lines', ''],
  ['followup_drop_labels', JSON.stringify(['Court Notices', 'Cash App', 'Marketing', 'Clio', 'IT', 'Court News', 'ICLE', 'NACBA', 'Detroit Bar Association'])],
  ['followup_drop_senders', JSON.stringify(['*noreply*@*', '*no-reply*@*', '*donotreply*@*', '*do-not-reply*@*', 'mailer-daemon@*', 'postmaster@*'])],
  ['followup_reply_call_min_s', '60'],
];
const SOURCES = ['mail_messages', 'phone_event_log', 'comms_transcripts'];
const VERSION_URL = 'https://app.4lsg.com/api/version';
/** The line that registers the function (lib/internal_functions/followupSweep.js): --job looks for it at the start
 *  of a line (a comment that mentions it does not count) in the files the registry loads, in the live commit. */
const FN_MARK = 'fns.followup_sweep = ';
const FN_RE = '^fns\\.followup_sweep[[:space:]]*=';
const REGISTRY_FILES = [':(glob)lib/internal_functions/*.js', ':(exclude,glob)lib/internal_functions/_*', ':(exclude)lib/internal_functions/index.js'];
const JOB_LOCK = "CONCAT(DATABASE(), ':followups_f1_job')";
const CMD = 'node scripts/followupsF1Migrate.js';

async function columns(conn, table) {
  const [rows] = await conn.query(
    `SELECT COLUMN_NAME AS n, COLUMN_TYPE AS t FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [table]);
  return rows;
}

async function tableState(conn, table) {
  const cols = await columns(conn, table);
  if (!cols.length) return false;
  const names = cols.map((c) => c.n);
  if (names.join(',') !== SHAPES[table].join(',')) {
    throw new Error(`${table} exists with another shape: ${names.join(', ')}`);
  }
  return true;
}

async function indexState(conn) {
  const [rows] = await conn.query(
    `SELECT COLUMN_NAME AS col FROM information_schema.STATISTICS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'comms_transcripts' AND INDEX_NAME = ? ORDER BY SEQ_IN_INDEX`, [CT_INDEX]);
  if (!rows.length) return false;
  if (rows.map((r) => r.col).join(',') !== 'updated_at,id') throw new Error(`${CT_INDEX} exists but is not (updated_at, id)`);
  return true;
}

async function state(conn) {
  const s = {};
  for (const t of Object.keys(TABLES)) s[t] = await tableState(conn, t);
  s.index = await indexState(conn);
  s.cursors = s.followup_cursors
    ? (await conn.query('SELECT source FROM followup_cursors WHERE source IN (?)', [SOURCES]))[0].map((r) => r.source)
    : [];
  s.items = s.followup_items ? Number((await conn.query('SELECT COUNT(*) AS c FROM followup_items'))[0][0].c) : 0;
  const [jobs] = await conn.query('SELECT id, type, recurrence_rule, active, data FROM scheduled_jobs WHERE idempotency_key = ? ORDER BY id', [JOB_KEY]);
  s.job = jobs[0] || null;
  s.jobIds = jobs.map((j) => j.id);
  const [set] = await conn.query('SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)', [SEED.map((r) => r[0])]);
  s.settings = Object.fromEntries(set.map((r) => [r.key, r.value]));
  return s;
}

const switchLabel = (s) => ('followup_sweep_enabled' in s.settings ? JSON.stringify(s.settings.followup_sweep_enabled) : 'absent (= on)');

/** What --apply still has to do (the job row is --job's, never --apply's). */
const schemaLeft = (s) => !s.followup_items || !s.followup_events || !s.followup_cursors || !s.index
  || s.cursors.length < 3 || SEED.some(([k]) => !(k in s.settings));

/** What is wrong with a job row against what --job writes — [] when it is the sweep's row. Fields only, offline. */
function jobProblems(s) {
  if (s.jobIds.length > 1) return [`${s.jobIds.length} rows carry idempotency_key ${JOB_KEY} (jobs ${s.jobIds.join(', ')})`];
  const job = s.job;
  let data = job.data;
  if (typeof data === 'string') { try { data = JSON.parse(data); } catch { data = null; } }
  const p = [];
  if (job.type !== 'recurring') p.push(`type ${JSON.stringify(job.type)}`);
  if (job.recurrence_rule !== JOB.rule) p.push(`recurrence_rule ${JSON.stringify(job.recurrence_rule)}`);
  if (Number(job.active) !== 1) p.push(`active ${job.active}`);
  if (!data || data.type !== 'internal_function') p.push(`data.type ${JSON.stringify(data ? data.type : null)}`);
  if (!data || data.function_name !== JOB_KEY) p.push(`data.function_name ${JSON.stringify(data ? data.function_name : null)}`);
  return p;
}

/**
 * The next stage, from the live state — null when every stage is done and the
 * switch is on. verified = --job has just checked the row against the live
 * backend; CHECK never has (it stays offline), so it sends a present row to --job.
 */
function nextStep(s, verified = false) {
  if (schemaLeft(s)) return `${CMD} --apply`;
  if (!s.items) return `land and deploy the F1 code, then ${CMD} --backfill-days 14`;
  if (!s.job) return `${CMD} --job (the F1 code must be live)`;
  const probs = jobProblems(s);
  if (probs.length) return `fix or delete scheduled job ${s.jobIds.join(', ')} (${probs.join(', ')}), then ${CMD} --job`;
  if (s.settings.followup_sweep_enabled === '0') {
    return verified ? 'set followup_sweep_enabled to 1 when the arc says so'
      : `${CMD} --job (it checks the row already there against the live backend), then set followup_sweep_enabled to 1 when the arc says so`;
  }
  return null;
}

/** CHECK's word on the job stage: what it found in the row, never "done" — the backend is --job's to check. */
function jobStage(s) {
  if (!s.job) return 'not run';
  const probs = jobProblems(s);
  return probs.length ? `row WRONG (${probs.join(', ')})`
    : `row present (job ${s.job.id}, ${s.job.recurrence_rule}, active ${s.job.active}; backend not checked)`;
}

/** The position each cursor starts from: "now" (the newest row) — or `days` back for the backfill. */
async function startPositions(conn, days) {
  if (days == null) {
    const [[r]] = await conn.query(
      `SELECT (SELECT COALESCE(MAX(id), 0) FROM mail_messages) AS mail,
              (SELECT COALESCE(MAX(id), 0) FROM phone_event_log) AS phone,
              (SELECT MAX(updated_at) FROM comms_transcripts) AS ts,
              (SELECT COALESCE(MAX(id), 0) FROM comms_transcripts
                WHERE updated_at = (SELECT MAX(updated_at) FROM comms_transcripts)) AS tid`);
    return { mail_messages: { id: Number(r.mail), ts: null }, phone_event_log: { id: Number(r.phone), ts: null },
      comms_transcripts: { id: Number(r.tid), ts: r.ts || new Date(0) } };
  }
  const [[r]] = await conn.query(
    `SELECT (SELECT COALESCE(MIN(id) - 1, (SELECT COALESCE(MAX(id), 0) FROM mail_messages)) FROM mail_messages
              WHERE ingested_at >= UTC_TIMESTAMP() - INTERVAL ? DAY) AS mail,
            (SELECT COALESCE(MIN(id) - 1, (SELECT COALESCE(MAX(id), 0) FROM phone_event_log)) FROM phone_event_log
              WHERE processed_at >= UTC_TIMESTAMP() - INTERVAL ? DAY) AS phone,
            UTC_TIMESTAMP() - INTERVAL ? DAY AS ts`, [days, days, days]);
  return { mail_messages: { id: Number(r.mail), ts: null }, phone_event_log: { id: Number(r.phone), ts: null },
    comms_transcripts: { id: 0, ts: r.ts } };
}

async function run(conn, { apply, log = console.log }) {
  await conn.query('SET SESSION lock_wait_timeout = 5');

  for (const [label, table, col, type] of POINTS_AT) {
    const [[c]] = await conn.query(
      `SELECT COLUMN_TYPE AS t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`, [table, col]);
    if (!c || c.t !== type) throw new Error(`${table}.${col} is ${c ? c.t : 'missing'}, not ${type} — ${label} would not match it`);
  }
  for (const t of ['comms_transcripts', 'mail_messages', 'phone_event_log', 'scheduled_jobs', 'app_settings']) {
    if (!(await columns(conn, t)).length) throw new Error(`${t} is missing — this is not the expected database`);
  }

  const before = await state(conn);
  for (const t of Object.keys(TABLES)) log(`${t}: ${before[t] ? 'present' : 'to create'}`);
  log(`comms_transcripts.${CT_INDEX}: ${before.index ? 'present' : 'to add'}`);
  log(`cursors: ${before.cursors.length ? before.cursors.join(', ') : 'none'}${before.cursors.length < 3 ? ' (missing ones seeded at the newest row)' : ''}`);
  for (const [k, v] of SEED) log(`setting ${k}: ${k in before.settings ? `present = ${JSON.stringify(before.settings[k])}` : `to seed ${JSON.stringify(v)}`}`);
  const pos = await startPositions(conn, null);
  if (before.cursors.length < 3) {
    log(`  cursor seeds: mail_messages ${pos.mail_messages.id}, phone_event_log ${pos.phone_event_log.id}, comms_transcripts (${pos.comms_transcripts.ts && new Date(pos.comms_transcripts.ts).toISOString()}, ${pos.comms_transcripts.id})`);
  }
  const left = schemaLeft(before);
  log(`\nstages: --apply ${left ? 'LEFT' : 'done'}`
    + ` · --backfill-days ${before.items ? `done (${before.items} items)` : 'not run'}`
    + ` · --job ${jobStage(before)}`
    + ` · switch ${switchLabel(before)}`);

  if (!apply) {
    const next = nextStep(before);
    log(next ? `\nGO — CHECK passed, nothing written. Next: ${next}` : '\nGO — CHECK passed, every stage is done and the sweep is on (CHECK reads the job row only; --job checks it against the live backend).');
    return { ok: true };
  }
  if (!left) { log(`\nGO — --apply has nothing left to do. Next: ${nextStep(before) || 'nothing; the sweep is on'}`); return { ok: true }; }

  for (const t of Object.keys(TABLES)) {
    if (before[t]) continue;
    await conn.query(TABLES[t]);
    log(`  ✓ created ${t}`);
  }
  if (!before.index) {
    await conn.query(`ALTER TABLE \`comms_transcripts\` ADD KEY \`${CT_INDEX}\` (\`updated_at\`, \`id\`), ALGORITHM=INPLACE, LOCK=NONE`);
    log(`  ✓ added comms_transcripts.${CT_INDEX}`);
  }
  for (const s of SOURCES) {
    if (before.cursors.includes(s)) continue;
    await conn.query('INSERT IGNORE INTO followup_cursors (source, last_id, last_ts) VALUES (?, ?, ?)', [s, pos[s].id, pos[s].ts]);
    log(`  ✓ seeded cursor ${s}`);
  }
  for (const [k, v] of SEED) {
    if (k in before.settings) continue;
    await conn.query('INSERT IGNORE INTO app_settings (`key`, `value`) VALUES (?, ?)', [k, v]);
    log(`  ✓ seeded ${k}`);
  }

  const after = await state(conn);
  for (const t of Object.keys(TABLES)) if (!after[t]) throw new Error(`${t} is still missing`);
  if (!after.index) throw new Error(`${CT_INDEX} is still missing`);
  if (after.cursors.length !== 3) throw new Error(`cursors: ${after.cursors.join(', ')} — expected all three`);
  for (const [k] of SEED) if (!(k in after.settings)) throw new Error(`setting ${k} is still missing`);
  if (after.settings.followup_sweep_enabled !== '0' && !('followup_sweep_enabled' in before.settings)) {
    throw new Error('followup_sweep_enabled was seeded but does not read 0');
  }
  const [[n]] = await conn.query('SELECT (SELECT COUNT(*) FROM followup_items) AS items, (SELECT COUNT(*) FROM followup_events) AS events');
  log(`\nGO — F1 schema in place (${n.items} items, ${n.events} events; sweep switch = ${JSON.stringify(after.settings.followup_sweep_enabled)}). Next: land and deploy the F1 code, then ${CMD} --backfill-days 14`);
  return { ok: true };
}

/**
 * Does the LIVE backend register followup_sweep? Reads the commit the live
 * image was built from and greps that commit's lib/internal_functions/ in this
 * checkout's git. Resolves { commit } or throws a stopWith naming what to do;
 * every external call has a time limit.
 */
async function liveBackendKnows({ url = VERSION_URL, fetchImpl = globalThis.fetch, cwd = path.join(__dirname, '..'), timeoutMs = 10_000,
  fn = 'followup_sweep', slice = 'F1' } = {}) {
  // fn / slice: a later slice's --job asks the same question of its own function (Follow-ups F3: followup_digest).
  const fnRe = fn === 'followup_sweep' ? FN_RE : `^fns\\.${fn}[[:space:]]*=`;
  const NOTHING = 'nothing was written';
  let v;
  try {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: 'error' });
    if (!r.ok) throw new Error(`it answered ${r.status}`);
    v = await r.json();
  } catch (err) {
    throw stopWith(`could not read the live build from ${url}: ${err.message}`, `${NOTHING}; rerun when the app answers`);
  }
  const commit = v && typeof v.commit === 'string' ? v.commit : '';
  if (!/^[0-9a-f]{40}$/.test(commit)) throw stopWith(`${url} names no commit (${JSON.stringify(v && v.commit)})`, `${NOTHING}; the live build cannot be checked — rerun once it reports one`);
  const { spawnSync } = require('child_process');
  const git = (args) => spawnSync('git', args, { cwd, timeout: 30_000, encoding: 'utf8' });
  const has = git(['cat-file', '-e', `${commit}^{commit}`]);
  if (has.status !== 0) throw stopWith(`the live commit ${commit.slice(0, 7)} is not in this checkout`, `${NOTHING}; git fetch origin, then rerun`);
  const g = git(['grep', '-q', '-E', fnRe, commit, '--', ...REGISTRY_FILES]);
  if (g.status === 1) {
    throw stopWith(`the live backend (${commit.slice(0, 7)}) does not register ${fn} — every tick would fail and alert`,
      `${NOTHING}; land and deploy the ${slice} code, then rerun`);
  }
  if (g.status !== 0) throw stopWith(`git grep failed: ${(g.stderr || String(g.error || g.signal)).trim()}`, `${NOTHING}; rerun`);
  return { commit };
}

/**
 * --job: the scheduled job row, after the deploy. Refuses — writing nothing —
 * unless the schema is complete, the switch reads '0', and the live backend
 * registers the function (backendCheck, liveBackendKnows by default). In that
 * order: the cheap offline refusals never reach the network. A row already
 * there gets a GO only once its fields are the sweep's AND the live backend
 * registers the function; its switch is not checked (on is the finished
 * state). The check and the INSERT run under JOB_LOCK.
 */
async function addJob(conn, { log = console.log, backendCheck = liveBackendKnows } = {}) {
  await conn.query('SET SESSION innodb_lock_wait_timeout = 5');
  const [[l]] = await conn.query(`SELECT GET_LOCK(${JOB_LOCK}, 10) AS got`);
  if (Number(l.got) !== 1) throw stopWith('another --job run holds its lock', 'nothing was written; rerun in a minute');
  try {
    return await addJobLocked(conn, log, backendCheck);
  } finally {
    await conn.query(`SELECT RELEASE_LOCK(${JOB_LOCK})`).catch(() => {});
  }
}

async function addJobLocked(conn, log, backendCheck) {
  const s = await state(conn);
  if (schemaLeft(s)) throw stopWith('the F1 schema is not complete', `nothing was written; run ${CMD} --apply first`);
  if (s.job) {
    const probs = jobProblems(s);
    if (probs.length) {
      throw stopWith(`scheduled job ${s.jobIds.join(', ')} (idempotency_key ${JOB_KEY}) is not the sweep's row: ${probs.join(', ')}`,
        `nothing was written; fix or delete scheduled job ${s.jobIds.join(', ')}, then rerun ${CMD} --job`);
    }
    const { commit } = await backendCheck();
    log(`live backend ${commit.slice(0, 7)} registers followup_sweep`);
    log(`\nGO — scheduled job ${s.job.id} is already present and is the sweep's row (${JOB.rule}); the live backend runs it; switch ${switchLabel(s)}. Next: ${nextStep(s, true) || 'nothing; the sweep is on'}`);
    return { ok: true };
  }
  if (s.settings.followup_sweep_enabled !== '0') {
    throw stopWith(`followup_sweep_enabled reads ${switchLabel(s)}, not "0" — the job would start the sweep at its first tick`,
      'nothing was written; set followup_sweep_enabled to 0, rerun, then turn it on when the arc says so');
  }
  const { commit } = await backendCheck();
  log(`live backend ${commit.slice(0, 7)} registers followup_sweep`);
  // A plain INSERT: state() above, under JOB_LOCK, has shown the row absent (an INSERT … WHERE NOT EXISTS
  // would scan the unindexed idempotency_key under next-key locks beside the runner's claims).
  const [ins] = await conn.query(
    `INSERT INTO scheduled_jobs (type, scheduled_time, status, active, name, description, data, recurrence_rule, max_attempts, backoff_seconds, idempotency_key)
     VALUES ('recurring', UTC_TIMESTAMP(), 'pending', 1, ?, ?, ?, ?, 1, 300, ?)`,
    [JOB.name, JOB.description, JOB.data, JOB.rule, JOB_KEY]);
  const id = ins.insertId;
  const kept = `scheduled job ${id} is in scheduled_jobs`;
  let after;
  try {
    after = await state(conn);
  } catch (err) {
    throw stopWith(`scheduled job ${id} was written; reading it back failed: ${err.message}`, `${kept}; rerun ${CMD} --job — it checks the row already there`);
  }
  if (!after.job || after.jobIds.length !== 1 || after.job.id !== id) {
    throw stopWith(`scheduled job ${id} was written but reads back as ${after.jobIds.length ? `jobs ${after.jobIds.join(', ')}` : 'missing'}`,
      `look at scheduled_jobs rows with idempotency_key ${JOB_KEY}, fix or delete them, then rerun ${CMD} --job`);
  }
  const probs = jobProblems(after);
  if (probs.length) {
    throw stopWith(`scheduled job ${id} was written and reads back wrong: ${probs.join(', ')}`,
      `${kept} and wrong; fix or delete job ${id}, then rerun ${CMD} --job (it refuses while the row is wrong)`);
  }
  log(`  ✓ added scheduled job ${id} (${JOB_KEY})`);
  log(`\nGO — scheduled job ${id} added (${JOB.rule}); the switch is "0", so each tick returns without writing an item, an event or a cursor. Next: ${nextStep(after, true)}`);
  return { ok: true };
}

const RESUME = 'node scripts/followupsF1Migrate.js --backfill-resume';
/** An error that names what the operator does next (the CLI prints it in place of "rerun to resume"). */
const stopWith = (msg, next) => Object.assign(new Error(msg), { next });

/**
 * The dark backfill: cursors N days back, the sweep to the end with the switch
 * off, a report. Needs a POOL (the sweep takes a lock connection). The empty
 * check and the cursor move run INSIDE the sweep's tick lock (runSweep
 * opts.prepare), so a recurring tick can never interleave with them.
 * resume = true (--backfill-resume) moves nothing and refuses nothing: it runs
 * the sweep on from wherever a failed backfill stopped (each row still applies
 * once — the cursors only move forward).
 */
async function backfill(pool, days, { log = console.log, resume = false } = {}) {
  if (!resume && (!Number.isInteger(days) || days < 1 || days > 90)) throw stopWith('--backfill-days takes a whole number of days, 1 to 90', 'nothing was moved');
  const conn = await pool.getConnection();
  try {
    const s = await state(conn);
    for (const t of Object.keys(TABLES)) if (!s[t]) throw stopWith(`${t} is missing`, 'nothing was moved; run node scripts/followupsF1Migrate.js --apply first');
    if (s.cursors.length !== 3) throw stopWith('the cursors are not seeded', 'nothing was moved; run node scripts/followupsF1Migrate.js --apply first');
  } finally {
    conn.release();
  }
  let moved = false;
  const prepare = resume ? null : async (db) => {
    const [[n]] = await db.query('SELECT COUNT(*) AS c FROM followup_items');
    if (Number(n.c) > 0) {
      throw stopWith(`followup_items already holds ${n.c} row(s) — a second backfill would count them twice`,
        `nothing was moved. If an earlier backfill stopped part-way, finish it: ${RESUME}`);
    }
    // All three cursors move in ONE transaction, so "nothing was moved" stays true when one fails.
    const c = await db.getConnection();
    try {
      const pos = await startPositions(c, days);
      await c.beginTransaction();
      try {
        for (const src of SOURCES) await c.query('UPDATE followup_cursors SET last_id = ?, last_ts = ? WHERE source = ?', [pos[src].id, pos[src].ts, src]);
        await c.commit();
      } catch (err) {
        await c.rollback().catch(() => {});
        throw err;
      }
      moved = true;
      log(`cursors moved back ${days} day(s): mail_messages > ${pos.mail_messages.id}, phone_event_log > ${pos.phone_event_log.id}, comms_transcripts > ${new Date(pos.comms_transcripts.ts).toISOString()}`);
    } finally {
      c.release();
    }
  };
  const sweep = require('../services/followupSweepService');
  const cap = sweep.limits.droppedSendersCap;
  sweep.limits.droppedSendersCap = Infinity;       // the backfill prints every dropped sender
  let out;
  try {
    out = await sweep.runSweep(pool, { force: true, untilCaughtUp: true, prepare });
  } catch (err) {
    if (err.next) throw err;
    throw stopWith(err.message, (moved || resume)
      ? `the backfill stopped part-way; what it applied is kept and each row applies once. Fix the cause, then: ${RESUME}`
      : 'nothing was moved; fix the cause and rerun the same command');
  } finally {
    sweep.limits.droppedSendersCap = cap;
  }
  if (out.skipped) throw stopWith(`the sweep did not run: ${out.skipped}`, 'a sweep tick holds the lock — nothing was moved; rerun the same command in a minute');
  if (out.stop) throw stopWith(`the sweep stopped: ${out.stop}${out.problems ? ` — ${out.problems.join('; ')}` : ''}`, 'nothing was moved; fix the setting and rerun the same command');
  const [byState] = await pool.query('SELECT state, close_reason, COUNT(*) AS n FROM followup_items GROUP BY state, close_reason ORDER BY state, close_reason');
  const [byChannel] = await pool.query(
    `SELECT c.ch, COUNT(*) AS n FROM followup_items i
       JOIN (SELECT 'email' ch UNION ALL SELECT 'sms' UNION ALL SELECT 'call' UNION ALL SELECT 'voicemail' UNION ALL SELECT 'web') c
         ON FIND_IN_SET(c.ch, i.channels) GROUP BY c.ch ORDER BY c.ch`);
  const [openBy] = await pool.query(
    `SELECT SUBSTRING_INDEX(party_key, ':', 1) AS kind, COUNT(*) AS n FROM followup_items WHERE state IN ('open', 'snoozed') GROUP BY kind ORDER BY kind`);
  log(`\nread: mail ${out.read.mail_messages}, phone ${out.read.phone_event_log}, transcripts ${out.read.comms_transcripts} in ${out.rounds} round(s); held back ${out.held_back}`);
  log(`opened ${out.opened}, inbound ${out.inbound}, reopened ${out.reopened}, replied ${out.replied}, marked ${out.marked}, rekeyed ${out.rekeyed}, merged ${out.merged}`);
  log('\nitems by state / close reason:');
  for (const r of byState) log(`  ${r.state}${r.close_reason ? ` / ${r.close_reason}` : ''}: ${r.n}`);
  log('items by channel (an item counts once per channel it used):');
  for (const r of byChannel) log(`  ${r.ch}: ${r.n}`);
  log('open items by party kind:');
  for (const r of openBy) log(`  ${r.kind}: ${r.n}`);
  log('\ndropped (source.reason):');
  for (const [k, v] of Object.entries(out.dropped).sort()) log(`  ${k}: ${v}`);
  log('dropped by label:');
  for (const [k, v] of Object.entries(out.dropped_labels).sort((a, b) => b[1] - a[1])) log(`  ${k}: ${v}`);
  log(`dropped by sender pattern: ${out.dropped_senders_total} message(s) from ${out.dropped_senders.length} address(es):`);
  for (const a of out.dropped_senders.slice().sort()) log(`  ${a}`);
  const [[job]] = await pool.query('SELECT id FROM scheduled_jobs WHERE idempotency_key = ?', [JOB_KEY]);
  log(`\nGO — ${resume ? 'backfill finished' : `backfilled ${days} day(s)`}; the switch is still ${JSON.stringify((await pool.query("SELECT value FROM app_settings WHERE `key` = 'followup_sweep_enabled'"))[0][0]?.value)}. Next: review the counts above, then ${job ? `${CMD} --job (it checks the row already there against the live backend), then set followup_sweep_enabled to 1 when the arc says so` : `${CMD} --job (the F1 code must be live)`}.`);
  return { ok: true, out };
}

module.exports = { run, backfill, addJob, liveBackendKnows, stopWith, startPositions, TABLES, SHAPES, SEED, JOB, JOB_KEY, CT_INDEX, POINTS_AT, FN_MARK, FN_RE, VERSION_URL, REGISTRY_FILES };

if (require.main === module) {
  require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
  const mysql = require('mysql2');
  const { ensureSqlProxy } = require('./ensure-sql-proxy');
  const apply = process.argv.includes('--apply');
  const bi = process.argv.indexOf('--backfill-days');
  const days = bi >= 0 ? Number(process.argv[bi + 1]) : null;
  const resume = process.argv.includes('--backfill-resume');
  const job = process.argv.includes('--job');
  (async () => {
    let conn, pool;
    try {
      const testUrl = process.env.FOLLOWUPS_TEST_DB_URL;
      let opts;
      if (testUrl) {
        if (!/_test$/.test(new URL(testUrl).pathname)) throw new Error('FOLLOWUPS_TEST_DB_URL must name a *_test database');
        opts = { uri: testUrl, timezone: 'Z' };
      } else {
        const proxy = await ensureSqlProxy();
        if (proxy.status === 'failed') throw new Error(`the Cloud SQL proxy is not working: ${proxy.reason}`);
        for (const k of ['host', 'user', 'password', 'database']) {
          if (!process.env[k]) throw new Error(`missing env var "${k}" (is .env present?)`);
        }
        opts = { host: process.env.host, user: process.env.user, password: process.env.password,
          database: process.env.database, timezone: 'Z', connectTimeout: 15_000 };
      }
      if ([apply, days != null, resume, job].filter(Boolean).length > 1) throw new Error('--apply, --backfill-days, --backfill-resume and --job are separate runs');
      if (days != null || resume) {
        pool = mysql.createPool({ ...opts, connectionLimit: 4 }).promise();
        require('../lib/firmConfig')._test({ db: pool, resetCache: true });
        const r = await backfill(pool, days, { resume });
        process.exitCode = r.ok ? 0 : 1;
      } else if (job) {
        conn = mysql.createConnection(opts).promise();
        const r = await addJob(conn);
        process.exitCode = r.ok ? 0 : 1;
      } else {
        conn = mysql.createConnection(opts).promise();
        const r = await run(conn, { apply });
        process.exitCode = r.ok ? 0 : 1;
      }
    } catch (err) {
      console.log(err.next
        ? `\n${err.message}\n\nNO-GO — stopped: ${err.next}.`
        : `\n${err.message}\n\nNO-GO — stopped. A ✓ above is what landed; rerun to resume.`);
      process.exitCode = 1;
    } finally {
      if (conn) await conn.end().catch(() => {});
      if (pool) await pool.end().catch(() => {});
      process.exit();
    }
  })();
}
