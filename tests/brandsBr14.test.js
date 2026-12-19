// tests/brandsBr14.test.js
//
/**
 * Brands BR14 — a brand's own marketing transport and Reply-To.
 *
 *   S  campaignService.assertTransportFor and marketingReplyToFor over a
 *      scripted db: a marketing transport belongs to ONE sender (the firm's
 *      are the bulk rows no brand claims; a brand's is brands.marketing_sender);
 *      a brand's Reply-To is its marketing reply address, else its email, else
 *      none — never the firm's.
 *   G  where the rule is asked (source): create, test send, first send, and the
 *      promotional send's owner read — and no send path reads the firm's
 *      Reply-To except through marketingReplyToFor.
 *   U  public/campaign.html: a marketing campaign is offered only the
 *      transports of the sender picked under Send as.
 *
 * The SQL (the owner lookup, the firm's-default predicate, the column shapes)
 * and the sends themselves are proven on the real engine:
 * tests/campaignC2.mysql.test.js block P, tests/campaignC7.mysql.test.js block
 * B, tests/brandsBr14a.mysql.test.js. The brand admin fields:
 * tests/configBrandsTab.test.js.
 * Run: npx jest tests/brandsBr14.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');
const { primeFirm, resetFirm } = require('./helpers/brandsBr2World');
const brandService = require('../services/brandService');
const campaignService = require('../services/campaignService');

const ROOT = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(ROOT, 'services/campaignService.js'), 'utf8');
const HTML = fs.readFileSync(path.join(ROOT, 'public/campaign.html'), 'utf8');

const VMC = 3; const BARE = 4;
const BRANDS = {
  [VMC]: { id: VMC, name: 'Mediation Brand', active: 1, email: 'hello@brand.test', marketing_sender: 'news@brand.test', marketing_reply_to: 'replies@brand.test' },
  [BARE]: { id: BARE, name: 'Bare Brand', active: 1, email: null, marketing_sender: null, marketing_reply_to: null },
};

/** brands by id and by the transport they claim — the two reads the rule makes. */
function makeDb(brands = BRANDS) {
  const sqls = [];
  const query = async (raw, p = []) => {
    const sql = raw.replace(/\s+/g, ' ').trim();
    sqls.push(sql);
    if (/^SELECT id, name, active FROM brands WHERE marketing_sender = \? ORDER BY id LIMIT 1$/.test(sql)) {
      const hit = Object.values(brands).filter((b) => b.marketing_sender === p[0]).sort((a, b) => a.id - b.id)[0];
      return [hit ? [{ id: hit.id, name: hit.name, active: hit.active }] : []];
    }
    if (/^SELECT \* FROM brands WHERE id = \? LIMIT 1$/.test(sql)) return [brands[p[0]] ? [{ ...brands[p[0]] }] : []];
    throw new Error(`unscripted: ${sql}`);
  };
  return { query, sqls };
}

beforeEach(async () => { brandService.invalidate(); await primeFirm(); });
afterEach(() => { brandService.invalidate(); resetFirm(); });

