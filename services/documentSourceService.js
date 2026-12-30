// services/documentSourceService.js
//
/**
 * Document Source Registry — the storage-provider seam for the documents feature
 * services/documentSourceService.js
 *
 * services/documentService.js owns ROWS and never talks to a storage backend.
 * This module owns the other half: a name → provider map, so `documents.source`
 * ('dropbox' today) selects the code that can actually stat/fetch/move the bytes.
 *
 * Deliberately thin. There is no base class, no lifecycle, no caching — a
 * provider is a plain object of async functions and the built-in Dropbox one
 * is pure delegation to services/dropboxService.js.
 *
 * ── THE EXTERNAL-ID CONTRACT ──────────────────────────────────────────────
 * `externalId` is whatever handle the provider considers STABLE ACROSS MOVE
 * AND RENAME. For Dropbox that is the "id:…" handle (FileMetadata.id), which
 * is exactly why the registry stores it rather than a path: firm staff move
 * and rename freely (Active → Closed at case close being the routine one) and
 * a path-keyed registry would lose every row the moment they did.
 *
 * dropboxService.normalizePath passes "id:" / "rev:" / "ns:" through
 * untouched, so every location-taking dropboxService function accepts an
 * externalId in its `path` slot with no special-casing here.
 *
 * ── PROVIDER INTERFACE (storage-seam D1a; ref/DOCUMENTS_V3_DESIGN.md §4) ──
 * Reads and row-level operations (Documents S1):
 *   stat(db, externalId, opts?)             -> provider metadata object
 *   tempViewUrl(db, externalId, opts?)      -> { url, metadata }   (expiring)
 *   download(db, externalId, opts?)         -> { buffer, metadata }
 *   move(db, externalId, toPath, opts?)     -> { metadata: entry, … }  the entry as it is after the move
 *   rename(db, externalId, newName, opts?)  -> { metadata: entry, … }
 *   remove(db, externalId, opts?)           -> provider result
 *   ensureSharedLink(db, externalId, opts?) -> string (permanent human URL)
 *
 * Writes and folders (D1a — the ops the writers in ref/DOCUMENTS_V3_DESIGN.md
 * §1 will be rerouted onto in D1b–f; NO writer calls them yet):
 *   upload(db, dest, content, opts?)        -> provider entry (post-autorename truth); opts.contentType is for a
 *       provider that stores one — given none, it chooses by the name, never a caller's duty
 *       dest: { path }                                 a full destination path
 *           | { folder: externalId, name, subfolder? } inside a folder, by its stable handle
 *           | { humanLink, name, subfolder? }          inside the folder a human link opens
 *   ensureFolder(db, dest, opts?)           -> { externalId, path, existed, subfolders, humanLink }
 *       dest: { path } | { parent: externalId, name };  opts: { subfolders?: [names], humanLink?: bool }
 *       Idempotent: an existing folder is adopted, never duplicated.
 *   directUpload(db, dest, opts?)           -> { url, method, headers, path, expiresInSec, externalId?, maxBytes? }
 *       dest: { path, filename } | { folder: externalId, filename, subfolder? }
 *           | { humanLink, filename, subfolder? };  opts: { durationSec?, contentType?, maxBytes?, pathLabel? }
 *       A pre-authorized target the BROWSER sends the bytes to; the app never
 *       sees them. The `path` is the destination the commit step verifies.
 *   listChanges(db, { root, cursor?, limit? }, opts?) -> { entries, cursor, hasMore }
 *       One page of a resumable listing: no cursor = the first page of `root`
 *       (recursive), a cursor = the page after it — paging through the initial
 *       listing and delta-ing from it are the SAME call, which is the sync
 *       engine's "one cursor, two questions" (documentSyncService header).
 *       Entries are the provider's own shape: the sync engine reads the
 *       Dropbox entry fields, and a second listing provider (D6) normalizes
 *       them. The predicates below classify its errors.
 *   statHumanLink(db, humanLink, opts?) -> the link's own metadata — the binding
 *       refresh's one call per bound folder.
 *   normalizePath(path) -> the provider's spelling of a path a person typed.
 *   isCursorReset(err) / isNotFound(err) / isTransient(err) -> boolean
 *
 * Per-request context and paths (D1b — learned from the first reroute):
 *   context(db, opts?)                      -> opts' to pass to every later call
 *       Resolves whatever the provider resolves per call ONCE (Dropbox: the
 *       credential id — one app_settings read instead of one per operation,
 *       which is what every writer did by hand with _resolveCredential).
 *   resolveHumanLink(db, humanLink, { expectFolder? }, opts?) -> path
 *       The folder a human link opens, as a provider path. Class A only; it
 *       goes away for the writers once the binding row carries the handle (D3).
 *   joinPath(base, ...segments)             -> path   (pure; the provider's path syntax)
 *   list(db, dest, { recursive?, max? }, opts?) -> { entries, count, truncated }
 *       A folder's children (one level, or the whole subtree with recursive),
 *       bounded by max — a bounded READ for a UI picker or a name comparison,
 *       not the sync engine's resumable listChanges. dest: { path } |
 *       { folder: externalId } | { humanLink }. Entries are the provider's own
 *       shape (D1d2; normalized when a second listing provider arrives, D6).
 *   move(db, from, toPath, { autorename? }) — autorename lets the provider pick
 *       "name (1)" on a collision instead of failing (the refile's contract); a
 *       boolean is sent as given (the automation functions send false explicitly).
 *   download / move / rename / remove take `from` as an externalId, a path, or { humanLink }
 *       (D1f: the automation functions address a case folder by the link in
 *       the entity_folders binding's human_link). rename by a path or
 *       a human link delegates to the provider's rename; only an "id:" handle takes
 *       the resolve-then-move detour (the handle-chop trap below).
 *   importUrl(db, dest, url, { wait?, timeoutMs? }) -> { status, path, metadata? | async_job_id }
 *       A provider-side transfer from a URL — no bytes through this process. A
 *       CAPABILITY (`capabilities.importUrl`): a provider without it has to fetch
 *       and upload through the app (D5).
 *   ensureFolder's `externalId` is the handle when the provider learned it for
 *   free (Dropbox: a folder it just CREATED) or when opts.handle === true (one
 *   get_metadata more on an adopted folder); otherwise null. `path` is the
 *   normalized DESTINATION path, never a case-corrected display path — the
 *   writers compose the upload path from it and the provider is case-insensitive.
 *
 * Declarations (data, not calls):
 *   capabilities  frozen { humanManaged, directUpload, humanLink, listChanges, changeNotify }
 *                 — the app CHECKS these; it never assumes a provider can do a thing.
 *   nameRules     frozen { caseSensitive, illegal, trimSegmentEnd, leadingSpaces,
 *                 maxSegmentChars, duplicateNames } + validateName(name) -> { ok, reason? }
 *                 — what a name may be on this provider, as the writers already
 *                 enforce it (the e-sign convention's ILLEGAL_IN_NAME, caseService's
 *                 _trimPathSegments). The storage_folders save checks every template
 *                 name against canStore(name) -> { ok, reason? } — what the
 *                 provider itself can hold, after trimEnd(name), the end the
 *                 folder writers strip (lib/storageFolderCheck.js, D4b).
 *                 duplicateNamesAllowed(source?) is how a writer asks whether
 *                 duplicateNames is 'allowed' (D5c-2e-1): a free name from the
 *                 registry before the upload, and the file by its id after it.
 *   attribution   'path' | 'ancestry' — how a synced file finds its owning
 *                 folder (design §5); the sync engine's _matchCase dispatches
 *                 on it and throws on a value it has no strategy for.
 *
 * `opts` is provider-specific passthrough; for Dropbox it carries
 * { credentialId } and nothing else.
 *
 * GCS and Google Drive providers are FUTURE work and are deliberately NOT
 * stubbed here — an empty stub that throws at call time is strictly worse
 * than get() throwing "unknown document source" at registry time.
 */

