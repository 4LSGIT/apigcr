// tests/sendingDocsEmail.test.js
//
/**
 * POST /api/compose-docs-message — whose address and whose link the
 * document-request message carries (lib/docsEmail.js).
 *
 *   The firm (no case, a firm case, anything that cannot be read): the
 *   `firm_docs_email` setting as typed, else `firm_email`, else the address
 *   the code always printed; the link on app_url. With nothing set, the three
 *   bodies are the BYTES the route produced before the setting existed
 *   (written out below from the old template).
 *   A brand's case: the brand's docs_email, else its email, else no address
 *   at all (and a warning when the message was only an address); the link on
 *   the brand's own primary public host, else app_url.
 *
 * The real route, lib/docsEmail, firmConfig, brandService and publicHosts;
 * auth stood in; the two dbs scripted (settings rows; cases + brands rows).
 *
 * Run:  npx jest tests/sendingDocsEmail.test.js
 */
'use strict';

jest.mock('../lib/auth.jwtOrApiKey', () => (req, _res, next) => next());

const express = require('express');
const firmConfig = require('../lib/firmConfig');
const brandService = require('../services/brandService');
const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');

const STATE = { settings: {}, cases: {}, brand: null, failCases: false, failBrand: false };
const settingsDb = { query: async () => [Object.entries(STATE.settings).map(([key, value]) => ({ key, value }))] };
const db = {
  query: jest.fn(async (sql, params) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (s === 'SELECT brand_id FROM cases WHERE case_id = ? LIMIT 1') {
      if (STATE.failCases) throw new Error('cases unreadable');
      return [params[0] in STATE.cases ? [{ brand_id: STATE.cases[params[0]] }] : []];
    }
    if (/^SELECT \* FROM brands WHERE id = \? LIMIT 1$/.test(s)) {
      if (STATE.failBrand) throw new Error('brands unreadable');
      return [STATE.brand && Number(params[0]) === STATE.brand.id ? [{ ...STATE.brand }] : []];
    }
    throw new Error('unexpected query: ' + s);
  }),
};
const BRAND = { id: 7, slug: 'vmc', name: 'VMC', active: 1, email: 'office@brand.test', docs_email: 'docs@brand.test', public_url: 'https://elsewhere.example' };

