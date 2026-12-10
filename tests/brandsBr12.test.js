/**
 * Brands BR12 — each portal shows its own cases (Fred, 2026-12-10).
 *
 *   lib/portalBrand.js caseScope(brandId)   the clause: no brand → the cases
 *                                           with no brand; a brand → its cases;
 *                                           anything else throws.
 *   routes/portal.cases.js, portal.docs.js  every route that reads a case hands
 *                                           its service the seam's brand id —
 *                                           null as shipped, the brand's on a
 *                                           brand's portal — and never a value
 *                                           of the request.
 *
 * What the clause DOES to a query is proven on the real engine in
 * tests/brandsBr12.mysql.test.js. Here: the clause's shape and refusals, and
 * the wiring, over real HTTP on the real routers (the services and
 * requireAuth mocked, as in tests/portalDocsRoutes.test.js).
 */
'use strict';

jest.mock('../services/portalCaseService', () => ({ listCases: jest.fn(), getCaseView: jest.fn() }));
jest.mock('../services/portalDocsService', () => ({
  listDocs: jest.fn(), createUploadLink: jest.fn(), recordLanded: jest.fn(), completeUpload: jest.fn(), sendUploadNotifications: jest.fn(),
}));
jest.mock('../lib/auth.requireAuth', () => jest.fn(() => (req, res, next) => { req.auth = { type: 'portal', contactId: 4242 }; next(); }));

const express = require('express');
const portalBrand = require('../lib/portalBrand');
const portalCases = require('../services/portalCaseService');
const portalDocs = require('../services/portalDocsService');

describe('caseScope', () => {
  test('no brand: the cases with no brand', () => {
    for (const none of [null, undefined]) expect(portalBrand.caseScope(none)).toEqual({ sql: ' AND c.brand_id IS NULL', params: [] });
  });

  test('a brand: that brand\'s cases, the id bound, never written into the text', () => {
    expect(portalBrand.caseScope(3)).toEqual({ sql: ' AND c.brand_id = ?', params: [3] });
    expect(portalBrand.caseScope(2147483647).sql).toBe(' AND c.brand_id = ?');
  });

  test('anything else throws — a Promise, a string from a request, zero — and is never read as "the firm"', () => {
    for (const bad of ['3', '3 OR 1=1', 0, -1, 1.5, NaN, true, {}, [3], Promise.resolve(3), '']) {
      expect(() => portalBrand.caseScope(bad)).toThrow(/a brand id is null or a positive integer/);
    }
  });
});

describe('the portal routes hand every case read the seam\'s brand', () => {
  const DB = { marker: 'pool' };
  let server, base;
  beforeAll((done) => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.db = DB; next(); });
    app.use(require('../routes/portal.cases'));
    app.use(require('../routes/portal.docs'));
    server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
  });
  afterAll((done) => { server.closeAllConnections?.(); server.close(() => done()); });
  beforeEach(() => {
    jest.clearAllMocks();
    jest.restoreAllMocks();
    portalCases.listCases.mockResolvedValue([]);
    portalCases.getCaseView.mockResolvedValue(null);
    for (const f of ['listDocs', 'createUploadLink', 'recordLanded', 'completeUpload']) portalDocs[f].mockResolvedValue(null);
  });

  let ipN = 0;
  // a request that carries a brand everywhere a request can: none of it may be used
  const call = (method, path, body) => fetch(`${base}${path}?brand_id=9&brandId=9`, {
    method,
    headers: { 'content-type': 'application/json', 'x-forwarded-for': `10.12.0.${++ipN}`, 'x-brand-id': '9' },
    body: method === 'GET' ? undefined : JSON.stringify({ brand_id: 9, brandId: 9, ...body }),
  });
  const READS = [
    ['GET', '/api/portal/cases', undefined, () => portalCases.listCases, 2],
    ['GET', '/api/portal/cases/AB12', undefined, () => portalCases.getCaseView, 3],
    ['GET', '/api/portal/cases/AB12/docs', undefined, () => portalDocs.listDocs, 3],
    ['POST', '/api/portal/cases/AB12/docs/upload-link', { item_id: 1, filename: 'a.pdf', size: 10, content_type: 'application/pdf' }, () => portalDocs.createUploadLink, 4],
    ['POST', '/api/portal/cases/AB12/docs/upload-landed', { batch: 'k', file: {} }, () => portalDocs.recordLanded, 4],
    ['POST', '/api/portal/cases/AB12/docs/upload-complete', { files: [] }, () => portalDocs.completeUpload, 4],
  ];

  test.each(READS)('%s %s — as shipped (the seam says the firm): null, last', async (method, path, body, fn, at) => {
    await call(method, path, body);
    const calls = fn().mock.calls;
    expect(calls.length).toBe(1);
    expect(calls[0].length).toBe(at + 1);
    expect(calls[0][at]).toBeNull();
    expect([calls[0][0], calls[0][1]]).toEqual([DB, 4242]);
  });

  test.each(READS)('%s %s — on a brand\'s portal: the brand\'s id, whatever the request carries', async (method, path, body, fn, at) => {
    const seam = jest.spyOn(portalBrand, 'brandIdOf').mockReturnValue(3);
    await call(method, path, body);
    const calls = fn().mock.calls;
    expect(calls.length).toBe(1);
    expect(calls[0][at]).toBe(3);
    expect(seam).toHaveBeenCalledTimes(1);
    expect(seam.mock.calls[0][0].auth).toEqual({ type: 'portal', contactId: 4242 });   // it was handed the request
  });

  // Every route in routes/portal.*.js. A new one lands in READS (it reads a
  // case: it takes the clause and the seam's id) or here (it reads none).
  const CASELESS = [
    'POST /api/portal/request-pin', 'POST /api/portal/verify-pin', 'POST /api/portal/logout', 'GET /api/portal/me',
    'GET /api/portal/branding', 'GET /api/portal/home',
    'GET /api/portal/callback', 'POST /api/portal/callback', 'POST /api/portal/callback/cancel',
  ];

  test('the inventory is whole: every route of every routes/portal.*.js is a case read in READS or named caseless', () => {
    const dir = require('path').join(__dirname, '..', 'routes');
    const files = require('fs').readdirSync(dir).filter((f) => /^portal\..*\.js$/.test(f));
    expect(files.length).toBeGreaterThanOrEqual(6);
    const paths = [];
    for (const f of files) {
      for (const l of require(require('path').join(dir, f)).stack) if (l.route) for (const m of Object.keys(l.route.methods)) paths.push(`${m.toUpperCase()} ${l.route.path}`);
    }
    const reads = READS.map(([m, p]) => `${m} ${p.replace('AB12', ':caseId')}`);
    expect(paths.sort()).toEqual([...reads, ...CASELESS].sort());
    // and no caseless route names a case in its address
    expect(CASELESS.filter((r) => /case/i.test(r))).toEqual([]);
  });
});
