/**
 * storage-seam D5 — the GCS provider against a REAL bucket (gated; skipped in CI).
 *
 * tests/gcsDocumentProvider.test.js proves the provider's logic over a fake
 * client. A fake cannot show what Google does with a signed URL: whether the
 * headers the provider signs are the headers a browser must send, whether
 * `x-goog-if-generation-match: 0` really refuses a second write, what the
 * bucket's CORS rule answers a preflight, and whether a signed size cap is
 * enforced. This suite asks Google.
 *
 * It runs only when these are set:
 *   YC_TEST_GCS_BUCKET  a TEST bucket made by scripts/storageSeam/d5_bucket.sh.
 *                       Its name must start `lsg-yc-docs-twin`: this suite
 *                       writes and deletes objects, so it refuses any name a
 *                       firm's bucket could have.
 *   YC_TEST_GCS_SA      the service account to act as (the app's runtime
 *                       account). The developer's own Google login
 *                       (`gcloud auth application-default login`) must hold
 *                       roles/iam.serviceAccountTokenCreator on it: a user
 *                       login cannot sign a URL, the service account can.
 *   NODE_OPTIONS=--experimental-vm-modules  also required: the Google client
 *                       loads part of itself with import(), which jest's
 *                       module sandbox refuses without it (plain node, and so
 *                       the server, needs no flag).
 *   YC_TEST_GCS_ORIGIN  optional; the origin the preflight is sent from
 *                       (default https://app.4lsg.com). The bucket's rule allows
 *                       ANY origin (Fred, 2026-12-29: the signed URL is the
 *                       permission), and Google answers such a rule with
 *                       `access-control-allow-origin: *`, read on the bucket.
 *
 * Every object it makes is under a key the provider minted (doc/<uuid>) and is
 * deleted in afterAll; the bucket's 30-day soft delete keeps them recoverable.
 * Nothing here opens a database: startup/db is a stub.
 *
 * Every network call is bounded (AbortSignal.timeout / the provider's own
 * limits), so a dead network fails the suite instead of hanging it.
 */
'use strict';

jest.mock('../startup/db', () => ({ __pool: 'main', query: async () => [[]] }));

const TWIN_BUCKET = /^lsg-yc-docs-twin[a-z0-9-]{0,40}$/;
const SA_SHAPE = /^[a-z0-9-]+@[a-z0-9.-]+\.gserviceaccount\.com$/;

function gate(env) {
  const bucket = env.YC_TEST_GCS_BUCKET || '';
  const sa = env.YC_TEST_GCS_SA || '';
  if (!bucket && !sa) return { ok: false, reason: null };
  if (!TWIN_BUCKET.test(bucket)) return { ok: false, reason: 'YC_TEST_GCS_BUCKET is not a test bucket (lsg-yc-docs-twin…)' };
  if (!SA_SHAPE.test(sa)) return { ok: false, reason: 'YC_TEST_GCS_SA is not a service account address' };
  // The Google client loads part of itself with import(), which jest's module sandbox refuses without this flag.
  if (!/--experimental-vm-modules/.test(env.NODE_OPTIONS || '')) return { ok: false, reason: 'NODE_OPTIONS lacks --experimental-vm-modules (the Google client cannot load inside jest without it)' };
  const origin = env.YC_TEST_GCS_ORIGIN || 'https://app.4lsg.com';
  if (!/^https:\/\/[a-z0-9.-]+$/.test(origin)) return { ok: false, reason: 'YC_TEST_GCS_ORIGIN is not an https origin' };
  return { ok: true, bucket, sa, origin };
}

const G = gate(process.env);
if (!G.ok && G.reason) console.warn(`[gcsDocumentProvider.gcs] ${G.reason} — suite skipped, nothing contacted`);

