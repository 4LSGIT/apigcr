// tests/platformTenantsAdminTile.snippet.test.js
//
// scripts/platformTenantsAdminTile.snippet.js, run as it is pasted: in a
// window that has apiSend and FEATURE_REGISTRY. The stub's shapes are the
// routes' own (routes/api.uiConfig.js: GET answers { status, firm: { layout },
// can_edit_firm, firm_versions: { layout } }; PUT takes { scope, config_key,
// config, base } and answers { status, changed, versioned, version_id };
// routes/admin.platform.js: 404 on any tenant but tenant 1). The document is
// kept the way MySQL keeps JSON: a copy, read back.
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'platformTenantsAdminTile.snippet.js'), 'utf8');
const ITEM = 'adminPlatformTenants';
const TILES = () => [{ item: 'adminUsers' }, { break: true }, { item: 'adminSystemAlerts' }];
const httpError = (status, message) => Object.assign(new Error(message || `HTTP ${status}`), { status });

async function run({ tiles = TILES(), registry = { [ITEM]: {} }, platform = { registry: { enabled: true }, tenants: [] }, canEdit = true, put = null, mangle = null } = {}) {
  const store = { layout: { pages: { 'firm:admin': { tiles }, 'firm:more': { tiles: [{ item: 'moreManuals' }] } } }, version: 7 };
  const calls = [];
  const lines = [];
  const apiSend = async (p, method = 'GET', body) => {
    calls.push({ p, method, body: body === undefined ? undefined : JSON.parse(JSON.stringify(body)) });
    if (p === '/api/admin/platform/tenants') { if (platform instanceof Error) throw platform; return platform; }
    if (p === '/api/ui-config' && method === 'GET') {
      return { status: 'success', firm: { layout: JSON.parse(JSON.stringify(store.layout)) }, user: {}, can_edit_firm: canEdit, ...(canEdit ? { firm_versions: { layout: store.version } } : {}) };
    }
    if (p === '/api/ui-config' && method === 'PUT') {
      if (put instanceof Error) throw put;
      if (body.base !== store.version) throw httpError(409, 'The firm layout changed since you loaded it.');
      store.layout = JSON.parse(JSON.stringify(body.config));
      if (mangle) mangle(store.layout);
      store.version += 1;
      return { status: 'success', changed: true, versioned: true, version_id: store.version };
    }
    throw new Error('unscripted call: ' + method + ' ' + p);
  };
  const window = { FEATURE_REGISTRY: registry };
  vm.runInNewContext(SOURCE, { window, apiSend, console: { log: (s) => lines.push(String(s)) }, JSON, Array });
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  return { lines, calls, store, puts: calls.filter((c) => c.method === 'PUT') };
}

describe('scripts/platformTenantsAdminTile.snippet.js', () => {
  test('GO: the tile is appended as the last one, with the loaded version as base; every other page and tile is as it was', async () => {
    const r = await run();
    expect(r.lines).toEqual([`GO — ${ITEM} is the last tile of the Admin page (2 item tiles before it, unchanged; firm layout version 8, changed=true). Reload the shell to see it.`]);
    expect(r.puts).toEqual([{ p: '/api/ui-config', method: 'PUT', body: { scope: 'firm', config_key: 'layout', base: 7, config: { pages: { 'firm:admin': { tiles: [...TILES(), { item: ITEM }] }, 'firm:more': { tiles: [{ item: 'moreManuals' }] } } } } }]);
    expect(r.calls.map((c) => `${c.method} ${c.p}`)).toEqual(['GET /api/admin/platform/tenants', 'GET /api/ui-config', 'PUT /api/ui-config', 'GET /api/ui-config']);
  });

  test('run again after a GO: one NO-GO line, nothing written', async () => {
    const r = await run({ tiles: [...TILES(), { item: ITEM }] });
    expect(r.lines).toEqual([`NO-GO (nothing to do) — ${ITEM} is already on the Admin page at position 2`]);
    expect(r.puts).toEqual([]);
  });

  test.each([
    ['any tenant but tenant 1 (the route is a 404)', { platform: httpError(404) }, "NO-GO (nothing to do) — this is not the platform operator's firm: the Tenants page does not exist here, so no tile is added"],
    ['a build without the item', { registry: {} }, `NO-GO — paste this to Claude: the running build has no ${ITEM} item (is PC2 deployed? reload the shell and try again)`],
    ['the route refusing this session', { platform: httpError(403, 'Superuser access required') }, 'NO-GO — paste this to Claude: 403 Superuser access required'],
    ['the route answering something else', { platform: { ok: true } }, 'NO-GO — paste this to Claude: GET /api/admin/platform/tenants did not answer with the list'],
    ['no firm.settings', { canEdit: false }, 'NO-GO — paste this to Claude: /api/ui-config did not answer with can_edit_firm (are you a firm.settings holder?)'],
    ['an Admin page with no tiles', { tiles: [] }, 'NO-GO — paste this to Claude: the firm layout has no firm:admin page with tiles'],
  ])('%s: one NO-GO line, nothing written', async (_n, how, line) => {
    const r = await run(how);
    expect(r.lines).toEqual([line]);
    expect(r.puts).toEqual([]);
  });

  test('a refused write is one NO-GO line', async () => {
    const r = await run({ put: httpError(409, 'The firm layout changed since you loaded it.') });
    expect(r.lines).toEqual(['NO-GO — paste this to Claude: 409 The firm layout changed since you loaded it.']);
  });

  test.each([
    ['the tile is not last', (l) => { l.pages['firm:admin'].tiles.reverse(); }],
    ['another tile changed', (l) => { l.pages['firm:admin'].tiles[0] = { item: 'adminTools' }; }],
    ['the tile is missing', (l) => { l.pages['firm:admin'].tiles.pop(); }],
  ])('the re-read is what decides: stored with %s → NO-GO', async (_n, mangle) => {
    const r = await run({ mangle });
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatch(new RegExp(`^NO-GO — paste this to Claude: re-read does not show ${ITEM} as the last tile with the others unchanged: `));
  });

  test('the source prints no secret and names the route by its real path', () => {
    expect(SOURCE).toContain("apiSend('/api/admin/platform/tenants')");
    expect(SOURCE.match(/apiSend\('\/api\/ui-config', 'PUT'/g)).toHaveLength(1);
    expect(SOURCE).not.toMatch(/localStorage|sessionStorage|token|password/i);
  });
});
