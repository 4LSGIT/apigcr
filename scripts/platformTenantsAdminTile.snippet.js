// scripts/platformTenantsAdminTile.snippet.js — tenancy PC2: the Tenants tile
// on the Admin page of the PLATFORM tenant (id 1, the operator's own tenant —
// not the firm the service is wired to, wherever the two differ). NOT a node
// script: paste the whole file into the main YisraCase window's DevTools
// console on the platform tenant, as a signed-in superuser who holds firm.settings
// (CLAUDE.md "An action that needs Fred's own browser session"), AFTER the PC2
// deploy (the registry entry adminPlatformTenants and the route
// GET /api/admin/platform/tenants must exist on the running build). Until it
// runs, the page is listed under "More actions" in All and Ctrl-K.
//
// The Admin page is the firm's own document (ui_config scope firm, key layout,
// pages['firm:admin'].tiles — edited in-app since launcher-nits C4), so the
// tile is a data step, not a deploy, and it is the platform tenant's alone: on any other
// tenant the route answers "no such route", and this refuses there before it reads the
// layout. It asserts the base it expects (the running build knows the item;
// the route answers this session; the Admin page has tiles and the item is
// not among them), appends { item: 'adminPlatformTenants' } as the LAST tile,
// PUTs with the loaded version id as `base` (a concurrent edit is a 409,
// nothing written), re-reads to prove the tile is last and every tile before
// it is as it was, and ends on ONE GO / NO-GO line. Re-running it after a GO
// is a NO-GO that changes nothing.
(async () => {
  const say = (s) => console.log(s);
  const ITEM = 'adminPlatformTenants';
  try {
  if (!window.FEATURE_REGISTRY || !window.FEATURE_REGISTRY[ITEM]) return say('NO-GO — paste this to Claude: the running build has no ' + ITEM + ' item (is PC2 deployed? reload the shell and try again)');
  let seen;
  try { seen = await apiSend('/api/admin/platform/tenants'); } catch (e) {
    if (e && e.status === 404) return say('NO-GO (nothing to do) — this is not the platform operator\'s firm: the Tenants page does not exist here, so no tile is added');
    throw e;
  }
  if (!seen || !seen.registry || !Array.isArray(seen.tenants)) return say('NO-GO — paste this to Claude: GET /api/admin/platform/tenants did not answer with the list');
  const cfg = await apiSend('/api/ui-config');
  if (!cfg || cfg.status !== 'success' || !cfg.can_edit_firm) return say('NO-GO — paste this to Claude: /api/ui-config did not answer with can_edit_firm (are you a firm.settings holder?)');
  const layout = JSON.parse(JSON.stringify(cfg.firm.layout || {}));
  const pages = layout.pages || {};
  const admin = pages['firm:admin'];
  if (!admin || !Array.isArray(admin.tiles) || !admin.tiles.length) return say('NO-GO — paste this to Claude: the firm layout has no firm:admin page with tiles');
  const ids = admin.tiles.filter((t) => t.item).map((t) => t.item);
  if (ids.includes(ITEM)) return say('NO-GO (nothing to do) — ' + ITEM + ' is already on the Admin page at position ' + ids.indexOf(ITEM));
  const before = JSON.stringify(admin.tiles);
  admin.tiles.push({ item: ITEM });
  const base = cfg.firm_versions ? cfg.firm_versions.layout : undefined;
  const put = await apiSend('/api/ui-config', 'PUT', { scope: 'firm', config_key: 'layout', config: layout, ...(base !== undefined ? { base } : {}) });
  if (!put || put.status !== 'success') return say('NO-GO — paste this to Claude: the PUT failed: ' + JSON.stringify(put));
  const again = await apiSend('/api/ui-config');
  const after = (((again.firm || {}).layout || {}).pages || {})['firm:admin'];
  const tiles = after && Array.isArray(after.tiles) ? after.tiles : [];
  const last = tiles[tiles.length - 1];
  if (!last || last.item !== ITEM || JSON.stringify(tiles.slice(0, -1)) !== before) return say('NO-GO — paste this to Claude: re-read does not show ' + ITEM + ' as the last tile with the others unchanged: ' + JSON.stringify(tiles.filter((t) => t.item).map((t) => t.item)) + ' (tiles before: ' + before + ')');
  say('GO — ' + ITEM + ' is the last tile of the Admin page (' + ids.length + ' item tiles before it, unchanged; firm layout version ' + (put.version_id ?? '?') + ', changed=' + put.changed + '). Reload the shell to see it.');
  } catch (e) {   // apiSend throws on any non-2xx (a stale base is a 409, a grammar refusal a 400) and on a network error: still ONE line
    say('NO-GO — paste this to Claude: ' + (e && e.status ? e.status + ' ' : '') + (e && e.message || e));
  }
})();
