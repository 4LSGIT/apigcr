// services/entityFolderService.js
//
/**
 * ENTITY FOLDERS — the binding row: which folder, in which storage provider, an
 * entity's documents file into (storage-seam D3a; ref/DOCUMENTS_V3_DESIGN.md §3,
 * §9 D3). One row per (entity_kind, entity_id, source) in `entity_folders`
 * (ref/migrations/2026-11-17_storage_seam_d3a_entity_folders.sql): the
 * provider's move-stable handle (`external_id`), the path it resolved to, the
 * human link a person opens, the resolve error / relink state the sync engine
 * keeps.
 *
 * D3a dual-wrote it beside the old pair (cases.case_dropbox, case_folder_cache);
 * since D3d-2 THIS IS THE RECORD — every writer writes here and nowhere else,
 * and the old pair is dropped in D3d-3. The write semantics are the pair's:
 *   - a resolved write sets handle + paths and clears the error;
 *   - an error write keeps the prior handle/paths and records the error;
 *   - a human-link write (folder created / adopted) sets the link and whatever
 *     handle/path the creator learned; it never erases a handle it did not learn;
 *   - a hand-written link (setHumanLink: updateCase / createCase carrying
 *     case_dropbox) keeps ONLY the link when it changed — handle, paths, error
 *     and resolved_at go NULL, so a row never pairs a new link with the old
 *     folder's handle; the sweep re-resolves NULL-first. A blank link removes
 *     the row.
 * A PROVIDER WITHOUT HUMAN LINKS (capabilities.humanLink === false — app-owned
 * storage, D5c-2b): the binding is its stored PATH. There is no link to write:
 * setHumanLink refuses a link and leaves the row alone on a blank one;
 * `bound` (caseFolderLink, contactFolder) is true for a row with a path;
 * folderPath answers that path with no provider call. A provider that has
 * human links is bound by its link alone, as ever: a row with a path and no
 * link there (a never-linked error row) is not bound.
 * READERS: caseFolderLink is the case folder's link (the API field
 * `case_dropbox` on the case payload is an alias of it — caseService.getCase
 * fills it from here, updateCase / createCase write it through setHumanLink);
 * casePathLower is the bound folder's path for the write-time relation decision;
 * the sync engine and the relink flow read the rows directly (D3b-2).
 * Pool-first: `db` is the first argument; no Express here.
 *
 * Every write THROWS on failure (D3d-2: there is no other record to stand). The
 * `strict: false` option restores D3a's best-effort posture (logged, null) for a
 * caller that explicitly wants it — none does today; the twins pass strict: true
 * out of habit, which is now the default.
 * READS are not best-effort either: a failing read is the caller's error.
 */

'use strict';

const KINDS = Object.freeze(['case', 'contact']);
/** The binding's source when the caller names none: the configured provider (D3e). */
const DEFAULT_SOURCE = () => require('./documentSourceService').configured();   // deferred require (convention)
const RESOLVE_ERROR_MAX = 255;
const EXTERNAL_ID_MAX = 191;
const HUMAN_LINK_MAX = 512;

/**
 * True when `source` names a registered provider that declares it has no human
 * links. An unregistered source, or a provider that declares nothing, is
 * treated as one that has them (the behaviour before D5c-2b). Only "no such
 * provider" reads as false: any other failure (no tenant to ask the configured
 * provider of) is the caller's error, so a pre-check never passes on a guess.
 */
function noHumanLink(source) {
  const sources = require('./documentSourceService');   // deferred require (convention)
  const name = source || DEFAULT_SOURCE();
  let p;
  try {
    p = sources.get(name);
  } catch (err) {
    if (/^unknown document source\b/.test((err && err.message) || '')) return false;
    throw err;
  }
  return !!(p && p.capabilities && p.capabilities.humanLink === false);
}

/**
 * Refuse a link written to a provider that has none (D5c-2b). Throws an Error
 * with code STORAGE_NO_HUMAN_LINK and status 400 (the status PATCH /api/cases/:id
 * and createCase's own refusals carry); a blank link, or a provider with human
 * links, passes. Sync, no database: updateCase / createCase call it BEFORE
 * their first write, setHumanLink calls it again.
 */