'use strict';

const dropbox = require('./dropboxService');

// ─────────────────────────────────────────────────────────────
// Registry
// ─────────────────────────────────────────────────────────────

const providers = new Map();

/**
 * Register (or replace) a provider under a source name.
 * @param {string} source   matches documents.source
 * @param {object} provider see PROVIDER INTERFACE above
 */
function register(source, provider) {
  if (!source || typeof source !== 'string') {
    throw new Error('documentSourceService.register: source is required');
  }
  if (!provider || typeof provider !== 'object') {
    throw new Error(`documentSourceService.register: provider for '${source}' must be an object`);
  }
  providers.set(source, provider);
  return provider;
}

/**
 * Look up a provider. Throws (rather than returning undefined) so a bad
 * `source` surfaces at the call site instead of as a TypeError three frames
 * deeper.
 * @param {string} source
 * @returns {object} provider
 */
function get(source) {
  const p = providers.get(source);
  if (!p) throw new Error(`unknown document source '${source}'`);
  return p;
}

/** Registered source names (for admin/debug surfaces). */
function list() {
  return [...providers.keys()];
}

/**
 * True when `source` (the configured provider when none is named) keeps two
 * files of one name in one folder — it declares nameRules.duplicateNames
 * 'allowed' (D5c-2e-1). Two things follow for a writer, and both are asked
 * here so no writer reads the declaration its own way:
 *   - the provider renames nothing, so the writer asks
 *     documentService.freeLogicalPath for a free name BEFORE it uploads;
 *   - a path names no ONE file there, so a file is addressed by the id its
 *     upload answered, never by the path it was filed under.
 * A provider that declares nothing is one that renames on a collision and
 * reads a path (Dropbox; every stand-in written before this).
 */
