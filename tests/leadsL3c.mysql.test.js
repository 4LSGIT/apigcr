/**
 * Leads L3c on real MySQL — the column, the migration script that adds it,
 * the read that finds a booking's visit, and what createAppt does with it.
 *
 * Gated: YC_TEST_MYSQL_URL names a scratch `*_test` database (never the
 * production proxy port). Give it its OWN database (yc_leads_l3c_test): it
 * drops and rebuilds every table it touches, and sibling twins (leadsL2a,
 * leadsL3a, leadsL3b, bookingSrcTag) build the same names. Tables are lifted
 * from ref/database.sql with their key / AUTO_INCREMENT blocks
 * (tests/helpers/commsArchiveSchema.js), FK constraints left out; `appts`
 * keeps its STORED generated column appt_end, which is what an INSTANT ADD
 * COLUMN has to get past. appts.appt_attribution is dropped first when the
 * dump already holds it, so the script is always proven from "absent".
 *
 * Real apptService.createAppt / rescheduleAppt, logService,
 * lib/withTransaction and services/pageVisitService (recordVisit and
 * findBookingVisit) on a real pool. Stubbed: the sequence engine, Google
 * Calendar, SMS / email, hooks, the event emit and the alert writer.
 *
 * What it pins on the engine (a mocked query cannot):
 *   - scripts/leadsL3cMigrate.js: CHECK writes nothing; --apply adds the
 *     column with ALGORITHM=INSTANT (the engine accepts it on `appts`), as
 *     nullable json with the comment; a second run changes nothing; a column
 *     of another shape, a trigger on `appts` and a database without
 *     page_visits.appt_id are refused with nothing added;
 *   - the read: this view's visit and no other's, a booking page's and no
 *     other kind's, not a taken one, and the bound to the second on the
 *     server's own UTC clock; the token is compared case-sensitively; the
 *     time comes back as ISO text whatever the session's zone;
 *   - appts.appt_attribution: the copy reads back equal (keys sorted — MySQL
 *     re-orders them), odd characters byte for byte, readable by path;
 *   - ONE WRITE: the claim and the copy commit with the appointment, and when
 *     the log entry fails none of the three exists;
 *   - THE SAVEPOINT: with the column absent the appointment is made, the
 *     claim is undone by the engine, and the visit can be claimed later;
 *   - THE RACE, on two connections: a booking whose visit another open
 *     transaction has claimed WAITS on the row; when that one commits it
 *     books with no attribution, when that one rolls back it takes the visit.
 *     Two bookings at once with one token: both made, exactly one holds it;
 *   - a reschedule successor carries no attribution and the visit still
 *     names the first appointment; appt_source is carried as before.
 *
 * Run (three ways — the URL unset, a URL the gate refuses such as a database
 * not named *_test, and the scratch server):
 *   npx jest tests/leadsL3c.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_leads_l3c npx jest tests/leadsL3c.mysql.test.js --runInBand
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_leads_l3c_test npx jest tests/leadsL3c.mysql.test.js --runInBand
 */
'use strict';

const mysql = require('mysql2/promise');

jest.mock('../services/settingsService', () => ({ getSettings: jest.fn(async () => ({})) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({})) }));
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({})) }));
jest.mock('../services/gcalService', () => ({
  createEvent:    jest.fn(async () => ({ id: 'gcal-evt-1' })),
  deleteEvent:    jest.fn(async () => ({})),
  _resolveTarget: jest.fn(async () => ({ calendarId: 'firm@example.com' })),
}));
jest.mock('../lib/sequenceEngine', () => ({
  cancelSequences: jest.fn(async () => ({})),
  cancelByApptId:  jest.fn(async () => ({})),
  enrollContact:   jest.fn(async () => ({})),
}));
jest.mock('../services/hookService', () => ({ executeHook: jest.fn(async () => ({})) }));
jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn(() => Promise.resolve()) }));
jest.mock('../lib/alerting', () => ({ ...jest.requireActual('../lib/alerting'), alert: jest.fn(() => Promise.resolve()) }));

