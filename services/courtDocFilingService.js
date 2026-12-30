// services/courtDocFilingService.js
//
/**
 * Court document filing — the sweep over the firm's to-sort folder
 * (court-docs S2; lib/courtDocName.js is the identity and the name,
 * ref/migrations/2026-12-24_court_docs_tables.sql the two tables).
 *
 * Staff download court PDFs into ONE folder. A sweep reads each file's footer
 * stamp, finds the case, gives the file the firm's name and moves it into the
 * case folder's Docket subfolder — or leaves it where it is and records why a
 * person has to look.
 *
 *   inbox file ─ evaluate ─► PLAN { action: file | duplicate | review, … }
 *                                │ (live only)
 *                                ▼
 *                              apply ─► court_docket_entries / court_doc_files,
 *                                       one move, the documents registry
 *
 * RULES THIS MODULE KEEPS
 *  - Nothing is ever deleted from storage. A wrong move is undone by moving the
 *    file back from court_doc_files.to_path.
 *  - Dry-run moves nothing and writes nothing (no row, no folder). It still
 *    takes the lock and reads.
 *  - FAIL CLOSED: the sweep is live only when the caller passed dryRun === false
 *    AND app_settings court_docs_filing_enabled is exactly '1'.
 *  - A filing move never autorenames: a name already there is a person's call.
 *  - The file row is written `moving`, with to_path, BEFORE the move, so a run
 *    that dies between the move and the `filed` write is reconciled by the next
 *    one from the provider's own answer (the handle is move-stable). A move
 *    that THROWS is settled the same way, at once: a lost answer is not a
 *    failed move, so where the file is decides, never the error.
 *  - No title, no filing: a file whose notice is not found waits (no_notice).
 *  - A docket number or a claim number comes from the court's stamp and from
 *    nowhere else: an AI answer never supplies one, and never decides WHICH
 *    document a file is or WHERE it goes. The one thing an AI answer can
 *    complete is a stamped proof of claim's NAME — its creditor — and a claim
 *    so named is then filed like any other (below).
 *
 * PROOFS OF CLAIM carry the claims register's stamp, not a docket stamp
 * ("Case 99-50408-abc Claim 26 [Part 2] Filed … Page 1 of 3"). They are filed
 * like a docket entry — same case, same Docket folder — under the claim's own
 * key ("99-50408#Cl26", "…#Cl26-2") and name ("99-50408 - Cl026 - Proof of
 * Claim - <Creditor>.pdf"). A claim stamp is believed only when its "Page 1 of
 * N" is the file's own page count; any other claim stamp is `mixed`. The
 * creditor comes from, in order: the claim form's own "Who is the current
 * creditor?" line; another document of the same claim named earlier in THIS
 * sweep (a form-read name replaces an AI-read one there); the AI read below
 * when it is on.
 * No creditor = no_creditor, retried like no_notice. In court_docket_entries a
 * claim's row has doc_no 0 (no docket document is numbered 0) and att_no =
 * the Part; the key is what identifies it.
 *
 * THE AI READ (app_settings court_docs_ai_naming exactly '1'; off = no call,
 * and everything below is as if it did not exist). One call per file per
 * sweep (services/courtDocNamingService.js), for two things only:
 *  - a file with NO court stamp: a state-court paper read with confidence
 *    gets a PROPOSED name ("99-012345-CH - 261124 - Order ….pdf", lib/
 *    courtDocName stateFileName; one spelling per case within the sweep) and
 *    reason named_unfiled. It is not renamed and not moved, dry or live: state
 *    cases have no destination yet. Anything else stays no_stamp, with what
 *    the read saw as its detail. A file whose name ALREADY follows that
 *    pattern (lib/courtDocName parseStateFileName) is not read: its own name
 *    is the proposal, title_source 'human';
 *  - a stamped proof of claim whose creditor the form did not give: the
 *    creditor it reads with confidence goes into the file name, and the claim
 *    IS then filed (in a live run) — case, claim number and folder still from
 *    the stamp.
 *  A failed read never fails the sweep: the file stays no_stamp / no_creditor
 *  and the detail says so.
 *  HOW OFTEN: live, the court_doc_files row is the memory — no_stamp and
 *  named_unfiled are not retried, so such a file is read once, ever (a read
 *  that FAILED is not repeated either); no_creditor is retried on the usual
 *  6 h / 12 attempts, one read each. A dry run records nothing, so every dry
 *  run reads every such file again.
 *
 * PAGING: a sweep evaluates at most `limit` (≤ 100) files and says `more: true`
 * when it stopped with files still to look at. A caller with a time budget
 * passes `deadlineMs`: no file is started at or after it, and the sweep ends
 * the same way (`more: true`). Without it nothing is timed. A dry run records nothing, so
 * the next one would see the same files: pass the external ids already
 * reported as `skip` to get the next page.
 *
 * ONE RUN AT A TIME: lib/dbLock's per-database name for 'court_docs_sweep',
 * wait 0. GET_LOCK belongs to a CONNECTION, so when `db` is a pool
 * (db.getConnection exists) ONE connection is pinned for the lock alone and
 * every other statement goes through `db`; a `db` without getConnection is
 * taken to be a single connection already and holds the lock itself.
 *
 * STORAGE THAT HANDS OUT KEYS (storage-seam D5c-2e-3; services/
 * gcsDocumentProvider.js, unregistered today). There the bucket lists nothing,
 * its stat answers no name and no path, and its move moves nothing: a file's
 * name and folder are its `documents` row's. The same sweep runs, with these
 * differences and no other:
 *  - a folder is read from the registry (documentService.listFolder). The
 *    to-sort folder is the registry's view of court_docs_inbox_path: the
 *    active rows of the configured source directly under it. Nothing here
 *    puts a file there. The registry cuts a long listing by NAME, so a cut
 *    listing also says `more: true` (on Dropbox it says `truncated` alone);
 *  - a listing entry carries no content hash; the download's answer does;
 *  - the Docket folder is picked among the folders the case's rows pass
 *    through AND the first level of the firm's folder template for the case
 *    (a folder is a projection there: one nothing was filed into yet is in no
 *    row). A new one is "Docket - <case number>", as on Dropbox;
 *  - a taken name is the registry's answer (documentService.freeLogicalPath,
 *    letter case ignored, a row not yet promoted to deleted counted), asked
 *    when the file is planned and again at the move. Taken = a person's call
 *    (name_taken), never a rename;
 *  - THE ROW IS THE MOVE: the provider's move answers the entry at the new
 *    path, and registering it writes the row's place and its case link in ONE
 *    transaction. A registration that fails moved nothing. Where the file IS
 *    — after a failure, and for a row an earlier run left `moving` — is the
 *    row's path, never the provider's stat. The entry's claim (file_id) is
 *    written before `filed`, so a run that dies between the two leaves a
 *    `moving` row the next run settles;
 *  - a second copy goes to "Already filed" under a free name of the
 *    registry's (the provider renames nothing), its row moved the same way.
 * Order, there as on Dropbox: oldest first by the file's modified time, then
 * name (pickCandidates) — a key of the file itself, not a position in a
 * listing, so a file filed between two calls takes no other file's turn.
 *
 * `deps` (tests): { storage, parsePdf, resolveCase, caseFolder,
 * register, settings, nameDoc, clock, keyed, source, documents,
 * templateFolders } — each defaults to the real module, required lazily
 * (convention). An injected `storage` is storage that lists, unless `keyed`
 * says otherwise.
 *
 * Provider shapes are Dropbox's own until the seam normalizes them
 * (documentSourceService header): a listing entry is
 * { '.tag': 'file'|'folder', id, name, path_display, path_lower, size,
 *   server_modified, content_hash }; download → { buffer, metadata };
 * move → { metadata: <the new entry> }; stat → an entry.
 */

