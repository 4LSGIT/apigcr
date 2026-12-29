/**
 * storage-seam D5a — services/gcsDocumentProvider.js, the app-owned storage
 * provider (ref/DOCUMENTS_V3_DESIGN.md §2 class B).
 *
 * The provider, lib/firmConfig, lib/tenant and lib/tenantDb are REAL. The one
 * thing faked is the Google library client, at the provider's own seam
 * (_test.setStorage): a bucket-per-name object map that records every call.
 * A fake cannot prove what Google accepts (the signed PUT's headers, the
 * generation precondition) — that is the gated real-bucket twin's job once a
 * test bucket exists; this suite pins what the provider ASKS for and, above
 * all, WHOSE bucket it asks.
 *
 * startup/db is a stub: nothing here can open a pool.
 */
'use strict';

jest.mock('../startup/db', () => ({ __pool: 'main', query: async () => [[]] }));

let tenant, fc, gcs, P, A, B, C, world;

function fakeStorage() {
  const buckets = new Map();   // name → Map(key → { buf, meta })
  const calls = [];
  let gen = 1000;
  const fail = {};
  const boom = (code, message) => Object.assign(new Error(message || `fake gcs ${code}`), { code });
  const bucket = (name) => {
    if (!buckets.has(name)) buckets.set(name, new Map());
    const objects = buckets.get(name);
    return {
      file(key) {
        const need = () => { const o = objects.get(key); if (!o) throw boom(404, 'No such object'); return o; };
        const self = {
          metadata: {},
          async save(content, opts = {}) {
            calls.push({ op: 'save', bucket: name, key, opts });
            if (fail.save === 'hang') return new Promise(() => {});
            if (fail.save === 'socket') throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
            if (fail.save && fail.save !== 'lost') throw boom(fail.save);
            const pre = opts.preconditionOpts && opts.preconditionOpts.ifGenerationMatch;
            if (pre === 0 && objects.has(key)) throw boom(412, 'conditionNotMet');
            const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
            objects.set(key, { buf, meta: {
              size: String(buf.length), contentType: opts.contentType, generation: String(++gen),
              md5Hash: require('crypto').createHash('md5').update(buf).digest('base64'),
              updated: '2026-12-25T10:00:00.000Z', metadata: (opts.metadata && opts.metadata.metadata) || {},
            } });
            // the library retried a write whose first answer was lost: the object is there, the caller sees 412
            if (fail.save === 'lost') { if (fail.lostBytes) objects.get(key).meta.md5Hash = 'b3RoZXI='; throw boom(412, 'conditionNotMet'); }
            self.metadata = objects.get(key).meta;         // as the library does: the save's own answer
          },
          async getMetadata() { calls.push({ op: 'getMetadata', bucket: name, key }); if (fail.meta) throw boom(fail.meta); return [need().meta]; },
          async download() { calls.push({ op: 'download', bucket: name, key }); return [need().buf]; },
          async delete() { calls.push({ op: 'delete', bucket: name, key }); need(); objects.delete(key); return [{}]; },
          async getSignedUrl(o) {
            calls.push({ op: 'sign', bucket: name, key, o });
            if (fail.sign === 'hang') return new Promise(() => {});
            return [`https://storage.googleapis.com/${name}/${key}?X-Goog-Signature=fake&action=${o.action}`];
          },
        };
        return self;
      },
    };
  };
  return { storage: { bucket }, buckets, calls, fail };
}

/** A settings handle answering one tenant's rows. */
const settings = (rows) => ({ query: async () => [rows] });
const inTenant = (t, fn) => tenant.run(t, fn);
const DB = { fake: 'db' };   // not a tenantDb handle (a transaction connection is not one either): the ambient tenant names whose call it is
const KEY = /^doc\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const ENV_BEFORE = process.env.DOC_BUCKET;
afterAll(() => { if (ENV_BEFORE === undefined) delete process.env.DOC_BUCKET; else process.env.DOC_BUCKET = ENV_BEFORE; });

beforeEach(async () => {
  jest.resetModules();
  process.env.DOC_BUCKET = 'lsg-yc-docs-one';   // tenant 1's bucket is the service's environment, read when lib/tenant.js loads
  tenant = require('../lib/tenant');
  fc = require('../lib/firmConfig');
  gcs = require('../services/gcsDocumentProvider');
  P = gcs.gcsProvider;
  A = tenant.implicit();
  B = tenant._test({ add: { id: 2, slug: 'second' } });
  C = tenant._test({ add: { id: 3, slug: 'third' } });
  // The bucket is the REGISTRY's (lib/tenantDb.js docBucketFor): a record field, never a setting.
  tenant._test({ setRecord: [B, { docBucket: 'lsg-yc-docs-two' }] });
  fc._test({ db: settings([{ key: 'storage_gcs_bucket', value: 'lsg-yc-docs-from-a-setting' }]), tenant: A });   // a leftover row is never read
  fc._test({ db: settings([]), tenant: B });
  fc._test({ db: settings([{ key: 'app_url', value: 'https://three.example.test' }]), tenant: C });
  await fc.ensureLoaded(A); await fc.ensureLoaded(B); await fc.ensureLoaded(C);
  world = fakeStorage();
  gcs._test.setStorage(world.storage);
});
afterEach(() => { gcs._test.setStorage(null); });

