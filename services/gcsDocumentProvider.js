// services/gcsDocumentProvider.js
//
/**
 * Google Cloud Storage as a document storage provider — APP-OWNED storage
 * (ref/DOCUMENTS_V3_DESIGN.md §2 class B; storage-seam D5a).
 *
 * NOT REGISTERED. services/documentSourceService.js does not know this module
 * and no tenant can select it: the writers still compose real folder paths and
 * confirm an upload by statting a PATH, which a bucket of opaque keys cannot
 * answer. The slice that moves the writers onto keys (D5c) registers it and
 * adds 'gcs' to the storage_provider setting's options. Until then this file
 * is the provider contract (documentSourceService's header) implemented and
 * tested on its own.
 *
 * ── THE TRUTH MODEL ───────────────────────────────────────────────────────
 * Nobody touches the bucket out of band; the app is its only writer. So:
 *   - bytes get an IMMUTABLE, OPAQUE, app-minted object key: doc/<uuid>.
 *     That key is the `externalId` — stable across move and rename trivially,
 *     because neither ever touches the object;
 *   - name, logical path, owner, links live in the DATABASE. move / rename
 *     here change nothing in the bucket and say so in what they return
 *     (`stored: 'unchanged'`); the caller's row UPDATE is the move;
 *   - a "folder" is a projection of those paths. ensureFolder creates nothing
 *     and answers no handle (externalId null): a folder is not a stored thing,
 *     and its binding (entity_folders) is its logical path.
 * The path and name an object was FIRST stored under ride on it as custom
 * metadata (yc-path, yc-name, percent-encoded). They are a label for a person
 * reading the bucket without the database (the export job, a restore) and are
 * never read back as truth: after a move they are stale by design.
 *
 * ── ONE BUCKET PER TENANT ─────────────────────────────────────────────────
 * (Fred, 2026-12-24.) The bucket's name is the platform REGISTRY's, never a
 * setting: lib/tenantDb.js docBucketFor — a registry tenant's row
 * (yc_master.tenants.doc_bucket, written by provisioning only, unique across
 * tenants), tenant 1's from the service's env DOC_BUCKET. A firm cannot write
 * either, and that is the point: one runtime service account holds every
 * firm's bucket, so a name a firm's own superuser could set would let it name
 * another firm's. The tenant is named by the db handle the call was given,
 * else by the ambient tenant of the request or job — asked STRICTLY, so a call
 * nothing names is NO_TENANT even while the registry holds one tenant. A
 * tenant with no bucket is refused (STORAGE_GCS_BUCKET_UNSET); a name that is
 * not a platform bucket name (lsg-yc-docs-…) is refused here too
 * (STORAGE_GCS_BUCKET_INVALID), though the registry already drops one. There
 * is no default bucket. No client and no bucket name is kept between calls; a
 * `bucket` a caller passes in is never read.
 *
 * A bucket that does not exist answers 404 exactly as a missing object does.
 * Only Google's own "No such object" is a missing object (isNotFound); any
 * other 404 is refused as STORAGE_GCS_BUCKET_MISSING with no status, so a
 * caller that treats not-found as "already gone" never takes a missing bucket
 * for a deleted file.
 *
 * ── ENTRIES ───────────────────────────────────────────────────────────────
 * The seam's callers read Dropbox's entry fields, so this provider answers in
 * the same shape: { '.tag': 'file', id, name, path_display, path_lower, size,
 * server_modified, client_modified, content_hash, rev }. `id` is the key.
 * `path_display` / `name` are what the CALLER said (upload, move) or null
 * (stat: the bucket does not know where the database files a key).
 * `content_hash` is 'md5:<base64>' — GCS's own digest, prefixed so it can
 * never be compared equal to a Dropbox content_hash by accident.
 */

'use strict';

const crypto = require('crypto');

