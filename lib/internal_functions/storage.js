// lib/internal_functions/storage.js
//
/**
 * STORAGE — the automation functions over the firm's document storage,
 * provider-neutral (storage-seam D1f-1; ref/DOCUMENTS_V3_DESIGN.md §9 D1f,
 * §10 e). These are the dropbox_* functions converted: same bodies, the
 * provider reached through services/documentSourceService instead of
 * dropboxService, the Dropbox words gone from the params — a shared link is
 * a `human_link` (a URL a person opens), `share_link` is `with_link`. The
 * Dropbox credential override (`credential_id`) is gone: the provider is the
 * firm's (D2), and no live step ever sent it.
 *
 * OUTPUT SHAPES ARE THE OLD ONES ON PURPOSE. Workflow set_vars read them —
 * wf 48 reads this.output.shared_link, this.output.metadata.path_display,
 * this.output.entries — and renaming an output key would be a second
 * migration inside template strings. The provider's richer results are mapped
 * back to exactly what the dropbox_* functions returned.
 *
 * The provider calls these make are the dropbox_* functions' calls, byte for
 * byte: tests/storageReplay.test.js scenario 10 runs the LIVE step params of
 * workflows 1, 28 and 48 through both names and compares the recordings.
 * Until D1f-3 deletes them, lib/internal_functions/dropbox.js holds the eight
 * old names as aliases onto these bodies.
 *
 * BY DOCUMENT NUMBER (D5c-2e-4). storage_move, storage_rename, storage_delete
 * and storage_human_link also take `document_id` (documents.id) in place of a
 * path or a link — one way to name the file per call (./_documentRef.js). On
 * Dropbox the number resolves to the row's external id and the provider call
 * is the one a path makes; the row is left to the sync. On storage that hands
 * out keys (services/gcsDocumentProvider.js) the number is the ONLY way to
 * name a file, and the row is the file's name and folder: a move or a rename
 * is the registry's free name, the provider's answer, then the row; a delete
 * marks the row first and removes the object second. There a path or a link
 * is refused with STORAGE_NEEDS_DOCUMENT_ID before the provider is asked;
 * storage_list answers from the registry; storage_import_url fetches in the
 * app (lib/guardedFetch.js) and uploads. A call with today's params on
 * Dropbox makes the provider calls it made before, in the same order.
 */

'use strict';

/** The storage provider the firm's documents live in (D2 makes this a per-tenant setting). */
const storage = () => { const s = require('../../services/documentSourceService'); return s.get(s.configured()); };   // deferred require (convention); D3e: the configured provider

/** The document-number helper (./_documentRef.js). */
const ref = () => require('./_documentRef');   // deferred require (convention)

/**
 * Has the firm's storage no human links? A question that cannot be answered
 * reads as "it has them", the storage every step was written for.
 */
function _noHumanLink(source) {
  try {
    return require('../../services/entityFolderService').noHumanLink(source) === true;   // deferred require (convention)
  } catch {
    return false;
  }
}

/** A coded failure of one of these functions. */
function _fail(fn, code, message) {
  return Object.assign(new Error(`${fn}: ${message}`), { code });
}

const fns = {};

// Clamped at runtime as well as declared in __meta (job_executor's
// CUSTOM_CODE_MAX_TIMEOUT_MS handling): __meta catches a bad literal at save
// time; this catches a placeholder that resolved to something larger.
const IMPORT_URL_MAX_TIMEOUT_MS = 300000;
// A fetch made by the app (storage that cannot fetch a URL itself): the whole
// request, body included, when the step names no timeout_ms.
const IMPORT_FETCH_TIMEOUT_MS = 60000;

/** One of two mutually exclusive sources as the provider's `from`: a path, or { humanLink }. */
function _source(path, humanLink) {
  return path ? path : { humanLink };
}

// ── storage_ensure_folder ───────────────────────────────────────────────────

fns.storage_ensure_folder = async (params, db) => {
  const { path, subfolders, with_link } = params;
  if (!path) throw new Error('storage_ensure_folder requires path');
  console.log(`[STORAGE_ENSURE_FOLDER] "${path}" with_link=${with_link === true}`);
  const made = await storage().ensureFolder(db, { path }, {
    subfolders: Array.isArray(subfolders) ? subfolders : [],
    humanLink: with_link === true,
  });
  const output = { path: made.path, existed: made.existed, subfolders_created: made.subfolders, shared_link: made.humanLink };
  if (with_link === true && !made.humanLink && _noHumanLink()) {
    // Storage without human links (D5c-2e-4): the folder is made, and the step
    // does not fail over a link nobody can make. shared_link stays null and the
    // output says why, so a later step that needs the link can branch on it.
    output.link_unavailable = 'this storage has no folder links: the folder is its path, and a case\'s files are on its Documents tab';
    console.warn(`[STORAGE_ENSURE_FOLDER] "${path}": with_link asked of storage that has no links — shared_link is null`);
  }
  return { success: true, output };
};
fns.storage_ensure_folder.__meta = {
  category: 'storage',
  description: 'Create a folder in the firm\'s document storage (idempotent), optionally subfolders and a human link. Capture this.output.shared_link into the case folder link (PATCH /api/cases/:id with case_dropbox, or let storage_ensure_case_folder bind it). Leading spaces in path segments are significant (firm sort convention) and preserved. On storage that has no folder links, with_link still succeeds: this.output.shared_link is null and this.output.link_unavailable says why.',
  params: [
    { name: 'path', type: 'string', required: true, placeholderAllowed: true,
      description: 'Full folder path. Leading/embedded spaces preserved.',
      example: '/  Law Office/   Cases/  Potential Cases/  Potential - Bankruptcy/ {{contact_name}} - {{caseId}}' },
    { name: 'subfolders', type: 'array', required: false,
      description: 'Subfolder names to create under path (nested "a/b" allowed).' },
    { name: 'with_link', type: 'boolean', required: false, default: false,
      description: 'Create/reuse a link a person can open for the folder.' },
  ],
  example: { path: '/ {{contact_name}} - {{caseId}}', subfolders: ['Client Uploads'], with_link: true }
};

