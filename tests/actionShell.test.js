// tests/actionShell.test.js
//
/**
 * The /c/ and /d/ action pages name the firm — or the brand whose address the
 * link is on — where they used to say "YisraCase" (lib/actionShell.js).
 *
 *   1. applyName: the first head marker and the LAST foot marker of an HTML
 *      document; escaped; JSON, a non-document and an empty name untouched.
 *   2. The real routes (routes/ctaActions.js, routes/decisionActions.js) on a
 *      db with no link rows — the "Link Not Valid" page, which is the whole
 *      shell: the firm's name on the firm's and the app's host, the brand's on
 *      the brand's, the product's when no name can be read; and nothing else
 *      of the page differs. JSON answers are untouched.
 *
 * brandService and lib/pageBrand are real; the firm's name comes from
 * complianceFooter.firmValues (spied — the settings cache is not under test).
 *
 * Run:  npx jest tests/actionShell.test.js
 */
'use strict';

jest.mock('../lib/alerting', () => ({ alert: jest.fn(async () => {}) }));

const express = require('express');
const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');
const brandService = require('../services/brandService');
const complianceFooter = require('../lib/complianceFooter');
const { applyName, shellName, ownerName } = require('../lib/actionShell');

const M = { head: 'uppercase">YisraCase — Action</span>', foot: '  YisraCase action link.\n' };
const DOC = (body) => `<!DOCTYPE html>\n<span style="text-transform:uppercase">YisraCase — Action</span>\n${body}\n  YisraCase action link.\n</html>`;

describe('applyName', () => {
  test('the head and the foot take the name, escaped; the body is not searched for the word', () => {
    const out = applyName(DOC('<p>YisraCase is the product</p>'), 'A & <B>', M);
    expect(out).toBe('<!DOCTYPE html>\n<span style="text-transform:uppercase">A &amp; &lt;B&gt; — Action</span>\n<p>YisraCase is the product</p>\n  A &amp; &lt;B&gt; action link.\n</html>');
  });
  test('a body that repeats a marker: the FIRST head and the LAST foot are the shell\'s', () => {
    const body = 'x uppercase">YisraCase — Action</span> y   YisraCase action link.\n z';
    const out = applyName(DOC(body), 'Firm', M);
    expect(out).toBe(DOC(body).replace('YisraCase — Action', 'Firm — Action').replace(/YisraCase action link\.\n<\/html>$/, 'Firm action link.\n</html>'));
    expect(out.split('YisraCase').length).toBe(3);                       // the body's two stay
  });
  test('a name holding $-patterns is text', () => {
    expect(applyName(DOC(''), '$& $1 $$', M)).toContain('>$&amp; $1 $$ — Action<');
  });
  test('untouched: no name, JSON, a buffer, a page that is not a document, a document without the markers', () => {
    expect(applyName(DOC(''), '', M)).toBe(DOC(''));
    expect(applyName('{"a":"YisraCase — Action"}', 'Firm', M)).toBe('{"a":"YisraCase — Action"}');
    const buf = Buffer.from(DOC(''));
    expect(applyName(buf, 'Firm', M)).toBe(buf);
    expect(applyName(DOC('').slice(1), 'Firm', M)).toBe(DOC('').slice(1));
    expect(applyName('<!DOCTYPE html><p>hi</p>', 'Firm', M)).toBe('<!DOCTYPE html><p>hi</p>');
  });
  test('a marker must hold the product name exactly once', () => {
    expect(() => shellName({ head: 'Action', foot: M.foot })).toThrow(/exactly once/);
    expect(() => shellName({ head: M.head, foot: 'YisraCase YisraCase' })).toThrow(/exactly once/);
  });
});

// ─── the routes ─────────────────────────────────────────────────────────────
const STATE = { brand: null, failBrand: false, firm: 'Test Firm & Sons' };
const db = {
  query: jest.fn(async (sql, params) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT \* FROM brands WHERE id = \? LIMIT 1$/.test(s)) {
      if (STATE.failBrand) throw new Error('brands unreadable');
      return [STATE.brand && Number(params[0]) === STATE.brand.id ? [{ ...STATE.brand }] : []];
    }
    return [[]];
  }),
};
const CTOKEN = 'Abcdefghij0123456789AB';
const DTOKEN = 'Dcdefghij0123456789ABC';