const KEY_PREFIX = 'doc/';
const BUCKET_SHAPE = /^lsg-yc-docs-[a-z0-9-]{0,50}[a-z0-9]$/;   // the bucket runbook's prefix; GCS allows 63 characters in all
const IO_TIMEOUT_MS = 60_000;
const VIEW_URL_TTL_SEC = 4 * 60 * 60;        // Dropbox's temporary link lives 4 h; the callers assume no less
const UPLOAD_URL_TTL_SEC = 2 * 60 * 60;      // dropboxService.getTemporaryUploadLink's default
const UPLOAD_URL_MAX_TTL_SEC = 4 * 60 * 60;
const UPLOAD_MAX_BYTES = 1024 * 1024 * 1024;   // one signed PUT stores at most this; a caller may ask for less, never more
const NO_SUCH_OBJECT = /^No such object\b/;  // Google's words for a missing OBJECT; a missing bucket answers 404 too, in other words
const MAX_SEGMENT_CHARS = 255;
const DEFAULT_CONTENT_TYPE = 'application/octet-stream';
const LABEL_MAX = 1024;
// What a signed view URL may show INLINE. Anything else is served as a download:
// an uploaded text/html object must never render from a link staff click.
const INLINE_TYPES = new Set(['application/pdf', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain']);
// The type a file is STORED with when the caller names none: by the extension of its name, and only the types
// /api/documents/:id/raw shows inline (routes/api.documents.js RAW_INLINE_MIME — the same list; .txt is left
// out there on purpose and here too). So no writer has to remember a type. A caller that DOES name one is taken
// at its word: a writer must never forward a browser's own claim about a file (File.type) as that type.
const TYPE_BY_EXT = Object.freeze({ pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' });
const SOCKET_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND', 'ESOCKETTIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT']);
const KEY_SHAPE = /^doc\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// ─────────────────────────────────────────────────────────────
// Storage client (injectable at the GCS boundary for tests)
// ─────────────────────────────────────────────────────────────

let _storageOverride = null;   // tests only; platform-wide by construction (tests/tenantState.sweep.test.js: 'P')

function _storage() {
  if (_storageOverride) return _storageOverride;
  const { Storage } = require('@google-cloud/storage'); // lazy require (convention)
  return new Storage();
}

function _err(code, message, extra) {
  return Object.assign(new Error(`document storage (gcs): ${message}`), { code }, extra || {});
}

/**
 * The HTTP status of a failure: the library puts it in `code`, our own wrapped
 * errors keep it in `status` (their `code` is a STORAGE_GCS… word), a raw
 * response carries it in `response.status`. The first NUMBER wins.
 */
function _gcsStatus(err) {
  if (!err) return null;
  for (const c of [err.status, err.code, err.response && err.response.status]) {
    const n = Number(c);
    if (Number.isInteger(n) && n > 0) return n;
  }
  return null;
}

/** Wrap a library failure: keep its HTTP status (the predicates read it), name the operation. */
function _wrap(err, what) {
  if (err && err.code && String(err.code).startsWith('STORAGE_GCS')) return err;
  const status = _gcsStatus(err);
  // 404 means "this object is not there" only when Google says so. Anything else answering 404 (the bucket itself) must
  // never read as a deleted file: no status, so isNotFound is false.
  if (status === 404 && !NO_SUCH_OBJECT.test(String(err && err.message || ''))) {
    return _err('STORAGE_GCS_BUCKET_MISSING', `${what}: the document bucket did not answer for this object (${err && err.message ? err.message : err})`, { status: null, cause: err });
  }
  return _err('STORAGE_GCS', `${what}: ${err && err.message ? err.message : err}`, { status: _gcsStatus(err), cause: err });
}

/** Race a library promise against a time limit; the loser is caught so it cannot surface as an unhandled rejection. */
function _bounded(promise, what, ms = IO_TIMEOUT_MS) {
  let timer;
  promise.catch(() => {});
  const t = new Promise((_, reject) => {
    timer = setTimeout(() => reject(_err('STORAGE_GCS_TIMEOUT', `${what}: no answer within ${ms} ms`, { status: null })), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, t]).finally(() => clearTimeout(timer)).catch((e) => { throw _wrap(e, what); });
}

// ─────────────────────────────────────────────────────────────
// Whose bucket
// ─────────────────────────────────────────────────────────────

/**
 * The bucket of the tenant this call is for. Synchronous, so it is the
 * CALLER's tenant that is read: every function that touches the bucket calls
 * it before its first await.
 */
function bucketName(db) {
  const name = require('../lib/tenantDb').docBucketFor(db, 'gcsDocumentProvider.bucket');   // deferred require (convention)
  if (name == null || name === '') throw _err('STORAGE_GCS_BUCKET_UNSET', 'this firm has no document bucket in the platform registry');
  if (typeof name !== 'string' || !BUCKET_SHAPE.test(name)) throw _err('STORAGE_GCS_BUCKET_INVALID', 'the registry\'s document bucket is not a document bucket name (lsg-yc-docs-…)');
  return name;
}

const _bucket = (db) => _storage().bucket(bucketName(db));

// ─────────────────────────────────────────────────────────────
// Names, paths, keys
// ─────────────────────────────────────────────────────────────

function mintKey() { return KEY_PREFIX + crypto.randomUUID(); }

function _needKey(externalId, what) {
  if (typeof externalId !== 'string' || !KEY_SHAPE.test(externalId)) {
    throw _err('STORAGE_GCS_BAD_KEY', `${what} needs an object key this provider minted (doc/<uuid>)`);
  }
  return externalId;
}

/** "//" collapsed, one trailing "/" off, a leading "/" kept or added; whitespace untouched. '' for the root. */
function normalizePath(p) {
  const parts = String(p == null ? '' : p).split('/').filter((s) => s !== '');
  return parts.length ? `/${parts.join('/')}` : '';
}

function joinPath(...parts) {
  return normalizePath(parts.filter((x) => x != null && x !== '').join('/'));
}

/** The content type for a name: its extension's, when that is one of the inline-safe types; else the generic one. */
function _typeFor(name) {
  const s = String(name || '');
  const dot = s.lastIndexOf('.');
  const ext = dot > 0 ? s.slice(dot + 1).toLowerCase() : '';
  return Object.prototype.hasOwnProperty.call(TYPE_BY_EXT, ext) ? TYPE_BY_EXT[ext] : DEFAULT_CONTENT_TYPE;
}

/** RFC 5987 value: encodeURIComponent leaves ' ( ) * ! bare, which the header's grammar does not allow. */
function _rfc5987(s) {
  return encodeURIComponent(s).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function _basename(path) {
  const i = path.lastIndexOf('/');
  return i < 0 ? path : path.slice(i + 1);
}

function _needName(v, field) {
  if (!v || typeof v !== 'string') throw _err('STORAGE_GCS_BAD_DEST', `${field} is required`);
  if (v.includes('/')) throw _err('STORAGE_GCS_BAD_DEST', `${field} must not contain "/"`);
  return v;
}

/** A destination ({ path } | { folder, <nameField>, subfolder? }) as one logical path. A human link is refused: there are none. */
function _logicalPath(dest, nameField) {
  if (!dest || typeof dest !== 'object') throw _err('STORAGE_GCS_BAD_DEST', 'a destination is required');
  if (dest.humanLink) throw _err('STORAGE_NO_HUMAN_LINK', 'this storage has no human links — name the destination by path or by folder');
  if (dest.folder != null) {
    if (typeof dest.folder !== 'string') throw _err('STORAGE_GCS_BAD_DEST', 'folder must be a logical path');
    return joinPath(dest.folder, dest.subfolder, _needName(dest[nameField], nameField));
  }
  if (typeof dest.path !== 'string' || !dest.path) throw _err('STORAGE_GCS_BAD_DEST', 'a destination needs path or folder');
  const path = nameField === 'name' ? normalizePath(dest.path) : joinPath(dest.path, dest.subfolder, _needName(dest[nameField], nameField));
  if (!path) throw _err('STORAGE_GCS_BAD_DEST', 'the destination path is empty');
  return path;
}

/**
 * A custom-metadata value: header-borne, so percent-encoded ASCII, bounded, and
 * cut only BETWEEN characters — what comes back always decodes. A lone
 * surrogate (which encodeURIComponent throws on) is replaced first.
 */
function _label(s) {
  let out = '';
  for (const ch of String(s).toWellFormed()) {
    const enc = encodeURIComponent(ch);
    if (out.length + enc.length > LABEL_MAX) break;
    out += enc;
  }
  return out;
}

function _socketCode(err) {
  for (let e = err, i = 0; e && i < 4; e = e.cause, i++) {
    if (typeof e.code === 'string' && SOCKET_CODES.has(e.code)) return e.code;
  }
  return null;
}

function _entry(key, meta, said) {
  const m = meta || {};
  const path = said && said.path != null ? said.path : null;
  const when = m.updated || m.timeCreated || null;
  return {
    '.tag': 'file',
    id: key,
    name: path != null ? _basename(path) : null,
    path_display: path,
    path_lower: path != null ? path.toLowerCase() : null,
    size: m.size != null ? Number(m.size) : null,
    server_modified: when,
    client_modified: when,
    content_hash: m.md5Hash ? `md5:${m.md5Hash}` : null,
    content_type: m.contentType || null,
    mime: m.contentType || null,           // the field the registry's row is built from (documentService._entryColumns)
    rev: m.generation != null ? String(m.generation) : null,
  };
}

// ─────────────────────────────────────────────────────────────
// Name rules
// ─────────────────────────────────────────────────────────────

const gcsNameRules = Object.freeze({
  caseSensitive: true,               // a logical path is a string in the database; "Docket" and "docket" differ
  illegal: '[/\\u0000-\\u001f]',
  trimSegmentEnd: '[. ]+$',          // the folder writers strip this from every segment whatever the provider (caseService._trimPathSegments)
  leadingSpaces: 'preserved',
  maxSegmentChars: MAX_SEGMENT_CHARS,
  duplicateNames: 'allowed',         // two "x.pdf" in one logical folder are two keys; the registry tells them apart
  /** What a name may be. One rule set: the app is the only writer, so there is no separate "writers' convention". */
  validateName(name) { return gcsNameRules.canStore(name); },
  /** Linear in the name. */
  canStore(name) {
    if (typeof name !== 'string' || name === '') return { ok: false, reason: 'empty' };
    if (name.length > MAX_SEGMENT_CHARS) return { ok: false, reason: `longer than ${MAX_SEGMENT_CHARS} characters` };
    for (let i = 0; i < name.length; i++) {
      const c = name.charCodeAt(i);
      if (c === 47 || c < 32) return { ok: false, reason: 'illegal character' };
    }
    return { ok: true };
  },
  trimEnd(name) {
    const s = String(name);
    let end = s.length;
    while (end > 0 && (s[end - 1] === '.' || s[end - 1] === ' ')) end--;
    return s.slice(0, end);
  },
});

// ─────────────────────────────────────────────────────────────
// The provider
// ─────────────────────────────────────────────────────────────

const _noHumanLink = () => _err('STORAGE_NO_HUMAN_LINK', 'this storage has no human links');

const gcsProvider = {
  capabilities: Object.freeze({
    humanManaged: false,   // the app is the only writer: nothing to mirror, no sync engine, no relink
    directUpload: true,    // a V4 signed PUT URL
    humanLink: false,      // the case documents tab IS the folder
    listChanges: false,    // no change feed is needed for a bucket only the app writes
    changeNotify: false,
    importUrl: false,      // the app fetches and uploads
  }),
  nameRules: gcsNameRules,
  /** Ownership is written with the bytes (document_links at upload time); nothing is matched afterwards. */
  attribution: 'link',

  async stat(db, externalId) {
    const file = _bucket(db).file(_needKey(externalId, 'stat'));
    const [meta] = await _bounded(file.getMetadata(), 'stat');
    return _entry(externalId, meta);
  },

  /** An expiring URL a browser can open (a V4 signed GET). */
  async tempViewUrl(db, externalId, opts = {}) {
    const file = _bucket(db).file(_needKey(externalId, 'tempViewUrl'));
    const [meta] = await _bounded(file.getMetadata(), 'tempViewUrl');
    const inline = INLINE_TYPES.has(String(meta.contentType || '').split(';')[0].trim().toLowerCase());
    const named = opts.filename ? `; filename*=UTF-8''${_rfc5987(String(opts.filename).toWellFormed())}` : '';
    const [url] = await _bounded(file.getSignedUrl({
      version: 'v4', action: 'read', expires: Date.now() + VIEW_URL_TTL_SEC * 1000,
      responseDisposition: `${inline ? 'inline' : 'attachment'}${named}`,
      ...(inline ? {} : { responseType: DEFAULT_CONTENT_TYPE }),
    }), 'tempViewUrl');
    return { url, metadata: _entry(externalId, meta) };
  },

  async download(db, from) {
    if (from && typeof from === 'object') throw _noHumanLink();
    const file = _bucket(db).file(_needKey(from, 'download'));
    const [meta] = await _bounded(file.getMetadata(), 'download');
    const [buffer] = await _bounded(file.download(), 'download');
    return { buffer, metadata: _entry(from, meta) };
  },

  /**
   * A move is the caller's row UPDATE. The bytes and their key do not change,
   * and the answer says so; `autorename` has nothing to rename around (two
   * keys may share a logical path).
   */
  async move(db, from, toPath) {
    if (from && typeof from === 'object') throw _noHumanLink();
    const key = _needKey(from, 'move');
    const path = normalizePath(toPath);
    if (!path) throw _err('STORAGE_GCS_BAD_DEST', 'move needs a destination path');
    const [meta] = await _bounded(_bucket(db).file(key).getMetadata(), 'move');   // a key that is gone must fail here, not in the caller's UPDATE
    return { metadata: _entry(key, meta, { path }), stored: 'unchanged' };   // the entry under `metadata`, as every provider answers a move
  },

  async rename(db, from, newName) {
    if (from && typeof from === 'object') throw _noHumanLink();
    const key = _needKey(from, 'rename');
    const name = _needName(newName, 'newName');
    const [meta] = await _bounded(_bucket(db).file(key).getMetadata(), 'rename');
    // The bucket does not know the folder: the caller joins the name onto its own row's path.
    return { metadata: { ..._entry(key, meta), name }, stored: 'unchanged' };
  },

  /** Deletes the object. The bucket's soft delete (30 days, set by the bucket runbook) is the grace period. */
  async remove(db, from) {
    if (from && typeof from === 'object') throw _noHumanLink();
    const key = _needKey(from, 'remove');
    await _bounded(_bucket(db).file(key).delete(), 'remove');
    return { id: key, removed: true };
  },

  async ensureSharedLink() { throw _noHumanLink(); },
  async resolveHumanLink() { throw _noHumanLink(); },
  async statHumanLink() { throw _noHumanLink(); },

  /**
   * Store bytes under a NEW key. Never overwrites: the key is minted here and
   * the write carries ifGenerationMatch 0, so even a UUID collision is a
   * refusal, not a lost file.
   *
   * The library's own request carries the time limit (`timeout`), so a write
   * we gave up on is not still running: without it the race in _bounded
   * answers TIMEOUT while the upload completes later under a key nobody holds.
   * The precondition makes the write retryable inside the library; if a first
   * attempt was stored and only its answer lost, the retry is refused 412 —
   * that is OUR object when its digest is the content's, and a taken key
   * (STORAGE_GCS_KEY_TAKEN) when it is not. The entry is read from the save's
   * own answer, so no second call can fail after the bytes are stored.
   */
  async upload(db, dest = {}, content, opts = {}) {
    const bucket = _bucket(db);                           // the tenant, before the first await
    const path = _logicalPath(dest, 'name');
    if (!Buffer.isBuffer(content) && typeof content !== 'string') {
      throw _err('STORAGE_GCS_BAD_CONTENT', 'upload takes a Buffer or a string');
    }
    const key = mintKey();
    const file = bucket.file(key);
    try {
      await _bounded(file.save(content, {
        resumable: false,
        timeout: IO_TIMEOUT_MS,
        contentType: opts.contentType || _typeFor(_basename(path)),
        metadata: { metadata: { 'yc-path': _label(path), 'yc-name': _label(_basename(path)) } },
        preconditionOpts: { ifGenerationMatch: 0 },
      }), 'upload');
    } catch (e) {
      if (_gcsStatus(e) !== 412) throw e;
      const [there] = await _bounded(file.getMetadata(), 'upload');
      const mine = crypto.createHash('md5').update(content).digest('base64');
      if (!there || there.md5Hash !== mine) throw _err('STORAGE_GCS_KEY_TAKEN', 'upload: the new key already holds other bytes', { status: 412 });
      return _entry(key, there, { path });
    }
    const said = file.metadata && file.metadata.generation != null ? file.metadata : null;   // the save's own answer
    const meta = said || (await _bounded(file.getMetadata(), 'upload'))[0];
    return _entry(key, meta, { path });
  },

  /** Folders are a projection: nothing is created and there is no handle — the caller keeps the logical path. */
  async ensureFolder(db, dest = {}, opts = {}) {
    bucketName(db);                                       // a firm with no bucket has no folders either
    let path;
    if (dest && dest.parent != null) path = joinPath(String(dest.parent), _needName(dest.name, 'name'));
    else if (dest && typeof dest.path === 'string') path = normalizePath(dest.path);
    if (!path) throw _err('STORAGE_GCS_BAD_DEST', 'ensureFolder needs path, or parent and name');
    const subfolders = (Array.isArray(opts.subfolders) ? opts.subfolders : []).map((s) => joinPath(path, s));
    return { externalId: null, path, existed: true, subfolders, humanLink: null };
  },

  /**
   * A pre-authorized target the BROWSER sends the bytes to: PUT, with exactly
   * the headers returned (they are part of the signature). The object appears
   * under `externalId` only when the PUT completes; the commit step stats that
   * key — never the path.
   *
   * `opts.pathLabel: false` (D5c-2d) leaves the `yc-path` label out: the
   * headers are read by the browser, and a client's page must not learn the
   * folder's name. The name label stays (it is the client's own file name).
   */
  async directUpload(db, dest = {}, opts = {}) {
    const bucket = _bucket(db);
    const path = _logicalPath(dest, 'filename');
    const want = Number(opts.durationSec);
    const ttl = want > 0 ? Math.min(Math.floor(want), UPLOAD_URL_MAX_TTL_SEC) : UPLOAD_URL_TTL_SEC;
    const contentType = opts.contentType || _typeFor(_basename(path));
    const key = mintKey();
    const labels = {
      ...(opts.pathLabel === false ? {} : { 'x-goog-meta-yc-path': _label(path) }),
      'x-goog-meta-yc-name': _label(_basename(path)),
    };
    const once = { 'x-goog-if-generation-match': '0' };   // the URL can create the object once, never replace it
    // Signed, so Google refuses a larger body (400, nothing stored): the browser cannot raise it.
    const asked = Number(opts.maxBytes);
    const cap = Number.isSafeInteger(asked) && asked > 0 ? Math.min(asked, UPLOAD_MAX_BYTES) : UPLOAD_MAX_BYTES;
    const size = { 'x-goog-content-length-range': `0,${cap}` };
    const [url] = await _bounded(bucket.file(key).getSignedUrl({
      version: 'v4', action: 'write', expires: Date.now() + ttl * 1000,
      contentType, extensionHeaders: { ...labels, ...once, ...size },
    }), 'directUpload');
    return { url, method: 'PUT', headers: { 'Content-Type': contentType, ...labels, ...once, ...size }, path, externalId: key, expiresInSec: ttl, maxBytes: cap };
  },

  async listChanges() {
    throw _err('STORAGE_NO_CHANGE_FEED', 'this storage has no change feed — the app is its only writer');
  },
  async list() {
    throw _err('STORAGE_NO_LISTING', 'a folder of this storage is listed from the registry, not from the bucket');
  },
  async importUrl() {
    throw _err('STORAGE_NO_IMPORT_URL', 'this storage cannot fetch a URL itself — download and upload through the app');
  },

  /** One bucket lookup for a whole operation (the seam's per-call context). */
  async context(db) { return { bucket: bucketName(db) }; },

  joinPath,
  normalizePath,

  isCursorReset: () => false,
  // Only what _wrap judged a missing OBJECT: a raw library 404 (a missing bucket answers one too) is never "gone".
  isNotFound:    (err) => !!err && err.code === 'STORAGE_GCS' && err.status === 404,
  isTransient:   (err) => {
    if (err && err.code === 'STORAGE_GCS_TIMEOUT') return true;
    if (_socketCode(err)) return true;
    const s = _gcsStatus(err);
    return s === 408 || s === 429 || (s >= 500 && s <= 599);
  },
};

module.exports = {
  gcsProvider,
  gcsNameRules,
  bucketName,
  mintKey,
  BUCKET_SHAPE,
  UPLOAD_MAX_BYTES,
  KEY_PREFIX,
  _test: { setStorage(s) { _storageOverride = s; } },
};
