// tests/tenantAmbient.listeners.test.js
//
/**
 * Tenancy P0, slice T3 — where the ambient tenant is LOST after server.js has
 * entered it, measured: the callbacks a route hangs on the request or the
 * response. T1 measured the body readers (tests/tenantChain.test.js, "who
 * keeps it"); this file measures what those results did not cover and proves
 * the one fix T3 makes.
 *
 * THE CHAIN here is server.js's for a non-/hooks path: the ambient entered,
 * express.json, express.urlencoded, the ambient entered AGAIN, then the
 * route. Requests are written on a raw socket so the delivery is chosen:
 * headers and body in one write, or the body only after the server has the
 * headers (the reader is then attached as the request arrives).
 *
 * MEASURED (Node 24), and pinned as measured — a change in either direction
 * fails here:
 *   - res.on('finish') and res.on('close') registered by a handler: the
 *     ambient HOLDS when the handler answers from its own flow (a small body,
 *     a large one, a stream written in pieces) …
 *   - … and is whatever the code that ENDS the response runs in: a response
 *     ended from a busboy callback finishes with no ambient.
 *   - res.on('close') on a connection the CLIENT drops before the answer: no
 *     ambient (routes/api.casey.js's listener calls stopNow there — it reads
 *     no config; routes/mcp.js's closes its transport).
 *   - busboy piped by the route (routes/api.assets.js, routes/api.videos.js):
 *     'file' / 'field' / 'close' run with no ambient when the body arrives
 *     after the reader attached; with headers and body in one write 'close'
 *     still has none, and the parts' callbacks depend on what was buffered.
 *
 * THE FIX (routes/api.assets.js): its busboy callbacks reach
 * storageService.putStream (tenantDb.uploadsBucketFor) and assetService.create — they
 * re-enter with tenant.run(req.tenant, …). Proven on the REAL router, with
 * the storage and asset services and the auth middleware mocked: what
 * putStream and create see as the ambient is the request's tenant, under both
 * deliveries. routes/api.videos.js's callbacks reach neither config nor a
 * database (the bucket name is read before the pipe) and are not changed.
 *
 * Every wait is bounded. Mutation-checked by jest exit code (T3 report).
 *
 * Run: npx jest tests/tenantAmbient.listeners.test.js
 */
'use strict';

jest.setTimeout(20000);

const mockSeen = { putStream: [], create: [] };
jest.mock('../lib/auth.jwtOrApiKey', () => (req, _res, next) => { req.auth = { userId: 6, type: 'jwt' }; next(); });
jest.mock('../services/storageService', () => ({
  putStream: (stream, opts) => new Promise((resolve, reject) => {
    const t = require('../lib/tenant');
    const rec = { atCall: t.current(), cfgError: null };
    // what the real putStream does first: ask the registry for the bucket of the tenant it works for (strict)
    rec.db = opts.db;
    try { rec.bucket = require('../lib/tenantDb').uploadsBucketFor(opts.db, 'the test'); } catch (err) { rec.cfgError = err.code || err.message; }
    mockSeen.putStream.push(rec);
    let size = 0;
    stream.on('data', (c) => { size += c.length; });
    stream.on('error', reject);
    stream.on('end', () => resolve({ url: 'https://storage.example/x', filename: 'x.txt', size, mime: opts.mime, uploadedAt: 'now' }));
  }),
  putBuffer: async () => { throw new Error('not used'); },
}));
jest.mock('../services/assetService', () => ({
  create: async (db, row) => {
    mockSeen.create.push({ current: require('../lib/tenant').current(), db, row });
    return { id: 41 };
  },
}));

const http = require('http');
const net = require('net');
const express = require('express');
const Busboy = require('busboy');
const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const { setBucket } = require('./helpers/tenantBuckets');

const T = tenant.implicit();
const B = tenant._test({ add: { id: 2, slug: 'second' } });   // two tenants: a bare cfg() with no ambient THROWS
const REQ_DB = { __pool: 'the request tenant\'s' };

let srv, port, n = 0;
const arrived = new Map();       // request id → resolve(): the first middleware has run
const heard = new Map();         // request id → { finish, close } as the listeners saw the ambient
const waiters = new Map();       // request id → resolve() once 'close' has been heard

const BOUNDARY = '----tenantlistenersboundary';
const MP_TYPE = `multipart/form-data; boundary=${BOUNDARY}`;
const MP_BODY = `--${BOUNDARY}\r\nContent-Disposition: form-data; name="title"\r\n\r\nA title\r\n`
  + `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="f.txt"\r\nContent-Type: text/plain\r\n\r\n${'x'.repeat(4000)}\r\n`
  + `--${BOUNDARY}--\r\n`;

const who = () => { const t = tenant.current(); return t === null ? 'none' : t === T ? 'tenant 1' : `tenant ${t.id}`; };