// ── storage_human_link ──────────────────────────────────────────────────────

fns.storage_human_link = async (params, db) => {
  const { path } = params;
  const docId = ref().idOf('storage_human_link', params.document_id);
  if (docId != null) {
    ref().alone('storage_human_link', { path });
    const doc = await ref().load(db, 'storage_human_link', docId);
    console.log(`[STORAGE_HUMAN_LINK] document ${doc.id}`);
    if (_noHumanLink(doc.source)) {
      // No link to the file exists there: the answer is the staff link that
      // opens this document in the app (permanent; it asks for a login).
      const shell = require('../shellLinks');   // deferred require (convention)
      const url = shell.documentLink(require('../firmConfig').cfg('app_url'), doc.id);
      return { success: true, output: { shared_link: url, in_app: true, document_id: doc.id } };
    }
    const url = await doc.provider.ensureSharedLink(db, doc.key);
    return { success: true, output: { shared_link: url, document_id: doc.id } };
  }
  if (!path) throw new Error('storage_human_link requires path or document_id');
  console.log(`[STORAGE_HUMAN_LINK] "${path}"`);
  let url;
  try {
    url = await storage().ensureSharedLink(db, path);
  } catch (err) {
    if (err && err.code === 'STORAGE_NO_HUMAN_LINK') {
      throw _fail('storage_human_link', 'STORAGE_NO_HUMAN_LINK',
        'this firm\'s storage has no link to a path — pass document_id for the link that opens one document in the app; a folder has none (a case\'s files are on its Documents tab)');
    }
    throw err;
  }
  return { success: true, output: { shared_link: url } };
};
fns.storage_human_link.__meta = {
  category: 'storage',
  description: 'Get (or create) a link a person can open for a path in the firm\'s document storage, or for one document by its number. Output: { shared_link }. On storage that has no links, document_id answers the staff link that opens the document in the app (output.in_app true; it asks for a login) and a path fails.',
  params: [
    { name: 'path', type: 'string', required: false, placeholderAllowed: true },
    { name: 'document_id', type: 'integer', required: false, placeholderAllowed: true, min: 1,
      description: 'The document\'s number (documents.id), in place of path.' },
  ],
  exclusiveOneOf: [['path', 'document_id']],
  example: { path: '{{folder_path}}' }
};

// ── storage_list ────────────────────────────────────────────────────────────

