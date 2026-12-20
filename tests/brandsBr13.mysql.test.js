/**
 * Brands BR13 — each portal shows its own cards, on the real engine.
 *
 * Three things a mock cannot show:
 *   1. scripts/brandsBr13PortalCardsBrandId.js — the ALTER is accepted
 *      ALGORITHM=INSTANT on `portal_cards` as ref/database.sql has it, adds one
 *      NULL column and touches no row.
 *   2. lib/portalCardEngine.renderCards — the clause from
 *      lib/portalBrand.cardScope: a NULL brand is matched only by `IS NULL`
 *      and never by `= ?`, and the clause sits inside the one SELECT.
 *   3. routes/api.portalCardsAdmin.js — the brand a card is written with is
 *      the one read back (mysql2 hands brand_id back as a number), card_key
 *      stays unique across portals, and the preview's "another portal" note
 *      compares a draft's brand with cases.brand_id as the engine returns it.
 *
 * `portal_cards` is lifted from the dump WITHOUT brand_id (the dump gains the
 * column once the migration has run live), with its two keys. alerting is a
 * collaborator, mocked; the modules under test are not.
 *
 * ── GATED ON YC_TEST_MYSQL_URL — SKIPPED OTHERWISE ──────────────────────────
 * Give it its OWN local *_test DB: it drops and rebuilds portal_cards, brands,
 * contacts, cases and case_relate.
 *   YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_brands13_test npx jest tests/brandsBr13.mysql.test.js
 */
'use strict';

jest.mock('../lib/alerting', () => ({ alert: jest.fn().mockResolvedValue(undefined) }));

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');

const migrate = require('../scripts/brandsBr13PortalCardsBrandId');
const engine = require('../lib/portalCardEngine');
const admin = require('../routes/api.portalCardsAdmin');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[brandsBr13.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const DUMP = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');

/** A table from the dump; `portal_cards` WITHOUT brand_id. */
function ddl(table) {
  const i = DUMP.findIndex((l) => l.startsWith(`CREATE TABLE \`${table}\``));
  if (i < 0) throw new Error(`${table} missing from ref/database.sql`);
  const out = [];
  for (let j = i; j < DUMP.length; j++) { out.push(DUMP[j]); if (/^\) ENGINE=.*;$/.test(DUMP[j])) break; }
  const kept = table === 'portal_cards' ? out.filter((l) => !l.trim().startsWith('`brand_id`')) : out;
  kept[kept.length - 2] = kept[kept.length - 2].replace(/,\s*$/, '');
  return kept.join('\n').replace(/;$/, '');
}
const names = async (conn) => (await conn.query(
  "SELECT COLUMN_NAME n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'portal_cards' ORDER BY ORDINAL_POSITION"))[0].map((r) => r.n);
const col = async (conn) => (await conn.query(
  "SELECT COLUMN_TYPE t, IS_NULLABLE n, COLUMN_DEFAULT d, COLUMN_COMMENT c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'portal_cards' AND COLUMN_NAME = 'brand_id'"))[0][0];
const quiet = { log: () => {} };

// The six cards production holds (keys, placements, order), as the migration finds them.
const SEED = [
  [1, 'payment', 'Payments', 'template', 'Pay online.', null, '/r/payment', 'Pay', 'case', 10, 1],
  [2, 'meeting341', 'Meeting of Creditors', 'coded', null, 'meeting341', null, null, 'case_top', 20, 1],
  [3, 'docsNav', 'Documents', 'coded', null, 'docsNav', null, null, 'case', 30, 1],
  [4, 'callback', 'Need a call?', 'template', 'We will call you.', null, '/portal/callback.html', 'Ask', 'case', 40, 1],
  [5, 'welcome', 'Welcome', 'template', 'Hi {{contacts.contact_fname}}.', null, null, null, 'home', 10, 1],
  [6, 'myCases', 'My Cases', 'template', '', null, '/portal/cases.html', 'View your cases', 'home', 20, 1],
];
const seedRows = async (conn) => (await conn.query('SELECT id, card_key, title, body_type, body_template, coded_key, link_url, link_label, placement, sort, active FROM portal_cards ORDER BY id'))[0]
  .map((r) => [r.id, r.card_key, r.title, r.body_type, r.body_template, r.coded_key, r.link_url, r.link_label, r.placement, r.sort, r.active]);

