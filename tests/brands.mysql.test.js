/**
 * Brands BR1 — services/brandService on the real engine.
 *
 * The table is built by the migration's OWN DDL (scripts/brandsBr1Migrate.js
 * CREATE_BRANDS) and the migration's run() adds brand_id to real `appts` and
 * `booking_views` lifted from ref/database.sql, so this twin proves three
 * things a mock cannot: the script's ALGORITHM=INSTANT ALTERs are accepted on
 * the real table definitions, the two json columns round-trip as objects
 * through mysql2, and the unique slug is the engine's to refuse.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Give it its OWN local *_test DB: it drops and rebuilds brands, appts,
 * booking_views, phone_lines and email_credentials.
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_brands_test npx jest tests/brands.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const brandService = require('../services/brandService');
const migrate = require('../scripts/brandsBr1Migrate');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[brands.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';

/** A table's CREATE from ref/database.sql — line-based: COMMENTs contain ';'. */
function tableDdl(name) {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const i = lines.findIndex((l) => l.startsWith('CREATE TABLE `' + name + '`'));
  if (i < 0) throw new Error(name + ' missing from ref/database.sql');
  const out = [];
  for (let j = i; j < lines.length; j++) { out.push(lines[j]); if (/^\) ENGINE=.*;$/.test(lines[j])) break; }
  // The dump gains brand_id once the migration has run on the live DB; the
  // twin starts from the table WITHOUT it so run() has its ALTER to do.
  const kept = out.filter((l) => !l.trim().startsWith('`brand_id`'));
  // brand_id is the dump's LAST definition line: dropping it leaves a comma
  // before the closing ")". Harmless when the line dropped was not the last.
  const close = kept.length - 1;
  kept[close - 1] = kept[close - 1].replace(/,\s*$/, '');
  return kept.join('\n').replace(/;$/, '');
}

/** Which of the two tables carry brand_id right now. */
async function brandIdOn(conn) {
  const [rows] = await conn.query(
    "SELECT TABLE_NAME t FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'brand_id' AND TABLE_NAME IN ('appts', 'booking_views') ORDER BY TABLE_NAME");
  return rows.map((r) => r.t);
}

