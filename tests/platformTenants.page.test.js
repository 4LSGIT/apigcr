// tests/platformTenants.page.test.js
//
// public/platformTenants.html — the platform operator's Tenants page — in
// jsdom, driven through its rendered controls. The parent shell is a stand-in
// whose apiSend records every call and throws the way the shell's does
// (an Error carrying .status and .body).
//
// WHAT IS LOCKED
//   - another party's text (a slug, a host name, a code, a ledger line) is
//     written as text, never as markup; the source has no HTML sink and no
//     inline handler;
//   - the list: one row per tenant with its status, hosts, schema, bucket,
//     the job runner's word (ok / stale past five minutes / no answer / none),
//     the migrations word and the last provisioning step;
//   - the registry line; the sentences for: not the platform tenant (404),
//     the registry switched off, an empty registry, a registry that cannot be
//     read (503), any other failure, and a page opened outside the shell;
//   - a click on a row (or its slug button) asks for that tenant and draws
//     its detail; a slug that is not one is never put in a path; Close; a
//     late answer for a tenant no longer open draws nothing;
//   - Refresh reads again, and nothing reads by itself.
//
// Every name is made up (example.test; yc_*).
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const HTML = fs.readFileSync(path.join(__dirname, '../public/platformTenants.html'), 'utf8');
const SCRIPT = /<script>\n([\s\S]*?)<\/script>\s*<\/body>/.exec(HTML)[1];
const PATCHED = SCRIPT.replace('const P = window.parent;', 'const P = window.__parent;');

const EVIL = '<img src=x onerror="window.__pwned=1"><b>bold</b>';
const REG = { enabled: true, loads: 9, lastLoadAt: '2026-12-29T11:59:30.000Z', lastOkAt: '2026-12-29T11:59:30.000Z', consecutiveFailures: 0, lastErrorCode: null, liveCount: 3, docBucketColumn: true };
const tenant = (over = {}) => ({
  id: 2, slug: 'acme', status: 'active', isImplicit: false, dbName: 'yc_acme', docBucket: 'acme-docs', createdAt: '2026-12-01T00:00:00.000Z',
  hosts: [{ hostname: 'acme.platform.example.test', role: 'app', kind: 'platform', status: 'active', verifiedAt: null }, { hostname: 'www.acme.example.test', role: 'public', kind: 'custom', status: 'pending', verifiedAt: null }],
  credentialRoles: ['app', 'ro'], provisioning: { lastStep: 'activate', lastStatus: 'done', at: '2026-12-01T03:00:05.000Z' },
  migrations: { recorded: 3, walked: true, behind: [] },
  health: { ok: true, heartbeatAt: '2026-12-29T11:59:30.000Z', heartbeatAgeSec: 30, alertSweepAt: '2026-12-29T11:00:00.000Z', error: null },
  ...over,
});
const ONE = tenant({ id: 1, slug: '4lsg', isImplicit: true, dbName: 'yc_one', docBucket: null, hosts: [{ hostname: 'one.example.test', role: 'app', kind: 'custom', status: 'active', verifiedAt: null }], credentialRoles: [], provisioning: null });
const list = (tenants = [ONE, tenant()], over = {}) => ({ asOf: '2026-12-29T12:00:00.000Z', registry: REG, ledgerTable: true, provisioningTable: true, docBucketColumn: true, tenants, ...over });
const detail = (t = tenant(), over = {}) => ({
  asOf: '2026-12-29T12:00:00.000Z', registry: REG, ledgerTable: true, provisioningTable: true, docBucketColumn: true,
  tenant: {
    ...t,
    provisioningSteps: [{ step: 'schema', status: 'done', startedAt: '2026-12-01T01:00:00.000Z', finishedAt: '2026-12-01T01:10:00.000Z', detail: { statements: 412 } }, { step: 'activate', status: 'done', startedAt: '2026-12-01T03:00:00.000Z', finishedAt: '2026-12-01T03:00:05.000Z', detail: null }],
    recentMigrations: [{ id: 5, script: 'scripts/b.js', sha256: 'a'.repeat(64), outcome: 'applied', exitCode: 0, lastLine: 'GO — b', startedAt: '2026-12-11T00:01:00.000Z', finishedAt: '2026-12-11T00:11:00.000Z' }],
  },
  ...over,
});
const httpError = (status, body = {}) => Object.assign(new Error(body.error || `HTTP ${status}`), { status, body });