suite('portal_cards.brand_id on the real engine', () => {
  let conn;
  const db = { query: (...a) => conn.query(...a) };

  beforeAll(async () => {
    conn = await mysql.createConnection({ ...TWIN.config, timezone: 'Z' });
    await conn.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`);
    for (const t of ['portal_cards', 'brands', 'case_relate', 'cases', 'contacts']) await conn.query(`DROP TABLE IF EXISTS \`${t}\``);
    await conn.query(ddl('portal_cards'));
    await conn.query('ALTER TABLE `portal_cards` ADD PRIMARY KEY (`id`), ADD UNIQUE KEY `uq_portal_cards_key` (`card_key`)');
    await conn.query('ALTER TABLE `portal_cards` MODIFY `id` int unsigned NOT NULL AUTO_INCREMENT');
    for (const r of SEED) {
      await conn.query('INSERT INTO portal_cards (id, card_key, title, body_type, body_template, coded_key, link_url, link_label, placement, sort, active) VALUES (?,?,?,?,?,?,?,?,?,?,?)', r);
    }
    for (const t of ['contacts', 'cases', 'case_relate']) await conn.query(ddl(t));
    await conn.query("INSERT INTO contacts (contact_id, contact_fname, contact_lname, contact_name) VALUES (55, 'Rivka', 'Stein', 'Rivka Stein')");
    await conn.query("INSERT INTO cases (case_id, brand_id, case_type) VALUES ('F1', NULL, 'Bankruptcy'), ('V1', 3, 'Mediation')");
    await conn.query("INSERT INTO case_relate (case_relate_id, case_relate_case_id, case_relate_client_id, case_relate_type) VALUES (1, 'F1', 55, 'Primary'), (2, 'V1', 55, 'Primary')");
  });
  afterAll(async () => { if (conn) await conn.end(); });

  describe('the migration', () => {
    test('the lift is the table before the migration', async () => {
      const n = await names(conn);
      expect(n.includes('brand_id')).toBe(false);
      expect(n.slice(-3)).toEqual(['active', 'created_at', 'updated_at']);
      expect(await seedRows(conn)).toEqual(SEED);
    });

    test('BEFORE the migration the code fails closed: no portal shows a card, and the admin list is an error — why the order is SQL first', async () => {
      const err = jest.spyOn(console, 'error').mockImplementation(() => {});
      for (const brandId of [null, 3]) expect(await engine.renderCards(db, { caseId: null, contactId: 55, brandId })).toEqual([]);
      expect(err.mock.calls.some((c) => /Unknown column 'brand_id'/.test(String(c[1])))).toBe(true);
      err.mockRestore();
      await expect(admin._listCards(db)).rejects.toMatchObject({ code: 'ER_BAD_FIELD_ERROR' });
    });

    test('without brands the script refuses, in CHECK and in --apply, and adds nothing', async () => {
      for (const apply of [false, true]) await expect(migrate.run(conn, { apply, ...quiet })).rejects.toThrow(/brands is missing/);
      expect((await names(conn)).includes('brand_id')).toBe(false);
    });

    test('CHECK reads and writes nothing', async () => {
      await conn.query(ddl('brands'));
      await conn.query('ALTER TABLE `brands` ADD PRIMARY KEY (`id`)');
      await conn.query("INSERT INTO brands (id, slug, name, active) VALUES (3, 'vmc', 'Virtual Mediation Center', 1), (4, 'old', 'Old Tax Prep', 0)");
      const out = [];
      await migrate.run(conn, { apply: false, log: (s) => out.push(s) });
      expect(out).toEqual(['portal_cards.brand_id: to add (6 cards)',
        '\nGO — CHECK passed, nothing written. Next: node scripts/brandsBr13PortalCardsBrandId.js --apply']);
      expect((await names(conn)).includes('brand_id')).toBe(false);
    });

    test('--apply adds the column INSTANT, after `active`, NULL on every card, and every card is what it was', async () => {
      const out = [];
      await migrate.run(conn, { apply: true, log: (s) => out.push(s) });
      expect(out[out.length - 1]).toBe("\nGO — portal_cards.brand_id is live (6 cards, all on the firm's portal). Next: tell Claude; the BR13 code lands after this.");
      const n = await names(conn);
      expect(n[n.indexOf('active') + 1]).toBe('brand_id');
      const c = await col(conn);
      expect([c.t, c.n, c.d]).toEqual(['int unsigned', 'YES', null]);
      expect(migrate.ADD_BRAND_ID).toContain(`COMMENT '${c.c.replace(/'/g, "''")}'`);
      expect(c.c).toMatch(/NULL = the firm's portal/);
      expect(await seedRows(conn)).toEqual(SEED);
      const [[{ branded }]] = await conn.query('SELECT COUNT(*) AS branded FROM portal_cards WHERE brand_id IS NOT NULL');
      expect(Number(branded)).toBe(0);
    });

    test('the ALTER asks for INSTANT by name: where that plan is refused it fails instead of rebuilding the table', () => {
      // an added NULL column is instant on this engine with or without the word, so only the source can show it
      const src = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'brandsBr13PortalCardsBrandId.js'), 'utf8');
      expect(src).toMatch(/ALTER TABLE \\`portal_cards\\` \$\{ADD_BRAND_ID\}, ALGORITHM=INSTANT`\);/);
    });

    test('a second run, CHECK or --apply, finds nothing left to do', async () => {
      for (const apply of [false, true]) {
        const out = [];
        await migrate.run(conn, { apply, log: (s) => out.push(s) });
        expect(out[0]).toBe('portal_cards.brand_id: present (6 cards)');
        expect(out[out.length - 1]).toMatch(/^\nGO — (CHECK passed, )?nothing left to do\.$/);
      }
    });

    test('a brand_id of another shape is refused, never altered', async () => {
      await conn.query('ALTER TABLE `portal_cards` MODIFY COLUMN `brand_id` int DEFAULT NULL');
      for (const apply of [false, true]) await expect(migrate.run(conn, { apply, ...quiet })).rejects.toThrow(/portal_cards\.brand_id exists with the wrong shape \(int,/);
      await conn.query(`ALTER TABLE \`portal_cards\` DROP COLUMN \`brand_id\``);
      await migrate.run(conn, { apply: true, ...quiet });
      expect((await col(conn)).t).toBe('int unsigned');
    });
  });

  describe('each portal renders its own cards', () => {
    // brand 3: a case card, a home card, an inactive one. brand 4: one home card.
    beforeAll(async () => {
      await conn.query(`INSERT INTO portal_cards (id, card_key, title, body_type, body_template, coded_key, link_url, link_label, placement, sort, active, brand_id) VALUES
        (11, 'vmc_pay', 'Pay your mediator', 'template', 'Pay here.', NULL, 'https://vmc.example/pay', 'Pay', 'case', 5, 1, 3),
        (12, 'vmc_welcome', 'Welcome to VMC', 'template', 'Hello {{contacts.contact_fname}}.', NULL, NULL, NULL, 'home', 5, 1, 3),
        (13, 'vmc_off', 'Off', 'template', 'x', NULL, NULL, NULL, 'home', 6, 0, 3),
        (14, 'old_home', 'Old', 'template', 'y', NULL, NULL, NULL, 'home', 7, 1, 4)`);
    });
    const keys = async (o) => (await engine.renderCards(db, { caseId: null, contactId: 55, ...o })).map((c) => c.key);

    test('the firm\'s portal — no brand given, or null — shows the cards with no brand, exactly as before', async () => {
      for (const o of [{}, { brandId: null }, { brandId: undefined }]) {
        expect(await keys({ ...o, placement: 'home' })).toEqual(['welcome', 'myCases']);
        expect(await keys({ ...o, placement: ['case_top', 'case'] })).toEqual(['payment', 'meeting341', 'docsNav', 'callback']);
      }
    });

    test('a brand\'s portal shows that brand\'s active cards and none of the firm\'s', async () => {
      expect(await keys({ brandId: 3 })).toEqual(['vmc_pay', 'vmc_welcome']);
      expect(await keys({ brandId: 3, placement: 'home' })).toEqual(['vmc_welcome']);
      expect(await keys({ brandId: 4 })).toEqual(['old_home']);
      const [welcome] = await engine.renderCards(db, { caseId: null, contactId: 55, placement: 'home', brandId: 3 });
      expect(welcome).toEqual({ key: 'vmc_welcome', title: 'Welcome to VMC', body: 'Hello Rivka.', link: null, coded_key: null, placement: 'home' });
    });

    test('a brand with no cards shows none — a new portal starts empty', async () => {
      expect(await keys({ brandId: 99 })).toEqual([]);
    });

    test('a brand id that is not null or a positive integer shows NO cards — never the firm\'s — and reads nothing', async () => {
      const seen = [];
      const spy = { query: (...a) => { seen.push(a[0]); return conn.query(...a); } };
      const err = jest.spyOn(console, 'error').mockImplementation(() => {});
      for (const bad of ['3', 0, -1, 1.5, NaN, true, {}, Promise.resolve(3), '']) {
        expect(await engine.renderCards(spy, { caseId: null, contactId: 55, brandId: bad })).toEqual([]);
      }
      expect(seen).toEqual([]);
      err.mockRestore();
    });
  });

  describe('the admin routes write and read the portal', () => {
    const card = (over) => ({ card_key: 'k', title: 'T', body_type: 'template', body_template: 'x', placement: 'case', sort: 1, active: 1, ...over });
    const stored = async (id) => (await conn.query('SELECT brand_id FROM portal_cards WHERE id = ?', [id]))[0][0].brand_id;

    test('the list carries each card\'s portal as a number or null', async () => {
      const list = await admin._listCards(db);
      expect(list.find((c) => c.card_key === 'payment').brand_id).toBeNull();
      expect(list.find((c) => c.card_key === 'vmc_pay').brand_id).toBe(3);
    });

    test('create: no brand is the firm\'s portal; a brand id — number or digits — is stored; a retired brand is accepted', async () => {
      const a = await admin._createCard(db, card({ card_key: 'c_firm' }));
      expect([a.brand_id, await stored(a.id)]).toEqual([null, null]);
      const b = await admin._createCard(db, card({ card_key: 'c_vmc', brand_id: 3 }));
      expect([b.brand_id, await stored(b.id)]).toEqual([3, 3]);
      const c = await admin._createCard(db, card({ card_key: 'c_vmc2', brand_id: '3' }));
      expect(await stored(c.id)).toBe(3);
      const d = await admin._createCard(db, card({ card_key: 'c_old', brand_id: 4 }));
      expect(await stored(d.id)).toBe(4);
    });

    test('create: a brand that does not exist, or is not an id, is a 400 that names it, and nothing is written', async () => {
      const [[{ n: before }]] = await conn.query('SELECT COUNT(*) n FROM portal_cards');
      await expect(admin._createCard(db, card({ card_key: 'c_bad', brand_id: 99 }))).rejects.toMatchObject({ status: 400, errors: ['brand_id 99 does not exist'] });
      for (const bad of ['x', '3 OR 1=1', 0, -3, 1.5, true, {}, [3]]) {
        await expect(admin._createCard(db, card({ card_key: 'c_bad', brand_id: bad }))).rejects.toMatchObject({ status: 400, errors: ["brand_id must be a brand id, or null for the firm's portal"] });
      }
      const [[{ n: after }]] = await conn.query('SELECT COUNT(*) n FROM portal_cards');
      expect(after).toBe(before);
    });

    test('card_key stays unique across portals: a brand cannot reuse the firm\'s key', async () => {
      await expect(admin._createCard(db, card({ card_key: 'payment', brand_id: 3 }))).rejects.toMatchObject({ status: 409 });
    });

    test('update: a patch without brand_id keeps the portal; null moves the card to the firm\'s; an id moves it to the brand\'s', async () => {
      const made = await admin._createCard(db, card({ card_key: 'u_vmc', brand_id: 3 }));
      const kept = await admin._updateCard(db, made.id, { active: 0 });
      expect([kept.active, kept.brand_id, await stored(made.id)]).toEqual([0, 3, 3]);
      expect((await admin._updateCard(db, made.id, { brand_id: null })).brand_id).toBeNull();
      expect(await stored(made.id)).toBeNull();
      expect((await admin._updateCard(db, made.id, { brand_id: 3 })).brand_id).toBe(3);
      await expect(admin._updateCard(db, made.id, { brand_id: 99 })).rejects.toMatchObject({ status: 400 });
      expect(await stored(made.id)).toBe(3);
    });

    test('preview: a card and a case on the same portal carry no note; on different portals the note says the client would not see it', async () => {
      const NOTE = 'This case is on a different portal from this card — the client would not see the card on it.';
      const pv = (brand, caseId) => admin._previewDraft(db, { card: card({ brand_id: brand }), case_id: caseId });
      expect((await pv(null, 'F1')).note).toBeNull();
      expect((await pv(undefined, 'F1')).note).toBeNull();
      expect((await pv(3, 'V1')).note).toBeNull();
      expect((await pv('3', 'V1')).note).toBeNull();
      expect((await pv(3, 'F1')).note).toBe(NOTE);
      expect((await pv(null, 'V1')).note).toBe(NOTE);
      expect((await pv(4, 'V1')).note).toBe(NOTE);
      // the card is still rendered: the preview is of the card, the note is about where it shows
      expect((await pv(3, 'F1')).card).toMatchObject({ key: 'k', body: 'x' });
    });
  });
});
