// tests/uploadsBucket.registry.test.js
//
// Tenancy TB2 — the uploads bucket is the platform registry's, never a setting.
//
// The hole this closes: `gcs_bucket` was read with the ambient tenant's
// cfg(). A tenant's superuser writes that tenant's own app_settings, and one
// service account serves every tenant, so a tenant that named ANOTHER
// tenant's bucket could write and delete in it. Every reader of an uploads
// bucket name now asks lib/tenantDb.js uploadsBucketFor: the registry record's
// name (for the environment-wired tenant, env GCS_BUCKET), asked strictly and
// before the first await.
//
// The readers (found by sweep, pinned in tests/tenantCaches.sweep.test.js):
//   services/storageService.js  requireBucketName — under publicUrl, putBuffer,
//                               putStream, deleteObject
//   routes/api.assets.js        noBucket — POST /api/assets, both body kinds
//   routes/api.videos.js        POST /api/videos/upload-asset
//
// REAL: lib/tenant.js, lib/tenantDb.js, lib/firmConfig.js, lib/settingsRegistry.js,
// the storage service and both routers. STUBBED: the Cloud Storage client (a
// recorder), the auth middleware, the asset and video services (rows, not
// buckets), startup/db (nothing here can open a pool).
//
// THE WORLD, rebuilt before every test: three tenants in one process.
//   A  the environment-wired tenant: env GCS_BUCKET names its bucket;
//      its app_settings holds a gcs_bucket row naming B's bucket.
//   B  a registry tenant with its own uploads bucket on its record;
//      its app_settings holds a gcs_bucket row naming A's bucket.
//   C  a registry tenant with NO uploads bucket; its row names A's bucket
//      (and env GCS_BUCKET is set: it is not C's).
//
// Every wait is bounded (jest's timeout; the HTTP calls carry their own).
'use strict';

jest.setTimeout(20000);

jest.mock('../startup/db', () => ({ __pool: 'main', query: async () => [[]] }));
jest.mock('../lib/auth.jwtOrApiKey', () => (req, _res, next) => { req.auth = { userId: 6, type: 'jwt' }; next(); });
jest.mock('../services/assetService', () => ({ create: async () => ({ id: 41 }) }));
jest.mock('../services/videoService', () => ({}));

const mockGcs = { calls: [], gone: false };
jest.mock('@google-cloud/storage', () => ({
  Storage: class {
    bucket(bucket) {
      return {
        file: (key) => ({
          save: async () => { mockGcs.calls.push({ op: 'save', bucket, key }); },
          delete: async () => {
            mockGcs.calls.push({ op: 'delete', bucket, key });
            if (mockGcs.gone) throw Object.assign(new Error('No such object'), { code: 404 });
          },
          createWriteStream: () => {
            mockGcs.calls.push({ op: 'write', bucket, key });
            const { Writable } = require('stream');
            return new Writable({ write(_c, _e, cb) { cb(); } });
          },
        }),
      };
    }
  },
}));

const fs = require('fs');
const path = require('path');
const http = require('http');
const { PassThrough } = require('stream');

const ONE = 'uploads-one.example.test';
const TWO = 'uploads-two.example.test';
const ENV_BEFORE = process.env.GCS_BUCKET;
const settings = (rows) => ({ query: async () => [rows] });
const DB = { fake: 'db' };   // not a tenantDb handle: the ambient tenant names whose call it is
const buckets = () => [...new Set(mockGcs.calls.map((c) => c.bucket))];
const caught = (fn) => { try { const r = fn(); return r && typeof r.then === 'function' ? r.then(() => null, (e) => e) : null; } catch (e) { return e; } };

let tenant, tenantDb, fc, storage, A, B, C;
const inTenant = (t, fn) => tenant.run(t, fn);

