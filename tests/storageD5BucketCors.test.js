/**
 * storage-seam D5 — the bucket's CORS rule and the app's browser upload cannot drift.
 *
 * scripts/storageSeam/d5_bucket.sh writes ONE CORS rule on a tenant's document
 * bucket and its `verify` stage sends the preflight a browser would send.
 * services/gcsDocumentProvider.js `directUpload` decides what the browser really
 * sends: one request to a V4 signed URL, with a method and a set of headers. A
 * header the rule does not list makes the browser's preflight fail, and the
 * upload with it — on a bucket the script called good.
 *
 * So: the REAL provider is asked for an upload (the Google client faked at the
 * provider's own seam, as in tests/gcsDocumentProvider.test.js), and what it
 * returns is held against the constants read from the script's own text.
 *
 * startup/db is a stub: nothing here can open a pool.
 */
'use strict';

jest.mock('../startup/db', () => ({ __pool: 'main', query: async () => [[]] }));

const fs = require('fs');
const path = require('path');

const SCRIPT = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'storageSeam', 'd5_bucket.sh'), 'utf8');

/** NAME="a b c" as the script assigns it, exactly once. */
function shellList(name) {
  const hits = SCRIPT.match(new RegExp(`(?:^|[\\s;])${name}="([^"$]*)"`, 'g')) || [];
  if (hits.length !== 1) throw new Error(`${name}: expected one assignment in d5_bucket.sh, found ${hits.length}`);
  return hits[0].slice(hits[0].indexOf('"') + 1, -1).split(' ').filter(Boolean);
}
const lower = (list) => list.map((h) => h.toLowerCase());

let upload;

beforeAll(async () => {
  const before = process.env.DOC_BUCKET;
  process.env.DOC_BUCKET = 'lsg-yc-docs-one';   // tenant 1's bucket is the service's environment, read when lib/tenant.js loads
  const tenant = require('../lib/tenant');
  if (before === undefined) delete process.env.DOC_BUCKET; else process.env.DOC_BUCKET = before;
  const gcs = require('../services/gcsDocumentProvider');
  const A = tenant.implicit();
  gcs._test.setStorage({
    bucket: (name) => ({ file: (key) => ({ getSignedUrl: async (o) => [`https://storage.googleapis.com/${name}/${key}?X-Goog-Signature=fake&action=${o.action}`] }) }),
  });
  try {
    upload = await tenant.run(A, () => gcs.gcsProvider.directUpload({ fake: 'db' }, { path: '/Cases/Doe', filename: 'scan 1.pdf' }, { contentType: 'application/pdf' }));
  } finally {
    gcs._test.setStorage(null);
  }
});

describe('d5_bucket.sh CORS rule ↔ gcsDocumentProvider.directUpload', () => {
  test('the provider answered an upload with a method and at least the content type', () => {
    expect(typeof upload.method).toBe('string');
    expect(Object.keys(upload.headers).length).toBeGreaterThan(0);
    expect(lower(Object.keys(upload.headers))).toContain('content-type');
  });

  test('the upload\'s method is one the rule allows', () => {
    expect(shellList('CORS_METHODS')).toContain(upload.method);
  });

  test('every header the upload sends is in the rule\'s responseHeader list', () => {
    const allowed = lower(shellList('CORS_HEADERS'));
    const missing = lower(Object.keys(upload.headers)).filter((h) => !allowed.includes(h));
    expect(missing).toEqual([]);
  });

  test('verify\'s preflight asks for every header the upload sends, and for nothing the rule lacks', () => {
    const asked = shellList('UPLOAD_HEADERS');
    expect(asked).toEqual(lower(asked));                               // as a browser writes them
    expect(lower(Object.keys(upload.headers)).filter((h) => !asked.includes(h))).toEqual([]);
    const allowed = lower(shellList('CORS_HEADERS'));
    expect(asked.filter((h) => !allowed.includes(h))).toEqual([]);
  });
});
