// tests/brandsBr14b.test.js
//
/**
 * Brands BR14b — a brand's own unsubscribe page.
 *
 *   A  unsubService: the mint stamps the brand on the token (and a reused
 *      token is re-stamped), the page's read returns it, and the link is built
 *      on a brand's own site address only while its switch is on.
 *   B  routes/unsubActions.js over HTTP: the page names the brand of the token,
 *      the firm for a firm token whatever host served it, the serving host's
 *      brand when no token is known, and the firm when the brand cannot be read.
 *      A note's staff task says which brand the email was sent as.
 *   C  brandService: unsub_own_host is 0/1, off when absent, refused otherwise.
 *   D  campaignService: the four link sites pass the brand and the frozen base
 *      (source pins; the behaviour is held to the engine in campaignC2.mysql
 *      block Q and campaignC7.mysql block B).
 *   E  the migration script's statements and the record file.
 *   U  campaign.html: the list names the brand, the Send-as hint, and a
 *      duplicate of an HTML-document body opens in HTML Code with its body.
 *
 * In-memory worlds (tests/helpers/unsubWorld.js answers the token SQL by
 * identity); the brands row is served by a wrapper around the world's query.
 * Only the alert sink and createTask are mocked — side effects, not the code
 * under test. Hostnames, names and tokens are invented.
 * Run: npx jest tests/brandsBr14b.test.js
 */
'use strict';

jest.mock('../lib/alerting', () => ({ alert: jest.fn(async () => {}) }));
jest.mock('../services/taskService', () => ({
  createTask: jest.fn(async () => ({ task_id: 777, action_token: 'x', action_url: 'x' })),
}));

const fs = require('fs');
const path = require('path');
const express = require('express');
const { JSDOM } = require('jsdom');
const { createTask } = require('../services/taskService');
const firmConfig = require('../lib/firmConfig');
const publicHosts = require('../lib/publicHosts');
const unsub = require('../services/unsubService');
const brandService = require('../services/brandService');
const { makeUnsubWorld } = require('./helpers/unsubWorld');

const ROOT = path.join(__dirname, '..');
const BRAND = 4;
const TOK_BRAND = 'BRANDTOKENAAAAAAAAAAAA';   // 22 chars, all upper: a placeholder, not a live token shape
const TOK_FIRM = 'FIRMTOKENAAAAAAAAAAAAA';
const TOK_GONE = 'GONEBRANDTOKENAAAAAAAA';
const ADDR = 'pat.doe@example.com';

const BRAND_ROW = {
  id: BRAND, slug: 'mediation', name: 'Mediation <Brand>', active: 1, phone: '3135550199', email: 'hello@brand.test',
  postal_address: '["9 Brand Ave","Detroit, MI 48201"]', marketing_footer: null, public_url: null, unsub_own_host: 0,
};

let brands;          // id → row (what `SELECT * FROM brands WHERE id = ?` answers)
let brandsDown = false;

/** The world's db with the one brands read answered. */
function withBrands(db) {
  return {
    ...db,
    query: async (sql, p) => {
      if (/^SELECT \* FROM brands WHERE id = \? LIMIT 1$/.test(String(sql).replace(/\s+/g, ' ').trim())) {
        if (brandsDown) throw new Error('brands down');
        const row = brands[p[0]];
        return [row ? [{ ...row }] : []];
      }
      return db.query(sql, p);
    },
  };
}

beforeAll(async () => {
  firmConfig._test({
    db: { query: async () => [[
      { key: 'firm_name', value: 'Test Firm LLP' },
      { key: 'firm_address', value: '["100 Main St.","Springfield, MI 48000"]' },
      { key: 'fe-firm_phone', value: '2485550100' },
      { key: 'app_url', value: 'https://firm.test' },
    ]] },
    resetCache: true,
  });
  await firmConfig.prime();
  publicHosts._test({ rows: [
    { id: 1, hostname: 'firm.test', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: null },
    { id: 2, hostname: 'brand.test', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: BRAND },
  ] });
});
afterAll(() => {
  firmConfig._test({ db: null, resetCache: true });
  publicHosts._test({ resetCache: true });
});
beforeEach(() => {
  brands = { [BRAND]: { ...BRAND_ROW } };
  brandsDown = false;
  brandService.invalidate();
  createTask.mockClear();
});