beforeEach(async () => {
  jest.resetModules();
  mockGcs.calls.length = 0; mockGcs.gone = false;
  process.env.GCS_BUCKET = ONE;                    // the wired tenant's name is the service's environment, read when lib/tenant.js loads
  tenant = require('../lib/tenant');
  tenantDb = require('../lib/tenantDb');
  fc = require('../lib/firmConfig');
  storage = require('../services/storageService');
  A = tenant.implicit();
  B = tenant._test({ add: { id: 2, slug: 'second', record: { uploadsBucket: TWO } } });
  C = tenant._test({ add: { id: 3, slug: 'third' } });
  // what a tenant's superuser can write: its own app_settings, naming someone else's bucket
  fc._test({ db: settings([{ key: 'gcs_bucket', value: TWO }]), tenant: A });
  fc._test({ db: settings([{ key: 'gcs_bucket', value: ONE }]), tenant: B });
  fc._test({ db: settings([{ key: 'gcs_bucket', value: ONE }]), tenant: C });
  await fc.ensureLoaded(A); await fc.ensureLoaded(B); await fc.ensureLoaded(C);
});
afterAll(() => { if (ENV_BEFORE === undefined) delete process.env.GCS_BUCKET; else process.env.GCS_BUCKET = ENV_BEFORE; });

/** The four functions of the service that need a bucket, each called with a db (or none). */
const OPS = {
  publicUrl: (db) => storage.publicUrl('x.png', db),
  putBuffer: (db) => storage.putBuffer(Buffer.from('abc'), { originalName: 'a.png', mime: 'image/png', db }),
  putStream: (db) => { const src = new PassThrough(); const p = storage.putStream(src, { originalName: 'a.png', mime: 'image/png', db }); src.end('abc'); return p; },
  deleteObject: (db) => storage.deleteObject('x.png', db),
};
const OP_NAMES = Object.keys(OPS);

describe('the fixture', () => {
  test('three tenants; the registry names A\'s bucket from env and B\'s from its record, C has none; every tenant\'s own settings name ANOTHER tenant\'s bucket', () => {
    expect([tenant.record(A).uploadsBucket, tenant.record(B).uploadsBucket, tenant.record(C).uploadsBucket]).toEqual([ONE, TWO, null]);
    expect(tenant.current()).toBe(null);
    expect(tenant.all()).toHaveLength(3);
  });
});

describe('services/storageService.js — whose bucket', () => {
  test.each(OP_NAMES)('%s: each tenant gets its own bucket, whatever its gcs_bucket row says', async (name) => {
    const a = await inTenant(A, () => OPS[name](DB));
    expect(name === 'publicUrl' ? [] : buckets()).toEqual(name === 'publicUrl' ? [] : [ONE]);
    mockGcs.calls.length = 0;
    const b = await inTenant(B, () => OPS[name](DB));
    expect(name === 'publicUrl' ? [] : buckets()).toEqual(name === 'publicUrl' ? [] : [TWO]);
    if (name === 'publicUrl') expect([a, b]).toEqual([`https://storage.googleapis.com/${ONE}/x.png`, `https://storage.googleapis.com/${TWO}/x.png`]);
    if (name === 'putBuffer' || name === 'putStream') {
      expect(a.url).toBe(`https://storage.googleapis.com/${ONE}/${a.filename}`);
      expect(b.url).toBe(`https://storage.googleapis.com/${TWO}/${b.filename}`);
    }
    if (name === 'deleteObject') expect([a, b]).toEqual([true, true]);
  });

  test.each(OP_NAMES)('%s: a tenant with no bucket on the registry is refused — not its setting\'s bucket, not the environment\'s', async (name) => {
    const e = await caught(() => inTenant(C, () => OPS[name](DB)));
    expect(e).toBeInstanceOf(Error);
    expect([e.message, e.code]).toEqual(['GCS_BUCKET not configured', undefined]);
    expect(mockGcs.calls).toEqual([]);
  });

  test.each(OP_NAMES)('%s: a bucket taken away from the record is gone at the next call (nothing is kept)', async (name) => {
    await inTenant(B, () => OPS[name](DB));
    tenant._test({ setRecord: [B, { uploadsBucket: null }] });
    mockGcs.calls.length = 0;
    const e = await caught(() => inTenant(B, () => OPS[name](DB)));
    expect(e && e.message).toBe('GCS_BUCKET not configured');
    expect(mockGcs.calls).toEqual([]);
  });

  test.each(OP_NAMES)('%s: no ambient tenant and no handle that names one → NO_TENANT, never a default', async (name) => {
    for (const db of [undefined, null, DB]) {
      const e = await caught(() => OPS[name](db));
      expect([name, e && e.code]).toEqual([name, 'NO_TENANT']);
    }
    expect(mockGcs.calls).toEqual([]);
  });

  test.each(OP_NAMES)('%s: a real db handle names its tenant by itself, and a handle used inside ANOTHER tenant is refused', async (name) => {
    const hA = tenantDb.getDb(A);
    await OPS[name](hA);                                    // no ambient, three tenants: the handle answers
    expect(name === 'publicUrl' ? [ONE] : buckets()).toEqual([ONE]);
    mockGcs.calls.length = 0;
    const e = await caught(() => inTenant(B, () => OPS[name](hA)));
    expect([name, e && e.code]).toEqual([name, 'TENANT_MISMATCH']);
    expect(mockGcs.calls).toEqual([]);
  });

  test.each(['putBuffer', 'putStream', 'deleteObject'])('%s: the name is read before the first await — a record changed right after the call does not move it', async (name) => {
    const pending = inTenant(B, () => OPS[name](DB));       // the call is made …
    tenant._test({ setRecord: [B, { uploadsBucket: 'uploads-moved.example.test' }] });   // … and the record changes before anything it awaits settles
    const out = await pending;
    expect(buckets()).toEqual([TWO]);
    if (name !== 'deleteObject') expect(out.url).toBe(`https://storage.googleapis.com/${TWO}/${out.filename}`);   // the URL names the bucket the object is IN
  });

  test('deleteObject: an object already gone is false, in the tenant\'s own bucket', async () => {
    mockGcs.gone = true;
    expect(await inTenant(B, () => storage.deleteObject('x.png', DB))).toBe(false);
    expect(mockGcs.calls).toEqual([{ op: 'delete', bucket: TWO, key: 'x.png' }]);
  });
});

