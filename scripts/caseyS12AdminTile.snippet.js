// scripts/caseyS12AdminTile.snippet.js — Casey v2 S12: ONE Casey Admin tile on
// the firm's Admin page in place of the two it merges (Casey Notes, Casey
// Chats). NOT a node script: paste the whole file into the main YisraCase
// window's DevTools console as a signed-in holder of firm.settings (CLAUDE.md
// "An action that needs Fred's own browser session"), AFTER the S12 deploy
// (the registry entry adminCasey must exist on the running build; the old
// ids are retired there, so until this runs the page shows no Casey tile and
// Casey Admin is listed under "More actions" in All and Ctrl-K).
//
// The Admin page is the firm's own document (ui_config scope firm, key layout,
// pages['firm:admin'].tiles — edited in-app since launcher-nits C4), so the
// swap is a data step, not a deploy: this reads the document, asserts the base
// it expects (adminCaseyNotes immediately followed by adminCaseyChats, as
// scripts/caseyS4aAdminTile.snippet.js and caseyS4bAdminTile.snippet.js left
// them; adminCasey absent), replaces the pair with { item: 'adminCasey' } at
// the first one's position, PUTs with the loaded version id as `base` (a
// concurrent edit is a 409, nothing written), re-reads to prove it, and ends
// on ONE GO / NO-GO line. Re-running it after a GO is a NO-GO that changes
// nothing. The two retired ids are soft references: had this never run, the
// shell would drop them at render — this run only tidies the document.
(async () => {
  const say = (s) => console.log(s);
  try {
  const cfg = await apiSend('/api/ui-config');
  if (!cfg || cfg.status !== 'success' || !cfg.can_edit_firm) return say('NO-GO — paste this to Claude: /api/ui-config did not answer with can_edit_firm (are you a firm.settings holder?)');
  const layout = JSON.parse(JSON.stringify(cfg.firm.layout || {}));
  const pages = layout.pages || {};
  const admin = pages['firm:admin'];
  if (!admin || !Array.isArray(admin.tiles)) return say('NO-GO — paste this to Claude: the firm layout has no firm:admin page with tiles');
  const ids = admin.tiles.filter((t) => t.item).map((t) => t.item);
  if (ids.includes('adminCasey')) return say('NO-GO (nothing to do) — adminCasey is already on the Admin page at position ' + ids.indexOf('adminCasey') + (ids.includes('adminCaseyNotes') || ids.includes('adminCaseyChats') ? ' — but a retired tile is still in the document: ' + JSON.stringify(ids) + ' (paste this to Claude)' : ''));
  const at = admin.tiles.findIndex((t) => t.item === 'adminCaseyNotes');
  if (at < 0 || !admin.tiles[at + 1] || admin.tiles[at + 1].item !== 'adminCaseyChats') return say('NO-GO — paste this to Claude: expected adminCaseyNotes immediately followed by adminCaseyChats on the Admin page; the tiles are ' + JSON.stringify(ids));
  const before = JSON.stringify(admin.tiles);
  const want = ids.indexOf('adminCaseyNotes');   // where the pair started, among the items
  admin.tiles.splice(at, 2, { item: 'adminCasey' });
  const base = cfg.firm_versions ? cfg.firm_versions.layout : undefined;
  const put = await apiSend('/api/ui-config', 'PUT', { scope: 'firm', config_key: 'layout', config: layout, ...(base !== undefined ? { base } : {}) });
  if (!put || put.status !== 'success') return say('NO-GO — paste this to Claude: the PUT failed: ' + JSON.stringify(put));
  const again = await apiSend('/api/ui-config');
  const after = (((again.firm || {}).layout || {}).pages || {})['firm:admin'];
  const afterIds = after && after.tiles ? after.tiles.filter((t) => t.item).map((t) => t.item) : [];
  if (afterIds.indexOf('adminCasey') !== want || afterIds.includes('adminCaseyNotes') || afterIds.includes('adminCaseyChats')) return say('NO-GO — paste this to Claude: re-read does not show adminCasey where the pair was: ' + JSON.stringify(afterIds) + ' (tiles before: ' + before + ')');
  say('GO — adminCasey is on the Admin page where Casey Notes was, and the two retired tiles are gone (firm layout version ' + (put.version_id ?? '?') + ', changed=' + put.changed + '). Reload the shell to see it.');
  } catch (e) {   // apiSend throws on any non-2xx (a stale base is a 409, a grammar refusal a 400) and on a network error: still ONE line
    say('NO-GO — paste this to Claude: ' + (e && e.status ? e.status + ' ' : '') + (e && e.message || e));
  }
})();