let server; let base; let firmSpy;
beforeAll((done) => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  firmSpy = jest.spyOn(complianceFooter, 'firmValues').mockImplementation(() => ({ name: STATE.firm }));
  seedPublicHosts([
    { id: 1, hostname: '4lsg.com', is_primary: 1, redirect_to_primary: 0, brand_id: null },
    { id: 2, hostname: 'go.brand.test', is_primary: 1, redirect_to_primary: 0, brand_id: 7 },
  ]);
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.use((req, res, next) => { req.db = db; next(); });
  app.use(require('../routes/ctaActions'));
  app.use(require('../routes/decisionActions'));
  app.get('/after', (req, res) => res.send('<!DOCTYPE html>uppercase">YisraCase — Action</span>'));
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => { firmSpy.mockRestore(); resetPublicHosts(); if (server.closeAllConnections) server.closeAllConnections(); server.close(done); });
beforeEach(() => {
  STATE.brand = { id: 7, slug: 'b', name: 'Mediation <Brand>', active: 1 }; STATE.failBrand = false; STATE.firm = 'Test Firm & Sons';
  brandService.invalidate();
});

let ip = 0;
const on = async (host, p, accept) => {
  const res = await fetch(base + p, { headers: { 'x-original-host': host, 'x-forwarded-for': `10.8.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`, ...(accept ? { accept } : {}) } });
  return { status: res.status, type: res.headers.get('content-type'), text: await res.text() };
};
const PAGES = [
  ['/c/', `/c/${CTOKEN}`, 'Action', 'action link.'],
  ['/d/', `/d/${DTOKEN}`, 'Decision', 'workflow decision page.'],
];

describe.each(PAGES)('%s — whose name the shell carries', (_n, path, word, footWord) => {
  const head = (name) => `text-transform:uppercase">${name} — ${word}</span>`;
  const foot = (name) => `            ${name} ${footWord}\n`;

  test('the firm\'s name on the firm\'s host, the app host and an unknown host', async () => {
    for (const host of ['4lsg.com', 'app.4lsg.com', 'nobody.example']) {
      const r = await on(host, path);
      expect([host, r.text.includes(head('Test Firm &amp; Sons')), r.text.includes(foot('Test Firm &amp; Sons')), r.text.includes('YisraCase')]).toEqual([host, true, true, false]);
      expect(r.text).toContain('Link Not Valid');
    }
  });

  test('the brand\'s name on the brand\'s host — escaped, and not the firm\'s', async () => {
    const r = await on('go.brand.test', path);
    expect([r.text.includes(head('Mediation &lt;Brand&gt;')), r.text.includes(foot('Mediation &lt;Brand&gt;'))]).toEqual([true, true]);
    expect(r.text).not.toMatch(/Test Firm|YisraCase|<Brand>/);
  });

  test('no name to read: the page is the one it always was, to the byte', async () => {
    STATE.firm = null;
    const plain = await on('4lsg.com', path);
    expect([plain.text.includes(head('YisraCase')), plain.text.includes(foot('YisraCase'))]).toEqual([true, true]);
    STATE.firm = 'Test Firm & Sons';
    const named = await on('4lsg.com', path);
    expect(named.text.split('Test Firm &amp; Sons').join('YisraCase')).toBe(plain.text);     // the name is the only difference
    expect(named.status).toBe(plain.status);
    firmSpy.mockImplementationOnce(() => { throw new Error('settings down'); });
    expect((await on('4lsg.com', path)).text).toBe(plain.text);
  });

  test('a brand that cannot be read, or whose row is gone: the firm\'s name; a brand with no name: the product\'s', async () => {
    STATE.failBrand = true; brandService.invalidate();
    expect((await on('go.brand.test', path)).text).toContain(head('Test Firm &amp; Sons'));
    STATE.failBrand = false; STATE.brand = null; brandService.invalidate();
    expect((await on('go.brand.test', path)).text).toContain(head('Test Firm &amp; Sons'));
    STATE.brand = { id: 7, slug: 'b', name: '  ', active: 1 }; brandService.invalidate();
    const r = await on('go.brand.test', path);
    expect(r.text).toContain(head('YisraCase'));
    expect(r.text).not.toContain('Test Firm');
  });
});

describe('what the middleware leaves alone', () => {
  test('a JSON answer from /c/ is JSON, untouched', async () => {
    const r = await on('4lsg.com', `/c/${CTOKEN}`, 'application/json');
    expect(r.type).toMatch(/application\/json/);
    expect(() => JSON.parse(r.text)).not.toThrow();
    expect(r.text).not.toContain('Test Firm');
  });
  test('a route mounted after the two routers is not rewritten', async () => {
    expect((await on('4lsg.com', '/after')).text).toBe('<!DOCTYPE html>uppercase">YisraCase — Action</span>');
  });
  test('the wrapper hands res.send every argument it was given', async () => {
    const calls = [];
    const res = { send: (...a) => { calls.push(a); return res; } };
    await new Promise((next) => shellName(M)({ headers: {}, get: () => undefined }, res, next));
    res.send(DOC(''), 'second');
    expect(calls).toEqual([[DOC('').split('YisraCase').join('Test Firm &amp; Sons'), 'second']]);
  });
  test('ownerName never throws', async () => {
    expect(await ownerName(undefined)).toBe('');
    expect(await ownerName({ headers: {}, get: () => undefined })).toBe('Test Firm & Sons');
  });
});
