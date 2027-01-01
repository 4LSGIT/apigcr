// Own local *_test DB only (YC_TEST_MYSQL_URL; give this twin its own DB — it
// drops and rebuilds booking_views). Runs scripts/bookingSlotsPerDayColumn.js
// against a real MySQL 8.4: the information_schema shape read, the INSTANT
// ALTER at a named position, the session lock_wait_timeout, and the rerun.
//
// booking_views is built from ref/database.sql as it stands, so the twin
// follows the schema: before the migration has run live, the dump lacks the
// column (the script adds it); after, the dump carries it and the twin drops
// it first to replay the migration.
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const script = require('../scripts/bookingSlotsPerDayColumn');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[bookingSlotsPerDayColumn.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;

function bookingViewsDdl() {
  // Line-based: column COMMENTs carry ';', so a regex to ENGINE=…; truncates.
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const start = lines.findIndex((l) => l.startsWith('CREATE TABLE `booking_views`'));
  if (start < 0) throw new Error('booking_views missing from ref/database.sql');
  const end = lines.findIndex((l, i) => i > start && /^\) ENGINE=.*;$/.test(l));
  return lines.slice(start, end + 1).join('\n');
}

suite('scripts/bookingSlotsPerDayColumn.js — real engine', () => {
  let conn;
  const quiet = () => {};
  const shape = async () => {
    const [rows] = await conn.query(
      `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_DEFAULT AS dflt, COLUMN_COMMENT AS comment, ORDINAL_POSITION AS pos
         FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'booking_views' AND COLUMN_NAME IN ('granularity_min', 'slots_per_day')
        ORDER BY ORDINAL_POSITION`);
    return rows;
  };

  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
  });
  afterAll(async () => { if (conn) await conn.end(); });

  beforeEach(async () => {
    await conn.query('DROP TABLE IF EXISTS booking_views');
    await conn.query(bookingViewsDdl());
    const [[has]] = await conn.query(
      `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'booking_views' AND COLUMN_NAME = 'slots_per_day'`);
    if (Number(has.n)) await conn.query('ALTER TABLE booking_views DROP COLUMN slots_per_day');
    await conn.query(
      `INSERT INTO booking_views (slug, title, provider_mode, provider_ids, appt_type, appt_length, granularity_min)
       VALUES ('consult', 'C', 'fixed_one', '[1]', 'Consultation', 30, 15),
              ('random', 'R', 'fixed_one', '[1]', 'Test', 15, 5)`);
  });

  test('CHECK writes nothing and says GO', async () => {
    const log = [];
    await expect(script.run(conn, { apply: false, log: (l) => log.push(l) })).resolves.toEqual({ ok: true });
    expect((await shape()).map((r) => r.type)).toEqual(['smallint']);
    expect(log.join('\n')).toMatch(/slots_per_day: to add[\s\S]*GO — CHECK passed, nothing written/);
  });

  test('--apply adds the column right after granularity_min, exact shape, every row NULL, rows kept', async () => {
    const log = [];
    await script.run(conn, { apply: true, log: (l) => log.push(l) });
    const [ty, rd] = await shape();
    expect(rd).toMatchObject({ type: 'smallint unsigned', nullable: 'YES', dflt: null, comment: script.COMMENT });
    expect(Number(rd.pos)).toBe(Number(ty.pos) + 1);
    const [rows] = await conn.query('SELECT slug, slots_per_day FROM booking_views ORDER BY slug');
    expect(rows).toEqual([{ slug: 'consult', slots_per_day: null }, { slug: 'random', slots_per_day: null }]);
    expect(log.join('\n')).toMatch(/✓ added slots_per_day[\s\S]*GO — column live/);
    // the ALTER ran under the short lock wait, not the year-long global default
    const [[s]] = await conn.query('SELECT @@SESSION.lock_wait_timeout AS t');
    expect(Number(s.t)).toBe(5);
  });

  test('a rerun after --apply does nothing and says GO', async () => {
    await script.run(conn, { apply: true, log: quiet });
    const log = [];
    await expect(script.run(conn, { apply: true, log: (l) => log.push(l) })).resolves.toEqual({ ok: true });
    expect(log.join('\n')).toMatch(/already there[\s\S]*GO — nothing left to do/);
  });

  test('a column of the wrong shape is a NO-GO, never silently accepted', async () => {
    await conn.query("ALTER TABLE booking_views ADD COLUMN slots_per_day int NULL");
    await expect(script.run(conn, { apply: true, log: quiet })).rejects.toThrow(/wrong shape/);
  });
});