function duplicateNamesAllowed(source) {
  const p = get(source || configured());
  return !!(p && p.nameRules && p.nameRules.duplicateNames === 'allowed');
}

// ─────────────────────────────────────────────────────────────
// The CONFIGURED provider (D3e): app_settings storage_provider
// ─────────────────────────────────────────────────────────────
//
// Where the firm's documents live — the one setting every writer and reader
// consults (`sources.get(sources.configured())`). The value is cached in the
// process, ONE PER TENANT: read at boot (startup/init.js, per tenant) and again when the row changes (the
// settings API's write path); the default is 'dropbox' until the first read
// resolves, and whenever the row is absent. A value naming no registered
// provider is REFUSED (logged, the previous value kept): a typo in the row
// must not turn every filing into an "unknown document source" throw. Sync
// by design — the ~80 call sites are inside sync getters; a per-call DB read
// would also cost every filing a round trip for a value that changes once a
// tenant lifetime.
const CONFIGURED_KEY = 'storage_provider';
const CONFIGURED_DEFAULT = 'dropbox';
// PER TENANT (T4): each tenant has its own storage_provider row, so the cached
// value is one per tenant id. A tenant never read answers CONFIGURED_DEFAULT
// (what the process answered before boot's read); a refresh sets its own
// tenant's value and no other; a refused or failed one keeps that tenant's
// current value — its last good one, else the default — never another's.
const _configuredBy = new Map();   // tenant id → source name
const _tenantOf = (db, what, opts) => require('../lib/tenantDb').tenantFor(db, 'documentSource.' + what, opts);   // deferred require (convention)
const _valueOf = (t) => _configuredBy.get(t.id) || CONFIGURED_DEFAULT;

/**
 * The configured source name (sync; the cached value) of the AMBIENT tenant,
 * else of the registry's only tenant. Two tenants and no ambient throws
 * NO_TENANT: it never answers another tenant's provider.
 */
function configured() {
  return _valueOf(_tenantOf(null, 'configured', { caller: configured }));
}

/**
 * Set the configured source from a raw row value; false (and a warning) when
 * it names no registered provider. Whose: `tenant`, else the ambient, else the
 * only tenant.
 */
function _setConfigured(raw, tenant) {
  const t = _tenantOf(null, '_setConfigured', { tenant });
  const name = raw == null ? '' : String(raw).trim();
  const next = name || CONFIGURED_DEFAULT;
  if (!providers.has(next)) {
    console.warn(`[documentSourceService] storage_provider "${name}" names no registered provider (${[...providers.keys()].join(', ')}); keeping "${_valueOf(t)}"`);
    return false;
  }
  _configuredBy.set(t.id, next);
  return true;
}

