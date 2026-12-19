// tests/storageService.putStream.tenant.test.js
//
// services/storageService.js putStream (tenancy T3): the URL an upload
// resolves with is built from the bucket the object was WRITTEN to, captured
// when putStream was called — the write stream's 'finish' listener reads no
// config.
//
// Why: a stream listener runs in whatever async context the stream emits
// from. For an upload that is the GCS client's, not the request's: the tenant
// ambient there may be gone (with two tenants a config read then throws
// NO_TENANT inside an emit — an uncaught exception, not a failed upload) or
// be ANOTHER request's (the URL would name that tenant's bucket for an object
// that is not in it).
//
// @google-cloud/storage is mocked: the write stream is a real Writable this
// suite holds, and 'finish' is emitted BY THE TEST from the context it
// chooses. Settings come from fake handles through the real lib/firmConfig.
// No pool, no network. Every wait is bounded (2 s).
'use strict';

const { Writable, PassThrough } = require('stream');

const mockGcs = { buckets: [], streams: [] };
jest.mock('@google-cloud/storage', () => ({
  Storage: class {
    bucket(name) {
      mockGcs.buckets.push(name);
      return {
        file: (objectName) => ({
          createWriteStream: () => {
            const { Writable: W } = require('stream');
            const ws = new W({ write(_c, _e, cb) { cb(); } });
            ws.objectName = objectName;
            mockGcs.streams.push(ws);
            return ws;
          },
          delete: async () => {},
        }),
      };
    }
  },
}));

const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const storageService = require('../services/storageService');

const ONE = tenant.implicit();
const TWO = tenant._test({ add: { id: 2, slug: 'tenant-two' } });
const settings = (bucket) => ({ query: async () => [[{ key: 'gcs_bucket', value: bucket }]] });

function bounded(promise, ms = 2000) {
  let timer;
  const stop = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`not settled in ${ms} ms`)), ms); });
  return Promise.race([promise, stop]).finally(() => clearTimeout(timer));
}

beforeAll(async () => {
  delete process.env.GCS_BUCKET;
  firmConfig._test({ db: settings('bucket-one'), resetCache: true });
  firmConfig._test({ tenant: TWO, db: settings('bucket-two') });
  await firmConfig.prime(ONE);
  await firmConfig.prime(TWO);
});
afterAll(() => {
  firmConfig._test({ db: null, resetCache: true });
  firmConfig._test({ tenant: TWO, db: null });
});
beforeEach(() => { mockGcs.buckets.length = 0; mockGcs.streams.length = 0; });

/** Start an upload as `t`; returns the promise and the write stream the test now holds. */
function startAs(t) {
  const promise = tenant.run(t, () => storageService.putStream(new PassThrough(), { originalName: 'photo.png', mime: 'image/png' }));
  promise.catch(() => {});
  expect(mockGcs.streams).toHaveLength(1);
  return { promise, ws: mockGcs.streams[0] };
}

test('the fixture: two tenants, a bucket each, and no tenant where the test stands', () => {
  expect(tenant.current()).toBe(null);
  expect(tenant.run(ONE, () => storageService.publicUrl('x'))).toBe('https://storage.googleapis.com/bucket-one/x');
  expect(tenant.run(TWO, () => storageService.publicUrl('x'))).toBe('https://storage.googleapis.com/bucket-two/x');
  expect(() => storageService.publicUrl('x')).toThrow(expect.objectContaining({ code: 'NO_TENANT' }));
});

describe.each([
  ['tenant one', ONE, 'bucket-one'],
  ['tenant two', TWO, 'bucket-two'],
])('an upload started for %s', (_label, t, bucket) => {
  test('"finish" emitted with NO tenant in context: resolves, with the URL publicUrl() gives that tenant — byte for byte', async () => {
    const { promise, ws } = startAs(t);
    let seen = 'unset';
    ws.on('finish', () => { seen = tenant.current(); });
    expect(() => ws.emit('finish')).not.toThrow();          // a throw here would be an uncaught exception in production
    expect(seen).toBe(null);                                 // the listener really ran with no ambient
    const out = await bounded(promise);
    expect(mockGcs.buckets).toEqual([bucket]);
    expect(out.filename).toBe(ws.objectName);
    expect(out.url).toBe(tenant.run(t, () => storageService.publicUrl(out.filename)));
    expect(out.url).toBe(`https://storage.googleapis.com/${bucket}/${out.filename}`);
    expect(out).toEqual({ url: out.url, filename: out.filename, size: 0, mime: 'image/png', uploadedAt: expect.any(String) });
  });

  test('"finish" emitted inside the OTHER tenant\'s context: the URL still names the bucket the object is in', async () => {
    const other = t === ONE ? TWO : ONE;
    const { promise, ws } = startAs(t);
    tenant.run(other, () => ws.emit('finish'));
    const out = await bounded(promise);
    expect(out.url).toBe(`https://storage.googleapis.com/${bucket}/${out.filename}`);
    expect(out.url).toBe(tenant.run(t, () => storageService.publicUrl(out.filename)));
  });
});

test('the source: no listener in putStream reads config — publicUrl / requireBucketName / cfg appear in it once, before the stream exists', () => {
  const src = require('fs').readFileSync(require.resolve('../services/storageService'), 'utf8');
  const body = src.slice(src.indexOf('function putStream('), src.indexOf('\nasync function deleteObject'));
  expect(body.match(/requireBucketName\(\)/g)).toHaveLength(1);
  expect(body.indexOf('requireBucketName()')).toBeLessThan(body.indexOf('createWriteStream'));
  expect(body.replace(/^\s*\/\/.*$/gm, '')).not.toMatch(/publicUrl\(|cfg\(/);
});