describe('whose bucket — one per tenant, never a default', () => {
  test('each tenant\'s call goes to its own bucket, and the other bucket is never touched', async () => {
    const a = await inTenant(A, () => P.upload(DB, { path: '/Cases/Doe/a.pdf' }, Buffer.from('AAA')));
    const b = await inTenant(B, () => P.upload(DB, { path: '/Cases/Doe/a.pdf' }, Buffer.from('BBBB')));
    expect([...world.buckets.keys()].sort()).toEqual(['lsg-yc-docs-one', 'lsg-yc-docs-two']);
    expect([...world.buckets.get('lsg-yc-docs-one').keys()]).toEqual([a.id]);
    expect([...world.buckets.get('lsg-yc-docs-two').keys()]).toEqual([b.id]);
    // tenant B cannot read tenant A's key: it asks its OWN bucket and gets a not-found
    const miss = await inTenant(B, () => P.stat(DB, a.id)).catch((e) => e);
    expect(P.isNotFound(miss)).toBe(true);
    expect(world.calls.filter((c) => c.bucket === 'lsg-yc-docs-one' && c.op === 'getMetadata')).toHaveLength(0);   // B's miss never asked A's bucket
    expect((await inTenant(A, () => P.download(DB, a.id))).buffer.toString()).toBe('AAA');
  });

  test('a tenant with no row is refused before any library call — every public operation', async () => {
    const key = gcs.mintKey();
    const ops = {
      stat: () => P.stat(DB, key), tempViewUrl: () => P.tempViewUrl(DB, key), download: () => P.download(DB, key),
      move: () => P.move(DB, key, '/x/y'), rename: () => P.rename(DB, key, 'y'), remove: () => P.remove(DB, key),
      upload: () => P.upload(DB, { path: '/x/y' }, 'z'), ensureFolder: () => P.ensureFolder(DB, { path: '/x' }),
      directUpload: () => P.directUpload(DB, { path: '/x', filename: 'y' }), context: () => P.context(DB),
    };
    for (const [name, op] of Object.entries(ops)) {
      const e = await inTenant(C, async () => op()).catch((x) => x);
      expect([name, e && e.code]).toEqual([name, 'STORAGE_GCS_BUCKET_UNSET']);
    }
    expect(world.calls).toEqual([]);
    expect(world.buckets.size).toBe(0);
  });

  test('no ambient tenant with several tenants is NO_TENANT — it never picks one', async () => {
    const e = await Promise.resolve().then(() => P.upload(DB, { path: '/x/y' }, 'z')).catch((x) => x);
    expect(e.code).toBe('NO_TENANT');
    expect(world.calls).toEqual([]);
  });

  test('the tenant is read before the first await: a call made in A and awaited from B is A\'s', async () => {
    const pending = inTenant(A, () => P.directUpload(DB, { path: '/x', filename: 'y.pdf' }));
    const r = await inTenant(B, () => pending);
    expect(world.calls.map((c) => c.bucket)).toEqual(['lsg-yc-docs-one']);
    expect(r.url).toContain('/lsg-yc-docs-one/');
  });

  test('a real db handle names its tenant by itself, and a handle used inside ANOTHER tenant is refused', async () => {
    const hA = require('../lib/tenantDb').getDb(A);       // the implicit tenant's pool (the stub), tagged as A's
    expect(await P.context(hA)).toEqual({ bucket: 'lsg-yc-docs-one' });   // no ambient, three tenants: the handle answers
    const e = await inTenant(B, async () => P.context(hA)).catch((x) => x);
    expect(e.code).toBe('TENANT_MISMATCH');
    expect(world.calls).toEqual([]);
  });

  test('with ONE tenant in the registry and nothing naming it, the call is still refused (strict): no only-tenant convenience', async () => {
    jest.resetModules();
    const t1 = require('../lib/tenant'), fc1 = require('../lib/firmConfig'), g1 = require('../services/gcsDocumentProvider');
    const only = t1.implicit();
    const w = fakeStorage(); g1._test.setStorage(w.storage);
    const e = await Promise.resolve().then(() => g1.gcsProvider.context(DB)).catch((x) => x);
    expect(e.code).toBe('NO_TENANT');
    expect(await t1.run(only, () => g1.gcsProvider.context(DB))).toEqual({ bucket: 'lsg-yc-docs-one' });
    expect(w.calls).toEqual([]);
  });

  test('EVERY operation reads its tenant before its first await: started in A, awaited from B, it is A\'s bucket', async () => {
    const e = await inTenant(A, () => P.upload(DB, { path: '/x/a.pdf' }, 'hi'));
    const ops = {
      stat: () => P.stat(DB, e.id), tempViewUrl: () => P.tempViewUrl(DB, e.id), download: () => P.download(DB, e.id),
      move: () => P.move(DB, e.id, '/x/y'), rename: () => P.rename(DB, e.id, 'y'),
      upload: () => P.upload(DB, { path: '/x/y' }, 'z'), ensureFolder: () => P.ensureFolder(DB, { path: '/x' }),
      directUpload: () => P.directUpload(DB, { path: '/x', filename: 'y' }), context: () => P.context(DB),
      remove: () => P.remove(DB, e.id),
    };
    for (const [name, op] of Object.entries(ops)) {
      const pending = inTenant(A, () => op());           // the call is MADE in A …
      const r = await inTenant(B, () => pending.then((x) => x, (x) => x));   // … and awaited from B
      expect([name, r instanceof Error ? r.code || r.message : 'ok']).toEqual([name, 'ok']);
    }
    expect([...new Set(world.calls.map((c) => c.bucket))]).toEqual(['lsg-yc-docs-one']);
    expect(world.buckets.has('lsg-yc-docs-two')).toBe(false);
  });

  test('a bucket the CALLER names is never read, and a value that is not a platform bucket name is refused', async () => {
    const e = await inTenant(A, () => P.upload(DB, { path: '/x/a.pdf', bucket: 'lsg-yc-docs-two' }, 'hi', { bucket: 'lsg-yc-docs-two' }));
    await inTenant(A, () => P.stat(DB, e.id, { bucket: 'lsg-yc-docs-two' }));
    await inTenant(A, () => P.directUpload(DB, { path: '/x', filename: 'y', bucket: 'lsg-yc-docs-two' }, { bucket: 'lsg-yc-docs-two' }));
    expect([...new Set(world.calls.map((c) => c.bucket))]).toEqual(['lsg-yc-docs-one']);
    const before = world.calls.length;
    for (const bad of ['some-other-bucket', 'lsg-yc-docs-', 'lsg-yc-docs-x-', 'LSG-YC-DOCS-ONE', 'lsg-yc-docs-a/b', 'gs://lsg-yc-docs-one', 'lsg-yc-docs-one\nx', `lsg-yc-docs-${'a'.repeat(52)}`]) {
      tenant._test({ setRecord: [C, { docBucket: bad }] });
      const err = await inTenant(C, async () => P.context(DB)).catch((x) => x);
      expect([bad, err && err.code]).toEqual([bad, 'STORAGE_GCS_BUCKET_INVALID']);
    }
    tenant._test({ setRecord: [C, { docBucket: `lsg-yc-docs-${'a'.repeat(51)}` }] });   // 63 in all: the longest GCS allows
    expect((await inTenant(C, () => P.context(DB))).bucket).toHaveLength(63);
    expect(world.calls.length).toBe(before);
  });

  test('the name is the registry\'s alone: no setting of that name exists, a leftover row is never read, and a tenant with none is refused', async () => {
    expect(fc.REGISTRY.storage_gcs_bucket).toBeUndefined();
    expect(require('../lib/settingsRegistry').get('storage_gcs_bucket')).toBeFalsy();
    const src = require('fs').readFileSync(require.resolve('../services/gcsDocumentProvider'), 'utf8');
    expect(src).not.toMatch(/firmConfig|cfgFor|process\.env/);
    expect(src.match(/docBucketFor\(/g)).toHaveLength(1);
    // C has a record and no bucket; a tenant whose record is gone has none either; '' and a non-string are no name
    for (const rec of [{ docBucket: null }, {}, { docBucket: '' }, null]) {
      tenant._test({ setRecord: [C, rec] });
      const err = await inTenant(C, async () => P.context(DB)).catch((x) => x);
      expect([JSON.stringify(rec), err && err.code]).toEqual([JSON.stringify(rec), 'STORAGE_GCS_BUCKET_UNSET']);
    }
    tenant._test({ setRecord: [C, { docBucket: ['lsg-yc-docs-one'] }] });
    expect((await inTenant(C, async () => P.context(DB)).catch((x) => x)).code).toBe('STORAGE_GCS_BUCKET_INVALID');
    expect(world.calls).toEqual([]);
  });
});

describe('not reachable: no firm can select it', () => {
  test('the seam does not register it and the storage_provider setting does not offer it', () => {
    const sources = require('../services/documentSourceService');
    expect(sources.list()).toEqual(['dropbox']);
    expect(() => sources.get('gcs')).toThrow(/unknown document source/);
    expect(require('../lib/settingsRegistry').get('storage_provider').options).toEqual(['dropbox']);
    expect(inTenant(A, () => sources._setConfigured('gcs'))).toBe(false);
    expect(inTenant(A, () => sources.configured())).toBe('dropbox');
    const src = require('fs').readFileSync(require.resolve('../services/documentSourceService'), 'utf8');
    expect(src).not.toMatch(/gcsDocumentProvider/);
  });
});

describe('bytes get an opaque key; the path is the caller\'s', () => {
  test('upload: a new doc/<uuid> key, never an overwrite, the entry in the seam\'s shape, the first path as a label', async () => {
    const e = await inTenant(A, () => P.upload(DB, { folder: '/  Cases/ Doe, Jane', subfolder: 'Docket', name: 'Order #1 (final).pdf' }, Buffer.from('hello'), { contentType: 'application/pdf' }));
    expect(e.id).toMatch(KEY);
    expect(e).toEqual({
      '.tag': 'file', id: e.id, name: 'Order #1 (final).pdf',
      path_display: '/  Cases/ Doe, Jane/Docket/Order #1 (final).pdf', path_lower: '/  cases/ doe, jane/docket/order #1 (final).pdf',
      size: 5, server_modified: '2026-12-25T10:00:00.000Z', client_modified: '2026-12-25T10:00:00.000Z',
      content_hash: `md5:${require('crypto').createHash('md5').update('hello').digest('base64')}`,
      content_type: 'application/pdf', mime: 'application/pdf', rev: '1001',
    });
    const save = world.calls.find((c) => c.op === 'save');
    expect(save.opts).toEqual({
      resumable: false, timeout: 60000, contentType: 'application/pdf', preconditionOpts: { ifGenerationMatch: 0 },
      metadata: { metadata: { 'yc-path': encodeURIComponent('/  Cases/ Doe, Jane/Docket/Order #1 (final).pdf'), 'yc-name': encodeURIComponent('Order #1 (final).pdf') } },
    });
    const again = await inTenant(A, () => P.upload(DB, { path: '/  Cases/ Doe, Jane/Docket/Order #1 (final).pdf' }, 'other'));
    expect(again.id).not.toBe(e.id);                       // the same logical path twice is two objects
    expect(world.buckets.get('lsg-yc-docs-one').size).toBe(2);
    // no type given: the provider chooses by the NAME, and only among the types it will show inline
    expect([again.content_type, again.mime]).toEqual(['application/pdf', 'application/pdf']);
    const typed = async (name, contentType) => (await inTenant(A, () => P.upload(DB, { path: `/x/${name}` }, 'z', contentType ? { contentType } : {}))).mime;
    const BIN = 'application/octet-stream';
    for (const [name, want] of [['a.PDF', 'application/pdf'], ['b.png', 'image/png'], ['c.jpg', 'image/jpeg'], ['c.JPeG', 'image/jpeg'], ['d.gif', 'image/gif'], ['e.webp', 'image/webp'], ['v1.2 scan.pdf', 'application/pdf'],
      ['f.txt', BIN], ['g.html', BIN], ['h.svg', BIN], ['i.pdf.exe', BIN], ['noext', BIN], ['.pdf', BIN], ['j.', BIN], ['k.constructor', BIN], ['l.docx', BIN]]) {
      expect([name, await typed(name)]).toEqual([name, want]);
    }
    expect(await typed('m.pdf', 'text/csv')).toBe('text/csv');   // a caller that names a type is taken at its word
    world.calls.length = 0;
    await inTenant(A, () => P.upload(DB, { path: '/x/first.pdf' }, 'a')); await inTenant(A, () => P.upload(DB, { path: '/x/second.pdf' }, 'b'));
    expect(world.calls.map((c) => c.op)).toEqual(['save', 'save']);   // the entry is the save's own answer: no second call that could fail after the bytes are stored
  });

  test('upload: a retried write whose first answer was lost (412) is OURS when the stored digest is the content\'s, and a taken key when it is not', async () => {
    world.fail.save = 'lost';
    const e = await inTenant(A, () => P.upload(DB, { path: '/x/a.pdf' }, Buffer.from('hello')));
    expect(e.id).toMatch(KEY);
    expect(e.content_hash).toBe(`md5:${require('crypto').createHash('md5').update('hello').digest('base64')}`);
    expect([...world.buckets.get('lsg-yc-docs-one').keys()]).toEqual([e.id]);
    world.fail.lostBytes = true;
    const taken = await inTenant(A, () => P.upload(DB, { path: '/x/b.pdf' }, Buffer.from('hello'))).catch((x) => x);
    expect([taken.code, taken.status, P.isTransient(taken), P.isNotFound(taken)]).toEqual(['STORAGE_GCS_KEY_TAKEN', 412, false, false]);
  });

  test('labels always decode: a long accented name is cut between characters, a lone surrogate does not throw', async () => {
    const long = 'é'.repeat(400) + '.pdf';
    await inTenant(A, () => P.upload(DB, { folder: '/x', name: 'x'.repeat(10) }, 'a'));
    const d = await inTenant(A, () => P.directUpload(DB, { path: '/x', filename: long }));
    const label = d.headers['x-goog-meta-yc-name'];
    expect(label.length).toBeLessThanOrEqual(1024);
    expect(label.length).toBeGreaterThan(1017);
    expect(long.startsWith(decodeURIComponent(label))).toBe(true);
    const odd = await inTenant(A, () => P.upload(DB, { folder: '/x', name: 'a\ud800b.pdf' }, 'a'));
    expect(odd.id).toMatch(KEY);
    expect(decodeURIComponent(world.calls.filter((c) => c.op === 'save').pop().opts.metadata.metadata['yc-name'])).toBe('a\ufffdb.pdf');
    const v = await inTenant(A, () => P.tempViewUrl(DB, odd.id, { filename: 'a\ud800b.pdf' }));
    expect(v.url).toContain(odd.id);
  });

  test('upload refuses what it cannot place: a human link, no name, a "/" in a name, an empty path, content that is not bytes', async () => {
    const bad = [
      [{ humanLink: 'https://x.example/y', name: 'a' }, 'STORAGE_NO_HUMAN_LINK'],
      [{ folder: '/x' }, 'STORAGE_GCS_BAD_DEST'], [{ folder: '/x', name: 'a/b' }, 'STORAGE_GCS_BAD_DEST'],
      [{ folder: 7, name: 'a' }, 'STORAGE_GCS_BAD_DEST'], [{ path: '//' }, 'STORAGE_GCS_BAD_DEST'], [{}, 'STORAGE_GCS_BAD_DEST'], [null, 'STORAGE_GCS_BAD_DEST'],
    ];
    for (const [dest, code] of bad) {
      expect((await inTenant(A, () => P.upload(DB, dest, 'x')).catch((x) => x)).code).toBe(code);
    }
    expect((await inTenant(A, () => P.upload(DB, { path: '/x/y' }, { not: 'bytes' })).catch((x) => x)).code).toBe('STORAGE_GCS_BAD_CONTENT');
    expect(world.calls).toEqual([]);
  });

  test('stat, download and tempViewUrl take a key this provider minted and nothing else', async () => {
    const e = await inTenant(A, () => P.upload(DB, { path: '/x/a.txt' }, 'hi'));
    const st = await inTenant(A, () => P.stat(DB, e.id));
    expect(st).toEqual({ ...e, name: null, path_display: null, path_lower: null });   // the bucket does not know where the database files a key
    const v = await inTenant(A, () => P.tempViewUrl(DB, e.id, { filename: 'a b.txt' }));
    expect(v.url).toContain(`/lsg-yc-docs-one/${e.id}`);
    expect(v.metadata.id).toBe(e.id);
    const sign = world.calls.find((c) => c.op === 'sign').o;
    // a .txt is stored generic by its name (the /raw rule): served as a download, never rendered
    expect([sign.version, sign.action, sign.responseDisposition, sign.responseType]).toEqual(['v4', 'read', "attachment; filename*=UTF-8''a%20b.txt", 'application/octet-stream']);
    // the name is an RFC 5987 value: ' ( ) * ! are encoded too
    await inTenant(A, () => P.tempViewUrl(DB, e.id, { filename: "O'Brien (1) *final*!.pdf" }));
    expect(world.calls.filter((c) => c.op === 'sign').pop().o.responseDisposition).toBe("attachment; filename*=UTF-8''O%27Brien%20%281%29%20%2Afinal%2A%21.pdf");
    // the list is the raw route's own, entry for entry
    const rawList = require('fs').readFileSync(require.resolve('../routes/api.documents.js'), 'utf8').match(/const RAW_INLINE_MIME = \{([^}]*)\}/)[1];
    const rawMap = Object.fromEntries([...rawList.matchAll(/(\w+):\s*'([^']+)'/g)].map((m) => [m[1], m[2]]));
    expect(Object.keys(rawMap).sort()).toEqual(['gif', 'jpeg', 'jpg', 'pdf', 'png', 'webp']);
    for (const [ext, type] of Object.entries(rawMap)) expect([ext, (await inTenant(A, () => P.upload(DB, { path: `/x/r.${ext}` }, 'z'))).mime]).toEqual([ext, type]);
    const shown = async (contentType, filename) => {
      const u = await inTenant(A, () => P.upload(DB, { path: '/x/f' }, 'hi', { contentType }));
      await inTenant(A, () => P.tempViewUrl(DB, u.id, filename ? { filename } : {}));
      const o = world.calls.filter((c) => c.op === 'sign').pop().o;
      return [o.responseDisposition, o.responseType];
    };
    expect(await shown('application/pdf', 'a.pdf')).toEqual(["inline; filename*=UTF-8''a.pdf", undefined]);
    expect(await shown('Image/PNG; x=1')).toEqual(['inline', undefined]);
    expect(await shown('text/html', 'a.html')).toEqual(["attachment; filename*=UTF-8''a.html", 'application/octet-stream']);
    expect(await shown('image/svg+xml')).toEqual(['attachment', 'application/octet-stream']);
    expect(sign.expires - Date.now()).toBeGreaterThan(3.9 * 3600 * 1000);
    expect(sign.expires - Date.now()).toBeLessThanOrEqual(4 * 3600 * 1000);
    for (const bad of ['/x/a.txt', 'doc/../other', 'id:abc', '', null, `${e.id}/x`, `x${e.id}`]) {
      for (const op of ['stat', 'download', 'tempViewUrl', 'remove']) {
        expect([op, bad, (await inTenant(A, () => P[op](DB, bad)).catch((x) => x)).code]).toEqual([op, bad, 'STORAGE_GCS_BAD_KEY']);
      }
    }
    expect((await inTenant(A, () => P.download(DB, { humanLink: 'https://x' })).catch((x) => x)).code).toBe('STORAGE_NO_HUMAN_LINK');
  });

  test('move and rename change NOTHING in the bucket and say so; a key that is gone fails there', async () => {
    const e = await inTenant(A, () => P.upload(DB, { path: '/x/a.txt' }, 'hi'));
    const before = world.calls.length;
    const mv = await inTenant(A, () => P.move(DB, e.id, '/  Closed//y/a.txt/', { autorename: true }));
    // the entry rides under `metadata`, the shape every provider answers a move in (the callers read moved.metadata)
    expect(Object.keys(mv).sort()).toEqual(['metadata', 'stored']);
    expect(mv).toMatchObject({ stored: 'unchanged', metadata: { id: e.id, path_display: '/  Closed/y/a.txt', path_lower: '/  closed/y/a.txt', name: 'a.txt', rev: e.rev } });
    const rn = await inTenant(A, () => P.rename(DB, e.id, 'b.txt'));
    expect(Object.keys(rn).sort()).toEqual(['metadata', 'stored']);
    expect(rn).toMatchObject({ stored: 'unchanged', metadata: { id: e.id, name: 'b.txt', path_display: null } });
    expect(world.calls.slice(before).map((c) => c.op)).toEqual(['getMetadata', 'getMetadata']);
    expect((await inTenant(A, () => P.rename(DB, e.id, 'a/b')).catch((x) => x)).code).toBe('STORAGE_GCS_BAD_DEST');
    expect((await inTenant(A, () => P.move(DB, e.id, '/')).catch((x) => x)).code).toBe('STORAGE_GCS_BAD_DEST');
    const gone = gcs.mintKey();
    expect(P.isNotFound(await inTenant(A, () => P.move(DB, gone, '/x/y')).catch((x) => x))).toBe(true);
    expect(P.isNotFound(await inTenant(A, () => P.rename(DB, gone, 'y')).catch((x) => x))).toBe(true);
  });

  test('remove deletes the object; a second remove is a not-found, not a success', async () => {
    const e = await inTenant(A, () => P.upload(DB, { path: '/x/a.txt' }, 'hi'));
    expect(await inTenant(A, () => P.remove(DB, e.id))).toEqual({ id: e.id, removed: true });
    expect(world.buckets.get('lsg-yc-docs-one').size).toBe(0);
    expect(P.isNotFound(await inTenant(A, () => P.remove(DB, e.id)).catch((x) => x))).toBe(true);
  });
});

describe('folders are a projection', () => {
  test('ensureFolder creates nothing and hands back the logical path, with NO handle (D5c-2b: a folder is not a stored thing; its binding is the path)', async () => {
    expect(await inTenant(A, () => P.ensureFolder(DB, { path: '/  Cases// Doe/' }, { subfolders: [' Docket', 'Drafts'], humanLink: true })))
      .toEqual({ externalId: null, path: '/  Cases/ Doe', existed: true, subfolders: ['/  Cases/ Doe/ Docket', '/  Cases/ Doe/Drafts'], humanLink: null });
    expect(await inTenant(A, () => P.ensureFolder(DB, { parent: '/Clients', name: 'Doe, Jane' })))
      .toMatchObject({ externalId: null, path: '/Clients/Doe, Jane', subfolders: [] });
    expect((await inTenant(A, () => P.ensureFolder(DB, { parent: '/Clients', name: 'a/b' })).catch((x) => x)).code).toBe('STORAGE_GCS_BAD_DEST');
    expect((await inTenant(A, () => P.ensureFolder(DB, {})).catch((x) => x)).code).toBe('STORAGE_GCS_BAD_DEST');
    expect(world.calls).toEqual([]);
  });

  test('normalizePath / joinPath: slashes only, whitespace never', () => {
    expect(P.normalizePath('  Law Office//   Cases/ x /')).toBe('/  Law Office/   Cases/ x ');
    expect([P.normalizePath('/'), P.normalizePath(''), P.normalizePath(null)]).toEqual(['', '', '']);
    expect(P.joinPath('/a/', undefined, '', 'b', 'c.pdf')).toBe('/a/b/c.pdf');
  });
});

describe('directUpload — the browser sends the bytes', () => {
  test('a signed PUT for a NEW key: create-once, the content type and labels signed in, the key handed back for the commit', async () => {
    const r = await inTenant(A, () => P.directUpload(DB, { path: '/  Cases/ Doe', subfolder: 'Client Uploads', filename: 'scan 1.pdf' }, { contentType: 'application/pdf', durationSec: 600 }));
    expect(r.externalId).toMatch(KEY);
    const labels = { 'x-goog-meta-yc-path': encodeURIComponent('/  Cases/ Doe/Client Uploads/scan 1.pdf'), 'x-goog-meta-yc-name': encodeURIComponent('scan 1.pdf') };
    expect(r).toEqual({
      url: `https://storage.googleapis.com/lsg-yc-docs-one/${r.externalId}?X-Goog-Signature=fake&action=write`,
      method: 'PUT', headers: { 'Content-Type': 'application/pdf', ...labels, 'x-goog-if-generation-match': '0', 'x-goog-content-length-range': '0,1073741824' },
      path: '/  Cases/ Doe/Client Uploads/scan 1.pdf', externalId: r.externalId, expiresInSec: 600, maxBytes: 1073741824,
    });
    const o = world.calls[0].o;
    expect([world.calls.length, world.calls[0].key, o.version, o.action, o.contentType]).toEqual([1, r.externalId, 'v4', 'write', 'application/pdf']);
    expect(o.extensionHeaders).toEqual({ ...labels, 'x-goog-if-generation-match': '0', 'x-goog-content-length-range': '0,1073741824' });
    expect(Math.round((o.expires - Date.now()) / 1000)).toBe(600);
    expect(world.buckets.get('lsg-yc-docs-one').size).toBe(0);   // nothing exists until the browser's PUT
  });

  // D5c-2d: a client's page reads these headers, and the folder's name is the client's own.
  test('pathLabel: false leaves the path label out of the headers AND of what is signed; the name label, the once-only rule and the size cap stay', async () => {
    const r = await inTenant(A, () => P.directUpload(DB, { path: '/Cases/Doe, Jane 24-12345', subfolder: 'Client Uploads', filename: 'scan 1.pdf' }, { pathLabel: false, maxBytes: 50 * 1024 * 1024 }));
    const want = { 'x-goog-meta-yc-name': encodeURIComponent('scan 1.pdf'), 'x-goog-if-generation-match': '0', 'x-goog-content-length-range': '0,52428800' };
    expect(r.headers).toEqual({ 'Content-Type': 'application/pdf', ...want });
    expect(world.calls[0].o.extensionHeaders).toEqual(want);
    expect(JSON.stringify([r.headers, r.url, world.calls[0].o.extensionHeaders])).not.toMatch(/Doe|Client%20Uploads|yc-path/);
    expect(r.path).toBe('/Cases/Doe, Jane 24-12345/Client Uploads/scan 1.pdf');   // the caller's own answer still names it
  });

  test('the path label is left out only by pathLabel === false: unset, true and any other value keep it', async () => {
    for (const pathLabel of [undefined, true, null, 0, 'false']) {
      world.calls.length = 0;
      const r = await inTenant(A, () => P.directUpload(DB, { path: '/x', filename: 'y.pdf' }, { pathLabel }));
      expect([String(pathLabel), r.headers['x-goog-meta-yc-path'], world.calls[0].o.extensionHeaders['x-goog-meta-yc-path']])
        .toEqual([String(pathLabel), encodeURIComponent('/x/y.pdf'), encodeURIComponent('/x/y.pdf')]);
    }
  });

  test('the type the browser must send is chosen by the file\'s NAME when the caller gives none, and signed', async () => {
    for (const [filename, want] of [['scan.pdf', 'application/pdf'], ['photo.JPG', 'image/jpeg'], ['page.html', 'application/octet-stream'], ['notes', 'application/octet-stream']]) {
      world.calls.length = 0;
      const u = await inTenant(A, () => P.directUpload(DB, { path: '/x', filename }));
      expect([filename, u.headers['Content-Type'], world.calls[0].o.contentType]).toEqual([filename, want, want]);
    }
  });

  test('the lifetime: 2 h by default, capped at 4 h, a nonsense value is the default', async () => {
    const ttl = async (durationSec) => (await inTenant(A, () => P.directUpload(DB, { folder: '/x', filename: 'y' }, { durationSec }))).expiresInSec;
    expect([await ttl(undefined), await ttl(99999999), await ttl(-5), await ttl('abc'), await ttl(60.9)]).toEqual([7200, 14400, 7200, 7200, 60]);
  });

  test('a human link or a missing filename is refused before signing', async () => {
    expect((await inTenant(A, () => P.directUpload(DB, { humanLink: 'https://x', filename: 'y' })).catch((x) => x)).code).toBe('STORAGE_NO_HUMAN_LINK');
    expect((await inTenant(A, () => P.directUpload(DB, { path: '/x' })).catch((x) => x)).code).toBe('STORAGE_GCS_BAD_DEST');
    expect((await inTenant(A, () => P.directUpload(DB, { path: '/x', filename: 'a/b' })).catch((x) => x)).code).toBe('STORAGE_GCS_BAD_DEST');
    expect(world.calls).toEqual([]);
  });
});

describe('what it declares and what it does not do', () => {
  test('capabilities, attribution, and a coded refusal for each thing an app-owned bucket has no use for', async () => {
    expect(P.capabilities).toEqual({ humanManaged: false, directUpload: true, humanLink: false, listChanges: false, changeNotify: false, importUrl: false });
    expect(Object.isFrozen(P.capabilities)).toBe(true);
    expect(P.attribution).toBe('link');
    const codes = {};
    for (const op of ['ensureSharedLink', 'resolveHumanLink', 'statHumanLink', 'listChanges', 'list', 'importUrl']) {
      codes[op] = (await inTenant(A, () => P[op](DB, 'x')).catch((x) => x)).code;
    }
    expect(codes).toEqual({
      ensureSharedLink: 'STORAGE_NO_HUMAN_LINK', resolveHumanLink: 'STORAGE_NO_HUMAN_LINK', statHumanLink: 'STORAGE_NO_HUMAN_LINK',
      listChanges: 'STORAGE_NO_CHANGE_FEED', list: 'STORAGE_NO_LISTING', importUrl: 'STORAGE_NO_IMPORT_URL',
    });
    expect(world.calls).toEqual([]);
  });

  test('every method the seam\'s Dropbox provider has, this one has too (a caller never meets undefined)', () => {
    const dropbox = require('../services/documentSourceService').dropboxProvider;
    const missing = Object.keys(dropbox).filter((k) => !(k in P));
    expect(missing).toEqual([]);
    expect(Object.keys(dropbox.nameRules).filter((k) => !(k in P.nameRules))).toEqual([]);
  });

  test('name rules: only "/" and control characters are refused, case matters, ends are trimmed as the writers trim them', () => {
    const r = P.nameRules;
    expect(r.canStore('Ch: 7 * "x" | y?')).toEqual({ ok: true });
    expect([r.canStore('a/b'), r.canStore('a\tb'), r.canStore(''), r.canStore('x'.repeat(256)), r.canStore('x'.repeat(255))]).toEqual([
      { ok: false, reason: 'illegal character' }, { ok: false, reason: 'illegal character' }, { ok: false, reason: 'empty' },
      { ok: false, reason: 'longer than 255 characters' }, { ok: true },
    ]);
    expect(r.validateName('a/b')).toEqual(r.canStore('a/b'));
    expect([r.trimEnd('Inc. .'), r.trimEnd('  a'), r.caseSensitive, r.duplicateNames]).toEqual(['Inc', '  a', true, 'allowed']);
    expect(require('../lib/storageFolderCheck').problem({ case: { active: { default: '/  Cases/ {{lfm_name}}: {{number}} ' } }, contact: null }, r)).toBeNull();
  });

  test('a bucket that is not there is never taken for a missing file: only Google\'s "No such object" is not-found', async () => {
    const e = await inTenant(A, () => P.upload(DB, { path: '/x/a.pdf' }, 'hi'));
    const gone = await inTenant(A, () => P.stat(DB, 'doc/00000000-0000-4000-8000-000000000000')).catch((x) => x);
    expect([gone.code, gone.status, P.isNotFound(gone)]).toEqual(['STORAGE_GCS', 404, true]);
    // what Google answers for every operation on a bucket that does not exist (read on the real service, 2026-12-29)
    const noBucket = () => Object.assign(new Error('The specified bucket does not exist.'), { code: 404 });
    const file = { getMetadata: async () => { throw noBucket(); }, download: async () => { throw noBucket(); }, delete: async () => { throw noBucket(); }, save: async () => { throw noBucket(); } };
    gcs._test.setStorage({ bucket: () => ({ file: () => file }) });
    const ops = { stat: () => P.stat(DB, e.id), tempViewUrl: () => P.tempViewUrl(DB, e.id), download: () => P.download(DB, e.id), remove: () => P.remove(DB, e.id), upload: () => P.upload(DB, { path: '/x/b.pdf' }, 'z'), move: () => P.move(DB, e.id, '/x/c.pdf'), rename: () => P.rename(DB, e.id, 'c.pdf') };
    for (const [name, op] of Object.entries(ops)) {
      const err = await inTenant(A, () => op()).then(() => 'no error', (x) => x);
      expect([name, err.code, err.status, P.isNotFound(err), P.isTransient(err), P.isNotFound(err.cause)]).toEqual([name, 'STORAGE_GCS_BUCKET_MISSING', null, false, false, false]);
      expect(err.message).toContain('The specified bucket does not exist.');
    }
    // a 404 in words this file does not know is not a missing object either
    file.getMetadata = async () => { throw Object.assign(new Error('Not Found'), { code: 404 }); };
    expect(P.isNotFound(await inTenant(A, () => P.stat(DB, e.id)).catch((x) => x))).toBe(false);
  });

  test('a signed upload carries a size cap the browser cannot raise: the default, or less when the caller asks', async () => {
    const GB = 1024 * 1024 * 1024;
    expect(gcs.UPLOAD_MAX_BYTES).toBe(GB);
    for (const [asked, cap] of [[undefined, GB], [5000, 5000], ['5000', 5000], [GB * 4, GB], [0, GB], [-1, GB], [1.5, GB], ['x', GB], [null, GB]]) {
      world.calls.length = 0;
      const u = await inTenant(A, () => P.directUpload(DB, { path: '/x', filename: 'y.pdf' }, { maxBytes: asked }));
      expect([String(asked), u.headers['x-goog-content-length-range'], u.maxBytes]).toEqual([String(asked), `0,${cap}`, cap]);
      // the header is SIGNED: it is in what the library was asked to sign, with the same value
      expect(world.calls.find((c) => c.op === 'sign').o.extensionHeaders['x-goog-content-length-range']).toBe(`0,${cap}`);
    }
  });

  test('error verdicts: 404 is not-found, 408/429/5xx and a timeout are transient, nothing is a cursor reset', async () => {
    const at = (code) => Object.assign(new Error('x'), { code });
    // not-found is only an error this provider wrapped as a missing OBJECT; a raw library 404 never is
    expect([404, 403, 412].map((c) => P.isNotFound(at(c)))).toEqual([false, false, false]);
    expect([404, 403, 412].map((c) => P.isNotFound(Object.assign(new Error('x'), { code: 'STORAGE_GCS', status: c })))).toEqual([true, false, false]);
    expect([null, undefined, {}, { status: 404 }, { code: 'STORAGE_GCS_BUCKET_MISSING', status: 404 }].map((e) => P.isNotFound(e))).toEqual([false, false, false, false, false]);
    expect([408, 429, 500, 503, 404, 403, 412].map((c) => P.isTransient(at(c)))).toEqual([true, true, true, true, false, false, false]);
    expect(P.isCursorReset(at(410))).toBe(false);
    // a socket failure has a WORD for a code, on the error or on what caused it
    expect(['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'ENOENT', 'STORAGE_GCS_BAD_KEY'].map((c) => P.isTransient(at(c)))).toEqual([true, true, true, false, false]);
    expect(P.isTransient(Object.assign(new Error('x'), { cause: at('ECONNRESET') }))).toBe(true);
    world.fail.save = 'socket';
    const sock = await inTenant(A, () => P.upload(DB, { path: '/x/y' }, 'z')).catch((x) => x);
    expect([sock.code, sock.status, P.isTransient(sock), P.isNotFound(sock)]).toEqual(['STORAGE_GCS', null, true, false]);
    world.fail.save = 503;
    const e = await inTenant(A, () => P.upload(DB, { path: '/x/y' }, 'z')).catch((x) => x);
    expect([e.code, e.status, P.isTransient(e), P.isNotFound(e)]).toEqual(['STORAGE_GCS', 503, true, false]);
    expect(e.message).toMatch(/^document storage \(gcs\): upload: /);
  });

  test('a library call that never answers is bounded, and reads as transient', async () => {
    jest.useFakeTimers();
    try {
      world.fail.sign = 'hang';
      const p = inTenant(A, () => P.directUpload(DB, { path: '/x', filename: 'y' })).catch((x) => x);
      await jest.advanceTimersByTimeAsync(60_001);
      const e = await p;
      expect([e.code, P.isTransient(e)]).toEqual(['STORAGE_GCS_TIMEOUT', true]);
      // an upload too: and the library's own request was given the same limit, so the write is not still running
      world.fail.save = 'hang';
      const up = inTenant(A, () => P.upload(DB, { path: '/x/y' }, 'z')).catch((x) => x);
      await jest.advanceTimersByTimeAsync(60_001);
      expect((await up).code).toBe('STORAGE_GCS_TIMEOUT');
      expect(world.calls.filter((c) => c.op === 'save').pop().opts.timeout).toBe(60000);
    } finally { jest.useRealTimers(); }
  });
});
