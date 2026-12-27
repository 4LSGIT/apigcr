// tests/brandsBr7.test.js
//
/**
 * Brands BR7 — a campaign sent as a brand: routes/campaign.js, the service's
 * preview over a scripted db, and public/campaign.html's "Send as" box.
 *
 *   R  POST /api/campaigns hands body.brand_id to createCampaign: it lands in
 *      the INSERT (last value before created), NULL when absent (a marketing
 *      campaign takes one since BR9 — tests/brandsBr9.test.js); a retired / unknown /
 *      malformed brand → 400 bad_brand, nothing inserted. POST
 *      /api/campaigns/preview hands it over too — a refusal is its status, not
 *      a 500 — and a branded preview reads the brand's name.
 *      compose-options lists the active brands.
 *   U  the Send as row shows only for an operational campaign of a firm with an
 *      active brand; the create and preview requests carry brand_id only when
 *      one is picked and the class is operational; the confirm names the brand;
 *      a duplicate keeps the brand, or says so when it has been retired; the
 *      stats dialog names it.
 *
 * The send itself (executeSend) and every SQL predicate here are proven on the
 * real engine: tests/brandsBr7b.mysql.test.js.
 * Run: npx jest tests/brandsBr7.test.js
 */
'use strict';

jest.mock('../lib/auth.jwtOrApiKey', () => (req, res, next) => {
  req.auth = { type: 'jwt', roles: ['staff'], userId: 9, username: 'sam' };
  next();
});
jest.mock('../lib/taskQueue', () => {
  const actual = jest.requireActual('../lib/taskQueue');
  return { ...actual, enqueueJobDispatch: jest.fn(async () => true) };
});

const fs = require('fs');
const path = require('path');
const express = require('express');
const { JSDOM } = require('jsdom');
const { primeFirm, resetFirm, FIRM_CONFIG, BRAND } = require('./helpers/brandsBr2World');
const brandService = require('../services/brandService');
const { answerSenderGate } = require('./helpers/effectiveGrants');

const VMC = 3; const RETIRED = 4;
const BRANDS = { [VMC]: { ...BRAND, id: VMC, active: 1, postal_address: JSON.stringify(BRAND.postal_address) }, [RETIRED]: { ...BRAND, id: RETIRED, slug: 'old', name: 'Old Brand', active: 0, postal_address: null } };

function makeDb() {
  const T = { sqls: [], inserts: [] };
  const query = async (raw, p = []) => {
    const sql = raw.replace(/\s+/g, ' ').trim();
    T.sqls.push({ sql, p });
    // E1b: who may send from it is asked first — an open sender (no mailbox has its address)
    const gate = answerSenderGate(sql, p, { email_credentials: [{ id: 4, email: 'ops@firm.test', from_name: 'F', bulk_ok: 0 }], mailboxes: [], channel_grants: [], users: [] });
    if (gate) return gate;
    if (/FROM app_settings WHERE `key` IN/.test(sql)) return [p[0].filter((k) => k === 'marketing_send_enabled').map((k) => ({ key: k, value: '1' }))];
    if (/^SELECT id, active FROM brands WHERE id = \? LIMIT 1$/.test(sql)) return [BRANDS[p[0]] ? [{ id: p[0], active: BRANDS[p[0]].active }] : []];
    if (/^SELECT \* FROM brands WHERE id = \? LIMIT 1$/.test(sql)) return [BRANDS[p[0]] ? [BRANDS[p[0]]] : []];
    if (/^SELECT id, name FROM brands WHERE active = 1 ORDER BY name, id$/.test(sql)) return [[{ id: VMC, name: BRANDS[VMC].name }]];
    if (/FROM email_credentials WHERE email = \?/.test(sql)) return [[{ id: 4, bulk_ok: 0 }]];
    if (/FROM email_credentials e WHERE e\.bulk_ok = 1/.test(sql)) return [[]];
    if (/FROM comm_topics/.test(sql)) return [[]];
    if (/^INSERT INTO campaigns /.test(sql)) { T.inserts.push({ sql, p }); return [{ insertId: 77 }]; }
    if (/^INSERT INTO/.test(sql)) return [{ insertId: 900 }];
    throw new Error(`unscripted: ${sql}`);
  };
  return { T, query, withTransaction: (fn) => fn({ query }) };
}

let currentDb; let server; let base;
const app = express();
app.use(express.json());
app.use((req, res, next) => { req.db = currentDb; next(); });
app.use(require('../routes/campaign'));

