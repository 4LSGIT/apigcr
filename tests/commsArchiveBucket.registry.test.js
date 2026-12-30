// tests/commsArchiveBucket.registry.test.js
//
// Tenancy TB2 — the comms-archive bucket is the platform registry's, never a
// setting.
//
// The hole this closes: services/commsArchiveService.js bucketName() read
// `comms_archive_bucket` with the ambient tenant's cfg(). A tenant's
// superuser writes that tenant's own app_settings, and one service account
// serves every tenant: a tenant that named ANOTHER tenant's bucket could ask
// for signed links to its recordings (object names are built from ids and the
// call's year and month), and write and delete there. bucketName() now asks
// lib/tenantDb.js archiveBucketFor — the registry record's name (for the
// environment-wired tenant, env COMMS_ARCHIVE_BUCKET), of the AMBIENT tenant
// (this file holds no db handle), strictly, before the first await of every
// function that touches the bucket.
//
// REAL: lib/tenant.js, lib/tenantDb.js, lib/firmConfig.js and the archive
// service. STUBBED: the Cloud Storage client only, at the service's own seam
// (_test.setStorage) — one in-memory bucket PER NAME (tests/helpers/fakeGcs.js),
// so a call that reached the wrong bucket finds the wrong tenant's bytes.
//
// THE WORLD, rebuilt before every test: three tenants in one process.
//   A  the environment-wired tenant: env COMMS_ARCHIVE_BUCKET names its bucket;
//      its app_settings holds a comms_archive_bucket row naming B's bucket.
//   B  a registry tenant with its own archive bucket on its record;
//      its row names A's bucket.
//   C  a registry tenant with NO archive bucket; its row names A's bucket
//      (and the env name is set: it is not C's).
// What the sweeps do with the refusal (the tick stops, nothing is claimed) is
// proven on real MySQL: tests/commsArchive.sweep.mysql.test.js.
'use strict';

jest.mock('../startup/db', () => ({ __pool: 'main', query: async () => [[]] }));

const { Readable } = require('stream');
const { fakeStorage } = require('./helpers/fakeGcs');

const ONE = 'archive-one-test';
const TWO = 'archive-two-test';
const NAME = 'phone/rec/2026/10/1-a.mp3';
const ENV_BEFORE = process.env.COMMS_ARCHIVE_BUCKET;
const settings = (rows) => ({ query: async () => [rows] });
const caught = (fn) => { try { const r = fn(); return r && typeof r.then === 'function' ? r.then(() => null, (e) => e) : null; } catch (e) { return e; } };

let tenant, fc, archive, A, B, C, worlds, seen;
const inTenant = (t, fn) => tenant.run(t, fn);
const world = (name) => { if (!worlds.has(name)) worlds.set(name, fakeStorage()); return worlds.get(name); };

beforeEach(async () => {
  jest.resetModules();
  process.env.COMMS_ARCHIVE_BUCKET = ONE;          // the wired tenant's name is the service's environment, read when lib/tenant.js loads
  tenant = require('../lib/tenant');
  fc = require('../lib/firmConfig');
  archive = require('../services/commsArchiveService');
  A = tenant.implicit();
  B = tenant._test({ add: { id: 2, slug: 'second', record: { archiveBucket: TWO } } });
  C = tenant._test({ add: { id: 3, slug: 'third' } });
  // what a tenant's superuser can write: its own app_settings, naming someone else's bucket
  fc._test({ db: settings([{ key: 'comms_archive_bucket', value: TWO }]), tenant: A });
  fc._test({ db: settings([{ key: 'comms_archive_bucket', value: ONE }]), tenant: B });
  fc._test({ db: settings([{ key: 'comms_archive_bucket', value: ONE }]), tenant: C });
  await fc.ensureLoaded(A); await fc.ensureLoaded(B); await fc.ensureLoaded(C);
  worlds = new Map(); seen = [];
  archive._test.setStorage({ bucket: (name) => { seen.push(name); return world(name).storage.bucket(name); } });
  // the same object name in both buckets, each tenant's own bytes
  world(ONE).objects.set(NAME, { buf: Buffer.from('ONE-recording'), contentType: 'audio/mpeg', generation: '1' });
  world(TWO).objects.set(NAME, { buf: Buffer.from('TWO-recording!'), contentType: 'audio/mpeg', generation: '1' });
});
afterEach(() => archive._test.setStorage(null));
afterAll(() => { if (ENV_BEFORE === undefined) delete process.env.COMMS_ARCHIVE_BUCKET; else process.env.COMMS_ARCHIVE_BUCKET = ENV_BEFORE; });