fns.storage_list = async (params, db) => {
  const { path, human_link, subfolder, recursive, max_entries } = params;
  if (!path && path !== '' && !human_link) {
    throw new Error('storage_list requires path or human_link');
  }
  const bound = {
    recursive: recursive === true,
    ...(max_entries != null && { max: max_entries }),
  };
  let result;
  try {
    if (human_link && subfolder) {
      const ctx = await storage().context(db);
      const base = await storage().resolveHumanLink(db, human_link, { expectFolder: true }, ctx);
      const listPath = storage().joinPath(base, subfolder);
      console.log(`[STORAGE_LIST] "${listPath}"`);
      result = await storage().list(db, { path: listPath }, bound);
    } else {
      console.log(`[STORAGE_LIST] ${human_link ? `link=${human_link}` : `"${path}"`}`);
      result = await storage().list(db, human_link ? { humanLink: human_link } : { path }, bound);
    }
  } catch (err) {
    const code = err && err.code;
    if (code !== 'STORAGE_NO_LISTING' && code !== 'STORAGE_NO_HUMAN_LINK') throw err;
    // Storage that lists nothing and has no links (D5c-2e-4): a folder is what
    // the registry's rows say is in it. Same output; each file entry also
    // carries document_id, the number the other storage_* functions take.
    if (human_link) {
      throw _fail('storage_list', 'STORAGE_NO_HUMAN_LINK', 'this firm\'s storage has no folder links — list the folder by path');
    }
    const sources = require('../../services/documentSourceService');   // deferred require (convention)
    const documents = require('../../services/documentService');       // deferred require (convention)
    try {
      const p = storage();
      const folder = typeof p.normalizePath === 'function' ? p.normalizePath(path) : path;   // the registry matches the stored spelling: "/a/b", never "a/b" or "/a//b"
      result = await documents.listFolder(db, sources.configured(), folder, { recursive: bound.recursive, limit: bound.max });
    } catch (e) {
      throw Object.assign(new Error(`storage_list: ${e.message}`), { code: e.code });
    }
  }
  return { success: true, output: result };
};
fns.storage_list.__meta = {
  category: 'storage',
  description: 'List a folder by path or by the case human link ({{case_folder_link}} from a query_db step). Output: { entries, count, truncated } — branch on this.output.count for "did the client upload anything" checks. On storage that lists nothing itself the folder is read from the documents registry, by path only (the root is refused, an empty folder lists nothing); each file entry there also carries document_id.',
  params: [
    { name: 'path', type: 'string', required: false, placeholderAllowed: true,
      description: 'Folder path ("/" lists root).' },
    { name: 'human_link', type: 'string', required: false, placeholderAllowed: true,
      description: 'Case folder link (survives staff moves/renames).' },
    { name: 'subfolder', type: 'string', required: false, placeholderAllowed: true,
      description: 'Subfolder under the linked folder, e.g. "Client Uploads".' },
    { name: 'recursive', type: 'boolean', required: false, default: false },
    { name: 'max_entries', type: 'integer', required: false, default: 2000, min: 1 },
  ],
  exclusiveOneOf: [['path', 'human_link']],
  example: { human_link: '{{case_folder_link}}', subfolder: 'Client Uploads' }
};

// ── storage_move ────────────────────────────────────────────────────────────

/**
 * After a row moved on storage no sync follows: take back the MACHINE's
 * path-links to cases whose folder the file left (documentService
 * .reconcilePathLinks — a person's links are never touched), keeping the one
 * case, if any, whose folder still holds it. No link is added. Best effort:
 * the move is done.
 */
async function _dropLeftCaseLinks(db, row) {
  try {
    const documents = require('../../services/documentService');           // deferred require (convention)
    const entityFolders = require('../../services/entityFolderService');   // deferred require (convention)
    const machine = (await documents.listLinks(db, row.id))
      .filter((l) => l.link_type === 'case' && l.relation === documents.RELATION_PATH && l.created_by == null);
    if (!machine.length) return;
    const at = String(row.path_lower || '');
    let keep = null;
    for (const l of machine) {
      const folder = await entityFolders.casePathLower(db, l.link_id, { source: row.source });
      if (folder && at.startsWith(`${folder}/`)) { keep = l.link_id; break; }
    }
    await documents.reconcilePathLinks(db, row.id, keep);
  } catch (err) {
    console.warn(`[STORAGE_MOVE] document ${row.id}: links to the folder it left were not cleared (${err && err.message})`);
  }
}

/**
 * A file's name on storage where the registry row IS the name: what the
 * provider says it can hold (nameRules.canStore) and what documents.name
 * holds whole. Asked before any provider call or row write.
 * @throws STORAGE_BAD_NAME
 */
function _nameOk(fn, provider, name) {
  const rules = provider && provider.nameRules;
  if (rules && typeof rules.canStore === 'function') {
    const r = rules.canStore(name);
    if (!r || r.ok !== true) throw _fail(fn, 'STORAGE_BAD_NAME', `the file's name cannot be stored (${(r && r.reason) || 'refused'})`);
  }
  const max = require('../../services/documentService').COLUMN_LIMITS.name;   // deferred require (convention)
  if ([...String(name)].length > max) throw _fail(fn, 'STORAGE_BAD_NAME', `the file's name is longer than ${max} characters`);
}

/**
 * storage_move by document number. On storage whose rows the sync keeps, the
 * provider's move by the row's external id and nothing else. On storage that
 * hands out keys the row IS the place: the registry says whether the name is
 * free (this file's own row excepted), the provider's move answers the entry
 * (it checks the object is there and moves nothing), and documentService
 * .moveRow writes it — one UPDATE, so nothing is half-moved: a failure before
 * it leaves the row where it was.
 */
