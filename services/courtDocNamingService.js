// services/courtDocNamingService.js
//
/**
 * Court documents — one AI read of a PDF that has no court filing stamp
 * (court-docs S3b; prompt lib/aiPrompts/courtDocName.js, key court_doc_name).
 *
 * The filing sweep (services/courtDocFilingService.js) calls this ONLY when
 * app_settings court_docs_ai_naming is exactly '1', for a file whose identity
 * the court's stamp did not give (a state-court paper, a scan) and for the
 * creditor's name on a stamped proof of claim.
 *
 * WHAT THE ANSWER MAY CARRY: kind, court, case number, date, description,
 * creditor, parties, confidence — and nothing else. A docket number, document
 * number or claim number is never asked for and never read: any other field in
 * the model's answer is dropped here, so no caller can build a federal file
 * name from it.
 *
 * The answer is validated strictly — types, the two enums, a real YYYY-MM-DD
 * date, lengths, single-line strings. ANYTHING off is no answer at all
 * ({ ok:false, error:'invalid_answer' }), never a partly-trusted one.
 *
 * The document goes to the model as its extracted text (the first 9,000
 * characters). A scan has almost no text layer (< 300 non-space characters):
 * the PDF itself is attached then, when it is at most 15 MB and its page count
 * is known and at most 30. A scan of more than 30 pages is not read at all —
 * no call is made.
 *
 * The call logs no content (logContent:false): the documents are client
 * papers. Nothing here writes to the database beyond aiService's own ai_calls
 * row. This function does not throw for a model failure; it returns it.
 *
 * `deps` (tests): { ai } — { call(db, opts) }, defaults to services/aiService,
 * required lazily (convention).
 */

'use strict';

const PROMPT_KEY = 'court_doc_name';
const CONSUMER_REF = 'court_docs';
const TEXT_MAX = 9000;
const THIN_TEXT = 300;                       // fewer non-space characters than this is a scan
const ATTACH_MAX_BYTES = 15 * 1024 * 1024;
const ATTACH_MAX_PAGES = 30;                 // a longer scan is not sent: every page is billed
const TIMEOUT_MS = 60000;

const KINDS = Object.freeze(['federal', 'state', 'state_appeals', 'not_court', 'unknown']);
const CONFIDENCES = Object.freeze(['high', 'low']);
// field → the longest value accepted
const TEXT_FIELDS = Object.freeze({ court: 120, case_number: 40, description: 160, creditor: 80, parties: 200 });

function isIsoDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return false;
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return y >= 1900 && y <= 2100 && dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/**
 * The model's JSON as the answer callers may use, or null when anything about
 * it is off. Strings are trimmed; '' is null. Fields outside the eight are
 * dropped, never read.
 */
function validateAnswer(json) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return null;
  if (typeof json.kind !== 'string' || !KINDS.includes(json.kind)) return null;
  if (typeof json.confidence !== 'string' || !CONFIDENCES.includes(json.confidence)) return null;
  const text = {};
  for (const [field, max] of Object.entries(TEXT_FIELDS)) {
    const v = json[field];
    if (v == null) { text[field] = null; continue; }
    if (typeof v !== 'string') return null;
    const t = v.trim();
    if (t.length > max || /[\u0000-\u001F\u007F]/.test(t)) return null;   // one line, no control characters
    text[field] = t || null;
  }
  let date = null;
  if (json.date != null) {
    if (typeof json.date !== 'string' || !isIsoDate(json.date)) return null;
    date = json.date;
  }
  return {
    kind: json.kind,
    court: text.court,
    caseNumber: text.case_number,
    date,
    description: text.description,
    creditor: text.creditor,
    parties: text.parties,
    confidence: json.confidence,
  };
}

/** How many non-space characters the text layer holds. */
function inkOf(text) {
  return String(text == null ? '' : text).replace(/\s/g, '').length;
}

/**
 * One read of one document.
 *
 * @param {object} db
 * @param {object} o     { text, buffer, totalPages }
 * @param {object} [deps] { ai }
 * @returns {Promise<object>}
 *   { ok:true, answer:{ kind, court, caseNumber, date, description, creditor,
 *     parties, confidence }, attached, callId }
 *   { ok:false, error }   'nothing_to_read' (no text and no PDF small enough,
 *                         or a scan of more than 30 pages — no call is made), 'invalid_answer', or the call's own
 *                         error ('timeout', 'error', …)
 */
async function nameFromText(db, { text, buffer, totalPages } = {}, deps = {}) {
  const ai = deps.ai || require('./aiService');   // lazy require (convention)
  const body = String(text == null ? '' : text).slice(0, TEXT_MAX);
  const thin = inkOf(body) < THIN_TEXT;
  const nPages = Number.isInteger(Number(totalPages)) && Number(totalPages) > 0 ? Number(totalPages) : null;
  if (thin && nPages != null && nPages > ATTACH_MAX_PAGES) return { ok: false, error: 'nothing_to_read' };
  const canAttach = Buffer.isBuffer(buffer) && buffer.length > 0 && buffer.length <= ATTACH_MAX_BYTES && nPages != null;
  const attached = thin && canAttach;
  if (thin && !attached && inkOf(body) === 0) return { ok: false, error: 'nothing_to_read' };

  const pages = nPages != null ? ` (${nPages} pages)` : '';
  const userInput = attached
    ? `The document is the attached PDF${pages}. Its text layer, which may be empty or partial:\n${body}`
    : `The document's text${pages}:\n${body}`;

  let res;
  try {
    res = await ai.call(db, {
      promptKey: PROMPT_KEY,
      userInput,
      ...(attached ? { attachments: [{ type: 'document', media_type: 'application/pdf', data_base64: buffer.toString('base64') }] } : {}),
      outputType: 'json',
      timeout_ms: TIMEOUT_MS,
      logContent: false,
      consumerRef: CONSUMER_REF,
    });
  } catch (e) {
    return { ok: false, error: 'error' };
  }
  if (!res || res.ok !== true) return { ok: false, error: String((res && res.error) || 'error').slice(0, 60) };
  const answer = validateAnswer(res.json);
  if (!answer) return { ok: false, error: 'invalid_answer', callId: res.callId == null ? null : res.callId };
  return { ok: true, answer, attached, callId: res.callId == null ? null : res.callId };
}

module.exports = {
  nameFromText, validateAnswer,
  PROMPT_KEY, CONSUMER_REF, TEXT_MAX, THIN_TEXT, ATTACH_MAX_BYTES, ATTACH_MAX_PAGES, KINDS, CONFIDENCES,
};