describe('the gate itself (always runs)', () => {
  test('unset → skipped without a reason; a firm-shaped bucket, a bad account or a bad origin → refused', () => {
    expect(gate({})).toEqual({ ok: false, reason: null });
    const sa = 'x-compute@developer.gserviceaccount.com';
    const NODE_OPTIONS = '--experimental-vm-modules';
    expect(gate({ NODE_OPTIONS, YC_TEST_GCS_BUCKET: 'lsg-yc-docs-4lsg', YC_TEST_GCS_SA: sa }).ok).toBe(false);
    expect(gate({ NODE_OPTIONS, YC_TEST_GCS_BUCKET: 'lsg-yc-docs-twin1' }).ok).toBe(false);
    expect(gate({ NODE_OPTIONS, YC_TEST_GCS_BUCKET: 'lsg-yc-docs-twin1', YC_TEST_GCS_SA: 'fred@example.com' }).ok).toBe(false);
    expect(gate({ NODE_OPTIONS, YC_TEST_GCS_BUCKET: 'lsg-yc-docs-twin1', YC_TEST_GCS_SA: sa, YC_TEST_GCS_ORIGIN: 'http://x.example' }).ok).toBe(false);
    expect(gate({ YC_TEST_GCS_BUCKET: 'lsg-yc-docs-twin1', YC_TEST_GCS_SA: sa }).ok).toBe(false);
    expect(gate({ NODE_OPTIONS, YC_TEST_GCS_BUCKET: 'lsg-yc-docs-twin1', YC_TEST_GCS_SA: sa }))
      .toEqual({ ok: true, bucket: 'lsg-yc-docs-twin1', sa, origin: 'https://app.4lsg.com' });
  });
});

const gated = G.ok ? describe : describe.skip;
const NET_MS = 30000;
const net = () => AbortSignal.timeout(NET_MS);
// A request that does not match its signature: Google answered 400 for a signed header left out (measured 2026-12-28); 403 is its other refusal.
const REFUSED = [400, 403];

