// tests/docReqHostScope.test.js
//
/**
 * A brand's own host answers the document-request routes only for that
 * brand's cases (routes/api.checklists.js caseOnThisHost).
 *
 * The four real routes on a scripted db; lib/hostBrand and lib/publicHosts
 * real (hosts seeded), the upload services mocked at their I/O. Pinned: on a
 * brand's host a firm case and another brand's case get, on every route, what
 * a case id that does not exist gets there — same status, same body, same
 * queries — and nothing is done for them; the brand's own case works; the
 * app's and the firm's hosts answer for every case, as before; an unreadable
 * `cases` on a brand's host is the route's 500, not an answer.
 *
 * The db is scripted: `brand_id` arrives as a number or NULL, as mysql2 hands
 * an INT column (the same read is in docsPageBrand, tests/docReqBrand.test.js).
 *
 * Run:  npx jest tests/docReqHostScope.test.js
 */
'use strict';

jest.mock('../services/clientUploadCompletionService', () => ({ completeClientUpload: jest.fn() }));
jest.mock('../services/uploadTargetService', () => ({ issueClientUploadLink: jest.fn() }));
jest.mock('../services/clientUploadBatchService', () => ({
  ...jest.requireActual('../services/clientUploadBatchService'),
  landed: jest.fn(),
  finishByClient: jest.fn(),
}));

const express = require('express');
const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');
const brandService = require('../services/brandService');
const completion = require('../services/clientUploadCompletionService');
const uploadTarget = require('../services/uploadTargetService');
const batches = require('../services/clientUploadBatchService');

const KEY = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
const BRAND_HOST = 'go.brand.test';
const CASES = { BRANDCAS: 7, FIRMCASE: null, OTHERCAS: 9 };
const STATE = { failCase: false };

const db = {
  query: jest.fn(async (sql, params) => {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/^SELECT \* FROM brands WHERE id = \? LIMIT 1$/.test(s)) return [[{ id: Number(params[0]), name: 'B' + params[0], active: 1 }]];
    if (s === 'SELECT brand_id FROM cases WHERE case_id = ? LIMIT 1') {
      if (STATE.failCase) throw new Error('cases unreadable');
      return [params[0] in CASES ? [{ brand_id: CASES[params[0]] }] : []];
    }
    if (s === 'SELECT case_id FROM cases WHERE case_id = ?') return [params[0] in CASES ? [{ case_id: params[0] }] : []];
    if (/FROM contacts co JOIN case_relate/.test(s)) return [params[0] in CASES ? [{ contact_fname: 'Jane' }] : []];
    if (/FROM checkitems ci/.test(s)) return [[{ name: 'W2' }]];
    return [[]];
  }),
};
const sqls = () => db.query.mock.calls.map(c => String(c[0]).replace(/\s+/g, ' ').trim());