async function _moveDocument(db, docId, toPath, autorename) {
  const doc = await ref().load(db, 'storage_move', docId);
  console.log(`[STORAGE_MOVE] document ${doc.id} → "${toPath}"`);
  if (!doc.keyed) {
    const result = await doc.provider.move(db, doc.key, toPath, { autorename });
    return { success: true, output: { ...result, document_id: doc.id } };
  }
  const documents = require('../../services/documentService');   // deferred require (convention)
  const dest = typeof doc.provider.normalizePath === 'function' ? doc.provider.normalizePath(toPath) : String(toPath);
  const name = dest.slice(dest.lastIndexOf('/') + 1);
  if (!name) throw _fail('storage_move', 'STORAGE_BAD_DEST', 'to_path must end in the file\'s name');
  _nameOk('storage_move', doc.provider, name);
  const free = await documents.freeLogicalPath(db, doc.source, dest, name, { exceptExternalId: doc.key });
  if (free.path !== dest && !autorename) {
    throw _fail('storage_move', 'STORAGE_NAME_TAKEN', `"${name}" is already in that folder — pass autorename: true to file it as "${free.name}"`);
  }
  if (free.name !== name) _nameOk('storage_move', doc.provider, free.name);
  const moved = await doc.provider.move(db, doc.key, free.path, { autorename });
  const entry = moved && moved.metadata;
  if (!entry || !entry.name || !entry.path_display) throw _fail('storage_move', 'STORAGE_MOVE_UNANSWERED', 'the storage did not answer where the file is now');
  const row = await documents.moveRow(db, doc.id, { path: entry.path_display, name: entry.name }, { eventSource: 'automation' });
  if (!row) throw _fail('storage_move', 'DOCUMENT_NOT_FOUND', `document ${doc.id} is no longer on record`);
  await _dropLeftCaseLinks(db, row);
  return { success: true, output: { ...moved, metadata: { ...entry, document_id: doc.id }, document_id: doc.id } };
}

fns.storage_move = async (params, db) => {
  const { from_path, from_human_link, to_path, autorename } = params;
  const docId = ref().idOf('storage_move', params.document_id);
  if (!to_path) throw new Error('storage_move requires to_path');
  if (docId != null) {
    ref().alone('storage_move', { from_path, from_human_link });
    return _moveDocument(db, docId, to_path, autorename === true);
  }
  if (!from_path && !from_human_link) throw new Error('storage_move requires from_path, from_human_link or document_id');
  if (ref().byNumberOnly()) throw ref().needsNumber('storage_move', from_path ? 'from_path' : 'from_human_link');
  console.log(`[STORAGE_MOVE] → "${to_path}"`);
  const result = await storage().move(db, _source(from_path, from_human_link), to_path, { autorename: autorename === true });
  return { success: true, output: result };
};
fns.storage_move.__meta = {
  category: 'storage',
  description: 'Move a file/folder. Source by from_path or from_human_link (case-folder handle), or one file by document_id. to_path is the full destination path; spaces preserved. On storage that keeps each file under its document number only document_id works (a path or link is refused; a folder is not moved): a name already in the destination folder fails unless autorename is true.',
  params: [
    { name: 'from_path', type: 'string', required: false, placeholderAllowed: true },
    { name: 'from_human_link', type: 'string', required: false, placeholderAllowed: true,
      description: 'Case folder link (query_db\'s virtual cases.case_folder_link).' },
    { name: 'document_id', type: 'integer', required: false, placeholderAllowed: true, min: 1,
      description: 'The file\'s document number (documents.id), in place of from_path / from_human_link.' },
    { name: 'to_path', type: 'string', required: true, placeholderAllowed: true,
      description: 'Full destination path. Leading spaces preserved.' },
    { name: 'autorename', type: 'boolean', required: false, default: false },
  ],
  exclusiveOneOf: [['from_path', 'from_human_link', 'document_id']],
  example: { from_human_link: '{{case_folder_link}}', to_path: '/  Law Office/   Cases/ Active/ {{contact_name}} - {{caseId}}' }
};

// ── storage_rename ──────────────────────────────────────────────────────────

/**
 * storage_rename by document number. On storage that hands out keys the name
 * is the row's: a name another live row of the folder holds is refused (as
 * Dropbox refuses it), the provider's rename is asked only so a missing object
 * fails here — its entry knows no folder and is never written to the registry
 * — and documentService.renameRow writes the name.
 */
async function _renameDocument(db, docId, newName) {
  const doc = await ref().load(db, 'storage_rename', docId);
  console.log(`[STORAGE_RENAME] document ${doc.id} → "${newName}"`);
  if (!doc.keyed) {
    const result = await doc.provider.rename(db, doc.key, newName);
    return { success: true, output: { ...result, document_id: doc.id } };
  }
  if (typeof newName !== 'string' || newName.includes('/')) throw _fail('storage_rename', 'STORAGE_BAD_NAME', 'new_name is a name, with no "/" — to move the file use storage_move');
  _nameOk('storage_rename', doc.provider, newName);
  if (doc.row.path == null || doc.row.path === '') throw _fail('storage_rename', 'DOCUMENT_NOT_AVAILABLE', `document ${doc.id} has no folder to be renamed in`);
  const documents = require('../../services/documentService');   // deferred require (convention)
  const at = String(doc.row.path);
  const free = await documents.freeLogicalPath(db, doc.source, at.slice(0, at.lastIndexOf('/') + 1) + newName, newName, { exceptExternalId: doc.key });
  if (free.name !== newName) throw _fail('storage_rename', 'STORAGE_NAME_TAKEN', `"${newName}" is already in that folder`);
  const renamed = await doc.provider.rename(db, doc.key, newName);
  const row = await documents.renameRow(db, doc.id, newName, { eventSource: 'automation' });
  if (!row) throw _fail('storage_rename', 'DOCUMENT_NOT_FOUND', `document ${doc.id} is no longer on record`);
  const entry = { ...(renamed && renamed.metadata), name: row.name, path_display: row.path, path_lower: row.path_lower, document_id: doc.id };
  return { success: true, output: { ...renamed, metadata: entry, document_id: doc.id } };
}

