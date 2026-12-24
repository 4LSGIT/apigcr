// tests/followupSweep.mysql.test.js
//
/**
 * Follow-ups F1 — the sweep on a REAL MySQL engine (ref/FOLLOWUPS_DESIGN.md §4,
 * §5; services/followupSweepService.js; scripts/followupsF1Migrate.js).
 *
 * The source tables are lifted from ref/database.sql as they stand (production
 * column types: gmail_labels JSON with the generated in_inbox, the generated
 * line_number, DATETIME read back as a Date on a timezone 'Z' pool), and the
 * follow-up tables are built by the migration script itself (run CHECK, then
 * --apply), so what is tested is the DDL that ships.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Give it its OWN *_test DB (it drops and rebuilds every table it touches):
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_followups_f1_test npx jest tests/followupSweep.mysql.test.js --runInBand
 * Server: UTC (--default-time-zone=+00:00), production sql_mode (no STRICT).
 *
 * lib/alerting is mocked (requireActual + alert stubbed): the config-stop
 * test must not reach a mail transport. Nothing else is mocked.
 *
 * Fixture data is synthetic: provider message ids are made up in each
 * provider's TYPE (a Quo id is a non-numeric string, 'ACtest-quo-message-0001';
 * a RingCentral id a JSON number), parties are 202-555 numbers and
 * example.com addresses. Two text ids were first copied from production rows
 * (a Quo id and a RingCentral message-store id) and were replaced; no captured
 * row is used. The firm's own lines, mailbox addresses and automations sender
 * are its public configuration, as in the rest of the suite.
 */
'use strict';

jest.mock('../lib/alerting', () => ({ ...jest.requireActual('../lib/alerting'), alert: jest.fn(async () => ({ ok: true })) }));

const mysql = require('mysql2/promise');
const { schemaFor } = require('./helpers/commsArchiveSchema');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[followupSweep.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
jest.setTimeout(30_000);

const SOURCE_TABLES = ['mail_messages', 'phone_event_log', 'comms_transcripts', 'comms_media', 'contacts', 'contact_phones',
  'contact_emails', 'mailboxes', 'phone_lines', 'rc_messages_log', 'email_log', 'app_settings', 'scheduled_jobs', 'cases', 'users', 'ai_calls'];
const FOLLOWUP_TABLES = ['followup_items', 'followup_events', 'followup_cursors'];
const LINE_RC = '2485592400';
const LINE_QUO = '2489654574';
const LINE_EXCLUDED = '2480000003';
const DEFAULTS = {
  followup_sweep_enabled: '1',
  followup_mailbox_ids: '2',
  followup_excluded_lines: LINE_EXCLUDED,
  followup_drop_labels: JSON.stringify(['Court Notices', 'Marketing']),
  followup_drop_senders: JSON.stringify(['*noreply*@*', 'mailer-daemon@*']),
  followup_reply_call_min_s: '60',
  email_domains: '@4lsg.com',
  email_automations: 'automations@4lsg.com',
  followup_triage_enabled: '0',          // F2's stage stays dark here: its own twin is tests/followupTriage.mysql.test.js
};

let pool, sweep, migrate, firmConfig;
const q = async (sql, p) => (await pool.query(sql, p))[0];
const quiet = { log: () => {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Resolve within ms or fail — every wait in this suite is bounded. */
const within = (p, ms, what) => {
  let t;
  const limit = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`timed out: ${what}`)), ms); });
  return Promise.race([p, limit]).finally(() => clearTimeout(t));   // a pending limit would hold jest open
};

async function setSettings(over = {}) {
  const all = { ...DEFAULTS, ...over };
  for (const [k, v] of Object.entries(all)) {
    if (v === null) await q('DELETE FROM app_settings WHERE `key` = ?', [k]);
    else await q('INSERT INTO app_settings (`key`, `value`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)', [k, v]);
  }
  firmConfig._test({ resetCache: true });
}

async function reset(over = {}) {
  for (const t of ['mail_messages', 'phone_event_log', 'comms_transcripts', 'comms_media', 'contacts', 'contact_phones',
    'contact_emails', 'rc_messages_log', 'email_log', 'followup_items', 'followup_events']) await q(`TRUNCATE TABLE \`${t}\``);
  await q('DROP TRIGGER IF EXISTS fe_fault');
  await q('DROP TRIGGER IF EXISTS fi_slow');
  await q('DROP TRIGGER IF EXISTS fe_once');
  await q('DROP TRIGGER IF EXISTS fc_fault');
  await q('UPDATE followup_cursors SET last_id = 0, last_ts = NULL');   // after the triggers are gone
  sweep.limits.batch = 500;
  sweep.limits.sourceRefs = 10;
  sweep.limits.rekeyScan = 500;
  await setSettings(over);
}

// ── Row builders (agoS = how many seconds ago it happened and was stored) ──
async function mail({ from, to = 'stuart@4lsg.com', cc = null, labels = ['\\Inbox'], agoS = 600, mailbox = 2,
  folder = '[Gmail]/All Mail', providerId = null, messageId = null, dateAgoS = null }) {
  const r = await q(
    `INSERT INTO mail_messages (mailbox_id, folder, from_addr, to_addrs, cc_addrs, gmail_labels, provider_id, message_id, date, ingested_at, subject)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP() - INTERVAL ? SECOND, UTC_TIMESTAMP() - INTERVAL ? SECOND, 'x')`,
    [mailbox, folder, from, to, cc, labels == null ? null : JSON.stringify(labels), providerId, messageId,
      dateAgoS == null ? agoS : dateAgoS, agoS]);
  return r.insertId;
}
const sent = (o) => mail({ from: 'Stuart <stuart@4lsg.com>', labels: ['\\Sent'], ...o });

async function phone({ type = 'sms', dir = 'incoming', other, line = LINE_RC, agoS = 600, suppressed = 0, extra = {}, conn = null }) {
  // Live rows always carry raw_extra.ts, ISO UTC (the provider's time) — default it like a webhook row.
  const raw = { line, firmToFirm: false, provider: 'ringcentral', ts: new Date(Date.now() - agoS * 1000).toISOString(), ...extra };
  if (type === 'call' && !('started_at' in raw)) raw.started_at = new Date(Date.now() - agoS * 1000).toISOString();
  const [r] = await (conn || pool).query(
    `INSERT INTO phone_event_log (provider, event_type, direction, from_number, to_number, other_party, body, suppressed, raw_extra, processed_at)
     VALUES ('ringcentral', ?, ?, ?, ?, ?, 'hi', ?, ?, UTC_TIMESTAMP() - INTERVAL ? SECOND)`,
    [type, dir, dir === 'incoming' ? other : line, dir === 'incoming' ? line : other, other, suppressed, JSON.stringify(raw), agoS]);
  return r.insertId;
}
/** An outgoing call `secs` long that started agoS ago, with a provider status. */
const call = (other, agoS, secs, status = 'Call connected', line = LINE_RC) => phone({
  type: 'call', dir: 'outgoing', other, line, agoS,
  extra: { provider_status: status, started_at: new Date(Date.now() - agoS * 1000).toISOString(),
    ended_at: new Date(Date.now() - agoS * 1000 + secs * 1000).toISOString() },
});

async function contact(id, { phones = [], emails = [] } = {}) {
  await q('INSERT INTO contacts (contact_id) VALUES (?)', [id]);
  for (const p of phones) await q('INSERT INTO contact_phones (contact_id, phone) VALUES (?, ?)', [id, p]);
  for (const e of emails) await q('INSERT INTO contact_emails (contact_id, email) VALUES (?, ?)', [id, e]);
}

async function transcript({ eventId, kind = 'call_recording', summary = null, restricted = 0, agoS = 300 }) {
  const m = await q(
    `INSERT INTO comms_media (channel, kind, source_table, source_id, restricted) VALUES ('phone', ?, 'phone_event_log', ?, ?)`,
    [kind, eventId, restricted]);
  const t = await q(
    `INSERT INTO comms_transcripts (media_id, phone_event_id, state, summary, updated_at)
     VALUES (?, ?, 'summarized', ?, UTC_TIMESTAMP() - INTERVAL ? SECOND)`,
    [m.insertId, eventId, summary == null ? null : JSON.stringify(summary), agoS]);
  return t.insertId;
}

const items = () => q('SELECT * FROM followup_items ORDER BY id');
const openItems = () => q("SELECT * FROM followup_items WHERE state IN ('open','snoozed') ORDER BY id");
const events = (id) => q('SELECT action, actor, detail FROM followup_events WHERE item_id = ? ORDER BY id', [id]);
const run = (opts) => sweep.runSweep(pool, opts);

