// lib/documentAttachments.js
//
/**
 * Attach a filed document to an email by its NUMBER (documents.id), not by a
 * link. A filing step's `temp_link` dies after about four hours, and a run may
 * wait far longer before its email goes (a delay, the firm closed, the night).
 * send_email's `attachment_documents` names the document; the link is made
 * here, seconds before the mailer fetches it, so nothing stored can expire.
 *
 * WHICH documents: only those recorded in the output of this execution's own
 * successful filing steps (FILERS, and the app's file-a-submission route) —
 * never anything read from the run's variables. Variables also hold what an
 * outsider typed in a form, and a bare number from there would attach any file
 * the firm has. So there is no attaching by number outside a workflow run.
 *
 * Every refusal carries a code that means "no email left" (they are in
 * campaignService's DEFINITE_OWN_CODES): a held call that fails here may be
 * tried again, and is never recorded as "may have gone".
 *
 * lib/freshFileLinks.js (the repair for links already stored) reads the same
 * filing-step rule from here.
 */
'use strict';

const FILERS = new Set(['document_generate_from_template', 'render_submission_pdf']);
const FILE_ROUTE = /^\/api\/forms\/submissions\/\d+\/pdf\/file$/;
/** documents.id is a bigint unsigned: digits, no sign, no leading zero. A linear test. */
const DOC_ID = /^[1-9]\d{0,19}$/;
const MAX_DOCUMENTS = 20;

const parseJson = (v) => { if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return null; } };

const refuse = (code, message) => Object.assign(new Error(`send_email: ${message}`), { code });

/** Did this step file a document through one of the app's own filers? */
function isFiler(type, config) {
  if (type === 'internal_function') return FILERS.has(config && config.function_name);
  if (type !== 'webhook') return false;
  try {
    const { cfg, publicUrl } = require('./firmConfig');   // lazy require (convention)
    const url = new URL(config.url);
    return FILE_ROUTE.test(url.pathname) && [cfg('app_url'), publicUrl()].filter(Boolean).some((u) => new URL(u).origin === url.origin);
  } catch { return false; }
}

/** The file a filing step reported: at the top of its output (the route) or one level down (a function). */
function filedIn(output) {
  const out = parseJson(output);
  if (!out || typeof out !== 'object') return null;
  const file = out.temp_link !== undefined || out.document_id !== undefined ? out : out.output;
  return file && typeof file === 'object' ? file : null;
}

/**
 * attachment_documents as given → [{ id: '<digits>', name: string|null }].
 * Accepts a number, "12", "12,13", [12, "13"], [{ id, name }], or any of those
 * as JSON text. Absent (undefined, null, '', []) → []. So the bare form
 * "{{pdf.document_id}}" cannot tell "no number" from "not asked" — it resolves
 * to '' — and a step that must not go out without its file uses the entry
 * form, [{ "id": "{{pdf.document_id}}" }], as the editor and the manual show. An entry that is not a
 * document number is refused: an empty one is what a filing step leaves when
 * it stored the file and could not register it, and that email must not go
 * out without its attachment — unless the entry says `"optional": true`, which
 * leaves out an entry with NO number and nothing else: a number that is given
 * and cannot be attached still fails the email.
 */
function parse(spec) {
  if (spec == null) return [];
  let v = spec;
  if (typeof v === 'string') {
    const s = v.trim();
    if (s === '') return [];
    if (s[0] === '[' || s[0] === '{') {
      v = parseJson(s);
      if (v == null) throw refuse('attachment_document_refused', 'attachment_documents is not valid JSON');
    } else v = s.split(',');
  }
  const list = Array.isArray(v) ? v : [v];
  if (list.length > MAX_DOCUMENTS) throw refuse('attachment_document_refused', `attachment_documents names ${list.length} documents; the most is ${MAX_DOCUMENTS}`);
  const out = [];
  list.forEach((item, i) => {
    const entry = item && typeof item === 'object' && !Array.isArray(item) ? item : { id: item };
    const raw = typeof entry.id === 'number' ? (Number.isSafeInteger(entry.id) ? String(entry.id) : '') : (typeof entry.id === 'string' ? entry.id.trim() : '');
    if (raw === '' || raw === 'null' || raw === 'undefined') {
      // "optional": the author said the email matters more than this file (a staff notice whose PDF step may fail).
      if (entry.optional === true || entry.optional === 'true' || entry.optional === 1 || entry.optional === '1') return;
      throw refuse('attachment_document_refused', `attachment_documents entry ${i + 1} has no document number — the step that filed it stored no document record (see its warnings), so there is nothing to attach`);
    }
    if (!DOC_ID.test(raw)) throw refuse('attachment_document_refused', `attachment_documents entry ${i + 1} is not a document number`);
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : null;
    out.push({ id: raw, name });
  });
  return out;
}