/** Every export that touches the bucket. */
const OPS = {
  bucketName: () => archive.bucketName(),
  checkBucket: () => archive.checkBucket({ timeoutMs: 2000 }),
  findByPrefix: () => archive.findByPrefix('phone/rec/2026/10/1-', { timeoutMs: 2000 }),
  putStream: () => archive.putStream(Readable.from([Buffer.from('new bytes')]), { objectName: 'phone/rec/2026/10/2-b.mp3', mime: 'audio/mpeg', timeoutMs: 2000 }),
  rehash: () => archive.rehash(NAME, { timeoutMs: 2000 }),
  readHead: () => archive.readHead(NAME, 3, { timeoutMs: 2000 }),
  readText: () => archive.readText(NAME, { timeoutMs: 2000 }),
  exists: () => archive.exists(NAME, { timeoutMs: 2000 }),
  deleteObject: () => archive.deleteObject(NAME, { timeoutMs: 2000 }),
  signedUrl: () => archive.signedUrl(NAME, { mime: 'audio/mpeg' }),
};
const OP_NAMES = Object.keys(OPS);
const IO_NAMES = OP_NAMES.filter((n) => n !== 'bucketName');

describe('the fixture', () => {
  test('three tenants; the registry names A\'s archive bucket from env and B\'s from its record, C has none; every tenant\'s own settings name ANOTHER tenant\'s bucket', () => {
    expect([tenant.record(A).archiveBucket, tenant.record(B).archiveBucket, tenant.record(C).archiveBucket]).toEqual([ONE, TWO, null]);
    expect(tenant.current()).toBe(null);
    expect(OP_NAMES).toEqual(expect.arrayContaining(['checkBucket', 'findByPrefix', 'putStream', 'rehash', 'readHead', 'readText', 'exists', 'deleteObject', 'signedUrl']));
  });

  test('the inventory: every place the service reaches the storage client is in a function this suite calls', () => {
    const src = require('fs').readFileSync(require.resolve('../services/commsArchiveService'), 'utf8');
    const fns = [...src.matchAll(/^(?:async )?function (\w+)\([^\n]*\{\n([\s\S]*?)^\}/gm)].filter((m) => /_storage\(\)\.bucket\(/.test(m[2])).map((m) => m[1]);
    expect(fns.sort()).toEqual([...IO_NAMES].sort());
    expect(src.match(/_storage\(\)\.bucket\(/g)).toHaveLength(IO_NAMES.length);
    expect(src.match(/_storage\(\)\.bucket\(bucket\)/g)).toHaveLength(IO_NAMES.length);     // always the name bucketName() gave
    expect(src.match(/const bucket = bucketName\(\);/g)).toHaveLength(IO_NAMES.length);
    expect(src.replace(/^\s*(\/\/|\*|\/\*).*$/gm, '')).not.toMatch(/firmConfig|process\.env\.COMMS_ARCHIVE_BUCKET/);
  });
});

describe('services/commsArchiveService.js — whose bucket', () => {
  test.each(OP_NAMES)('%s: each tenant reaches its own bucket, whatever its comms_archive_bucket row says', async (name) => {
    const a = await inTenant(A, () => OPS[name]());
    if (name === 'bucketName') expect(a).toBe(ONE); else expect([...new Set(seen)]).toEqual([ONE]);
    seen.length = 0;
    const b = await inTenant(B, () => OPS[name]());
    if (name === 'bucketName') expect(b).toBe(TWO); else expect([...new Set(seen)]).toEqual([TWO]);
    // and it is that tenant's BYTES that were read, written or removed
    if (name === 'rehash') expect([a.bytes, b.bytes]).toEqual([13, 14]);
    if (name === 'readText') expect([a, b]).toEqual(['ONE-recording', 'TWO-recording!']);
    if (name === 'readHead') expect([String(a), String(b)]).toEqual(['ONE', 'TWO']);
    if (name === 'deleteObject') expect([world(ONE).objects.has(NAME), world(TWO).objects.has(NAME)]).toEqual([false, false]);
    if (name === 'putStream') expect([world(ONE).objects.has('phone/rec/2026/10/2-b.mp3'), world(TWO).objects.has('phone/rec/2026/10/2-b.mp3')]).toEqual([true, true]);
  });

  test('a write or a delete made for one tenant leaves the other tenant\'s bucket as it was', async () => {
    await inTenant(A, () => OPS.putStream());
    await inTenant(A, () => OPS.deleteObject());
    expect([...world(ONE).objects.keys()]).toEqual(['phone/rec/2026/10/2-b.mp3']);
    expect([...world(TWO).objects.keys()]).toEqual([NAME]);
    expect(String(world(TWO).objects.get(NAME).buf)).toBe('TWO-recording!');
    expect(world(TWO).calls.sign).toEqual([]);
  });

  test.each(OP_NAMES)('%s: a tenant with no archive bucket on the registry is refused (ARCHIVE_CONFIG, ours) — not its setting\'s bucket, not the environment\'s', async (name) => {
    const e = await caught(() => inTenant(C, () => OPS[name]()));
    expect(e).toBeInstanceOf(Error);
    expect([e.code, e.ourSide]).toEqual(['ARCHIVE_CONFIG', true]);
    expect(e.message).toMatch(/not configured/);
    expect(seen).toEqual([]);
  });

  test.each(OP_NAMES)('%s: a name that is blank on the record is no bucket', async (name) => {
    for (const blank of ['', '   ']) {
      tenant._test({ setRecord: [B, { archiveBucket: blank }] });
      const e = await caught(() => inTenant(B, () => OPS[name]()));
      expect([name, e && e.code]).toEqual([name, 'ARCHIVE_CONFIG']);
    }
    expect(seen).toEqual([]);
  });

  test.each(OP_NAMES)('%s: no ambient tenant → NO_TENANT, never the environment\'s bucket and never the only tenant\'s', async (name) => {
    const e = await caught(() => OPS[name]());
    expect([name, e && e.code]).toEqual([name, 'NO_TENANT']);
    expect(seen).toEqual([]);
  });

  test.each(IO_NAMES)('%s: the name is read before the first await — a record changed right after the call does not move it', async (name) => {
    const pending = inTenant(B, () => OPS[name]());         // the call is made …
    tenant._test({ setRecord: [B, { archiveBucket: ONE }] });   // … and the record names ANOTHER tenant's bucket before anything it awaits settles
    await pending;
    expect([...new Set(seen)]).toEqual([TWO]);
  });

  test('a bucket set on the record is used at the next call, and one taken away is gone (nothing is kept)', async () => {
    tenant._test({ setRecord: [C, { archiveBucket: 'archive-three-test' }] });
    expect(inTenant(C, () => archive.bucketName())).toBe('archive-three-test');
    tenant._test({ setRecord: [C, { archiveBucket: null }] });
    expect(caught(() => inTenant(C, () => archive.bucketName())).code).toBe('ARCHIVE_CONFIG');
  });

  test('the archive bucket is never the uploads bucket: a tenant with only an uploads bucket has no archive', () => {
    tenant._test({ setRecord: [C, { uploadsBucket: 'uploads-three.example.test' }] });
    expect(caught(() => inTenant(C, () => archive.bucketName())).code).toBe('ARCHIVE_CONFIG');
  });
});