// ── the routes, on a real server ────────────────────────────────────────────
describe('the upload routes', () => {
  let srv, base;
  const BOUNDARY = '----tb2boundary';
  const MULTIPART = { 'content-type': `multipart/form-data; boundary=${BOUNDARY}` };
  const BODY = `--${BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="f.png"\r\nContent-Type: image/png\r\n\r\n${'x'.repeat(2000)}\r\n--${BOUNDARY}--\r\n`;
  const JSON_HEADERS = { 'content-type': 'application/json' };
  const B64 = JSON.stringify({ image: Buffer.from('png bytes').toString('base64'), filename: 'f.png', contentType: 'image/png' });

  const ROUTES = [
    ['POST /api/assets (multipart)', '/api/assets', MULTIPART, BODY],
    ['POST /api/assets (base64 JSON)', '/api/assets', JSON_HEADERS, B64],
    ['POST /api/videos/upload-asset', '/api/videos/upload-asset?kind=video', MULTIPART, BODY],
  ];

  async function post(pathname, headers, body, as, handle) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 8000);
    try {
      const res = await fetch(base + pathname, { method: 'POST', headers: { ...headers, 'x-as': as, ...(handle ? { 'x-handle': handle } : {}) }, body, signal: ctl.signal });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text); } catch (_) { json = null; }
      return { status: res.status, json, text };
    } finally { clearTimeout(timer); }
  }

  beforeEach(async () => {
    const express = require('express');
    const app = express();
    const who = { one: A, two: B, three: C };
    // server.js: resolve the tenant, enter it, hand the request its db
    app.use((req, _res, next) => {
      req.tenant = who[req.headers['x-as']];
      req.db = req.headers['x-handle'] === 'A' ? tenantDb.getDb(A) : DB;
      tenant.run(req.tenant, next);
    });
    app.use(express.json({ limit: '10mb' }));
    app.use((req, _res, next) => tenant.run(req.tenant, next));
    app.use(require('../routes/api.assets'));
    app.use(require('../routes/api.videos'));
    app.use((err, _req, res, _next) => { res.status(500).json({ thrown: err.code || err.message }); });
    await new Promise((resolve) => { srv = http.createServer(app).listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${srv.address().port}`;
  });
  afterEach(async () => {
    if (srv.closeAllConnections) srv.closeAllConnections();
    await new Promise((resolve) => srv.close(resolve));
  });

  test.each(ROUTES)('%s: each tenant\'s upload is written to its own bucket and its URL names it — the gcs_bucket row is inert', async (_label, pathname, headers, body) => {
    const a = await post(pathname, headers, body, 'one');
    expect([a.status, buckets()]).toEqual([200, [ONE]]);
    expect(a.json.url).toBe(`https://storage.googleapis.com/${ONE}/${a.json.filename}`);
    mockGcs.calls.length = 0;
    const b = await post(pathname, headers, body, 'two');
    expect([b.status, buckets()]).toEqual([200, [TWO]]);
    expect(b.json.url).toBe(`https://storage.googleapis.com/${TWO}/${b.json.filename}`);
  });

  test.each(ROUTES)('%s: a tenant with no bucket on the registry → 500 "GCS_BUCKET not configured", nothing written', async (_label, pathname, headers, body) => {
    const c = await post(pathname, headers, body, 'three');
    expect([c.status, c.json]).toEqual([500, { error: 'GCS_BUCKET not configured' }]);
    expect(mockGcs.calls).toEqual([]);
  });

  test.each(ROUTES)('%s: the request\'s db is what names the tenant — tenant A\'s handle inside tenant B\'s request is refused (TENANT_MISMATCH), nothing written', async (_label, pathname, headers, body) => {
    const r = await post(pathname, headers, body, 'two', 'A');
    expect([r.status, r.json]).toEqual([500, { thrown: 'TENANT_MISMATCH' }]);
    expect(mockGcs.calls).toEqual([]);
    const ok = await post(pathname, headers, body, 'one', 'A');      // the same handle in its own tenant's request
    expect([ok.status, buckets()]).toEqual([200, [ONE]]);
  });
});