'use strict';

const dbLock = require('../lib/dbLock');
const { escapeLike } = require('../lib/escapeLike');
const courtDocName = require('../lib/courtDocName');

const KEY_ENABLED = 'court_docs_filing_enabled';
const KEY_INBOX = 'court_docs_inbox_path';
const KEY_AI_NAMING = 'court_docs_ai_naming';
const LOCK_BASE = 'court_docs_sweep';

const MAX_BYTES = 40 * 1024 * 1024;
const SETTLE_MS = 120 * 1000;                 // younger than this may still be uploading
const RETRY_AFTER_MS = 6 * 60 * 60 * 1000;
const MAX_ATTEMPTS = 12;
const RETRYABLE = Object.freeze(['no_case', 'no_case_folder', 'no_notice', 'no_creditor', 'parse_failed', 'storage_error', 'move_unconfirmed']);
const ALREADY_FILED = 'Already filed';
const TITLE_MAX = 80;
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const LIST_MAX = 2000;
const NOTICE_MAX = 50;
const RECONCILE_MAX = 50;
const DETAIL_MAX = 500;
const NO_NOTICE = 'no notice matched';
const LINK_UNREAD = 'the case is linked to a folder whose location has not been read yet';
const NO_TITLE = 'the notice gives no title for this document';
const SKIP_MAX = 5000;
const CREDITOR_MAX = 60;
const BOTH_STAMPS = 'a docket stamp and a claims-register stamp both count this file\'s pages, filed the same day';
const CLAIM_NOT_WHOLE = 'the claims-register stamp does not count this file\'s pages';
const ALREADY_NAMED = 'the file already has a name in the state-court pattern; it was not read';
const NO_CREDITOR = 'the claim form\'s creditor line was not read';
const AI_NO_CREDITOR = 'the AI read gave no creditor it was sure of';
const AI_UNSURE = 'the AI read could not tell what this is';
const aiFailed = (error) => `the AI read failed (${clip(error || 'error', 60)})`;

// ─────────────────────────────────────────────────────────────
// Pure helpers
// ─────────────────────────────────────────────────────────────

/** A Date as a UTC DATETIME literal ('2026-12-24 15:04:05') — the pool runs UTC. */
function utcSql(date) {
  return new Date(date).toISOString().slice(0, 19).replace('T', ' ');
}

/** '2026-12-21' shifted by whole days, as an ISO date; null for a non-date. */
function shiftIsoDate(iso, days) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso == null ? '' : iso));
  if (!m) return null;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + days);
  return new Date(t).toISOString().slice(0, 10);
}

/** A DATETIME as mysql2 returns it (a Date) or as text ('YYYY-MM-DD HH:MM:SS', UTC) → epoch ms; NaN when unreadable. */
function utcMs(v) {
  if (v instanceof Date) return v.getTime();
  if (typeof v !== 'string' || !v) return NaN;
  return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(v) ? v : `${v.replace(' ', 'T')}Z`);
}

function clip(s, n) {
  const v = String(s == null ? '' : s);
  return v.length > n ? v.slice(0, n) : v;
}

/** At most `max` characters, cut at a word boundary, no dangling punctuation. */
function capAtWord(s, max = TITLE_MAX) {
  const v = String(s == null ? '' : s);
  if (v.length <= max) return v;
  const head = v.slice(0, max + 1);
  const sp = head.lastIndexOf(' ');
  return (sp > 0 ? head.slice(0, sp) : courtDocName.cutText(v, max)).replace(/[ .,;:\-]+$/, '');
}

