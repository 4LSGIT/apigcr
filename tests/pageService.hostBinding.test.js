// pages: retired host/path, reserved slugs, and the address helpers — services/pageService.js.
//
// Independent arc review 2026-10-21, P0 #2: POST/PATCH /api/pages took ANY
// well-shaped hostname, and the host middleware served a pinned page on any
// host carrying a live pin — so any staff login could pin a page to
// app.4lsg.com '/' and replace the shell on the origin that holds every staff
// JWT. The write half of the fix lives here: a non-null host must be a
// registered landing host (the public rows of `hosts`, the list the middleware gates on),
// and the app_url host is refused even if it were misregistered there. The
// serve half is locked in tests/pageLanding.originsep.test.js ("pinned pages
// serve ONLY on landing hosts").
//
// Config comes from the real lib/firmConfig (env fallback — firmConfig never
// queries under jest without an injected db). The db fake records SQL so each
// refusal also proves nothing was written.
'use strict';

const firmConfig = require('../lib/firmConfig');
const { seedPublicHosts } = require('./helpers/publicHostsSeed');
const pageService = require('../services/pageService');

const EXISTING = {
  id: 7, slug: 'promo', status: 'live',
  hook_slug: null, thankyou_url: null, meta_title: null, html: '<h1>x</h1>',
};

function fakeDb(existing = EXISTING) {
  const writes = [];
  const all = [];
  return {
    writes, sql: all,
    query: async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      all.push(s);
      if (/^INSERT INTO pages/.test(s)) { writes.push({ sql: s, params }); return [{ insertId: 7 }]; }
      if (/^UPDATE pages SET/.test(s)) { writes.push({ sql: s, params }); return [{ affectedRows: 1 }]; }
      if (/FROM pages WHERE id = \?/.test(s)) return [[{ ...existing, ...(writes.length ? writes[writes.length - 1].params[0] : {}) }]];
      return [[]];
    },
  };
}

const ENV_KEYS = ['APP_URL'];
const saved = {};
beforeAll(() => { for (const k of ENV_KEYS) saved[k] = process.env[k]; });
afterAll(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  firmConfig._test({ resetCache: true });
});
function setCfg({ landing = '4lsg.com,www.4lsg.com', app = 'https://app.4lsg.com' } = {}) {
  seedPublicHosts(landing);
  process.env.APP_URL = app;
  firmConfig._test({ resetCache: true });
}
beforeEach(() => setCfg());

const create = (db, extra) => pageService.createPage(db, { slug: 'promo', html: '<h1>x</h1>', ...extra });

async function refused(promise, re) {
  let err = null;
  try { await promise; } catch (e) { err = e; }
  expect(err).not.toBeNull();
  expect(err.status).toBe(400);
  if (re) expect(err.message).toMatch(re);
}

// ── pages.host / pages.path are retired (hosts-routes S2) ──────────────────
// A page's address on a public host is a host_routes row now
// (tests/hostRouteService.test.js holds the host and path rules that lived
// here). The two columns stay NULL until their drop slice: blank is accepted,
// because old clients still send the fields; a value is refused.
describe('a page no longer carries a host or a path', () => {
  test('a host or a path with a value is refused on create and PATCH, nothing written', async () => {
    for (const extra of [{ host: '4lsg.com' }, { host: 'https://4lsg.com/' }, { path: '/ch7' }, { host: '4lsg.com', path: '/ch7' }, { path: 'x' }]) {
      const db = fakeDb();
      await refused(create(db, extra), /no longer set on a page.*Addresses/);
      await refused(pageService.updatePage(db, 7, extra), /no longer set on a page.*Addresses/);
      expect(db.writes).toHaveLength(0);
    }
  });

  test('blank host and path are accepted and ignored: neither key reaches the INSERT or the UPDATE', async () => {
    for (const extra of [{ host: '', path: '' }, { host: null, path: null }, { host: '  ', path: '/' }, {}]) {
      const db = fakeDb();
      await create(db, extra);
      expect(Object.keys(db.writes[0].params[0]).sort()).toEqual(['html', 'slug', 'status']);
    }
    const db = fakeDb(EXISTING);
    await pageService.updatePage(db, 7, { host: '', path: '', status: 'draft' });
    expect(db.writes[0].params[0]).toEqual({ status: 'draft' });
    // blank host / path alone is a PATCH of nothing
    const db2 = fakeDb(EXISTING);
    await expect(pageService.updatePage(db2, 7, { host: '', path: '' })).rejects.toMatchObject({ status: 400, message: 'No updatable fields provided' });
    expect(db2.writes).toHaveLength(0);
  });

  test('no query names the two columns, so they can be dropped', async () => {
    const db = fakeDb(EXISTING);
    await pageService.listPages(db);
    await pageService.getPage(db, 7);
    await pageService.getPageBySlug(db, 'promo');
    await create(db, {});
    await pageService.updatePage(db, 7, { status: 'live' });
    expect(db.sql.length).toBeGreaterThanOrEqual(5);
    for (const q of db.sql) expect(q).not.toMatch(/\bhost\b|\bpath\b/);
  });

  test('the pin helpers are gone from the service', () => {
    for (const name of ['isKnownHost', 'getLivePageByHostPath', 'invalidateHostCache']) {
      expect(pageService[name]).toBeUndefined();
    }
  });
});