// ── the settings are not authority ──────────────────────────────────────────
describe('gcs_bucket and comms_archive_bucket are retired settings', () => {
  const KEYS = ['gcs_bucket', 'comms_archive_bucket'];

  test.each(KEYS)('%s: lib/firmConfig.js does not know it — cfg(), cfgFor(), rowState() and platformCfg() all throw, in a tenant and outside', (key) => {
    expect(fc.REGISTRY[key]).toBeUndefined();
    for (const read of [() => fc.cfg(key), () => fc.cfgFor(A, key), () => fc.cfgFor(B, key), () => fc.rowState(key), () => fc.rowState(key, B)]) {
      expect(read).toThrow(/unknown key/);
      expect(() => inTenant(B, read)).toThrow(/unknown key/);
    }
    expect(() => fc.platformCfg(key)).toThrow(/is not a platform key/);
  });

  test.each(KEYS)('%s: the settings registry keeps it as RETIRED — never served, never written through the settings API, no env fallback', (key) => {
    const reg = require('../lib/settingsRegistry');
    const entry = reg.get(key);
    expect([entry.kind, entry.home, entry.env]).toEqual(['retired', 'console', undefined]);
    expect(reg.NEVER_SERVED).toContain('retired');
    expect(reg.HOME_CAPS.console).toEqual({ read: false, write: null });
  });

  test('no code under lib/ routes/ services/ startup/ reads either setting, or the two env names outside lib/tenant.js', () => {
    const root = path.join(__dirname, '..');
    const walk = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((d) => (
      d.isDirectory() ? walk(path.join(dir, d.name)) : d.name.endsWith('.js') ? [path.join(dir, d.name)] : []));
    const files = ['lib', 'routes', 'services', 'startup'].flatMap(walk).concat('server.js');
    const code = (f) => fs.readFileSync(path.join(root, f), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    const naming = (re) => files.filter((f) => re.test(code(f))).sort();
    // the settings: only the settings registry's two retired rows
    expect(naming(/gcs_bucket|comms_archive_bucket/)).toEqual(['lib/settingsRegistry.js']);
    // the env names: read by the registry (lib/tenant.js, by name) and reserved by the provisioning verbs — nothing reads them from process.env
    expect(naming(/process\.env\.(GCS_BUCKET|COMMS_ARCHIVE_BUCKET)|process\.env\[['"](GCS_BUCKET|COMMS_ARCHIVE_BUCKET)/)).toEqual([]);
    expect(naming(/env: '(GCS_BUCKET|COMMS_ARCHIVE_BUCKET)'/)).toEqual(['lib/tenant.js', 'services/platform/provisionTenant.js']);
    // and no reader goes through the settings cache for a bucket
    for (const f of ['services/storageService.js', 'services/commsArchiveService.js', 'routes/api.videos.js']) expect([f, /firmConfig/.test(code(f))]).toEqual([f, false]);
    expect(code('routes/api.assets.js')).not.toMatch(/firmConfig/);
  });
});