// Where a docket text stops being the document's title. Every pattern is
// bounded or a literal (linear on any input).
const TITLE_STOPS = [
  / Filed by /i,
  / \(RE:/i,
  / \(related doc/i,                       // "(related document(s) 12)", "(Related Doc # 12)"
  / \(Attachments:/i,
  / \([A-Z][A-Za-z'\-]{0,30}, [A-Z][A-Za-z.'\- ]{0,30}\)\s{0,4}$/,   // the clerk tag that ends an entry: " (Lastname, First)"
  /(?<=[a-z]{3})\. /,                     // a sentence end, not the point inside "U.S. Bank"
];

/**
 * A main document's short title, from its notice's docket text — deterministic:
 * the text up to the first thing that is no longer the title, cleaned for a
 * file name, at most 80 characters. '' when nothing is left.
 */
function ruleTitle(docketText) {
  const src = String(docketText == null ? '' : docketText).replace(/\s+/g, ' ').trim();
  let cut = src.length;
  for (const re of TITLE_STOPS) {
    const m = re.exec(src);
    if (m && m.index < cut) cut = m.index;
  }
  return capAtWord(courtDocName.cleanTitle(src.slice(0, cut)));
}

/**
 * An attachment's title from the notice's list:
 *   "(Attachments: # 1 Brief in Support # 2 Index Of Exhibits)"  →  attNo 2 = "Index Of Exhibits"
 *   "(Attachments: # (1) Exhibit Part 1 # (2) Exhibit Part 2)"   →  attNo 2 = "Exhibit Part 2"
 * '' when the text has no list or the list has no such number.
 */
function attachmentTitle(docketText, attNo) {
  const want = Number(attNo);
  if (attNo == null || attNo === '' || !Number.isInteger(want) || want < 0) return '';
  const src = String(docketText == null ? '' : docketText).replace(/\s+/g, ' ');
  const at = src.search(/\(Attachments:/i);
  if (at === -1) return '';
  // the list ends at the parenthesis that closes it (an item may hold its own pair)
  const rest = src.slice(at + '(Attachments:'.length, at + 4000);
  let depth = 0;
  let end = rest.length;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '(') depth++;
    else if (rest[i] === ')') {
      if (depth === 0) { end = i; break; }
      depth--;
    }
  }
  const list = rest.slice(0, end);
  const marks = [...list.matchAll(/# {0,3}\(?(\d{1,4})\)? /g)];   // "# 1 Brief" and "# (1) Exhibit" are both the court's
  for (let i = 0; i < marks.length; i++) {
    if (Number(marks[i][1]) !== want) continue;
    const from = marks[i].index + marks[i][0].length;
    const to = i + 1 < marks.length ? marks[i + 1].index : list.length;
    return capAtWord(courtDocName.cleanTitle(list.slice(from, to)));
  }
  return '';
}

/**
 * The creditor's name from Official Form 410, read off the form itself: what
 * stands between the printed question "Who is the current creditor?" and the
 * printed caption under its line, "Name of the current creditor" — when that is
 * ONE line of text. Anything else (the answer extracted somewhere else on the
 * page, several lines, no letters) is '' — no guess; the caller has other
 * sources. Linear: one bounded pattern, then index searches on a 400-character
 * window.
 */
function form410Creditor(text) {
  const src = String(text == null ? '' : text);
  const q = /Who is the current\s{1,4}creditor\?/i.exec(src);   // some filers' forms print "Current Creditor"
  if (!q) return '';
  const rest = src.slice(q.index + q[0].length, q.index + q[0].length + 400);
  const end = rest.toLowerCase().indexOf('name of the current creditor');
  if (end === -1) return '';
  let between = rest.slice(0, end);
  let a = 0;
  let b = between.length;
  while (a < b && /[\s_]/.test(between[a])) a++;             // the form's own rule is underscores
  while (b > a && /[\s_]/.test(between[b - 1])) b--;
  between = between.slice(a, b);
  if (!between || /[\r\n]/.test(between)) return '';
  const name = capAtWord(courtDocName.cleanName(between), CREDITOR_MAX);
  return /[A-Za-z]{2}/.test(name) ? name : '';
}

/** What an AI read saw in a file it could not name, as one line for the reviewer. */
function looksLike(answer) {
  const a = answer || {};
  const desc = courtDocName.cleanName(a.description || '');
  if (a.kind === 'not_court') return desc ? `not a court document: ${desc}` : 'not a court document';
  const parts = [courtDocName.cleanName(a.caseNumber || ''), desc].filter(Boolean);
  return parts.length ? `looks like: ${parts.join(' - ')}` : AI_UNSURE;
}

/** The setting as a path: line ends and trailing slashes dropped; LEADING spaces are sort order and stay. */
function inboxPathOf(raw) {
  const v = raw == null ? '' : String(raw).replace(/[\r\n]+$/, '');
  if (v.trim() === '') return '';
  return v.replace(/\/+$/, '');
}

/** The LIKE pattern that finds a case number inside a subject, wildcards inert. */
function subjectLike(caseNumber) {
  return `%${escapeLike(caseNumber)}%`;
}

/** The case number as the court writes it, without the judge's initials: what a notice's subject carries. */
function writtenCaseNumber(caseNumberFull) {
  return String(caseNumberFull == null ? '' : caseNumberFull).replace(/-[A-Za-z]{2,4}$/, '');
}

/**
 * The files of one listing the sweep may look at, oldest first: PDFs only, no
 * folders, nothing modified within the last 120 s (a file with no readable
 * modified time counts as too new).
 */
function pickCandidates(entries, nowMs) {
  const out = [];
  for (const e of Array.isArray(entries) ? entries : []) {
    if (!e || e['.tag'] === 'folder') continue;
    if (typeof e.name !== 'string' || !/\.pdf$/i.test(e.name)) continue;
    if (typeof e.id !== 'string' || !e.id) continue;
    const mod = Date.parse(e.server_modified);
    if (!Number.isFinite(mod) || nowMs - mod < SETTLE_MS) continue;
    out.push({ entry: e, mod });
  }
  out.sort((a, b) => a.mod - b.mod || String(a.entry.name).localeCompare(String(b.entry.name)));
  return out.map((c) => c.entry);
}

/**
 * Is a file the sweep has a row for left alone this time? Filed and duplicate
 * rows always; a review row unless its reason is one a later sweep can cure
 * (the case or its folder now exists, storage answers) AND it has waited 6 h
 * AND has been tried fewer than 12 times. Any other status (moving, error) is
 * left alone too.
 */
function leaveAlone(row, nowMs) {
  if (!row) return false;
  if (row.status !== 'review') return true;
  if (!RETRYABLE.includes(row.reason)) return true;
  if (!(Number(row.attempts) < MAX_ATTEMPTS)) return true;
  const seen = utcMs(row.last_seen_at);
  if (!Number.isFinite(seen)) return true;
  return !(nowMs - seen > RETRY_AFTER_MS);
}

function normLimit(limit) {
  let n = parseInt(limit, 10);
  if (!Number.isFinite(n) || n <= 0) n = DEFAULT_LIMIT;
  return Math.min(n, MAX_LIMIT);
}

const lower = (s) => String(s == null ? '' : s).toLowerCase();
const isDocketFolder = (name) => /^\s{0,4}Docket\b/i.test(String(name));   // lib/courtDocName.pickDocketFolder's own test
const errText = (e) => clip(e && e.message ? e.message : String(e), DETAIL_MAX);

// ─────────────────────────────────────────────────────────────
// Dependencies (each real module required lazily — convention)
// ─────────────────────────────────────────────────────────────

function _deps(deps = {}) {
  return {
    storage: deps.storage || (() => {
      const sources = require('./documentSourceService');   // lazy require (convention)
      return sources.get(sources.configured());
    })(),
    parsePdf: deps.parsePdf || ((buffer, opts) => require('./pdfService').parsePdf(buffer, opts)),   // lazy require (convention)
    resolveCase: deps.resolveCase || ((db, docket) => require('../lib/courtResolve').resolveCase(db, docket)),   // lazy require (convention)
    // The case folder's path from its binding (entity_folders): display form
    // when the sync learned it, else the lowercase one (the provider is
    // case-insensitive). null = unbound or never resolved.
    caseFolder: deps.caseFolder || (async (db, caseId) => {
      const row = await require('./entityFolderService').get(db, { kind: 'case', id: caseId });   // lazy require (convention)
      return folderOf(row);
    }),
    register: deps.register || ((db, o) => require('./documentIngestService').registerWrittenSafe(db, o)),   // lazy require (convention)
    settings: deps.settings || require('./settingsService'),   // lazy require (convention): _deps runs inside sweep
    // the AI read — reached only when court_docs_ai_naming is '1'
    nameDoc: deps.nameDoc || ((db, o) => require('./courtDocNamingService').nameFromText(db, o)),   // lazy require (convention)
    clock: deps.clock || (() => Date.now()),   // read only against a caller's deadlineMs
    // Storage that hands out keys (D5c-2e-3), asked as the mail-attachment
    // filer asks (documentSourceService.duplicateNamesAllowed). The provider
    // was looked up just above, so the question cannot fail here.
    keyed: deps.storage ? deps.keyed === true : require('./documentSourceService').duplicateNamesAllowed(),   // lazy require (convention)
    source: () => deps.source || require('./documentSourceService').configured(),   // lazy require (convention)
    documents: () => deps.documents || require('./documentService'),   // lazy require (convention)
    // the firm's folder template for one case, as names under the case folder
    templateFolders: deps.templateFolders || ((db, caseId) => require('./emailAttachmentFilingService').templateSubfolders(db, caseId)),   // lazy require (convention)
  };
}

/**
 * A case's binding row (entity_folders) as the sweep reads it. `linked`: a
 * folder link is on record; with no path beside it, its location has not been
 * read yet (the documents job resolves links — a link saved today has no path
 * until that runs).
 */
function folderOf(row) {
  const p = row && (row.path_display || row.path_lower);
  return { path: p ? String(p) : null, linked: !!(row && row.human_link) };
}

function joinPath(storage, base, ...segments) {
  if (storage && typeof storage.joinPath === 'function') return storage.joinPath(base, ...segments);
  return [String(base).replace(/\/+$/, ''), ...segments].join('/');
}

// ─────────────────────────────────────────────────────────────
// Storage that hands out keys (D5c-2e-3) — see the header
// ─────────────────────────────────────────────────────────────

// One folder's own entries, { entries, truncated }: the provider's listing, or
// the registry's where the provider lists nothing. The same entry shape either
// way (documentService.listFolder answers Dropbox's).
async function listFolder(db, d, path) {
  if (!d.keyed) return d.storage.list(db, { path }, { recursive: false, max: LIST_MAX });
  const at = typeof d.storage.normalizePath === 'function' ? d.storage.normalizePath(path) : path;   // rows hold the provider's spelling of a path
  return d.documents().listFolder(db, d.source(), at, { recursive: false, limit: LIST_MAX });
}

// Where a file IS now, as an entry with its path (null = no answer): the
// provider's stat, or — where a stat knows no path — the file's `documents`
// row of the configured source. A row that is not active has no place.
async function whereNow(db, d, id) {
  if (!d.keyed) return d.storage.stat(db, id);
  const row = await d.documents().getByExternal(db, d.source(), id);
  if (!row || row.status !== 'active' || !row.path) return null;
  return { '.tag': 'file', id, name: row.name, path_display: row.path, path_lower: row.path_lower };
}

// The first level of the firm's folder template for a case: on such storage a
// folder nothing was filed into is in no row, and the folder pickers offer
// these names too (emailAttachmentFilingService.registryCaseFolders). Best
// effort: none when the template cannot be read.
async function templateTop(db, d, caseId) {
  let names;
  try {
    names = await d.templateFolders(db, caseId);
  } catch (_) {
    names = [];
  }
  return (Array.isArray(names) ? names : []).map((n) => String(n).split('/')[0]).filter(Boolean);
}

// The move on such storage. The name is asked of the registry again (the
// bucket refuses nothing): held, it is given the registry's next free name
// when `rename`, else the move is refused (nameTaken). The provider answers
// the entry at the new path; registering it — the row's place and its case
// link, one transaction — is what moves the file. Throws when any of it did
// not happen; the caller reads the row to learn what did.
async function keyedMove(db, d, key, toPath, name, caseId, rename) {
  const free = await d.documents().freeLogicalPath(db, d.source(), toPath, name, { exceptExternalId: key });
  if (free.path !== toPath && !rename) {
    const e = new Error('the name is already held in that folder');
    e.nameTaken = true;
    throw e;
  }
  const moved = await d.storage.move(db, key, free.path, { autorename: rename });
  const entry = moved && moved.metadata;
  if (!entry || !entry.name || !entry.path_display) throw new Error('the storage did not answer where the file is now');
  const reg = await d.register(db, {
    entry,
    links: caseId ? [{ type: 'case', id: caseId }] : [],
    createdBy: null,                    // a sweep, not a person
    eventSource: 'court_doc_filing',
    atomic: true,
  });
  if (!reg || !reg.ok) throw new Error(`its document record could not be moved: ${(reg && reg.error) || 'error'}`);
  return entry;
}

// A file found at its to_path on such storage: the row there IS the
// registration's commit (place and case link together), so nothing is left to
// register. The entry's claim first, then `filed`: a run that dies between the
// two leaves a `moving` row for the next run, never a filed file whose entry
// names no copy.
async function settleKeyed(db, fileRowId, docketKey, at, nowSql) {
  if (docketKey) await db.query(SQL.setEntryFile, [fileRowId, docketKey]);
  await db.query(SQL.markFiled, [at, nowSql, fileRowId]);
}

// ─────────────────────────────────────────────────────────────
// SQL
// ─────────────────────────────────────────────────────────────

const SQL = Object.freeze({
  existing:
    `SELECT id, inbox_external_id, status, reason, attempts, last_seen_at
       FROM court_doc_files
      WHERE inbox_external_id IN (?)`,
  entryByKey:
    `SELECT e.id, e.file_id, f.status AS file_status, f.content_hash AS file_hash
       FROM court_docket_entries e
       LEFT JOIN court_doc_files f ON f.id = e.file_id
      WHERE e.docket_key = ?
      LIMIT 1`,
  notices:
    `SELECT id, subject, body
       FROM email_log
      WHERE from_email LIKE '%uscourts.gov%'
        AND subject LIKE ?
        AND processed_at BETWEEN ? AND ?
      ORDER BY id DESC
      LIMIT ${NOTICE_MAX}`,
  // never names file_id: an entry's filed copy is set once, by setEntryFile
  upsertEntry:
    `INSERT INTO court_docket_entries
       (docket_key, case_number, doc_no, att_no, case_id, notice_email_log_id, docket_text, filed_date)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) AS new
     ON DUPLICATE KEY UPDATE
       case_id             = COALESCE(court_docket_entries.case_id, new.case_id),
       notice_email_log_id = COALESCE(court_docket_entries.notice_email_log_id, new.notice_email_log_id),
       docket_text         = COALESCE(court_docket_entries.docket_text, new.docket_text),
       filed_date          = COALESCE(court_docket_entries.filed_date, new.filed_date)`,
  setEntryFile:
    'UPDATE court_docket_entries SET file_id = ? WHERE docket_key = ? AND file_id IS NULL',
  upsertFile:
    `INSERT INTO court_doc_files
       (inbox_external_id, source, content_hash, size_bytes, original_name, from_path,
        status, reason, detail, docket_key, case_id, title, title_source, filed_name, to_path,
        attempts, last_seen_at)
     VALUES (?, 'folder', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?) AS new
     ON DUPLICATE KEY UPDATE
       content_hash  = new.content_hash,
       size_bytes    = new.size_bytes,
       original_name = new.original_name,
       from_path     = new.from_path,
       status        = new.status,
       reason        = new.reason,
       detail        = new.detail,
       docket_key    = new.docket_key,
       case_id       = new.case_id,
       title         = new.title,
       title_source  = new.title_source,
       filed_name    = new.filed_name,
       to_path       = new.to_path,
       attempts      = court_doc_files.attempts + 1,
       last_seen_at  = new.last_seen_at`,
  fileId:
    'SELECT id FROM court_doc_files WHERE inbox_external_id = ? LIMIT 1',
  markFiled:
    "UPDATE court_doc_files SET status = 'filed', reason = NULL, to_path = ?, filed_at = ? WHERE id = ? AND status = 'moving'",
  markReview:
    "UPDATE court_doc_files SET status = 'review', reason = ?, detail = ?, last_seen_at = ? WHERE id = ? AND status = 'moving'",
  moving:
    `SELECT id, inbox_external_id, from_path, to_path, docket_key, case_id
       FROM court_doc_files
      WHERE status = 'moving'
      ORDER BY id
      LIMIT ${RECONCILE_MAX}`,
});

// ─────────────────────────────────────────────────────────────
// Evaluate: one file → a plan. Reads only.
// ─────────────────────────────────────────────────────────────

/** The notice of electronic filing for one docket entry, or null. */
async function findNotice(db, stamp, cache) {
  const from = shiftIsoDate(stamp.filed, -2);
  const to = shiftIsoDate(stamp.filed, 20);
  const written = writtenCaseNumber(stamp.caseNumberFull);
  if (!from || !to || !written) return null;
  const mainKey = courtDocName.docketKey({ caseNumber: stamp.caseNumber, docNo: stamp.docNo });   // a notice names the entry, never an attachment
  // email_log has no index this can use (a full read, ~0.1 s at 55k rows), and
  // one entry's attachments all ask the same question: asked once per sweep.
  const params = [subjectLike(written), `${from} 00:00:00`, `${to} 23:59:59`];
  const ck = params.join('|');
  let bare = null;
  let rows = cache && cache.get(ck);
  if (!rows) {
    [rows] = await db.query(SQL.notices, params);
    if (cache) cache.set(ck, rows || []);
  }
  for (const r of rows || []) {
    const nef = courtDocName.parseNef(r.body);
    if (!nef.docNo || courtDocName.docketKey({ caseNumber: nef.caseNumber, docNo: nef.docNo }) !== mainKey) continue;
    // An entry can have several notices, and the clerk's "edited" one carries
    // no docket text: the newest notice WITH text is the entry's, a textless
    // one only when there is no other.
    if (nef.docketText) return { id: r.id, docketText: nef.docketText };
    if (!bare) bare = { id: r.id, docketText: null };
  }
  return bare;
}

/**
 * The title for the file name.
 *
 * AI TITLE SEAM (a later slice): a model-written title goes HERE, between the
 * notice lookup and the rule — it would return { title, titleSource: 'ai' }
 * and fall through to the rule on any failure. Nothing here calls a model.
 */
function chooseTitle(stamp, notice) {
  const text = notice && notice.docketText;
  const title = text ? (stamp.attNo == null ? ruleTitle(text) : attachmentTitle(text, stamp.attNo)) : '';
  if (title) return { title, titleSource: 'rule' };
  // No title is not filed under a made-up one: the file waits (no_notice,
  // retried — the notice may not be in yet) and then for a person.
  return { title: null, detail: text ? NO_TITLE : NO_NOTICE };
}

/** One AI read; a throw is an answer too — { ok:false } — so a read can never fail the sweep. */
async function readDoc(db, d, doc) {
  try {
    const res = await d.nameDoc(db, doc);
    return res && typeof res === 'object' ? res : { ok: false, error: 'error' };
  } catch (e) {
    return { ok: false, error: 'error' };
  }
}

/**
 * A file with no court stamp, read by AI: a plan that is always a review.
 * named_unfiled when a state-court paper was read with confidence and its case
 * number has a shape this code knows (work.rawCase — the sweep settles ONE
 * spelling per case once every file is read: finishProposal); else no_stamp
 * with what the read saw. Nothing in the answer can make a federal name.
 */
async function proposeName(db, d, doc, fileName) {
  // A name that already follows the state convention is a person's (or an
  // earlier run's) work: it is kept as the proposal and the file is not read —
  // a second read words the same paper differently, and has dated one differently.
  const kept = courtDocName.parseStateFileName(fileName);
  if (kept) {
    return {
      plan: {
        action: 'review', reason: 'named_unfiled', detail: ALREADY_NAMED,
        title: kept.description, titleSource: 'human', proposedName: fileName,
        proposal: { kind: 'state', court: null, parties: null, caseNumber: kept.caseNumber, date: kept.date, description: kept.description },
      },
      work: {},
    };
  }
  const noStamp = (detail) => ({ plan: { action: 'review', reason: 'no_stamp', detail: clip(detail, DETAIL_MAX) }, work: {} });
  const res = await readDoc(db, d, doc);
  if (!res.ok) return noStamp(aiFailed(res.error));
  const a = res.answer || {};
  const title = capAtWord(courtDocName.cleanTitle(a.description || ''));
  const state = a.kind === 'state' || a.kind === 'state_appeals';
  if (state && a.confidence === 'high' && a.caseNumber && courtDocName.yymmdd(a.date) && title) {
    const appeals = a.kind === 'state_appeals' ? courtDocName.appealsCaseNumber(a.caseNumber) : null;
    if (appeals || courtDocName.stateCaseParts(a.caseNumber)) {
      const where = [a.court, a.parties].map((v) => courtDocName.cleanName(v || '')).filter(Boolean).join(' — ');
      return {
        plan: {
          action: 'review', reason: 'named_unfiled', ...(where ? { detail: clip(where, DETAIL_MAX) } : {}),
          title, titleSource: 'ai',
          proposal: { kind: a.kind, court: a.court || null, parties: a.parties || null, caseNumber: appeals, date: a.date, description: title },
        },
        work: { rawCase: appeals ? null : a.caseNumber, fallback: looksLike(a) },
      };
    }
  }
  return noStamp(looksLike(a));
}

/**
 * A proposal with its case number settled: `unified` is lib/courtDocName
 * unifyStateCaseNumbers over every proposal of the sweep. A number no spelling
 * could be settled for (its only suffix an OCR slip) is no proposal: no_stamp.
 */
function finishProposal(plan, work, unified) {
  if (plan.proposedName) return plan;   // kept from the file's own name
  const caseNumber = plan.proposal.caseNumber || (work.rawCase != null ? unified.get(work.rawCase) : null) || null;
  const proposedName = caseNumber
    ? courtDocName.stateFileName({ caseNumberFull: caseNumber, filed: plan.proposal.date, title: plan.proposal.description })
    : null;
  if (!proposedName) return { action: 'review', reason: 'no_stamp', detail: clip(work.fallback, DETAIL_MAX) };
  return { ...plan, proposedName, proposal: { ...plan.proposal, caseNumber } };
}

/**
 * A proof of claim's creditor: { creditor, titleSource } or { creditor:null,
 * detail }. `creditors` remembers, for this sweep, the name each claim was
 * given, so a claim's attachments are named as the claim is.
 */
async function claimCreditor(db, d, stamp, doc, { aiNaming, creditors }) {
  const ck = `${stamp.caseNumber}#${stamp.claimNo}`;
  // the form's own line outranks an AI read: it replaces one remembered earlier
  const took = (creditor, titleSource) => {
    const had = creditors.get(ck);
    if (!had || (had.titleSource === 'ai' && titleSource === 'rule')) creditors.set(ck, { creditor, titleSource });
    return { creditor, titleSource };
  };
  const printed = form410Creditor(doc.text);
  if (printed) return took(printed, 'rule');
  if (creditors.has(ck)) return creditors.get(ck);
  if (!aiNaming) return { creditor: null, detail: NO_CREDITOR };
  const res = await readDoc(db, d, doc);
  if (!res.ok) return { creditor: null, detail: aiFailed(res.error) };
  const a = res.answer || {};
  const name = a.confidence === 'high' ? capAtWord(courtDocName.cleanName(a.creditor || ''), CREDITOR_MAX) : '';
  if (!/[A-Za-z]{2}/.test(name)) return { creditor: null, detail: AI_NO_CREDITOR };
  return took(name, 'ai');
}

async function evaluate(db, d, file, { inbox, planned, notices, aiNaming, creditors }) {
  const review = (reason, detail, more = {}) => ({
    plan: { action: 'review', reason, ...(detail ? { detail: clip(detail, DETAIL_MAX) } : {}), ...more },
    work: {},
  });
  let hash = typeof file.content_hash === 'string' && file.content_hash ? file.content_hash : null;

  // 1. the bytes and their text
  if (Number(file.size) > MAX_BYTES) return review('too_large');
  let buffer;
  let metadata;
  try {
    ({ buffer, metadata } = (await d.storage.download(db, file.id)) || {});
  } catch (e) {
    return review('storage_error', errText(e));
  }
  // The registry's listing carries no content hash; the download's own answer
  // does. Kept on the entry: the file row of a review is written from it.
  if (d.keyed && !hash && metadata && typeof metadata.content_hash === 'string' && metadata.content_hash) {
    hash = metadata.content_hash;
    file.content_hash = hash;
  }
  if (!buffer) return review('storage_error', 'the download returned no bytes');
  if (buffer.length === 0) return review('empty_file');   // a download that saved nothing (three in the real folder, 2026-12-24): never cured by waiting
  if (buffer.length > MAX_BYTES) return review('too_large');
  let text;
  let totalPages;
  try {
    const parsed = await d.parsePdf(buffer, {});
    text = parsed && parsed.text;
    totalPages = parsed && parsed.totalPages;
  } catch (e) {
    return review('parse_failed', errText(e));
  }

  // 2. which docket entry — or which proof of claim — it is
  const doc = { text, buffer, totalPages };
  const which = courtDocName.pickStamp(text, { totalPages });
  if (which.kind === 'both') return review('mixed', BOTH_STAMPS);
  const isClaim = which.kind === 'claim';
  const stamp = isClaim ? which.claim : which.ecf;
  if (!stamp) return aiNaming ? proposeName(db, d, doc, file.name) : review('no_stamp');
  const docketKey = isClaim ? courtDocName.claimKey(stamp) : courtDocName.docketKey(stamp);
  // A claim stamp that does not count THIS file's pages does not say the file
  // is that claim: a claim attached to an unstamped paper as an exhibit reads
  // the same. Never filed, never named, never read for a creditor.
  if (isClaim && !stamp.whole) return review('mixed', CLAIM_NOT_WHOLE, docketKey ? { docketKey } : {});
  if (stamp.mixed) return review('mixed', null, docketKey ? { docketKey } : {});
  if (!docketKey) return review('no_stamp', 'the stamp gives no docket key');

  // 3. whose case
  const found = await d.resolveCase(db, stamp.caseNumberFull);
  if (!found || !found.found) return review('no_case', null, { docketKey });
  const caseId = found.case_id;
  const known = { docketKey, caseId };

  // 4. already filed? (the table's claim, then this sweep's own plans — a dry run writes no claim)
  const [[entry]] = await db.query(SQL.entryByKey, [docketKey]);
  const prior = entry && entry.file_id != null && entry.file_status === 'filed'
    ? { hash: entry.file_hash || null }
    : (planned.has(docketKey) ? planned.get(docketKey) : null);
  if (prior) {
    if (hash && prior.hash && prior.hash === hash) {
      return {
        plan: { action: 'duplicate', reason: 'already_filed', ...known, toPath: joinPath(d.storage, inbox, ALREADY_FILED, file.name) },
        work: { stamp, hash },
      };
    }
    return review('key_taken', null, known);
  }

  // 5. its title — a claim's is its creditor
  let notice = null;
  let t;
  let creditor = null;
  if (isClaim) {
    const c = await claimCreditor(db, d, stamp, doc, { aiNaming, creditors });
    if (!c.creditor) return review('no_creditor', c.detail, known);
    creditor = c.creditor;
    t = { title: `Proof of Claim - ${creditor}`, titleSource: c.titleSource };
  } else {
    notice = await findNotice(db, stamp, notices);
    t = chooseTitle(stamp, notice);
    if (!t.title) return review('no_notice', t.detail, known);
  }

  // 6. where it goes
  const folder = (await d.caseFolder(db, caseId)) || {};
  const casePath = folder.path || null;
  // The sweep never CREATES a case folder. A case with no folder on record is
  // not a case with no folder: 8 of the 9 adversary proceedings live in an
  // "Adversary - …" subfolder of the debtor's bankruptcy folder that no record
  // names (2026-12-24), and making one from the template would start a second
  // home for the same case. It waits (retryable) until the case has its folder.
  if (!casePath) return review('no_case_folder', folder.linked ? LINK_UNREAD : null, known);
  let children;
  try {
    children = await listFolder(db, d, casePath);
  } catch (e) {
    return review('storage_error', errText(e), known);
  }
  const folders = (children.entries || []).filter((e) => e && e['.tag'] === 'folder');
  if (d.keyed) {
    // a template folder no row passes through yet: the registry's spelling wins
    for (const name of await templateTop(db, d, caseId)) {
      if (!folders.some((e) => lower(e.name) === lower(name))) folders.push({ '.tag': 'folder', name });
    }
  }
  const picked = courtDocName.pickDocketFolder(folders.map((e) => e.name), stamp.caseNumber);
  let destFolder;
  let createFolder = false;
  if (picked != null) {
    const hit = folders.find((e) => e.name === picked);
    destFolder = hit.path_display || joinPath(d.storage, casePath, picked);
  } else if (children.truncated || folders.some((e) => isDocketFolder(e.name))) {
    return review('docket_folder_ambiguous', children.truncated ? 'the case folder listing was cut short' : null, known);
  } else {
    destFolder = joinPath(d.storage, casePath, `Docket - ${stamp.caseNumber}`);
    createFolder = true;
  }

  // 7. its name, and that the name is free
  const filedName = isClaim
    ? courtDocName.claimFileName({ caseNumber: stamp.caseNumber, claimNo: stamp.claimNo, part: stamp.part, creditor })
    : courtDocName.ecfFileName({ caseNumber: stamp.caseNumber, docNo: stamp.docNo, attNo: stamp.attNo, title: t.title });
  if (!filedName) return review('no_name', null, known);
  const named = { ...known, title: t.title, titleSource: t.titleSource, filedName };
  if (d.keyed) {
    // the registry says whether the name is held — in a folder no row is in yet, too
    const want = joinPath(d.storage, destFolder, filedName);
    let free;
    try {
      free = await d.documents().freeLogicalPath(db, d.source(), want, filedName, { exceptExternalId: file.id });
    } catch (e) {
      return review('storage_error', errText(e), known);
    }
    if (!free || free.path !== want) return review('name_taken', null, named);
  } else if (!createFolder) {
    let there;
    try {
      there = await d.storage.list(db, { path: destFolder }, { recursive: false, max: LIST_MAX });
    } catch (e) {
      return review('storage_error', errText(e), known);
    }
    if ((there.entries || []).some((e) => e && lower(e.name) === lower(filedName))) {
      return review('name_taken', null, named);
    }
  }

  return {
    plan: { action: 'file', ...named, toPath: joinPath(d.storage, destFolder, filedName) },
    work: {
      stamp, hash, notice, destFolder, createFolder,
      // the court_docket_entries row: a claim is no docket document, so doc_no is 0 and the Part is its att_no
      entry: isClaim
        ? { caseNumber: stamp.caseNumber, docNo: 0, attNo: stamp.part, filed: stamp.filed }
        : { caseNumber: stamp.caseNumber, docNo: stamp.docNo, attNo: stamp.attNo, filed: stamp.filed },
    },
  };
}

// ─────────────────────────────────────────────────────────────
// Apply (live only)
// ─────────────────────────────────────────────────────────────

async function writeFileRow(db, file, plan, work, status, nowSql) {
  await db.query(SQL.upsertFile, [
    file.id,
    (work && work.hash) || (typeof file.content_hash === 'string' && file.content_hash) || null,
    file.size == null ? null : Number(file.size),
    clip(file.name, 255),
    file.path_display || file.path_lower || null,
    status,
    status === 'moving' ? null : (plan.reason || null),
    plan.detail ? clip(plan.detail, DETAIL_MAX) : null,
    plan.docketKey || null,
    plan.caseId == null ? null : String(plan.caseId),
    plan.title || null,
    plan.titleSource || null,
    plan.filedName || plan.proposedName || null,   // a proposal's name is recorded, never given
    plan.toPath || null,
    nowSql,
  ]);
  const [[row]] = await db.query(SQL.fileId, [file.id]);
  if (!row) throw new Error(`courtDocFilingService: no court_doc_files row for ${file.id} after its write`);
  return row.id;
}

async function registerFiled(db, d, entry, caseId) {
  if (!entry || entry['.tag'] === 'folder') return;
  await d.register(db, {
    entry,
    links: caseId ? [{ type: 'case', id: caseId }] : [],
    createdBy: null,                    // a sweep, not a person
    eventSource: 'court_doc_filing',
  });
}

/** Carry a plan out; returns the plan as it ended (a failed move ends as review / storage_error). */
async function apply(db, d, file, plan, work, { inbox, now }) {
  const nowSql = utcSql(now);

  if (plan.action === 'review') {
    await writeFileRow(db, file, plan, work, 'review', nowSql);
    return plan;
  }

  if (plan.action === 'duplicate') {
    let moved;
    try {
      await d.storage.ensureFolder(db, { path: joinPath(d.storage, inbox, ALREADY_FILED) });
      moved = d.keyed
        ? { metadata: await keyedMove(db, d, file.id, plan.toPath, file.name, null, true) }
        : await d.storage.move(db, file.id, plan.toPath, { autorename: true });   // a second copy of the same bytes may share a name
    } catch (e) {
      const failed = { action: 'review', reason: 'storage_error', detail: errText(e), docketKey: plan.docketKey, caseId: plan.caseId };
      await writeFileRow(db, file, failed, work, 'review', nowSql);
      return failed;
    }
    const at = moved && moved.metadata && (moved.metadata.path_display || moved.metadata.path_lower);
    const done = at ? { ...plan, toPath: at } : plan;
    await writeFileRow(db, file, done, work, 'duplicate', nowSql);
    return done;
  }

  // action 'file': the entry, the `moving` row, the move, then `filed`
  const { entry, notice } = work;
  await db.query(SQL.upsertEntry, [
    plan.docketKey, entry.caseNumber, entry.docNo, entry.attNo == null ? null : entry.attNo,
    String(plan.caseId), notice ? notice.id : null, notice ? (notice.docketText || null) : null, entry.filed || null,
  ]);
  const fileRowId = await writeFileRow(db, file, plan, work, 'moving', nowSql);
  let moved;
  try {
    if (work.createFolder) await d.storage.ensureFolder(db, { path: work.destFolder });
    moved = d.keyed
      ? { metadata: await keyedMove(db, d, file.id, plan.toPath, plan.filedName, plan.caseId, false) }
      : await d.storage.move(db, file.id, plan.toPath, { autorename: false });
  } catch (e) {
    // A move that failed may still have HAPPENED (the provider applied it and
    // the answer was lost). Where the file is now decides, not the error.
    const detail = errText(e);
    let now_ = null;
    try { now_ = await whereNow(db, d, file.id); } catch (_) { now_ = null; }
    const at_ = lower(now_ && (now_.path_lower || now_.path_display));
    if (at_ && at_ === lower(plan.toPath)) {
      moved = { metadata: now_ };                                   // it moved: finish as filed
    } else if (at_ && at_ === lower(file.path_lower || file.path_display)) {
      const reason = e && e.nameTaken ? 'name_taken' : 'storage_error';   // nameTaken: keyedMove's refusal only
      await db.query(SQL.markReview, [reason, detail, nowSql, fileRowId]);
      return { ...plan, action: 'review', reason, detail };
    } else {
      // unknown: the row stays `moving` and the next run's reconcile settles it
      return { ...plan, action: 'review', reason: 'move_unconfirmed', detail };
    }
  }
  const meta = (moved && moved.metadata) || null;
  const at = (meta && (meta.path_display || meta.path_lower)) || plan.toPath;
  if (d.keyed) {
    await settleKeyed(db, fileRowId, plan.docketKey, at, nowSql);
    return at === plan.toPath ? plan : { ...plan, toPath: at };
  }
  await db.query(SQL.markFiled, [at, nowSql, fileRowId]);
  await db.query(SQL.setEntryFile, [fileRowId, plan.docketKey]);
  await registerFiled(db, d, meta, plan.caseId);
  return at === plan.toPath ? plan : { ...plan, toPath: at };
}

/**
 * Rows an earlier run left `moving` (it died between the move and the `filed`
 * write). The provider says where the file is now (on storage that hands out
 * keys, the file's `documents` row does): at to_path → filed; still at
 * from_path → back to review (move_unconfirmed, retried later); anywhere else,
 * or no answer → the row is left as it is.
 */
async function reconcileMoving(db, d, now) {
  const out = { filed: 0, review: 0, left: 0 };
  const nowSql = utcSql(now);
  const [rows] = await db.query(SQL.moving);
  for (const r of rows || []) {
    let meta;
    try {
      meta = await whereNow(db, d, r.inbox_external_id);
    } catch (_) {
      out.left++;
      continue;
    }
    const at = lower(meta && (meta.path_lower || meta.path_display));
    if (at && r.to_path && at === lower(r.to_path) && d.keyed) {
      await settleKeyed(db, r.id, r.docket_key, r.to_path, nowSql);
      out.filed++;
    } else if (at && r.to_path && at === lower(r.to_path)) {
      await db.query(SQL.markFiled, [r.to_path, nowSql, r.id]);
      if (r.docket_key) await db.query(SQL.setEntryFile, [r.id, r.docket_key]);
      await registerFiled(db, d, meta, r.case_id);
      out.filed++;
    } else if (at && r.from_path && at === lower(r.from_path)) {
      await db.query(SQL.markReview, ['move_unconfirmed', null, nowSql, r.id]);
      out.review++;
    } else {
      out.left++;
    }
  }
  return out;
}

// ─────────────────────────────────────────────────────────────
// The sweep
// ─────────────────────────────────────────────────────────────

async function runSweep(db, d, { live, forcedDryRun, inbox, limit, now, skip, aiNaming, deadlineMs }) {
  const nowMs = new Date(now).getTime();
  const out = {
    ok: true, dryRun: !live, forcedDryRun, inbox, seen: 0, considered: 0,
    results: [], counts: { file: 0, duplicate: 0, review: 0 },
  };
  if (live) out.reconciled = await reconcileMoving(db, d, now);

  const listing = await listFolder(db, d, inbox);
  const entries = (listing && listing.entries) || [];
  out.seen = entries.length;
  if (listing && listing.truncated) out.truncated = true;   // more than the listing cap: the rest waits for later sweeps
  // The registry cuts a listing by name, so the files left out are the same
  // ones every time until a listed one is filed: said as files still to look at.
  if (d.keyed && out.truncated) out.more = true;
  const candidates = pickCandidates(entries, nowMs);
  if (!candidates.length) return out;

  const [rows] = await db.query(SQL.existing, [candidates.map((e) => e.id)]);
  const rowOf = new Map((rows || []).map((r) => [String(r.inbox_external_id), r]));
  const planned = new Map();   // docket key → { hash } of a file this sweep planned to file
  const notices = new Map();   // one email_log read per (case, window) per sweep
  const creditors = new Map(); // case#claim → the creditor a document of that claim was named with
  const proposals = [];        // named_unfiled plans, finished once every file has been read
  const resultOf = (file, ended) => {
    const { detail, ...rest } = ended;
    return { name: file.name, externalId: file.id, ...rest, ...(detail ? { detail } : {}), applied: live };
  };

  for (const file of candidates) {
    if (skip.has(file.id)) continue;
    if (leaveAlone(rowOf.get(file.id), nowMs)) continue;
    if (out.considered >= limit) { out.more = true; break; }   // a file this sweep would have looked at is left
    if (deadlineMs != null && d.clock() >= deadlineMs) { out.more = true; break; }   // out of time: the same thing
    out.considered++;
    const { plan, work } = await evaluate(db, d, file, { inbox, planned, notices, aiNaming, creditors });
    if (plan.reason === 'named_unfiled') {
      proposals.push({ file, plan, work, at: out.results.length });
      out.results.push(null);
      out.counts.review++;
      continue;
    }
    const ended = live ? await apply(db, d, file, plan, work, { inbox, now }) : plan;
    if (ended.action === 'file') planned.set(ended.docketKey, { hash: work.hash || null });
    out.counts[ended.action]++;
    out.results.push(resultOf(file, ended));
  }

  // One spelling per state case across the sweep, then the proposals' rows.
  if (proposals.length) {
    const unified = courtDocName.unifyStateCaseNumbers(proposals.map((p) => p.work.rawCase).filter((v) => v != null));
    for (const p of proposals) {
      const plan = finishProposal(p.plan, p.work, unified);
      const ended = live ? await apply(db, d, p.file, plan, {}, { inbox, now }) : plan;
      out.results[p.at] = resultOf(p.file, ended);
    }
  }
  return out;
}

/**
 * One sweep of the to-sort folder.
 *
 * @param {object} db    the tenant's pool (or one connection)
 * @param {object} [o]   { dryRun = true, limit = 25 (≤ 100), now = new Date(),
 *                         skip = [] — external ids to pass over (paging a dry run),
 *                         deadlineMs — epoch ms: no file is started at or after it }
 * @param {object} [deps] test seams (header)
 * @returns {Promise<object>}
 *   { ok:false, reason:'no_inbox_path' }                    the folder is not set — nothing touched
 *   { ok:true, skipped:'busy' }                             another sweep holds the lock
 *   { ok:true, dryRun, forcedDryRun, inbox, seen, considered,
 *     results:[{ name, externalId, action, reason?, detail?, docketKey?, caseId?,
 *                title?, titleSource?, filedName?, toPath?,
 *                proposedName?, proposal?:{ kind, court, parties, caseNumber, date, description },
 *                applied }],                                 proposedName / proposal: named_unfiled only
 *     counts:{ file, duplicate, review }, more?, reconciled? }
 *   more: true — the limit, or deadlineMs, stopped the sweep with files still to look at
 *   (on storage that hands out keys, also: the folder's listing was cut).
 *   reconciled: only in a live run.
 *   forcedDryRun: the filing switch is not '1', so this run could only report.
 */
async function sweep(db, { dryRun = true, limit = DEFAULT_LIMIT, now = new Date(), skip, deadlineMs } = {}, deps = {}) {
  const d = _deps(deps);
  const inbox = inboxPathOf(await d.settings.getSetting(db, KEY_INBOX));
  if (!inbox) return { ok: false, reason: 'no_inbox_path' };
  const enabled = (await d.settings.getSetting(db, KEY_ENABLED)) === '1';
  const live = enabled && dryRun === false;
  const aiNaming = (await d.settings.getSetting(db, KEY_AI_NAMING)) === '1';
  const skipIds = new Set((Array.isArray(skip) ? skip : []).filter((v) => typeof v === 'string' && v).slice(0, SKIP_MAX));

  const pinned = typeof db.getConnection === 'function';
  const conn = pinned ? await db.getConnection() : db;
  let lock = null;
  let discard = false;
  try {
    try {
      lock = await dbLock.acquire(conn, LOCK_BASE, 0, { alias: 'got' });
    } catch (err) {
      if (err && err.dbLockMayBeHeld) discard = true;
      throw err;
    }
    if (!lock.granted) return { ok: true, skipped: 'busy' };
    const deadline = typeof deadlineMs === 'number' && Number.isFinite(deadlineMs) ? deadlineMs : null;
    return await runSweep(db, d, { live, forcedDryRun: !enabled, inbox, limit: normLimit(limit), now, skip: skipIds, aiNaming, deadlineMs: deadline });
  } finally {
    try {
      await dbLock.release(conn, lock);
    } catch (err) {
      discard = true;
      console.warn(`[court-docs] the sweep lock was not released cleanly: ${err && err.message}`);
    }
    if (pinned) {
      // a connection that may still hold the lock is closed, which frees it
      if (discard && typeof conn.destroy === 'function') conn.destroy();
      else conn.release();
    }
  }
}

module.exports = {
  sweep,
  // pure helpers (tests)
  ruleTitle, attachmentTitle, capAtWord, folderOf, inboxPathOf, subjectLike, writtenCaseNumber,
  pickCandidates, leaveAlone, utcSql, utcMs, shiftIsoDate, form410Creditor, looksLike, finishProposal,
  KEY_ENABLED, KEY_INBOX, KEY_AI_NAMING, LOCK_BASE, RETRYABLE, MAX_BYTES, SQL,
};