/** Re-read app_settings storage_provider (boot, and after the row changes). Never throws: a failed read keeps the current value. */
async function refreshConfigured(db) {
  let t = null;
  try {
    t = _tenantOf(db, 'refreshConfigured');   // the handle's tenant (boot hands getDb(t)), else the ambient — before the first await
    const { getSetting } = require('./settingsService');   // deferred require (convention)
    const raw = await getSetting(db, CONFIGURED_KEY);
    return _setConfigured(raw, t);
  } catch (err) {
    console.warn(t
      ? `[documentSourceService] storage_provider read failed; keeping "${_valueOf(t)}": ${err && err.message}`
      : `[documentSourceService] storage_provider not read — no tenant could be named for this handle, nothing set: ${err && err.message}`);
    return false;
  }
}

// ─────────────────────────────────────────────────────────────
// Built-in: dropbox
// ─────────────────────────────────────────────────────────────

/** Only { credentialId } is meaningful downstream; keep the shape explicit. */
function _dbxOpts(opts = {}) {
  return opts.credentialId != null ? { credentialId: opts.credentialId } : {};
}

/**
 * The real path of a folder handle. Every location-taking dropboxService
 * function accepts "id:…" for the item ITSELF, but a destination INSIDE a
 * folder needs the folder's path first — the same resolve-then-join the
 * writers do today with a shared link (resolveLocation + joinPath).
 */
async function _folderPath(db, externalId, opts) {
  const meta = await dropboxProvider.stat(db, externalId, opts);
  if (!meta || meta['.tag'] !== 'folder') {
    throw new Error(`document storage: ${externalId} is not a folder`);
  }
  const p = meta.path_display || meta.path_lower;
  if (!p) throw new Error(`document storage: ${externalId} has no resolvable path (shared/team content?)`);
  return p;
}

/** An externalId / path string, or { humanLink }, as dropboxService's {path | sharedLink} pair. */
function _from(from) {
  if (from && typeof from === 'object') {
    if (!from.humanLink || typeof from.humanLink !== 'string') throw new Error('document storage: a source object needs humanLink');
    return { sharedLink: from.humanLink };
  }
  if (!from || typeof from !== 'string') throw new Error('document storage: a source is required');
  return { path: from };
}

function _needName(dest, field) {
  const v = dest && dest[field];
  if (!v || typeof v !== 'string') throw new Error(`document storage: ${field} is required`);
  if (v.includes('/')) throw new Error(`document storage: ${field} must not contain "/"`);
  return v;
}