fns.storage_rename = async (params, db) => {
  const { path, human_link, new_name } = params;
  const docId = ref().idOf('storage_rename', params.document_id);
  if (!new_name) throw new Error('storage_rename requires new_name');
  if (docId != null) {
    ref().alone('storage_rename', { path, human_link });
    return _renameDocument(db, docId, new_name);
  }
  if (!path && !human_link) throw new Error('storage_rename requires path, human_link or document_id');
  if (ref().byNumberOnly()) throw ref().needsNumber('storage_rename', path ? 'path' : 'human_link');
  console.log(`[STORAGE_RENAME] → "${new_name}"`);
  const result = await storage().rename(db, _source(path, human_link), new_name);
  return { success: true, output: result };
};
fns.storage_rename.__meta = {
  category: 'storage',
  description: 'Rename a file/folder in place (same parent), by path or human link, or one file by document_id. new_name may carry leading spaces (preserved); "/" not allowed. On storage that keeps each file under its document number only document_id works, and a name already in the folder fails.',
  params: [
    { name: 'path', type: 'string', required: false, placeholderAllowed: true },
    { name: 'human_link', type: 'string', required: false, placeholderAllowed: true },
    { name: 'document_id', type: 'integer', required: false, placeholderAllowed: true, min: 1,
      description: 'The file\'s document number (documents.id), in place of path / human_link.' },
    { name: 'new_name', type: 'string', required: true, placeholderAllowed: true,
      description: 'New name only (no "/"). Leading spaces preserved.' },
  ],
  exclusiveOneOf: [['path', 'human_link', 'document_id']],
  example: { human_link: '{{case_folder_link}}', new_name: ' {{contact_name}} - {{case_number}}' }
};

// ── storage_delete ──────────────────────────────────────────────────────────

/**
 * storage_delete by document number. On storage that hands out keys nothing
 * tells the registry an object went, so the order is the row first
 * (documentService.update, status 'deleted' — every list stops showing it),
 * the object second: a failure between the two leaves a deleted row over an
 * object still stored, never a live row over a missing file. The step then
 * fails (STORAGE_DELETE_INCOMPLETE) and a second run finishes it — a row
 * already 'deleted' is accepted there for that reason, and an object already
 * gone is a delete that is done.
 */
async function _deleteDocument(db, docId) {
  const doc = await ref().load(db, 'storage_delete', docId, { allowDeleted: true });
  if (!doc.keyed) {
    if (doc.row.status !== 'active') throw _fail('storage_delete', 'DOCUMENT_NOT_AVAILABLE', `document ${doc.id} is deleted`);
    console.log(`[STORAGE_DELETE] document ${doc.id}`);
    const result = await doc.provider.remove(db, doc.key);
    return { success: true, output: { ...result, document_id: doc.id } };
  }
  console.log(`[STORAGE_DELETE] document ${doc.id}`);
  const documents = require('../../services/documentService');   // deferred require (convention)
  if (doc.row.status !== 'deleted') {
    const row = await documents.update(db, doc.id, { status: 'deleted' }, { eventSource: 'automation' });
    if (!row || row.status !== 'deleted') throw _fail('storage_delete', 'DOCUMENT_NOT_FOUND', `document ${doc.id} is no longer on record`);
  }
  let result;
  try {
    result = await doc.provider.remove(db, doc.key);
  } catch (err) {
    if (typeof doc.provider.isNotFound !== 'function' || !doc.provider.isNotFound(err)) {
      throw Object.assign(_fail('storage_delete', 'STORAGE_DELETE_INCOMPLETE',
        `document ${doc.id} is marked deleted, but its stored file was not removed (${err && err.message}) — run the step again`), { cause: err });
    }
    result = { id: doc.key, removed: true, already_gone: true };
  }
  return { success: true, output: { ...result, document_id: doc.id } };
}

fns.storage_delete = async (params, db) => {
  const { path, human_link } = params;
  const docId = ref().idOf('storage_delete', params.document_id);
  if (docId != null) {
    ref().alone('storage_delete', { path, human_link });
    return _deleteDocument(db, docId);
  }
  if (!path && !human_link) throw new Error('storage_delete requires path, human_link or document_id');
  if (ref().byNumberOnly()) throw ref().needsNumber('storage_delete', path ? 'path' : 'human_link');
  console.log(`[STORAGE_DELETE] ${path ? `"${path}"` : `link=${human_link}`}`);
  const result = await storage().remove(db, _source(path, human_link));
  return { success: true, output: result };
};
fns.storage_delete.__meta = {
  category: 'storage',
  description: 'Delete a file/folder by path or human link, or one file by document_id. Refuses root. On storage that keeps each file under its document number only document_id works: the document is marked deleted, then its stored file is removed.',
  params: [
    { name: 'path', type: 'string', required: false, placeholderAllowed: true },
    { name: 'human_link', type: 'string', required: false, placeholderAllowed: true },
    { name: 'document_id', type: 'integer', required: false, placeholderAllowed: true, min: 1,
      description: 'The file\'s document number (documents.id), in place of path / human_link.' },
  ],
  exclusiveOneOf: [['path', 'human_link', 'document_id']],
  example: { path: '{{file_path}}' }
};

