// services/emailAttachmentFilingService.js
//
/**
 * EMAIL ATTACHMENTS → DROPBOX — file a stored email's attachments where they
 * belong, once, and say where they went.
 *
 * Backs the `email_attachments_file` and `email_attachments_refile` internal
 * functions (lib/internal_functions/emailAttachments.js). First caller: the
 * docs@4lsg.com rule's workflow. Design: ref/EMAIL_ATTACHMENTS_DESIGN.md.
 *
 *   fileMessageAttachments(db, opts)    match → fetch → place → register → notice
 *   refileMessageAttachments(db, opts)  move a message's filed parts to a case
 *
 * ── PIPELINE (fileMessageAttachments) ───────────────────────────────────────
 *   1. resolve the stored message   mailAttachmentService.resolveMessage — the
 *                                   YC mailbox store, so any IMAP provider
 *   2. choose the destination       target 'auto' = emailCaseMatchService;
 *                                   'case' / 'contact' / 'unsorted' = caller's
 *   3. per fileable part            CLAIM (mail_attachment_filings) → fetch the
 *                                   bytes over IMAP → filePlacementService
 *                                   .placeAndRegister (the client-upload
 *                                   ladder + documents registry) → COMPLETE
 *   4. one Dropbox folder link (each file's own link = that link opened on
 *      it), the case's Docs Needed list when it has one, the notice
 *      (emailAttachmentNotice), and — when no case was chosen but candidates
 *      exist — ready request_decision options so a workflow can ask staff
 *      which case.
 *   5. the case-log row             services/docsIntakeLog — the `docs` row every
 *                                   docs door writes (docReq, portal, this
 *                                   service for the docs@ rule and for Comms):
 *                                   action 'email_filed' for what THIS run filed,
 *                                   'email_refiled' when a refile moves files in
 *   digestKey: the email also joins its sender's BURST (a row in
 *      mail_attachment_notices before step 3, its result after step 4) and
 *      the workflow sends the burst's one notice later —
 *      emailAttachmentDigestService, design §8.
 *
 * ── WHERE FILES LAND (ladder: filePlacementService) ─────────────────────────
 *   case chosen        <case folder>/<subfolder>, default
 *                      "Client Uploads/Emailed {yymmdd}" (one folder per day —
 *                      ruling Q3, 2026-11-06). A case without a working folder
 *                      gets the ladder's rungs 2/3 (auto-create + task, or the
 *                      bin's "{case_id} - {name}" folder) — NO per-file move
 *                      task: the notice already says it, and a 14-file email
 *                      must not raise 14 tasks.
 *   no case            the unsorted client-uploads bin
 *                      (app_settings dropbox_unsorted_uploads_path), in
 *                      "Emailed {yymmdd} - {sender}" — registered to the
 *                      sender's contact when there is one.
 *   {yymmdd} is the message's date, firm-local (FIRM_TIMEZONE).
 *
 * ── IDEMPOTENCY: THE CLAIM ──────────────────────────────────────────────────
 * UNIQUE(mail_message_id, part) in mail_attachment_filings. INSERT IGNORE a
 * 'filing' row before the fetch; mark it 'filed' after the upload; DELETE it
 * on failure so a retry can try again. A part already 'filed' is reported, not
 * re-filed — a retried step, a duplicate job, a second rule all converge on
 * one copy. A 'filing' claim older than STALE_CLAIM_MIN (a crash mid-upload)
 * is re-claimed by the next run. The window between a successful upload and
 * the COMPLETE write is the only place a crash can still leave a second copy
 * ("x (1).pdf") — never a lost one.
 *
 * ── FAILURE POSTURE ─────────────────────────────────────────────────────────
 * Throws only when there is nothing to report on: the reference is bad
 * (BAD_REF), the message is not stored (MESSAGE_NOT_STORED — an Apps Script
 * envelope that beat the worker; the step's error_policy retries), or the
 * explicit target does not exist (CASE_NOT_FOUND / CONTACT_NOT_FOUND).
 * Per-file failures (mail server unreachable, the message deleted, Dropbox
 * down) are RESULTS — listed in the notice so a person finishes the job; a
 * re-run later files only what is still missing. Each fetch gets one retry.
 *
 * ── STORAGE THAT HANDS OUT KEYS (storage-seam D5c-2e-2) ─────────────────────
 * Where the firm's provider keeps a file under a key and its name and folder
 * only in the `documents` row (services/gcsDocumentProvider.js), the same
 * pipeline runs with four differences: the id stamped on a filed row is that
 * key (the column keeps its name, dropbox_id); a refile reads the file from
 * its row and the registry gives the name (_keyedMove); no folder link is
 * asked for — the result says `folder_in_app`, with the case's Documents tab
 * as `documents_link` and each file linked by its document id; and the case
 * folder's folders are read from the registry and the firm's template
 * (registryCaseFolders), since such storage lists nothing. On Dropbox nothing
 * here changes.
 */

'use strict';

const { DateTime } = require('luxon');

const attachments = require('./mailbox/mailAttachmentService');
const caseMatch = require('./emailCaseMatchService');
const notice = require('./emailAttachmentNotice');

const { firmTz } = require('../lib/firmTime');

const DEFAULT_CASE_SUBFOLDER = 'Client Uploads/Emailed {yymmdd}';
const DEFAULT_UNSORTED_SUBFOLDER = 'Emailed {yymmdd} - {sender}';

/** A 'filing' claim older than this is a crashed run — the next run takes it over. */
const STALE_CLAIM_MIN = 15;

/** documents envelope source + tasks.task_source for everything filed here. */
const SOURCE = 'email_attachment';
const LOG_TAG = '[EMAIL ATTACH]';
const ARTIFACT_LABEL = 'emailed document';
const BIN_LABEL = 'unsorted client-uploads folder';

const TARGETS = Object.freeze(['auto', 'case', 'contact', 'unsorted']);

/** Longest filed filename (Dropbox allows 255; the ladder may add a prefix). */
const MAX_FILENAME = 150;

/** One fetch retry after this pause (a socket blip, a throttled IMAP login). */
const FETCH_RETRY_MS = 2000;