beforeAll(async () => {
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => { await new Promise((r) => server.close(r)); resetFirm(); });
beforeEach(async () => {
  currentDb = makeDb();
  brandService.invalidate();
  await primeFirm();
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

async function call(method, url, body) {
  const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, json: await r.json() };
}
const email = { type: 'email', sender: 'ops@firm.test', subject: 'S', body: '<p>B</p>', contactIds: [1] };

describe('R: the routes', () => {
  test('POST /api/campaigns: brand_id lands in the INSERT; absent is NULL', async () => {
    expect((await call('POST', '/api/campaigns', { ...email, brand_id: VMC })).status).toBe(200);
    expect((await call('POST', '/api/campaigns', { ...email })).status).toBe(200);
    expect((await call('POST', '/api/campaigns', { ...email, brand_id: null })).status).toBe(200);
    const [a, b, c] = currentDb.T.inserts;
    expect(a.sql).toMatch(/created_by, design_id, brand_id, created\) VALUES \((\?, ){15}NOW\(\)\)$/);
    expect(a.p).toHaveLength(15);
    expect([a.p[14], b.p[14], c.p[14]]).toEqual([VMC, null, null]);
    // design_id keeps its own slot
    expect(a.p[13]).toBeNull();
  });

  test('POST /api/campaigns refusals: status + code, nothing inserted', async () => {
    const cases = [
      [{ brand_id: RETIRED }, 400, 'bad_brand'],
      [{ brand_id: 999 }, 400, 'bad_brand'],
      [{ brand_id: 'vmc' }, 400, 'bad_brand'],
      [{ brand_id: { id: VMC } }, 400, 'bad_brand'],
    ];
    for (const [extra, status, code] of cases) {
      expect(await call('POST', '/api/campaigns', { ...email, ...extra })).toMatchObject({ status, json: { code } });
    }
    expect(currentDb.T.inserts).toEqual([]);
  });

  test('POST /api/campaigns/preview: a branded preview is the brand\'s; none is the firm\'s; a refusal is its status', async () => {
    const body = { body: '<p>{{firm.name}} [{{firm.phone}}]</p>', subject: '{{firm.name}}', contactId: 1, type: 'email' };
    const b = await call('POST', '/api/campaigns/preview', { ...body, brand_id: VMC });
    expect(b).toMatchObject({ status: 200, json: { subject: BRAND.name, body: `<p>${BRAND.name} [${BRAND.phone}]</p>`, unresolved: [] } });
    const f = await call('POST', '/api/campaigns/preview', { ...body });
    expect(f).toMatchObject({ status: 200, json: { subject: FIRM_CONFIG.firm_name, body: `<p>${FIRM_CONFIG.firm_name} [${FIRM_CONFIG['fe-firm_phone']}]</p>` } });
    // no brand → no brand query at all: the request as it always was
    const firmSqls = currentDb.T.sqls.filter((s) => /brands/.test(s.sql));
    expect(firmSqls.map((s) => s.p[0])).toEqual([VMC, VMC]);
    expect(await call('POST', '/api/campaigns/preview', { ...body, brand_id: RETIRED })).toMatchObject({ status: 400, json: { code: 'bad_brand' } });
  });

  test('compose-options lists the active brands', async () => {
    expect((await call('GET', '/api/campaigns/compose-options')).json.brands).toEqual([{ id: VMC, name: BRAND.name }]);
  });
});

// ───────────────────────────────────────────────────────────────────────────
const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'campaign.html'), 'utf8');
const DOMS = [];
afterAll(() => { for (const d of DOMS) d.window.close(); });
const OPTS = { marketing_senders: [{ email: 'news@news.test', from_name: 'News', brand_id: null }, { email: 'news@vmc.test', from_name: 'Mediation', brand_id: VMC }], topics: [{ topic_key: 'newsletter', label: 'Newsletter' }],
  operational_cap: 50, marketing_rate: 60, marketing_enabled: true, can_bulk: true, brands: [{ id: VMC, name: 'Mediation <Center>' }] };