describe('S: a marketing transport belongs to one sender', () => {
  const refusal = async (p) => { try { await p; return null; } catch (e) { return { status: e.status, code: e.code, message: e.message, ok: e instanceof campaignService.CampaignError }; } };

  test('the firm: its own transport passes; a brand\'s is refused, naming the brand', async () => {
    const db = makeDb();
    expect(await refusal(campaignService.assertTransportFor(db, null, 'news@news.test'))).toBeNull();
    expect(await refusal(campaignService.assertTransportFor(db, null, 'News@Brand.test'))).toEqual({ status: 400, code: 'sender_brand_mismatch', ok: true,
      message: "News@Brand.test is Mediation Brand's marketing transport — a send as the firm cannot use it. Choose Mediation Brand under Send as, or one of the firm's transports." });
  });

  test('a brand: only its own transport passes; another, or none of its own, is refused', async () => {
    const db = makeDb();
    expect(await refusal(campaignService.assertTransportFor(db, VMC, 'NEWS@brand.test'))).toBeNull();
    expect(await refusal(campaignService.assertTransportFor(db, VMC, 'news@news.test'))).toEqual({ status: 400, code: 'sender_brand_mismatch', ok: true,
      message: 'A marketing send as Mediation Brand goes out from news@brand.test, not news@news.test.' });
    expect(await refusal(campaignService.assertTransportFor(db, BARE, 'news@news.test'))).toEqual({ status: 400, code: 'brand_no_transport', ok: true,
      message: "Bare Brand has no marketing transport — set its Marketing sender on the brand first. A brand's marketing email is never sent from the firm's transport." });
    expect(await refusal(campaignService.assertTransportFor(db, BARE, 'news@brand.test'))).toMatchObject({ code: 'brand_no_transport' });
    expect(await refusal(campaignService.assertTransportFor(db, 99, 'news@news.test'))).toMatchObject({ code: 'brand_no_transport', message: expect.stringMatching(/^Brand 99 has no marketing transport/) });
  });

  test('the brand row is read fresh at the gate, not from the 60 s cache', async () => {
    const brands = JSON.parse(JSON.stringify(BRANDS));
    const db = makeDb(brands);
    await brandService.getCached(db, VMC);                      // the cache now holds the claim
    brands[VMC].marketing_sender = null;                        // another instance cleared it
    expect(await refusal(campaignService.assertTransportFor(db, VMC, 'news@brand.test'))).toMatchObject({ code: 'brand_no_transport' });
  });

  test('two brands on one address: the transport is the first claimant\'s only', async () => {
    const db = makeDb({ ...BRANDS, 5: { id: 5, name: 'Late Brand', active: 1, marketing_sender: 'news@brand.test' } });
    expect(await refusal(campaignService.assertTransportFor(db, VMC, 'news@brand.test'))).toBeNull();
    expect(await refusal(campaignService.assertTransportFor(db, 5, 'news@brand.test'))).toEqual({ status: 400, code: 'sender_brand_mismatch', ok: true,
      message: 'news@brand.test is Mediation Brand\'s marketing transport — Late Brand cannot send from it.' });
  });

  test('Reply-To: the firm\'s setting for the firm with no query; a brand\'s reply address, else its email, else none', async () => {
    const db = makeDb({ ...BRANDS, 5: { id: 5, name: 'Mail Only', email: 'hello@five.test', marketing_reply_to: '  ' } });
    expect(await campaignService.marketingReplyToFor(db, null)).toBe('office@firm.example');   // helpers/brandsBr2World's firm_email
    expect(db.sqls).toEqual([]);
    expect(await campaignService.marketingReplyToFor(db, VMC, { fresh: true })).toBe('replies@brand.test');
    expect(await campaignService.marketingReplyToFor(db, 5, { fresh: true })).toBe('hello@five.test');
    expect(await campaignService.marketingReplyToFor(db, BARE, { fresh: true })).toBeNull();
    expect(await campaignService.marketingReplyToFor(db, 99, { fresh: true })).toBeNull();   // an unknown brand is not the firm
  });

  test('Reply-To: fresh reads the row; without it the cached row answers', async () => {
    const brands = JSON.parse(JSON.stringify(BRANDS));
    const db = makeDb(brands);
    expect(await campaignService.marketingReplyToFor(db, VMC)).toBe('replies@brand.test');
    brands[VMC].marketing_reply_to = 'new@brand.test';
    expect(await campaignService.marketingReplyToFor(db, VMC)).toBe('replies@brand.test');
    expect(await campaignService.marketingReplyToFor(db, VMC, { fresh: true })).toBe('new@brand.test');
  });
});