// eslint-disable-next-line no-control-regex
const ILLEGAL_IN_NAME = /[/\\:*?"<>|\u0000-\u001f]/g;

function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

// Lazy requires (convention: services reached from internal_functions load
// their heavy dependencies inside the call).
const placement = () => require('./filePlacementService');
const storage = () => { const s = require('./documentSourceService'); return s.get(s.configured()); };   // D3e: the configured provider (app_settings storage_provider)
const docIngest = () => require('./documentIngestService');
const uploadTarget = () => require('./uploadTargetService');
const digest = () => require('./emailAttachmentDigestService');
const docsLog = () => require('./docsIntakeLog');
const sources = () => require('./documentSourceService');
const documents = () => require('./documentService');
const entityFolders = () => require('./entityFolderService');

/** The `source` this service writes on its case-log rows (docsIntakeLog): automation unless a caller says otherwise. */
const LOG_SOURCES = Object.freeze(['email', 'comms']);
function logSourceOf(v) {
  return LOG_SOURCES.includes(v) ? v : 'email';
}

function appUrl() {
  return (require('../lib/firmConfig').cfg('app_url') || require('../lib/tenantDefaults').implicitOrThrow('https://app.4lsg.com', 'app_url')).replace(/\/+$/, '');
}

// ─────────────────────────────────────────────────────────────────────────────
// Names
// ─────────────────────────────────────────────────────────────────────────────

/** One generated path segment: illegal characters out, no trailing '.'/' ' (Windows sync). */
function cleanSegment(s, max = 100) {
  const out = String(s == null ? '' : s)
    .replace(ILLEGAL_IN_NAME, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
    .replace(/[. ]+$/, '');
  return out === '.' || out === '..' ? '' : out;
}

/**
 * A folder a PERSON picked inside the case folder (Comms, design §9) — taken
 * EXACTLY: the firm's folder names carry leading spaces on purpose (they set
 * the sort order: " 012 - Supplemental Responses", " Client Uploads"), so
 * nothing is trimmed or collapsed the way renderFolder cleans a template —
 * a cleaned name would create a second folder beside the real one. Instead
 * anything that could leave the case folder or that Dropbox / Windows sync
 * mangles is REFUSED: '.' / '..', backslash, : * ? " < > |, control
 * characters, a blank segment, a segment ending in a dot or a space, more
 * than FOLDER_MAX_DEPTH segments or FOLDER_SEG_MAX characters in one. Empty
 * segments from doubled / leading / trailing slashes are dropped.
 * @returns {string} 'A/ B/C' — THROWS codedError BAD_FOLDER
 */
const FOLDER_MAX_DEPTH = 6;
const FOLDER_SEG_MAX = 120;
function exactFolder(raw) {
  if (typeof raw !== 'string') throw codedError('BAD_FOLDER', 'folder must be text');
  if (raw.length > 400) throw codedError('BAD_FOLDER', 'folder is too long');
  const segs = raw.split('/').filter(seg => seg !== '');
  if (!segs.length) throw codedError('BAD_FOLDER', 'folder is empty');
  if (segs.length > FOLDER_MAX_DEPTH) throw codedError('BAD_FOLDER', `folder: at most ${FOLDER_MAX_DEPTH} levels`);
  for (const seg of segs) {
    const t = seg.trim();
    if (!t) throw codedError('BAD_FOLDER', 'folder: a folder name cannot be blank');
    if (t === '.' || t === '..') throw codedError('BAD_FOLDER', 'folder: "." and ".." are not folder names');
    if (/[\\:*?"<>|\u0000-\u001f\u007f]/.test(seg)) throw codedError('BAD_FOLDER', 'folder: a name cannot hold \\ : * ? " < > | or control characters');
    if (/[. ]$/.test(seg)) throw codedError('BAD_FOLDER', 'folder: a name cannot end in a dot or a space');
    if (seg.length > FOLDER_SEG_MAX) throw codedError('BAD_FOLDER', `folder: a name is longer than ${FOLDER_SEG_MAX} characters`);
  }
  return segs.join('/');
}

/**
 * ALIGN A TEMPLATE FOLDER WITH THE CASE FOLDER'S OWN NAMES (S3c, Fred
 * 2026-11-10: "don't hardcode that, it's firm specific"). A firm sorts its
 * folders with leading spaces (" Client Uploads"), so the default template's
 * "Client Uploads" made a SECOND folder beside the real one in cases that
 * have it. Each segment of the rendered template is matched against the
 * folders already there, level by level: an exact name wins, else one equal
 * to it with the edges trimmed and letter case ignored (the first such, in
 * Dropbox's order); a segment with no match — and everything under it — is
 * kept as written (created). No firm's names are coded here.
 * Best effort: a case with no folder link, or any Dropbox failure, leaves the
 * folder as rendered (the placement ladder then does what it always did).
 * Not for a person's exact pick (exactFolder): that one is already a name.
 * @returns {Promise<string>}
 */
async function alignCaseFolder(db, caseId, rel) {
  if (!caseId || !rel) return rel;
  try {
    const bound = await require('./entityFolderService').caseFolderLink(db, caseId);   // deferred (convention); D3b-1: the binding, then the legacy column
    const link = bound.link || '';
    if (!link) {
      // Storage without human links (D5c-2e-2): the binding is the folder's path
      // and no provider lists it. The names compared are the registry's and the
      // firm's template subfolders — the set the folder picker shows.
      if (!bound.bound || !bound.path) return rel;
      return alignWith(rel, (await registryCaseFolders(db, caseId, bound.path)).folders);
    }
    const ctx = await storage().context(db);
    let parent = await storage().resolveHumanLink(db, link, { expectFolder: true }, ctx);
    const segs = rel.split('/');
    const out = [];
    for (let i = 0; i < segs.length; i++) {
      const listing = await storage().list(db, { path: parent }, { max: 2000 }, ctx);
      const names = (listing.entries || []).filter(e => e && e['.tag'] === 'folder').map(e => String(e.name || ''));
      const want = segs[i].trim().toLowerCase();
      const hit = names.includes(segs[i]) ? segs[i] : names.find(n => n.trim().toLowerCase() === want);
      if (!hit) return [...out, ...segs.slice(i)].join('/');
      out.push(hit);
      parent = storage().joinPath(parent, hit);
    }
    return out.join('/');
  } catch (err) {
    console.warn(`${LOG_TAG} case ${caseId}: folder names not compared (${err && err.message}) — filing to "${rel}" as written`);
    return rel;
  }
}

// One level at a time, as alignCaseFolder compares a Dropbox listing: an exact
// name wins, else the first equal to it with the edges trimmed and letter case
// ignored; a segment with no match, and everything under it, is kept as
// written. `known` holds folders relative to the case folder ('A/b'). A parent
// is compared in lower case: the registry spells each folder from its own rows.
function alignWith(rel, known) {
  const segs = rel.split('/');
  const out = [];
  for (let i = 0; i < segs.length; i++) {
    const under = out.join('/').toLowerCase();
    const names = [];
    for (const k of known) {
      const cut = k.lastIndexOf('/');
      if ((cut < 0 ? '' : k.slice(0, cut)).toLowerCase() === under) names.push(k.slice(cut + 1));
    }
    const want = segs[i].trim().toLowerCase();
    const hit = names.includes(segs[i]) ? segs[i] : names.find(n => n.trim().toLowerCase() === want);
    if (!hit) return [...out, ...segs.slice(i)].join('/');
    out.push(hit);
  }
  return out.join('/');
}

// Entries read for one case folder's registry listing (files too: a folder is
// derived from the rows under it).
const REGISTRY_LIST_MAX = 4000;

// The subfolder names the firm's folder template gives THIS case
// (app_settings storage_folders, its `case` block; the code default per
// tenant) — what caseService.ensureCaseDropboxFolder hands the provider when
// it makes the folder: the same stage rule, the same placeholder values, the
// same per-segment trim. Read-only. On storage whose folders are a projection
// nothing records these until a file is filed into one, so the registry alone
// would never offer them. A template naming {{contact_folder}} is left out
// (that value is made by a write). Best effort: [] when it cannot be read.
async function templateSubfolders(db, caseId) {
  try {
    const caseService = require('./caseService');   // deferred require (convention)
    const [[c]] = await db.query(
      'SELECT case_id, case_type, case_subtype, case_number, case_number_full FROM cases WHERE case_id = ? LIMIT 1', [String(caseId)]);
    if (!c) return [];
    const [[contact]] = await db.query(
      `SELECT c.contact_name, c.contact_lfm_name
         FROM case_relate cr
         JOIN contacts c ON c.contact_id = cr.case_relate_client_id
        WHERE cr.case_relate_case_id = ?
        ORDER BY (cr.case_relate_type = 'Primary') DESC, cr.case_relate_client_id ASC
        LIMIT 1`, [String(caseId)]);
    const shortNum = c.case_number || '';
    const fullNum = c.case_number_full || '';
    const stage = (shortNum || fullNum) ? 'active' : 'potential';
    const values = {
      case_id: c.case_id,
      case_type: c.case_type || 'Other',
      case_subtype: c.case_subtype || '',
      case_number: shortNum,
      case_number_full: fullNum,
      number: fullNum || shortNum || c.case_id,
      case_type_full: caseService.caseTypeFull(c.case_type, c.case_subtype),
      lfm_name: (contact && contact.contact_lfm_name) || 'Unknown',
      contact_name: (contact && contact.contact_name) || 'Unknown',
      date: DateTime.now().setZone(firmTz()).toFormat('yyyy-LL-dd'),
    };
    const stageMap = (await caseService._loadCaseFolderTemplates(db))[stage] || {};
    const templates = Array.isArray(stageMap.subfolders)
      ? stageMap.subfolders
      : require('../lib/storageDefaults').storageDefault('dropbox_case_folder_templates')[stage].subfolders;   // per tenant, at the point of use
    const out = [];
    for (const t of templates) {
      if (typeof t !== 'string' || /\{\{contact_folder\}\}/.test(t)) continue;
      const name = t.replace(/\{\{(\w+)\}\}/g, (m, k) => (k in values ? values[k] : m))
        .split('/').map(seg => seg.replace(/[. ]+$/, '')).filter(seg => seg !== '').join('/');
      if (name && !out.includes(name)) out.push(name);
    }
    return out;
  } catch (err) {
    console.warn(`${LOG_TAG} case ${caseId}: the folder template's subfolders were not read (${err && err.message})`);
    return [];
  }
}

// THE CASE FOLDER'S FOLDERS ON STORAGE THAT CANNOT LIST (D5c-2e-2). The
// provider holds keys and knows no folder, so the answer is the registry's
// (documentService.listFolder: every folder a live row of the configured
// source passes through under `root`, the case's bound path) UNION the firm's
// template subfolders for the case, with each one's parents. Relative to the
// case folder, the registry's spelling first; one folder per lower-case path,
// as the registry counts them. Used by alignCaseFolder and by the Comms folder
// picker (emailAttachmentCommsService.caseFolders).
// THROWS what listFolder throws — each caller decides what a failed read means.
async function registryCaseFolders(db, caseId, root) {
  const base = String(root).replace(/\/+$/, '');
  const listing = await documents().listFolder(db, sources().configured(), base, { recursive: true, limit: REGISTRY_LIST_MAX });
  const baseLower = base.toLowerCase();
  const seen = new Set();
  const folders = [];
  const add = (rel) => {
    if (!rel || seen.has(rel.toLowerCase())) return;
    seen.add(rel.toLowerCase());
    folders.push(rel);
  };
  for (const e of listing.entries || []) {
    if (!e || e['.tag'] !== 'folder') continue;
    const lower = String(e.path_lower || '');
    if (!lower.startsWith(`${baseLower}/`)) continue;
    const disp = String(e.path_display || '');
    add(disp.length === lower.length ? disp.slice(baseLower.length + 1) : lower.slice(baseLower.length + 1));
  }
  for (const t of await templateSubfolders(db, caseId)) {
    const segs = t.split('/');
    for (let i = 1; i <= segs.length; i++) add(segs.slice(0, i).join('/'));
  }
  return { folders, truncated: !!listing.truncated };
}

/**
 * Fill a folder template. Tokens: {yymmdd} {yyyy-mm-dd} {sender}. A template
 * may hold '/' (nested folders); every segment is cleaned on its own and empty
 * ones dropped, so no value can climb out of the folder it was meant for.
 */
function renderFolder(template, { date, sender }) {
  const d = (date instanceof Date && !isNaN(date.getTime()))
    ? DateTime.fromJSDate(date, { zone: 'utc' }).setZone(firmTz())
    : DateTime.now().setZone(firmTz());
  const vals = {
    yymmdd: d.toFormat('yyMMdd'),
    'yyyy-mm-dd': d.toFormat('yyyy-MM-dd'),
    sender: cleanSegment(sender, 60) || 'unknown sender',
  };
  return String(template || '')
    .split('/')
    .map(seg => cleanSegment(seg.replace(/\{(yymmdd|yyyy-mm-dd|sender)\}/g, (_, k) => vals[k])))
    .filter(Boolean)
    .join('/');
}

/** The filed name: cleaned, length-capped with its extension kept. */
function safeFileName(name, ext) {
  let n = String(name == null ? '' : name).replace(ILLEGAL_IN_NAME, '-').replace(/\s+/g, ' ').trim();
  if (!n) n = 'attachment';
  const dot = ext ? `.${ext}` : '';
  if (n.length > MAX_FILENAME) {
    const base = dot && n.toLowerCase().endsWith(dot) ? n.slice(0, -dot.length) : n;
    n = base.slice(0, MAX_FILENAME - dot.length).trim() + dot;
  }
  return n.replace(/^[. ]+/, '') || `attachment${dot}`;
}

function senderAddress(fromAddr) {
  return require('./mailbox/mailReadService').senderOf(fromAddr);   // lazy (convention)
}

function displayName(fromAddr) {
  const m = /^\s*"?([^"<]*?)"?\s*</.exec(String(fromAddr || ''));
  return m && m[1].trim() ? m[1].trim() : null;
}

function parentOf(path) {
  const p = String(path || '');
  const i = p.lastIndexOf('/');
  return i > 0 ? p.slice(0, i) : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// The claim (mail_attachment_filings)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Take the (message, part) claim.
 * @returns {Promise<{claimed:true, id:number} | {claimed:false, row:object}>}
 */
async function claim(db, mailMessageId, part, filename) {
  const [ins] = await db.query(
    `INSERT IGNORE INTO mail_attachment_filings (mail_message_id, part, filename, status, claimed_at)
     VALUES (?, ?, ?, 'filing', UTC_TIMESTAMP())`,
    [mailMessageId, String(part), String(filename || '').slice(0, 255)]
  );
  if (ins.affectedRows === 1) return { claimed: true, id: Number(ins.insertId) };
  const [[row]] = await db.query(
    'SELECT * FROM mail_attachment_filings WHERE mail_message_id = ? AND part = ? LIMIT 1',
    [mailMessageId, String(part)]
  );
  if (!row) {
    // Released between our INSERT and SELECT — a concurrent run failed. Ours
    // to try once more.
    return claim(db, mailMessageId, part, filename);
  }
  if (row.status === 'filing') {
    const [up] = await db.query(
      `UPDATE mail_attachment_filings SET claimed_at = UTC_TIMESTAMP()
        WHERE id = ? AND status = 'filing' AND claimed_at < UTC_TIMESTAMP() - INTERVAL ? MINUTE`,
      [row.id, STALE_CLAIM_MIN]
    );
    if (up.affectedRows === 1) return { claimed: true, id: Number(row.id) };
  }
  return { claimed: false, row };
}

async function complete(db, id, f) {
  await db.query(
    `UPDATE mail_attachment_filings
        SET status = 'filed', size = ?, link_type = ?, link_id = ?, placement = ?, match_method = ?,
            dropbox_path = ?, dropbox_id = ?, document_id = ?, filed_by = ?, filed_at = UTC_TIMESTAMP()
      WHERE id = ? AND status = 'filing'`,
    [f.size, f.link_type, f.link_id, f.placement, f.match_method,
      f.dropbox_path, f.dropbox_id, f.document_id, f.filed_by, id]
  );
}

async function release(db, id) {
  try {
    await db.query("DELETE FROM mail_attachment_filings WHERE id = ? AND status = 'filing'", [id]);
  } catch (err) {
    // The claim then goes stale and the next run re-claims it.
    console.warn(`${LOG_TAG} could not release claim ${id}: ${err.message}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Destination
// ─────────────────────────────────────────────────────────────────────────────

async function _caseRow(db, caseId) {
  const [[row]] = await db.query(
    `SELECT case_id, case_number, case_number_full, case_type, case_stage, case_status, pipeline_phase
       FROM cases WHERE case_id = ? LIMIT 1`, [String(caseId)]
  );
  return row || null;
}

async function _contactRow(db, contactId) {
  const [[row]] = await db.query(
    'SELECT contact_id, contact_name, contact_lfm_name FROM contacts WHERE contact_id = ? LIMIT 1',
    [Number(contactId)]
  );
  return row ? { contact_id: Number(row.contact_id), name: row.contact_name || null, lfm_name: row.contact_lfm_name || null } : null;
}

/**
 * Where this message's files go.
 * @returns {Promise<{match, linkType, linkId, caseId, contact}>}
 */
async function _destination(db, { target, caseId, contactId, msg, fromEmail, text, reason }) {
  // The matcher always runs: its contact names the unsorted folder, and its
  // candidates go in the notice, whatever the caller decided.
  const match = await caseMatch.matchCase(db, { fromEmail, subject: msg.subject, text });

  if (target === 'case') {
    const cs = await _caseRow(db, caseId);
    if (!cs) throw codedError('CASE_NOT_FOUND', `case ${caseId} not found`);
    return {
      match: { ...match, case_id: cs.case_id, method: 'explicit', flag: null, reason: reason || `Filed to case ${cs.case_id} as the automation directed.` },
      linkType: 'case', linkId: cs.case_id, caseId: cs.case_id, contact: match.contact,
    };
  }
  if (target === 'contact') {
    const ct = await _contactRow(db, contactId);
    if (!ct) throw codedError('CONTACT_NOT_FOUND', `contact ${contactId} not found`);
    return {
      match: { ...match, case_id: null, method: 'explicit', flag: null, reason: reason || `Filed for ${ct.name || `contact ${ct.contact_id}`} as the automation directed.` },
      linkType: 'contact', linkId: ct.contact_id, caseId: null, contact: ct,
    };
  }
  if (target === 'unsorted' || !match.case_id) {
    const m = target === 'unsorted'
      ? { ...match, case_id: null, method: null, reason: 'Filed to Unsorted as the automation directed.' }
      : match;
    return {
      match: m,
      linkType: match.contact ? 'contact' : null,
      linkId: match.contact ? match.contact.contact_id : null,
      caseId: null,
      contact: match.contact,
    };
  }
  return { match, linkType: 'case', linkId: match.case_id, caseId: match.case_id, contact: match.contact };
}

// ─────────────────────────────────────────────────────────────────────────────
// fileMessageAttachments
// ─────────────────────────────────────────────────────────────────────────────

async function _fetchWithRetry(db, msg, part, maxBytes) {
  try {
    return await attachments.fetchPartBuffer(db, msg, part, { maxBytes });
  } catch (err) {
    // Deterministic answers are final; anything else (a socket, a throttled
    // login, a server hiccup) gets one more try.
    if (['BAD_REF', 'MAILBOX_GONE', 'PART_GONE', 'TOO_LARGE'].includes(err && err.code)) throw err;
    await new Promise(r => setTimeout(r, FETCH_RETRY_MS));
    return attachments.fetchPartBuffer(db, msg, part, { maxBytes });
  }
}

/**
 * @param {object} db
 * @param {object} o
 * @param {object} o.ref                    resolveMessage reference
 * @param {string} [o.target='auto']        auto | case | contact | unsorted
 * @param {string} [o.caseId]               target 'case'
 * @param {number} [o.contactId]            target 'contact'
 * @param {string} [o.subfolder]            case-rung folder template
 * @param {string} [o.folder]               case-rung folder taken EXACTLY (a person's
 *                                          pick — exactFolder; wins over subfolder)
 * @param {string} [o.unsortedSubfolder]    bin folder template
 * @param {number} [o.filedBy]              acting user; null = automation
 * @param {number} [o.maxBytes]
 * @param {string} [o.noticeSubjectPrefix]
 * @param {string} [o.noticeTitle]
 * @param {string} [o.digestKey]            queue the notice for email_attachments_digest (§8)
 * @param {string[]} [o.parts]              ONLY these parts (a person's pick, Comms — §9);
 *                                          the message's other fileable parts are skipped
 *                                          as 'not_selected'. Omitted = every fileable part.
 *                                          A picked part may be any type but a
 *                                          blocked one (mailAttachmentService
 *                                          .blockedExtensions — the setting)
 * @param {string} [o.reason]               the match reason an explicit target reports
 *                                          (default: "as the automation directed")
 * @param {string} [o.logSource]            the case-log row's source: 'email' (default — an
 *                                          automation) | 'comms' (a person in Comms)
 * @param {string} [o.logActor]             the acting person's name, for the row's subject
 * @returns {Promise<object>} the result (see the internal function's __meta)
 *
 * CASE LOG (services/docsIntakeLog.js): when this run files anything NEW, one
 * `docs` row — action 'email_filed' — on the case (else the sender's contact;
 * else none). A re-run that finds everything already filed writes nothing,
 * so a retried step never doubles the row.
 */
async function fileMessageAttachments(db, o = {}) {
  const target = o.target == null || o.target === '' ? 'auto' : String(o.target);
  if (!TARGETS.includes(target)) throw codedError('BAD_TARGET', `target must be one of ${TARGETS.join(', ')}`);
  if (target === 'case' && !o.caseId) throw codedError('BAD_TARGET', "target 'case' needs case_id");
  if (target === 'contact' && !o.contactId) throw codedError('BAD_TARGET', "target 'contact' needs contact_id");
  const maxBytes = Number(o.maxBytes) > 0 ? Number(o.maxBytes) : attachments.DEFAULT_MAX_BYTES;
  const filedBy = o.filedBy == null || o.filedBy === '' ? null : Number(o.filedBy);
  const digestKey = o.digestKey == null || o.digestKey === '' ? null : String(o.digestKey);
  const exact = o.folder == null || o.folder === '' ? null : exactFolder(o.folder);
  // The app's address, for the notice's links — read HERE, before the message
  // is read or a file is filed: a tenant with no app_url (TENANT_SETTING_MISSING)
  // fails the step with nothing filed, claimed or queued, never half-way.
  const base = appUrl();

  const msg = await attachments.resolveMessage(db, o.ref);
  if (!msg) {
    throw codedError('MESSAGE_NOT_STORED',
      'the message is not in the mailbox store yet (the ingest worker stores it within one poll — retry)');
  }

  const fromEmail = senderAddress(msg.from_addr);
  const text = require('./mailbox/mailboxIngestService').emitText(msg.body_text, msg.body_html).text;   // lazy (convention)
  const dest = await _destination(db, {
    target, caseId: o.caseId, contactId: o.contactId, msg, fromEmail, text,
    reason: o.reason ? String(o.reason) : null,
  });
  // BURST DIGEST (design §8): in the sender's burst from now — before the
  // files, so a burst still being filed holds its notice back.
  if (digestKey) await digest().enqueue(db, { digestKey, mailMessageId: msg.id, senderEmail: fromEmail });

  const date = msg.date instanceof Date ? msg.date : (msg.date ? new Date(msg.date) : null);
  const senderLabel = (dest.contact && (dest.contact.lfm_name || dest.contact.name)) || fromEmail || 'unknown sender';
  // The case-rung folder: a person's exact pick, else the template aligned with
  // the case folder's own names — compared once, and only when a file is
  // actually uploaded (a re-run that finds everything filed reads no folder).
  const rendered = renderFolder(o.subfolder || DEFAULT_CASE_SUBFOLDER, { date, sender: senderLabel });
  let caseFolderP = null;
  const caseFolderFor = () => (caseFolderP = caseFolderP ||
    (exact ? Promise.resolve(exact) : dest.caseId ? alignCaseFolder(db, dest.caseId, rendered) : Promise.resolve(rendered)));
  const binFolder = renderFolder(o.unsortedSubfolder || DEFAULT_UNSORTED_SUBFOLDER, { date, sender: senderLabel });

  // A person's pick (Comms): only the parts named — and for those, any type
  // but a program or script. Automation passes no parts and files every part
  // the client-upload allowlist takes, exactly as before.
  const picked = Array.isArray(o.parts) ? new Set(o.parts.map(String)) : null;
  const scan = attachments.fileableParts(msg, {
    maxBytes, staffPick: !!picked, blocked: picked ? await attachments.blockedExtensions(db) : undefined,
  });
  const fileable = [];
  const skipped = [];
  for (const sk of scan.skipped) {
    // optional (+ its ext / est_bytes) and blocked are preview-only (Comms)
    const { optional, ext, est_bytes, blocked, ...rest } = sk;
    skipped.push(rest);
  }
  for (const f of scan.files) {
    if (!picked || picked.has(f.part)) fileable.push(f);
    else skipped.push({ part: f.part, filename: f.filename, reason: 'not_selected' });
  }
  const files = [];
  const warnings = [];
  const placements = new Set();
  const folders = [];

  for (const f of fileable) {
    const entry = { part: f.part, filename: f.filename };
    const c = await claim(db, msg.id, f.part, f.filename);
    if (!c.claimed) {
      const r = c.row;
      if (r.status === 'filed') {
        Object.assign(entry, {
          status: 'already_filed', path: r.dropbox_path || null,
          filed_name: r.dropbox_path ? String(r.dropbox_path).split('/').pop() : f.filename,
          bytes: r.size != null ? Number(r.size) : null,
          document_id: r.document_id != null ? Number(r.document_id) : null,
        });
        if (r.placement) placements.add(r.placement);
        if (r.dropbox_path) folders.push(parentOf(r.dropbox_path));
      } else {
        Object.assign(entry, { status: 'in_progress' });
      }
      files.push(entry);
      continue;
    }
    try {
      const { buffer } = await _fetchWithRetry(db, msg, f.part, maxBytes);
      const verdict = await placement().placeAndRegister(db, {
        linkType: dest.linkType,
        linkId: dest.linkId,
        content: buffer,
        fileName: safeFileName(f.filename, f.ext),
        subfolder: await caseFolderFor(),
        unsortedPathKey: uploadTarget().UNSORTED_PATH_KEY,
        unsortedDefault: require('../lib/storageDefaults').storageDefault(uploadTarget().UNSORTED_PATH_KEY),   // per tenant, at the point of use
        unsortedFilenamePrefix: '',
        unsortedSubfolder: binFolder,
        eventSource: SOURCE,
        taskSource: SOURCE,
        logTag: LOG_TAG,
        artifactLabel: ARTIFACT_LABEL,
        binLabel: BIN_LABEL,
        createdBy: filedBy,
        moveTaskOnUnsortedCase: false,
      });
      await complete(db, c.id, {
        size: buffer.length,
        link_type: dest.linkType,
        link_id: dest.linkId != null ? String(dest.linkId) : null,
        placement: verdict.placement,
        match_method: dest.match.method || 'none',
        dropbox_path: verdict.path,
        dropbox_id: null,
        document_id: verdict.document_id,
        filed_by: filedBy,
      });
      placements.add(verdict.placement);
      folders.push(parentOf(verdict.path));
      for (const w of verdict.warnings || []) if (!warnings.includes(w)) warnings.push(w);
      Object.assign(entry, {
        status: 'filed', path: verdict.path, filed_name: verdict.file_name,
        bytes: buffer.length, document_id: verdict.document_id,
      });
    } catch (err) {
      await release(db, c.id);
      console.warn(`${LOG_TAG} message ${msg.id} part ${f.part}: ${err && err.message}`);
      Object.assign(entry, { status: 'failed', error: (err && err.message) || 'error', bytes: f.est_bytes || null });
    }
    files.push(entry);
  }

  // The Dropbox id is stamped after the fact from the registry: placeAndRegister
  // returns the path, and documents.external_id holds the id it registered.
  await _stampDropboxIds(db, msg.id);

  const landed = files.filter(f => f.status === 'filed' || f.status === 'already_filed');
  const folderPath = folders.filter(Boolean)[0] || null;
  // Storage without human links (D5c-2e-2): no folder link exists to ask for.
  // The case's Documents tab is the folder, and a file is opened by its id.
  // The files have landed by here: a question that throws must not lose the
  // result, so it reads as storage with human links, as before this existed.
  let inApp = false;
  try {
    inApp = entityFolders().noHumanLink();
  } catch (err) {
    console.warn(`${LOG_TAG} message ${msg.id}: the storage's kind was not read (${err && err.message})`);
  }
  let folderLink = null;
  if (folderPath && !inApp) {
    try {
      folderLink = await storage().ensureSharedLink(db, folderPath);
    } catch (err) {
      warnings.push(`The files were filed, but a link to their folder could not be made: ${err.message}`);
    }
  }

  // One link per file: the folder's link opened on that file (Dropbox's own
  // `preview=` — no new shared link per file). Only for a file in THAT folder
  // (a part filed by an earlier run may sit elsewhere); a file renamed since
  // just opens the folder.
  if (folderLink) {
    for (const f of landed) {
      if (f.path && parentOf(f.path) === folderPath) f.link = previewLink(folderLink, f.path.slice(folderPath.length + 1));
    }
  }

  const unsorted = placements.has('unsorted') || (!dest.caseId && landed.length > 0);
  const shell = require('../lib/shellLinks');   // lazy (convention)
  if (inApp) {
    for (const f of landed) if (f.document_id != null) f.link = shell.documentLink(base, f.document_id);
  }
  const result = {
    mail_message_id: Number(msg.id),
    mailbox_id: Number(msg.mailbox_id),
    from: { email: fromEmail || null, name: displayName(msg.from_addr) },
    subject: msg.subject || '',
    date: date && !isNaN(date.getTime()) ? date.toISOString() : null,
    text,
    target,
    match: dest.match,
    placement: !files.length && !skipped.length ? 'none' : (unsorted ? 'unsorted' : (landed.length ? 'case' : 'none')),
    case_id: dest.caseId,
    contact_id: dest.contact ? dest.contact.contact_id : null,
    folder_path: folderPath,
    folder_link: folderLink,
    app_url: base,
    case_link: dest.caseId ? shell.caseLink(base, dest.caseId) : null,
    contact_link: dest.contact ? shell.contactLink(base, dest.contact.contact_id) : null,
    files,
    skipped,
    counts: {
      filed: files.filter(f => f.status === 'filed').length,
      already_filed: files.filter(f => f.status === 'already_filed').length,
      in_progress: files.filter(f => f.status === 'in_progress').length,
      failed: files.filter(f => f.status === 'failed').length,
      skipped: skipped.length,
    },
    warnings,
    // The client's Docs Needed list, when the case has one — the job is
    // "review, rename, move, and check it off their list" (Fred 2026-11-09).
    docs_checklist: dest.caseId && landed.length ? await _docsChecklist(db, dest.caseId, base, warnings) : null,
  };

  if (inApp) {
    // Read by the notice (emailAttachmentNotice): no Dropbox word, and the
    // folder button opens the case's Documents tab — when the files are in a
    // case folder; the unsorted folder has no page of its own.
    result.folder_in_app = true;
    result.documents_link = dest.caseId && !unsorted && landed.length ? shell.caseLink(base, dest.caseId, 'documents') : null;
  }

  // A person should pick the case when none was chosen but some are plausible.
  const cands = (!dest.caseId || unsorted) && landed.length && Array.isArray(dest.match.candidates)
    ? dest.match.candidates : [];
  result.needs_decision = cands.length > 0;
  result.decision_options = result.needs_decision
    ? [
      ...cands.map(c => ({
        label: `${c.case_id} — ${[c.case_number, c.case_type, c.case_stage].filter(Boolean).join(' · ')}`.slice(0, 100),
        value: c.case_id,
      })),
      { label: 'Leave it in Unsorted', value: 'unsorted' },
    ]
    : [];

  const n = notice.render({
    result,
    subjectPrefix: o.noticeSubjectPrefix != null ? String(o.noticeSubjectPrefix) : undefined,
    title: o.noticeTitle != null && o.noticeTitle !== '' ? String(o.noticeTitle) : undefined,
  });
  result.notice_subject = n.subject;
  result.notice_html = n.html;
  result.notice_text = n.text;
  // request_decision's email_html: the same notice with [[options_html]] —
  // one button per decision_options entry — in the where-box.
  result.notice_html_decision = result.needs_decision
    ? notice.render({
      result,
      subjectPrefix: o.noticeSubjectPrefix != null ? String(o.noticeSubjectPrefix) : undefined,
      title: o.noticeTitle != null && o.noticeTitle !== '' ? String(o.noticeTitle) : undefined,
      withOptions: true,
    }).html
    : null;
  result.digest_key = digestKey;

  // THE CASE LOG ROW (docsIntakeLog): only what THIS run filed — 'already_filed'
  // parts were logged by the run that filed them. Self-catching (never throws).
  const newlyFiled = files.filter(f => f.status === 'filed');
  if (newlyFiled.length) {
    await docsLog().logDocsIntake(db, {
      action: 'email_filed',
      source: logSourceOf(o.logSource),
      caseId: dest.caseId,
      contactId: dest.contact ? dest.contact.contact_id : null,
      files: newlyFiled.map(f => ({ name: f.filed_name || f.filename, path: f.path, document_id: f.document_id })),
      placement: unsorted ? 'unsorted' : 'case',
      folderPath,
      failed: files.filter(f => f.status === 'failed').map(f => ({ name: f.filename, error: f.error })),
      email: {
        mail_message_id: msg.id,
        // The SENDER's name: the matcher's contact for the From address — not
        // dest.contact, which for target 'contact' is whoever the files were filed FOR.
        from: (dest.match && dest.match.contact && dest.match.contact.name) || displayName(msg.from_addr),
        from_email: fromEmail,
        to: msg.to_addrs,
        subject: msg.subject,
      },
      by: filedBy,
      actor: o.logActor,
    });
  }

  if (digestKey) {
    // What the burst's notice is built from: this result, the sender's words
    // (cut as the notice cuts them) instead of the raw body, and the wording.
    await digest().record(db, {
      digestKey,
      mailMessageId: msg.id,
      result: {
        ...result,
        text: undefined,
        excerpt: notice.messageExcerpt(text),
        notice_prefix: o.noticeSubjectPrefix != null ? String(o.noticeSubjectPrefix) : undefined,
        notice_title: o.noticeTitle != null && o.noticeTitle !== '' ? String(o.noticeTitle) : undefined,
      },
    });
  }
  delete result.text;   // the notice carries the excerpt; the raw body stays in the store
  return result;
}

/** A Dropbox shared FOLDER link opened on one file inside it. */
function previewLink(folderLink, name) {
  return `${folderLink}${String(folderLink).includes('?') ? '&' : '?'}preview=${encodeURIComponent(name)}`;
}

/** Open items the notice names, at most; the count covers the rest. */
const CHECKLIST_ITEMS_MAX = 12;

/**
 * The case's client-facing Docs Needed list(s) — portalDocsService.listDocs'
 * scope (tag 'docs_needed', or the legacy title 'Docs Needed'), items in
 * position order. null when the case has none. Best-effort: a failed read is
 * a warning, never a failed filing.
 * @returns {Promise<{link, lists, items, open_count, open}|null>}
 */
async function _docsChecklist(db, caseId, base, warnings) {
  try {
    const [rows] = await db.query(
      `SELECT cl.id AS list_id, ci.name, ci.status
         FROM checklists cl
         LEFT JOIN checkitems ci ON ci.checklist_id = cl.id
        WHERE cl.link_type = 'case' AND cl.link = ?
          AND (cl.tag = 'docs_needed' OR cl.title = 'Docs Needed')
        ORDER BY cl.id, ci.position, ci.id`,
      [caseId]);
    if (!rows.length) return null;
    const items = rows.filter(r => r.name != null);
    const open = items.filter(r => r.status !== 'complete').map(r => r.name);
    return {
      link: require('../lib/shellLinks').caseLink(base, caseId, 'checklists'),   // lazy (convention)
      lists: new Set(rows.map(r => r.list_id)).size,
      items: items.length,
      open_count: open.length,
      open: open.slice(0, CHECKLIST_ITEMS_MAX),
    };
  } catch (err) {
    warnings.push(`The case's Docs Needed list could not be read: ${err.message}`);
    return null;
  }
}

/**
 * Copy documents.external_id — the Dropbox id, or the key of storage that
 * hands out keys — onto this message's filed rows, from the row of the firm's
 * CONFIGURED source (D5c-2e-2: the column keeps its name; a key fits it).
 * Best-effort.
 */
async function _stampDropboxIds(db, mailMessageId) {
  try {
    await db.query(
      `UPDATE mail_attachment_filings f
         JOIN documents d ON d.id = f.document_id
          SET f.dropbox_id = d.external_id
        WHERE f.mail_message_id = ? AND f.status = 'filed' AND f.dropbox_id IS NULL
          AND d.source = ?`,
      [mailMessageId, sources().configured()]
    );
  } catch (err) {
    console.warn(`${LOG_TAG} dropbox id stamp failed for message ${mailMessageId}: ${err.message}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// refileMessageAttachments
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Move every filed attachment of a message into a case: the answer to a
 * request_decision, or staff correcting a wrong guess. The files are moved by
 * their Dropbox id (renames and moves since filing are followed) and keep
 * their CURRENT names; each is linked to the case in the documents registry
 * (relation 'upload' — intent, not location; documentIngestService header).
 * A file already in the destination folder is only re-linked.
 * On storage that hands out keys the file is its `documents` row's: _keyedMove.
 * There `folder_link` is null (no folder link exists), and a part whose row
 * cannot be found or moved is in `failed` with its reason.
 *
 * @param {object} db
 * @param {object} o
 * @param {number} o.mailMessageId
 * @param {string} o.caseId
 * @param {string} [o.subfolder]    case-rung template (default as filing)
 * @param {string} [o.folder]       case-rung folder taken EXACTLY (exactFolder; wins)
 * @param {number} [o.filedBy]
 * @param {boolean} [o.log=true]    write the case-log row (docsIntakeLog). The burst
 *                                  form (emailAttachmentDigestService.refileDigest)
 *                                  passes false and writes ONE row for the burst.
 * @param {string} [o.logSource]    'email' (default) | 'comms'
 * @param {string} [o.logActor]     the acting person's name, for the row's subject
 * @returns {Promise<{case_id, placement, folder_path, folder_link, moved, already_there, failed, warnings}>}
 *
 * CASE LOG: one `docs` row — action 'email_refiled' — on the case for the files
 * actually MOVED here (already_there ones were logged when they arrived).
 */
async function refileMessageAttachments(db, o = {}) {
  const mid = Number(o.mailMessageId);
  if (!Number.isInteger(mid) || mid <= 0) throw codedError('BAD_REF', 'mail_message_id must be a positive integer');
  const exact = o.folder == null || o.folder === '' ? null : exactFolder(o.folder);
  const cs = await _caseRow(db, o.caseId);
  if (!cs) throw codedError('CASE_NOT_FOUND', `case ${o.caseId} not found`);
  const filedBy = o.filedBy == null || o.filedBy === '' ? null : Number(o.filedBy);

  const [rows] = await db.query(
    "SELECT * FROM mail_attachment_filings WHERE mail_message_id = ? AND status = 'filed' ORDER BY id ASC",
    [mid]
  );
  const out = { case_id: cs.case_id, placement: null, folder_path: null, folder_link: null, moved: [], already_there: [], failed: [], warnings: [] };
  if (!rows.length) {
    out.warnings.push(`Nothing has been filed for message ${mid}.`);
    return out;
  }

  const msg = await attachments.resolveMessage(db, { mail_message_id: mid });
  const date = msg && msg.date ? new Date(msg.date) : (rows[0].filed_at ? new Date(rows[0].filed_at) : null);
  const prep = await placement().preparePlacement(db, {
    linkType: 'case',
    linkId: cs.case_id,
    subfolder: exact || await alignCaseFolder(db, cs.case_id, renderFolder(o.subfolder || DEFAULT_CASE_SUBFOLDER, { date, sender: '' })),
    unsortedPathKey: uploadTarget().UNSORTED_PATH_KEY,
    unsortedDefault: require('../lib/storageDefaults').storageDefault(uploadTarget().UNSORTED_PATH_KEY),   // per tenant, at the point of use
    artifactLabel: ARTIFACT_LABEL,
    binLabel: BIN_LABEL,
    taskSource: SOURCE,
    logTag: LOG_TAG,
  });
  out.placement = prep.placement;
  out.folder_path = prep.folderPath;
  out.warnings.push(...(prep.warnings || []));
  if (prep.placementNote) out.warnings.push(prep.placementNote);
  const destLower = String(prep.folderPath).toLowerCase();
  // Storage that hands out keys (D5c-2e-2): a file's name and folder are its
  // documents row's and nothing else's — see _keyedMove.
  // A question that throws reads as storage that does not, as before this existed.
  let keyed = false;
  try {
    keyed = sources().duplicateNamesAllowed();
  } catch (err) {
    console.warn(`${LOG_TAG} refile message ${mid}: the storage's name rules were not read (${err && err.message})`);
  }

  for (const r of rows) {
    const label = r.dropbox_path ? String(r.dropbox_path).split('/').pop() : r.filename;
    try {
      let entry;
      let here;
      if (keyed) {
        ({ entry, here } = await _keyedMove(db, r, prep));
      } else {
        const handle = r.dropbox_id || r.dropbox_path;
        if (!handle) throw new Error('no Dropbox path or id recorded');
        const meta = await storage().stat(db, handle, { credentialId: prep.credentialId });
        if (!meta || meta['.tag'] !== 'file') throw new Error('it is no longer a file in Dropbox');
        entry = meta;
        here = parentOf(meta.path_lower) === destLower;
        if (!here) {
          const moved = await storage().move(db, meta.id || meta.path_lower,
            storage().joinPath(prep.folderPath, meta.name),
            { credentialId: prep.credentialId, autorename: true });
          entry = (moved && moved.metadata) || entry;
        }
      }
      const reg = await docIngest().registerWrittenSafe(db, {
        entry,
        links: [{ type: 'case', id: cs.case_id }],
        createdBy: filedBy,
        eventSource: SOURCE,
        credentialId: prep.credentialId,
        ...(keyed ? { atomic: true } : {}),
      });
      // On such storage the row IS the move (the provider moved nothing), and
      // the row and its case link are written in one transaction (atomic): a
      // registration that failed moved nothing, the row is where it was with
      // the links it had, and the filing row keeps saying so.
      if (keyed && !(reg && reg.ok)) throw new Error(`its document record could not be moved: ${(reg && reg.error) || 'error'}`);
      const docId = reg && reg.ok && reg.document && reg.document.id != null ? Number(reg.document.id) : null;
      if (keyed && docId != null) {
        // No sync engine follows a move there, so the folder it LEFT is taken
        // back here: the machine's path-links to OTHER cases (the sync's own
        // reconcile; a person's links are never touched). The case it was
        // refiled to is kept whatever the placement — in the unsorted folder
        // too, where an older machine link to that case is the one just asked
        // for. Run for a file already there as well: a try that moved the row
        // and stopped before this leaves the old case's link, and the next
        // try finds the file in place. Best effort.
        try {
          await documents().reconcilePathLinks(db, docId, cs.case_id);
        } catch (err) {
          console.warn(`${LOG_TAG} refile message ${mid} part ${r.part}: links to its old folder were not cleared (${err && err.message})`);
        }
      }
      await db.query(
        `UPDATE mail_attachment_filings
            SET link_type = 'case', link_id = ?, placement = ?, match_method = 'refiled',
                dropbox_path = ?, dropbox_id = COALESCE(?, dropbox_id), document_id = COALESCE(?, document_id),
                filed_by = COALESCE(?, filed_by), refiled_at = UTC_TIMESTAMP()
          WHERE id = ?`,
        [cs.case_id, prep.placement, entry.path_display || entry.path_lower || r.dropbox_path,
          entry.id || null, docId, filedBy, r.id]
      );
      (here ? out.already_there : out.moved).push({ part: r.part, filename: label, path: entry.path_display || entry.path_lower });
    } catch (err) {
      console.warn(`${LOG_TAG} refile message ${mid} part ${r.part} → ${cs.case_id}: ${err && err.message}`);
      out.failed.push({ part: r.part, filename: label, error: (err && err.message) || 'error' });
    }
  }

  try {
    // storage without human links has none to make: folder_link stays null
    if (!entityFolders().noHumanLink()) out.folder_link = await storage().ensureSharedLink(db, prep.folderPath);
  } catch (err) {
    out.warnings.push(`Could not make a link to ${prep.folderPath}: ${err.message}`);
  }

  if (o.log !== false && out.moved.length) {
    await docsLog().logDocsIntake(db, {   // self-catching (never throws)
      action: 'email_refiled',
      source: logSourceOf(o.logSource),
      caseId: cs.case_id,
      files: out.moved.map(m => ({ name: m.path ? String(m.path).split('/').pop() : m.filename, path: m.path })),   // its CURRENT name (renames are followed)
      placement: prep.placement,
      folderPath: prep.folderPath,
      failed: out.failed,
      email: msg ? {
        mail_message_id: mid,
        from: displayName(msg.from_addr),
        from_email: senderAddress(msg.from_addr),
        to: msg.to_addrs,
        subject: msg.subject,
      } : { mail_message_id: mid },
      by: filedBy,
      actor: o.logActor,
    });
  }
  return out;
}

// One filed part's move on storage that hands out keys (D5c-2e-2). The bucket
// knows a key and nothing more — its stat answers no name and no path — so the
// file is found, named and placed by its `documents` row of the configured
// source: by the key the filing row holds, else by the row's id. "Already
// there" is the ROW's folder. The name in the new folder is the registry's to
// give (freeLogicalPath, this file's own row excepted): the provider renames
// nothing. The provider's move answers the entry the caller registers, which
// is what moves the row. A part with no key and no row, or whose row is
// deleted or has no place, fails alone with its reason.
// @returns {Promise<{entry: object, here: boolean}>}
async function _keyedMove(db, r, prep) {
  const src = sources().configured();
  let doc = r.dropbox_id ? await documents().getByExternal(db, src, String(r.dropbox_id)) : null;
  if (!doc && r.document_id != null) {
    const byId = await documents().getById(db, Number(r.document_id));
    if (byId && byId.source === src) doc = byId;
  }
  if (!doc) throw new Error('no document record was found for it (no storage key and no row)');
  if (doc.status !== 'active' || doc.pending_delete_at != null) throw new Error('it is no longer among the firm\'s documents');
  if (!doc.name || !doc.path) throw new Error('its document record has no name or folder');
  const key = String(doc.external_id);
  const opts = { credentialId: prep.credentialId };
  if (parentOf(String(doc.path_lower || doc.path).toLowerCase()) === String(prep.folderPath).toLowerCase()) {
    const meta = await storage().stat(db, key, opts);   // the object is still there
    return { here: true, entry: { ...meta, id: key, name: doc.name, path_display: doc.path, path_lower: doc.path_lower || String(doc.path).toLowerCase() } };
  }
  const free = await documents().freeLogicalPath(db, src, storage().joinPath(prep.folderPath, doc.name), doc.name, { exceptExternalId: key });
  const moved = await storage().move(db, key, free.path, opts);
  const entry = moved && moved.metadata;
  if (!entry || !entry.name || !entry.path_display) throw new Error('the storage did not answer where the file is now');
  return { here: false, entry };
}

module.exports = {
  fileMessageAttachments,
  refileMessageAttachments,
  docsChecklist: _docsChecklist,
  appUrl,
  DEFAULT_CASE_SUBFOLDER,
  DEFAULT_UNSORTED_SUBFOLDER,
  STALE_CLAIM_MIN,
  SOURCE,
  TARGETS,
  LOG_SOURCES,
  exactFolder,
  alignCaseFolder,
  registryCaseFolders,
  templateSubfolders,
  FOLDER_MAX_DEPTH,
  // exported for tests
  stampDropboxIds: _stampDropboxIds,
  renderFolder,
  safeFileName,
  cleanSegment,
  claim,
};
