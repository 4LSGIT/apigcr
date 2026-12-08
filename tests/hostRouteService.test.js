/**
 * services/hostRouteService.js — the rules an address (host_routes row) must
 * meet, and the lookup cache. Hosts-routes S2.
 *
 * The host rule is the one that used to guard pages.host (independent arc
 * review 2026-10-21, P0 #2: any staff login could pin a page to app.4lsg.com
 * '/' and replace the shell on the origin holding every staff JWT), loosened
 * on Fred's ruling of 2026-12-07 from "the canonical landing host only" to
 * "any registered landing host" — the middleware now looks addresses up
 * before it canonicalizes.
 *
 * The db is a recording fake here: what is under test is validation and the
 * cache's timing. The SQL itself, the unique key and the row types run on the
 * real engine in tests/hostRoutes.mysql.test.js. Config comes from the real
 * lib/firmConfig (env fallback).
 */
'use strict';

const firmConfig = require('../lib/firmConfig');
const { seedPublicHosts } = require('./helpers/publicHostsSeed');
const svc = require('../services/hostRouteService');

const TARGETS = {
  pages: ['promo', 'ch7'],
  booking_views: ['bk-consult', 'Mediate'],
  form_templates: ['intake_form'],
  redirects: ['payment'],
};

function fakeDb(existing = null) {
  const writes = [];
  const reads = [];
  let row = existing;
  return {
    writes, reads,
    query: async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      let m;
      if ((m = /^SELECT `(\w+)` AS v FROM `(\w+)` WHERE `\1` = \? LIMIT 1$/.exec(s))) {
        reads.push({ table: m[2], value: params[0] });
        // the tables compare case-insensitively (utf8mb4_general_ci)
        const hit = (TARGETS[m[2]] || []).find((t) => t.toLowerCase() === String(params[0]).toLowerCase());
        return [hit ? [{ v: hit }] : []];
      }
      if (/^INSERT INTO host_routes SET/.test(s)) { writes.push({ sql: s, data: params[0] }); row = { id: 9, mode: 'serve', src_tag: null, is_site: 0, active: 1, ...params[0] }; return [{ insertId: 9 }]; }
      if (/^UPDATE host_routes SET/.test(s)) { writes.push({ sql: s, data: params[0] }); row = { ...row, ...params[0] }; return [{ affectedRows: 1 }]; }
      if (/FROM host_routes WHERE id = \?/.test(s)) return [row ? [row] : []];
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
beforeEach(() => { setCfg(); svc._reset(); });

const BASE = { host: '4lsg.com', path: '/offer', kind: 'page', target: 'promo' };
const create = (db, extra) => svc.create(db, { ...BASE, ...extra }, 6);

async function refused(promise, re) {
  let err = null;
  try { await promise; } catch (e) { err = e; }
  expect(err).not.toBeNull();
  expect(err.status).toBe(400);
  if (re) expect(err.message).toMatch(re);
}

describe('host: a registered public host, never the app host', () => {
  test.each([
    ['the app host', 'app.4lsg.com', /app host/],
    ['the app host, pasted as a URL', 'https://APP.4lsg.com:443/login', /app host/],
    ['an unregistered domain', 'offers.720debtfree.com', /registered public hosts \(4lsg\.com, www\.4lsg\.com\)/],
    ['a subdomain of a public host', 'go.4lsg.com', /registered public hosts/],
    ['blank', '  ', /host is required/],
    ['absent', undefined, /host is required/],
  ])('%s is refused, nothing written', async (_n, host, re) => {
    const db = fakeDb();
    await refused(create(db, { host }), re);
    expect(db.writes).toHaveLength(0);
  });

  test('the app host is refused even when misregistered as a public host', async () => {
    setCfg({ landing: '4lsg.com,app.4lsg.com' });
    await refused(create(fakeDb(), { host: 'app.4lsg.com' }), /app host/);
  });

  test('the app host derives from app_url, not a hardcoded name', async () => {
    setCfg({ landing: 'firm.example,app.firm.example', app: 'https://app.firm.example' });
    await refused(create(fakeDb(), { host: 'app.firm.example' }), /app host/);
    const db = fakeDb();
    await create(db, { host: 'firm.example' });
    expect(db.writes[0].data.host).toBe('firm.example');
  });

  test('no public hosts registered → no host is accepted', async () => {
    setCfg({ landing: '' });
    await refused(create(fakeDb(), {}), /no public hosts are registered/);
  });

  test('ANY registered public host is accepted, primary or not (Fred 2026-12-07); stored normalized', async () => {
    for (const [given, stored] of [['4lsg.com', '4lsg.com'], ['www.4lsg.com', 'www.4lsg.com'], ['https://WWW.4lsg.com/x', 'www.4lsg.com']]) {
      const db = fakeDb();
      await create(db, { host: given });
      expect(db.writes[0].data.host).toBe(stored);
    }
  });

  test('PATCH applies the same rule, and only when it sets host', async () => {
    const existing = { id: 9, ...BASE, mode: 'serve', src_tag: null, is_site: 0, active: 1 };
    const db = fakeDb(existing);
    await refused(svc.update(db, 9, { host: 'app.4lsg.com' }), /app host/);
    expect(db.writes).toHaveLength(0);
    // a row whose host is no longer a public host can still be switched off
    setCfg({ landing: 'other.example' });
    await svc.update(db, 9, { active: false }, 6);
    expect(db.writes[0].data).toEqual({ active: 0, updated_by: 6 });
  });
});

describe('path: the grammar, the reserved one-character segment, the system\'s own addresses', () => {
  test('normalized: leading slash added, trailing slashes dropped, lower-cased; the root is the empty string', async () => {
    for (const [given, stored] of [['ch7', '/ch7'], ['/Ch7/', '/ch7'], ['/offers/ch-7', '/offers/ch-7'],
      ['/', ''], ['', ''], [null, ''], [undefined, ''], ['  /  ', '']]) {
      const db = fakeDb();
      await create(db, { path: given });
      expect([given, db.writes[0].data.path]).toEqual([given, stored]);
    }
  });

  test('anything outside lowercase letters, digits and hyphens is refused', async () => {
    for (const path of ['/a b', '/ch7?x=1', '/ch7#top', '/ch7/../login', '/ch7//x', '/ch_7', '/ch7.html', '/%2e%2e', '/café']) {
      const db = fakeDb();
      await refused(create(db, { path }), /path must look like/);
      expect(db.writes).toHaveLength(0);
    }
  });

  test('bounds: 8 segments and 100 characters a segment pass, 9 and 101 are refused', async () => {
    const ok = fakeDb();
    await create(ok, { path: '/' + Array(8).fill('ab').join('/') });
    await create(ok, { path: '/' + 'a'.repeat(100) });
    expect(ok.writes).toHaveLength(2);
    const db = fakeDb();
    await refused(create(db, { path: '/' + Array(9).fill('ab').join('/') }), /path must look like/);
    await refused(create(db, { path: '/' + 'a'.repeat(101) }), /path must look like/);
    await refused(create(db, { path: ('/' + 'a'.repeat(100)).repeat(3) }), /path must look like/);   // 303 > varchar(255)
    expect(db.writes).toHaveLength(0);
  });

  test('a first segment of one character is refused; only the first is judged', async () => {
    for (const path of ['/x', 'x', '/x/', '/x/offer', '/M/offer', '/7']) {
      await refused(create(fakeDb(), { path }), /one-character/);
    }
    const db = fakeDb();
    await create(db, { path: '/offers/a' });
    expect(db.writes[0].data.path).toBe('/offers/a');
  });

  test('the system\'s own prefixes are refused', async () => {
    for (const path of ['/api', '/api/anything', '/forms/x', '/css/site', '/js/app', '/API/x']) {
      await refused(create(fakeDb(), { path }), /belongs to the system/);
    }
    // not a prefix match on the NAME: /apis and /forms-2 are ordinary addresses
    const db = fakeDb();
    await create(db, { path: '/apis' });
    await create(db, { path: '/forms-2/x' });
    expect(db.writes).toHaveLength(2);
  });

  test('an address the public allowlist already answers is refused (it would save and never serve)', async () => {
    // /book/<slug> is the booking shell on every public host; bare /book is not
    await refused(create(fakeDb(), { path: '/book/consult' }), /already answered by the system/);
    const db = fakeDb();
    await create(db, { path: '/book' });
    expect(db.writes[0].data.path).toBe('/book');
  });

  test('a long hostile path is refused at once', async () => {
    const t0 = Date.now();
    await refused(create(fakeDb(), { path: '/'.repeat(60000) + 'a' }), /path must look like/);
    await refused(create(fakeDb(), { path: ('/' + 'a'.repeat(100)).repeat(8) + '/' + '-'.repeat(60000) + '!' }), /path must look like/);
    expect(Date.now() - t0).toBeLessThan(250);
  });
});

describe('kind, target, mode', () => {
  test('kind and mode are closed sets', async () => {
    await refused(create(fakeDb(), { kind: 'video' }), /kind must be one of page, booking, form, redirect/);
    await refused(create(fakeDb(), { kind: undefined }), /kind must be one of/);
    await refused(create(fakeDb(), { mode: 'proxy' }), /mode must be one of serve, redirect/);
    const db = fakeDb();
    await create(db, { mode: 'redirect' });
    expect(db.writes[0].data.mode).toBe('redirect');
  });

  test('the target must exist in the table its kind names, and is stored in that table\'s spelling', async () => {
    const cases = [
      ['page', 'PROMO', 'pages', 'promo'],
      ['booking', 'mediate', 'booking_views', 'Mediate'],     // the view's own capital
      ['booking', 'bk-consult', 'booking_views', 'bk-consult'],
      ['form', 'intake_form', 'form_templates', 'intake_form'],
      ['redirect', 'payment', 'redirects', 'payment'],
    ];
    for (const [kind, given, table, stored] of cases) {
      const db = fakeDb();
      await create(db, { kind, target: given });
      expect(db.reads).toEqual([{ table, value: kind === 'booking' || kind === 'redirect' ? given : given.toLowerCase() }]);
      expect(db.writes[0].data).toMatchObject({ kind, target: stored });
    }
  });

  test('a target that does not exist, or exists only under another kind, is refused', async () => {
    await refused(create(fakeDb(), { target: 'nope' }), /no page "nope" exists/);
    await refused(create(fakeDb(), { kind: 'booking', target: 'promo' }), /no booking "promo" exists/);
    await refused(create(fakeDb(), { kind: 'form', target: 'bk-consult' }), /target is required: the form's form key/);   // '-' is not a form-key character
  });

  test('a missing or malformed target never reaches the database', async () => {
    for (const target of [undefined, '', '  ', 'a b', 'a/b', '../x', 'a'.repeat(101)]) {
      const db = fakeDb();
      await refused(create(db, { target }), /target is required: the page's slug/);
      expect(db.reads).toHaveLength(0);
    }
  });

  test('PATCH kind alone re-resolves the existing target under the NEW kind', async () => {
    const existing = { id: 9, ...BASE, mode: 'serve', src_tag: null, is_site: 0, active: 1 };
    await refused(svc.update(fakeDb(existing), 9, { kind: 'booking' }), /no booking "promo" exists/);
    const db = fakeDb({ ...existing, target: 'bk-consult', kind: 'booking' });
    await svc.update(db, 9, { mode: 'redirect' }, 6);
    expect(db.reads).toHaveLength(0);                       // neither kind nor target written → not re-resolved
    expect(db.writes[0].data).toEqual({ mode: 'redirect', updated_by: 6 });
  });
});

describe('src_tag (booking only) and is_site (page only)', () => {
  test('a tag is normalized with the booking widget\'s own rule; blank clears it', async () => {
    const db = fakeDb();
    await create(db, { kind: 'booking', target: 'bk-consult', src_tag: '  Ads_1 ' });
    expect(db.writes[0].data.src_tag).toBe('ads_1');
    for (const blank of [null, '', '  ']) {
      const d = fakeDb();
      await create(d, { kind: 'booking', target: 'bk-consult', src_tag: blank });
      expect(d.writes[0].data.src_tag).toBeNull();
    }
    await refused(create(fakeDb(), { kind: 'booking', target: 'bk-consult', src_tag: 'two words' }), /src_tag must be/);
    await refused(create(fakeDb(), { kind: 'booking', target: 'bk-consult', src_tag: 'a'.repeat(31) }), /src_tag must be/);
  });

  test('a tag on anything but a booking address is refused — on create, and when a PATCH changes the kind under it', async () => {
    await refused(create(fakeDb(), { src_tag: 'ads' }), /booking address only/);
    const existing = { id: 9, host: '4lsg.com', path: '/b1', kind: 'booking', target: 'bk-consult', mode: 'serve', src_tag: 'ads', is_site: 0, active: 1 };
    await refused(svc.update(fakeDb(existing), 9, { kind: 'page', target: 'promo' }), /booking address only/);
    const db = fakeDb(existing);
    await svc.update(db, 9, { kind: 'page', target: 'promo', src_tag: null });
    expect(db.writes[0].data).toMatchObject({ kind: 'page', target: 'promo', src_tag: null });
  });

  test('is_site on anything but a page address is refused; booleans come in several spellings and go out 1/0', async () => {
    await refused(create(fakeDb(), { kind: 'booking', target: 'bk-consult', is_site: true }), /page address only/);
    for (const [given, stored] of [[true, 1], [1, 1], ['1', 1], [false, 0], [0, 0], ['0', 0]]) {
      const db = fakeDb();
      await create(db, { is_site: given, active: given });
      expect(db.writes[0].data).toMatchObject({ is_site: stored, active: stored });
    }
    await refused(create(fakeDb(), { is_site: 'yes' }), /is_site must be true or false/);
    await refused(create(fakeDb(), { active: 2 }), /active must be true or false/);
  });
});

describe('a field sent as null is a field not sent (src_tag aside)', () => {
  const existing = { id: 9, host: '4lsg.com', path: '/offer', kind: 'booking', target: 'bk-consult', mode: 'redirect', src_tag: 'ads', is_site: 0, active: 1 };

  test('PATCH of nulls changes nothing: the address is not moved to the root, not switched off', async () => {
    const db = fakeDb(existing);
    await refused(svc.update(db, 9, { host: null, path: null, kind: null, target: null, mode: null, is_site: null, active: null }, 6), /No updatable fields/);
    expect(db.writes).toHaveLength(0);
    await svc.update(db, 9, { path: null, active: null, mode: 'serve' }, 6);
    expect(db.writes[0].data).toEqual({ mode: 'serve', updated_by: 6 });
  });

  test('…except src_tag, where null clears the tag', async () => {
    const db = fakeDb(existing);
    await svc.update(db, 9, { src_tag: null }, 6);
    expect(db.writes[0].data).toEqual({ src_tag: null, updated_by: 6 });
  });

  test('create: null active / is_site / mode are left to the table\'s defaults, null path is the root', async () => {
    const db = fakeDb();
    await create(db, { path: null, active: null, is_site: null, mode: null });
    expect(db.writes[0].data).toEqual({ host: '4lsg.com', path: '', kind: 'page', target: 'promo', created_by: 6 });
  });

  test('a row whose kind is not one of ours (written past the service) is a 400 on PATCH target, not a crash', async () => {
    for (const kind of ['video', 'constructor', '__proto__']) {
      await refused(svc.update(fakeDb({ ...existing, kind, src_tag: null }), 9, { target: 'promo' }, 6), /kind must be one of/);
    }
  });

  test('a target whose stored key is outside its kind\'s shape (a mixed-case page slug) is refused, not saved unservable', async () => {
    TARGETS.pages.push('Legacy');
    try {
      const db = fakeDb();
      await refused(create(db, { target: 'legacy' }), /the page "Legacy" has a key an address cannot point at/);
      expect(db.writes).toHaveLength(0);
    } finally { TARGETS.pages.pop(); }
  });
});

describe('isServable — the serve-time guard for rows written past the service', () => {
  test('rows this service writes pass; an unknown kind or mode, or a target outside its kind\'s shape, does not', () => {
    const ok = [['page', 'promo'], ['booking', 'Bk_1-x'], ['form', 'intake_form'], ['redirect', 'Pay-1']];
    for (const [kind, target] of ok) expect([kind, svc.isServable({ kind, target, mode: 'serve' })]).toEqual([kind, true]);
    expect(svc.isServable({ kind: 'page', target: 'promo', mode: 'redirect' })).toBe(true);
    const bad = [['video', 'x1'], ['constructor', 'x1'], ['__proto__', 'x1'], ['toString', 'x1'], ['form', '..'], ['redirect', '..'], ['redirect', 'a/b'], ['page', 'Promo'], ['form', 'a-b'], ['booking', ''], ['page', null]];
    for (const [kind, target] of bad) expect([kind, target, svc.isServable({ kind, target, mode: 'serve' })]).toEqual([kind, target, false]);
    expect(svc.isServable({ kind: 'page', target: 'promo', mode: 'proxy' })).toBe(false);
    expect(svc.isServable(null)).toBe(false);
  });
});

describe('writes', () => {
  test('create stamps created_by; only named columns are written', async () => {
    const db = fakeDb();
    const row = await create(db, { evil: 'x', id: 99, created_by: 1 });
    expect(db.writes[0].data).toEqual({ host: '4lsg.com', path: '/offer', kind: 'page', target: 'promo', created_by: 6 });
    expect(row).toMatchObject({ id: 9, is_site: false, active: true });
  });

  test('PATCH of an unknown id → null; an empty PATCH → 400', async () => {
    expect(await svc.update(fakeDb(null), 5, { active: false })).toBeNull();
    const existing = { id: 9, ...BASE, mode: 'serve', src_tag: null, is_site: 0, active: 1 };
    await refused(svc.update(fakeDb(existing), 9, { nothing: 1 }), /No updatable fields/);
  });

  test('canonicalPath: the platform path of each kind', () => {
    expect(svc.canonicalPath({ kind: 'page', target: 'promo' })).toBe('/p/promo');
    expect(svc.canonicalPath({ kind: 'booking', target: 'bk-consult' })).toBe('/b/bk-consult');
    expect(svc.canonicalPath({ kind: 'form', target: 'intake_form' })).toBe('/f/intake_form');
    expect(svc.canonicalPath({ kind: 'redirect', target: 'payment' })).toBe('/r/payment');
  });
});

describe('lookup cache', () => {
  const ROWS = [
    { id: 1, host: '4lsg.com', path: '/offer', kind: 'page', target: 'promo', mode: 'serve', src_tag: null, is_site: 0, active: 1 },
    { id: 2, host: 'WWW.4lsg.com', path: '', kind: 'page', target: 'promo', mode: 'serve', src_tag: null, is_site: 1, active: 1 },
  ];
  function cacheDb(rows = ROWS) {
    const db = { n: 0, fail: false, rows, gate: null };
    db.query = async (sql) => {
      if (!/FROM host_routes WHERE active = 1/.test(String(sql))) return [[]];
      db.n += 1;
      const rows = db.rows;                 // the snapshot this query read
      if (db.gate) await db.gate;
      if (db.fail) throw new Error('db down');
      return [rows];
    };
    return db;
  }
  let now;
  let spy;
  let errSpy;
  beforeEach(() => {
    now = 1_800_000_000_000;
    spy = jest.spyOn(Date, 'now').mockImplementation(() => now);
    errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { spy.mockRestore(); errSpy.mockRestore(); });

  test('one query, then none for 60 s; host and path match case-insensitively; booleans are booleans', async () => {
    const db = cacheDb();
    expect(await svc.lookup(db, '4lsg.com', '/offer')).toMatchObject({ id: 1, is_site: false, active: true });
    expect(await svc.lookup(db, '4LSG.com', '/OFFER')).toMatchObject({ id: 1 });
    expect(await svc.lookup(db, 'www.4lsg.com', '')).toMatchObject({ id: 2, is_site: true });
    expect(await svc.lookup(db, '4lsg.com', '')).toBeNull();
    expect(await svc.lookup(db, '4lsg.com', '/offer/x')).toBeNull();
    expect(db.n).toBe(1);
    now += 59_999;
    await svc.lookup(db, '4lsg.com', '/offer');
    expect(db.n).toBe(1);
    now += 1;
    await svc.lookup(db, '4lsg.com', '/offer');
    expect(db.n).toBe(2);
  });

  test('a write drops the cache at once', async () => {
    const db = cacheDb();
    await svc.lookup(db, '4lsg.com', '/offer');
    svc.invalidate();
    db.rows = [];
    expect(await svc.lookup(db, '4lsg.com', '/offer')).toBeNull();
    expect(db.n).toBe(2);
  });

  test('create, update and remove each invalidate', async () => {
    for (const act of [
      (d) => create(d, {}),
      (d) => svc.update(d, 9, { active: false }),
      (d) => svc.remove(d, 9),
    ]) {
      svc._reset();
      const c = cacheDb();
      await svc.lookup(c, '4lsg.com', '/offer');
      const w = fakeDb({ id: 9, ...BASE, mode: 'serve', src_tag: null, is_site: 0, active: 1 });
      const realQuery = w.query;
      w.query = async (sql, p) => (/^DELETE FROM host_routes/.test(String(sql)) ? [{ affectedRows: 1 }] : realQuery(sql, p));
      await act(w);
      await svc.lookup(c, '4lsg.com', '/offer');
      expect(c.n).toBe(2);
    }
  });

  test('a write that lands while a refresh is in flight is not lost for 60 s', async () => {
    const db = cacheDb();
    let open;
    db.gate = new Promise((r) => { open = r; });
    const first = svc.lookup(db, '4lsg.com', '/offer');   // the refresh is out, holding the old rows
    await Promise.resolve();
    db.rows = [];                                         // the address is deleted…
    svc.invalidate();                                     // …by a write on this instance
    open();
    await first;                                          // this request may still see the old rows
    db.gate = null;
    expect(await svc.lookup(db, '4lsg.com', '/offer')).toBeNull();   // the next one must not
    expect(db.n).toBe(2);
    // and the cache is settled again afterwards
    await svc.lookup(db, '4lsg.com', '/offer');
    expect(db.n).toBe(2);
  });

  test('concurrent lookups on a cold cache share one query', async () => {
    const db = cacheDb();
    let open;
    db.gate = new Promise((r) => { open = r; });
    const all = Promise.all([svc.lookup(db, '4lsg.com', '/offer'), svc.lookup(db, '4lsg.com', '/offer'), svc.lookup(db, 'x', '')]);
    open();
    const [a, b, c] = await all;
    expect([a.id, b.id, c]).toEqual([1, 1, null]);
    expect(db.n).toBe(1);
  });

  test('a failed refresh never throws: no cache yet → null, and the next try waits 5 s', async () => {
    const db = cacheDb();
    db.fail = true;
    expect(await svc.lookup(db, '4lsg.com', '/offer')).toBeNull();
    expect(await svc.lookup(db, '4lsg.com', '/offer')).toBeNull();
    expect(db.n).toBe(1);                                   // not one query per request
    expect(errSpy).toHaveBeenCalledTimes(1);
    now += 5000;
    db.fail = false;
    expect(await svc.lookup(db, '4lsg.com', '/offer')).toMatchObject({ id: 1 });
    expect(db.n).toBe(2);
  });

  test('a failed refresh keeps serving the previous rows', async () => {
    const db = cacheDb();
    await svc.lookup(db, '4lsg.com', '/offer');
    now += 60_000;
    db.fail = true;
    expect(await svc.lookup(db, '4lsg.com', '/offer')).toMatchObject({ id: 1 });
    expect(db.n).toBe(2);
  });
});
