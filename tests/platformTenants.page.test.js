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
//   - Refresh reads again, and nothing reads by itself;
//   - the schema check (PC2.5): the list's word for what the server has kept
//     (in step / N behind / N ahead / N unaccounted / not checked / could not
//     check), the detail's findings as text, and "Check now", which asks for
//     that tenant with ?fresh=1 and brings the list's cell up to date.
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
    expect(SCRIPT).toContain("P.apiSend('/api/admin/platform/tenants/' + slug + (fresh === true ? '?fresh=1' : ''), 'GET')");
    expect(HTML).toContain('<link rel="stylesheet" href="/theme.css">');
    expect(HTML).not.toMatch(/style\.css/);
  });

  // Tenancy R1: the reader is the platform tenant; the row marked isImplicit is the WIRED tenant, another firm
  // wherever the two differ. No text of the page may call the wired tenant the reader's own.
  test('the source: no text says "this firm" or "tenant 1" of the wired tenant', () => {
    expect(SCRIPT).not.toMatch(/this firm|tenant 1\b/i);
    expect(HTML.replace(/<!--[\s\S]*?-->/g, '')).not.toMatch(/this firm|tenant 1\b/i);
  });
});

describe('the list', () => {
  test('one GET at load; a row per tenant, every cell as words', async () => {
    const p = await page();
    expect(p.calls).toEqual([{ p: '/api/admin/platform/tenants', method: 'GET', body: undefined }]);
    expect(p.rows().map(p.cells)).toEqual([
      ['4lsg (wired)', 'active', 'one.example.test', 'yc_one', '—', 'ok · 30 s ago', 'all recorded', 'the reference', '—'],
      ['acme', 'active', 'acme.platform.example.testwww.acme.example.test (pending)', 'yc_acme', 'acme-docs', 'ok · 30 s ago', 'all recorded', 'not checked', 'activate: done'],
    ]);
    expect([...p.d.querySelectorAll('#tenants thead th')].map((th) => th.textContent)).toEqual(['Tenant', 'Status', 'Hosts', 'Schema', 'Document bucket', 'Job runner', 'Migrations', 'Schema check', 'Provisioning']);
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
      drift: { behind: null, ahead: null, comments: null, orphans: null, checkedAt: EVIL, error: EVIL },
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
    expect(c[7]).toBe('—');                                                              // its status is not "active": the schema check has no word for it
    expect(c[8]).toBe(`${EVIL}: ${EVIL}`);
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
    [{ recorded: 4, walked: true, behind: [] }, 'all recorded'],
    [{ recorded: 4, walked: true, behind: ['scripts/a.js'] }, '1 not recorded here'],
    [{ recorded: 0, walked: true, behind: ['scripts/a.js', 'scripts/b.js'] }, '2 not recorded here'],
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

describe('the schema check (PC2.5)', () => {
  const D = (over = {}) => ({ behind: 0, ahead: 0, comments: 0, orphans: 0, checkedAt: '2026-12-29T11:58:00.000Z', error: null, ...over });
  const FINDINGS = [
    { class: 'missing_column', object: 'log.log_data', detail: 'tenant 1 has it, this tenant does not' },
    { class: 'orphan_custom', object: 'cases.cf_stray', detail: 'on this tenant: no active field definition accounts for this column' },
    { class: 'some_new_class', object: 'x.y', detail: 'a class this page has no words for' },
  ];

  test.each([
    [{ drift: null }, 'not checked', 'word'],
    [{ drift: D() }, 'in step', 'word good'],
    [{ drift: D({ comments: 1 }) }, 'in step · 1 comment differs', 'word good'],
    [{ drift: D({ comments: 3 }) }, 'in step · 3 comments differ', 'word good'],
    [{ drift: D({ behind: 2 }) }, '2 behind', 'word bad'],
    [{ drift: D({ ahead: 4 }) }, '4 ahead', 'word'],
    [{ drift: D({ behind: 2, ahead: 1, orphans: 3, comments: 9 }) }, '2 behind, 1 ahead, 3 unaccounted', 'word bad'],
    [{ drift: D({ orphans: 1 }) }, '1 unaccounted', 'word'],
    [{ drift: D({ behind: null, ahead: null, comments: null, orphans: null, error: 'DRIFT_TIMEOUT' }) }, 'could not check (DRIFT_TIMEOUT)', 'word bad'],
    [{ drift: D({ behind: 2 }), isImplicit: true }, 'the reference', 'word'],
    [{ drift: D({ behind: 2 }), status: 'suspended', health: null }, '—', 'word'],
    [{ drift: null, status: 'provisioning', health: null }, '—', 'word'],
    [{ drift: D({ behind: '7', ahead: -1, orphans: NaN }) }, 'in step', 'word good'],   // a count is a count: anything else is none
  ])('the list: %j → "%s"', async (over, words, cls) => {
    const p = await page({ get: list([tenant(over)]) });
    const td = p.rows()[0].children[7];
    expect([td.textContent, td.querySelector('.word').className]).toEqual([words, cls]);
  });

  test('the detail: the word, when it was checked, every finding as a line of text, and how many are not shown', async () => {
    const t = tenant({ drift: D({ behind: 1, orphans: 1, total: 240, findings: FINDINGS }) });
    const p = await page({ get: list([ONE, tenant()]), one: detail(t) });
    await p.click(p.rows()[1]);
    const body = p.E('detailBody');
    const h2 = [...body.querySelectorAll('h2')].find((h) => h.textContent === 'Schema check');
    const row = h2.nextElementSibling;
    expect(row.className).toBe('row');
    expect(row.querySelector('.word').textContent).toBe('1 behind, 1 unaccounted');
    expect(row.children[1].textContent).toMatch(/^Checked /);
    expect(row.querySelector('button#driftCheck').textContent).toBe('Check now');
    expect([...body.querySelectorAll('p.muted')].map((e) => e.textContent)).toContain('Compared with the wired tenant\'s schema, where every migration is applied first. Behind = the wired tenant has something this tenant lacks, or the two differ. A result is kept for ten minutes.');
    expect([...body.querySelectorAll('ul.plain li')].map((li) => li.textContent)).toEqual([
      'Column missing: log.log_data — tenant 1 has it, this tenant does not',
      'Custom column with no field: cases.cf_stray — on this tenant: no active field definition accounts for this column',
      'some_new_class: x.y — a class this page has no words for',
    ]);
    expect(body.textContent).toContain('The first 3 of 240 differences. All of them: node scripts/tenants.js drift --only acme --json');
    // what the detail learned is in the list too
    expect(p.rows()[1].children[7].textContent).toBe('1 behind, 1 unaccounted');
  });

  test('"Check now" asks for that tenant again with ?fresh=1, once, and draws the new answer in the detail and in the list', async () => {
    let n = 0;
    const p = await page({ one: () => { n += 1; return detail(tenant({ drift: n === 1 ? D({ behind: 3, total: 3, findings: FINDINGS }) : D({ total: 0, findings: [] }) })); } });
    await p.click(p.rows()[1]);
    expect(p.rows()[1].children[7].textContent).toBe('3 behind');
    await p.click(p.E('driftCheck'));
    expect(p.calls.map((c) => c.p)).toEqual(['/api/admin/platform/tenants', '/api/admin/platform/tenants/acme', '/api/admin/platform/tenants/acme?fresh=1']);
    expect(p.E('detailBody').querySelectorAll('ul.plain li')).toHaveLength(0);
    expect(p.E('detailBody').querySelector('.row .word').textContent).toBe('in step');
    expect(p.rows()[1].children[7].textContent).toBe('in step');
    expect(p.E('detailStatus').textContent).toBe('');
  });

  test.each([
    [{ drift: null }, 'not checked', null],
    [{ drift: D({ behind: null, error: 'ER_BAD_DB_ERROR', side: 'tenant', findings: [] }) }, 'could not check (ER_BAD_DB_ERROR)', 'The two schemas could not be compared (the tenant\'s schema could not be read).'],
    [{ drift: D({ behind: null, error: 'DRIFT_BLIND:triggers', side: 'reference', findings: [] }) }, 'could not check (DRIFT_BLIND:triggers)', 'The two schemas could not be compared (the wired tenant\'s schema could not be read).'],
    [{ drift: D({ behind: null, error: 'DRIFT_TIMEOUT', side: null, findings: [] }) }, 'could not check (DRIFT_TIMEOUT)', 'The two schemas could not be compared.'],
  ])('the detail of a tenant whose drift is %j: "%s", and the button is still there', async (over, word, sentence) => {
    const p = await page({ one: detail(tenant(over)) });
    await p.click(p.rows()[1]);
    const body = p.E('detailBody');
    expect(body.querySelector('.row').children[0].textContent).toBe(word);
    expect(body.querySelector('#driftCheck')).not.toBeNull();
    if (sentence) expect(body.textContent).toContain(sentence);
    expect(body.querySelectorAll('ul.plain li')).toHaveLength(0);
  });

  test.each([
    [{ isImplicit: true }, 'The wired tenant is the reference: every other tenant\'s schema is compared with this one.'],
    [{ status: 'suspended', health: null }, 'The schema of a tenant that is suspended is not compared here. On the command line: node scripts/tenants.js drift'],
  ])('no button where nothing is compared: %j', async (over, sentence) => {
    const p = await page({ one: detail(tenant({ ...over, drift: null })) });
    await p.click(p.rows()[1]);
    expect(p.E('detailBody').textContent).toContain(sentence);
    expect(p.E('detailBody').querySelector('#driftCheck')).toBeNull();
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
    expect([...body.querySelectorAll('h2')].map((h) => h.textContent)).toEqual(['Hosts', 'Stored database credentials', 'Provisioning', 'Migrations', 'Schema check']);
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
    expect(body.textContent).toContain('Every script recorded as applied on another tenant is recorded here too.');
    expect([...body.querySelectorAll('.scroll')]).toHaveLength(3);                       // every table inside its own scroll box

    await p.click(p.rows()[0].querySelector('button.slug'));
    expect(p.calls).toHaveLength(3);                                                     // one request, not two (the button's click reaches the row once)
    expect(p.calls[2].p).toBe('/api/admin/platform/tenants/4lsg');
  });

  test('the detail\'s text is text too; behind scripts are listed; states have their sentences', async () => {
    const t = tenant({ migrations: { recorded: 1, walked: true, behind: [EVIL, 'scripts/b.js'] }, credentialRoles: [], drift: { behind: 1, ahead: 0, comments: 0, orphans: 0, checkedAt: EVIL, error: null, total: 1, findings: [{ class: EVIL, object: EVIL, detail: EVIL }] } });
    const dt = detail(t);
    dt.tenant.provisioningSteps = [{ step: EVIL, status: EVIL, startedAt: null, finishedAt: null, detail: { note: EVIL } }];
    dt.tenant.recentMigrations = [{ id: 1, script: EVIL, sha256: 'x', outcome: EVIL, exitCode: 1, lastLine: EVIL, startedAt: null, finishedAt: null }];
    dt.tenant.hosts = [{ hostname: EVIL, role: EVIL, kind: EVIL, status: EVIL, verifiedAt: EVIL }];
    const p = await page({ one: dt });
    await p.click(p.rows()[1]);
    const body = p.E('detailBody');
    expect([p.d.querySelectorAll('img, b').length, p.d.querySelectorAll('script').length]).toEqual([0, 1]);   // the one script is the page's own
    expect(p.w.__pwned).toBeUndefined();
    expect([...body.querySelectorAll('ul.plain li')].map((li) => li.textContent)).toEqual([EVIL, 'scripts/b.js', `${EVIL}: ${EVIL} — ${EVIL}`]);
    expect(body.textContent).toContain('2 scripts are recorded as applied on another tenant and not here:');
    expect(body.textContent).toContain('No recorded run is not the same as not applied');
    // "behind" is the schema check's word: the Migrations part never says it
    const said = [];
    for (let n = [...body.querySelectorAll('h2')].find((h) => h.textContent === 'Migrations').nextElementSibling; n && n.tagName !== 'H2'; n = n.nextElementSibling) said.push(n.tagName === 'TABLE' ? '' : n.textContent);
    expect(said.length).toBeGreaterThan(2);
    expect(said.join(' ')).not.toMatch(/behind|up to date/i);
    expect(body.textContent).toContain('None stored.');
    expect(body.textContent).toContain(JSON.stringify({ note: EVIL }));
  });

  test.each([
    [{ ledgerTable: false }, { migrations: null }, 'Not recorded: the registry has no migration ledger yet.'],
    [{ provisioningTable: false }, {}, 'The registry has no provisioning ledger.'],
    [{}, { migrations: { recorded: 0, walked: false, behind: [] }, status: 'provisioning', health: null }, 'Migrations are not run on a tenant that is provisioning.'],
    [{}, { migrations: { recorded: 0, walked: true, behind: [] } }, 'Nothing recorded for this tenant.'],
    [{}, { migrations: { recorded: 2, walked: true, behind: [] } }, 'Every script recorded as applied on another tenant is recorded here too.'],
    [{}, { migrations: { recorded: 2, walked: true, behind: ['scripts/a.js'] } }, '1 script is recorded as applied on another tenant and not here:'],
    [{ docBucketColumn: false }, { docBucket: null }, 'Document bucket the registry has no document bucket column yet'],
    [{}, { docBucket: null }, 'Document bucket none'],
    [{}, { isImplicit: true, credentialRoles: [] }, 'None: the wired tenant uses the accounts of the service itself.'],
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