suite('brands on the real engine', () => {
  let conn;
  const logs = [];
  let before;
  beforeAll(async () => {
    // A brand's Public URL must be on one of the firm's own hosts (assertPublicHost):
    // brand.example is this suite's, seeded in memory — the twin has no hosts table.
    require('./helpers/publicHostsSeed').seedPublicHosts('brand.example');
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of ['brands', 'appts', 'booking_views', 'phone_lines', 'email_credentials']) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    for (const t of ['appts', 'booking_views', 'phone_lines', 'email_credentials']) await conn.query(tableDdl(t));
    before = await brandIdOn(conn);
    await migrate.run(conn, { apply: true, log: (s) => logs.push(s) });
    // brandService writes the column a later slice added (BR6a); the BR1 script tolerates it (LATER_COLUMNS).
    await conn.query(`ALTER TABLE brands ${require('../scripts/brandsBr6aStaffColumns').ADD_BRAND_STAFF}`);
    await conn.query(`ALTER TABLE brands ${require('../scripts/brandsBr9MarketingFooter').ADD_MARKETING_FOOTER}`);
    await require('./helpers/brandsBr14Columns').addBr14Columns(conn);
    await conn.query("INSERT INTO phone_lines (id, phone_number, provider, display_name, active, credential_id) VALUES (1, '2485550100', 'ringcentral', 'live', 1, 9), (2, '2485550101', 'ringcentral', 'off', 0, 9), (3, '2485550102', 'ringcentral', 'nocred', 1, NULL)");
    await conn.query("INSERT INTO email_credentials (id, email, smtp_host, smtp_port, smtp_user, smtp_pass) VALUES (1, 'office@brand.example', 'h', 587, 'u', 'p')");
  });
  afterAll(async () => { if (conn) await conn.end(); });
  beforeEach(() => brandService.invalidate());

  test('the migration ran its three steps on the real appts and booking_views, INSTANT accepted', async () => {
    // the lift really started without the column (whatever the dump holds), and the run added it
    expect(before).toEqual([]);
    expect(await brandIdOn(conn)).toEqual(['appts', 'booking_views']);
    expect(logs.filter((l) => /✓/.test(l))).toEqual(['  ✓ created brands', '  ✓ added booking_views.brand_id', '  ✓ added appts.brand_id']);
    expect(logs[logs.length - 1]).toMatch(/^\nGO — brands exists/);
  });

  test('a rerun finds nothing left to do', async () => {
    const out = [];
    await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
    expect(out[out.length - 1]).toBe('\nGO — nothing left to do.');
  });

  let vmcId;
  test('create stores every field; json columns come back as objects, blanks as NULL', async () => {
    const b = await brandService.create(conn, {
      slug: 'vmc', name: '  Virtual Mediation Center ', phone: '(248) 555-0100', sms_from: '+1 248-555-0100',
      email: 'Office@Brand.Example', email_from: 'office@brand.example',
      postal_address: ['1 Main St', '', ' Southfield, MI 48075 '],
      manage_fallback_url: { url: 'https://brand.example/book', button_text: 'Book a new time', stray: 1 },
      manage_cancel_template: 'Canceled. {{firm.public_url}}/book', public_url: 'https://brand.example/', logo_url: '', site_url: null,
    }, 6);
    vmcId = b.id;
    expect(b).toMatchObject({
      slug: 'vmc', name: 'Virtual Mediation Center', active: 1, phone: '2485550100', sms_from: '2485550100',
      email: 'office@brand.example', email_from: 'office@brand.example',
      postal_address: ['1 Main St', 'Southfield, MI 48075'],
      manage_fallback_url: { url: 'https://brand.example/book', button_text: 'Book a new time' },
      manage_cancel_template: 'Canceled. {{firm.public_url}}/book', manage_reschedule_template: null,
      public_url: 'https://brand.example', logo_url: null, site_url: null, favicon_url: null, created_by: 6, updated_by: 6,
    });
    const [[raw]] = await conn.query('SELECT JSON_TYPE(postal_address) pa, JSON_TYPE(manage_fallback_url) fb FROM brands WHERE id = ?', [b.id]);
    expect(raw).toEqual({ pa: 'ARRAY', fb: 'OBJECT' });   // stored as JSON values, not as a JSON string holding JSON
  });

  test('a second brand with the same slug is the engine\'s 409', async () => {
    await expect(brandService.create(conn, { slug: 'vmc', name: 'Other' }, 6)).rejects.toMatchObject({ status: 409 });
    await expect(brandService.update(conn, (await brandService.create(conn, { slug: 'tax', name: 'Tax' }, 6)).id, { slug: 'vmc' }, 6))
      .rejects.toMatchObject({ status: 409 });
  });

  test('update writes only the keys present; null clears an override back to "inherit"', async () => {
    const b = await brandService.update(conn, vmcId, { phone: null, name: 'VMC' }, 1);
    expect(b).toMatchObject({ name: 'VMC', phone: null, sms_from: '2485550100', email_from: 'office@brand.example', updated_by: 1, created_by: 6 });
    expect(b.postal_address).toEqual(['1 Main St', 'Southfield, MI 48075']);
  });

  test('a sender no send could use is refused: unknown, inactive or credential-less line; an address without credentials', async () => {
    await expect(brandService.update(conn, vmcId, { sms_from: '2485550199' }, 1)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/not one of the phone lines/) });
    await expect(brandService.update(conn, vmcId, { sms_from: '2485550101' }, 1)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/inactive/) });
    await expect(brandService.update(conn, vmcId, { sms_from: '2485550102' }, 1)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/no credential/) });
    await expect(brandService.update(conn, vmcId, { email_from: 'nobody@brand.example' }, 1)).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/no sending credentials/) });
    expect((await brandService.get(conn, vmcId)).sms_from).toBe('2485550100');
  });

  test('retire, never delete: active 0 keeps the row readable; list puts active brands first', async () => {
    await brandService.update(conn, vmcId, { active: 0 }, 1);
    expect(await brandService.get(conn, vmcId)).toMatchObject({ id: vmcId, active: 0 });
    expect((await brandService.list(conn)).map((b) => [b.slug, b.active])).toEqual([['tax', 1], ['vmc', 0]]);
    expect(await brandService.exists(conn, vmcId)).toBe(true);
    expect(await brandService.exists(conn, 99999)).toBe(false);
    await expect(brandService.update(conn, 99999, { name: 'x' }, 1)).rejects.toMatchObject({ status: 404 });
  });

  test('getCached serves one read for 60 s, and a write on this instance drops it', async () => {
    const t0 = 1_000_000;
    const a = await brandService.getCached(conn, vmcId, t0);
    await conn.query("UPDATE brands SET name = 'behind the cache' WHERE id = ?", [vmcId]);
    expect((await brandService.getCached(conn, vmcId, t0 + 59_000)).name).toBe(a.name);
    expect((await brandService.getCached(conn, vmcId, t0 + 60_000)).name).toBe('behind the cache');
    await brandService.update(conn, vmcId, { name: 'VMC' }, 1);
    expect((await brandService.getCached(conn, vmcId, t0 + 60_001)).name).toBe('VMC');
  });

  test('booking_views.brand_id takes a brand id and defaults to NULL', async () => {
    await conn.query("INSERT INTO booking_views (slug, provider_ids, appt_type, appt_length, title) VALUES ('m', '[1]', 'Mediation', 30, 't')");
    const [[v]] = await conn.query("SELECT brand_id FROM booking_views WHERE slug = 'm'");
    expect(v.brand_id).toBeNull();
    await conn.query("UPDATE booking_views SET brand_id = ? WHERE slug = 'm'", [vmcId]);
    const [[v2]] = await conn.query("SELECT brand_id FROM booking_views WHERE slug = 'm'");
    expect(v2.brand_id).toBe(vmcId);
  });
});
