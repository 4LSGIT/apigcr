/**
 * Brands BR6b on real MySQL — the person a message is from ({{staff.*}}).
 *
 * Gated: YC_TEST_MYSQL_URL names a scratch `*_test` database (never the
 * production proxy port). Give it its OWN database — it drops and rebuilds
 * every table it touches (shared names with the brandsBr5* / brandsBr6a twins).
 * Tables are lifted from ref/database.sql; where the dump predates
 * scripts/brandsBr6aStaffColumns.js, that script adds the two columns, so the
 * columns are the migration's either way. Real caseService, brandService,
 * staffRef and resolverService on a real pool; only the event emit is stubbed.
 *
 * What it pins on the engine:
 *   - createCase / updateCase and brandService.create / update store NULL or
 *     an ACTIVE user's id in staff_user; a malformed id, an unknown user, a
 *     deactivated one and user 0 are a 400 and nothing is written; the user a
 *     row already holds is kept after that user is deactivated.
 *   - The order: refs.staff_user, the appointment's provider, the case's
 *     staff, the brand's default person, the firm setting — the first ACTIVE
 *     one — and the field values, read from the real column types.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn() }));

const { primeFirm, resetFirm } = require('./helpers/brandsBr2World');
const fieldDefs = require('../services/fieldDefService');
const brandService = require('../services/brandService');
const caseService = require('../services/caseService');
const staffRef = require('../lib/staffRef');
const migrate = require('../scripts/brandsBr6aStaffColumns');
const { resolve } = require('../services/resolverService');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[brandsBr6b.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
const d = TWIN.ok ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['cases', 'brands', 'appts', 'users', 'app_settings', 'field_defs', 'entity_folders'];

function creates(tables) {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    for (const t of tables) {
      if (lines[i].startsWith(`CREATE TABLE \`${t}\` (`)) {
        const buf = [];
        for (; i < lines.length; i++) { buf.push(lines[i]); if (/^\) ENGINE=.*;$/.test(lines[i])) break; }
        out.push(buf.join('\n'));
      }
    }
  }
  if (out.length !== tables.length) throw new Error(`schema extraction found ${out.length} of ${tables.length} CREATE blocks`);
  return out;
}

// users: 1 Stuart (both senders set), 6 Fred (own email only, no phone), 9 Gone (deactivated), 0 automation.
const STUART = 1; const FRED = 6; const GONE = 9; const BRAND = 3; const CASE = 'BR6BCASE';
const TEXT = '{{staff.id|default:NOBODY}}';
const ALL = '{{staff.id}}|{{staff.fname}}|{{staff.lname}}|{{staff.name}}|{{staff.initials}}|{{staff.email}}|{{staff.phone|default:NOPHONE}}';

d('the person a message is from, on real MySQL', () => {
  let pool;
  const q = async (sql, p) => (await pool.query(sql, p))[0];
  const caseStaff = async (id) => (await q('SELECT staff_user FROM cases WHERE case_id = ?', [id]))[0].staff_user;
  const brandStaff = async (id) => (await q('SELECT staff_user FROM brands WHERE id = ?', [id]))[0].staff_user;
  const refusal = async (p) => { try { await p; return 'no error'; } catch (e) { return e.status; } };
  const out = async (refs, text = TEXT) => (await resolve({ db: pool, text, refs })).text;

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, connectionLimit: 5, timezone: 'Z' });
    pool.on('connection', (conn) => conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`));
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    for (const sql of creates(TABLES)) await q(sql);
    await require('./helpers/brandsBr14Columns').addBr14Columns(pool);
    await q('SET FOREIGN_KEY_CHECKS = 1');
    const conn = await pool.getConnection();
    try { await migrate.run(conn, { apply: true, log: () => {} }); } finally { conn.release(); }
  });

  beforeEach(async () => {
    for (const t of TABLES) await q(`DELETE FROM \`${t}\``);
    fieldDefs.bump();
    brandService.invalidate();
    await primeFirm();
    await q(`INSERT INTO users (username, user_real_name, user_name, user_fname, user_lname, user_initials, user_auth, user, email, default_email, phone, default_phone, ringcentral)
             VALUES ('stuart', 'Stuart Sandweiss', 'Stuart', 'Stuart', 'Sandweiss', 'SS', 'authorized', ?, 'stuart@firm.test', 'office@firm.test', '2485550001', '2485550002', 0),
                    ('fred',   NULL,               'Fred',   'Fred',   'Example',   'FE', 'authorized - su', ?, 'fred@firm.test', NULL, NULL, NULL, 0),
                    ('gone',   'Gone Person',      'Gone',   'Gone',   'Person',    'GP', 'deactivated', ?, 'gone@firm.test', NULL, NULL, NULL, 0),
                    ('auto',   'Automation',       'Auto',   'Auto',   'Mation',    'AU', 'authorized', 0, 'auto@firm.test', NULL, NULL, NULL, 0)`, [STUART, FRED, GONE]);
    await q(`INSERT INTO brands (id, slug, name, active) VALUES (?, 'vmc', 'Mediation Brand', 1)`, [BRAND]);
    await q(`INSERT INTO cases (case_id, case_type, custom) VALUES (?, 'Mediation', '{}')`, [CASE]);
  });

  afterAll(async () => {
    resetFirm();
    if (!pool) return;
    await q('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``);
    await q('SET FOREIGN_KEY_CHECKS = 1');
    await pool.end();
  });

  test('both columns are tinyint like users.user, nullable, NULL by default', async () => {
    const cols = await q(`SELECT TABLE_NAME t, COLUMN_TYPE ty, IS_NULLABLE n, COLUMN_DEFAULT d FROM information_schema.COLUMNS
                           WHERE TABLE_SCHEMA = DATABASE() AND ((COLUMN_NAME = 'staff_user' AND TABLE_NAME IN ('cases', 'brands'))
                              OR (COLUMN_NAME = 'user' AND TABLE_NAME = 'users')) ORDER BY TABLE_NAME`);
    expect(cols).toEqual([
      { t: 'brands', ty: 'tinyint', n: 'YES', d: null },
      { t: 'cases', ty: 'tinyint', n: 'YES', d: null },
      { t: 'users', ty: 'tinyint', n: 'NO', d: null },
    ]);
  });

  describe('a case\'s staff', () => {
    test('create: an active user is stored (number or digit string, any letter case of the key); none = NULL', async () => {
      const a = await caseService.createCase(pool, { case_type: 'Mediation', staff_user: FRED });
      const b = await caseService.createCase(pool, { case_type: 'Mediation', STAFF_USER: String(STUART) });
      const c = await caseService.createCase(pool, { case_type: 'Mediation' });
      const e = await caseService.createCase(pool, { case_type: 'Mediation', staff_user: '' });
      expect([await caseStaff(a.case_id), await caseStaff(b.case_id), await caseStaff(c.case_id), await caseStaff(e.case_id)])
        .toEqual([FRED, STUART, null, null]);
    });

    test('create and update refuse a malformed id, an unknown user, a deactivated one, user 0 and a twice-named key', async () => {
      const [{ n: before }] = await q('SELECT COUNT(*) n FROM cases');
      for (const v of ['Fred', '6 OR 1=1', -1, 1.5, 200, 55, GONE, 0, '0', true, [6], { id: 6 }]) {
        expect([v, await refusal(caseService.createCase(pool, { case_type: 'Mediation', staff_user: v }))]).toEqual([v, 400]);
        expect([v, await refusal(caseService.updateCase(pool, CASE, { staff_user: v }))]).toEqual([v, 400]);
      }
      expect(await refusal(caseService.updateCase(pool, CASE, { staff_user: FRED, STAFF_USER: GONE }))).toBe(400);
      expect(await refusal(caseService.createCase(pool, { case_type: 'Mediation', staff_user: FRED, Staff_User: GONE }))).toBe(400);
      expect((await q('SELECT COUNT(*) n FROM cases'))[0].n).toBe(before);
      expect(await caseStaff(CASE)).toBeNull();
    });

    test('update: set, change, clear; the user a case holds is kept once deactivated, and cannot be put back after', async () => {
      await caseService.updateCase(pool, CASE, { staff_user: String(FRED) });
      expect(await caseStaff(CASE)).toBe(FRED);
      await caseService.updateCase(pool, CASE, { staff_user: STUART });
      expect(await caseStaff(CASE)).toBe(STUART);
      await q("UPDATE users SET user_auth = 'deactivated' WHERE user = ?", [STUART]);
      await caseService.updateCase(pool, CASE, { staff_user: STUART, case_type: 'Mediation' });
      await caseService.updateCase(pool, CASE, { staff_user: String(STUART) });
      expect(await caseStaff(CASE)).toBe(STUART);
      await caseService.updateCase(pool, CASE, { staff_user: null });
      expect(await caseStaff(CASE)).toBeNull();
      expect(await refusal(caseService.updateCase(pool, CASE, { staff_user: STUART }))).toBe(400);
    });
  });

  describe('a brand\'s default person', () => {
    test('create and update store an active user or NULL, and refuse anyone else', async () => {
      // The lifted table has no AUTO_INCREMENT (the dump adds it in an ALTER), so the new row is read by slug.
      await brandService.create(pool, { slug: 'two', name: 'Two', staff_user: String(FRED) }, STUART);
      expect((await q("SELECT staff_user FROM brands WHERE slug = 'two'"))[0].staff_user).toBe(FRED);
      expect((await brandService.update(pool, BRAND, { staff_user: STUART }, STUART)).staff_user).toBe(STUART);
      for (const v of ['Fred', 0, -1, 200, 55, GONE]) {
        expect([v, await refusal(brandService.update(pool, BRAND, { staff_user: v }, STUART))]).toEqual([v, 400]);
        expect([v, await refusal(brandService.create(pool, { slug: 'bad', name: 'Bad', staff_user: v }, STUART))]).toEqual([v, 400]);
      }
      expect(await brandStaff(BRAND)).toBe(STUART);
      expect((await q("SELECT COUNT(*) n FROM brands WHERE slug = 'bad'"))[0].n).toBe(0);
      await q("UPDATE users SET user_auth = 'deactivated' WHERE user = ?", [STUART]);
      expect((await brandService.update(pool, BRAND, { staff_user: STUART, name: 'Renamed' }, FRED)).name).toBe('Renamed');   // kept
      expect((await brandService.update(pool, BRAND, { staff_user: '' }, FRED)).staff_user).toBeNull();
      expect(await refusal(brandService.update(pool, BRAND, { staff_user: STUART }, FRED))).toBe(400);
    });
  });

  describe('the resolver', () => {
    beforeEach(async () => {
      await q(`INSERT INTO appts (appt_id, appt_case_id, appt_with, brand_id) VALUES (70, ?, ?, NULL), (71, ?, ?, ?), (72, ?, ?, ?)`,
        [CASE, STUART, CASE, GONE, BRAND, CASE, GONE, null]);
    });

    test('the fields, from the real column types: default senders first, the full name built when none is stored', async () => {
      expect(await out({ staff_user: STUART }, ALL)).toBe('1|Stuart|Sandweiss|Stuart Sandweiss|SS|office@firm.test|2485550002');
      expect(await out({ staff_user: FRED }, ALL)).toBe('6|Fred|Example|Fred Example|FE|fred@firm.test|NOPHONE');
      await q('UPDATE users SET default_email = NULL, default_phone = NULL WHERE user = ?', [STUART]);
      expect(await out({ staff_user: STUART }, '{{staff.email}}|{{staff.phone|phone}}')).toBe('stuart@firm.test|(248) 555-0001');
    });

    test('nobody anywhere: unresolved, and the default takes over', async () => {
      expect(await out({})).toBe('NOBODY');
      expect(await out({ cases: { case_id: CASE } })).toBe('NOBODY');
      const r = await resolve({ db: pool, text: 'Hi from {{staff.fname}}', refs: {} });
      expect(r.text).toBe('Hi from {{staff.fname}}');
      expect(r.unresolved).toEqual(['{{staff.fname}}']);
    });

    test('the order: the firm setting, under the brand\'s person, under the case\'s, under the appointment\'s, under refs.staff_user', async () => {
      await q("INSERT INTO app_settings (`key`, `value`) VALUES ('firm_default_staff', ?)", [String(STUART)]);
      expect(await out({})).toBe('1');
      expect(await out({ cases: { case_id: CASE } })).toBe('1');
      await q('UPDATE brands SET staff_user = ? WHERE id = ?', [FRED, BRAND]);
      brandService.invalidate();
      expect(await out({ cases: { case_id: CASE } })).toBe('1');            // the case has no brand: the brand's person is not asked
      expect(await out({ brand_id: BRAND })).toBe('6');
      await q('UPDATE cases SET brand_id = ? WHERE case_id = ?', [BRAND, CASE]);
      expect(await out({ cases: { case_id: CASE } })).toBe('6');            // the case's brand's person
      await q('UPDATE cases SET staff_user = ? WHERE case_id = ?', [STUART, CASE]);
      expect(await out({ cases: { case_id: CASE } })).toBe('1');            // the case's own
      await q('UPDATE cases SET staff_user = ? WHERE case_id = ?', [FRED, CASE]);
      expect(await out({ cases: { case_id: CASE }, appts: { appt_id: 70 } })).toBe('1');   // the appointment's provider
      expect(await out({ cases: { case_id: CASE }, appts: { appt_id: 70 }, staff_user: FRED })).toBe('6');
      expect(await out({ cases: { case_id: CASE }, appts: { appt_id: 70 }, staff_user: null })).toBe('1');
    });

    test('a deactivated user is passed over, at every step', async () => {
      // appt 71: provider gone, brand BRAND; appt 72: provider gone, no brand.
      await q("INSERT INTO app_settings (`key`, `value`) VALUES ('firm_default_staff', ?)", [String(STUART)]);
      expect(await out({ appts: { appt_id: 72 } })).toBe('1');                                   // → the firm's
      await q('UPDATE brands SET staff_user = ? WHERE id = ?', [FRED, BRAND]);
      brandService.invalidate();
      expect(await out({ appts: { appt_id: 71 } })).toBe('6');                                   // → the appointment's brand's
      await q('UPDATE cases SET staff_user = ? WHERE case_id = ?', [GONE, CASE]);
      expect(await out({ appts: { appt_id: 72 }, cases: { case_id: CASE } })).toBe('1');         // case's is gone too
      expect(await out({ staff_user: GONE, cases: { case_id: CASE } })).toBe('1');
      await q("UPDATE app_settings SET `value` = ? WHERE `key` = 'firm_default_staff'", [String(GONE)]);
      expect(await out({ appts: { appt_id: 72 } })).toBe('NOBODY');
      await q("UPDATE app_settings SET `value` = '0' WHERE `key` = 'firm_default_staff'");
      expect(await out({})).toBe('NOBODY');                                                      // user 0 is automation, never a person
    });

    test('an unknown appointment or case names nobody; beside a firm snapshot the brand\'s person is skipped', async () => {
      await q('UPDATE brands SET staff_user = ? WHERE id = ?', [FRED, BRAND]);
      brandService.invalidate();
      expect(await out({ appts: { appt_id: 999 }, cases: { case_id: 'NOSUCH' } })).toBe('NOBODY');
      expect(await out({ brand_id: BRAND })).toBe('6');
      expect(await out({ brand_id: BRAND, firm: { name: 'Snapshot' } })).toBe('NOBODY');
    });

    test('staffRef.resolveFor is what the resolver shows', async () => {
      const brand = await brandService.get(pool, BRAND);
      expect(await staffRef.resolveFor(pool, { appts: { appt_id: 70 } }, brand)).toEqual({
        id: 1, fname: 'Stuart', lname: 'Sandweiss', name: 'Stuart Sandweiss', initials: 'SS', email: 'office@firm.test', phone: '2485550002',
        title: null, pname: 'Stuart', goes_by: 'Stuart', formal_name: 'Stuart Sandweiss' });
      expect(await staffRef.resolveFor(pool, {}, null)).toBeNull();
    });
  });
});