let server; let base;
beforeAll((done) => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  seedPublicHosts([
    { id: 1, hostname: '4lsg.com', is_primary: 1, redirect_to_primary: 0, brand_id: null },
    { id: 2, hostname: BRAND_HOST, is_primary: 1, redirect_to_primary: 0, brand_id: 7 },
  ]);
  const app = express();
  app.set('trust proxy', true);
  app.use(express.json());
  app.use((req, res, next) => { req.db = db; next(); });
  app.use(require('../routes/api.checklists'));
  server = app.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${server.address().port}`; done(); });
});
afterAll((done) => { resetPublicHosts(); if (server.closeAllConnections) server.closeAllConnections(); server.close(done); });
beforeEach(() => {
  STATE.failCase = false; brandService.invalidate(); db.query.mockClear();
  completion.completeClientUpload.mockReset().mockResolvedValue({});
  uploadTarget.issueClientUploadLink.mockReset().mockImplementation(async (_db, { caseId }) => {
    if (!(caseId in CASES)) throw Object.assign(new Error('no case'), { code: 'CASE_NOT_FOUND' });
    return { link: 'https://upload.test/' + caseId };
  });
  batches.landed.mockReset().mockResolvedValue({ accepted: true });
  batches.finishByClient.mockReset().mockResolvedValue({ status: 'owned', result: {} });
});

let ip = 0;   // each request is its own address to the routes' limiters
const hdr = (host) => ({ 'x-original-host': host, 'x-forwarded-for': `10.8.${Math.floor(ip / 250)}.${(ip++ % 250) + 1}`, 'content-type': 'application/json' });
const get = async (caseId, host) => {
  const res = await fetch(`${base}/api/public/docs/${caseId}`, { headers: hdr(host) });
  return { status: res.status, body: await res.json() };
};
const post = async (path, body, host) => {
  const res = await fetch(base + path, { method: 'POST', headers: hdr(host), body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};
// The completion phase runs after the answer: give it a bounded moment.
const settle = async (fn, ms = 300) => { const t = Date.now(); while (!fn.mock.calls.length && Date.now() - t < ms) await new Promise(r => setTimeout(r, 5)); };
const quiet = () => new Promise(r => setTimeout(r, 80));

const CHECK = 'SELECT brand_id FROM cases WHERE case_id = ? LIMIT 1';
const NOT_FOUND = { status: 404, body: { status: 'error', message: 'Case not found' } };
const STRANGERS = ['FIRMCASE', 'OTHERCAS'];   // on the brand's host: not this brand's

describe('GET /api/public/docs/:caseId', () => {
  test('the brand\'s host answers for its own case', async () => {
    const r = await get('BRANDCAS', BRAND_HOST);
    expect(r.status).toBe(200);
    expect(r.body.items).toEqual(['W2']);
    expect(r.body.brand.name).toBe('B7');
  });

  test('on the brand\'s host a firm case and another brand\'s case are the 404 of an unknown id, by the same queries', async () => {
    const missing = await get('NOSUCHID', BRAND_HOST);
    const missingSql = sqls();
    expect(missing).toEqual(NOT_FOUND);
    for (const id of STRANGERS) {
      db.query.mockClear();
      expect([id, await get(id, BRAND_HOST)]).toEqual([id, NOT_FOUND]);
      expect([id, sqls()]).toEqual([id, missingSql]);
    }
  });

  test('the app\'s host and the firm\'s host answer for every case', async () => {
    for (const host of ['app.4lsg.com', '4lsg.com']) {
      for (const id of Object.keys(CASES)) expect([host, id, (await get(id, host)).status]).toEqual([host, id, 200]);
    }
  });

  test('an unreadable cases table on the brand\'s host is a 500, not a list', async () => {
    STATE.failCase = true;
    const r = await get('BRANDCAS', BRAND_HOST);
    expect(r.status).toBe(500);
    expect(r.body.items).toBeUndefined();
  });
});

describe('POST /api/public/get-upload-link', () => {
  test('the brand\'s host issues a link for its own case only; a stranger is the unknown id\'s 404 and no link is asked for', async () => {
    expect(await post('/api/public/get-upload-link', { case_id: 'BRANDCAS', filename: 'a.pdf' }, BRAND_HOST)).toEqual({ status: 200, body: { link: 'https://upload.test/BRANDCAS' } });
    uploadTarget.issueClientUploadLink.mockClear();
    for (const id of ['NOSUCHID', ...STRANGERS]) {
      db.query.mockClear();
      expect([id, await post('/api/public/get-upload-link', { case_id: id, filename: 'a.pdf' }, BRAND_HOST)]).toEqual([id, NOT_FOUND]);
      expect([id, sqls()]).toEqual([id, [CHECK]]);
    }
    expect(uploadTarget.issueClientUploadLink).not.toHaveBeenCalled();
  });

  test('an unreadable cases table on the brand\'s host: 500, no link asked for', async () => {
    STATE.failCase = true;
    expect((await post('/api/public/get-upload-link', { case_id: 'BRANDCAS', filename: 'a.pdf' }, BRAND_HOST)).status).toBe(500);
    expect(uploadTarget.issueClientUploadLink).not.toHaveBeenCalled();
  });

  test('a case id that is not a string is read as the text the services read', async () => {
    const send = (case_id) => post('/api/public/get-upload-link', { case_id, filename: 'a.pdf' }, BRAND_HOST);
    for (const id of [['FIRMCASE'], [['OTHERCAS']], ['BRANDCAS', 'FIRMCASE'], 123, { a: 1 }]) expect([id, await send(id)]).toEqual([id, NOT_FOUND]);
    expect(uploadTarget.issueClientUploadLink).not.toHaveBeenCalled();
    expect((await send(['BRANDCAS'])).status).toBe(200);
  });

  test('the app\'s and the firm\'s hosts issue for every case', async () => {
    for (const host of ['app.4lsg.com', '4lsg.com']) {
      for (const id of Object.keys(CASES)) {
        expect([host, id, (await post('/api/public/get-upload-link', { case_id: id, filename: 'a.pdf' }, host)).body]).toEqual([host, id, { link: 'https://upload.test/' + id }]);
      }
    }
  });
});

describe('POST /api/public/upload-landed', () => {
  const body = (id) => ({ case_id: id, batch: KEY, file: { name: 'a.pdf' } });

  test('the brand\'s host records its own case only; a stranger is the unknown id\'s 404, by the same queries, nothing recorded', async () => {
    expect((await post('/api/public/upload-landed', body('BRANDCAS'), BRAND_HOST)).status).toBe(200);
    expect(batches.landed).toHaveBeenCalledTimes(1);
    batches.landed.mockClear(); db.query.mockClear();
    expect(await post('/api/public/upload-landed', body('NOSUCHID'), BRAND_HOST)).toEqual(NOT_FOUND);
    const missingSql = sqls();
    for (const id of STRANGERS) {
      db.query.mockClear();
      expect([id, await post('/api/public/upload-landed', body(id), BRAND_HOST)]).toEqual([id, NOT_FOUND]);
      expect([id, sqls()]).toEqual([id, missingSql]);
    }
    expect(batches.landed).not.toHaveBeenCalled();
  });

  test('an unreadable cases table on the brand\'s host: 500, nothing recorded', async () => {
    STATE.failCase = true;
    expect((await post('/api/public/upload-landed', body('BRANDCAS'), BRAND_HOST)).status).toBe(500);
    expect(batches.landed).not.toHaveBeenCalled();
  });

  test('the app\'s and the firm\'s hosts record every case', async () => {
    for (const host of ['app.4lsg.com', '4lsg.com']) {
      for (const id of Object.keys(CASES)) expect([host, id, (await post('/api/public/upload-landed', body(id), host)).status]).toEqual([host, id, 200]);
    }
    expect(batches.landed).toHaveBeenCalledTimes(6);
  });
});

describe('POST /api/public/upload-complete', () => {
  const OK = { status: 200, body: { status: 'success', message: 'Notification received. Thank you!' } };

  test('the brand\'s host completes its own case, with and without a batch key', async () => {
    expect(await post('/api/public/upload-complete', { case_id: 'BRANDCAS', files: ['a.pdf'] }, BRAND_HOST)).toEqual(OK);
    await settle(completion.completeClientUpload);
    expect(completion.completeClientUpload).toHaveBeenCalledTimes(1);
    expect(await post('/api/public/upload-complete', { case_id: 'BRANDCAS', files: ['a.pdf'], batch: KEY }, BRAND_HOST)).toEqual(OK);
    await settle(batches.finishByClient);
    expect(batches.finishByClient).toHaveBeenCalledTimes(1);
  });

  test('a stranger on the brand\'s host gets the unknown id\'s answer by the same one query, and nothing is done', async () => {
    for (const id of ['NOSUCHID', ...STRANGERS]) {
      for (const extra of [{}, { batch: KEY }]) {
        db.query.mockClear();
        expect([id, await post('/api/public/upload-complete', { case_id: id, files: ['a.pdf'], ...extra }, BRAND_HOST)]).toEqual([id, OK]);
        await quiet();
        expect([id, sqls()]).toEqual([id, [CHECK]]);
      }
    }
    expect(completion.completeClientUpload).not.toHaveBeenCalled();
    expect(batches.finishByClient).not.toHaveBeenCalled();
  });

  test('an unreadable cases table on the brand\'s host: the answer, and nothing done', async () => {
    STATE.failCase = true;
    expect(await post('/api/public/upload-complete', { case_id: 'BRANDCAS', files: ['a.pdf'] }, BRAND_HOST)).toEqual(OK);
    await quiet();
    expect(completion.completeClientUpload).not.toHaveBeenCalled();
    expect(batches.finishByClient).not.toHaveBeenCalled();
  });

  test('the app\'s host completes every case', async () => {
    for (const id of Object.keys(CASES)) await post('/api/public/upload-complete', { case_id: id, files: ['a.pdf'] }, 'app.4lsg.com');
    const t = Date.now();
    while (completion.completeClientUpload.mock.calls.length < 3 && Date.now() - t < 500) await new Promise(r => setTimeout(r, 5));
    expect(completion.completeClientUpload.mock.calls.map(c => c[1].caseId).sort()).toEqual(['BRANDCAS', 'FIRMCASE', 'OTHERCAS']);
  });
});