describe('G: where the rule is asked', () => {
  const fn = (name) => {
    const i = SRC.indexOf(`async function ${name}(`);
    expect(i).toBeGreaterThan(-1);
    const j = SRC.indexOf('\nasync function ', i + 1);
    const k = SRC.indexOf('\nfunction ', i + 1);
    const ends = [j, k].filter((n) => n > -1);
    return SRC.slice(i, ends.length ? Math.min(...ends) : SRC.length);
  };

  test('create, the test send and the first send each ask it; the promotional send reads the owner', () => {
    expect(fn('createCampaign')).toMatch(/if \(bulkSender\) await assertTransportFor\(db, brandIdValue, sender\);/);
    expect(fn('testSendMarketing')).toMatch(/await assertTransportFor\(db, testBrand, sender\);/);
    expect(fn('ensureSendSnapshot')).toMatch(/await assertTransportFor\(db, snapBrand, campaign\.sender\);/);
    const promo = fn('sendPromotional');
    expect(promo).toMatch(/marketingTransportOwner\(db, row\.email\)/);
    expect(promo).toMatch(/NOT EXISTS \(SELECT 1 FROM brands b WHERE b\.marketing_sender = e\.email\)/);
    expect(fn('executeSend')).toMatch(/if \(bulkRow && !marketing\) \{[\s\S]{0,400}await assertTransportFor\(db, campaign\.brand_id == null \? null : campaign\.brand_id, campaign\.sender\);/);
    expect((SRC.match(/assertTransportFor\(/g) || []).length).toBe(5);   // the definition + four gates
  });

  test('no send path takes the firm\'s Reply-To directly', () => {
    const calls = SRC.split('\n').filter((l) => /marketingReplyTo\(\)/.test(l) && !/^\s*\*|^\s*\/\//.test(l));
    expect(calls.map((l) => l.trim())).toEqual(['function marketingReplyTo() {', 'if (brandId == null) return marketingReplyTo();']);
    for (const name of ['testSendMarketing', 'ensureSendSnapshot', 'sendPromotional']) expect(fn(name)).toMatch(/marketingReplyToFor\(db, /);
  });
});

describe('M: the migration script (source — the engine twin is tests/brandsBr14a.mysql.test.js)', () => {
  const SCRIPT = fs.readFileSync(path.join(ROOT, 'scripts/brandsBr14MarketingSender.js'), 'utf8');
  test('a short lock wait first, and each ALTER INSTANT so a refused plan fails instead of rebuilding the table', () => {
    expect(SCRIPT).toMatch(/await conn\.query\('SET SESSION lock_wait_timeout = 5'\);/);
    expect(SCRIPT).toMatch(/await conn\.query\(`ALTER TABLE \\`brands\\` \$\{COLUMNS\[n\]\}, ALGORITHM=INSTANT`\);/);
    expect((SCRIPT.match(/ALTER TABLE/g) || []).length).toBe(1);
    const { COLUMNS } = require('../scripts/brandsBr14MarketingSender');
    expect(Object.keys(COLUMNS)).toEqual(['marketing_sender', 'marketing_reply_to']);
    for (const sql of Object.values(COLUMNS)) expect(sql).toMatch(/^ADD COLUMN `marketing_(sender|reply_to)` varchar\(255\) DEFAULT NULL COMMENT '/);
  });
});

describe('U: the compose form offers a marketing campaign its own sender\'s transports', () => {
  const DOMS = [];
  afterAll(() => { for (const d of DOMS) d.window.close(); });
  const OPTS = { marketing_senders: [{ email: 'news@news.test', from_name: 'News', brand_id: null }, { email: 'news@brand.test', from_name: 'Mediation', brand_id: VMC }],
    topics: [{ topic_key: 'newsletter', label: 'Newsletter' }], operational_cap: 50, marketing_rate: 60, marketing_enabled: true, can_bulk: true,
    brands: [{ id: VMC, name: 'Mediation <Brand>' }, { id: BARE, name: 'Bare Brand' }] };

  async function boot(opts = OPTS, campaigns = {}) {
    const dom = new JSDOM(HTML, { url: 'https://app.4lsg.com/campaign.html', runScripts: 'outside-only' });
    DOMS.push(dom);
    const w = dom.window;
    const parent = {
      apiSend: async (url) => (url === '/api/campaigns/compose-options' ? opts : (campaigns[url] || {})),
      Swal: { mixin: () => ({ fire() {} }), fire: async () => ({ isConfirmed: true }) },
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
window.__t = { loadComposeOptions, onChannelChange, onClassChange, duplicateCampaign };`);
    await w.__t.loadComposeOptions();
    w.__t.onChannelChange();
    const $ = (id) => w.document.getElementById(id);
    return {
      w, $,
      klass(v) { w.document.querySelector(`input[name="c-class"][value="${v}"]`).checked = true; w.__t.onClassChange(); },
      // The control's own inline handler, run with an inline handler's scope
      // chain (element, then document, then window) — jsdom compiles no
      // attribute handler under runScripts 'outside-only', and a call to the
      // function by name would not see a document member shadowing it.
      sendAs(v) {
        $('c-brand').value = v == null ? '' : String(v);
        const code = $('c-brand').getAttribute('onchange');
        expect(code).toBe('onSendAsChange()');
        w.eval(`(function () { with (document) { with (this) { ${code} } } }).call(document.getElementById('c-brand'))`);
      },
      senders: () => [...$('c-sender').options].map((o) => [o.value, o.textContent]),
    };
  }

  test('the firm sees the firm\'s transport; a brand sees its own; back to the firm again', async () => {
    const b = await boot();
    b.klass('marketing');
    expect(b.senders()).toEqual([['news@news.test', 'News (news@news.test)']]);
    b.sendAs(VMC);                                              // the rendered control's own change handler
    expect(b.senders()).toEqual([['news@brand.test', 'Mediation (news@brand.test)']]);
    expect(b.$('c-sender').value).toBe('news@brand.test');
    b.sendAs(null);
    expect(b.senders()).toEqual([['news@news.test', 'News (news@news.test)']]);
  });

  test('a brand with no transport: one empty option that says so, the name as text', async () => {
    const b = await boot();
    b.klass('marketing');
    b.sendAs(BARE);
    expect(b.senders()).toEqual([['', 'Bare Brand has no marketing sender']]);
    b.sendAs(VMC);
    b.$('c-brand').options[1].textContent = 'x';                // the list is built from composeOpts, not the option text
    const c = await boot({ ...OPTS, marketing_senders: [OPTS.marketing_senders[0]] });
    c.klass('marketing');
    c.sendAs(VMC);
    expect(c.senders()).toEqual([['', 'Mediation <Brand> has no marketing sender']]);
    expect(c.$('c-sender').innerHTML).toContain('Mediation &lt;Brand&gt; has no marketing sender');
  });

  test('the firm with every transport claimed says so too', async () => {
    const b = await boot({ ...OPTS, marketing_senders: [OPTS.marketing_senders[1]] });
    b.klass('marketing');
    expect(b.senders()).toEqual([['', 'The firm has no marketing sender']]);
  });

  test('an operational campaign\'s senders do not follow the brand', async () => {
    const b = await boot();
    b.klass('operational');
    const before = b.senders();
    expect(before).toEqual([['ops@firm.test', 'Ops (ops@firm.test)']]);
    b.sendAs(VMC);
    expect(b.senders()).toEqual(before);
  });

  test('duplicate: the copy of a brand\'s marketing campaign lands on the brand and its own sender', async () => {
    const b = await boot(OPTS, { '/api/campaigns/77': { campaign_id: 77, type: 'email', class: 'marketing', topic_key: 'newsletter', brand_id: VMC,
      brand_name: 'Mediation <Brand>', sender: 'news@brand.test', subject: 'S', body: '<p>B</p>' } });
    await b.w.__t.duplicateCampaign(77);
    expect([b.$('c-brand').value, b.$('c-sender').value]).toEqual([String(VMC), 'news@brand.test']);
    expect(b.senders()).toEqual([['news@brand.test', 'Mediation (news@brand.test)']]);
  });

  test('a transport with no brand_id key (an older answer) is the firm\'s', async () => {
    const b = await boot({ ...OPTS, marketing_senders: [{ email: 'news@news.test', from_name: 'News' }] });
    b.klass('marketing');
    expect(b.senders()).toEqual([['news@news.test', 'News (news@news.test)']]);
  });
});