d('followup sweep — real engine', () => {
  beforeAll(async () => {
    const dbName = TWIN.config.database;
    const root = await mysql.createConnection({ host: TWIN.config.host, port: TWIN.config.port, user: TWIN.config.user,
      password: TWIN.config.password });
    await root.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\``);
    await root.end();
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 10 });
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of [...FOLLOWUP_TABLES, ...SOURCE_TABLES]) await q(`DROP TABLE IF EXISTS \`${t}\``);
    const { creates, alters } = schemaFor(SOURCE_TABLES);
    if (creates.length !== SOURCE_TABLES.length) throw new Error(`schemaFor found ${creates.length} of ${SOURCE_TABLES.length} tables`);
    for (const s of creates) await q(s);
    for (const s of alters) await q(s);
    await q(`INSERT INTO mailboxes (id, address, domain, imap_host, imap_user, alias_of) VALUES
      (2, 'stuart@4lsg.com', '4lsg.com', 'h', 'u', NULL), (4, 'it@4lsg.com', '4lsg.com', 'h', 'u', 2),
      (7, 'fred@michtax.net', 'michtax.net', 'h', 'u', NULL)`);
    await q(`INSERT INTO phone_lines (id, phone_number, provider, credential_id) VALUES
      (1, '${LINE_RC}', 'ringcentral', 1), (2, '${LINE_QUO}', 'quo', 1), (3, '${LINE_EXCLUDED}', 'ringcentral', 1)`);
    firmConfig = require('../lib/firmConfig');
    firmConfig._test({ db: pool, resetCache: true });
    sweep = require('../services/followupSweepService');
    migrate = require('../scripts/followupsF1Migrate');
  });
  afterAll(async () => { if (pool) await pool.end(); });

  // ── The migration ──────────────────────────────────────────────────────────
  describe('migration script', () => {
    test('CHECK writes nothing; --apply builds, seeds dark, and a rerun has nothing left', async () => {
      const conn = await pool.getConnection();
      try {
        const lines = [];
        await migrate.run(conn, { apply: false, log: (l) => lines.push(l) });
        expect(lines[lines.length - 1]).toMatch(/^\nGO — CHECK passed, nothing written/);
        expect((await q("SELECT COUNT(*) n FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME LIKE 'followup\\_%'"))[0].n).toBe(0);
        await q("INSERT INTO comms_transcripts (media_id, state, updated_at) VALUES (1, 'summarized', '2026-12-01 10:00:00'), (2, 'summarized', '2026-12-01 10:00:00')");
        await q("INSERT INTO mail_messages (mailbox_id, folder) VALUES (2, 'x'), (2, 'x'), (2, 'x')");
        const out = [];
        await migrate.run(conn, { apply: true, log: (l) => out.push(l) });
        expect(out[out.length - 1]).toMatch(/^\nGO — F1 schema in place \(0 items, 0 events; sweep switch = "0"\)\. Next: land and deploy the F1 code, then node scripts\/followupsF1Migrate\.js --backfill-days 14$/);
        const cur = Object.fromEntries((await q('SELECT source, last_id, last_ts FROM followup_cursors')).map((r) => [r.source, r]));
        expect(Number(cur.mail_messages.last_id)).toBe(3);                    // seeded at "now"
        expect(Number(cur.comms_transcripts.last_id)).toBe(2);                 // the newest row of the newest second
        expect(cur.comms_transcripts.last_ts).toEqual(new Date('2026-12-01T10:00:00Z'));
        // the job row is --job's (after the deploy), never --apply's: a tick before the deploy fails and alerts
        expect((await q("SELECT COUNT(*) n FROM scheduled_jobs WHERE idempotency_key = 'followup_sweep' OR data->>'$.function_name' = 'followup_sweep'"))[0].n).toBe(0);
        const set = Object.fromEntries((await q("SELECT `key`, `value` FROM app_settings WHERE `key` LIKE 'followup\\_%'")).map((r) => [r.key, r.value]));
        expect(set.followup_sweep_enabled).toBe('0');
        expect(JSON.parse(set.followup_drop_labels)).toEqual(['Court Notices', 'Cash App', 'Marketing', 'Clio', 'IT', 'Court News', 'ICLE', 'NACBA', 'Detroit Bar Association']);
        const [idx] = await q("SELECT GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX) c FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'comms_transcripts' AND INDEX_NAME = 'idx_ct_updated'");
        expect(idx.c).toBe('updated_at,id');
        const again = [];
        await migrate.run(conn, { apply: true, log: (l) => again.push(l) });
        expect(again[again.length - 1]).toMatch(/^\nGO — --apply has nothing left to do\. Next: land and deploy the F1 code, then .* --backfill-days 14$/);
      } finally { conn.release(); }
    });

    test('--apply refuses a followup table of another shape, and a pointed-at column of another type', async () => {
      const conn = await pool.getConnection();
      try {
        await q('RENAME TABLE followup_cursors TO followup_cursors_keep');
        await q('CREATE TABLE followup_cursors (source varchar(32) NOT NULL PRIMARY KEY, pos bigint)');
        try {
          await expect(migrate.run(conn, { apply: true, log: () => {} })).rejects.toThrow(/followup_cursors exists with another shape/);
        } finally {
          await q('DROP TABLE followup_cursors');
          await q('RENAME TABLE followup_cursors_keep TO followup_cursors');
        }
        await q('ALTER TABLE ai_calls MODIFY id bigint NOT NULL AUTO_INCREMENT');
        try {
          await expect(migrate.run(conn, { apply: false, log: () => {} })).rejects.toThrow(/ai_calls\.id is bigint, not int/);
        } finally {
          await q('ALTER TABLE ai_calls MODIFY id int NOT NULL AUTO_INCREMENT');
        }
        const ok = [];
        await migrate.run(conn, { apply: false, log: (l) => ok.push(l) });
        expect(ok.join('\n')).toMatch(/stages: --apply done · --backfill-days not run · --job not run · switch "0"/);
        expect(ok[ok.length - 1]).toMatch(/^\nGO — CHECK passed, nothing written\. Next: land and deploy the F1 code, then .* --backfill-days 14$/);
      } finally { conn.release(); }
    });

    test('the item columns are typed like what they point at; collation is the schema default', async () => {
      const cols = Object.fromEntries((await q(
        "SELECT COLUMN_NAME n, COLUMN_TYPE t, COLLATION_NAME c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'followup_items'")).map((r) => [r.n, r]));
      expect(cols.contact_id.t).toBe('int unsigned');
      expect(cols.case_id.t).toBe('varchar(20)');
      expect(cols.case_id.c).toBe('utf8mb4_general_ci');
      expect(cols.owner_user_id.t).toBe('tinyint');
      expect(cols.closed_by.t).toBe('tinyint');
      expect(cols.ai_call_id.t).toBe('int');
    });

    test('open_uniq refuses a second open item for one party; a closed one does not count', async () => {
      await q('TRUNCATE TABLE followup_items');
      await q("INSERT INTO followup_items (party_key, opened_at) VALUES ('phone:2025550100', UTC_TIMESTAMP())");
      await expect(q("INSERT INTO followup_items (party_key, opened_at, state) VALUES ('phone:2025550100', UTC_TIMESTAMP(), 'snoozed')"))
        .rejects.toMatchObject({ code: 'ER_DUP_ENTRY' });
      await q("UPDATE followup_items SET state = 'done'");
      await q("INSERT INTO followup_items (party_key, opened_at) VALUES ('phone:2025550100', UTC_TIMESTAMP())");
      expect((await q("SELECT COUNT(*) n FROM followup_items WHERE party_key = 'phone:2025550100'"))[0].n).toBe(2);
    });
  });

  // ── The --job stage ────────────────────────────────────────────────────────
  describe('--job (the scheduled job, after the deploy)', () => {
    const JOBQ = "SELECT id, recurrence_rule, active, max_attempts, data FROM scheduled_jobs WHERE idempotency_key = 'followup_sweep'";
    let conn, calls;
    const knows = async () => { calls++; return { commit: 'a'.repeat(40) }; };
    const lines = () => { const l = []; return { l, log: (x) => l.push(x) }; };
    beforeEach(async () => {
      calls = 0;
      await q("DELETE FROM scheduled_jobs WHERE idempotency_key = 'followup_sweep'");
      await q('TRUNCATE TABLE followup_items');
      await setSettings({ followup_sweep_enabled: '0' });
      conn = await pool.getConnection();
    });
    afterEach(async () => {
      conn.release();
      await q("DELETE FROM scheduled_jobs WHERE idempotency_key = 'followup_sweep'");
      await q('TRUNCATE TABLE followup_items');
    });

    test('a backend that does not register the function: refused, nothing written', async () => {
      const refuse = async () => { calls++; throw Object.assign(new Error('the live backend (b3dcde4) does not register followup_sweep'), { next: 'nothing was written; land and deploy the F1 code, then rerun' }); };
      const err = await migrate.addJob(conn, { log: () => {}, backendCheck: refuse }).catch((e) => e);
      expect(err.message).toMatch(/does not register followup_sweep/);
      expect(err.next).toMatch(/^nothing was written; land and deploy/);
      expect(calls).toBe(1);
      expect(await q(JOBQ)).toEqual([]);
    });

    test('an incomplete schema or a switch that is not "0": refused before the backend is asked, nothing written', async () => {
      await q("DELETE FROM followup_cursors WHERE source = 'comms_transcripts'");
      try {
        const err = await migrate.addJob(conn, { log: () => {}, backendCheck: knows }).catch((e) => e);
        expect(err.message).toMatch(/schema is not complete/);
        expect(err.next).toMatch(/--apply first/);
      } finally {
        await q("INSERT INTO followup_cursors (source, last_id, last_ts) VALUES ('comms_transcripts', 0, NULL)");
      }
      await setSettings({ followup_sweep_enabled: '1' });
      let err = await migrate.addJob(conn, { log: () => {}, backendCheck: knows }).catch((e) => e);
      expect(err.message).toMatch(/reads "1", not "0" — the job would start the sweep/);
      expect(err.next).toMatch(/^nothing was written; set followup_sweep_enabled to 0/);
      await setSettings({ followup_sweep_enabled: null });  // absent = on; --apply seeds it "0"
      err = await migrate.addJob(conn, { log: () => {}, backendCheck: knows }).catch((e) => e);
      expect(err.next).toMatch(/--apply first/);
      expect(calls).toBe(0);
      expect(await q(JOBQ)).toEqual([]);
    });

    test('the row is read back after the write: a wrong one is a NO-GO naming the row it wrote; a rerun refuses it', async () => {
      await q(`CREATE TRIGGER sj_fault BEFORE INSERT ON scheduled_jobs FOR EACH ROW SET NEW.recurrence_rule = '* * * * *'`);
      let err;
      try {
        err = await migrate.addJob(conn, { log: () => {}, backendCheck: knows }).catch((e) => e);
      } finally { await q('DROP TRIGGER sj_fault'); }
      const [row] = await q(JOBQ);
      expect(err.message).toBe(`scheduled job ${row.id} was written and reads back wrong: recurrence_rule "* * * * *"`);
      expect(err.next).toMatch(new RegExp(`^scheduled job ${row.id} is in scheduled_jobs and wrong; fix or delete job ${row.id}, then rerun .* --job`));
      const again = await migrate.addJob(conn, { log: () => {}, backendCheck: knows }).catch((e) => e);
      expect(again.message).toMatch(new RegExp(`^scheduled job ${row.id} \\(idempotency_key followup_sweep\\) is not the sweep's row: recurrence_rule`));
      expect(again.next).toMatch(/^nothing was written; fix or delete scheduled job/);
      expect((await q(JOBQ)).length).toBe(1);
    });

    // A row --job did not just write (an older --apply, a hand insert, a failed read-back) earns no GO on sight.
    const plant = (over = {}) => {
      const r = { type: 'recurring', rule: '*/10 * * * *', active: 1, data: '{"type": "internal_function", "params": {}, "function_name": "followup_sweep"}', ...over };
      return q(`INSERT INTO scheduled_jobs (type, scheduled_time, status, active, name, data, recurrence_rule, max_attempts, idempotency_key)
                VALUES (?, UTC_TIMESTAMP(), 'pending', ?, 'Follow-ups Sweep', ?, ?, 1, 'followup_sweep')`, [r.type, r.active, r.data, r.rule]);
    };

    test.each([
      [{ data: '{"type": "internal_function", "params": {}, "function_name": "followup_swep"}' }, /data\.function_name "followup_swep"/],
      [{ data: '{"type": "workflow", "params": {}, "function_name": "followup_sweep"}' }, /data\.type "workflow"/],
      [{ rule: '0 * * * *' }, /recurrence_rule "0 \* \* \* \*"/],
      [{ active: 0 }, /active 0/],
      [{ type: 'one_time' }, /type "one_time"/],
    ])('a row already there that is not the sweep\'s (%j): NO-GO naming it, the backend not asked', async (over, why) => {
      await plant(over);
      const [row] = await q(JOBQ);
      const err = await migrate.addJob(conn, { log: () => {}, backendCheck: knows }).catch((e) => e);
      expect(err.message).toMatch(new RegExp(`^scheduled job ${row.id} \\(idempotency_key followup_sweep\\) is not the sweep's row: `));
      expect(err.message).toMatch(why);
      expect(calls).toBe(0);
      await q("INSERT INTO followup_items (party_key, opened_at) VALUES ('phone:2025550901', UTC_TIMESTAMP())");
      const c = []; await migrate.run(conn, { apply: false, log: (l) => c.push(l) });
      expect(c.join('\n')).toMatch(/· --job row WRONG \(/);
      expect(c[c.length - 1]).toMatch(new RegExp(`Next: fix or delete scheduled job ${row.id} \\(.*\\), then .* --job$`));
    });

    test('a second row that appears between the INSERT and the read-back: NO-GO naming both, nothing called done', async () => {
      // conn's own queries, except that a row is planted from another connection right after --job's INSERT
      const racing = { query: async (sql, p) => { const r = await conn.query(sql, p); if (/^\s*INSERT INTO scheduled_jobs/.test(sql)) await plant(); return r; } };
      const err = await migrate.addJob(racing, { log: () => {}, backendCheck: knows }).catch((e) => e);
      const ids = (await q(JOBQ)).map((r) => r.id);
      expect(ids).toHaveLength(2);
      expect(err.message).toBe(`scheduled job ${ids[0]} was written but reads back as jobs ${ids.join(', ')}`);
      expect(err.next).toMatch(/^look at scheduled_jobs rows with idempotency_key followup_sweep, fix or delete them, then rerun/);
    });

    test('two rows with the key: NO-GO naming both', async () => {
      await plant(); await plant();
      const ids = (await q(JOBQ)).map((r) => r.id);
      const err = await migrate.addJob(conn, { log: () => {}, backendCheck: knows }).catch((e) => e);
      expect(err.message).toMatch(new RegExp(`2 rows carry idempotency_key followup_sweep \\(jobs ${ids.join(', ')}\\)`));
      expect(calls).toBe(0);
    });

    test("a right row already there is not \"done\" until the live backend registers the function", async () => {
      await plant();
      const refuse = async () => { calls++; throw Object.assign(new Error('the live backend (b3dcde4) does not register followup_sweep'), { next: 'nothing was written; land and deploy the F1 code, then rerun' }); };
      const err = await migrate.addJob(conn, { log: () => {}, backendCheck: refuse }).catch((e) => e);
      expect(err.message).toMatch(/does not register followup_sweep/);
      expect(calls).toBe(1);
      await q("INSERT INTO followup_items (party_key, opened_at) VALUES ('phone:2025550902', UTC_TIMESTAMP())");   // the backfill ran
      await setSettings({ followup_sweep_enabled: '1' });       // on is the finished state: a present, right, live row is a GO
      const o = lines();
      await migrate.addJob(conn, { log: o.log, backendCheck: knows });
      expect(calls).toBe(2);
      expect(o.l[o.l.length - 1]).toMatch(/^\nGO — scheduled job \d+ is already present and is the sweep's row .*switch "1"\. Next: nothing; the sweep is on$/);
    });

    test('runs under a named lock: held elsewhere → refused, nothing written; two at once → one row, both GO', async () => {
      const holder = await pool.getConnection();
      try {
        await holder.query("SELECT GET_LOCK(CONCAT(DATABASE(), ':followups_f1_job'), 0)");
        const t0 = Date.now();
        const err = await migrate.addJob(conn, { log: () => {}, backendCheck: knows }).catch((e) => e);
        expect(err.message).toMatch(/another --job run holds its lock/);
        expect(err.next).toMatch(/^nothing was written; rerun in a minute/);
        expect(Date.now() - t0).toBeGreaterThanOrEqual(9_000);   // it waited its 10 s
      } finally {
        await holder.query("SELECT RELEASE_LOCK(CONCAT(DATABASE(), ':followups_f1_job'))");
      }
      expect(await q(JOBQ)).toEqual([]);
      const slow = async () => { calls++; await new Promise((r) => setTimeout(r, 300)); return { commit: 'a'.repeat(40) }; };
      const a = lines(), b = lines();
      try {
        await Promise.all([migrate.addJob(conn, { log: a.log, backendCheck: slow }), migrate.addJob(holder, { log: b.log, backendCheck: slow })]);
      } finally { holder.release(); }
      expect((await q(JOBQ)).length).toBe(1);
      const ends = [a.l[a.l.length - 1], b.l[b.l.length - 1]].sort();
      expect(ends[0]).toMatch(/^\nGO — scheduled job \d+ added/);
      expect(ends[1]).toMatch(/^\nGO — scheduled job \d+ is already present/);
    }, 20_000);

    test('with the function live: adds the job dark, a rerun adds nothing; CHECK walks the stages', async () => {
      const check = async () => { const o = lines(); await migrate.run(conn, { apply: false, log: o.log }); return o.l; };
      await q("INSERT INTO followup_items (party_key, opened_at) VALUES ('phone:2025550900', UTC_TIMESTAMP())");   // the backfill ran
      let c = await check();
      expect(c.join('\n')).toMatch(/--backfill-days done \(1 items\) · --job not run · switch "0"/);
      expect(c[c.length - 1]).toMatch(/Next: node scripts\/followupsF1Migrate\.js --job \(the F1 code must be live\)$/);
      const o = lines();
      await migrate.addJob(conn, { log: o.log, backendCheck: knows });
      expect(calls).toBe(1);
      const [job] = await q(JOBQ);
      expect(job).toMatchObject({ recurrence_rule: '*/10 * * * *', active: 1, max_attempts: 1 });
      expect(job.data).toEqual({ type: 'internal_function', params: {}, function_name: 'followup_sweep' });
      expect(o.l[o.l.length - 1]).toMatch(new RegExp(`^\\nGO — scheduled job ${job.id} added \\(\\*/10 \\* \\* \\* \\*\\); the switch is "0".*Next: set followup_sweep_enabled to 1 when the arc says so$`));
      const again = lines();
      await migrate.addJob(conn, { log: again.log, backendCheck: knows });
      expect(calls).toBe(2);                               // present: the backend is asked again, before the GO
      expect(again.l[again.l.length - 1]).toMatch(/^\nGO — scheduled job \d+ is already present and is the sweep's row/);
      expect((await q(JOBQ)).length).toBe(1);
      c = await check();
      expect(c.join('\n')).toMatch(new RegExp(`--job row present \\(job ${job.id}, \\*/10 \\* \\* \\* \\*, active 1; backend not checked\\)`));
      expect(c.join('\n')).not.toMatch(/--job done/);
      expect(c[c.length - 1]).toMatch(/Next: node scripts\/followupsF1Migrate\.js --job \(it checks the row already there against the live backend\), then set followup_sweep_enabled to 1 when the arc says so$/);
      await setSettings({ followup_sweep_enabled: '1' });
      c = await check();
      expect(c[c.length - 1]).toMatch(/every stage is done and the sweep is on/);
    });
  });

  // ── Items ──────────────────────────────────────────────────────────────────
  describe('one item per party', () => {
    beforeEach(() => reset());

    test('email + text + call from one contact (two identifiers) → one item, three channels, typed as Dates', async () => {
      await contact(501, { phones: ['2025550101'], emails: ['pat@example.com'] });
      await mail({ from: 'Pat <PAT@example.com>', agoS: 900 });
      await phone({ other: '2025550101', agoS: 800 });
      await phone({ type: 'call', other: '2025550101', agoS: 700, extra: { provider_status: 'Accepted' } });
      const out = await run();
      expect(out).toMatchObject({ opened: 1, inbound: 2, caught_up: true });
      const [it] = await items();
      expect(it).toMatchObject({ party_key: 'contact:501', contact_id: 501, state: 'open', inbound_count: 3 });
      expect(it.channels.split(',').sort()).toEqual(['call', 'email', 'sms']);
      expect(it.opened_at).toBeInstanceOf(Date);
      expect(Math.abs(it.opened_at.getTime() - (Date.now() - 900_000))).toBeLessThan(5000);
      expect(Math.abs(it.last_inbound_at.getTime() - (Date.now() - 700_000))).toBeLessThan(5000);
      expect((await events(it.id)).map((e) => e.action)).toEqual(['opened', 'inbound', 'inbound']);
      expect((await events(it.id)).every((e) => e.actor === 'system')).toBe(true);
      expect(JSON.parse(JSON.stringify(it.source_refs)).map((r) => r.t)).toEqual(['phone_event_log', 'phone_event_log', 'mail_messages']);
    });

    test('an unknown number and an unknown address stay separate parties; an ended contact row does not resolve', async () => {
      await contact(502, { phones: [] });
      await q("INSERT INTO contact_phones (contact_id, phone, end_date) VALUES (502, '2025550102', '2026-01-01')");
      await phone({ other: '2025550102' });
      await mail({ from: 'x@example.org' });
      await run();
      expect((await items()).map((i) => i.party_key).sort()).toEqual(['email:x@example.org', 'phone:2025550102']);
    });

    test('source_refs keeps the newest limits.sourceRefs, newest first', async () => {
      sweep.limits.sourceRefs = 2;
      const ids = [];
      for (const ago of [900, 800, 700]) ids.push(await phone({ other: '2025550109', agoS: ago }));
      await run();
      const [it] = await items();
      expect(it.inbound_count).toBe(3);
      expect(it.source_refs.map((r) => r.id)).toEqual([ids[2], ids[1]]);
    });

    test('a snoozed item re-opens on a new inbound (snooze cleared, event reopened)', async () => {
      await phone({ other: '2025550103', agoS: 900 });
      await run();
      await q("UPDATE followup_items SET state = 'snoozed', snooze_until = UTC_TIMESTAMP() + INTERVAL 2 DAY");
      await phone({ other: '2025550103', agoS: 300 });
      const out = await run();
      expect(out.reopened).toBe(1);
      const [it] = await items();
      expect(it).toMatchObject({ state: 'open', snooze_until: null, inbound_count: 2 });
      expect((await events(it.id)).map((e) => e.action)).toEqual(['opened', 'reopened']);
    });

    test('an inbound after a closed item opens a NEW item', async () => {
      await phone({ other: '2025550104', agoS: 900 });
      await phone({ dir: 'outgoing', other: '2025550104', agoS: 800 });
      await phone({ other: '2025550104', agoS: 700 });
      await run();
      expect((await items()).map((i) => [i.state, i.close_reason])).toEqual([['done', 'replied'], ['open', null]]);
    });

    test('an inbound racing a concurrent writer of the same party lands on ONE open item', async () => {
      await phone({ other: '2025550105' });
      const other = await pool.getConnection();
      try {
        await other.query('START TRANSACTION');
        await other.query("INSERT INTO followup_items (party_key, opened_at, last_inbound_at, inbound_count, channels) VALUES ('phone:2025550105', UTC_TIMESTAMP() - INTERVAL 1 HOUR, UTC_TIMESTAMP() - INTERVAL 1 HOUR, 1, 'web')");
        const p = run();
        await sleep(400);
        await other.query('COMMIT');
        await within(p, 15_000, 'the sweep behind the racing insert');
      } finally { other.release(); }
      const open = await openItems();
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({ party_key: 'phone:2025550105', inbound_count: 2 });
      expect(open[0].channels.split(',').sort()).toEqual(['sms', 'web']);
    });

    test('a duplicate-key race (no gap lock, READ COMMITTED) is re-run against the winner', async () => {
      const rc = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 6 });
      rc.pool.on('connection', (c) => c.query("SET SESSION transaction_isolation = 'READ-COMMITTED'"));
      try {
        // The sweep's insert stalls 1 s (a trigger) — long enough for another writer to insert and commit the same party.
        await q("CREATE TRIGGER fi_slow BEFORE INSERT ON followup_items FOR EACH ROW BEGIN IF NEW.party_key = 'phone:2025550106' AND NEW.channels = 'sms' THEN DO SLEEP(1); END IF; END");
        await phone({ other: '2025550106' });
        const p = sweep.runSweep(rc);
        await sleep(400);
        await q("INSERT INTO followup_items (party_key, opened_at, last_inbound_at, inbound_count, channels) VALUES ('phone:2025550106', UTC_TIMESTAMP() - INTERVAL 1 HOUR, UTC_TIMESTAMP() - INTERVAL 1 HOUR, 1, 'web')");
        const out = await within(p, 15_000, 'the sweep after a duplicate key');
        expect(out.opened).toBe(0);
        expect(out.inbound).toBe(1);
      } finally { await rc.end(); }
      const open = await openItems();
      expect(open).toHaveLength(1);
      expect(open[0].inbound_count).toBe(2);
    });
  });

  // ── Replies ────────────────────────────────────────────────────────────────
  describe('reply detection (an outbound outside YisraCase, after the inbound)', () => {
    beforeEach(() => reset());

    test('mail: \\Sent typed in Gmail closes replied (closed_at = the reply time)', async () => {
      await mail({ from: 'ann@example.com', agoS: 900 });
      await sent({ to: '"Ann, A" <ann@example.com>', agoS: 600, providerId: 'aa01' });
      const out = await run();
      expect(out.replied).toBe(1);
      const [it] = await items();
      expect(it).toMatchObject({ state: 'done', close_reason: 'replied', closed_by: null });
      expect(Math.abs(it.closed_at.getTime() - (Date.now() - 600_000))).toBeLessThan(5000);
      expect((await events(it.id)).map((e) => e.action)).toEqual(['opened', 'replied']);
    });

    test('mail: a Sent FOLDER counts too (a non-Gmail box), cc recipients count', async () => {
      await setSettings({ followup_mailbox_ids: '2,7' });
      await mail({ from: 'bea@example.com', agoS: 900, mailbox: 7, folder: 'INBOX', labels: null });
      await mail({ from: 'fred@michtax.net', to: 'zed@example.com', cc: 'bea@example.com', agoS: 600, mailbox: 7, folder: 'INBOX.Sent', labels: null });
      await run();
      expect((await items())[0]).toMatchObject({ party_key: 'email:bea@example.com', close_reason: 'replied' });
    });

    test('mail: sent THROUGH YisraCase, in the id shape each adapter really logs, does not close', async () => {
      // gmail adapter: the Gmail API id (= mail_messages.provider_id, lowercase hex). smtp adapter:
      // nodemailer's info.messageId, WITH angle brackets — mail_messages.message_id has them stripped.
      await mail({ from: 'cal@example.com', agoS: 900 });
      await mail({ from: 'dee@example.com', agoS: 900 });
      await sent({ to: 'cal@example.com', agoS: 600, providerId: '19af3c0d2e4b5a61', messageId: 'CAxyz@mail.gmail.com' });
      await sent({ to: 'dee@example.com', agoS: 600, messageId: 'a1b2c3d4-0000-4000-8000-000000000001@4lsg.com' });
      await q(`INSERT INTO email_log (source, message_id, from_email, processed_at) VALUES
        ('outbound-gmail', '19af3c0d2e4b5a61', 'stuart@4lsg.com', NOW()),
        ('outbound-smtp', '<a1b2c3d4-0000-4000-8000-000000000001@4lsg.com>', 'stuart@4lsg.com', NOW())`);
      const out = await run();
      expect(out.replied).toBe(0);
      expect(out.dropped['mail_messages.outbound_via_app']).toBe(2);
      expect((await openItems()).map((i) => i.party_key).sort()).toEqual(['email:cal@example.com', 'email:dee@example.com']);
    });

    test('mail: a pabbly log row (PABBLY-<ms>) joins nothing — that mail counts as typed outside YisraCase', async () => {
      await mail({ from: 'eve@example.com', agoS: 900 });
      await sent({ to: 'eve@example.com', agoS: 600, messageId: 'p1@mail.gmail.com' });
      await q("INSERT INTO email_log (source, message_id, from_email, processed_at) VALUES ('outbound-pabbly', 'PABBLY-1765280000000', 'stuart@4lsg.com', NOW())");
      expect((await run()).replied).toBe(1);
    });

    test('mail: an ingest email_log row (gmail-firm) of the same message is not "via app" — it closes', async () => {
      await mail({ from: 'eve@example.com', agoS: 900 });
      await sent({ to: 'eve@example.com', agoS: 600, providerId: 'cc03' });
      await q("INSERT INTO email_log (source, message_id, from_email, processed_at) VALUES ('gmail-firm', 'cc03', 'stuart@4lsg.com', NOW())");
      expect((await run()).replied).toBe(1);
    });

    test('mail: From = the email_automations address with no email_log row never closes', async () => {
      await mail({ from: 'fay@example.com', agoS: 900 });
      await sent({ from: 'YisraCase <automations@4lsg.com>', to: 'fay@example.com', agoS: 600 });
      const out = await run();
      expect(out.replied).toBe(0);
      expect(out.dropped['mail_messages.outbound_automations']).toBe(1);
    });

    // F1b: a log row's sent_by says who sent it — >= 1 a staff users.user (a person: closes),
    // 0 an automation or API key, NULL a row from before F1b (neither closes). Never IS NOT NULL.
    test('mail: sent through YisraCase closes only when its log row has sent_by >= 1 — on every id probe', async () => {
      for (const p of ['m6', 'm0', 'mnull', 'mnone', 'msmtp', 'mmid', 'mauto', 'mauto0', 'mautonull', 'mautotwo', 'mtwo']) await mail({ from: `${p}@example.com`, agoS: 900 });
      await sent({ to: 'm6@example.com', agoS: 600, providerId: 'b006' });                     // gmail adapter, staff 6
      await sent({ to: 'm0@example.com', agoS: 600, providerId: 'b000' });                     // automation
      await sent({ to: 'mnull@example.com', agoS: 600, providerId: 'b0nu' });                  // before F1b
      await sent({ to: 'mnone@example.com', agoS: 600, providerId: 'b0no' });                  // no log row: typed in Gmail
      await sent({ to: 'msmtp@example.com', agoS: 600, messageId: 'smtp6@4lsg.com' });         // smtp adapter (bracketed), staff 6
      await sent({ to: 'mmid@example.com', agoS: 600, messageId: 'mid6@4lsg.com' });           // logged by bare Message-ID, staff 6
      await sent({ from: 'YisraCase <automations@4lsg.com>', to: 'mauto@example.com', agoS: 600, providerId: 'b0au' });       // automations@, staff 6
      await sent({ from: 'YisraCase <automations@4lsg.com>', to: 'mauto0@example.com', agoS: 600, providerId: 'b0a0' });      // automations@, automation
      await sent({ from: 'YisraCase <automations@4lsg.com>', to: 'mautonull@example.com', agoS: 600, providerId: 'b0an' });   // automations@, before F1b
      await sent({ from: 'YisraCase <automations@4lsg.com>', to: 'mautotwo@example.com', agoS: 600, providerId: 'b0at' });    // automations@, two rows: staff and automation
      await sent({ to: 'mtwo@example.com', agoS: 600, providerId: 'b0tw' });                   // two rows: staff and automation
      await q(`INSERT INTO email_log (source, message_id, from_email, processed_at, sent_by) VALUES
        ('outbound-gmail', 'b006', 'stuart@4lsg.com', NOW(), 6),
        ('outbound-gmail', 'b000', 'stuart@4lsg.com', NOW(), 0),
        ('outbound-gmail', 'b0nu', 'stuart@4lsg.com', NOW(), NULL),
        ('outbound-smtp', '<smtp6@4lsg.com>', 'stuart@4lsg.com', NOW(), 6),
        ('outbound-smtp', 'mid6@4lsg.com', 'stuart@4lsg.com', NOW(), 6),
        ('outbound-gmail', 'b0au', 'automations@4lsg.com', NOW(), 6),
        ('outbound-gmail', 'b0a0', 'automations@4lsg.com', NOW(), 0),
        ('outbound-gmail', 'b0an', 'automations@4lsg.com', NOW(), NULL),
        ('outbound-gmail', 'b0at', 'automations@4lsg.com', NOW(), 6),
        ('outbound-smtp', 'b0at', 'automations@4lsg.com', NOW(), 0),
        ('outbound-gmail', 'b0tw', 'stuart@4lsg.com', NOW(), 6),
        ('outbound-smtp', 'b0tw', 'stuart@4lsg.com', NOW(), 0)`);
      const out = await run();
      expect(Object.fromEntries((await items()).map((i) => [i.party_key.replace(/^email:|@example\.com$/g, ''), i.state]))).toEqual({
        m6: 'done', m0: 'open', mnull: 'open', mnone: 'done', msmtp: 'done', mmid: 'done', mauto: 'done', mauto0: 'open', mautonull: 'open', mautotwo: 'open', mtwo: 'open' });
      expect(out.replied).toBe(5);
      expect(out.dropped['mail_messages.outbound_via_app']).toBe(6);        // m0, mnull, mtwo, mauto0, mautonull, mautotwo
      expect(out.dropped['mail_messages.outbound_automations']).toBeUndefined();   // only unlogged automations@ mail is dropped by the From rule
    });

    test('text: sent through YisraCase closes only when its rc_messages_log row has sent_by >= 1', async () => {
      const N = { s6: '2025550130', s0: '2025550131', snull: '2025550132', snone: '2025550133' };
      for (const n of Object.values(N)) await phone({ other: n, agoS: 900 });
      for (const n of Object.values(N)) await phone({ dir: 'outgoing', other: n, agoS: 600, extra: { provider_message_id: `88800${n.slice(-2)}` } });
      await q(`INSERT INTO rc_messages_log (type, from_number, to_number, status, rc_response, sent_by) VALUES
        ('sms', '${LINE_RC}', '${N.s6}', 'success', '{"id": 8880030}', 6),
        ('sms', '${LINE_RC}', '${N.s0}', 'success', '{"id": 8880031}', 0),
        ('sms', '${LINE_RC}', '${N.snull}', 'success', '{"id": 8880032}', NULL)`);
      const out = await run();
      expect(Object.fromEntries((await items()).map((i) => [i.party_key, i.state]))).toEqual({
        [`phone:${N.s6}`]: 'done', [`phone:${N.s0}`]: 'open', [`phone:${N.snull}`]: 'open', [`phone:${N.snone}`]: 'done' });
      expect(out.replied).toBe(2);
      expect(out.dropped['phone_event_log.outbound_via_app']).toBe(2);
    });

    test('text: typed on a phone closes; sent through YisraCase (Quo string id, RC numeric id) does not', async () => {
      await phone({ other: '2025550110', agoS: 900 });
      await phone({ other: '2025550111', agoS: 900, line: LINE_QUO });
      await phone({ other: '2025550112', agoS: 900 });
      await phone({ dir: 'outgoing', other: '2025550110', agoS: 600, extra: { provider_message_id: '999000111' } });
      await phone({ dir: 'outgoing', other: '2025550111', agoS: 600, line: LINE_QUO, extra: { provider_message_id: 'ACtest-quo-message-0001' } });
      await phone({ dir: 'outgoing', other: '2025550112', agoS: 600, extra: { provider_message_id: '4000000000112' } });
      await q(`INSERT INTO rc_messages_log (type, from_number, to_number, status, rc_response) VALUES
        ('sms', '${LINE_QUO}', '2025550111', 'success', '{"id": "ACtest-quo-message-0001"}'),
        ('sms', '${LINE_RC}', '2025550112', 'success', '{"id": 4000000000112}'),
        ('sms', '${LINE_RC}', '2025550110', 'error', '{"id": 999000111}')`);
      const out = await run();
      expect(out.replied).toBe(1);
      expect(out.dropped['phone_event_log.outbound_via_app']).toBe(2);
      expect((await items()).map((i) => [i.party_key, i.state])).toEqual([
        ['phone:2025550110', 'done'], ['phone:2025550111', 'open'], ['phone:2025550112', 'open']]);
    });

    test('call: connected ≥ the minimum closes; under it, or not connected, does not', async () => {
      for (const n of ['2025550120', '2025550121', '2025550122', '2025550123']) await phone({ type: 'call', other: n, agoS: 900, extra: { provider_status: 'Accepted' } });
      await call('2025550120', 600, 60);                         // exactly the minimum — counts
      await call('2025550121', 600, 59);                         // a second short
      await call('2025550122', 600, 300, 'No Answer');           // not connected
      await call('2025550123', 600, 90, 'completed', LINE_QUO);  // Quo's word for it
      const out = await run();
      expect(out.dropped['phone_event_log.call_short']).toBe(1);
      expect(out.dropped['phone_event_log.call_not_connected']).toBe(1);
      expect((await items()).map((i) => i.state)).toEqual(['done', 'open', 'open', 'done']);
    });

    test('the call minimum is the setting', async () => {
      await setSettings({ followup_reply_call_min_s: '30' });
      await phone({ type: 'call', other: '2025550124', agoS: 900, extra: { provider_status: 'Accepted' } });
      await call('2025550124', 600, 45);
      expect((await run()).replied).toBe(1);
    });

    test('an outbound BEFORE the inbound does not close (it answered something older)', async () => {
      await phone({ dir: 'outgoing', other: '2025550130', agoS: 900 });
      await phone({ other: '2025550130', agoS: 600 });
      const out = await run();
      expect(out.replied).toBe(0);
      const [it] = await items();
      expect(it.state).toBe('open');
      expect(it.last_outbound_at).toBeNull();               // no open item existed when it was seen
    });

    test('an outbound read in a LATER tick but started before the last inbound does not close; it moves last_outbound_at', async () => {
      await phone({ other: '2025550133', agoS: 600 });
      await run();
      // A connected call that STARTED before that text and was logged after it (processed 120 s ago).
      const started = new Date(Date.now() - 900_000);
      await phone({ type: 'call', dir: 'outgoing', other: '2025550133', agoS: 120,
        extra: { provider_status: 'Call connected', started_at: started.toISOString(), ended_at: new Date(started.getTime() + 120_000).toISOString() } });
      const out = await run();
      expect(out.replied).toBe(0);
      const [it] = await items();
      expect(it.state).toBe('open');
      expect(Math.abs(it.last_outbound_at.getTime() - started.getTime())).toBeLessThan(2000);
    });

    test('text: a staff text recorded late (sync recovery) is placed at raw_extra.ts — it does not answer a later inbound', async () => {
      await phone({ other: '2025550134', agoS: 300 });                                       // the client texts at -300
      await phone({ dir: 'outgoing', other: '2025550134', agoS: 120,                           // stored at -120 …
        extra: { ts: new Date(Date.now() - 600_000).toISOString(), provider_message_id: 'q-late' } });   // … sent at -600
      const out = await run();
      expect(out.replied).toBe(0);
      const [it] = await items();
      expect(it.state).toBe('open');
      expect(Math.abs(it.opened_at.getTime() - (Date.now() - 300_000))).toBeLessThan(5000);
    });

    test('text: an inbound stored late is placed at its raw_extra.ts too — a reply after that time closes it', async () => {
      await phone({ other: '2025550135', agoS: 120, extra: { ts: new Date(Date.now() - 900_000).toISOString() } });
      await phone({ dir: 'outgoing', other: '2025550135', agoS: 600 });
      const out = await run();
      expect(out.replied).toBe(1);
      expect((await items())[0].close_reason).toBe('replied');
    });

    test('text: a provider ts LATER than we stored the row is not believed (the earlier of the two wins)', async () => {
      await phone({ other: '2025550138', agoS: 300 });
      await phone({ dir: 'outgoing', other: '2025550138', agoS: 600, extra: { ts: new Date(Date.now() - 100_000).toISOString() } });
      expect((await run()).replied).toBe(0);
      expect((await items())[0].state).toBe('open');
    });

    test('text: a ts more than TEXT_TS_MAX_EARLY_S before storage is not believed (counted); two days early is', async () => {
      await phone({ other: '2025550139', agoS: 600, extra: { ts: new Date(1765280000).toISOString() } });   // epoch SECONDS read as ms → January 1970
      await phone({ other: '2025550140', agoS: 600, extra: { ts: new Date(Date.now() - 2 * 86_400_000).toISOString() } });
      const out = await run();
      expect(out.text_ts_ignored).toBe(1);
      const by = Object.fromEntries((await items()).map((i) => [i.party_key, i.opened_at.getTime()]));
      expect(Math.abs(by['phone:2025550139'] - (Date.now() - 600_000))).toBeLessThan(5000);
      expect(Math.abs(by['phone:2025550140'] - (Date.now() - 2 * 86_400_000))).toBeLessThan(5000);
      expect(sweep.TEXT_TS_MAX_EARLY_S).toBe(7 * 86_400);
    });

    test('text: a row the delivery sync recovered as history (raw_extra.backfill) is skipped and counted', async () => {
      await phone({ other: '2025550136', agoS: 900 });
      await phone({ dir: 'outgoing', other: '2025550136', agoS: 600, extra: { backfill: true } });
      await phone({ other: '2025550137', agoS: 600, extra: { backfill: true } });
      const out = await run();
      expect(out.replied).toBe(0);
      expect(out.dropped['phone_event_log.backfill']).toBe(2);
      expect((await items()).map((i) => [i.party_key, i.state])).toEqual([['phone:2025550136', 'open']]);
    });

    test('mail: a send to firm addresses only answers no one — counted outbound_firm_only', async () => {
      await mail({ from: 'ivy@example.com', agoS: 900 });
      await sent({ to: 'it@4lsg.com', cc: 'Rena <rena@4lsg.com>', agoS: 600 });
      const out = await run();
      expect(out.dropped['mail_messages.outbound_firm_only']).toBe(1);
      expect((await items())[0].state).toBe('open');
    });

    test('a span re-run after a partial attempt counts each close once', async () => {
      await mail({ from: 'jon@example.com', agoS: 900 });
      await mail({ from: 'kim@example.com', agoS: 900 });
      await run();
      const kim = (await items()).find((i) => i.party_key === 'email:kim@example.com').id;
      // The second recipient's event fails ONCE with a duplicate-key error, after the first was written in
      // the same span; the MyISAM flag survives the rollback, so the re-run goes through.
      await q('DROP TABLE IF EXISTS fault_once');
      await q('CREATE TABLE fault_once (n int NOT NULL) ENGINE=MyISAM');
      await q('INSERT INTO fault_once VALUES (0)');
      await q(`CREATE TRIGGER fe_once BEFORE INSERT ON followup_events FOR EACH ROW BEGIN
                 IF NEW.action = 'replied' AND NEW.item_id = ${kim} AND (SELECT n FROM fault_once) = 0 THEN
                   UPDATE fault_once SET n = 1;
                   SIGNAL SQLSTATE '23000' SET MYSQL_ERRNO = 1062, MESSAGE_TEXT = 'injected duplicate';
                 END IF; END`);
      try {
        await sent({ to: 'jon@example.com, kim@example.com', agoS: 600 });
        const out = await run();
        expect((await q('SELECT n FROM fault_once'))[0].n).toBe(1);     // the fault really fired
        expect(out.replied).toBe(2);
        const all = await items();
        expect(all.map((i) => i.close_reason)).toEqual(['replied', 'replied']);
        expect((await q("SELECT COUNT(*) n FROM followup_events WHERE action = 'replied'"))[0].n).toBe(2);
      } finally {
        await q('DROP TRIGGER IF EXISTS fe_once');
        await q('DROP TABLE IF EXISTS fault_once');
      }
    });

    test('ORDER: the person texts, the firm emails back — closed even though mail is read before texts', async () => {
      await contact(530, { phones: ['2025550131'], emails: ['gus@example.com'] });
      await phone({ other: '2025550131', agoS: 900 });
      await sent({ to: 'gus@example.com', agoS: 600 });
      await run();
      expect((await items()).map((i) => [i.party_key, i.state, i.close_reason])).toEqual([['contact:530', 'done', 'replied']]);
    });

    test('ORDER across rounds: a reply in one source waits while another source\'s full batch may hold an earlier inbound', async () => {
      sweep.limits.batch = 2;
      await contact(532, { phones: ['2025550132'], emails: ['hal@example.com'] });
      await mail({ from: 'x1@example.com', agoS: 1000 });
      await mail({ from: 'x2@example.com', agoS: 990 });             // mail's first batch is full, last at -990
      await mail({ from: 'hal@example.com', agoS: 950 });            // second batch: the contact writes in
      await phone({ dir: 'outgoing', other: '2025550132', agoS: 900 }); // the firm texts back, after it
      const out = await run();
      expect(out.rounds).toBeGreaterThan(1);
      expect((await items()).find((i) => i.party_key === 'contact:532')).toMatchObject({ state: 'done', close_reason: 'replied' });
    });
  });

  // ── Transcripts ────────────────────────────────────────────────────────────
  describe('transcripts only mark', () => {
    beforeEach(() => reset());

    test('reached_voicemail true marks the open item; false, restricted, or outgoing marks nothing', async () => {
      const a = await phone({ type: 'call', other: '2025550140', agoS: 900, extra: { provider_status: 'Accepted' } });
      const b = await phone({ type: 'call', other: '2025550141', agoS: 900, extra: { provider_status: 'Accepted' } });
      const c = await phone({ type: 'call', other: '2025550142', agoS: 900, extra: { provider_status: 'Accepted' } });
      await transcript({ eventId: a, summary: { reached_voicemail: true } });
      await transcript({ eventId: b, summary: { reached_voicemail: false } });
      await transcript({ eventId: c, summary: { reached_voicemail: true }, restricted: 1 });
      const out = await run();
      expect(out.marked).toBe(1);
      expect(out.dropped['comms_transcripts.restricted']).toBe(1);
      expect(out.dropped['comms_transcripts.no_voicemail']).toBe(1);
      const byParty = Object.fromEntries((await items()).map((i) => [i.party_key, i.channels]));
      expect(byParty['phone:2025550140'].split(',').sort()).toEqual(['call', 'voicemail']);
      expect(byParty['phone:2025550141']).toBe('call');
      expect(byParty['phone:2025550142']).toBe('call');
    });

    test('an OUTGOING call\'s voicemail (one we left) marks nothing', async () => {
      await phone({ other: '2025550145', agoS: 900 });
      const c = await phone({ type: 'call', dir: 'outgoing', other: '2025550145', agoS: 800, extra: { provider_status: 'no-answer' } });
      await transcript({ eventId: c, kind: 'voicemail', summary: { reached_voicemail: true } });
      const out = await run();
      expect(out.marked).toBe(0);
      expect(out.dropped['comms_transcripts.not_incoming']).toBe(1);
      expect((await items())[0].channels).toBe('sms');
    });

    test('a transcript inside the commit lag is held back until it is old enough', async () => {
      const c = await phone({ type: 'call', other: '2025550146', agoS: 900, extra: { provider_status: 'Accepted' } });
      const t = await transcript({ eventId: c, kind: 'voicemail', agoS: 10 });
      let out = await run();
      expect(out.read.comms_transcripts).toBe(0);
      expect((await items())[0].channels).toBe('call');
      await q('UPDATE comms_transcripts SET updated_at = UTC_TIMESTAMP() - INTERVAL 120 SECOND WHERE id = ?', [t]);
      out = await run();
      expect(out.marked).toBe(1);
      expect((await items())[0].channels.split(',').sort()).toEqual(['call', 'voicemail']);
    });

    test('a summary without the key marks nothing; a voicemail media marks without a summary', async () => {
      const a = await phone({ type: 'call', other: '2025550143', agoS: 900, extra: { provider_status: 'no-answer' } });
      const b = await phone({ type: 'call', other: '2025550144', agoS: 900, extra: { provider_status: 'no-answer' } });
      await transcript({ eventId: a, summary: { summary: 'x' } });
      await transcript({ eventId: b, kind: 'voicemail' });
      await run();
      const byParty = Object.fromEntries((await items()).map((i) => [i.party_key, i.channels]));
      expect(byParty['phone:2025550143']).toBe('call');
      expect(byParty['phone:2025550144'].split(',').sort()).toEqual(['call', 'voicemail']);
    });

    test('a transcript never opens an item, and re-reading it (a later write) is a no-op', async () => {
      const a = await phone({ type: 'call', other: '2025550145', agoS: 900, extra: { provider_status: 'Accepted' } });
      await phone({ dir: 'outgoing', other: '2025550145', agoS: 800 });          // answered → no open item
      const t = await transcript({ eventId: a, summary: { reached_voicemail: true } });
      const out = await run();
      expect(out.marked).toBe(0);
      expect(await openItems()).toHaveLength(0);
      const b = await phone({ type: 'call', other: '2025550146', agoS: 700, extra: { provider_status: 'Accepted' } });
      await transcript({ eventId: b, summary: { reached_voicemail: true }, agoS: 200 });
      await run();
      await q('UPDATE comms_transcripts SET updated_at = UTC_TIMESTAMP() - INTERVAL 90 SECOND WHERE id <> ?', [t]);
      const again = await run();
      expect(again.marked).toBe(0);
      const it = (await items()).find((i) => i.party_key === 'phone:2025550146');
      expect((await events(it.id)).map((e) => e.action)).toEqual(['opened', 'marked']);
    });

    test('the transcripts cursor never moves back on an updated_at tie (both sides compared as DATETIME)', async () => {
      const c1 = await phone({ type: 'call', other: '2025550147', agoS: 900, extra: { provider_status: 'Accepted' } });
      const c2 = await phone({ type: 'call', other: '2025550148', agoS: 900, extra: { provider_status: 'Accepted' } });
      const t1 = await transcript({ eventId: c1, summary: { reached_voicemail: false }, agoS: 300 });
      const t2 = await transcript({ eventId: c2, summary: { reached_voicemail: false }, agoS: 300 });
      await q('UPDATE comms_transcripts SET updated_at = (SELECT x FROM (SELECT MIN(updated_at) x FROM comms_transcripts) y)');
      await run();
      const cur = async () => (await q("SELECT last_id, last_ts FROM followup_cursors WHERE source = 'comms_transcripts'"))[0];
      const at = await cur();
      expect(Number(at.last_id)).toBe(t2);
      // A flush of the earlier row of the same second must not move it back …
      await sweep._writeCursor(pool, 'comms_transcripts', { id: t1, ts: at.last_ts }, false);
      expect(Number((await cur()).last_id)).toBe(t2);
      // … and an applied event at or behind the cursor stops the tick.
      for (const id of [t1, t2]) {
        await expect(sweep._writeCursor(pool, 'comms_transcripts', { id, ts: at.last_ts }, true))
          .rejects.toMatchObject({ code: 'FOLLOWUP_CURSOR_MOVED' });
      }
      await sweep._writeCursor(pool, 'comms_transcripts', { id: t2 + 1, ts: at.last_ts }, true);   // forward on the same second
      expect(Number((await cur()).last_id)).toBe(t2 + 1);
    });

    test('the same-second updated_at tie: a batch boundary between two rows of one second loses neither', async () => {
      sweep.limits.batch = 1;
      const a = await phone({ type: 'call', other: '2025550147', agoS: 900, extra: { provider_status: 'Accepted' } });
      const b = await phone({ type: 'call', other: '2025550148', agoS: 900, extra: { provider_status: 'Accepted' } });
      const ta = await transcript({ eventId: a, summary: { reached_voicemail: true } });
      const tb = await transcript({ eventId: b, summary: { reached_voicemail: true } });
      await q('UPDATE comms_transcripts SET updated_at = UTC_TIMESTAMP() - INTERVAL 120 SECOND');
      const [same] = await q('SELECT COUNT(DISTINCT updated_at) n FROM comms_transcripts');
      expect(same.n).toBe(1);
      const out = await run();
      expect(out.marked).toBe(2);
      const [cur] = await q("SELECT last_id FROM followup_cursors WHERE source = 'comms_transcripts'");
      expect(Number(cur.last_id)).toBe(Math.max(ta, tb));
    });
  });

  // ── Re-key / merge ─────────────────────────────────────────────────────────
  describe('unknown parties that become contacts', () => {
    beforeEach(() => reset());

    test('an unknown number re-keys to contact:<id> on the next tick when the contact has no item', async () => {
      await phone({ other: '2025550150', agoS: 900 });
      await run();
      await contact(550, { phones: ['2025550150'] });
      const out = await run();
      expect(out.rekeyed).toBe(1);
      const [it] = await items();
      expect(it).toMatchObject({ party_key: 'contact:550', contact_id: 550, state: 'open' });
      const ev = await events(it.id);
      expect(ev.map((e) => e.action)).toEqual(['opened', 'rekeyed']);
      expect(ev[1].detail).toEqual({ from: 'phone:2025550150', to: 'contact:550' });
    });

    test('more unresolvable unknown items than the re-key scan never starve a newer one that resolves', async () => {
      sweep.limits.rekeyScan = 2;
      for (const n of [1, 2, 3]) await phone({ other: `202555019${n}`, agoS: 900 - n });  // never become contacts
      await phone({ other: '2025550194', agoS: 800 });
      await run();
      await contact(594, { phones: ['2025550194'] });
      const out = await run();
      expect(out.rekeyed).toBe(1);
      expect((await openItems()).map((i) => i.party_key)).toEqual(['phone:2025550191', 'phone:2025550192', 'phone:2025550193', 'contact:594']);
    });

    test('the three-way case: an open phone: item AND an open email: item of one new contact → one item, the other merged', async () => {
      await phone({ other: '2025550151', agoS: 900 });
      await mail({ from: 'ivy@example.com', agoS: 800 });
      await run();
      await contact(551, { phones: ['2025550151'], emails: ['ivy@example.com'] });
      const out = await run();
      expect(out).toMatchObject({ rekeyed: 1, merged: 1 });
      const all = await items();
      const open = all.filter((i) => i.state === 'open');
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({ party_key: 'contact:551', inbound_count: 2 });
      expect(open[0].channels.split(',').sort()).toEqual(['email', 'sms']);
      const loser = all.find((i) => i.state === 'done');
      expect(loser).toMatchObject({ close_reason: 'merged', party_key: 'email:ivy@example.com' });
      expect((await events(loser.id)).map((e) => [e.action, e.detail.into])).toEqual([['opened', undefined], ['merged', open[0].id]]);
      expect((await events(open[0].id)).map((e) => e.action)).toEqual(['opened', 'rekeyed', 'absorbed']);
    });

    test('an unknown item folds into the contact\'s EXISTING open item (merged, counts added)', async () => {
      await contact(552, { emails: ['jo@example.com'] });
      await mail({ from: 'jo@example.com', agoS: 900 });
      await phone({ other: '2025550152', agoS: 800 });
      await run();
      await q("INSERT INTO contact_phones (contact_id, phone) VALUES (552, '2025550152')");
      const out = await run();
      expect(out).toMatchObject({ rekeyed: 0, merged: 1 });
      const open = await openItems();
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({ party_key: 'contact:552', inbound_count: 2 });
    });
  });

  // ── Hard drops ─────────────────────────────────────────────────────────────
  describe('hard drops — counted, never silent', () => {
    beforeEach(() => reset());

    test('mail: firm sender, sender pattern (address listed), label family, archived unlabelled, no sender, another mailbox', async () => {
      await mail({ from: 'Rena <rena@4lsg.com>' });                              // a firm domain
      await mail({ from: 'it@4lsg.com' });                                       // a mailbox address
      await mail({ from: 'x@sub.4lsg.com' });                                    // a subdomain of a firm domain
      await mail({ from: 'fred@michtax.net' });                                  // another mailbox's address
      await mail({ from: 'Billing <NoReply-Billing@vendor.com>' });              // *noreply*@*
      await mail({ from: 'MAILER-DAEMON@mx.example.com' });                      // mailer-daemon@*
      await mail({ from: 'court@example.gov', labels: ['\\Inbox', 'Court Notices/341 Ch7'] });  // a nested label
      await mail({ from: 'ads@example.com', labels: ['Marketing'] });
      await mail({ from: 'old@example.com', labels: [] });                       // archived, no user label
      await mail({ from: 'kept@example.com', labels: ['DOCS'] });                // archived WITH a user label — kept
      await mail({ from: 'nobody' });                                             // no address
      await mail({ from: 'other@example.com', mailbox: 7, folder: 'INBOX', labels: null }); // not a swept mailbox
      const out = await run();
      expect(out.dropped).toMatchObject({
        'mail_messages.firm_sender': 4, 'mail_messages.drop_sender': 2, 'mail_messages.drop_label': 2,
        'mail_messages.not_inbox': 1, 'mail_messages.no_sender': 1,
      });
      expect(out.dropped_labels).toEqual({ 'Court Notices': 1, Marketing: 1 });
      expect(out.dropped_senders.sort()).toEqual(['mailer-daemon@mx.example.com', 'noreply-billing@vendor.com']);
      expect(out.dropped_senders_total).toBe(2);
      expect(out.read.mail_messages).toBe(11);
      expect((await items()).map((i) => i.party_key)).toEqual(['email:kept@example.com']);
    });

    test('mail: backlog (stored > 3 days after its Date) and a Date > 1 day after storage are dropped, never fresh', async () => {
      await mail({ from: 'old1@example.com', agoS: 600, dateAgoS: 10 * 86_400 });           // a new folder's history
      await sent({ to: 'kept2@example.com', agoS: 600, dateAgoS: 400 * 86_400 });            // an old sent message re-stored
      await mail({ from: 'fut@example.com', agoS: 600, dateAgoS: -30 * 86_400 });            // dated a month ahead
      await mail({ from: 'kept1@example.com', agoS: 600, dateAgoS: 2 * 86_400 });            // two days in transit: kept
      await mail({ from: 'kept2@example.com', agoS: 900 });
      const out = await run();
      expect(out.dropped['mail_messages.backlog']).toBe(2);
      expect(out.dropped['mail_messages.date_future']).toBe(1);
      expect(out.replied).toBe(0);
      expect((await items()).map((i) => [i.party_key, i.state]).sort()).toEqual([
        ['email:kept1@example.com', 'open'], ['email:kept2@example.com', 'open']]);
      expect(sweep.MAIL_BACKLOG_HORIZON_S).toBe(3 * 86_400);
      expect(sweep.MAIL_FUTURE_SKEW_S).toBe(86_400);
    });

    test('the dropped-sender list is capped; the total is not', async () => {
      sweep.limits.droppedSendersCap = 2;
      try {
        for (const n of [1, 2, 3, 4]) await mail({ from: `noreply${n}@x.com` });
        await mail({ from: 'noreply1@x.com' });
        const out = await run();
        expect(out.dropped_senders).toEqual(['noreply1@x.com', 'noreply2@x.com']);
        expect(out.dropped_senders_total).toBe(5);
      } finally { sweep.limits.droppedSendersCap = 50; }
    });

    test('phone: suppressed, firm-to-firm, excluded line, short code, international, no party, a firm line', async () => {
      await phone({ other: '2025550160', suppressed: 1 });
      await phone({ other: '2025550161', extra: { firmToFirm: true } });
      await phone({ other: '2025550162', line: LINE_EXCLUDED });
      await phone({ other: '72727' });
      await phone({ other: '972501234567' });
      await phone({ other: null });
      await phone({ other: LINE_QUO });                                          // another firm line as the other party
      await phone({ other: '2025550163' });                                      // kept
      const out = await run();
      expect(out.dropped).toMatchObject({
        'phone_event_log.suppressed': 1, 'phone_event_log.firm_to_firm': 1, 'phone_event_log.excluded_line': 1,
        'phone_event_log.short_code': 1, 'phone_event_log.non_10_digit': 1, 'phone_event_log.no_party': 1,
        'phone_event_log.firm_line': 1,
      });
      expect((await items()).map((i) => i.party_key)).toEqual(['phone:2025550163']);
    });

    test('a firm-to-firm OUTGOING text does not answer anyone either', async () => {
      await phone({ other: '2025550164', agoS: 900 });
      await phone({ dir: 'outgoing', other: '2025550164', agoS: 600, extra: { firmToFirm: true } });
      expect((await run()).replied).toBe(0);
    });
  });

  // ── Cursors, the commit lag, the lock ──────────────────────────────────────
  describe('cursors, commit lag and the tick lock', () => {
    beforeEach(() => reset());

    test('a tick that dies mid-batch resumes after the last applied row — nothing counted twice', async () => {
      for (const n of [1, 2, 3, 4]) await phone({ other: `202555017${n}`, agoS: 900 - n });
      // The third item's opened event fails, as a dead connection would — a real engine error, not a stub.
      await q(`CREATE TRIGGER fe_fault BEFORE INSERT ON followup_events FOR EACH ROW BEGIN
                 IF NEW.action = 'opened' AND (SELECT party_key FROM followup_items WHERE id = NEW.item_id) = 'phone:2025550173'
                 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected'; END IF; END`);
      await expect(run()).rejects.toThrow(/injected/);
      expect((await items()).map((i) => i.party_key)).toEqual(['phone:2025550171', 'phone:2025550172']);
      await q('DROP TRIGGER fe_fault');
      const out = await run();
      expect(out.opened).toBe(2);
      const all = await items();
      expect(all.map((i) => [i.party_key, i.inbound_count])).toEqual([
        ['phone:2025550171', 1], ['phone:2025550172', 1], ['phone:2025550173', 1], ['phone:2025550174', 1]]);
      expect((await q('SELECT COUNT(*) n FROM followup_events'))[0].n).toBe(4);
    });

    test('a row inside the commit lag is held back; a LOWER id that commits late is still picked up', async () => {
      const late = await pool.getConnection();
      try {
        await late.query('START TRANSACTION');
        const lowId = await phone({ other: '2025550180', agoS: 30, conn: late });     // id N, not yet committed
        const highId = await phone({ other: '2025550181', agoS: 30 });                // id N+1, committed
        expect(highId).toBeGreaterThan(lowId);
        const first = await run();
        expect(first.read.phone_event_log).toBe(0);                                   // N+1 is younger than the lag
        expect(first.held_back).toBe(1);
        await late.query('COMMIT');
      } finally { late.release(); }
      await q('UPDATE phone_event_log SET processed_at = UTC_TIMESTAMP() - INTERVAL 120 SECOND');   // a minute passes
      await run();
      expect((await items()).map((i) => i.party_key).sort()).toEqual(['phone:2025550180', 'phone:2025550181']);
    });

    test('a via-app text whose log row lands after the echo, inside the lag, does not close', async () => {
      await phone({ other: '2025550182', agoS: 900 });
      await phone({ dir: 'outgoing', other: '2025550182', agoS: 20, extra: { provider_message_id: '777000182' } });
      await run();                                                                     // the echo is held back
      await q(`INSERT INTO rc_messages_log (type, from_number, to_number, status, rc_response) VALUES ('sms', '${LINE_RC}', '2025550182', 'success', '{"id": 777000182}')`);
      await q("UPDATE phone_event_log SET processed_at = UTC_TIMESTAMP() - INTERVAL 90 SECOND WHERE direction = 'outgoing'");
      const out = await run();
      expect(out.replied).toBe(0);
      expect((await items())[0].state).toBe('open');
    });

    test('mail is held back by ingested_at, never by the sender\'s Date header', async () => {
      await mail({ from: 'kim@example.com', agoS: 10, dateAgoS: 86_400 });           // claims yesterday, stored 10 s ago
      expect((await run()).read.mail_messages).toBe(0);
      await mail({ from: 'lou@example.com', agoS: 900, dateAgoS: -3600 });           // a Date an hour in the future
      await q("UPDATE mail_messages SET ingested_at = UTC_TIMESTAMP() - INTERVAL 600 SECOND WHERE from_addr = 'kim@example.com'");
      await run();
      const lou = (await items()).find((i) => i.party_key === 'email:lou@example.com');
      expect(Math.abs(lou.opened_at.getTime() - (Date.now() - 900_000))).toBeLessThan(5000);  // clamped to ingested_at
    });

    test('a tick whose lock connection died runs beside a second tick: the row applies once, one tick stops CURSOR_MOVED', async () => {
      await phone({ other: '2025550195', agoS: 900 });
      await q('CREATE TRIGGER fi_slow BEFORE INSERT ON followup_items FOR EACH ROW DO SLEEP(2)');
      const a = run();
      // Wait (bounded) until tick A is inside its insert, then kill the connection holding its tick lock.
      let holder = null;
      for (let i = 0; i < 50 && !holder; i++) {
        const [row] = await q("SELECT COUNT(*) n FROM information_schema.PROCESSLIST WHERE STATE = 'User sleep'");
        if (Number(row.n) > 0) holder = (await q(`SELECT IS_USED_LOCK(${sweep.LOCK_EXPR}) AS id`))[0].id;
        else await sleep(100);
      }
      expect(holder).not.toBeNull();
      await q(`KILL ${Number(holder)}`);
      // KILL returns once the thread is flagged; the user lock is released in its cleanup, later.
      let free = 0;
      for (let i = 0; i < 50 && !free; i++) {
        free = Number((await q(`SELECT IS_FREE_LOCK(${sweep.LOCK_EXPR}) AS f`))[0].f);
        if (!free) await sleep(100);
      }
      expect(free).toBe(1);
      const b = run();                                  // takes the freed lock, reads the same cursor
      const [ra, rb] = await within(Promise.allSettled([a, b]), 20_000, 'both ticks');
      const rejected = [ra, rb].filter((r) => r.status === 'rejected');
      expect(rejected.map((r) => r.reason.code)).toEqual(['FOLLOWUP_CURSOR_MOVED']);
      const all = await items();
      expect(all.map((i) => [i.party_key, i.inbound_count])).toEqual([['phone:2025550195', 1]]);
      expect((await events(all[0].id)).map((e) => e.action)).toEqual(['opened']);
    });

    test('two ticks at once: the second returns skipped:"locked" and counts nothing', async () => {
      await phone({ other: '2025550190' });
      const holder = await pool.getConnection();
      try {
        const [[g]] = await holder.query(`SELECT GET_LOCK(${sweep.LOCK_EXPR}, 0) AS got`);
        expect(Number(g.got)).toBe(1);
        const out = await run();
        expect(out.skipped).toBe('locked');
        expect(await items()).toHaveLength(0);
        await holder.query(`SELECT RELEASE_LOCK(${sweep.LOCK_EXPR})`);
      } finally { holder.release(); }
      const both = await within(Promise.all([run(), run()]), 15_000, 'two concurrent ticks');
      expect(both.filter((o) => o.opened === 1)).toHaveLength(1);
      expect(await items()).toHaveLength(1);
    });
  });

  // ── The switch and the config ──────────────────────────────────────────────
  describe('switch and config', () => {
    beforeEach(() => reset());

    test("'0' reads nothing and moves no cursor; a missing row is on; force runs it off", async () => {
      await setSettings({ followup_sweep_enabled: '0' });
      await phone({ other: '2025550195' });
      const off = await run();
      expect(off).toMatchObject({ enabled: false, rounds: 0 });
      expect(Number((await q("SELECT last_id FROM followup_cursors WHERE source = 'phone_event_log'"))[0].last_id)).toBe(0);
      expect((await run({ force: true })).opened).toBe(1);
      await setSettings({ followup_sweep_enabled: null });
      await phone({ other: '2025550196' });
      expect((await run()).opened).toBe(1);
    });

    test("with the switch '0' the job's function returns success and writes nothing — not an item, an event or a cursor", async () => {
      await setSettings({ followup_sweep_enabled: '0' });
      await phone({ other: '2025550197' });
      await mail({ from: 'off@example.com' });
      const snap = () => q('SELECT source, last_id, last_ts, updated_at FROM followup_cursors ORDER BY source');
      const before = await snap();
      const fns = require('../lib/internal_functions/followupSweep');   // the job's function, not the whole registry (it builds other pools)
      const r = await fns.followup_sweep({}, pool);
      expect(r.success).toBe(true);
      expect(r.output).toMatchObject({ enabled: false, rounds: 0, opened: 0, caught_up: false, stop: null });
      expect(r.output.read).toEqual({ mail_messages: 0, phone_event_log: 0, comms_transcripts: 0 });
      expect(await snap()).toEqual(before);
      expect(await q('SELECT id FROM followup_items')).toEqual([]);
      expect(await q('SELECT id FROM followup_events')).toEqual([]);
    });

    test('a bad setting stops the sweep with an alert and reads nothing', async () => {
      const { alert } = require('../lib/alerting');
      alert.mockClear();
      await setSettings({ followup_drop_labels: '{"not":"a list"}' });
      await phone({ other: '2025550197' });
      const out = await run();
      expect(out.stop).toBe('config');
      expect(out.problems.join(' ')).toMatch(/followup_drop_labels/);
      expect(alert).toHaveBeenCalledWith(pool, expect.objectContaining({ kind: 'followup_sweep_config', severity: 'error' }));
      expect(await items()).toHaveLength(0);
    });

    test('no mailbox set: mail is not read and its cursor waits; phones still sweep', async () => {
      await setSettings({ followup_mailbox_ids: '' });
      await mail({ from: 'max@example.com' });
      await phone({ other: '2025550198' });
      const out = await run();
      expect(out.read.mail_messages).toBe(0);
      expect(Number((await q("SELECT last_id FROM followup_cursors WHERE source = 'mail_messages'"))[0].last_id)).toBe(0);
      expect((await items()).map((i) => i.party_key)).toEqual(['phone:2025550198']);
    });
  });

  // ── The backfill ───────────────────────────────────────────────────────────
  describe('--backfill-days', () => {
    beforeEach(() => reset({ followup_sweep_enabled: '0' }));

    test('moves the cursors N days back, sweeps with the switch off, reports; refuses a second run', async () => {
      await phone({ other: '2025550200', agoS: 20 * 86_400 });                         // older than the window
      await phone({ other: '2025550201', agoS: 3 * 86_400 });
      await mail({ from: 'noreply@x.com', agoS: 2 * 86_400 });
      await mail({ from: 'ned@example.com', agoS: 86_400 });
      await sent({ to: 'ned@example.com', agoS: 3600 });
      await q("UPDATE followup_cursors SET last_id = 99999 WHERE source <> 'comms_transcripts'");   // "now"
      const lines = [];
      const r = await migrate.backfill(pool, 14, { log: (l) => lines.push(l) });
      expect(r.out).toMatchObject({ opened: 2, replied: 1, caught_up: true });
      const text = lines.join('\n');
      expect(text).toMatch(/done \/ replied: 1/);
      expect(text).toMatch(/open: 1/);
      expect(text).toMatch(/mail_messages\.drop_sender: 1/);
      expect(text).toMatch(/^ {2}noreply@x\.com$/m);
      expect(text).toMatch(/GO — backfilled 14 day\(s\); the switch is still "0"\. Next: review the counts above, then node scripts\/followupsF1Migrate\.js --job \(the F1 code must be live\)\.$/);
      expect((await items()).map((i) => i.party_key).sort()).toEqual(['email:ned@example.com', 'phone:2025550201']);
      await expect(migrate.backfill(pool, 14, quiet)).rejects.toThrow(/already holds 2 row/);
      await expect(migrate.backfill(pool, 0, quiet)).rejects.toThrow(/1 to 90/);
    });

    test('runs under the tick lock: while a tick holds it, nothing moves and the operator is told to rerun', async () => {
      await phone({ other: '2025550202', agoS: 3 * 86_400 });
      await q("UPDATE followup_cursors SET last_id = 99999 WHERE source <> 'comms_transcripts'");
      const holder = await pool.getConnection();
      try {
        await holder.query(`SELECT GET_LOCK(${sweep.LOCK_EXPR}, 0)`);
        const err = await migrate.backfill(pool, 14, quiet).catch((e) => e);
        expect(err.message).toMatch(/did not run: locked/);
        expect(err.next).toMatch(/nothing was moved; rerun the same command/);
      } finally {
        await holder.query(`SELECT RELEASE_LOCK(${sweep.LOCK_EXPR})`);
        holder.release();
      }
      expect((await q("SELECT last_id FROM followup_cursors WHERE source = 'phone_event_log'"))[0].last_id).toBe(99999);
      expect(await items()).toEqual([]);
    });

    test('the three cursors move together: one failing UPDATE leaves all three where they were, and the NO-GO says so', async () => {
      await phone({ other: '2025550203', agoS: 3 * 86_400 });
      await q("UPDATE followup_cursors SET last_id = 99999 WHERE source <> 'comms_transcripts'");
      await q(`CREATE TRIGGER fc_fault BEFORE UPDATE ON followup_cursors FOR EACH ROW BEGIN
                 IF NEW.source = 'comms_transcripts' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected cursor'; END IF; END`);
      const err = await migrate.backfill(pool, 14, quiet).catch((e) => e);
      expect(err.message).toMatch(/injected cursor/);
      expect(err.next).toMatch(/^nothing was moved/);
      expect((await q("SELECT source, last_id FROM followup_cursors WHERE source <> 'comms_transcripts' ORDER BY source")).map((r) => Number(r.last_id)))
        .toEqual([99999, 99999]);
      expect(await items()).toEqual([]);
    });

    test('a backfill that stops part-way names --backfill-resume; a rerun is refused with the same pointer; resume finishes once', async () => {
      for (const n of [1, 2, 3]) await phone({ other: `202555021${n}`, agoS: 2 * 86_400 - n });
      await q("UPDATE followup_cursors SET last_id = 99999 WHERE source <> 'comms_transcripts'");
      await q(`CREATE TRIGGER fe_fault BEFORE INSERT ON followup_events FOR EACH ROW BEGIN
                 IF NEW.action = 'opened' AND (SELECT party_key FROM followup_items WHERE id = NEW.item_id) = 'phone:2025550212'
                 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'injected'; END IF; END`);
      const err = await migrate.backfill(pool, 14, quiet).catch((e) => e);
      expect(err.message).toMatch(/injected/);
      expect(err.next).toMatch(/stopped part-way.*--backfill-resume/);
      await q('DROP TRIGGER fe_fault');
      const again = await migrate.backfill(pool, 14, quiet).catch((e) => e);
      expect(again.message).toMatch(/already holds 1 row/);
      expect(again.next).toMatch(/nothing was moved.*--backfill-resume/);
      const lines = [];
      const r = await migrate.backfill(pool, null, { log: (l) => lines.push(l), resume: true });
      expect(r.out.opened).toBe(2);
      expect(lines[lines.length - 1]).toMatch(/GO — backfill finished; the switch is still "0"/);
      expect((await items()).map((i) => [i.party_key, i.inbound_count])).toEqual([
        ['phone:2025550211', 1], ['phone:2025550212', 1], ['phone:2025550213', 1]]);
    });
  });
});
