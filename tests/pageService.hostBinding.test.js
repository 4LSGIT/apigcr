// pages.host binding — services/pageService.js assertHostAllowed.
//
// Independent arc review 2026-10-21, P0 #2: POST/PATCH /api/pages took ANY
// well-shaped hostname, and the host middleware served a pinned page on any
// host carrying a live pin — so any staff login could pin a page to
// app.4lsg.com '/' and replace the shell on the origin that holds every staff
// JWT. The write half of the fix lives here: a non-null host must be a
// registered landing host (landing_hosts, the list the middleware gates on),
// and the app_url host is refused even if it were misregistered there. The
// serve half is locked in tests/pageLanding.originsep.test.js ("pinned pages
// serve ONLY on landing hosts").
//
// Config comes from the real lib/firmConfig (env fallback — firmConfig never
// queries under jest without an injected db). The db fake records SQL so each
// refusal also proves nothing was written.
'use strict';

const firmConfig = require('../lib/firmConfig');
const pageService = require('../services/pageService');

const EXISTING = {
  id: 7, slug: 'promo', host: null, path: null, status: 'live',
  hook_slug: null, thankyou_url: null, meta_title: null, html: '<h1>x</h1>',
};

function fakeDb(existing = EXISTING) {
  const writes = [];
  return {
    writes,
    query: async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      if (/^INSERT INTO pages/.test(s)) { writes.push({ sql: s, params }); return [{ insertId: 7 }]; }
      if (/^UPDATE pages SET/.test(s)) { writes.push({ sql: s, params }); return [{ affectedRows: 1 }]; }
      if (/FROM pages WHERE id = \?/.test(s)) return [[{ ...existing, ...(writes.length ? writes[writes.length - 1].params[0] : {}) }]];
      return [[]];
    },
  };
}