function assertLinkWritable({ source, humanLink } = {}) {
  const link = humanLink == null ? '' : String(humanLink).trim();
  if (!link || !noHumanLink(source)) return;
  const e = new Error('This firm\'s document storage has no folder links: a folder link cannot be saved.');
  e.code = 'STORAGE_NO_HUMAN_LINK';
  e.status = 400;
  throw e;
}

function _clamp(v, n) {
  if (v == null) return null;
  const s = String(v);
  return s.length > n ? s.slice(0, n) : s;
}

function _key({ kind, id, source }) {
  if (!KINDS.includes(kind)) throw new Error(`entityFolderService: kind must be ${KINDS.join(' | ')}, got ${JSON.stringify(kind)}`);
  if (id == null || String(id) === '') throw new Error('entityFolderService: id is required');
  return { kind, id: String(id), source: source || DEFAULT_SOURCE() };
}

async function _run(db, strict, label, fn) {
  try {
    return await fn();
  } catch (err) {
    if (strict) throw err;
    console.warn(`[ENTITY FOLDERS] ${label} failed (best-effort caller): ${err && err.message}`);
    return null;
  }
}

/**
 * A resolved folder: handle + paths known, error cleared. The sync engine's
 * refreshCaseFolderCache success path; ensureCaseDropboxFolder when the
 * creator learned the handle.
 */
async function setResolved(db, { kind, id, source, externalId, pathLower, pathDisplay, humanLink }, { strict = true } = {}) {
  const k = _key({ kind, id, source });
  return _run(db, strict, `setResolved ${k.kind} ${k.id}`, async () => {
    const [r] = await db.query(
      `INSERT INTO entity_folders
         (entity_kind, entity_id, source, external_id, path_lower, path_display, human_link, resolve_error, resolved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NOW()) AS new
       ON DUPLICATE KEY UPDATE
         external_id   = COALESCE(new.external_id, entity_folders.external_id),
         path_lower    = COALESCE(new.path_lower, entity_folders.path_lower),
         path_display  = COALESCE(new.path_display, entity_folders.path_display),
         human_link    = COALESCE(new.human_link, entity_folders.human_link),
         resolve_error = NULL,
         resolved_at   = NOW()`,
      [k.kind, k.id, k.source, _clamp(externalId, EXTERNAL_ID_MAX), pathLower ?? null, pathDisplay ?? null, _clamp(humanLink, HUMAN_LINK_MAX)],
    );
    return r;
  });
}

/** A failed resolution: the error recorded, prior handle/paths untouched (as case_folder_cache does). */
async function setError(db, { kind, id, source, humanLink, error }, { strict = true } = {}) {
  const k = _key({ kind, id, source });
  return _run(db, strict, `setError ${k.kind} ${k.id}`, async () => {
    const [r] = await db.query(
      `INSERT INTO entity_folders (entity_kind, entity_id, source, human_link, resolve_error, resolved_at)
       VALUES (?, ?, ?, ?, ?, NOW()) AS new
       ON DUPLICATE KEY UPDATE
         human_link    = COALESCE(new.human_link, entity_folders.human_link),
         resolve_error = new.resolve_error,
         resolved_at   = NOW()`,
      [k.kind, k.id, k.source, _clamp(humanLink, HUMAN_LINK_MAX), _clamp(error, RESOLVE_ERROR_MAX)],
    );
    return r;
  });
}

/** The folder moved (the sync engine's folder heal): paths follow the handle. */
async function setPaths(db, { kind, id, source, pathLower, pathDisplay }, { strict = true } = {}) {
  const k = _key({ kind, id, source });
  return _run(db, strict, `setPaths ${k.kind} ${k.id}`, async () => {
    const [r] = await db.query(
      `UPDATE entity_folders
          SET path_lower = ?, path_display = ?, resolve_error = NULL, resolved_at = NOW()
        WHERE entity_kind = ? AND entity_id = ? AND source = ?`,
      [pathLower ?? null, pathDisplay ?? null, k.kind, k.id, k.source],
    );
    return r;
  });
}

/** Relink suggestion dismissed / undismissed for several entities of one kind. */
async function setRelinkDismissed(db, { kind, ids, source, dismissed, by }, { strict = true } = {}) {
  if (!KINDS.includes(kind)) throw new Error(`entityFolderService: kind must be ${KINDS.join(' | ')}`);
  const list = [...new Set((ids || []).map((v) => String(v)).filter(Boolean))];
  if (!list.length) return { affectedRows: 0 };
  return _run(db, strict, `setRelinkDismissed ${kind}`, async () => {
    const [r] = await db.query(
      `UPDATE entity_folders
          SET relink_dismissed_at = ${dismissed ? 'NOW()' : 'NULL'},
              relink_dismissed_by = ?
        WHERE entity_kind = ? AND source = ? AND entity_id IN (?)`,
      [dismissed ? (by ?? null) : null, kind, source || DEFAULT_SOURCE(), list],
    );
    return r;
  });
}