// ── storage_import_url ──────────────────────────────────────────────────────

/** Does the firm's storage refuse to fetch a URL itself (capabilities.importUrl false)? Unanswerable reads as "it fetches". */
function _importsInApp() {
  try {
    const p = storage();
    return !!(p && p.capabilities && p.capabilities.importUrl === false);
  } catch {
    return false;
  }
}

/**
 * A URL's bytes, fetched by the app: through lib/guardedFetch.js (a private or
 * internal address is refused, at the address it connects to, on every
 * redirect), under one time limit for the whole request, and never more than
 * `maxBytes` — refused from Content-Length when the server states it, else
 * counted as the body streams, so nothing larger is ever held.
 */
async function _fetchCapped(url, maxBytes, timeoutMs) {
  const { guardedFetch } = require('../guardedFetch');   // deferred require (convention)
  const mb = (n) => `${(n / 1024 / 1024).toFixed(0)} MB`;
  let res;
  try {
    res = await guardedFetch(String(url), { signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    const refused = !!err && err.code === 'ADDRESS_NOT_ALLOWED';   // guardedFetch's refusal keeps its own code
    throw _fail('storage_import_url', refused ? err.code : 'STORAGE_IMPORT_FETCH_FAILED', `the URL could not be fetched (${(err && err.cause && err.cause.message) || (err && err.message)})`);
  }
  if (!res.ok) {
    Promise.resolve(res.body && res.body.cancel && res.body.cancel()).catch(() => {});
    throw _fail('storage_import_url', 'STORAGE_IMPORT_FETCH_FAILED', `the URL answered HTTP ${res.status}`);
  }
  const stated = Number(res.headers.get('content-length'));
  if (Number.isFinite(stated) && stated > maxBytes) {
    Promise.resolve(res.body && res.body.cancel && res.body.cancel()).catch(() => {});
    throw _fail('storage_import_url', 'STORAGE_IMPORT_TOO_LARGE', `the file is larger than ${mb(maxBytes)}`);
  }
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of res.body || []) {
      total += chunk.length;
      if (total > maxBytes) throw _fail('storage_import_url', 'STORAGE_IMPORT_TOO_LARGE', `the file is larger than ${mb(maxBytes)}`);
      chunks.push(chunk);
    }
  } catch (err) {
    if (err && err.code === 'STORAGE_IMPORT_TOO_LARGE') throw err;
    throw _fail('storage_import_url', 'STORAGE_IMPORT_FETCH_FAILED', `the download stopped (${err && err.message})`);
  }
  return Buffer.concat(chunks);
}

const IMPORT_ORPHAN_ALERT = 'storage_import_unregistered';

/**
 * A stored object no document row points at, which the step could not take
 * back: nothing retries it and nobody can see it in the app, so it is an
 * `error` (not a transient blip) and IT is told its key. One alert per object.
 * The step fails whatever becomes of the alert.
 */
async function _alertOrphan(db, { source, key, path, url, case_id, contact_id, registerError, removeError }) {
  try {
    let host = null;
    try { host = new URL(String(url)).host; } catch { host = null; }   // the host only: a source URL may carry a signature
    await require('../alerting').alert(db, {   // deferred require (convention)
      source: 'app',
      kind: IMPORT_ORPHAN_ALERT,
      severity: 'error',
      group_key: IMPORT_ORPHAN_ALERT,
      dedup_key: `${IMPORT_ORPHAN_ALERT}:${source}:${key}`.slice(0, 190),
      title: 'Automation import: a file is stored but not registered',
      message:
        `A storage_import_url step stored a file (key ${key}, ${source}) for "${path}", could not write its document row ` +
        `(${registerError && registerError.message}), and then could not remove the file again (${removeError && removeError.message}). ` +
        'No document row points at it, so nobody can see it in the app. The step failed. ' +
        'Remove the object by its key, or register it. Nothing retries this.',
      context: {
        key, source, path, url_host: host,
        ...(case_id != null && case_id !== '' ? { case_id } : {}),
        ...(contact_id != null && contact_id !== '' ? { contact_id } : {}),
        register_error: String(registerError && registerError.message),
        remove_error: String(removeError && removeError.message),
      },
    });
  } catch (err) {
    console.error(`[STORAGE_IMPORT_URL] the unregistered-file alert failed: ${err && err.message}`);
  }
}