const settle = async () => { for (let i = 0; i < 6; i++) await new Promise((r) => setImmediate(r)); };

/** `get`: what the list answers; `one`: what a tenant's detail answers — a value, an Error, or a function of the path. */
async function page({ get = list(), one = detail(), noParent = false, crossOrigin = false } = {}) {
  const dom = new JSDOM(HTML.replace('<script src="/themeSync.js"></script>', ''), { runScripts: 'outside-only', url: 'https://app.example.test/platformTenants.html', pretendToBeVisual: true });
  const w = dom.window; const d = w.document;
  const calls = [];
  const state = { get, one };
  const parent = {
    apiSend: async (p, method = 'GET', body) => {
      calls.push({ p, method, body });
      const out = p === '/api/admin/platform/tenants' ? state.get : state.one;
      const v = typeof out === 'function' ? await out(p) : out;
      if (v instanceof Error) throw v;
      return v;
    },
  };
  w.__parent = noParent ? w : (crossOrigin ? { get apiSend() { throw new Error('cross-origin'); } } : parent);
  w.eval(PATCHED);
  await settle();
  const E = (id) => d.getElementById(id);
  const click = async (n) => { n.dispatchEvent(new w.MouseEvent('click', { bubbles: true })); await settle(); };
  const rows = () => [...d.querySelectorAll('#rows tr.tenant')];
  const cells = (tr) => [...tr.children].map((td) => td.textContent);
  const shown = (id) => !E(id).hidden;
  return { w, d, E, click, calls, state, rows, cells, shown };
}