/**
 * A hand-written folder link — updateCase / createCase carrying case_dropbox
 * (PATCH /api/cases/:id, the relink flow's updateCase; since D3d-2 the API
 * field `case_dropbox` IS this write — there is no column behind it). The same
 * link is a no-op; a changed link keeps ONLY the link (handle, paths, error, resolved_at
 * → NULL — the old folder's handle must not survive under a new link; the sweep
 * re-resolves NULL-first); a blank link removes the row. On a provider without
 * human links a link is refused (assertLinkWritable) and a blank one changes
 * nothing — the row is a path binding the case form must not remove. Assignment order
 * matters: MySQL evaluates ON DUPLICATE KEY UPDATE left to right, so human_link
 * is compared in every IF and assigned LAST.
 */
async function setHumanLink(db, { kind, id, source, humanLink }, { strict = true } = {}) {
  const k = _key({ kind, id, source });
  const link = humanLink == null ? '' : String(humanLink).trim();
  if (noHumanLink(k.source)) {
    assertLinkWritable({ source: k.source, humanLink: link });   // thrown whatever `strict` says: a refusal, not a failed write
    return { affectedRows: 0 };
  }
  if (!link) return remove(db, k, { strict });
  return _run(db, strict, `setHumanLink ${k.kind} ${k.id}`, async () => {
    const [r] = await db.query(
      `INSERT INTO entity_folders (entity_kind, entity_id, source, human_link)
       VALUES (?, ?, ?, ?) AS new
       ON DUPLICATE KEY UPDATE
         external_id   = IF(entity_folders.human_link <=> new.human_link, entity_folders.external_id, NULL),
         path_lower    = IF(entity_folders.human_link <=> new.human_link, entity_folders.path_lower, NULL),
         path_display  = IF(entity_folders.human_link <=> new.human_link, entity_folders.path_display, NULL),
         resolve_error = IF(entity_folders.human_link <=> new.human_link, entity_folders.resolve_error, NULL),
         resolved_at   = IF(entity_folders.human_link <=> new.human_link, entity_folders.resolved_at, NULL),
         human_link    = new.human_link`,
      [k.kind, k.id, k.source, _clamp(link, HUMAN_LINK_MAX)],
    );
    return r;
  });
}

/** The entity is gone (a merged case's loser): its binding goes with it. */
async function remove(db, { kind, id, source }, { strict = true } = {}) {
  const k = _key({ kind, id, source });
  return _run(db, strict, `remove ${k.kind} ${k.id}`, async () => {
    const [r] = await db.query(
      'DELETE FROM entity_folders WHERE entity_kind = ? AND entity_id = ? AND source = ?',
      [k.kind, k.id, k.source],
    );
    return r;
  });
}

/**
 * The link a case's documents file under — the read every filing path makes
 * (D3b-1), and since D3d-2 the ONLY record of it: the binding's human_link.
 * (cases.case_dropbox was the read-through alias until D3d-2; the column is
 * dropped in D3d-3 and nothing reads it.) `found` keeps meaning THE CASE
 * EXISTS — the ladders branch on it (found + no link = the auto-create rung;
 * not found = the bin, "Case … was not found") — so a case with no binding row
 * costs one more read, of the cases PK (never the column). `link` null with
 * `found` true = unbound, or a row without a link (a never-resolved error row).
 * Links are trimmed by construction (setHumanLink / setResolved trim).
 * `bound` is "this case has a folder": a link, or — on a provider without human
 * links — a stored path; `path` is the stored path (display, else lower).
 * @returns {Promise<{found:boolean, link:string|null, via:'binding'|null, externalId:string|null, pathLower:string|null, path:string|null, bound:boolean}>}
 */