/**
 * The run is named by `_execution_id`, which only the workflow engine may set:
 * lib/job_executor.js and lib/actionDispatchers.js remove the key from every
 * call that did not come from the engine or from a call the engine's own step
 * had stored, so a sequence, trigger, hook, scheduled job or step test cannot
 * name a run.
 */
function needRun(executionId) {
  const plain = typeof executionId === 'number' ? Number.isSafeInteger(executionId) : typeof executionId === 'string';   // an array of one number also prints as digits
  if (!plain || !DOC_ID.test(String(executionId))) {
    throw refuse('attachment_document_refused', 'attachment_documents works only inside a workflow run: a document is attached by number only when a filing step of the same run produced it');
  }
}

/** document number → what this execution's filing steps recorded about it. */
async function filedBy(db, executionId) {
  const [rows] = await db.query(
    `SELECT h.output_data, h.resolved_config, s.type
       FROM workflow_execution_steps h
       JOIN workflow_steps s ON s.id = h.step_id
      WHERE h.workflow_execution_id = ? AND h.status = 'success'
        AND h.output_data LIKE '%document_id%'
      ORDER BY h.id`,
    [executionId]);
  const files = new Map();
  for (const row of rows) {
    if (!isFiler(row.type, parseJson(row.resolved_config))) continue;
    const file = filedIn(row.output_data);
    if (!file || file.document_id == null) continue;
    const id = String(file.document_id);
    if (DOC_ID.test(id)) files.set(id, file);
  }
  return files;
}

/**
 * @param {*} spec  send_email's attachment_documents, as resolved
 * @returns {Promise<Array<{url, name}>>}  ordinary URL attachments, links made now
 * @throws a coded refusal (see the header); nothing is returned partially
 */
async function resolve(db, executionId, spec) {
  const wanted = parse(spec);
  if (!wanted.length) return [];
  needRun(executionId);
  const files = await filedBy(db, executionId);
  const sources = require('../services/documentSourceService');   // lazy require (convention)
  const out = [];
  for (const w of wanted) {
    const file = files.get(w.id);
    if (!file) throw refuse('attachment_document_refused', `document ${w.id} was not filed by a step of this run, so it cannot be attached`);
    const [[doc]] = await db.query('SELECT source, external_id, name, status FROM documents WHERE id = ?', [w.id]);
    if (!doc) throw refuse('attachment_document_unavailable', `document ${w.id} is no longer on record, so it cannot be attached`);
    // Staff deleted it in the app (the bytes may still be in storage for a while): it is not sent.
    if (doc.status === 'deleted') throw refuse('attachment_document_unavailable', `document ${w.id} was deleted, so it cannot be attached`);
    const name = w.name || file.file_name || doc.name || 'attachment';
    let url;
    try {
      const opts = file.credential_id != null ? { credentialId: file.credential_id } : {};
      ({ url } = await sources.get(doc.source).tempViewUrl(db, doc.external_id, opts));
    } catch (err) {
      throw refuse('attachment_document_unavailable', `the attachment "${name}" (document ${w.id}) could not be fetched: ${err.message}`);
    }
    if (typeof url !== 'string' || !/^https:\/\//i.test(url)) {
      throw refuse('attachment_document_unavailable', `the attachment "${name}" (document ${w.id}) could not be fetched: the storage gave no link`);
    }
    out.push({ url, name });
  }
  return out;
}

/** attachment_urls (string | object | array | nothing) plus resolved documents, as one list; untouched when there are no documents. */
function merge(urls, documents, names) {
  if (!documents.length) return urls;
  let list;
  if (urls == null || urls === '') list = [];
  else if (Array.isArray(urls)) list = urls;
  else if (typeof urls === 'string') {
    // The comma form takes its names from attachment_names, by position; a list does not, so pair them here.
    const given = (Array.isArray(names) ? names : typeof names === 'string' ? names.split(',') : []).map((n) => String(n == null ? '' : n).trim());
    list = urls.split(',').map((u) => u.trim()).filter(Boolean).map((url, i) => (given[i] ? { url, name: given[i] } : url));
  } else list = [urls];
  return [...list, ...documents];
}

module.exports = { parse, resolve, merge, needRun, isFiler, filedIn, FILERS, FILE_ROUTE, MAX_DOCUMENTS };