const ENV_KEYS = ['LANDING_HOSTS', 'APP_URL'];
const saved = {};
beforeAll(() => { for (const k of ENV_KEYS) saved[k] = process.env[k]; });
afterAll(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  firmConfig._test({ resetCache: true });
});
function setCfg({ landing = '4lsg.com,www.4lsg.com', app = 'https://app.4lsg.com' } = {}) {
  process.env.LANDING_HOSTS = landing;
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

describe('create refuses a host outside landing_hosts', () => {
  test.each([
    ['the app host', 'app.4lsg.com', /app host/],
    ['the app host, pasted as a URL', 'https://APP.4lsg.com:443/login', /app host/],
    ['an unregistered vanity domain', 'offers.720debtfree.com', /landing host/],
    ['a subdomain of a landing host', 'evil.4lsg.com', /landing host/],
  ])('%s', async (_label, host, re) => {
    const db = fakeDb();
    await refused(create(db, { host, status: 'live' }), re);
    expect(db.writes).toHaveLength(0);
  });

  test('the app host is refused even when misregistered in landing_hosts', async () => {
    setCfg({ landing: '4lsg.com,app.4lsg.com' });
    const db = fakeDb();
    await refused(create(db, { host: 'app.4lsg.com' }), /app host/);
    expect(db.writes).toHaveLength(0);
  });

  test('app host derives from app_url (not a hardcoded name)', async () => {
    setCfg({ landing: 'staff.example.org', app: 'https://staff.example.org/' });
    const db = fakeDb();
    await refused(create(db, { host: 'staff.example.org' }), /app host/);
    expect(db.writes).toHaveLength(0);
  });

  test('empty landing_hosts (feature off) accepts no host at all', async () => {
    setCfg({ landing: '' });
    const db = fakeDb();
    await refused(create(db, { host: '4lsg.com' }), /no landing hosts/);
    expect(db.writes).toHaveLength(0);
  });
});

describe('create accepts ONLY the canonical landing host, and host-less pages', () => {
  test.each([
    ['the canonical landing host', '4lsg.com', '4lsg.com'],
    ['a landing host pasted as a URL', 'HTTPS://4LSG.com:443/x', '4lsg.com'],
  ])('%s', async (_label, host, stored) => {
    const db = fakeDb();
    await create(db, { host, path: '/ch7' });
    expect(db.writes).toHaveLength(1);
    expect(db.writes[0].params[0].host).toBe(stored);
  });

  test('a SECONDARY landing host is refused at write (Fred 2026-10-22): its GETs redirect to the canonical host before pins are looked up, so the pin would save and never serve', async () => {
    const db = fakeDb();
    await expect(create(db, { host: 'www.4lsg.com', path: '/ch7' })).rejects.toMatchObject({ status: 400 });
    expect(db.writes).toHaveLength(0);
  });

  test('no host (the /p/<slug> + root-slug case every live row uses)', async () => {
    const db = fakeDb();
    await create(db, {});
    expect(db.writes).toHaveLength(1);
    expect(db.writes[0].params[0].host).toBeNull();
  });

  test('a blank host clears to NULL and is accepted', async () => {
    const db = fakeDb();
    await create(db, { host: '  ' });
    expect(db.writes[0].params[0].host).toBeNull();
  });
});

describe('update applies the same rule', () => {
  test('PATCH host → app host is refused, nothing written', async () => {
    const db = fakeDb();
    await refused(pageService.updatePage(db, 7, { host: 'app.4lsg.com' }), /app host/);
    expect(db.writes).toHaveLength(0);
  });

  test('PATCH host → unregistered host is refused, nothing written', async () => {
    const db = fakeDb();
    await refused(pageService.updatePage(db, 7, { host: 'offers.720debtfree.com' }), /landing host/);
    expect(db.writes).toHaveLength(0);
  });

  test('PATCH host → landing host is accepted', async () => {
    const db = fakeDb();
    await pageService.updatePage(db, 7, { host: '4lsg.com', path: '/promo' });
    expect(db.writes).toHaveLength(1);
    expect(db.writes[0].params[0]).toMatchObject({ host: '4lsg.com', path: '/promo' });
  });

  test('PATCH host → null clears the pin (always allowed)', async () => {
    const db = fakeDb({ ...EXISTING, host: '4lsg.com' });
    await pageService.updatePage(db, 7, { host: null });
    expect(db.writes[0].params[0].host).toBeNull();
  });

  test('a PATCH that does not touch host is not re-judged (create-hook writes hook_slug only)', async () => {
    // An old row whose host has since left landing_hosts is inert at serve
    // time (the middleware only serves pins on landing hosts); editing its
    // other fields must not be blocked by the write rule.
    const db = fakeDb({ ...EXISTING, host: 'old.example.com' });
    await pageService.updatePage(db, 7, { hook_slug: 'lp-promo' });
    expect(db.writes).toHaveLength(1);
    expect(db.writes[0].params[0]).toEqual({ hook_slug: 'lp-promo' });
  });
});

// ── reserved one-character addresses + the path grammar (hosts-routes S1) ──
// Every one-character FIRST path segment on a public host is the platform's
// (ref/plans.md "Front door, hosts and routes"). The serve half is locked in
// tests/pageLanding.originsep.test.js.
describe('one-character addresses are refused at write', () => {
  const host = '4lsg.com';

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

  test('a pinned path whose FIRST segment is one character is refused', async () => {
    for (const path of ['/x', 'x', '/x/', '/x/offer', '/M/offer']) {
      const db = fakeDb();
      await refused(create(db, { host, path }), /one-character/);
      await refused(pageService.updatePage(db, 7, { host, path }), /one-character/);
      expect(db.writes).toHaveLength(0);
    }
  });

  test('only the first segment is judged: /offers/a is accepted', async () => {
    const db = fakeDb();
    await create(db, { host, path: '/offers/a' });
    expect(db.writes[0].params[0].path).toBe('/offers/a');
  });

  test('a PATCH that touches neither slug nor path is not re-judged', async () => {
    const db = fakeDb({ ...EXISTING, slug: 'x', host, path: '/x' });
    await pageService.updatePage(db, 7, { meta_title: 'T' });
    expect(db.writes).toHaveLength(1);
  });

  test('isReservedPath', () => {
    for (const p of ['x', '/x', '/x/y', '//x']) expect(pageService.isReservedPath(p)).toBe(true);
    for (const p of [null, undefined, '', '/', 'xy', '/xy', '/xy/z']) expect(pageService.isReservedPath(p)).toBe(false);
  });
});

describe('pinned path grammar', () => {
  const host = '4lsg.com';

  test('normalized: leading slash added, trailing slash dropped, lowercased; root stays NULL', async () => {
    for (const [given, stored] of [['ch7', '/ch7'], ['/Ch7/', '/ch7'], ['/offers/ch-7', '/offers/ch-7'], ['/', null], ['', null]]) {
      const db = fakeDb();
      await create(db, { host, path: given });
      expect(db.writes[0].params[0].path).toBe(stored);
    }
  });

  test('anything outside lowercase letters, digits and hyphens is refused', async () => {
    for (const path of ['/a b', '/ch7?x=1', '/ch7#top', '/ch7/../login', '/ch7//x', '/ch_7', '/ch7.html', '/%2e%2e', '/caf\u00e9']) {
      const db = fakeDb();
      await refused(create(db, { host, path }), /path must look like/);
      expect(db.writes).toHaveLength(0);
    }
  });

  test('bounds: 8 segments and 100 characters a segment pass, 9 and 101 are refused', async () => {
    const ok = fakeDb();
    await create(ok, { host, path: '/' + Array(8).fill('ab').join('/') });
    await create(ok, { host, path: '/' + 'a'.repeat(100) });
    expect(ok.writes).toHaveLength(2);
    const db = fakeDb();
    await refused(create(db, { host, path: '/' + Array(9).fill('ab').join('/') }), /path must look like/);
    await refused(create(db, { host, path: '/' + 'a'.repeat(101) }), /path must look like/);
    await refused(create(db, { host, path: ('/' + 'a'.repeat(100)).repeat(3) }), /path must look like/);   // 303 > varchar(255)
    expect(db.writes).toHaveLength(0);
  });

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
    await refused(create(fakeDb(), { host, path: hostile }), /path must look like/);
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

  test('trimSlashes', () => {
    expect(pageService.trimSlashes('//a/b//')).toBe('a/b');
    expect(pageService.trimSlashes('//a/b//', { leading: false })).toBe('//a/b');
    expect(pageService.trimSlashes('///')).toBe('');
    expect(pageService.trimSlashes('')).toBe('');
  });
});
