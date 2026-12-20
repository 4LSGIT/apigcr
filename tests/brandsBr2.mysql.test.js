/**
 * Brands BR2 — the brand of a send, on the real engine.
 *
 * What a scripted db cannot show: that the resolver's derivation query runs
 * on the REAL `appts` definition and that its int-unsigned brand_id finds the
 * brand; that a `brands` row read through mysql2 (json columns as objects, a
 * tinyint `active`) merges into the identity; that the firm senders come out
 * of the real `app_settings`; and that a sequence step's
 * {{brand.sms_from|default:{{users.default_phone}}}} resolves both ways
 * beside the resolver's own JOIN over real contacts / appts / users.
 *
 * Tables are lifted from ref/database.sql as they are today (brands and
 * appts.brand_id included — the BR1 migration is live).
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Give it its OWN local *_test DB: it drops and rebuilds brands, appts,
 * contacts, users and app_settings.
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_brands_br2_test npx jest tests/brandsBr2.mysql.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const brandService = require('../services/brandService');
const { resolve } = require('../services/resolverService');
const { primeFirm, resetFirm } = require('./helpers/brandsBr2World');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[brandsBr2.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['brands', 'appts', 'contacts', 'users', 'app_settings'];

/** A table's CREATE from ref/database.sql — line-based: COMMENTs contain ';'. Foreign keys dropped. */
function tableDdl(name) {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const i = lines.findIndex((l) => l.startsWith('CREATE TABLE `' + name + '`'));
  if (i < 0) throw new Error(name + ' missing from ref/database.sql');
  const out = [];
  for (let j = i; j < lines.length; j++) { out.push(lines[j]); if (/^\) ENGINE=.*;$/.test(lines[j])) break; }
  const kept = out.filter((l) => !/^\s*CONSTRAINT .* FOREIGN KEY /.test(l));
  // dropping a trailing CONSTRAINT line can leave a comma before the ")"
  const close = kept.length - 1;
  kept[close - 1] = kept[close - 1].replace(/,\s*$/, '');
  return kept.join('\n').replace(/;$/, '');
}