const { primeFirm, resetFirm } = require('./helpers/brandsBr2World');
const { build } = require('./helpers/commsArchiveSchema');
const { checkTwinUrl } = require('./helpers/twinUrl');
const { withTransaction } = require('../lib/withTransaction');
const { alert } = require('../lib/alerting');
const domainEvents = require('../lib/domainEvents');
const hookService = require('../services/hookService');
const calendarTypeService = require('../services/calendarTypeService');
const apptService = require('../services/apptService');
const logService = require('../services/logService');
const pageVisits = require('../services/pageVisitService');
const M = require('../scripts/leadsL3cMigrate');

// The URL is judged ONCE, here (an explicit port that is not 3306, no socket
// path, a *_test database); refused, the suite is skipped — no hook runs,
// nothing connects. Every connection is built from TWIN.config.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[leadsL3c.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['appts', 'booking_views', 'log', 'contacts', 'users', 'hooks', 'page_visits', 'page_visit_salts'];
const DATA = ['appts', 'booking_views', 'log', 'hooks', 'page_visits', 'page_visit_salts'];

const BASE = { contact_id: 77, appt_length: 30, appt_type: 'Consultation', appt_platform: 'Zoom', appt_date: '2026-09-10 14:00', source: 'client', appt_view_id: 7 };
const PAGE = { src: 'DitchUrDebt', utm_source: ' Google ', utm_medium: 'cpc', utm_campaign: 'Spring Sale', ref: 'Blog.Example.test', ad: 'google' };
const ODD = 'O\'Brien "q" \\ back\\\\slash \u2014 caf\u00e9 \ud83d\ude00 <img src=x onerror=1> %27';

/** Key order is MySQL's to choose: compare with every object's keys sorted. */
const sorted = (v) => (Array.isArray(v) ? v.map(sorted)
  : (v && typeof v === 'object') ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
const flush = async () => { for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r)); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** → 'pending' when `p` has not settled within `ms`, else its value. A bounded look, never a wait. */
const stateAfter = (p, ms) => Promise.race([p.then(() => 'settled', () => 'rejected'), sleep(ms).then(() => 'pending')]);