describe('where it may run', () => {
  test('opened on its own, or under a parent it cannot read: it says so (or nothing) and asks nothing', async () => {
    const alone = await page({ noParent: true });
    expect(alone.E('status').textContent).toBe('Open this page from inside YisraCase.');
    expect(alone.calls).toEqual([]);
    expect(alone.shown('refresh')).toBe(false);
    const foreign = await page({ crossOrigin: true });
    expect(foreign.calls).toEqual([]);
    expect(foreign.rows()).toEqual([]);
  });

  test('the source: no HTML sink, no inline handler, no timer that reads again, the boot line the test relies on once', () => {
    expect(SCRIPT).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|DOMParser|srcdoc/);
    expect(HTML).not.toMatch(/\son[a-z]+\s*=\s*["']/i);
    expect(SCRIPT).not.toMatch(/setInterval/);
    expect(SCRIPT.match(/setTimeout\(/g)).toEqual(['setTimeout(']);                    // waitForParent's own poll
    expect(SCRIPT.split('const P = window.parent;')).toHaveLength(2);
    expect(SCRIPT.match(/apiSend\('/g)).toEqual(["apiSend('", "apiSend('"]);
    expect(SCRIPT).toContain("P.apiSend('/api/admin/platform/tenants', 'GET')");
    expect(SCRIPT).toContain("P.apiSend('/api/admin/platform/tenants/' + slug, 'GET')");
    expect(HTML).toContain('<link rel="stylesheet" href="/theme.css">');
    expect(HTML).not.toMatch(/style\.css/);
  });
});

describe('the list', () => {
  test('one GET at load; a row per tenant, every cell as words', async () => {
    const p = await page();
    expect(p.calls).toEqual([{ p: '/api/admin/platform/tenants', method: 'GET', body: undefined }]);
    expect(p.rows().map(p.cells)).toEqual([
      ['4lsg (this firm)', 'active', 'one.example.test', 'yc_one', '—', 'ok · 30 s ago', 'up to date', '—'],
      ['acme', 'active', 'acme.platform.example.testwww.acme.example.test (pending)', 'yc_acme', 'acme-docs', 'ok · 30 s ago', 'up to date', 'activate: done'],
    ]);
    expect([...p.d.querySelectorAll('#tenants thead th')].map((th) => th.textContent)).toEqual(['Tenant', 'Status', 'Hosts', 'Schema', 'Document bucket', 'Job runner', 'Migrations', 'Provisioning']);
    expect(p.shown('tableBox')).toBe(true);
    expect(p.shown('notice')).toBe(false);
    expect(p.E('status').textContent).toBe('');
    expect(p.E('registryLine').textContent).toBe('Registry: on. Last read 30 s ago. No failed reads.');
    expect(p.rows()[1].querySelector('.badge').className).toBe('badge active');
    expect(p.shown('detailCard')).toBe(false);
  });

  test('another party\'s text is text: a hostile slug, host, schema, bucket, status, code and step create no element and run nothing', async () => {
    const bad = tenant({
      slug: EVIL, status: EVIL, dbName: EVIL, docBucket: EVIL,
      hosts: [{ hostname: EVIL, role: EVIL, kind: EVIL, status: EVIL, verifiedAt: null }],
      provisioning: { lastStep: EVIL, lastStatus: EVIL, at: null },
      health: { ok: false, heartbeatAt: null, heartbeatAgeSec: null, alertSweepAt: null, error: EVIL },
    });
    const p = await page({ get: list([bad], { registry: { ...REG, consecutiveFailures: 2, lastErrorCode: EVIL } }) });
    expect(p.rows()).toHaveLength(1);
    expect([p.d.querySelectorAll('img, b').length, p.d.querySelectorAll('script').length]).toEqual([0, 1]);   // the one script is the page's own
    expect(p.w.__pwned).toBeUndefined();
    const c = p.cells(p.rows()[0]);
    expect(c[0]).toBe(EVIL);
    expect(c[1]).toBe(EVIL);
    expect(c[2]).toBe(`${EVIL} (${EVIL})`);
    expect([c[3], c[4]]).toEqual([EVIL, EVIL]);
    expect(c[5]).toBe(`no answer (${EVIL})`);
    expect(c[7]).toBe(`${EVIL}: ${EVIL}`);
    expect(p.E('registryLine').textContent).toContain(`2 reads in a row failed (${EVIL}); the last good list is in use.`);
    expect(p.rows()[0].querySelector('.badge').className).toBe('badge');               // an unknown status is no class name
    // and a click on it asks for nothing: that text is not a slug
    await p.click(p.rows()[0]);
    expect(p.calls).toHaveLength(1);
    expect(p.shown('detailCard')).toBe(false);
  });

  test.each([
    [{ ok: true, heartbeatAgeSec: 300 }, 'active', 'ok · 5 min ago', 'word good'],
    [{ ok: true, heartbeatAgeSec: 301 }, 'active', 'stale · 5 min ago', 'word bad'],
    [{ ok: true, heartbeatAgeSec: 7200 }, 'active', 'stale · 2 h ago', 'word bad'],
    [null, 'suspended', 'suspended', 'word'],
    [{ ok: true, heartbeatAgeSec: 7200 }, 'suspended', 'suspended', 'word'],
    [null, 'provisioning', '—', 'word'],
    [{ ok: true, heartbeatAgeSec: 0 }, 'active', 'ok · 0 s ago', 'word good'],
    [{ ok: true, heartbeatAgeSec: null }, 'active', 'no heartbeat yet', 'word'],
    [{ ok: false, heartbeatAgeSec: null, error: 'HEALTH_TIMEOUT' }, 'active', 'no answer (HEALTH_TIMEOUT)', 'word bad'],
    [{ ok: false, heartbeatAgeSec: 10, error: null }, 'active', 'no answer', 'word bad'],
    [null, 'provisioning', '—', 'word'],
  ])('the job runner: %j on a tenant that is %s → "%s"', async (health, status, words, cls) => {
    const p = await page({ get: list([tenant({ health, status })]) });
    const td = p.rows()[0].children[5];
    expect([td.textContent, td.querySelector('.word').className]).toEqual([words, cls]);
  });

  test.each([
    [null, 'not recorded'],
    [{ recorded: 4, walked: true, behind: [] }, 'up to date'],
    [{ recorded: 4, walked: true, behind: ['scripts/a.js'] }, '1 behind'],
    [{ recorded: 0, walked: true, behind: ['scripts/a.js', 'scripts/b.js'] }, '2 behind'],
    [{ recorded: 0, walked: true, behind: [] }, 'not recorded'],
    [{ recorded: 0, walked: false, behind: [] }, '—'],
  ])('migrations: %j → "%s"', async (migrations, words) => {
    const p = await page({ get: list([tenant({ migrations })]) });
    expect(p.rows()[0].children[6].textContent).toBe(words);
  });

  test('the registry line: failures, a registry never read, no bucket column', async () => {
    const line = async (registry) => (await page({ get: list([ONE], { registry }) })).E('registryLine').textContent;
    expect(await line({ ...REG, consecutiveFailures: 1, lastErrorCode: 'REGISTRY_TIMEOUT', lastOkAt: '2026-12-29T11:50:00.000Z' })).toBe('Registry: on. Last read 10 min ago. 1 read in a row failed (REGISTRY_TIMEOUT); the last good list is in use.');
    expect(await line({ ...REG, lastOkAt: null })).toBe('Registry: on. Not read yet. No failed reads.');
    expect(await line({ ...REG, docBucketColumn: false })).toBe('Registry: on. Last read 30 s ago. No failed reads. The registry has no document bucket column yet.');
  });
});

describe('the sentences', () => {
  test('404 — not the platform tenant: one sentence, no table, no Refresh, nothing else asked', async () => {
    const p = await page({ get: httpError(404) });
    expect(p.E('notice').textContent).toBe('This page is for the platform operator.');
    expect([p.shown('notice'), p.shown('tableBox'), p.shown('registryLine'), p.shown('refresh'), p.shown('intro'), p.shown('detailCard')]).toEqual([true, false, false, false, false, false]);
    expect(p.E('status').textContent).toBe('');
    expect(p.rows()).toEqual([]);
    expect(p.calls).toHaveLength(1);
  });

  test('the registry switched off: its sentence, no table', async () => {
    const p = await page({ get: { registry: { enabled: false }, tenants: [] } });
    expect(p.E('registryLine').textContent).toBe('The tenant registry is switched off on this deployment: there is one firm and no list to show.');
    expect([p.shown('registryLine'), p.shown('tableBox'), p.shown('notice')]).toEqual([true, false, false]);
  });

  test('an empty registry: its sentence under the registry line', async () => {
    const p = await page({ get: list([]) });
    expect(p.E('notice').textContent).toBe('The registry holds no tenant.');
    expect([p.shown('notice'), p.shown('tableBox'), p.shown('registryLine')]).toEqual([true, false, true]);
  });

  test('503 — the registry cannot be read: the sentence with the code as text, nothing of an older list left on the page', async () => {
    const p = await page();
    expect(p.rows()).toHaveLength(2);
    p.state.get = httpError(503, { error: 'The tenant registry could not be read.', code: 'registry_unreadable', cause: EVIL });
    await p.click(p.E('refresh'));
    expect(p.E('status').textContent).toBe(`The tenant registry could not be read just now. Nothing is shown. Press Refresh to try again. (${EVIL})`);
    expect(p.E('status').className).toBe('status err');
    expect(p.rows()).toEqual([]);
    expect([p.shown('tableBox'), p.shown('registryLine'), p.shown('refresh')]).toEqual([false, false, true]);
    expect(p.d.querySelectorAll('img, b').length).toBe(0);
    // and it comes back
    p.state.get = list();
    await p.click(p.E('refresh'));
    expect(p.rows()).toHaveLength(2);
    expect(p.E('status').textContent).toBe('');
  });

  test('any other failure, or an answer that is not the list: the error\'s words, no table', async () => {
    const a = await page({ get: httpError(500, { error: 'Something broke.' }) });
    expect([a.E('status').textContent, a.E('status').className, a.shown('tableBox')]).toEqual(['Something broke.', 'status err', false]);
    const b = await page({ get: { status: 'ok' } });
    expect([b.E('status').textContent, b.shown('tableBox')]).toEqual(['The list could not be read.', false]);
  });
});

describe('one tenant', () => {
  test('a click on the row asks for that tenant and draws its detail; the slug button does the same, once', async () => {
    const p = await page();
    await p.click(p.rows()[1].children[3]);                                              // a cell of the row
    expect(p.calls[1]).toEqual({ p: '/api/admin/platform/tenants/acme', method: 'GET', body: undefined });
    expect(p.shown('detailCard')).toBe(true);
    expect(p.E('detailTitle').textContent).toBe('acme');
    const body = p.E('detailBody');
    expect([...body.querySelectorAll('h2')].map((h) => h.textContent)).toEqual(['Hosts', 'Stored database credentials', 'Provisioning', 'Migrations']);
    const facts = [...body.querySelector('.facts').children].map((x) => x.textContent);
    expect(facts.slice(0, 4)).toEqual(['Status active', 'Tenant number 2', 'Schema yc_acme', 'Document bucket acme-docs']);
    expect(facts[5]).toBe('Job runner ok · 30 s ago');
    const tables = [...body.querySelectorAll('table')].map((t) => [...t.querySelectorAll('tr')].map((tr) => [...tr.children].map((c) => c.textContent)));
    expect(tables[0][0]).toEqual(['Host name', 'Role', 'Kind', 'Status', 'Verified']);
    expect(tables[0].slice(1).map((r) => r.slice(0, 4))).toEqual([['acme.platform.example.test', 'app', 'platform', 'active'], ['www.acme.example.test', 'public', 'custom', 'pending']]);
    expect(tables[1].map((r) => [r[0], r[1], r[4]])).toEqual([['Step', 'Status', 'What it left'], ['schema', 'done', '{"statements":412}'], ['activate', 'done', '—']]);
    expect(tables[2].map((r) => [r[0], r[1], r[3]])).toEqual([['Script', 'Outcome', 'Its last line'], ['scripts/b.js', 'applied', 'GO — b']]);
    expect(body.textContent).toContain('Stored for: app, ro.');
    expect(body.textContent).toContain('Which accounts are stored, never their passwords.');
    expect(body.textContent).toContain('Up to date with every script recorded as applied on another tenant.');
    expect([...body.querySelectorAll('.scroll')]).toHaveLength(3);                       // every table inside its own scroll box

    await p.click(p.rows()[0].querySelector('button.slug'));
    expect(p.calls).toHaveLength(3);                                                     // one request, not two (the button's click reaches the row once)
    expect(p.calls[2].p).toBe('/api/admin/platform/tenants/4lsg');
  });

  test('the detail\'s text is text too; behind scripts are listed; states have their sentences', async () => {
    const t = tenant({ migrations: { recorded: 1, walked: true, behind: [EVIL, 'scripts/b.js'] }, credentialRoles: [] });
    const dt = detail(t);
    dt.tenant.provisioningSteps = [{ step: EVIL, status: EVIL, startedAt: null, finishedAt: null, detail: { note: EVIL } }];
    dt.tenant.recentMigrations = [{ id: 1, script: EVIL, sha256: 'x', outcome: EVIL, exitCode: 1, lastLine: EVIL, startedAt: null, finishedAt: null }];
    dt.tenant.hosts = [{ hostname: EVIL, role: EVIL, kind: EVIL, status: EVIL, verifiedAt: EVIL }];
    const p = await page({ one: dt });
    await p.click(p.rows()[1]);
    const body = p.E('detailBody');
    expect([p.d.querySelectorAll('img, b').length, p.d.querySelectorAll('script').length]).toEqual([0, 1]);   // the one script is the page's own
    expect(p.w.__pwned).toBeUndefined();
    expect([...body.querySelectorAll('ul.plain li')].map((li) => li.textContent)).toEqual([EVIL, 'scripts/b.js']);
    expect(body.textContent).toContain('Behind on 2 scripts:');
    expect(body.textContent).toContain('None stored.');
    expect(body.textContent).toContain(JSON.stringify({ note: EVIL }));
  });

  test.each([
    [{ ledgerTable: false }, { migrations: null }, 'Not recorded: the registry has no migration ledger yet.'],
    [{ provisioningTable: false }, {}, 'The registry has no provisioning ledger.'],
    [{}, { migrations: { recorded: 0, walked: false, behind: [] }, status: 'provisioning', health: null }, 'Migrations are not run on a tenant that is provisioning.'],
    [{}, { migrations: { recorded: 0, walked: true, behind: [] } }, 'Nothing recorded for this tenant.'],
    [{ docBucketColumn: false }, { docBucket: null }, 'Document bucket the registry has no document bucket column yet'],
    [{}, { docBucket: null }, 'Document bucket none'],
    [{}, { isImplicit: true, credentialRoles: [] }, 'None: this firm uses the accounts of the service itself.'],
    [{}, { hosts: [] }, 'No host name.'],
  ])('detail states: %j %j → "%s"', async (over, tOver, words) => {
    const p = await page({ one: detail(tenant(tOver), over) });
    await p.click(p.rows()[1]);
    expect(p.E('detailBody').textContent).toContain(words);
  });

  test('Close hides it; a tenant that is gone, and a registry that cannot be read, each say so', async () => {
    const p = await page();
    await p.click(p.rows()[1]);
    expect(p.shown('detailCard')).toBe(true);
    await p.click(p.E('detailClose'));
    expect([p.shown('detailCard'), p.E('detailBody').childNodes.length]).toEqual([false, 0]);
    p.state.one = httpError(404, { code: 'tenant_not_found' });
    await p.click(p.rows()[1]);
    expect([p.E('detailStatus').textContent, p.E('detailBody').childNodes.length, p.shown('detailCard')]).toEqual(['This tenant is no longer on the registry. Press Refresh.', 0, true]);
    expect(p.shown('tableBox')).toBe(true);                                              // the list stays: this 404 is about one tenant
    p.state.one = httpError(503, { cause: 'X' });
    await p.click(p.rows()[1]);
    expect(p.E('detailStatus').textContent).toBe('The tenant registry could not be read just now. Nothing is shown. Press Refresh to try again.');
  });

  test('a late answer for a tenant that is no longer the one open draws nothing', async () => {
    let release;
    const slow = new Promise((r) => { release = r; });
    const p = await page({ one: (path) => (path.endsWith('/acme') ? slow : detail(ONE)) });
    await p.click(p.rows()[1]);                                                          // acme: pending
    await p.click(p.rows()[0]);                                                          // 4lsg: answered
    expect(p.E('detailTitle').textContent).toBe('4lsg');
    release(detail(tenant()));
    await settle();
    expect(p.E('detailTitle').textContent).toBe('4lsg');
    expect(p.E('detailBody').textContent).toContain('Schema yc_one');
  });

  test('Refresh reads the list again and, with a tenant open, that tenant again; nothing reads by itself', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    try {
      const p = await page();
      await p.click(p.rows()[1]);
      expect(p.calls.map((c) => c.p)).toEqual(['/api/admin/platform/tenants', '/api/admin/platform/tenants/acme']);
      jest.advanceTimersByTime(60 * 60 * 1000);
      await settle();
      expect(p.calls).toHaveLength(2);
      await p.click(p.E('refresh'));
      expect(p.calls.map((c) => c.p).slice(2)).toEqual(['/api/admin/platform/tenants', '/api/admin/platform/tenants/acme']);
      expect(p.shown('detailCard')).toBe(true);
    } finally { jest.useRealTimers(); }
  });
});