suite('the brand of a send on the real engine', () => {
  let conn;
  let sql;
  // Counts what the code under test issues, on the one real connection.
  const db = { query: (text, params) => { sql.push(String(text).replace(/\s+/g, ' ').trim()); return conn.query(text, params); } };

  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of TABLES) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    for (const t of TABLES) await conn.query(tableDdl(t));
    await conn.query(`INSERT INTO app_settings (\`key\`, \`value\`) VALUES
      ('sms_default_from', '2485550001'), ('email_default_from', 'firm-sender@firm.example'),
      ('manage_cancel_template', 'Firm cancel'), ('manage_fallback_url', '{"url":"https://firm.example/book"}')`);
    await conn.query(`INSERT INTO brands (id, slug, name, active, phone, sms_from, email_from, postal_address, manage_fallback_url, public_url)
      VALUES (3, 'vmc', 'Mediation Center', 0, '2487832000', '2487832000', 'send@vmc.example',
              '["1 Mediation Way","Troy, MI 48084"]', '{"url":"https://vmc.example/book","button_text":"Book"}', 'https://vmc.example'),
             (4, 'tax', 'Tax Prep', 1, NULL, NULL, NULL, NULL, NULL, NULL)`);
    await conn.query("INSERT INTO contacts (contact_id, contact_fname, contact_phone) VALUES (55, 'Dana', '3135550155')");
    await conn.query("INSERT INTO users (user, user_name, default_phone) VALUES (9, 'ss', '2485550909')");
    await conn.query(`INSERT INTO appts (appt_id, appt_client_id, appt_type, appt_date, appt_with, brand_id) VALUES
      (700, 55, 'Mediation', '2027-03-01 10:00:00', 9, 3), (701, 55, 'Consult', '2027-03-02 10:00:00', 9, NULL), (702, 55, 'Tax', '2027-03-03 10:00:00', 9, 4)`);
    await primeFirm();
  });
  afterAll(async () => { resetFirm(); if (conn) await conn.end(); });
  beforeEach(() => { sql = []; brandService.invalidate(); });

  test('the row types the merge reads: json columns arrive as objects, brand_id as a number', async () => {
    const [[a]] = await conn.query('SELECT brand_id FROM appts WHERE appt_id = 700');
    expect(a.brand_id).toBe(3);
    const row = await brandService.getCached(db, a.brand_id);
    expect(row.postal_address).toEqual(['1 Mediation Way', 'Troy, MI 48084']);
    expect(row.manage_fallback_url).toEqual({ url: 'https://vmc.example/book', button_text: 'Book' });
    expect(row.active).toBe(0);
    // the copy getCached hands out keeps its Date columns as dates (jest's
    // realm makes instanceof unusable on a structuredClone result)
    expect(Object.prototype.toString.call(row.created_at)).toBe('[object Date]');
    expect(Number.isNaN(row.created_at.getTime())).toBe(false);
  });

  test('the merge on real rows: a retired brand lays over the firm, blanks inherit', async () => {
    const identity = async (id) => ({
      ...brandService.mergeTemplateIdentity(await brandService.getCached(db, id)),
      ...(await brandService.sendersFor(db, { brandId: id })),
    });
    expect(await identity(3)).toMatchObject({
      name: 'Mediation Center', phone: '2487832000', postal_address: '1 Mediation Way, Troy, MI 48084',
      public_url: 'https://vmc.example', sms_from: '2487832000', email_from: 'send@vmc.example',
      email: 'office@firm.example', attorney_name: 'Ann Smith',
    });
    expect(await identity(4)).toMatchObject({
      name: 'Tax Prep', phone: '2485550100', postal_address: '100 Main St, Springfield, MI 48000',
      public_url: 'https://pub.firm.example', sms_from: '2485550001', email_from: 'firm-sender@firm.example',
    });
    expect(await identity(null)).toMatchObject({ name: 'Firm LLP', sms_from: '2485550001' });
  });

  test('the derivation query runs on the real appts table: branded, unbranded, missing', async () => {
    const text = '{{firm.name}}|{{firm.sms_from}}|{{brand.slug|default:none}}';
    expect((await resolve({ db, text, refs: { appts: { appt_id: 700 } } })).text).toBe('Mediation Center|2487832000|vmc');
    expect(sql).toEqual(['SELECT brand_id FROM appts WHERE appt_id = ? LIMIT 1', 'SELECT * FROM brands WHERE id = ? LIMIT 1']);
    sql = [];
    expect((await resolve({ db, text, refs: { appts: { appt_id: 701 } } })).text).toBe('Firm LLP|2485550001|none');
    expect(sql).toEqual(['SELECT brand_id FROM appts WHERE appt_id = ? LIMIT 1', 'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)']);
    expect((await resolve({ db, text, refs: { appts: { appt_id: 99999 } } })).text).toBe('Firm LLP|2485550001|none');
    // a string id, as trigger_data may carry it
    expect((await resolve({ db, text, refs: { appts: { appt_id: '700' } } })).text).toBe('Mediation Center|2487832000|vmc');
  });

  test('a sequence step\'s config, resolved as the engine resolves it: the nested `from` both ways', async () => {
    const config = JSON.stringify({ from: '{{brand.sms_from|default:{{users.default_phone}}}}', to: '{{contacts.contact_phone}}',
      message: 'Hi {{contacts.contact_fname}}, your {{appts.appt_type}} with {{firm.name}}' });
    const refsFor = (apptId) => ({ contacts: { contact_id: 55 }, appts: { appt_id: apptId }, users: { user: 9 }, trigger_data: { appt_id: apptId } });
    const run = async (apptId) => JSON.parse((await resolve({ db, text: config, refs: refsFor(apptId), strict: false, escape: 'json' })).text);
    expect(await run(700)).toEqual({ from: '2487832000', to: '3135550155', message: 'Hi Dana, your Mediation with Mediation Center' });
    expect(await run(701)).toEqual({ from: '2485550909', to: '3135550155', message: 'Hi Dana, your Consult with Firm LLP' });
    // brand 4 has no line of its own: its name, the provider's line
    expect(await run(702)).toEqual({ from: '2485550909', to: '3135550155', message: 'Hi Dana, your Tax with Tax Prep' });
  });

  test('no firm.* / brand.* placeholder: the resolver\'s one JOIN and nothing else', async () => {
    const r = await resolve({ db, text: '{{contacts.contact_fname}} {{appts.appt_type}}', refs: { contacts: { contact_id: 55 }, appts: { appt_id: 700 } } });
    expect(r.text).toBe('Dana Mediation');
    expect(sql).toHaveLength(1);
    expect(sql[0]).toMatch(/^SELECT `contacts`/);
  });

  test('sendersFor reads the real app_settings; an update is seen by the next send (no stale brand)', async () => {
    expect(await brandService.sendersFor(db, { brandId: 4 })).toEqual({ sms_from: '2485550001', email_from: 'firm-sender@firm.example' });
    expect(await brandService.sendersFor(db, { brandId: 3 })).toEqual({ sms_from: '2487832000', email_from: 'send@vmc.example' });
    await conn.query("UPDATE brands SET sms_from = NULL WHERE id = 3");
    brandService.invalidate();                               // what brandService.update does
    expect(await brandService.sendersFor(db, { brandId: 3 })).toEqual({ sms_from: '2485550001', email_from: 'send@vmc.example' });
  });
});