let server; let base;
const post = async (body) => {
  const res = await fetch(base + '/api/compose-docs-message', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return res.json();
};
const setSettings = async (settings) => {
  STATE.settings = settings;
  firmConfig._test({ db: settingsDb, resetCache: true });
  await firmConfig.prime();
};

beforeAll((done) => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  delete process.env.APP_URL; delete process.env.FIRM_EMAIL;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(require('../routes/api.sending'));
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => { resetPublicHosts(); firmConfig._test({ db: null, resetCache: true }); server.close(done); });
beforeEach(async () => {
  STATE.cases = { FIRMCASE: null, BRANDCAS: 7 }; STATE.brand = { ...BRAND }; STATE.failCases = false; STATE.failBrand = false;
  brandService.invalidate(); db.query.mockClear();
  seedPublicHosts([
    { id: 1, hostname: '4lsg.com', is_primary: 1, redirect_to_primary: 0, brand_id: null },
    { id: 2, hostname: 'go.brand.test', is_primary: 1, redirect_to_primary: 0, brand_id: 7 },
  ]);
  await setSettings({});
});

const DOCS = ['Driver license'];
const LIST = '• Driver license';
const HTML_HEAD = '<h3>Homework Assignment</h3>\n<p>We need the following documents:</p>\n<ul>\n  <li>Driver license</li>\n</ul>\n';

describe('the firm\'s message', () => {
  test('nothing set: the bytes the route produced before the setting existed — portal with a case, portal without, pdf, neither', async () => {
    const link = 'https://app.4lsg.com/docReq?case=FIRMCASE';
    const tail = (at) => `\n\nPlease send the requested documents to DOCS@4LSG.COM or use our secure document upload portal at ${at} . Thanks!`;
    expect(await post({ docs: DOCS, send_docs_to: 'portal', case_id: 'FIRMCASE' })).toEqual({
      status: 'success', checklist_items: DOCS, warnings: [],
      sms: `HOMEWORK ASSIGNMENT\nWe need the following documents:\n\n${LIST}${tail(link)}`,
      email_text: `Homework Assignment\n\nWe need the following documents:\n\n${LIST}${tail(link)}`,
      email_html: `${HTML_HEAD}<p><strong>Please send the requested documents to DOCS@4LSG.COM or use our <a href="${link}">secure document upload portal</a>. Thanks!</strong></p>`,
    });
    expect(await post({ docs: DOCS, send_docs_to: 'portal' })).toEqual({
      status: 'success', checklist_items: DOCS, warnings: [],
      sms: `HOMEWORK ASSIGNMENT\nWe need the following documents:\n\n${LIST}${tail('app.4lsg.com/docReq')}`,
      email_text: `Homework Assignment\n\nWe need the following documents:\n\n${LIST}${tail('app.4lsg.com/docReq')}`,
      email_html: `${HTML_HEAD}<p><strong>Please send the requested documents to DOCS@4LSG.COM or use our secure document upload portal. Thanks!</strong></p>`,
    });
    expect(await post({ docs: DOCS, send_docs_to: 'pdf', case_id: 'FIRMCASE' })).toEqual({
      status: 'success', checklist_items: DOCS, warnings: [],
      sms: `HOMEWORK ASSIGNMENT\nWe need the following documents:\n\n${LIST}\n\nPlease send the .PDF documents to DOCS@4LSG.COM.`,
      email_text: `Homework Assignment\n\nWe need the following documents:\n\n${LIST}\n\nPlease send the .PDF documents to DOCS@4LSG.COM.`,
      email_html: `${HTML_HEAD}<p><strong>Please send the .PDF documents to DOCS@4LSG.COM.</strong></p>`,
    });
    expect(await post({ docs: DOCS, case_id: 'FIRMCASE' })).toEqual({
      status: 'success', checklist_items: DOCS, warnings: [],
      sms: `HOMEWORK ASSIGNMENT\nWe need the following documents:\n\n${LIST}`,
      email_text: `Homework Assignment\n\nWe need the following documents:\n\n${LIST}`,
      email_html: HTML_HEAD,
    });
  });

  test('firm_docs_email is printed as typed, in all three bodies and both modes', async () => {
    await setSettings({ firm_docs_email: ' Papers@Firm.test ', firm_email: 'office@firm.test' });
    for (const mode of ['portal', 'pdf']) {
      const r = await post({ docs: DOCS, send_docs_to: mode, case_id: 'FIRMCASE' });
      for (const k of ['sms', 'email_text', 'email_html']) {
        expect([mode, k, r[k].includes(' to Papers@Firm.test')]).toEqual([mode, k, true]);
        expect([mode, k, /4LSG\.COM|office@firm/.test(r[k])]).toEqual([mode, k, false]);
      }
    }
  });

  test('blank firm_docs_email falls back to firm_email; both blank, to the address the code always printed', async () => {
    await setSettings({ firm_docs_email: '  ', firm_email: 'office@firm.test' });
    expect((await post({ docs: DOCS, send_docs_to: 'pdf' })).sms).toMatch(/to office@firm\.test\.$/);
    await setSettings({ firm_email: 'office@firm.test' });
    expect((await post({ docs: DOCS, send_docs_to: 'pdf' })).sms).toMatch(/to office@firm\.test\.$/);
    await setSettings({ firm_docs_email: '', firm_email: '' });
    expect((await post({ docs: DOCS, send_docs_to: 'pdf' })).sms).toMatch(/to DOCS@4LSG\.COM\.$/);
  });

  test('the address is escaped in the HTML body only', async () => {
    await setSettings({ firm_docs_email: 'a&b@firm.test' });
    const r = await post({ docs: DOCS, send_docs_to: 'pdf' });
    expect(r.email_html).toContain('to a&amp;b@firm.test.');
    expect(r.sms).toContain('to a&b@firm.test.');
  });

  test('a firm case, an unknown case, an unreadable case, a brand that is gone or unreadable: the firm\'s address on the app host', async () => {
    await setSettings({ firm_docs_email: 'papers@firm.test', app_url: 'https://app.firm.test/' });
    const UNREAD = [expect.stringMatching(/brand could not be read/)];
    const firms = async (id) => {
      const r = await post({ docs: DOCS, send_docs_to: 'portal', case_id: id });
      return [r.status, r.sms.includes(`to papers@firm.test or use our secure document upload portal at https://app.firm.test/docReq?case=${id} . Thanks!`), /brand\.test/.test(JSON.stringify(r)), r.warnings];
    };
    expect(await firms('FIRMCASE')).toEqual(['success', true, false, []]);
    expect(await firms('NOSUCHID')).toEqual(['success', true, false, []]);
    STATE.failCases = true;
    expect(await firms('BRANDCAS')).toEqual(['success', true, false, []]);
    // a brand the case names and nobody can read: still the firm's, and the sender is told
    STATE.failCases = false; STATE.failBrand = true;
    expect(await firms('BRANDCAS')).toEqual(['success', true, false, UNREAD]);
    STATE.failBrand = false; STATE.brand = null; brandService.invalidate();
    expect(await firms('BRANDCAS')).toEqual(['success', true, false, UNREAD]);
  });

  test('settings not loaded yet (a cold instance) with a firm email in the environment: the setting\'s address, not the environment\'s', async () => {
    process.env.FIRM_EMAIL = 'office@env.test';
    try {
      STATE.settings = { firm_docs_email: 'DOCS@4LSG.COM' };
      firmConfig._test({ db: settingsDb, resetCache: true });   // no prime: the cache is cold
      expect((await post({ docs: DOCS, send_docs_to: 'pdf' })).sms).toMatch(/to DOCS@4LSG\.COM\.$/);
      await setSettings({ firm_docs_email: '' });
      expect((await post({ docs: DOCS, send_docs_to: 'pdf' })).sms).toMatch(/to office@env\.test\.$/);
    } finally { delete process.env.FIRM_EMAIL; firmConfig._test({ resetCache: true }); }
  });

  test('the seeded setting beside a firm email and an app_url: the old bytes; app_url is read as it always was', async () => {
    await setSettings({ firm_docs_email: 'DOCS@4LSG.COM', firm_email: 'office@firm.test', app_url: 'https://app.4lsg.com/' });
    const tail = '\n\nPlease send the requested documents to DOCS@4LSG.COM or use our secure document upload portal at https://app.4lsg.com/docReq?case=FIRMCASE . Thanks!';
    expect((await post({ docs: DOCS, send_docs_to: 'portal', case_id: 'FIRMCASE' })).sms).toBe(`HOMEWORK ASSIGNMENT\nWe need the following documents:\n\n${LIST}${tail}`);
    await setSettings({ app_url: 'app.firm.test' });
    expect((await post({ docs: DOCS, send_docs_to: 'portal', case_id: 'FIRMCASE' })).sms).toContain('portal at app.firm.test/docReq?case=FIRMCASE . Thanks!');
  });

  test('a case id that is not a string: the link as it always was, no crash', async () => {
    for (const id of [123, ['FIRMCASE'], { a: 1 }]) {
      const r = await post({ docs: DOCS, send_docs_to: 'portal', case_id: id });
      expect([String(id), r.status, r.sms.includes(`https://app.4lsg.com/docReq?case=${id} . Thanks!`)]).toEqual([String(id), 'success', true]);
    }
  });

  test('no case: no query at all', async () => {
    await post({ docs: DOCS, send_docs_to: 'portal' });
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe('a brand\'s case', () => {
  const FIRM_SET = { firm_docs_email: 'papers@firm.test', firm_email: 'office@firm.test', app_url: 'https://app.firm.test' };
  const LINK = 'https://go.brand.test/docReq?case=BRANDCAS';

  test('the brand\'s documents email, and the link on the brand\'s own host — not its public_url, not the app\'s', async () => {
    await setSettings(FIRM_SET);
    const r = await post({ docs: DOCS, send_docs_to: 'portal', case_id: 'BRANDCAS' });
    const tail = `\n\nPlease send the requested documents to docs@brand.test or use our secure document upload portal at ${LINK} . Thanks!`;
    expect(r.sms).toBe(`HOMEWORK ASSIGNMENT\nWe need the following documents:\n\n${LIST}${tail}`);
    expect(r.email_text).toBe(`Homework Assignment\n\nWe need the following documents:\n\n${LIST}${tail}`);
    expect(r.email_html).toBe(`${HTML_HEAD}<p><strong>Please send the requested documents to docs@brand.test or use our <a href="${LINK}">secure document upload portal</a>. Thanks!</strong></p>`);
    expect(r.warnings).toEqual([]);
    expect(JSON.stringify(r)).not.toMatch(/firm\.test|4LSG|elsewhere\.example/i);
    expect((await post({ docs: DOCS, send_docs_to: 'pdf', case_id: 'BRANDCAS' })).sms).toMatch(/\n\nPlease send the \.PDF documents to docs@brand\.test\.$/);
  });

  test('no documents email: the brand\'s email', async () => {
    await setSettings(FIRM_SET);
    for (const blank of [null, '', '   ']) {
      STATE.brand = { ...BRAND, docs_email: blank }; brandService.invalidate();
      const r = await post({ docs: DOCS, send_docs_to: 'portal', case_id: 'BRANDCAS' });
      expect([blank, r.sms.includes(`to office@brand.test or use our secure document upload portal at ${LINK} . Thanks!`)]).toEqual([blank, true]);
      expect(JSON.stringify(r)).not.toMatch(/firm\.test/);
    }
  });

  test('neither: the link alone, never the firm\'s address; a pdf-only message names nothing and warns', async () => {
    await setSettings(FIRM_SET);
    STATE.brand = { ...BRAND, docs_email: null, email: null }; brandService.invalidate();
    const r = await post({ docs: DOCS, send_docs_to: 'portal', case_id: 'BRANDCAS' });
    const tail = `\n\nPlease use our secure document upload portal at ${LINK} to send the requested documents. Thanks!`;
    expect(r.sms).toBe(`HOMEWORK ASSIGNMENT\nWe need the following documents:\n\n${LIST}${tail}`);
    expect(r.email_text).toBe(`Homework Assignment\n\nWe need the following documents:\n\n${LIST}${tail}`);
    expect(r.email_html).toBe(`${HTML_HEAD}<p><strong>Please use our <a href="${LINK}">secure document upload portal</a> to send the requested documents. Thanks!</strong></p>`);
    expect(r.warnings).toEqual([]);
    const pdf = await post({ docs: DOCS, send_docs_to: 'pdf', case_id: 'BRANDCAS' });
    expect(pdf.sms).toBe(`HOMEWORK ASSIGNMENT\nWe need the following documents:\n\n${LIST}`);
    expect(pdf.email_html).toBe(HTML_HEAD);
    expect(pdf.warnings).toEqual([expect.stringMatching(/no documents email or email/)]);
    expect(JSON.stringify([r, pdf])).not.toMatch(/firm\.test|4LSG/i);
  });

  test('a brand with no host of its own: its address, the link on the app host', async () => {
    await setSettings(FIRM_SET);
    seedPublicHosts([{ id: 1, hostname: '4lsg.com', is_primary: 1, redirect_to_primary: 0, brand_id: null }]);
    const r = await post({ docs: DOCS, send_docs_to: 'portal', case_id: 'BRANDCAS' });
    expect(r.sms).toContain('to docs@brand.test or use our secure document upload portal at https://app.firm.test/docReq?case=BRANDCAS . Thanks!');
  });
});

test('a case id with a quote stays inside the link of the mail', async () => {
  const out = await post({ docs: ['X'], send_docs_to: 'portal', case_id: 'a" onclick="x&y' });
  expect(out.email_html).toContain('docReq?case=a&quot; onclick=&quot;x&amp;y">secure document upload portal</a>');
});
