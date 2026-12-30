// lib/internal_functions/_documentRef.js
//
/**
 * A file named by its DOCUMENT NUMBER (documents.id) in an automation step —
 * the `document_id` param of storage_move, storage_rename, storage_delete,
 * storage_human_link, parse_pdf and query_ai (storage-seam D5c-2e-4).
 *
 * A helper, not a function file: the registry skips names that start with "_"
 * (index.js), so nothing here is callable from a step.
 *
 * WHY A NUMBER. On storage that hands out keys (services/gcsDocumentProvider.js)
 * a path names no one file — two files of one name may sit in one folder — and
 * there are no links, so the row is the only handle a step can hold. On
 * Dropbox the number is one more way to name a file that a path or a link
 * already names: it resolves to the row's external id and the function then
 * does what it does for a path.
 *
 * THE VALUE IS TEXT BEFORE IT IS A SQL PARAMETER. A step's params come from
 * JSON and from resolved placeholders: a number, or a string of digits. An
 * array, an object or a boolean is refused here, before any query (mysql2
 * writes an array parameter as a bare list). Nothing ('', null, undefined —
 * what a placeholder with no value resolves to) is "not given", and the caller
 * then says which source it needs.
 *
 * WHICH PROVIDER. The row's own (`documents.source`), as lib/documentAttachments
 * resolves a document: a firm that changed storage still has rows of the old
 * one, and each is read where it is.
 *
 * WHICH DOCUMENTS. Any live row of the firm. Unlike send_email's
 * attachment_documents (lib/documentAttachments.js: only a document a filing
 * step of the same run produced, because that one SENDS the file to an
 * address), these act where a path or a link already lets a step act on any
 * file of the firm's storage; the number adds no reach. No function opens
 * `document_id` to a clicker (__meta.ctaInputParams).
 *
 * Every refusal is an Error with a `code`:
 *   DOCUMENT_ID_INVALID       not a document number
 *   DOCUMENT_ID_CONFLICT      document_id together with a path or a link
 *   DOCUMENT_NOT_FOUND        no such row
 *   DOCUMENT_NOT_AVAILABLE    the row is not active, is waiting out a delete, or has no storage id
 *   DOCUMENT_STORAGE_UNKNOWN  the row's source names no registered provider
 *   STORAGE_NEEDS_DOCUMENT_ID a path or link on storage that addresses by number
 */

'use strict';

/** documents.id as a route reads it: digits, no sign, no leading zero, at most 15 (lib/shellLinks.js DOCUMENT_ID). A linear test. */
const DOC_ID = /^[1-9]\d{0,14}$/;

function fail(fn, code, message) {
  return Object.assign(new Error(`${fn}: ${message}`), { code });
}

const given = (v) => v !== undefined && v !== null && v !== '';

/**
 * `document_id` as given → its digits, or null when it was not given.
 * @throws DOCUMENT_ID_INVALID
 */
function idOf(fn, v) {
  if (!given(v)) return null;
  const raw = typeof v === 'number' ? (Number.isSafeInteger(v) ? String(v) : '') : typeof v === 'string' ? v.trim() : '';
  if (!DOC_ID.test(raw)) throw fail(fn, 'DOCUMENT_ID_INVALID', 'document_id must be a document number (a positive whole number)');
  return raw;
}

/**
 * One way to name the file per call: with a document number, none of `others`
 * ({ param name: value }) may be given too.
 * @throws DOCUMENT_ID_CONFLICT
 */
function alone(fn, others) {
  const also = Object.keys(others).filter((k) => given(others[k]));
  if (also.length) throw fail(fn, 'DOCUMENT_ID_CONFLICT', `give document_id or ${also.join(' / ')}, not both`);
}

/**
 * The row and its provider.
 * @param {object} db
 * @param {string} fn   the function's name, for the message
 * @param {string} id   idOf's answer
 * @param {object} [o]  { allowDeleted } — storage_delete finishes a delete it began
 * @returns {Promise<{id: number, row: object, key: string, source: string, provider: object, keyed: boolean}>}
 *          `keyed`: the row's storage keeps two files of one name and is not human-managed, so its name and folder are the row's
 */
const humanManaged = (provider) => !!(provider && provider.capabilities && provider.capabilities.humanManaged === true);

async function load(db, fn, id, { allowDeleted = false } = {}) {
  const documents = require('../../services/documentService');       // lazy require (convention)
  const sources = require('../../services/documentSourceService');   // lazy require (convention)
  const row = await documents.getById(db, Number(id));
  if (!row) throw fail(fn, 'DOCUMENT_NOT_FOUND', `document ${id} is not on record`);
  if (!(allowDeleted && row.status === 'deleted')) {
    if (row.status !== 'active') throw fail(fn, 'DOCUMENT_NOT_AVAILABLE', `document ${id} is ${row.status === 'deleted' ? 'deleted' : 'no longer in storage'}`);
    if (row.pending_delete_at != null) throw fail(fn, 'DOCUMENT_NOT_AVAILABLE', `document ${id} is being deleted`);
  }
  if (row.external_id == null || row.external_id === '') throw fail(fn, 'DOCUMENT_NOT_AVAILABLE', `document ${id} has no storage id`);
  let provider;
  try {
    provider = sources.get(row.source);
  } catch (err) {
    throw fail(fn, 'DOCUMENT_STORAGE_UNKNOWN', `document ${id} is in storage this app does not know (${row.source})`);
  }
  // The registry is the file's place only where it is the ONLY place: storage
  // that keeps two files of one name AND is not arranged by people. A provider
  // that says both is moved by its own call, as Dropbox is — documentService
  // .moveRow refuses a human-managed row, so it must never be reached there.
  const keyed = sources.duplicateNamesAllowed(row.source) === true && !humanManaged(provider);
  return { id: Number(row.id), row, key: String(row.external_id), source: row.source, provider, keyed };
}

/**
 * Does the firm's CONFIGURED storage address a file by number only? A question
 * that cannot be answered reads as "no" — the storage every caller was written
 * for — and the provider call that follows says what is wrong.
 */
function byNumberOnly() {
  try {
    const sources = require('../../services/documentSourceService');   // lazy require (convention)
    return sources.duplicateNamesAllowed() === true && !humanManaged(sources.get(sources.configured()));
  } catch {
    return false;
  }
}

/** A path or a link, on storage where neither names a file. */
function needsNumber(fn, what) {
  return fail(fn, 'STORAGE_NEEDS_DOCUMENT_ID',
    `${what} names no file on this firm's storage, which keeps each file under its document number — pass document_id (the number a filing step, storage_list or storage_import_url answers)`);
}

module.exports = { idOf, alone, load, byNumberOnly, needsNumber, fail, DOC_ID };