/**
 * storage_import_url on storage that cannot fetch a URL itself (D5c-2e-4):
 * the app fetches, the registry gives the name, the provider stores the bytes
 * under a new key, and the row and its links are written in ONE transaction —
 * on such storage the row is the only way to the file, so a file that could
 * not be registered is removed again and the step fails. The destination is a
 * full path, or — there being no folder link — the case's folder
 * (case_id + filename, + subfolder). Always answers status 'complete':
 * nothing runs on after the step (`wait` has no meaning here).
 */
async function _importInApp(db, { url, path, filename, subfolder, case_id, contact_id, timeoutMs }) {
  const provider = storage();
  const sources = require('../../services/documentSourceService');   // deferred require (convention)
  const documents = require('../../services/documentService');       // deferred require (convention)
  const source = sources.configured();
  let dest;
  if (path) {
    dest = typeof provider.normalizePath === 'function' ? provider.normalizePath(path) : String(path);
  } else {
    const hasCase = case_id != null && case_id !== '';
    if (!hasCase || !filename || typeof filename !== 'string') {
      throw _fail('storage_import_url', 'STORAGE_NO_HUMAN_LINK',
        'this firm\'s storage has no folder links — give path (ending in the file\'s name), or case_id with filename to file into that case\'s folder');
    }
    if (filename.includes('/')) throw _fail('storage_import_url', 'STORAGE_BAD_NAME', 'filename is a name, with no "/"');
    const bound = await require('../../services/entityFolderService').caseFolderLink(db, case_id);   // deferred require (convention)
    if (!bound.bound || !bound.path) {
      throw _fail('storage_import_url', 'STORAGE_CASE_FOLDER_MISSING', `case ${case_id} has no folder yet — run storage_ensure_case_folder first`);
    }
    dest = provider.joinPath(...[bound.path, subfolder, filename].filter((x) => x != null && x !== ''));
  }
  const name = dest.slice(dest.lastIndexOf('/') + 1);
  if (!name) throw _fail('storage_import_url', 'STORAGE_BAD_DEST', 'path must end in the file\'s name');
  _nameOk('storage_import_url', provider, name);

  const maxBytes = require('../../services/mailbox/mailAttachmentService').DEFAULT_MAX_BYTES;   // deferred require (convention): the cap on a file the app fetches and files
  const buffer = await _fetchCapped(url, maxBytes, timeoutMs !== undefined ? timeoutMs : IMPORT_FETCH_TIMEOUT_MS);

  if (!buffer.length) throw _fail('storage_import_url', 'STORAGE_IMPORT_EMPTY', 'the URL answered an empty file — nothing was stored');

  const free = await documents.freeLogicalPath(db, source, dest, name);
  if (free.name !== name) _nameOk('storage_import_url', provider, free.name);
  const entry = await provider.upload(db, { path: free.path }, buffer);
  const links = [];
  if (case_id    != null && case_id    !== '') links.push({ type: 'case',    id: case_id });
  if (contact_id != null && contact_id !== '') links.push({ type: 'contact', id: contact_id });
  let reg;
  try {
    const ingest = require('../../services/documentIngestService');   // deferred require (convention)
    reg = await ingest.registerWritten(db, { entry, source, links, createdBy: null, eventSource: 'automation', atomic: true });
  } catch (err) {
    try {
      await provider.remove(db, entry.id);
    } catch (e) {
      console.warn(`[STORAGE_IMPORT_URL] the unregistered file ${entry.id} was not removed (${e && e.message})`);
      await _alertOrphan(db, { source, key: entry.id, path: free.path, url, case_id, contact_id, registerError: err, removeError: e });
    }
    throw Object.assign(_fail('storage_import_url', 'STORAGE_IMPORT_NOT_REGISTERED',
      `the file was fetched but its document record could not be written (${err && err.message}) — nothing was kept`), { cause: err });
  }
  const documentId = reg && reg.document && reg.document.id != null ? Number(reg.document.id) : null;
  return { success: true, output: { status: 'complete', metadata: { ...entry, document_id: documentId }, document_id: documentId } };
}