async function caseFolderLink(db, caseId, { source } = {}) {
  const k = _key({ kind: 'case', id: caseId, source });
  const [[b]] = await db.query(
    'SELECT external_id, path_lower, path_display, human_link FROM entity_folders WHERE entity_kind = ? AND entity_id = ? AND source = ? LIMIT 1',
    [k.kind, k.id, k.source],
  );
  if (!b) {
    const [[row]] = await db.query('SELECT case_id FROM cases WHERE case_id = ? LIMIT 1', [k.id]);
    return { found: !!row, link: null, via: null, externalId: null, pathLower: null, path: null, bound: false };
  }
  const externalId = b.external_id ? String(b.external_id) : null;
  const pathLower = b.path_lower ? String(b.path_lower) : null;
  const link = b.human_link != null ? String(b.human_link).trim() : '';
  const path = (b.path_display ? String(b.path_display) : null) || pathLower;
  const bound = !!link || (!!path && noHumanLink(k.source));
  return { found: true, link: link || null, via: link ? 'binding' : null, externalId, pathLower, path, bound };
}

/**
 * The bound folder's path_lower (the sync's own lowercase form — the relation
 * decision compares landing paths against it), or null when unbound or never
 * resolved; `resolvedOnly` also returns null for a row carrying a resolve_error.
 */
async function casePathLower(db, caseId, { source, resolvedOnly = false } = {}) {
  const k = _key({ kind: 'case', id: caseId, source });
  const [[b]] = await db.query(
    'SELECT path_lower, resolve_error FROM entity_folders WHERE entity_kind = ? AND entity_id = ? AND source = ? LIMIT 1',
    [k.kind, k.id, k.source],
  );
  if (!b || !b.path_lower) return null;
  if (resolvedOnly && b.resolve_error) return null;
  return String(b.path_lower);
}

/**
 * A contact's folder binding (D3c-2). Contacts have no legacy column: the
 * binding IS the record. `bound` false = no row or no link — on a provider
 * without human links, no row or no stored path (D5c-2b).
 * @returns {Promise<{bound:boolean, link:string|null, externalId:string|null, pathLower:string|null, pathDisplay:string|null}>}
 */
async function contactFolder(db, contactId, { source } = {}) {
  const b = await get(db, { kind: 'contact', id: contactId, source });
  const link = b && b.human_link != null ? String(b.human_link).trim() : '';
  const pathLower = b && b.path_lower ? String(b.path_lower) : null;
  const pathDisplay = b && b.path_display ? String(b.path_display) : null;
  return {
    bound: !!link || (!!(pathDisplay || pathLower) && noHumanLink(source)),
    link: link || null,
    externalId: b && b.external_id ? String(b.external_id) : null,
    pathLower,
    pathDisplay,
  };
}

/**
 * The provider path of a bound folder (D5c-2b) — what every filing ladder joins
 * its subfolder onto. `binding` is what caseFolderLink / contactFolder return,
 * or { link, path }. With a link: exactly the configured provider's
 * resolveHumanLink (one provider read, as each ladder made it before). Without
 * one, on a provider that has no human links: the stored path, no provider
 * call. Anything else throws — a caller asks only for a binding that is bound.
 * The CONFIGURED provider judges, whatever source the binding was read under:
 * no caller names another source today, and one that did would fail closed here.
 * @returns {Promise<string>}
 */
async function folderPath(db, binding, ctx) {
  const b = binding || {};
  const sources = require('./documentSourceService');   // deferred require (convention)
  if (b.link) return sources.get(DEFAULT_SOURCE()).resolveHumanLink(db, b.link, { expectFolder: true }, ctx);
  const path = b.path || b.pathDisplay || b.pathLower || null;
  if (path && noHumanLink()) return String(path);
  throw new Error('entityFolderService.folderPath: this binding has no folder (no link' + (noHumanLink() ? ' and no stored path)' : ')'));
}

/** The binding row, or null. */
async function get(db, { kind, id, source }) {
  const k = _key({ kind, id, source });
  const [[row]] = await db.query(
    'SELECT * FROM entity_folders WHERE entity_kind = ? AND entity_id = ? AND source = ? LIMIT 1',
    [k.kind, k.id, k.source],
  );
  return row || null;
}

module.exports = { setResolved, setError, setPaths, setHumanLink, setRelinkDismissed, remove, get, caseFolderLink, casePathLower, contactFolder, folderPath, noHumanLink, assertLinkWritable, KINDS, DEFAULT_SOURCE, RESOLVE_ERROR_MAX, EXTERNAL_ID_MAX, HUMAN_LINK_MAX };