// ─────────────────────────────────────────────────────────────────────────────
describe('A: the token carries the brand, and the link its host', () => {
  const world = () => makeUnsubWorld({
    contacts: [{ contact_id: 1001, contact_name: 'Pat Doe' }],
    emails: [{ id: 501, contact_id: 1001, email: ADDR, email_optout: 0 }],
  });

  test('a mint with a brand stamps it; without one the row holds NULL; the read returns it', async () => {
    const W = world();
    const conn = await W.db.getConnection();
    const a = await unsub.mintUnsubToken(conn, { destination: ADDR, topicKey: 'newsletter', brandId: BRAND });
    const b = await unsub.mintUnsubToken(conn, { destination: ADDR, topicKey: 'newsletter' });
    const { token: c } = await unsub.mintOrReuseUnsubToken(conn, { destination: ADDR, topicKey: 'newsletter', contactId: 1001, brandId: String(BRAND) });
    expect(W.tokens.map((t) => [t.token, t.brand_id])).toEqual([[a, BRAND], [b, null], [c, BRAND]]);
    expect((await unsub.lookupToken(W.db, a)).brand_id).toBe(BRAND);
    expect((await unsub.lookupToken(W.db, b)).brand_id).toBeNull();
    expect(W.unsubUnhandled).toEqual([]);
  });

  test('a brand id that is not an id is refused before any row is written', async () => {
    const W = world();
    const conn = await W.db.getConnection();
    await expect(unsub.mintUnsubToken(conn, { destination: ADDR, topicKey: 'newsletter', brandId: 'vmc' })).rejects.toThrow(/brandId/);
    expect(W.tokens).toEqual([]);
  });

  test('a reused token is re-pointed AND re-stamped (the statement names both)', async () => {
    expect(unsub.UNSUB_SQL.repoint).toBe('UPDATE comm_unsub_tokens SET send_ref = ?, brand_id = ? WHERE token = ? AND used_at IS NULL');
    const calls = [];
    const conn = { query: async (sql, p) => {
      calls.push([sql, p]);
      if (sql === unsub.UNSUB_SQL.reusable) return [[{ token: TOK_BRAND }]];
      if (sql === unsub.UNSUB_SQL.repoint) return [{ affectedRows: 1 }];
      if (/FROM comm_topics/.test(sql)) return [[{ topic_key: 'newsletter', channel: 'email', label: 'N', consent_model: 'opt_out', active: 1 }]];
      return [[]];
    } };
    const r = await unsub.mintOrReuseUnsubToken(conn, { destination: ADDR, topicKey: 'newsletter', campaignId: 9, contactId: 1001, sendRef: '77', brandId: BRAND });
    expect(r).toEqual({ token: TOK_BRAND, reused: true });
    expect(calls.find(([sql]) => sql === unsub.UNSUB_SQL.repoint)[1]).toEqual(['77', BRAND, TOK_BRAND]);
  });

  test('baseFor: null unless the switch is on; then the brand\'s own address, else its primary host', () => {
    expect(unsub.baseFor(null)).toBeNull();
    expect(unsub.baseFor({ id: BRAND, unsub_own_host: 0, public_url: 'https://own.test' })).toBeNull();
    expect(unsub.baseFor({ id: BRAND, public_url: 'https://own.test' })).toBeNull();           // no column value = off
    expect(unsub.baseFor({ id: BRAND, unsub_own_host: '0', public_url: 'https://own.test' })).toBeNull();
    expect(unsub.baseFor({ unsub_own_host: 1, public_url: 'https://own.test' })).toBeNull();   // no id: not a stored brand
    expect(unsub.baseFor({ id: BRAND, unsub_own_host: 1, public_url: 'https://own.test/' })).toBe('https://own.test');
    expect(unsub.baseFor({ id: BRAND, unsub_own_host: 1, public_url: null })).toBe('https://brand.test');
    expect(unsub.baseFor({ id: BRAND, unsub_own_host: 1, public_url: '  ' })).toBe('https://brand.test');
    expect(unsub.baseFor({ id: 99, unsub_own_host: 1, public_url: null })).toBe(firmConfig.publicUrl());   // a brand with no host: the firm's
  });

  test('urlFor / preferencesUrlFor: on the base when given, else on the landing origin', () => {
    const firm = firmConfig.publicUrl();
    expect(firm).toMatch(/^https:\/\/[a-z.]+$/);
    expect(unsub.urlFor(TOK_FIRM)).toBe(`${firm}/u/${TOK_FIRM}`);
    expect(unsub.urlFor(TOK_FIRM, null)).toBe(`${firm}/u/${TOK_FIRM}`);
    expect(unsub.urlFor(TOK_BRAND, 'https://brand.test')).toBe(`https://brand.test/u/${TOK_BRAND}`);
    expect(unsub.preferencesUrlFor(TOK_FIRM)).toBe(`${firm}/u/${TOK_FIRM}#prefs`);
    expect(unsub.preferencesUrlFor(TOK_BRAND, 'https://brand.test')).toBe(`https://brand.test/u/${TOK_BRAND}#prefs`);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('B: /u/ names the brand the email was sent as', () => {
  let W;
  let server;
  let base;
  let ipSeq = 0;
  const FIRM = ['Test Firm LLP', '100 Main St., Springfield, MI 48000', '(248) 555-0100'];
  const BRANDED = ['Mediation &lt;Brand&gt;', '9 Brand Ave, Detroit, MI 48201', '(313) 555-0199'];

  beforeAll(async () => {
    const app = express();
    app.use(express.urlencoded({ extended: true }));
    app.use((req, res, next) => { req.db = withBrands(W.db); next(); });
    app.use(require('../routes/unsubActions'));
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll((done) => {
    if (server.closeAllConnections) server.closeAllConnections();
    server.close(done);
  });
  beforeEach(() => {
    W = makeUnsubWorld({
      tokens: [
        { token: TOK_BRAND, destination: ADDR, topic_key: 'newsletter', campaign_id: 85, contact_id: 1001, brand_id: BRAND },
        { token: TOK_FIRM, destination: ADDR, topic_key: 'newsletter', campaign_id: 86, contact_id: 1001, brand_id: null },
        { token: TOK_GONE, destination: ADDR, topic_key: 'newsletter', campaign_id: 87, contact_id: 1001, brand_id: 55 },
      ],
      contacts: [{ contact_id: 1001, contact_name: 'Pat Doe' }],
      emails: [{ id: 501, contact_id: 1001, email: ADDR, email_optout: 0 }],
      settings: { consent_task_user_id: '5' },
      users: [{ user: 5 }],
    });
  });
  const headers = (host) => ({ 'x-forwarded-for': `10.9.${Math.floor(++ipSeq / 250)}.${ipSeq % 250}`, ...(host ? { 'x-original-host': host } : {}) });
  const page = async (p, host) => { const r = await fetch(base + p, { headers: headers(host) }); return { status: r.status, html: await r.text(), referrer: r.headers.get('referrer-policy') }; };
  const has = (html, list) => list.map((s) => html.includes(s));

  test('a brand\'s token: its name, address and phone — and none of the firm\'s — on any host', async () => {
    for (const host of ['firm.test', 'brand.test', undefined]) {
      const r = await page(`/u/${TOK_BRAND}`, host);
      expect(r.status).toBe(200);
      expect(has(r.html, BRANDED)).toEqual([true, true, true]);
      expect(has(r.html, FIRM)).toEqual([false, false, false]);
      expect(r.html).not.toContain('Mediation <Brand>');   // escaped
      expect(r.html).toContain('Unsubscribe from Newsletter');
    }
  });

  test('a brand\'s page carries its logo and tab icon; the firm\'s page has neither, as before', async () => {
    const LOGO = '<img src="https://brand.test/logo.svg?a=1&amp;b=2" alt="Mediation &lt;Brand&gt;" style="display:block;width:220px;height:64px;object-fit:contain;margin:0 auto">';
    const ICON = '<link rel="icon" href="https://brand.test/icon.png">';
    brands[BRAND] = { ...BRAND_ROW, logo_url: ' https://brand.test/logo.svg?a=1&b=2 ', favicon_url: 'https://brand.test/icon.png' };
    for (const p of [`/u/${TOK_BRAND}`, '/u/DEADTOKENAAAAAAAAAAAAA']) {
      const r = await page(p, 'brand.test');
      expect(has(r.html, [LOGO, ICON])).toEqual([true, true]);
      // the page's address holds the token: the brand's image host must never be told it
      expect(r.referrer).toBe('no-referrer');
      expect(r.html.indexOf('<meta name="referrer" content="no-referrer">')).toBeGreaterThan(-1);
      expect(r.html.indexOf('<meta name="referrer" content="no-referrer">')).toBeLessThan(r.html.indexOf(ICON));
      expect(r.html.indexOf(LOGO)).toBeLessThan(r.html.indexOf('letter-spacing:2px'));   // the band sits above the header
    }
    expect(has((await page(`/u/${TOK_BRAND}`, 'firm.test')).html, [LOGO, ICON])).toEqual([true, true]);   // the token's brand, on any host
    for (const [p, host] of [[`/u/${TOK_FIRM}`, 'firm.test'], [`/u/${TOK_FIRM}`, 'brand.test'], ['/u/DEADTOKENAAAAAAAAAAAAA', 'firm.test'], [`/u/${TOK_GONE}`, 'firm.test']]) {
      const r = await page(p, host);
      expect([p, host, /<img|rel="icon"|brand\.test\/(logo|icon)/.test(r.html)]).toEqual([p, host, false]);
    }
    // only what the brand has, and only an http(s) URL
    brands[BRAND] = { ...BRAND_ROW, logo_url: 'javascript:alert(1)', favicon_url: null };
    require('../services/brandService').invalidate();
    const none = await page(`/u/${TOK_BRAND}`, 'brand.test');
    expect(/<img|rel="icon"|javascript:/.test(none.html)).toBe(false);
    expect(has(none.html, BRANDED)).toEqual([true, true, true]);
    brands[BRAND] = { ...BRAND_ROW, logo_url: 'https://brand.test/l.png', favicon_url: '' };
    require('../services/brandService').invalidate();
    const logoOnly = await page(`/u/${TOK_BRAND}`, 'brand.test');
    expect([logoOnly.html.includes('<img src="https://brand.test/l.png"'), logoOnly.html.includes('rel="icon"')]).toEqual([true, false]);
    brands[BRAND] = { ...BRAND_ROW };
    require('../services/brandService').invalidate();
  });

  test('the firm\'s page is the bytes it was: the shell differs from a brand\'s only where the brand\'s values go', async () => {
    brands[BRAND] = { ...BRAND_ROW };   // a brand with no logo and no icon
    const firm = (await page('/u/DEADTOKENAAAAAAAAAAAAA', 'firm.test')).html;
    const brand = (await page('/u/DEADTOKENAAAAAAAAAAAAA', 'brand.test')).html;
    let swapped = firm;
    FIRM.forEach((v, i) => { swapped = swapped.split(v).join(BRANDED[i]); });
    expect(swapped).toBe(brand);
    expect(require('crypto').createHash('sha256').update(firm).digest('hex')).toBe('48f050603d25383bb9880c892537c92d2728907bd1482de86b5b14ac118cdbd2');   // the same page from routes/unsubActions.js before the logo band
  });

  test('the firm\'s token is the firm\'s page, on the brand\'s host too', async () => {
    for (const host of ['firm.test', 'brand.test']) {
      const r = await page(`/u/${TOK_FIRM}`, host);
      expect(has(r.html, FIRM)).toEqual([true, true, true]);
      expect(has(r.html, BRANDED)).toEqual([false, false, false]);
    }
  });

  test('a field the brand leaves blank is the firm\'s (the email\'s own footer rule)', async () => {
    brands[BRAND] = { ...BRAND_ROW, phone: null, postal_address: null };
    const r = await page(`/u/${TOK_BRAND}`, 'firm.test');
    expect(has(r.html, [BRANDED[0], FIRM[1], FIRM[2], FIRM[0]])).toEqual([true, true, true, false]);
  });

  test('no token known: a dead link is answered for the serving host\'s brand, else the firm', async () => {
    const dead = '/u/DEADTOKENAAAAAAAAAAAAA';
    const onBrand = await page(dead, 'brand.test');
    expect(onBrand.status).toBe(200);
    expect(onBrand.html).toContain("This link isn't valid");
    expect(has(onBrand.html, BRANDED)).toEqual([true, true, true]);
    expect(has(onBrand.html, FIRM)).toEqual([false, false, false]);
    const onFirm = await page(dead, 'firm.test');
    expect(has(onFirm.html, FIRM)).toEqual([true, true, true]);
    expect(has(onFirm.html, BRANDED)).toEqual([false, false, false]);
    const unknownHost = await page(dead, 'elsewhere.test');
    expect(has(unknownHost.html, FIRM)).toEqual([true, true, true]);
  });

  test('a brand that cannot be read, or has no row, renders the firm\'s block — the page still works', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    brands[BRAND] = { ...BRAND_ROW, logo_url: 'https://brand.test/l.png', favicon_url: 'https://brand.test/i.png' };
    brandsDown = true;
    const down = await page(`/u/${TOK_BRAND}`, 'firm.test');
    expect(down.status).toBe(200);
    expect(down.html).toContain('Unsubscribe from Newsletter');
    expect(has(down.html, FIRM)).toEqual([true, true, true]);
    expect(/<img|rel="icon"/.test(down.html)).toBe(false);
    brandsDown = false;
    expect(console.error).toHaveBeenCalledWith('[unsub] brand values unavailable:', 'brands down');
    console.error.mockRestore();
    const gone = await page(`/u/${TOK_GONE}`, 'firm.test');
    expect(gone.status).toBe(200);
    expect(has(gone.html, FIRM)).toEqual([true, true, true]);
  });

  test('the form\'s answer keeps the brand; a bad request\'s page is the host\'s; the note task names the brand', async () => {
    const post = (p, body, host) => fetch(base + p, { method: 'POST', body, headers: { ...headers(host), 'content-type': 'application/x-www-form-urlencoded' } });
    const ok = await post(`/u/${TOK_BRAND}/prefs`, 'action=unsubscribe&note=please+call+me', 'firm.test');
    const html = await ok.text();
    expect(ok.status).toBe(200);
    expect(html).toContain("You're unsubscribed from Newsletter.");
    expect(has(html, BRANDED)).toEqual([true, true, true]);
    expect(has(html, FIRM)).toEqual([false, false, false]);
    expect(createTask).toHaveBeenCalledTimes(1);
    expect(createTask.mock.calls[0][1].desc).toContain('From the unsubscribe page of a newsletter email (campaign #85), sent as Mediation <Brand>.');

    const bad = await post(`/u/${TOK_BRAND}/prefs`, 'action=nonsense', 'brand.test');
    expect(bad.status).toBe(422);
    expect(has(await bad.text(), BRANDED)).toEqual([true, true, true]);

    createTask.mockClear();
    const firm = await post(`/u/${TOK_FIRM}/prefs`, 'action=prefs&note=hello', 'firm.test');   // already out: the note alone
    expect(firm.status).toBe(200);
    expect(createTask.mock.calls[0][1].desc).toContain('From the unsubscribe page of a newsletter email (campaign #86).');
    expect(createTask.mock.calls[0][1].desc).not.toContain('sent as');
  });

  test('the one-click POST is untouched: 200, empty, recorded', async () => {
    const r = await fetch(`${base}/u/${TOK_BRAND}`, { method: 'POST', headers: headers('brand.test') });
    expect([r.status, await r.text()]).toEqual([200, '']);
    expect(W.states.filter((s) => s.destination === ADDR && s.state === 'opted_out').map((s) => s.scope)).toEqual(['newsletter']);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('C: brands.unsub_own_host', () => {
  function fakeDb() {
    const writes = [];
    return { writes, query: async (sql, p) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      if (/^INSERT INTO brands/.test(s)) { writes.push([s, p]); return [{ insertId: 9 }]; }
      if (/^UPDATE brands SET/.test(s)) { writes.push([s, p]); return [{ affectedRows: 1 }]; }
      if (/^SELECT \* FROM brands WHERE id = \?/.test(s)) return [[{ id: p[0], slug: 's', name: 'N', active: 1, unsub_own_host: '1' }]];
      if (/FROM brands WHERE id = \?/.test(s)) return [[{ id: p[0], active: 1 }]];
      return [[]];
    } };
  }
  const valueOf = ([sql, p], col) => {
    const cols = /^INSERT/.test(sql) ? sql.match(/\(([^)]+)\)/)[1].split(', ') : sql.match(/SET (.+), updated_by/)[1].split(', ').map((x) => x.replace(' = ?', ''));
    expect(cols).toContain(col);
    return p[cols.indexOf(col)];
  };

  test('a create without it stores 0; true / 1 / "1" store 1; the read is a number', async () => {
    const db = fakeDb();
    const row = await brandService.create(db, { slug: 'a-brand', name: 'A Brand' }, 6);
    expect(valueOf(db.writes[0], 'unsub_own_host')).toBe(0);
    expect(row.unsub_own_host).toBe(1);   // mysql2's '1' → 1
    for (const v of [true, 1, '1']) {
      const d = fakeDb();
      await brandService.update(d, 9, { unsub_own_host: v }, 6);
      expect(valueOf(d.writes[0], 'unsub_own_host')).toBe(1);
    }
    for (const v of [false, 0, '0', null]) {
      const d = fakeDb();
      await brandService.update(d, 9, { unsub_own_host: v }, 6);
      expect(valueOf(d.writes[0], 'unsub_own_host')).toBe(0);
    }
  });

  test('anything else is refused, never guessed', async () => {
    for (const v of ['yes', 'true', 2, '', {}]) {
      const d = fakeDb();
      await expect(brandService.update(d, 9, { unsub_own_host: v }, 6)).rejects.toMatchObject({ status: 400 });
      expect(d.writes).toEqual([]);
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('D: campaignService passes the brand and the frozen base at every link site', () => {
  const SRC = fs.readFileSync(path.join(ROOT, 'services/campaignService.js'), 'utf8');
  const count = (s) => SRC.split(s).length - 1;

  test('no link is built without a base argument; no mint without a brand', () => {
    // Every urlFor / preferencesUrlFor call names a base (2 in the snapshot, 2 in the test send, 2 per real send).
    const calls = SRC.match(/\b(?:unsub\.)?(?:urlFor|preferencesUrlFor)\(([^)]*)\)/g) || [];
    expect(calls.length).toBe(8);
    for (const c of calls) expect(c).toMatch(/\((?:SNAPSHOT_TOKEN|TEST_SEND_TOKEN|token), (?:unsubBase|testBase|promoBase)\)$/);
    expect(count('mintOrReuseUnsubToken(db, {')).toBe(2);
    expect(count('campaignId: null, contactId: cid, sendRef: null, brandId: promoBrand,')).toBe(1);
    expect(count('brandId: snapshot.brand_id == null ? null : snapshot.brand_id,')).toBe(1);
  });

  test('a campaign\'s base is read fresh once, frozen in the snapshot, and read back from it', () => {
    expect(count('const unsubBase = await unsubBaseFor(db, snapBrand, { fresh: true });')).toBe(1);
    expect(count('...(unsubBase ? { unsub_base: unsubBase } : {}),')).toBe(1);
    expect(count('let unsubBase = snapshot.unsub_base || null;')).toBe(1);
    expect(count('if (unsubBase && !(await unsubBaseFor(db, snapshot.brand_id == null ? null : snapshot.brand_id))) unsubBase = null;')).toBe(1);
    expect(count('await unsubBaseFor(db, testBrand, { fresh: true })')).toBe(1);
    expect(count('await unsubBaseFor(db, promoBrand, { fresh: true })')).toBe(1);
  });

  test('the campaign list reads the brand\'s name', () => {
    expect(count('u.user_name AS created_by_name, b.name AS brand_name,')).toBe(1);
    expect(count('LEFT JOIN brands b ON b.id = c.brand_id')).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('E: the migration script and its record', () => {
  const { COLUMNS } = require('../scripts/brandsBr14bUnsubBrand');
  const SCRIPT = fs.readFileSync(path.join(ROOT, 'scripts/brandsBr14bUnsubBrand.js'), 'utf8');
  const RECORD = fs.readFileSync(path.join(ROOT, 'ref/migrations/2026-12-20_brands_br14b_unsub_brand.sql'), 'utf8');

  test('two columns, each INSTANT under a short lock wait; the record names the same two', () => {
    expect(Object.entries(COLUMNS).map(([t, c]) => [t, Object.keys(c)])).toEqual([['comm_unsub_tokens', ['brand_id']], ['brands', ['unsub_own_host']]]);
    expect(COLUMNS.comm_unsub_tokens.brand_id[0]).toMatch(/^ADD COLUMN `brand_id` int unsigned DEFAULT NULL COMMENT '/);
    expect(COLUMNS.brands.unsub_own_host[0]).toMatch(/^ADD COLUMN `unsub_own_host` tinyint\(1\) NOT NULL DEFAULT '0' COMMENT '/);
    expect(SCRIPT).toContain("await conn.query('SET SESSION lock_wait_timeout = 5');");
    expect(SCRIPT).toContain(', ALGORITHM=INSTANT`);');
    const stmts = RECORD.split('\n').filter((l) => /^ALTER/.test(l));
    expect(stmts).toEqual([
      'ALTER TABLE `comm_unsub_tokens` ADD COLUMN `brand_id` int unsigned DEFAULT NULL, ALGORITHM=INSTANT;',
      "ALTER TABLE `brands` ADD COLUMN `unsub_own_host` tinyint(1) NOT NULL DEFAULT '0', ALGORITHM=INSTANT;",
    ]);
  });

  test('the P3 script that created the token table does not read the new column as a wrong shape', () => {
    const P3 = fs.readFileSync(path.join(ROOT, 'scripts/yisramailP3Migrate.js'), 'utf8');
    expect(P3).toContain("const LATER_COLUMNS = Object.freeze(['brand_id']);");
    expect(P3).toContain('if (!EXPECTED_COLUMNS[name] && !LATER_COLUMNS.includes(name)) problems.push(`unexpected column ${name}`);');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
describe('U: campaign.html', () => {
  const HTML = fs.readFileSync(path.join(ROOT, 'public/campaign.html'), 'utf8');
  const DOMS = [];
  afterAll(() => { for (const d of DOMS) d.window.close(); });
  const OPTS = { marketing_senders: [{ email: 'news@news.test', from_name: 'News', brand_id: null }],
    topics: [{ topic_key: 'newsletter', label: 'Newsletter' }], operational_cap: 50, marketing_rate: 60, marketing_enabled: true, can_bulk: true, brands: [] };

  async function boot(campaigns = {}) {
    const dom = new JSDOM(HTML, { url: 'https://app.4lsg.com/campaign.html', runScripts: 'outside-only' });
    DOMS.push(dom);
    const w = dom.window;
    const toasts = [];
    const parent = {
      apiSend: async (url) => {
        if (url === '/api/campaigns/compose-options') return OPTS;
        if (campaigns[url] instanceof Error) throw campaigns[url];
        return campaigns[url] || {};
      },
      Swal: { mixin: () => ({ fire(o) { toasts.push(o); } }), fire: async () => ({ isConfirmed: true }) },
      firmData: { emailFrom: [{ email: 'ops@firm.test', from_name: 'Ops' }], phoneLines: [{ phone_number: '2485550000', mms_capable: 0 }] },
    };
    Object.defineProperty(w, 'parent', { value: parent, configurable: true });
    // Quill as the page meets it: a write to root.innerHTML keeps only what the
    // editor can hold (here: nothing of a document), and its change event fires.
    w.Quill = function () {
      const q = { handlers: [], on(ev, fn) { if (ev === 'text-change') q.handlers.push(fn); } };
      let held = '';
      q.root = {};
      Object.defineProperty(q.root, 'innerHTML', {
        get: () => held,
        // The change event is ASYNC in the real editor (a mutation observer): it lands after the caller's next lines.
        set: (v) => { held = /<(?:html|table|style|div)\b/i.test(v) ? '<p><br></p>' : v; w.setTimeout(() => { for (const h of q.handlers) h(); }, 0); },
      });
      // What setRichText asks of it: the reader's delta, and nodes made from it (tests/campaignBody.pane.test.js).
      q.clipboard = { convert: ({ html }) => ({ ops: [{ insert: html }] }) };
      q.setContents = (d) => { q.root.innerHTML = (d.ops || d).map((o) => o.insert).join('').replace(/<p><\/p>$/, ''); };   // less the line of the page's end mark
      return q;
    };
    w.Quill.import = () => class { static create() { return {}; } static value() { return {}; } };
    w.Quill.register = () => {};
    const m = HTML.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
    const body = m[1].replace(/\(function waitForParent\(\)[\s\S]*$/, '');
    w.eval(`${body}
;phoneLines = P.firmData.phoneLines; emailAddresses = P.firmData.emailFrom;
quill = new Quill(); quill.on('text-change', () => { document.getElementById('html-editor').value = quill.root.innerHTML; });
window.__t = { loadComposeOptions, onChannelChange, duplicateCampaign, renderCampaignList, needsHtmlMode, getBody, mode: () => currentEditorMode };`);
    await w.__t.loadComposeOptions();
    w.__t.onChannelChange();
    return { w, toasts, $: (id) => w.document.getElementById(id), settle: () => new Promise((r) => w.setTimeout(r, 10)) };
  }
  const row = (o) => ({ campaign_id: 1, type: 'email', class: 'marketing', subject: 'Hello', status: 'sent', contact_count: 1, sent_count: '1', ...o });

  test('the list names the brand a campaign was sent as — escaped, and nothing for the firm\'s', async () => {
    const b = await boot();
    b.w.__t.renderCampaignList([
      row({ campaign_id: 1, brand_id: 4, brand_name: 'Mediation <Brand>' }),
      row({ campaign_id: 2, brand_id: null, brand_name: null }),
      row({ campaign_id: 3, brand_id: 7, brand_name: null }),
    ]);
    const cells = [...b.$('view-tbody').querySelectorAll('tr')].map((tr) => tr.children[2]);
    expect(cells.map((td) => td.textContent)).toEqual(['HelloSent as Mediation <Brand>', 'Hello', 'HelloSent as brand #7']);
    expect(cells[0].innerHTML).toContain('Sent as Mediation &lt;Brand&gt;');
    expect(cells[0].querySelector('[data-brand="4"]').className).toBe('text-muted');
    expect(cells[1].querySelector('[data-brand]')).toBeNull();
  });

  test('the Send-as hint no longer says the sender is always the composer\'s choice', async () => {
    const b = await boot();
    const hint = b.$('class-brand').querySelector('span.text-muted').textContent;
    expect(hint).toContain("A marketing email goes out from the brand's own marketing sender; for any other message the sender below stays your choice.");
    expect(HTML).not.toContain('The sender below stays your choice.');
  });

  test('needsHtmlMode: document and layout markup yes; what Rich Text writes, no', async () => {
    const b = await boot();
    const f = b.w.__t.needsHtmlMode;
    for (const s of ['<!DOCTYPE html><html><body>x</body></html>', '<table><tr><td>x</td></tr></table>', '<STYLE>p{}</STYLE><p>x</p>', '<div>x</div>', '<center>x</center>']) expect(f(s)).toBe(true);
    for (const s of ['<p>Hello <strong>there</strong></p><ul><li>a</li></ul>', '<p><a href="https://x.test">x</a></p><h2>t</h2><blockquote>q</blockquote>', '', null, '<p>a table of contents</p>', '<tablet>x</tablet><header>h</header>']) expect(f(s)).toBe(false);
  });

  test('duplicate of an HTML-document body: HTML Code, the body whole, Quill never written', async () => {
    const DOC = '<!DOCTYPE html><html><body><table><tr><td>Offer</td></tr></table></body></html>';
    const b = await boot({ '/api/campaigns/5': { campaign_id: 5, type: 'email', class: 'operational', sender: 'ops@firm.test', subject: 'S', body: DOC } });
    await b.w.__t.duplicateCampaign(5);
    await b.settle();                                   // any editor change event has landed
    expect([b.w.__t.mode(), b.$('c-editor-mode').value]).toEqual(['html', 'html']);
    expect([b.$('html-editor').style.display, b.$('quill-wrap').style.display]).toEqual(['block', 'none']);
    expect(b.$('html-editor').value).toBe(DOC);
    expect(await b.w.__t.getBody()).toBe(DOC);          // what Create would send
  });

  test('duplicate of a Rich Text body is still Rich Text', async () => {
    const b = await boot({ '/api/campaigns/6': { campaign_id: 6, type: 'email', class: 'operational', sender: 'ops@firm.test', subject: 'S', body: '<p>Plain <em>note</em></p>' } });
    await b.w.__t.duplicateCampaign(6);
    await b.settle();
    expect([b.w.__t.mode(), b.$('c-editor-mode').value]).toEqual(['richtext', 'richtext']);
    expect([b.$('html-editor').style.display, b.$('quill-wrap').style.display]).toEqual(['none', '']);
    expect(await b.w.__t.getBody()).toBe('<p>Plain <em>note</em></p>');
  });

  test('a design that cannot be opened leaves the copy in the editor that holds its body', async () => {
    const DOC = '<html><body><table><tr><td>Designed</td></tr></table></body></html>';
    const b = await boot({ '/api/campaigns/7': { campaign_id: 7, type: 'email', class: 'operational', sender: 'ops@firm.test', subject: 'S', body: DOC, design_id: 31 } });
    // The designer itself loads; the DESIGN is gone (deleted, or not this firm's).
    b.w.eval('ensureDesigner = async () => ({}); confirmDiscardDesign = async () => true; window.YcDesigner = { getDesign: async () => ({}) };');
    await b.w.__t.duplicateCampaign(7);
    await b.settle();
    expect([b.w.__t.mode(), b.$('c-editor-mode').value]).toEqual(['html', 'html']);
    expect(b.$('designer-wrap').classList.contains('hidden')).toBe(true);
    expect(await b.w.__t.getBody()).toBe(DOC);
    expect(b.toasts.map((t) => t.title)).toContain('Design #31 could not be opened — the body was copied to HTML Code');
  });
});