function boot(answer, { confirm = true } = {}) {
  const dom = new JSDOM(HTML, { url: 'https://app.4lsg.com/campaign.html', runScripts: 'outside-only' });
  DOMS.push(dom);
  const w = dom.window;
  const calls = []; const fires = []; const toasts = [];
  const parent = {
    apiSend: async (url, method, body) => { calls.push({ url, method, body }); return answer(url, method, body); },
    Swal: { mixin: () => ({ fire(o) { toasts.push(o); } }), fire: async (o) => { fires.push(o); return { isConfirmed: confirm }; } },
    firmData: { emailFrom: [{ email: 'ops@firm.test', from_name: 'Ops' }], phoneLines: [{ phone_number: '2485550000', mms_capable: 0 }] },
  };
  Object.defineProperty(w, 'parent', { value: parent, configurable: true });
  w.Quill = function () { return { on() {}, root: { innerHTML: '' } }; };
  w.Quill.import = () => class { static create() { return {}; } static value() { return {}; } };
  w.Quill.register = () => {};
  const m = HTML.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
  const body = m[1].replace(/\(function waitForParent\(\)[\s\S]*$/, '');
  w.eval(`${body}
;phoneLines = P.firmData.phoneLines; emailAddresses = P.firmData.emailFrom;
window.__t = { loadComposeOptions, onChannelChange, onClassChange, campaignClass, campaignBrand, createCampaign, previewCampaign, duplicateCampaign, viewStats, sendMarketingTest,
  pick(list) { selectedContacts = list; } };`);
  return { w, calls, fires, toasts, $: (id) => w.document.getElementById(id) };
}
const pickClass = (b, v) => { b.w.document.querySelector(`input[name="c-class"][value="${v}"]`).checked = true; b.w.__t.onClassChange(); };
const hidden = (b) => b.$('class-brand').classList.contains('hidden');
const options = (url) => (url === '/api/campaigns/compose-options' ? OPTS : {});
async function sms(b, text = 'Hello') {
  await b.w.__t.loadComposeOptions();
  b.$('f-channel').value = 'sms';
  b.w.__t.onChannelChange();
  b.$('c-sender').value = '2485550000';
  b.$('c-sms-body').value = text;
  b.w.__t.pick([{ contact_id: 5 }]);
}

describe('U: the Send as box', () => {
  test('a firm with no active brand never sees the row', async () => {
    const b = boot((url) => (url === '/api/campaigns/compose-options' ? { ...OPTS, brands: [] } : {}));
    expect(hidden(b)).toBe(true);
    await b.w.__t.loadComposeOptions();
    b.w.__t.onChannelChange();
    expect(hidden(b)).toBe(true);
    expect(b.w.__t.campaignBrand()).toBeNull();
  });

  test('operational: the row shows, the firm first, a brand name as text; marketing keeps it and the brand (BR9)', async () => {
    const b = boot(options);
    await b.w.__t.loadComposeOptions();
    b.w.__t.onChannelChange();
    expect(hidden(b)).toBe(false);
    expect([...b.$('c-brand').options].map((o) => [o.value, o.textContent])).toEqual([['', 'The firm (no brand)'], [String(VMC), 'Mediation <Center>']]);
    expect(b.$('c-brand').querySelector('center')).toBeNull();
    expect(b.w.__t.campaignBrand()).toBeNull();
    b.$('c-brand').value = String(VMC);
    expect(b.w.__t.campaignBrand()).toBe(VMC);
    pickClass(b, 'marketing');
    expect(hidden(b)).toBe(false);
    expect(b.w.__t.campaignBrand()).toBe(VMC);
    pickClass(b, 'operational');
    expect(hidden(b)).toBe(false);
    expect(b.w.__t.campaignBrand()).toBe(VMC);
  });

  test('create: brand_id rides only when a brand is picked; the confirm names it, escaped', async () => {
    const b = boot(options);
    await sms(b);
    await b.w.__t.createCampaign();
    let post = b.calls.find((c) => c.url === '/api/campaigns' && c.method === 'POST');
    expect(post.body).toMatchObject({ type: 'sms', class: 'operational' });
    expect('brand_id' in post.body).toBe(false);
    expect(b.fires[0].html).not.toMatch(/, as /);

    const c = boot(options);
    await sms(c);
    c.$('c-brand').value = String(VMC);
    await c.w.__t.createCampaign();
    post = c.calls.find((x) => x.url === '/api/campaigns' && x.method === 'POST');
    expect(post.body.brand_id).toBe(VMC);
    expect(c.fires[0].html).toContain('(operational, as Mediation &lt;Center&gt;)');
  });

  test('a marketing create carries the brand that is picked, and none when the firm is (BR9)', async () => {
    const b = boot(options);
    await b.w.__t.loadComposeOptions();
    b.w.__t.onChannelChange();
    b.$('c-brand').value = String(VMC);
    pickClass(b, 'marketing');
    b.$('c-sender').value = 'news@vmc.test';   // BR14: the brand's own transport is the only one offered
    b.$('c-subject').value = 'S';
    b.$('html-editor').value = '<p>B</p>';
    b.w.__t.pick([{ contact_id: 5 }]);
    await b.w.__t.createCampaign();
    const post = b.calls.find((c) => c.url === '/api/campaigns' && c.method === 'POST');
    expect(post.body).toMatchObject({ class: 'marketing', topic_key: 'newsletter', brand_id: VMC });
    expect(b.fires[0].html).toContain('(marketing, as Mediation &lt;Center&gt;)');
    // The test send and the preview are composed as the same brand; the firm sends no brand_id.
    await b.w.__t.sendMarketingTest();
    expect(b.calls.find((c) => c.url === '/api/campaigns/test-send').body.brand_id).toBe(VMC);
    const f = boot(options);
    await f.w.__t.loadComposeOptions();
    f.w.__t.onChannelChange();
    pickClass(f, 'marketing');
    f.$('c-sender').value = 'news@news.test';
    f.$('c-subject').value = 'S';
    f.$('html-editor').value = '<p>B</p>';
    f.w.__t.pick([{ contact_id: 5 }]);
    await f.w.__t.sendMarketingTest();
    expect('brand_id' in f.calls.find((c) => c.url === '/api/campaigns/test-send').body).toBe(false);
    await f.w.__t.createCampaign();
    expect('brand_id' in f.calls.find((c) => c.url === '/api/campaigns' && c.method === 'POST').body).toBe(false);
  });

  test('preview sends the picked brand, null when none', async () => {
    const b = boot((url) => (url === '/api/campaigns/preview' ? { body: 'x', subject: null, unresolved: [] } : options(url)));
    await sms(b);
    await b.w.__t.previewCampaign();
    b.$('c-brand').value = String(VMC);
    await b.w.__t.previewCampaign();
    expect(b.calls.filter((c) => c.url === '/api/campaigns/preview').map((c) => c.body.brand_id)).toEqual([null, VMC]);
  });

  test('duplicate keeps the brand; a retired one falls back to the firm and says so', async () => {
    const camp = { campaign_id: 8, type: 'sms', class: 'operational', sender: '2485550000', body: 'Hi', brand_id: VMC, brand_name: 'Mediation <Center>' };
    const b = boot((url) => (url === '/api/campaigns/8' ? camp : url === '/api/campaigns/9' ? { ...camp, brand_id: 44, brand_name: 'Gone <Brand>' } : url === '/api/campaigns/10' ? { ...camp, brand_id: null, brand_name: null } : options(url)));
    await b.w.__t.loadComposeOptions();
    await b.w.__t.duplicateCampaign(8);
    expect(b.w.__t.campaignBrand()).toBe(VMC);
    expect(b.toasts.some((t) => /not an active brand/.test(t.title))).toBe(false);
    await b.w.__t.duplicateCampaign(9);
    expect(b.w.__t.campaignBrand()).toBeNull();
    expect(b.toasts.filter((t) => /not an active brand/.test(t.title)).map((t) => t.title)).toEqual(['Gone &lt;Brand&gt; is not an active brand — the copy is set to the firm']);
    b.$('c-brand').value = String(VMC);
    await b.w.__t.duplicateCampaign(10);
    expect(b.w.__t.campaignBrand()).toBeNull();
    expect(b.toasts.filter((t) => /not an active brand/.test(t.title))).toHaveLength(1);
  });

  test('duplicate before the compose options have loaded: an unbranded copy raises no notice', async () => {
    const b = boot((url) => (url === '/api/campaigns/10' ? { campaign_id: 10, type: 'sms', class: 'operational', sender: '2485550000', body: 'Hi', brand_id: null, brand_name: null } : options(url)));
    await b.w.__t.duplicateCampaign(10);
    expect(b.toasts.filter((t) => /not an active brand/.test(t.title))).toEqual([]);
    expect(b.w.__t.campaignBrand()).toBeNull();
  });

  test('the stats dialog names the brand, escaped — and says nothing for an unbranded campaign', async () => {
    const camp = { campaign_id: 8, type: 'sms', class: 'operational', sender: '2485550000', body: 'Hi', status: 'sent', results: { sent: 1, failed: 0, skipped: 0, pending: 0 } };
    const answer = (brand) => (url) => (url === '/api/campaigns/8' ? { ...camp, ...brand } : url === '/api/campaigns/8/results' ? { results: [] } : options(url));
    const b = boot(answer({ brand_id: VMC, brand_name: 'Mediation <Center>' }));
    await b.w.__t.viewStats(8);
    expect(JSON.stringify(b.fires)).toContain('<strong>Brand:</strong> Mediation &lt;Center&gt;');
    const f = boot(answer({ brand_id: null, brand_name: null }));
    await f.w.__t.viewStats(8);
    expect(JSON.stringify(f.fires)).not.toContain('Brand:');
  });
});