gated('gcsDocumentProvider against a real bucket', () => {
  jest.setTimeout(120000);

  const DB = { fake: 'db' };
  const made = [];           // keys to delete
  let gcs, tenant, A, NOWHERE, storage;
  const P = () => gcs.gcsProvider;
  const as = (fn) => tenant.run(A, fn);
  const put = (u, body, headers) => fetch(u.url, { method: u.method, headers: headers || u.headers, body, signal: net() });

  beforeAll(async () => {
    const { Storage } = require('@google-cloud/storage');
    const { GoogleAuth, Impersonated } = require('google-auth-library');
    const sourceClient = await new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] }).getClient();
    const authClient = new Impersonated({
      sourceClient, targetPrincipal: G.sa, lifetime: 600, delegates: [],
      targetScopes: ['https://www.googleapis.com/auth/cloud-platform'],
    });
    storage = new Storage({ authClient });

    // Tenant 1's bucket is the service's environment (DOC_BUCKET), read when lib/tenant.js loads; a registry
    // tenant's is its record. NOWHERE names a bucket that does not exist.
    const before = process.env.DOC_BUCKET;
    process.env.DOC_BUCKET = G.bucket;
    tenant = require('../lib/tenant');
    if (before === undefined) delete process.env.DOC_BUCKET; else process.env.DOC_BUCKET = before;
    gcs = require('../services/gcsDocumentProvider');
    A = tenant.implicit();
    NOWHERE = tenant._test({ add: { id: 2, slug: 'nowhere', record: { docBucket: 'lsg-yc-docs-twin-absent-q7x2k9v4m1' } } });
    gcs._test.setStorage(storage);
  });

  afterAll(async () => {
    if (!gcs) return;
    const left = [];
    for (const key of made) {
      try { await as(() => P().remove(DB, key)); } catch (e) { if (!P().isNotFound(e)) left.push(`${key}: ${e.message}`); }
    }
    // Read back: a delete is judged by the object being gone, not by the call returning.
    for (const key of made) {
      const e = await as(() => P().stat(DB, key)).then(() => null, (x) => x);
      if (!e) left.push(`${key}: still there after its delete`);
      else if (!P().isNotFound(e)) left.push(`${key}: ${e.message}`);
    }
    gcs._test.setStorage(null);
    if (left.length) throw new Error(`objects left in ${G.bucket}: ${left.join('; ')}`);
  });

  test('upload → stat → download → signed view URL → remove, on the real bucket', async () => {
    const body = Buffer.from(`twin ${Date.now()} — é\n`);
    const e = await as(() => P().upload(DB, { path: '/Cases/Doe, Jane/Docket/note é.txt' }, body, { contentType: 'text/plain' }));
    made.push(e.id);
    expect(e.id).toMatch(/^doc\/[0-9a-f-]{36}$/);
    expect(e.size).toBe(body.length);
    expect([e.content_type, e.mime]).toEqual(['text/plain', 'text/plain']);
    // no type given: the provider stores the one the NAME calls for, and Google serves it under a name with ' ( ) in it
    const byName = await as(() => P().upload(DB, { path: "/Cases/Doe, Jane/Docket/O'Brien (1).pdf" }, '%PDF-1.4\n'));
    made.push(byName.id);
    expect(byName.mime).toBe('application/pdf');
    const named = await fetch((await as(() => P().tempViewUrl(DB, byName.id, { filename: "O'Brien (1).pdf" }))).url, { signal: net() });
    expect([named.status, named.headers.get('content-type'), named.headers.get('content-disposition'), named.headers.get('x-content-type-options')]).toEqual([200, 'application/pdf', "inline; filename*=UTF-8''O%27Brien%20%281%29.pdf", null]);
    expect(e.rev).toMatch(/^\d+$/);
    expect(e.content_hash).toBe(`md5:${require('crypto').createHash('md5').update(body).digest('base64')}`);

    const st = await as(() => P().stat(DB, e.id));
    expect(st.size).toBe(body.length);
    expect(st.rev).toBe(e.rev);

    const dl = await as(() => P().download(DB, e.id));
    expect(Buffer.compare(dl.buffer, body)).toBe(0);

    // The labels the upload wrote, as Google stores them.
    const [meta] = await storage.bucket(G.bucket).file(e.id).getMetadata();
    expect(decodeURIComponent(meta.metadata['yc-path'])).toBe('/Cases/Doe, Jane/Docket/note é.txt');
    expect(decodeURIComponent(meta.metadata['yc-name'])).toBe('note é.txt');

    // An inline type opens inline, under the name we gave.
    const v = await as(() => P().tempViewUrl(DB, e.id, { filename: 'note é.txt' }));
    const r = await fetch(v.url, { signal: net() });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-disposition')).toBe("inline; filename*=UTF-8''note%20%C3%A9.txt");
    expect(Buffer.compare(Buffer.from(await r.arrayBuffer()), body)).toBe(0);
    // The object is NOT public: the same address without its signature is refused.
    const bare = await fetch(v.url.split('?')[0], { signal: net() });
    expect([401, 403]).toContain(bare.status);

    await as(() => P().remove(DB, e.id));
    const gone = await as(() => P().stat(DB, e.id)).then(() => null, (x) => x);
    expect(gone).toBeTruthy();
    expect(P().isNotFound(gone)).toBe(true);
  });

  test('a type that is not on the inline list is served as a download, as octet-stream', async () => {
    const e = await as(() => P().upload(DB, { path: '/x/page.html' }, '<script>1</script>', { contentType: 'text/html' }));
    made.push(e.id);
    const v = await as(() => P().tempViewUrl(DB, e.id, { filename: 'page.html' }));
    const r = await fetch(v.url, { signal: net() });
    expect(r.status).toBe(200);
    expect(r.headers.get('content-disposition')).toBe("attachment; filename*=UTF-8''page.html");
    expect(r.headers.get('content-type')).toBe('application/octet-stream');
  });

  test('directUpload: the returned method + headers are exactly what Google accepts; the URL creates the object once', async () => {
    const body = Buffer.from('%PDF-1.4 twin');
    const u = await as(() => P().directUpload(DB, { path: '/Cases/Doe', filename: 'scan 1.pdf' }, { contentType: 'application/pdf' }));
    made.push(u.externalId);
    expect(u.method).toBe('PUT');

    // A signed header left out, or changed, is refused — the browser must send them all, as given.
    for (const drop of Object.keys(u.headers).filter((h) => h.toLowerCase() !== 'content-type')) {
      const h = { ...u.headers }; delete h[drop];
      const r = await put(u, body, h);
      expect({ drop, refused: REFUSED.includes(r.status) }).toEqual({ drop, refused: true });
    }
    const wrongType = await put(u, body, { ...u.headers, 'Content-Type': 'text/html' });
    expect(REFUSED).toContain(wrongType.status);
    const notFound = await as(() => P().stat(DB, u.externalId)).then(() => null, (x) => x);
    expect(P().isNotFound(notFound)).toBe(true);           // none of the refusals stored anything

    const ok = await put(u, body);
    expect(ok.status).toBe(200);
    const st = await as(() => P().stat(DB, u.externalId));
    expect(st.size).toBe(body.length);
    expect(st.content_type).toBe('application/pdf');
    const [meta] = await storage.bucket(G.bucket).file(u.externalId).getMetadata();
    expect(decodeURIComponent(meta.metadata['yc-path'])).toBe('/Cases/Doe/scan 1.pdf');
    expect(decodeURIComponent(meta.metadata['yc-name'])).toBe('scan 1.pdf');

    // The same URL a second time: refused, and the first bytes stand.
    const again = await put(u, Buffer.from('other bytes'));
    expect(again.status).toBe(412);
    const dl = await as(() => P().download(DB, u.externalId));
    expect(Buffer.compare(dl.buffer, body)).toBe(0);
  });

  // D5c-2d: a client door's URL carries no path label.
  test('directUpload with pathLabel: false: Google takes the upload with the headers given, stores no yc-path, and refuses one that adds it', async () => {
    const body = Buffer.from('%PDF-1.4 twin, no path label');
    const u = await as(() => P().directUpload(DB, { path: '/Cases/Doe', filename: 'scan 2.pdf' }, { contentType: 'application/pdf', pathLabel: false }));
    made.push(u.externalId);
    expect(Object.keys(u.headers).map((h) => h.toLowerCase())).not.toContain('x-goog-meta-yc-path');

    const added = await put(u, body, { ...u.headers, 'x-goog-meta-yc-path': encodeURIComponent('/Cases/Doe/scan 2.pdf') });
    expect(REFUSED).toContain(added.status);               // a header that was not signed is not accepted

    const ok = await put(u, body);
    expect(ok.status).toBe(200);
    const st = await as(() => P().stat(DB, u.externalId));
    expect([st.size, st.content_type]).toEqual([body.length, 'application/pdf']);
    const [meta] = await storage.bucket(G.bucket).file(u.externalId).getMetadata();
    expect(meta.metadata['yc-path']).toBeUndefined();
    expect(decodeURIComponent(meta.metadata['yc-name'])).toBe('scan 2.pdf');
  });

  test("the bucket's CORS rule answers the browser's preflight for that upload, and the upload's own answer is readable by the page", async () => {
    const u = await as(() => P().directUpload(DB, { path: '/Cases/Doe', filename: 'c.pdf' }, { contentType: 'application/pdf' }));
    made.push(u.externalId);
    const asked = Object.keys(u.headers).map((h) => h.toLowerCase()).sort();
    const pre = await fetch(u.url, {
      method: 'OPTIONS', signal: net(),
      headers: { Origin: G.origin, 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': asked.join(',') },
    });
    expect(pre.status).toBe(200);
    expect(pre.headers.get('access-control-allow-origin')).toBe('*');
    expect((pre.headers.get('access-control-allow-methods') || '').split(',').map((s) => s.trim())).toContain('PUT');
    const allowed = (pre.headers.get('access-control-allow-headers') || '').split(',').map((s) => s.trim().toLowerCase());
    expect(asked.filter((h) => !allowed.includes(h))).toEqual([]);

    // an origin nobody ever named is answered the same way: a firm's own host needs no bucket change
    const other = await fetch(u.url, {
      method: 'OPTIONS', signal: net(),
      headers: { Origin: 'https://never-named.example', 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': asked.join(',') },
    });
    expect(other.status).toBe(200);
    expect(other.headers.get('access-control-allow-origin')).toBe('*');
    const otherAllowed = (other.headers.get('access-control-allow-headers') || '').split(',').map((s) => s.trim().toLowerCase());
    expect(asked.filter((h) => !otherAllowed.includes(h))).toEqual([]);

    const r = await fetch(u.url, { method: 'PUT', body: 'x', signal: net(), headers: { ...u.headers, Origin: G.origin } });
    expect(r.status).toBe(200);
    expect(r.headers.get('access-control-allow-origin')).toBe('*');
  });

  test('the size cap directUpload signs is enforced by Google: a body over it is refused with nothing stored, one at it is taken', async () => {
    const u = await as(() => P().directUpload(DB, { path: '/twin', filename: 'cap.txt' }, { contentType: 'text/plain', maxBytes: 10 }));
    made.push(u.externalId);
    expect([u.maxBytes, u.headers['x-goog-content-length-range']]).toEqual([10, '0,10']);
    const big = await put(u, 'x'.repeat(11));
    expect(big.status).toBe(400);
    const absent = await as(() => P().stat(DB, u.externalId)).then(() => null, (x) => x);
    expect(P().isNotFound(absent)).toBe(true);
    // the cap is part of the signature: a browser that sends a larger one, or none, is refused
    const { 'x-goog-content-length-range': _cap, ...without } = u.headers;
    expect((await put(u, 'x', without)).status).toBe(400);
    expect((await put(u, 'x', { ...u.headers, 'x-goog-content-length-range': '0,1000' })).status).toBe(403);
    const small = await put(u, 'x'.repeat(10));
    expect(small.status).toBe(200);

    const pre = await fetch(u.url, {
      method: 'OPTIONS', signal: net(),
      headers: { Origin: G.origin, 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': Object.keys(u.headers).map((h) => h.toLowerCase()).join(',') },
    });
    const allowed = (pre.headers.get('access-control-allow-headers') || '').split(',').map((s) => s.trim().toLowerCase());
    expect(allowed).toContain('x-goog-content-length-range');
  });

  test('a bucket that does not exist answers 404 like a missing object, and is never taken for one', async () => {
    const key = gcs.mintKey();
    const there = (fn) => tenant.run(NOWHERE, fn);
    for (const [name, op] of Object.entries({
      stat: () => P().stat(DB, key), download: () => P().download(DB, key), remove: () => P().remove(DB, key),
      tempViewUrl: () => P().tempViewUrl(DB, key), move: () => P().move(DB, key, '/a/b.pdf'), rename: () => P().rename(DB, key, 'b.pdf'), upload: () => P().upload(DB, { path: '/twin/x.txt' }, 'x'),
    })) {
      const e = await there(op).then(() => null, (x) => x);
      expect([name, e && e.code, e && P().isNotFound(e), e && P().isTransient(e)]).toEqual([name, 'STORAGE_GCS_BUCKET_MISSING', false, false]);
    }
  });

  test('a key that was never written: stat, download, move, rename and remove all fail as not-found', async () => {
    const key = gcs.mintKey();
    for (const op of [
      () => P().stat(DB, key), () => P().download(DB, key), () => P().move(DB, key, '/a/b.pdf'),
      () => P().rename(DB, key, 'b.pdf'), () => P().remove(DB, key), () => P().tempViewUrl(DB, key),
    ]) {
      const e = await as(op).then(() => null, (x) => x);
      expect(e).toBeTruthy();
      expect(P().isNotFound(e)).toBe(true);
      expect(P().isTransient(e)).toBe(false);
    }
  });
});