/** The e-sign convention every writer sanitizes with (filePlacementService, uploadTargetService, esignFilingService). */
// eslint-disable-next-line no-control-regex
const ILLEGAL_IN_NAME = /[/\\:*?"<>|\u0000-\u001f]/;
/** caseService._trimPathSegments: a segment may not end in '.' or ' ' (Windows drops both). */
const TRIM_SEGMENT_END = /[. ]+$/;
const MAX_SEGMENT_CHARS = 255;

const dropboxNameRules = Object.freeze({
  caseSensitive: false,              // path_lower is the identity; "Docket" and "docket" collide
  illegal: ILLEGAL_IN_NAME.source,
  trimSegmentEnd: TRIM_SEGMENT_END.source,
  leadingSpaces: 'preserved',        // "  Active Cases" is the firm's sort order — never trimmed
  maxSegmentChars: MAX_SEGMENT_CHARS,
  duplicateNames: 'autorename',      // a second "x.pdf" lands as "x (1).pdf"
  /** @returns {{ok: boolean, reason?: string}} */
  validateName(name) {
    if (typeof name !== 'string' || name === '') return { ok: false, reason: 'empty' };
    if (ILLEGAL_IN_NAME.test(name)) return { ok: false, reason: 'illegal character' };
    if (TRIM_SEGMENT_END.test(name)) return { ok: false, reason: 'ends with a period or a space' };
    if (name.length > MAX_SEGMENT_CHARS) return { ok: false, reason: `longer than ${MAX_SEGMENT_CHARS} characters` };
    return { ok: true };
  },
  /**
   * What the PROVIDER itself can hold as one path segment — not the writers'
   * file-name convention above. Dropbox stores `: * ? " |` in names (hundreds
   * of the firm's own paths carry them, counted live 2026-12-25), so a folder
   * template naming one is the firm's choice, and the template save
   * (lib/storageFolderCheck.js) refuses only this. Linear in the name.
   * @returns {{ok: boolean, reason?: string}}
   */
  canStore(name) {
    if (typeof name !== 'string' || name === '') return { ok: false, reason: 'empty' };
    if (name.length > MAX_SEGMENT_CHARS) return { ok: false, reason: `longer than ${MAX_SEGMENT_CHARS} characters` };
    return { ok: true };
  },
  /** A segment as the folder writers leave it (caseService._trimPathSegments): trailing periods and spaces off. Linear — a walk back from the end, never the regex. */
  trimEnd(name) {
    const s = String(name);
    let end = s.length;
    while (end > 0 && (s[end - 1] === '.' || s[end - 1] === ' ')) end--;
    return s.slice(0, end);
  },
});

const dropboxProvider = {
  capabilities: Object.freeze({
    humanManaged: true,    // staff live in Dropbox's own UI: the registry MIRRORS it (design §2 class A)
    directUpload: true,    // files/get_temporary_upload_link
    humanLink: true,       // shared links
    listChanges: true,     // files/list_folder + /continue, one cursor
    changeNotify: false,   // no webhook wired; the tick polls the cursor (the baseline)
    importUrl: true,       // files/save_url — the transfer runs on Dropbox's side
  }),
  nameRules: dropboxNameRules,
  /**
   * How a synced file finds its owner (design §5), read by the sync engine's
   * _matchCase: 'path' = the file lives under the bound folder's path;
   * 'ancestry' = by the chain of parent ids (Drive, Graph, Box).
   */
  attribution: 'path',

  /** A human link's own metadata (sharing/get_shared_link_metadata) — the binding refresh's one call per folder. */
  async statHumanLink(db, humanLink, opts = {}) {
    return dropbox.getSharedLinkMetadata(db, { url: humanLink, ..._dbxOpts(opts) });
  },

  /** The provider's spelling of a path a person typed ("//" collapsed, one trailing "/" off, whitespace untouched). */
  normalizePath: (p) => dropbox.normalizePath(p),

  async stat(db, externalId, opts = {}) {
    return dropbox.getMetadata(db, { path: externalId, ..._dbxOpts(opts) });
  },

  /**
   * Short-lived direct link (~4h). NOT persisted anywhere — that is the whole
   * point of preferring it over a shared link for viewing.
   */
  async tempViewUrl(db, externalId, opts = {}) {
    const r = await dropbox.getTemporaryLink(db, { path: externalId, ..._dbxOpts(opts) });
    return { url: r.link, metadata: r.metadata || null };
  },

  /** Bytes by externalId / path, or from { humanLink } (D1g: parse_pdf / query_ai read a file by its link). */
  async download(db, from, opts = {}) {
    return dropbox.downloadFile(db, { ..._from(from), ..._dbxOpts(opts) });
  },

  async move(db, from, toPath, opts = {}) {
    const src = _from(from);
    return dropbox.movePath(db, {
      ...(src.path != null ? { fromPath: src.path } : { fromSharedLink: src.sharedLink }),
      toPath,
      ...(typeof opts.autorename === 'boolean' ? { autorename: opts.autorename } : {}),
      ..._dbxOpts(opts),
    });
  },

  /**
   * Rename in place.
   *
   * NOT a delegation to dropboxService.renamePath: that function derives the
   * parent folder with `current.lastIndexOf('/')`, which on an "id:" handle
   * (no slash → index -1) silently chops the LAST CHARACTER OFF THE ID and
   * builds "id:<truncated>/<newName>". Dropbox rejects that with
   * path/not_found — loud, not destructive, but useless. Verified live
   * 2026-08-26; see the S1 report.
   *
   * So: resolve the handle to its real path first, compose the sibling path
   * from path_display (leading/embedded spaces intact — never trim), and move.
   */
  async rename(db, from, newName, opts = {}) {
    if (!newName || typeof newName !== 'string') {
      throw new Error('document rename requires newName');
    }
    if (newName.includes('/')) {
      throw new Error('document rename: newName must not contain "/" — use move to relocate');
    }
    const src = _from(from);
    if (src.sharedLink || !/^id:/.test(src.path)) {
      // a real path or a human link: the provider's rename derives the parent
      // correctly (the chop below bites HANDLES only)
      return dropbox.renamePath(db, { ...src, newName, ..._dbxOpts(opts) });
    }
    const externalId = src.path;

    const meta = await dropboxProvider.stat(db, externalId, opts);
    const current = meta && (meta.path_display || meta.path_lower);
    if (!current) {
      throw new Error(`document rename: ${externalId} has no resolvable path (shared/team content?)`);
    }

    const idx = current.lastIndexOf('/');
    if (idx < 0) throw new Error(`document rename: unexpected path shape for ${externalId}`);
    const parent = current.slice(0, idx); // '' when the item sits at root

    return dropbox.movePath(db, {
      fromPath: externalId,
      toPath: `${parent}/${newName}`,
      ..._dbxOpts(opts),
    });
  },

  async remove(db, from, opts = {}) {
    return dropbox.deletePath(db, { ..._from(from), ..._dbxOpts(opts) });
  },

  /** Permanent public link (get-or-create). Returns the URL string. */
  async ensureSharedLink(db, externalId, opts = {}) {
    return dropbox.getOrCreateSharedLink(db, { path: externalId, ..._dbxOpts(opts) });
  },

  // ── D1a: writes and folders ──────────────────────────────────────────────

  /**
   * Put bytes. Returns files/upload's metadata — the post-autorename truth
   * the registry is written from (documentIngestService.registerWritten takes
   * it as `entry`). mode 'add' + autorename, exactly as every writer uploads.
   */
  async upload(db, dest = {}, content, opts = {}) {
    if (content == null) throw new Error('document storage: upload requires content');
    const common = { content, mode: 'add', autorename: true, ..._dbxOpts(opts) };
    if (dest.path) {
      if (dest.name || dest.folder || dest.humanLink) throw new Error('document storage: give path OR a folder + name, not both');
      return dropbox.uploadFile(db, { path: dest.path, ...common });
    }
    const name = _needName(dest, 'name');
    if (dest.humanLink) {
      return dropbox.uploadFile(db, { sharedLink: dest.humanLink, filename: name, subfolder: dest.subfolder, ...common });
    }
    if (!dest.folder) throw new Error('document storage: upload needs path, folder or humanLink');
    const folder = await _folderPath(db, dest.folder, opts);
    return dropbox.uploadFile(db, { path: dropbox.joinPath(folder, dest.subfolder, name), ...common });
  },

  /**
   * A folder that exists when this returns, with its stable handle. Creating
   * is idempotent on the provider (create_folder_v2 conflict = adopt); the
   * handle costs one get_metadata because the create reply carries none for
   * an adopted folder.
   */
  async ensureFolder(db, dest = {}, opts = {}) {
    let path;
    if (dest.path) {
      if (dest.parent || dest.name) throw new Error('document storage: give path OR parent + name, not both');
      path = dropbox.joinPath(dest.path);   // = normalizePath; joinPath is the one helper every writer's test mock carries
    } else {
      if (!dest.parent) throw new Error('document storage: ensureFolder needs path or parent + name');
      const name = _needName(dest, 'name');
      path = dropbox.joinPath(await _folderPath(db, dest.parent, opts), name);
    }
    if (!path) throw new Error('document storage: ensureFolder refuses the root');
    const subfolders = Array.isArray(opts.subfolders) ? opts.subfolders : [];
    const plain = !subfolders.length && opts.humanLink !== true;
    // The plain case is files/create_folder_v2 alone — the exact call the
    // placement ladder makes for a case subfolder — and its reply carries the
    // handle when the folder was created.
    const made = plain
      ? await dropbox.createFolder(db, { path, ..._dbxOpts(opts) })
      : await dropbox.createFolderWithOptions(db, { path, subfolders, shareLink: opts.humanLink === true, ..._dbxOpts(opts) });
    let externalId = (made.metadata && made.metadata.id) || null;
    if (!externalId && opts.handle === true) {
      externalId = (await dropbox.getMetadata(db, { path, ..._dbxOpts(opts) })).id;
    }
    return {
      externalId,
      path: made.path,
      existed: made.existed,
      subfolders: made.subfolders_created || [],
      humanLink: made.shared_link || null,
    };
  },

  /**
   * A pre-authorized upload target for the browser (files/get_temporary_upload_link):
   * POST the bytes as the body. The app never handles them; the commit step
   * stats what landed at `path`.
   */
  async directUpload(db, dest = {}, opts = {}) {
    const filename = _needName(dest, 'filename');
    const duration = Number(opts.durationSec) > 0 ? Number(opts.durationSec) : undefined;
    const common = { filename, ...(duration ? { duration } : {}), ..._dbxOpts(opts) };
    let r;
    if (dest.humanLink) {
      r = await dropbox.getTemporaryUploadLink(db, { sharedLink: dest.humanLink, subfolder: dest.subfolder, ...common });
    } else if (dest.folder) {
      const folder = await _folderPath(db, dest.folder, opts);
      r = await dropbox.getTemporaryUploadLink(db, { path: dropbox.joinPath(folder, dest.subfolder), ...common });
    } else if (dest.path) {
      r = await dropbox.getTemporaryUploadLink(db, { path: dropbox.joinPath(dest.path, dest.subfolder), ...common });
    } else {
      throw new Error('document storage: directUpload needs path, folder or humanLink');
    }
    return {
      url: r.link,
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      path: r.path,
      expiresInSec: duration || 7200,     // dropboxService.getTemporaryUploadLink's default
    };
  },

  /** One page of the resumable listing; the cursor is the only state between pages. */
  async listChanges(db, { root, cursor, limit } = {}, opts = {}) {
    const page = cursor
      ? await dropbox.listFolderContinue(db, { cursor, ..._dbxOpts(opts) })
      : await (() => {
          if (root == null) throw new Error('document storage: listChanges needs root or cursor');
          return dropbox.listFolderPage(db, {
            path: root, recursive: true, ...(Number(limit) > 0 ? { limit: Number(limit) } : {}), ..._dbxOpts(opts),
          });
        })();
    return { entries: page.entries || [], cursor: page.cursor, hasMore: Boolean(page.has_more) };
  },

  /** One credential read for a whole operation; every writer did this by hand. */
  async context(db, opts = {}) {
    return { credentialId: await dropbox._resolveCredential(db, _dbxOpts(opts)) };
  },

  async resolveHumanLink(db, humanLink, { expectFolder = false } = {}, opts = {}) {
    if (!humanLink || typeof humanLink !== 'string') throw new Error('document storage: resolveHumanLink requires humanLink');
    const credentialId = opts.credentialId != null
      ? opts.credentialId
      : await dropbox._resolveCredential(db, {});
    return dropbox.resolveLocation(db, credentialId, { sharedLink: humanLink, expectFolder });
  },

  joinPath: dropbox.joinPath,

  /** A bounded read of a folder's children — the exact files/list_folder call the filers make. */
  async list(db, dest = {}, { recursive, max } = {}, opts = {}) {
    const bound = {
      ...(typeof recursive === 'boolean' ? { recursive } : {}),
      ...(Number(max) > 0 ? { maxEntries: Number(max) } : {}),
      ..._dbxOpts(opts),
    };
    if (dest.humanLink) return dropbox.listFolder(db, { sharedLink: dest.humanLink, ...bound });
    if (dest.folder) return dropbox.listFolder(db, { path: await _folderPath(db, dest.folder, opts), ...bound });
    if (dest.path == null) throw new Error('document storage: list needs path, folder or humanLink');
    return dropbox.listFolder(db, { path: dest.path, ...bound });
  },

  /** A provider-side transfer from a URL into dest (files/save_url); wait/timeout sent only when given. */
  async importUrl(db, dest = {}, url, { wait, timeoutMs } = {}, opts = {}) {
    if (!url || typeof url !== 'string') throw new Error('document storage: importUrl requires url');
    const target = dest.path
      ? { path: dest.path }
      : { sharedLink: dest.humanLink, filename: dest.name, subfolder: dest.subfolder };
    return dropbox.saveUrl(db, {
      url, ...target,
      ...(wait !== undefined ? { wait: wait === true } : {}),
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ..._dbxOpts(opts),
    });
  },

  isCursorReset: (err) => dropbox.isCursorResetError(err),
  isNotFound:    (err) => dropbox.isPathNotFoundError(err),
  isTransient:   (err) => dropbox.isTransientError(err),
};

register('dropbox', dropboxProvider);

module.exports = {
  configured, refreshConfigured, _setConfigured, CONFIGURED_KEY, CONFIGURED_DEFAULT,
  register,
  get,
  list,
  duplicateNamesAllowed,
  // exported for tests / direct reuse
  dropboxProvider,
  dropboxNameRules,
};