// ── reserved one-character addresses + the path grammar (hosts-routes S1) ──
// Every one-character FIRST path segment on a public host is the platform's
// (ref/plans.md "Front door, hosts and routes"). The serve half is locked in
// tests/pageLanding.originsep.test.js.
describe('one-character addresses are refused at write', () => {
  test('a one-character slug is refused on create and on PATCH, nothing written', async () => {
    for (const slug of ['x', 'm', '7', '-']) {
      const db = fakeDb();
      await refused(pageService.createPage(db, { slug, html: '<h1>x</h1>' }), /at least 2 characters/);
      await refused(pageService.updatePage(db, 7, { slug }), /at least 2 characters/);
      expect(db.writes).toHaveLength(0);
    }
  });

  test('a two-character slug is accepted', async () => {
    const db = fakeDb();
    await pageService.createPage(db, { slug: 'xy', html: '<h1>x</h1>' });
    expect(db.writes[0].params[0].slug).toBe('xy');
  });

  test('a PATCH that does not touch the slug is not re-judged', async () => {
    const db = fakeDb({ ...EXISTING, slug: 'x' });
    await pageService.updatePage(db, 7, { meta_title: 'T' });
    expect(db.writes).toHaveLength(1);
  });

  test('isReservedPath', () => {
    for (const p of ['x', '/x', '/x/y', '//x']) expect(pageService.isReservedPath(p)).toBe(true);
    for (const p of [null, undefined, '', '/', 'xy', '/xy', '/xy/z']) expect(pageService.isReservedPath(p)).toBe(false);
  });
});

describe('address helpers shared with hostRouteService', () => {
  // The slow input was never the grammar: `/\/+$/` in normalizePath (and in the
  // middleware's root-segment trim) is quadratic on a slash run that is not at
  // the end — 60,000 slashes ≈ 1.4 s, on a path any visitor can send. Both go
  // through trimSlashes now. PATH_RE is judged on its own, cap aside.
  test('a long slash run is trimmed in linear time (write and serve helpers)', async () => {
    const hostile = '/'.repeat(60000) + 'a';
    const t0 = Date.now();
    expect(pageService.normalizePath(hostile)).toBe(hostile);
    expect(pageService.trimSlashes(hostile)).toBe('a');
    expect(pageService.trimSlashes('a' + hostile + '///')).toBe('a' + hostile);
    expect(pageService.isValidPinPath(hostile)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(250);
  });

  test('PATH_RE itself is linear on its near-miss (no length cap in the way)', () => {
    const src = require('fs').readFileSync(require.resolve('../services/pageService'), 'utf8');
    const m = src.match(/const PATH_RE = (\/.+\/);/);
    expect(m).not.toBeNull();
    const re = new RegExp(m[1].slice(1, -1));
    expect(re.test('/ab/cd')).toBe(true);
    const nearMiss = ('/' + 'a'.repeat(100)).repeat(8) + '/' + '-'.repeat(200000) + '!';
    const t0 = Date.now();
    expect(re.test(nearMiss)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(250);
  });

  test('neither file trims a trailing slash run with a regex (the helper is what runs)', () => {
    const fs = require('fs');
    for (const f of ['../services/pageService', '../routes/pageLanding']) {
      const src = fs.readFileSync(require.resolve(f), 'utf8');
      expect(src).not.toMatch(/\.replace\(\s*\/[^\n]*\\\/\+\$/);
    }
    expect(fs.readFileSync(require.resolve('../routes/pageLanding'), 'utf8'))
      .toContain('pageService.trimSlashes(req.path)');
  });

  test('isValidPinPath: lower-case [a-z0-9-] segments, 1–8 of them, within the column', () => {
    for (const p of ['/ch7', '/offers/ch-7', '/' + Array(8).fill('ab').join('/'), '/' + 'a'.repeat(100)]) {
      expect([p, pageService.isValidPinPath(p)]).toEqual([p, true]);
    }
    for (const p of ['', '/', 'ch7', '/Ch7', '/ch7/', '/a b', '/ch7?x=1', '/ch7/../login', '/ch7//x', '/ch_7', '/ch7.html',
      '/%2e%2e', '/caf\u00e9', '/' + Array(9).fill('ab').join('/'), '/' + 'a'.repeat(101), ('/' + 'a'.repeat(100)).repeat(3), null, 5]) {
      expect([p, pageService.isValidPinPath(p)]).toEqual([p, false]);
    }
  });

  test('trimSlashes', () => {
    expect(pageService.trimSlashes('//a/b//')).toBe('a/b');
    expect(pageService.trimSlashes('//a/b//', { leading: false })).toBe('//a/b');
    expect(pageService.trimSlashes('///')).toBe('');
    expect(pageService.trimSlashes('')).toBe('');
  });
});