d('leads L3c on real MySQL', () => {
  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const withConn = async (fn) => { const c = await pool.getConnection(); try { return await fn(c); } finally { c.release(); } };
  const column = async () => (await q(
    `SELECT COLUMN_TYPE AS ty, IS_NULLABLE AS n, COLUMN_DEFAULT AS d, COLUMN_COMMENT AS cm
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'appts' AND COLUMN_NAME = 'appt_attribution'`));
  const dropL3c = async () => { if ((await column()).length) await q('ALTER TABLE appts DROP COLUMN appt_attribution'); };
  const run = async (apply) => { const said = []; const r = await withConn((c) => M.run(c, { apply, say: (x) => said.push(String(x)) })); return { ...r, said: said.join('\n') }; };
  const migrate = async () => { await dropL3c(); const r = await run(true); if (!r.ok) throw new Error(r.line); };
  const apptCount = async () => Number((await q('SELECT COUNT(*) AS n FROM appts'))[0].n);
  const seedView = (id, slug, hookId = null) => q(
    `INSERT INTO booking_views (id, slug, title, active, appt_type, platform, appt_length, granularity_min, provider_mode, provider_ids, identity_mode, confirm_template, source_tag, hook_id)
     VALUES (?, ?, 'Book', 1, 'Consultation', 'telephone', 30, 15, 'fixed_one', '[1]', 'public', 'Confirmed.', 'web', ?)`, [id, slug, hookId]);
  /** One visit through the real writer → its token. */
  const visit = (targetId = 7, body = PAGE) => pageVisits.recordVisit(pool, { kind: 'booking', targetId, host: 'Book.Example.test', body, ip: '203.0.113.9', userAgent: 'jest' });
  const visitRow = async (token) => (await q('SELECT * FROM page_visits WHERE token = ?', [token]))[0];
  const find = (token, viewId = 7) => pageVisits.findBookingVisit(pool, { token, viewId });
  /** createAppt on the real pool, then every detached write settled. */
  const book = async (extra) => { const r = await apptService.createAppt(pool, { ...BASE, ...extra }); await flush(); return r; };
  const stored = async (apptId) => (await q('SELECT appt_attribution, appt_source, appt_status, rescheduled_from_appt_id FROM appts WHERE appt_id = ?', [apptId]))[0];

  beforeAll(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    calendarTypeService._primeCache(require('./fixtures/calendar_item_types.seed.json'));
    const root = await mysql.createConnection({ host: TWIN.config.host, port: TWIN.config.port, user: TWIN.config.user, password: TWIN.config.password });
    await root.query(`CREATE DATABASE IF NOT EXISTS \`${TWIN.config.database}\``);
    await root.end();
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 6, timezone: 'Z' });
    pool.on('connection', (conn) => conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    pool.withTransaction = (fn, opts) => withTransaction(pool, fn, opts);
    await q('DROP TABLE IF EXISTS page_visits_away');
    await build(pool, TABLES);
    await q('SET FOREIGN_KEY_CHECKS = 1');
    await dropL3c();
    await primeFirm();
  });

  beforeEach(async () => {
    for (const t of DATA) await q(`DELETE FROM \`${t}\``);
    alert.mockClear();
    domainEvents.emit.mockClear();
    hookService.executeHook.mockClear();
  });

  afterAll(async () => {
    await flush();
    calendarTypeService.invalidate();
    resetFirm();
    jest.restoreAllMocks();
    if (!pool) return;
    await q('SET FOREIGN_KEY_CHECKS = 0');
    await q('DROP TRIGGER IF EXISTS l3c_probe');
    await q('DROP TABLE IF EXISTS page_visits_away');
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    await q('SET FOREIGN_KEY_CHECKS = 1');
    await pool.end();
  });

  // ── the migration script ─────────────────────────────────────────────────
  describe('scripts/leadsL3cMigrate.js', () => {
    beforeEach(dropL3c);

    test('the base: appts is built with its STORED generated column and without the column; page_visits has appt_id', async () => {
      const gen = await q(`SELECT COLUMN_NAME AS c, EXTRA AS x FROM information_schema.COLUMNS
                            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'appts' AND GENERATION_EXPRESSION <> ''`);
      expect(gen).toEqual([{ c: 'appt_end', x: 'STORED GENERATED' }]);
      expect(await column()).toEqual([]);
      const [v] = await q(`SELECT COLUMN_TYPE AS ty, IS_NULLABLE AS n FROM information_schema.COLUMNS
                            WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'page_visits' AND COLUMN_NAME = 'appt_id'`);
      expect(v).toEqual({ ty: 'int', n: 'YES' });
    });

    test('CHECK: GO with the plan, and nothing is written', async () => {
      const r = await run(false);
      expect([r.ok, r.added]).toEqual([true, []]);
      expect(r.line).toBe('GO — CHECK passed, nothing written. Next: node scripts/leadsL3cMigrate.js --apply');
      expect(r.said).toContain('Plan (1 statement):');
      expect(r.said).toContain(M.ALTERS[0] + ';');
      expect(await column()).toEqual([]);
    });

    test('--apply: the column, INSTANT, nullable json with the comment; then a second run changes nothing', async () => {
      await q(`INSERT INTO appts (appt_client_id, appt_case_id, appt_type, appt_length, appt_platform, appt_date, appt_status, appt_with, appt_note, appt_ref_id)
               VALUES (77, '', 'Consultation', 30, 'Zoom', '2026-09-10 14:00:00', 'Scheduled', 1, 'before', '')`);
      const [before] = await q("SELECT TOTAL_ROW_VERSIONS AS n FROM information_schema.INNODB_TABLES WHERE NAME = CONCAT(DATABASE(), '/appts')");
      const r = await run(true);
      expect([r.ok, r.added]).toEqual([true, ['appts.appt_attribution']]);
      expect(r.line).toMatch(/^GO — migration applied\./);
      expect(await column()).toEqual([{ ty: 'json', n: 'YES', d: null, cm: M.COLUMNS[0].comment }]);
      // an instant ADD COLUMN is a new row version of the table, not a rebuild (a rebuild resets the count to 0)
      const [after] = await q("SELECT TOTAL_ROW_VERSIONS AS n FROM information_schema.INNODB_TABLES WHERE NAME = CONCAT(DATABASE(), '/appts')");
      expect(Number(after.n)).toBe(Number(before.n) + 1);
      // the row that was there reads NULL, and its generated column still computes
      const [row] = await q('SELECT appt_attribution, appt_note, appt_end FROM appts');
      expect([row.appt_attribution, row.appt_note]).toEqual([null, 'before']);
      expect(row.appt_end.toISOString()).toBe('2026-09-10T14:30:00.000Z');
      const again = await run(true);
      expect([again.ok, again.added]).toEqual([true, []]);
      expect(again.line).toMatch(/^GO — the column is in place as expected; nothing to apply\./);
      const check = await run(false);
      expect([check.ok, check.added, check.said.includes('Plan (')]).toEqual([true, [], false]);
    });

    test('the ALTER asks for INSTANT by name, so a rebuild would be an error instead — and the engine does refuse INSTANT where it cannot', async () => {
      expect(M.ALTERS[0]).toMatch(/, ALGORITHM=INSTANT$/);
      await expect(q('ALTER TABLE appts MODIFY COLUMN appt_note varchar(900) NOT NULL, ALGORITHM=INSTANT')).rejects.toMatchObject({ code: 'ER_ALTER_OPERATION_NOT_SUPPORTED_REASON' });
    });

    test('a column of another shape: NO-GO before the first write, in CHECK and in --apply — it is not altered', async () => {
      await q("ALTER TABLE appts ADD COLUMN appt_attribution text NULL COMMENT 'someone else'");
      for (const apply of [false, true]) {
        const r = await run(apply);
        expect([apply, r.ok, r.added]).toEqual([apply, false, []]);
        expect(r.line).toMatch(/^NO-GO — a column is there with another shape/);
        expect(await column()).toEqual([{ ty: 'text', n: 'YES', d: null, cm: 'someone else' }]);
      }
    });

    test('a trigger on appts (production has none): NO-GO, nothing added', async () => {
      await q('CREATE TRIGGER l3c_probe BEFORE UPDATE ON appts FOR EACH ROW SET NEW.appt_note = NEW.appt_note');
      try {
        const r = await run(true);
        expect([r.ok, r.added]).toEqual([false, []]);
        expect(r.line).toMatch(/^NO-GO — the database is not in a state this script expects/);
        expect(r.said).toContain('l3c_probe');
        expect(await column()).toEqual([]);
      } finally {
        await q('DROP TRIGGER IF EXISTS l3c_probe');
      }
    });

    test('a database leads L3a has not reached (no page_visits.appt_id): NO-GO, nothing added', async () => {
      await q('RENAME TABLE page_visits TO page_visits_away');
      try {
        const r = await run(true);
        expect([r.ok, r.added]).toEqual([false, []]);
        expect(r.said).toContain('page_visits.appt_id does not exist');
        expect(await column()).toEqual([]);
      } finally {
        await q('RENAME TABLE page_visits_away TO page_visits');
      }
    });
  });

  // ── the read ─────────────────────────────────────────────────────────────
  describe('findBookingVisit', () => {
    beforeAll(migrate);

    test('a visit written by the real writer is found for its view, as the copy of the stored row', async () => {
      const token = await visit();
      const row = await visitRow(token);
      const got = await find(token);
      expect(got).toEqual({
        v: 1, visit_id: Number(row.id), visited_at: row.visited_at.toISOString().slice(0, 19) + 'Z', host: 'book.example.test',
        src: 'ditchurdebt', utm_source: 'google', utm_medium: 'cpc', utm_campaign: 'spring sale', ref_host: 'blog.example.test', ad: 'google',
      });
      expect(typeof got.visit_id).toBe('number');                       // a bigint column, a number here
      expect(JSON.stringify(got)).not.toContain(token);
      expect(JSON.stringify(got)).not.toContain(row.visitor_day_hash);
      expect(row.visitor_day_hash).toMatch(/^[0-9a-f]{16}$/);
    });

    test('the time is ISO text in UTC whatever zone the session reads in', async () => {
      const token = await visit();
      await q("UPDATE page_visits SET visited_at = UTC_TIMESTAMP() - INTERVAL 90 MINUTE WHERE token = ?", [token]);
      const [{ want }] = await q("SELECT DATE_FORMAT(visited_at, '%Y-%m-%dT%H:%i:%sZ') AS want FROM page_visits WHERE token = ?", [token]);
      const conn = await pool.getConnection();
      try {
        await conn.query("SET SESSION time_zone = '-05:00'");
        const got = await pageVisits.findBookingVisit(conn, { token, viewId: 7 });
        expect(got.visited_at).toBe(want);
        expect(got.visited_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
      } finally {
        await conn.query("SET SESSION time_zone = '+00:00'");
        conn.release();
      }
    });

    test('another view\'s visit, another kind of page with the same target, and a taken visit name nothing', async () => {
      const mine = await visit(7);
      const theirs = await visit(8);
      expect(await find(theirs, 7)).toBeNull();
      expect((await find(theirs, 8)).visit_id).toBe(Number((await visitRow(theirs)).id));
      expect(await find(mine, 8)).toBeNull();
      await q("UPDATE page_visits SET kind = 'page' WHERE token = ?", [mine]);
      expect(await find(mine, 7)).toBeNull();
      await q("UPDATE page_visits SET kind = 'booking', appt_id = 4000 WHERE token = ?", [mine]);
      expect(await find(mine, 7)).toBeNull();
      await q('UPDATE page_visits SET appt_id = NULL WHERE token = ?', [mine]);
      expect((await find(mine, 7)).src).toBe('ditchurdebt');
    });

    test('the bound, on the server\'s own UTC clock: a visit inside the day is found, one past it is not', async () => {
      const token = await visit();
      await q('UPDATE page_visits SET visited_at = UTC_TIMESTAMP() - INTERVAL ? HOUR + INTERVAL 30 SECOND WHERE token = ?', [pageVisits.ATTRIBUTION_MAX_HOURS, token]);
      expect((await find(token)).src).toBe('ditchurdebt');
      await q('UPDATE page_visits SET visited_at = UTC_TIMESTAMP() - INTERVAL ? HOUR - INTERVAL 2 SECOND WHERE token = ?', [pageVisits.ATTRIBUTION_MAX_HOURS, token]);
      expect(await find(token)).toBeNull();
      // UTC, not the session's clock: a session five hours behind reads the same rows
      await q('UPDATE page_visits SET visited_at = UTC_TIMESTAMP() - INTERVAL 23 HOUR WHERE token = ?', [token]);
      const conn = await pool.getConnection();
      try {
        await conn.query("SET SESSION time_zone = '-05:00'");
        expect((await pageVisits.findBookingVisit(conn, { token, viewId: 7 })).src).toBe('ditchurdebt');
        await conn.query('UPDATE page_visits SET visited_at = UTC_TIMESTAMP() - INTERVAL 25 HOUR WHERE token = ?', [token]);
        expect(await pageVisits.findBookingVisit(conn, { token, viewId: 7 })).toBeNull();
      } finally {
        await conn.query("SET SESSION time_zone = '+00:00'");
        conn.release();
      }
    });

    test('the token is compared case-sensitively: the same letters in another case name nothing', async () => {
      await q(`INSERT INTO page_visits (token, kind, target_id, visited_at) VALUES ('AbCdEfGhIjKlMnOpQrStUv', 'booking', 7, UTC_TIMESTAMP())`);
      expect((await find('AbCdEfGhIjKlMnOpQrStUv')).visited_at).toMatch(/Z$/);
      expect(await find('abcdefghijklmnopqrstuv')).toBeNull();
      expect(await find('ABCDEFGHIJKLMNOPQRSTUV')).toBeNull();
    });

    test('what the shape check keeps from the engine: an array would have been compared as a number and matched every row', async () => {
      await q(`INSERT INTO page_visits (token, kind, target_id, visited_at) VALUES ('AbCdEfGhIjKlMnOpQrStUv', 'booking', 7, UTC_TIMESTAMP())`);
      // the statement itself, handed the array the route never binds
      const [rows] = await pool.query(pageVisits.BOOKING_VISIT_SQL, [[0], 'booking', 7, 24]);
      expect(rows).toHaveLength(1);
      // …and the function, handed the same value
      expect(await find([0])).toBeNull();
      expect(await find(['AbCdEfGhIjKlMnOpQrStUv'])).toBeNull();
    });

    test('a database without the table: null, not an error', async () => {
      await q('RENAME TABLE page_visits TO page_visits_away');
      try {
        expect(await find('AbCdEfGhIjKlMnOpQrStUv')).toBeNull();
      } finally {
        await q('RENAME TABLE page_visits_away TO page_visits');
      }
    });
  });

  // ── the column in use ────────────────────────────────────────────────────
  describe('createAppt with a visit', () => {
    beforeAll(migrate);
    beforeEach(() => seedView(7, 'bk-consult'));

    test('the visit is claimed and the copy stored; it reads back equal, and the re-read appointment carries it', async () => {
      const token = await visit();
      const attribution = await find(token);
      const r = await book({ attribution, appt_source: 'web:radio' });
      const row = await stored(r.appt_id);
      expect(typeof row.appt_attribution).toBe('object');                // mysql2 parses a json column
      expect(sorted(row.appt_attribution)).toEqual(sorted(attribution));
      expect(row.appt_source).toBe('web:radio');                         // not the visit's src
      const v = await visitRow(token);
      expect(v.appt_id).toBe(r.appt_id);
      expect(Number(v.id)).toBe(row.appt_attribution.visit_id);
      expect(sorted(r.appt.appt_attribution)).toEqual(sorted(attribution));          // what appt.created publishes as data
      const emitted = domainEvents.emit.mock.calls.find((c) => c[1] === 'appt.created');
      expect(sorted(emitted[2].data.appt_attribution)).toEqual(sorted(attribution));
      // readable by path in SQL, and one visit ↔ one appointment by a join
      const [byPath] = await q(`SELECT JSON_UNQUOTE(JSON_EXTRACT(a.appt_attribution, '$.utm_campaign')) AS c, pv.token
                                  FROM appts a JOIN page_visits pv ON pv.id = JSON_EXTRACT(a.appt_attribution, '$.visit_id') AND pv.appt_id = a.appt_id
                                 WHERE a.appt_id = ?`, [r.appt_id]);
      expect([byPath.c, byPath.token]).toEqual(['spring sale', token]);
      expect(alert).not.toHaveBeenCalled();
      // the visit is taken now: the same token names nothing for a second booking
      expect(await find(token)).toBeNull();
    });

    test('the real envelope keeps the column: nothing in lib/domainEvents strips or chokes on it', async () => {
      const token = await visit();
      const attribution = await find(token);
      const r = await book({ attribution });
      const { buildEnvelope } = jest.requireActual('../lib/domainEvents');
      const env = buildEnvelope('appt.created', { contact_id: 77, case_id: null, source: 'client', actor: { user_id: 0 }, data: r.appt, extra: {} });
      expect(sorted(env.data.appt_attribution)).toEqual(sorted(attribution));
      expect(Object.keys(env.data)).not.toContain('appt_manage_token');
      expect(() => JSON.stringify(env)).not.toThrow();
    });

    test('the view hook\'s created payload carries the same object', async () => {
      await q("INSERT INTO hooks (id, slug, name, active) VALUES (30, 'booking-hook', 'Booking hook', 1)");
      await q('UPDATE booking_views SET hook_id = 30 WHERE id = 7');
      const token = await visit();
      const attribution = await find(token);
      const r = await book({ attribution });
      expect(hookService.executeHook).toHaveBeenCalledTimes(1);
      const [, slug, payload] = hookService.executeHook.mock.calls[0];
      expect(slug).toBe('booking-hook');
      expect(payload).toEqual({ event: 'created', appt_id: r.appt_id, contact_id: 77, provider: 1, start: '2026-09-10 14:00', view_slug: 'bk-consult', source: 'web', attribution });
      // a booking without a visit fires the payload it always did
      hookService.executeHook.mockClear();
      const plain = await book({});
      expect(hookService.executeHook.mock.calls[0][2]).toEqual({ event: 'created', appt_id: plain.appt_id, contact_id: 77, provider: 1, start: '2026-09-10 14:00', view_slug: 'bk-consult', source: 'web' });
    });

    test('odd characters in a stored row come back byte for byte (the row is copied, never re-read as markup or SQL)', async () => {
      await q(`INSERT INTO page_visits (token, kind, target_id, host, visited_at, src, utm_source, utm_medium, utm_campaign, ref_host, ad)
               VALUES ('AbCdEfGhIjKlMnOpQrStUv', 'booking', 7, ?, UTC_TIMESTAMP(), ?, ?, ?, ?, ?, ?)`,
        [ODD, ODD.slice(0, 30), ODD.slice(0, 64), ODD.slice(0, 64), ODD.slice(0, 64), ODD, ODD.slice(0, 20)]);
      const attribution = await find('AbCdEfGhIjKlMnOpQrStUv');
      expect([attribution.host, attribution.ref_host, attribution.src]).toEqual([ODD, ODD, ODD.slice(0, 30)]);
      const r = await book({ attribution });
      const row = await stored(r.appt_id);
      expect(sorted(row.appt_attribution)).toEqual(sorted(attribution));
      expect(row.appt_attribution.host).toBe(ODD);
    });

    test('a caller without one leaves NULL (SQL NULL, not JSON null), whatever it passes that is not one', async () => {
      const token = await visit();
      for (const attribution of [undefined, null, 'text', 5, [], [{ visit_id: 1 }], true, {}, { visit_id: '1' }, { visit_id: 0 }]) {
        const r = await book(attribution === undefined ? {} : { attribution });
        const [row] = await q('SELECT appt_attribution, appt_attribution IS NULL AS is_null, JSON_TYPE(appt_attribution) AS jt FROM appts WHERE appt_id = ?', [r.appt_id]);
        expect([JSON.stringify(attribution), row.appt_attribution, Number(row.is_null), row.jt]).toEqual([JSON.stringify(attribution), null, 1, null]);
      }
      expect((await visitRow(token)).appt_id).toBeNull();
      expect(await apptCount()).toBe(10);
    });

    test('ONE WRITE: when the log entry fails, the appointment, its attribution and the claim are all gone', async () => {
      const token = await visit();
      const attribution = await find(token);
      const spy = jest.spyOn(logService, 'createLogEntry').mockRejectedValueOnce(new Error('log down'));
      try {
        await expect(apptService.createAppt(pool, { ...BASE, attribution })).rejects.toThrow('log down');
      } finally {
        spy.mockRestore();
      }
      await flush();
      expect(await apptCount()).toBe(0);
      expect((await visitRow(token)).appt_id).toBeNull();
      // nothing was lost: the visit can still be claimed by the visitor's next try
      const again = await book({ attribution: await find(token) });
      expect((await visitRow(token)).appt_id).toBe(again.appt_id);
    });

    test('a reschedule successor carries no attribution; the visit still names the first appointment; appt_source is carried', async () => {
      const token = await visit();
      const attribution = await find(token);
      const first = await book({ attribution, appt_source: 'web:radio' });
      const moved = await apptService.rescheduleAppt(pool, { appt_id: first.appt_id, newDate: '2026-09-11 15:00', source: 'client' });
      await flush();
      const successorId = moved.new_appt_id;
      expect(successorId).toBeGreaterThan(first.appt_id);
      const [a, b] = [await stored(first.appt_id), await stored(successorId)];
      expect([a.appt_status, sorted(a.appt_attribution)]).toEqual(['Rescheduled', sorted(attribution)]);
      expect([b.appt_status, b.appt_attribution, b.appt_source, b.rescheduled_from_appt_id]).toEqual(['Scheduled', null, 'web:radio', first.appt_id]);
      expect((await visitRow(token)).appt_id).toBe(first.appt_id);
    });
  });

  // ── the savepoint ────────────────────────────────────────────────────────
  describe('a schema the migration has not reached', () => {
    beforeAll(dropL3c);
    afterAll(migrate);
    beforeEach(() => seedView(7, 'bk-consult'));

    test('the appointment is made; the engine undoes the claim with the savepoint; one warning alert; the log entry is there', async () => {
      const token = await visit();
      const attribution = await find(token);
      expect(attribution.visit_id).toBeGreaterThan(0);
      const r = await book({ attribution, note: 'kept' });
      const [row] = await q('SELECT appt_note, appt_status FROM appts WHERE appt_id = ?', [r.appt_id]);
      expect([row.appt_note, row.appt_status]).toEqual(['kept', 'Scheduled']);
      expect((await visitRow(token)).appt_id).toBeNull();                 // not left pointing at an appointment that holds nothing
      expect(await q("SELECT log_id FROM log WHERE log_type = 'appt'")).toHaveLength(1);
      expect(alert).toHaveBeenCalledTimes(1);
      expect(alert.mock.calls[0][1]).toMatchObject({ kind: 'booking_attribution_failed', severity: 'warning' });
      expect(alert.mock.calls[0][1].message).toContain('ER_BAD_FIELD_ERROR');
      expect(Object.keys(r.appt)).not.toContain('appt_attribution');
    });
  });

  // ── the race ─────────────────────────────────────────────────────────────
  describe('two bookings, one token', () => {
    beforeAll(migrate);
    beforeEach(() => seedView(7, 'bk-consult'));

    /** Another booking's open transaction that has claimed the visit for `apptId` and not yet ended. */
    async function openClaim(visitId, apptId) {
      const conn = await pool.getConnection();
      await conn.beginTransaction();
      const [res] = await conn.query(pageVisits.CLAIM_VISIT_SQL, [apptId, visitId]);
      expect(res.affectedRows).toBe(1);
      return conn;
    }

    test('the second WAITS on the row while the first is open; the first commits → the second books with no attribution', async () => {
      const token = await visit();
      const attribution = await find(token);
      const first = await openClaim(attribution.visit_id, 424242);
      let second;
      try {
        second = apptService.createAppt(pool, { ...BASE, attribution });
        second.catch(() => {});
        expect(await stateAfter(second, 400)).toBe('pending');           // held by the row lock, not failed and not through
        expect(await apptCount()).toBe(0);                               // its INSERT is uncommitted
        await first.commit();
      } finally {
        first.release();
      }
      const r = await second;
      await flush();
      expect((await stored(r.appt_id)).appt_attribution).toBeNull();
      expect((await visitRow(token)).appt_id).toBe(424242);
      expect(await apptCount()).toBe(1);
      expect(alert).not.toHaveBeenCalled();
    }, 20000);

    test('the first rolls back (its booking failed) → the second takes the visit', async () => {
      const token = await visit();
      const attribution = await find(token);
      const first = await openClaim(attribution.visit_id, 424242);
      let second;
      try {
        second = apptService.createAppt(pool, { ...BASE, attribution });
        second.catch(() => {});
        expect(await stateAfter(second, 400)).toBe('pending');
        await first.rollback();
      } finally {
        first.release();
      }
      const r = await second;
      await flush();
      expect(sorted((await stored(r.appt_id)).appt_attribution)).toEqual(sorted(attribution));
      expect((await visitRow(token)).appt_id).toBe(r.appt_id);
    }, 20000);

    test('two bookings at once, ten times over: both are made, exactly one holds the visit, and the visit names that one', async () => {
      for (let i = 0; i < 10; i++) {
        const token = await visit();
        const attribution = await find(token);
        const [a, b] = await Promise.all([
          apptService.createAppt(pool, { ...BASE, attribution: { ...attribution } }),
          apptService.createAppt(pool, { ...BASE, appt_date: '2026-09-10 15:00', attribution: { ...attribution } }),
        ]);
        await flush();
        const rows = [await stored(a.appt_id), await stored(b.appt_id)];
        expect(rows.map((r) => r.appt_status)).toEqual(['Scheduled', 'Scheduled']);
        const holders = [a, b].filter((_, k) => rows[k].appt_attribution !== null);
        expect([i, holders.length]).toEqual([i, 1]);
        expect((await visitRow(token)).appt_id).toBe(holders[0].appt_id);
      }
      expect(await apptCount()).toBe(20);
      const [{ n }] = await q('SELECT COUNT(*) AS n FROM appts WHERE appt_attribution IS NOT NULL');
      expect(Number(n)).toBe(10);
      expect(alert).not.toHaveBeenCalled();
    }, 30000);
  });
});