beforeAll((done) => {
  firmConfig._test({ resetCache: true });
  // each tenant's uploads bucket is its registry record's, never a setting
  setBucket('uploadsBucket', 'a-test-bucket-one', T);
  setBucket('uploadsBucket', 'a-test-bucket-two', B);
  firmConfig._test({ tenant: B, db: { query: async () => [[]] } });
  const primed = firmConfig.prime(B).catch(() => {});
  const app = express();
  // server.js: resolve + enter, the parsers, enter again
  app.use((req, _res, next) => {
    req.tenant = req.headers['x-as'] === 'two' ? B : T;
    req.db = REQ_DB;
    tenant.run(req.tenant, next);
    const seen = arrived.get(req.headers['x-id']);
    if (seen) seen();
  });
  app.use(express.json({ limit: '10mb' }));
  app.use(express.urlencoded({ extended: true }));
  app.use((req, _res, next) => tenant.run(req.tenant, next));

  // a handler that hangs the two listeners, as lib/auth.requireAuth.js, lib/responseObserver.js,
  // routes/mcp.js and routes/api.casey.js do, and answers in the way the path names
  const listen = (req, res) => {
    const rec = { finish: null, close: null, atRegister: who() };
    heard.set(req.headers['x-id'], rec);
    res.on('finish', () => { rec.finish = who(); });
    res.on('close', () => { rec.close = who(); const w = waiters.get(req.headers['x-id']); if (w) w(); });
  };
  app.post('/listen/small', (req, res) => { listen(req, res); res.json({ ok: true }); });
  app.post('/listen/large', (req, res) => { listen(req, res); res.json({ big: 'y'.repeat(600000) }); });
  app.post('/listen/after-await', async (req, res) => { listen(req, res); await new Promise((r) => setTimeout(r, 15)); res.json({ ok: true }); });
  app.post('/listen/stream', async (req, res) => {
    listen(req, res);
    res.set('Cache-Control', 'no-transform').type('application/x-ndjson');
    for (let i = 0; i < 4; i += 1) { res.write(JSON.stringify({ i }) + '\n'); await new Promise((r) => setTimeout(r, 5)); }
    res.end();
  });
  // the response is ended from inside a busboy callback (routes/api.videos.js's respond())
  app.post('/listen/ended-by-busboy', (req, res) => {
    listen(req, res);
    const bb = Busboy({ headers: req.headers });
    bb.on('file', (_n, stream) => stream.resume());
    bb.on('close', () => res.json({ endedIn: who() }));
    req.pipe(bb);
  });
  // never answers: the client hangs up
  app.post('/listen/never', (req, res) => { listen(req, res); });
  // busboy piped by the route, bare: what its callbacks see
  app.post('/busboy/bare', (req, res) => {
    const saw = {};
    const bb = Busboy({ headers: req.headers });
    bb.on('field', () => { saw.field = who(); });
    bb.on('file', (_n, stream) => { saw.file = who(); stream.resume(); });
    bb.on('close', () => { saw.close = who(); res.json(saw); });
    req.pipe(bb);
  });
  app.use(require('../routes/api.assets'));      // the REAL router
  srv = http.createServer(app).listen(0, '127.0.0.1', () => { port = srv.address().port; primed.then(() => done()); });
});

afterAll((done) => {
  setBucket('uploadsBucket', null, T);
  firmConfig._test({ resetCache: true });
  firmConfig._test({ tenant: B, db: null });
  firmConfig._test({ tenant: B, resetCache: true });
  if (srv.closeAllConnections) srv.closeAllConnections();
  srv.close(() => done());
});

beforeEach(() => { mockSeen.putStream.length = 0; mockSeen.create.length = 0; });