fns.storage_import_url = async (params, db) => {
  const { url, path, human_link, filename, subfolder, wait, case_id, contact_id, timeout_ms } = params;
  if (!url) throw new Error('storage_import_url requires url');
  const inApp = _importsInApp();
  if (!path && !human_link && !inApp) throw new Error('storage_import_url requires path or human_link');
  const rawTimeout = Number(timeout_ms);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0
    ? Math.min(Math.floor(rawTimeout), IMPORT_URL_MAX_TIMEOUT_MS)
    : undefined;
  console.log(`[STORAGE_IMPORT_URL] ${url} → ${path ? `"${path}"` : `link+${filename}`}` +
              `${timeoutMs ? ` (wait ≤ ${timeoutMs}ms)` : ''}`);
  if (inApp) return _importInApp(db, { url, path, filename, subfolder, case_id, contact_id, timeoutMs });
  const dest = path ? { path } : { humanLink: human_link, name: filename, subfolder };
  const result = await storage().importUrl(db, dest, url, {
    ...(wait !== undefined && { wait: wait === true }),
    ...(timeoutMs !== undefined && { timeoutMs }),
  });
  if (result && result.status === 'complete' && result.metadata) {
    const ingest = require('../../services/documentIngestService');   // deferred require (convention)
    const links = [];
    if (case_id    != null && case_id    !== '') links.push({ type: 'case',    id: case_id });
    if (contact_id != null && contact_id !== '') links.push({ type: 'contact', id: contact_id });
    await ingest.registerWrittenSafe(db, {
      entry:       result.metadata,
      links,
      createdBy:   null,             // automations have no user
      eventSource: 'automation',
    });
  }
  return { success: true, output: result };
};
fns.storage_import_url.__meta = {
  category: 'storage',
  description: 'Pull a file from a URL into the firm\'s document storage. Destination: full path (incl. filename) OR human_link + filename (+ subfolder). On Dropbox the transfer runs on the provider\'s side — no bytes through Cloud Run; it waits ~25s by default and output.status is "complete" or "in_progress" (with async_job_id). On storage that cannot fetch a URL itself the app fetches the file (private and internal addresses refused, 40 MB at most, 60s unless timeout_ms says otherwise) and stores it: output.status is always "complete" and output.document_id is the new document; there being no folder links there, the destination is path, or case_id + filename (+ subfolder) for that case\'s folder.',
  params: [
    { name: 'url', type: 'string', required: true, placeholderAllowed: true,
      description: 'Source URL to pull from.' },
    { name: 'path', type: 'string', required: false, placeholderAllowed: true,
      description: 'Full destination path including filename.' },
    { name: 'human_link', type: 'string', required: false, placeholderAllowed: true,
      description: 'Case folder link; requires filename.' },
    { name: 'filename', type: 'string', required: false, placeholderAllowed: true,
      description: 'Destination filename (with human_link). Leading spaces preserved.' },
    { name: 'subfolder', type: 'string', required: false, placeholderAllowed: true,
      description: 'Subfolder under the linked folder, e.g. "Client Uploads".' },
    { name: 'wait', type: 'boolean', required: false, default: true,
      description: 'Poll until complete before returning (see timeout_ms). Means nothing on storage where the app fetches the file itself: the step always waits.' },
    { name: 'timeout_ms', type: 'integer', required: false, default: 25000,
      min: 1000, max: IMPORT_URL_MAX_TIMEOUT_MS,
      description:
        'How long to poll before giving up and returning status "in_progress" ' +
        '(default 25000). Raise it for slow sources — a server-rendered PDF can ' +
        'outrun 25s. The wait is spent inside the workflow advance request, so ' +
        `the ceiling is ${IMPORT_URL_MAX_TIMEOUT_MS}ms. Ignored when wait is false. ` +
        'On storage where the app fetches the file itself this is the time limit of the whole ' +
        `download instead: a step that leaves it unset gets ${IMPORT_FETCH_TIMEOUT_MS}ms there, not 25000, ` +
        'and a download that runs out of time fails the step.' },
    { name: 'case_id', type: 'string', required: false, placeholderAllowed: true,
      description: 'Attribute the saved file to this case in the documents registry. ' +
                   'Omit and the file is still registered — it just waits for the ' +
                   'path-based sweep to work out whose it is.' },
    { name: 'contact_id', type: 'string', required: false, placeholderAllowed: true,
      description: 'Attribute the saved file to this contact in the documents registry. ' +
                   'Contacts have no folder convention, so this is the ONLY way ' +
                   'a saved file is ever linked to one.' },
  ],
  exclusiveOneOf: [['path', 'human_link']],
  example: { url: '{{attachment_url}}', human_link: '{{case_folder_link}}', subfolder: 'Client Uploads', filename: ' {{contact_name}} - statement.pdf', case_id: '{{cases.case_id}}' }
};

// ── storage_ensure_case_folder ──────────────────────────────────────────────

fns.storage_ensure_case_folder = async (params, db) => {
  const caseService = require('../../services/caseService');   // deferred require (convention)
  const { case_id, force } = params;
  if (!case_id) throw new Error('storage_ensure_case_folder requires case_id');
  console.log(`[STORAGE_ENSURE_CASE_FOLDER] case ${case_id}${force === true ? ' (force)' : ''}`);
  const result = await caseService.ensureCaseDropboxFolder(db, case_id, { force: force === true });
  return { success: true, output: result };
};
fns.storage_ensure_case_folder.__meta = {
  category: 'storage',
  description: 'Ensure a case has a folder + a link saved on its entity_folders binding (the case\'s case_dropbox field / query_db\'s case_folder_link). Stage-aware: docket number present → Active-tree convention + staff subfolders; otherwise Potential-tree (+ Client Uploads). Idempotent — returns the existing link if already bound. Templates from app_settings storage_folders.',
  params: [
    { name: 'case_id', type: 'string', required: true, placeholderAllowed: true,
      description: 'The case to ensure a folder for.' },
    { name: 'force', type: 'boolean', required: false, default: false,
      description: 'Create even if the case is already bound to a folder (overwrites the saved link).' },
  ],
  example: { case_id: '{{cases.case_id}}' }
};

module.exports = fns;