// One POST on its own connection; every wait is bounded. hangUp: destroy the socket once the server has the request.
function rawPost(pathname, { ctype = 'application/json', body = '{}', split = false, as = 'one', hangUp = false } = {}) {
  return new Promise((resolve, reject) => {
    const id = `l${++n}`;
    const serverSawIt = new Promise((r) => arrived.set(id, r));
    const closed = new Promise((r) => waiters.set(id, r));
    const head = `POST ${pathname} HTTP/1.1\r\nHost: probe\r\nConnection: close\r\nx-id: ${id}\r\nx-as: ${as}\r\n`
      + `Content-Type: ${ctype}\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n`;
    const sock = net.connect(port, '127.0.0.1');
    let out = '';
    const timer = setTimeout(() => { sock.destroy(); reject(new Error(`no answer from ${pathname} in 8 s`)); }, 8000);
    const finish = (value) => { clearTimeout(timer); arrived.delete(id); resolve(value); };
    sock.on('error', (err) => { if (!hangUp) { clearTimeout(timer); reject(err); } });
    sock.on('data', (d) => { out += d; });
    sock.on('end', async () => {
      if (hangUp) return;
      const [headers, ...rest] = out.split('\r\n\r\n');
      const status = Number((/^HTTP\/1\.1 (\d+)/.exec(headers) || [])[1]);
      let json = null;
      const text = rest.join('\r\n\r\n');
      try { json = JSON.parse(text); } catch (_) { /* a chunked or non-JSON body */ }
      if (heard.has(id)) await Promise.race([closed, new Promise((r) => setTimeout(r, 2000))]);
      finish({ id, status, json, text, heard: heard.get(id) });
    });
    sock.on('connect', () => {
      if (!split) sock.write(head + body);
      else { sock.write(head); serverSawIt.then(() => sock.write(body)); }
      if (hangUp) {
        serverSawIt.then(() => setTimeout(() => {
          sock.destroy();
          Promise.race([closed, new Promise((r) => setTimeout(r, 3000))]).then(() => finish({ id, heard: heard.get(id) }));
        }, 30));
      }
    });
  });
}

const DELIVERIES = [['one write', false], ['split: the body after the server has the headers', true]];

describe('res.on(\'finish\') / res.on(\'close\') registered by a handler', () => {
  describe.each(DELIVERIES)('delivery: %s', (_d, split) => {
    test.each([
      ['a small JSON answer', '/listen/small'],
      ['a large JSON answer (more than one socket write)', '/listen/large'],
      ['an answer after an await', '/listen/after-await'],
      ['a stream written in pieces', '/listen/stream'],
    ])('%s: both listeners run in the request\'s tenant', async (_name, p) => {
      for (const as of ['one', 'two']) {
        const out = await rawPost(p, { split, as, body: JSON.stringify({ a: 'z'.repeat(2000) }) });
        expect(out.status).toBe(200);
        const want = as === 'one' ? 'tenant 1' : 'tenant 2';
        expect(out.heard).toEqual({ atRegister: want, finish: want, close: want });
      }
    });
  });

  test('a response ENDED from a busboy callback (reader attached as the request arrives): finish and close run with NO ambient', async () => {
    const out = await rawPost('/listen/ended-by-busboy', { ctype: MP_TYPE, body: MP_BODY, split: true });
    expect(out.status).toBe(200);
    expect(out.json).toEqual({ endedIn: 'none' });
    expect(out.heard).toEqual({ atRegister: 'tenant 1', finish: 'none', close: 'none' });
  });

  test('the client hangs up before any answer: close runs with NO ambient, finish never', async () => {
    const out = await rawPost('/listen/never', { hangUp: true });
    expect(out.heard).toEqual({ atRegister: 'tenant 1', finish: null, close: 'none' });
  });
});

describe('busboy piped by the route itself', () => {
  test('attached as the request arrives: its callbacks run with NO ambient (the T1 result, per callback)', async () => {
    const out = await rawPost('/busboy/bare', { ctype: MP_TYPE, body: MP_BODY, split: true });
    expect(out.json).toEqual({ field: 'none', file: 'none', close: 'none' });
  });

  test('headers and body in one write: \'close\' still runs with no ambient (the parts\' callbacks depend on what was already buffered — not pinned)', async () => {
    const one = await rawPost('/busboy/bare', { ctype: MP_TYPE, body: MP_BODY, split: false });
    expect(one.json.close).toBe('none');
    expect(Object.keys(one.json).sort()).toEqual(['close', 'field', 'file']);
  });
});

describe('routes/api.assets.js POST /api/assets (the real router): its busboy callbacks re-enter the request\'s tenant', () => {
  describe.each(DELIVERIES)('delivery: %s', (_d, split) => {
    test.each([['one', T], ['two', B]])('as tenant %s: putStream is handed the request\'s db and gets its tenant\'s bucket, and the library row is created, in that tenant', async (as, want) => {
      const out = await rawPost('/api/assets?register=1', { ctype: MP_TYPE, body: MP_BODY, split, as });
      expect(out.status).toBe(200);
      expect(mockSeen.putStream).toHaveLength(1);
      expect(mockSeen.putStream[0].atCall).toBe(want);
      // two tenants are registered: without an ambient this read throws NO_TENANT
      expect(mockSeen.putStream[0].cfgError).toBeNull();
      expect(mockSeen.putStream[0].bucket).toBe(`a-test-bucket-${as}`);
      expect(mockSeen.putStream[0].db).toBe(REQ_DB);
      expect(mockSeen.create).toHaveLength(1);
      expect(mockSeen.create[0].current).toBe(want);
      expect(mockSeen.create[0].db).toBe(REQ_DB);
      expect(mockSeen.create[0].row.title).toBe('A title');
    });
  });
});
