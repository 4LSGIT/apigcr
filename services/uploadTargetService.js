// services/uploadTargetService.js
//
/**
 * CLIENT UPLOAD TARGET — where a client's document upload lands in Dropbox.
 *
 * The client-upload twin of esignFilingService's fallback ladder (2026-08),
 * shared by BOTH client upload surfaces so they cannot drift:
 *
 *   routes/api.checklists.js       POST /api/public/get-upload-link  (docReq)
 *   services/portalDocsService.js  createUploadLink                  (portal)
 *
 * ── THE LADDER (issueClientUploadLink) ──────────────────────────────────────
 *   1. case with a live folder link (its entity_folders binding) → temp upload link into
 *      <case folder>/Client Uploads (unchanged legacy behavior). On storage
 *      without human links (D5c-2c) the binding is its stored path, and a
 *      case folder made by rung 2 raises no task. The two client surfaces
 *      pass `client` (D5c-2d): there the size limit is signed into the URL
 *      and the folder's path is left out of what the browser is handed
 *      (services/clientUploadKeyService.js registers the file by its key).
 *   2. case with NO folder link → caseService.ensureCaseDropboxFolder (the
 *      same stage-aware creator that intake, the case-page repair button and
 *      the e-sign filing ladder use), then (1). A successful auto-create
 *      ALWAYS raises a staff task — some unlinked cases have a hand-made
 *      folder that was simply never linked, and a silently-created duplicate
 *      next to the real one is worse than the task. Idempotent per case: the
 *      first file of a batch pays for the create; the rest see the link
 *      set and take rung 1 (both upload pages loop files sequentially).
 *   3. dead/revoked link, link-is-a-file, or auto-create failure → temp link
 *      into the UNSORTED CLIENT UPLOADS folder (app_settings
 *      'dropbox_unsorted_uploads_path', default below), in a per-case
 *      subfolder "{case_id} - {lfm name}" so a batch stays together and
 *      drag-moves in one gesture. (The e-sign ladder prefixes loose FILE
 *      names instead — deliberate divergence: e-sign files one document at a
 *      time, clients upload batches.) No explicit folder create: a temp
 *      link's commit creates missing parents at upload time, which saves a
 *      Dropbox call per file.
 *   4. everything failed (Dropbox unreachable) → throws; the callers keep
 *      their existing client-facing error responses.
 *
 * A client therefore ALWAYS has a way to upload while Dropbox is reachable —
 * the old "No Dropbox folder linked to this case" dead end is gone.
 *
 * ── COMPLETE-TIME INSPECTION (inspectUploadDestination) ─────────────────────
 * Link issuance (per file) and upload-complete (per batch) are separate HTTP
 * moments, and nothing trustworthy travels between them through the client.
 * So the completion notification re-derives placement server-side:
 * folder link set AND resolvable → the batch went to the case folder;
 * otherwise it went to unsorted. One shared-link metadata call per completed
 * batch; the rare link-died-mid-batch race resolves to the truthful side at
 * the moment the wording is built. Runs in the callers' post-200 side-effect
 * phase, so the client never waits on it.
 *
 * ── TASKS (best-effort, never block an upload) ──────────────────────────────
 * Assignee = first usable id in office_alerts_to
 * (esignAlertService.resolveAlertAssignee — the firm-wide alert roster).
 * tasks.task_source = 'client_upload'.
 *   rung 2 → "no folder was linked so one was created here {link}; merge +
 *            re-link if a hand-made folder already existed" (once, at create)
 *   rung 3 → "files landed in the unsorted folder {link}; move them" —
 *            raised by the complete handlers via raiseUnsortedUploadTask,
 *            once per batch and only AFTER files actually arrived (a client
 *            who fetches links but never uploads must not page staff).
 */

'use strict';

const sources = require('./documentSourceService');

/** The storage provider the firm's documents live in (D2 makes this a per-tenant setting). */
const storage = () => sources.get(sources.configured());   // D3e: the configured provider (app_settings storage_provider)
const entityFolders = () => require('./entityFolderService');   // deferred require (convention); D3b-1: the case folder's binding
const taskService    = require('./taskService');
const { getSetting } = require('./settingsService');
const { resolveAlertAssignee } = require('./esignAlertService');

/**
 * Where client uploads land when no case folder exists or can be made.
 * Overridable without a deploy via app_settings — LEADING SPACES ARE
 * SIGNIFICANT (the firm's manual-sort convention) and are preserved; only
 * trailing CR/LF from a sloppy settings edit is stripped.
 */
const UNSORTED_PATH_KEY     = 'dropbox_unsorted_uploads_path';
const DEFAULT_UNSORTED_PATH = require('../lib/storageDefaults').STORAGE_DEFAULTS.dropbox_unsorted_uploads_path;   // D2: the literal lives in ONE place — the IMPLICIT tenant's; writers ask storageDefault()

/** Subfolder under the case folder — the legacy destination, unchanged. */
const SUBFOLDER = 'Client Uploads';

/** tasks.task_source — marks these as machine-pushed. varchar(50). */
const TASK_SOURCE = 'client_upload';

// taskService.createTask THROWS above these rather than truncating (sql_mode
// is not strict). Clip so a task is never lost to a long name.
const MAX_TITLE = 100;
const MAX_DESC  = 1000;

// tasks.task_link_id is varchar(20); over-length ids would truncate silently
// (see esignAlertService.MAX_TASK_LINK_ID rationale). Real case ids are ~8
// chars — this is a tripwire, not an expectation.
const MAX_TASK_LINK_ID = 20;

/**
 * Characters Dropbox rejects in a name (esignFilingService convention). The
 * per-case subfolder name is GENERATED, so the firm's leading-space sort
 * convention does not apply — it gets trimmed.
 */
// eslint-disable-next-line no-control-regex
const ILLEGAL_IN_NAME = /[/\\:*?"<>|\u0000-\u001f]/g;

/** Sanitize one generated path segment. */
function _sanitizeSegment(s, max) {
  const cleaned = String(s == null ? '' : s)
    .replace(ILLEGAL_IN_NAME, '-')
    .replace(/\s+/g, ' ')
    .trim()
    // A path SEGMENT may not end in '.' or ' '. Windows silently drops both
    // when creating the entry, so the Dropbox desktop client and the web app
    // disagree about the folder's name and the sync loops. Only relevant since
    // org contacts arrived — 'Legacy Signature Properties, Inc.' is a legal
    // entity name and its trailing period is deliberate everywhere EXCEPT
    // here, at the last component of a path. Truncation below can expose a new
    // trailing '.' too, so this also runs after the slice.
    .replace(/[. ]+$/, '');
  const base = cleaned || 'Unknown';
  return base.length <= max ? base : base.slice(0, max).trim().replace(/[. ]+$/, '');
}

/** Clip to `max`, marking the cut (esignAlertService convention). */
function _clip(s, max) {
  const str = String(s == null ? '' : s);
  if (str.length <= max) return str;
  return `${str.slice(0, max - 14)}…(truncated)`;
}

/** The unsorted base path — settings value or the default. Never throws. */
async function _unsortedBasePath(db) {
  let path = null;
  try {
    const raw = await getSetting(db, UNSORTED_PATH_KEY);
    // Trailing CR/LF only — leading/embedded spaces are the firm's sort
    // convention and must survive a settings round-trip untouched.
    if (raw != null && String(raw).replace(/[\r\n]+$/, '') !== '') {
      path = String(raw).replace(/[\r\n]+$/, '');
    }
  } catch (err) {
    console.warn(`[UPLOAD TARGET] ${UNSORTED_PATH_KEY} lookup failed, using default: ${err.message}`);
  }
  return path || require('../lib/storageDefaults').storageDefault(UNSORTED_PATH_KEY);   // per tenant, at the point of use
}

/**
 * "{case_id} - {lfm name}" — the per-case subfolder inside the unsorted
 * folder. Name comes from the case's Primary contact (lowest contact id
 * fallback — the ensureCaseDropboxFolder / e-sign identity convention). A
 * failed name lookup degrades to the bare case id, never throws.
 */
async function _unsortedCaseFolderName(db, caseId) {
  let name = null;
  try {
    const [[row]] = await db.query(
      `SELECT c.contact_lfm_name
         FROM case_relate cr
         JOIN contacts c ON c.contact_id = cr.case_relate_client_id
        WHERE cr.case_relate_case_id = ?
        ORDER BY (cr.case_relate_type = 'Primary') DESC, cr.case_relate_client_id ASC
        LIMIT 1`,
      [String(caseId)]
    );
    name = row?.contact_lfm_name || null;
  } catch (err) {
    console.warn(`[UPLOAD TARGET] name lookup failed for case ${caseId}: ${err.message}`);
  }
  const parts = [_sanitizeSegment(String(caseId), 40)];
  if (name) parts.push(_sanitizeSegment(name, 60));
  return parts.join(' - ');
}

/** Full Dropbox path of the case's unsorted-uploads subfolder. */
async function unsortedCaseFolderPath(db, caseId) {
  const base = await _unsortedBasePath(db);
  return storage().joinPath(base, await _unsortedCaseFolderName(db, caseId));
}

/**
 * Raise a staff task about a client upload. Best-effort — a lost task must
 * never fail an upload — so this logs and returns instead of throwing.
 */
async function _raiseTask(db, { title, desc, caseId }) {
  try {
    const assignee = await resolveAlertAssignee(db);
    if (!assignee) {
      console.warn(`[UPLOAD TARGET] office_alerts_to names no user — dropping task: ${title}`);
      return { ok: false, reason: 'no_assignee' };
    }
    const idStr = String(caseId);
    const linkable = idStr.length <= MAX_TASK_LINK_ID;
    const { task_id } = await taskService.createTask(db, {
      from:      0,                       // automations user
      to:        assignee,
      title:     _clip(title, MAX_TITLE),
      desc:      _clip(desc, MAX_DESC),
      link_type: linkable ? 'case' : null,
      link_id:   linkable ? idStr : null,
      source:    TASK_SOURCE,
    });
    console.log(`[UPLOAD TARGET] task #${task_id} → user ${assignee}: ${title}`);
    return { ok: true, taskId: task_id };
  } catch (err) {
    console.error(`[UPLOAD TARGET] failed to raise task "${title}": ${err && err.message}`);
    return { ok: false, reason: 'error' };
  }
}

/**
 * THE LADDER — resolve a Dropbox temporary upload link for one client file.
 *
 * `filename` must arrive ALREADY SANITIZED (both callers sanitize before
 * calling — this module never sees raw client path input).
 *
 * @param {object} db
 * @param {object} o — { caseId, filename, client? }
 *        client: { maxBytes } — a CLIENT door's link (D5c-2d). Read only on
 *        storage without human links, where the provider is asked to sign the
 *        size limit and to leave the path out of the headers the browser
 *        reads; on Dropbox the provider call is the one it always was.
 * @returns {Promise<{case_id:string, link:string,
 *                    placement:'case'|'created'|'unsorted', path?:string, upload:object}>}
 *          `upload` is the provider's whole directUpload answer (D5c-2c).
 * @throws err.code='CASE_NOT_FOUND' when the case row is gone; otherwise
 *         only when every rung failed (Dropbox unreachable) — callers keep
 *         their existing error responses.
 */
async function issueClientUploadLink(db, { caseId, filename, client }) {
  if (!caseId)   throw new Error('issueClientUploadLink requires caseId');
  if (!filename) throw new Error('issueClientUploadLink requires filename');
  // A second argument only where it means something: the Dropbox call keeps one.
  const asked = client && entityFolders().noHumanLink()
    ? [{ ...(client.maxBytes ? { maxBytes: client.maxBytes } : {}), pathLabel: false }]
    : [];

  const [[caseRow]] = await db.query(
    'SELECT case_id FROM cases WHERE case_id = ?',
    [String(caseId)]
  );
  if (!caseRow) {
    const err = new Error(`issueClientUploadLink: case ${caseId} not found`);
    err.code = 'CASE_NOT_FOUND';
    throw err;
  }
  const cid = caseRow.case_id;

  const bound = await entityFolders().caseFolderLink(db, cid);   // the binding (the record, D3d-2)
  let sharedLink = bound.link || '';
  // D5c-2c: on storage without human links the binding is its stored path.
  // `folder` is set only there; with a link every call below is as it was.
  let folder     = !sharedLink && bound.bound ? await entityFolders().folderPath(db, bound) : '';
  let placement  = 'case';
  let ladderNote = null;

  // ── rung 2: auto-create the case folder ───────────────────────────────────
  if (!sharedLink && !folder) {
    try {
      const caseService = require('./caseService');   // deferred require (convention)
      const ensured = await caseService.ensureCaseDropboxFolder(db, cid);
      sharedLink = (ensured.shared_link && String(ensured.shared_link).trim()) || '';
      placement  = 'created';
      console.log(`[UPLOAD TARGET] auto-created case folder for ${cid}: ${ensured.path || '(pre-existing)'}`);
      // Storage without human links: the folder is its path, nobody can have
      // made another by hand, so there is nothing to review (the placement
      // ladder's rule, D5c-2b) and no link to put in a task.
      if (!sharedLink && ensured.path && entityFolders().noHumanLink()) folder = String(ensured.path);
      // Fire-and-forget: the merge warning must not delay the client's
      // upload. Once per case — the next file sees the binding set.
      if (!folder) _raiseTask(db, {
        title: `Review auto-created Dropbox folder: ${cid}`,
        desc:
          `Case ${cid} had no Dropbox folder linked, so one was created automatically when a ` +
          `client uploaded documents: ${sharedLink}\n\n` +
          `If this case already had a folder that was never linked, move its contents into the ` +
          `new folder (or move the uploads into the old one and re-link it on the case page).`,
        caseId: cid,
      });
    } catch (err) {
      ladderNote = `auto-creating a case folder failed (${err.message})`;
      console.warn(`[UPLOAD TARGET] ${cid}: ${ladderNote}`);
    }
  }

  // ── rung 1 (possibly via rung 2): the case folder ─────────────────────────
  if (sharedLink || folder) {
    try {
      // `path` is returned on EVERY rung as of S4 (it always existed here and
      // was simply dropped). The documents upload flow signs the issued
      // destination into its commit ticket, and a rung that hid its path would
      // be the one rung that could not be committed against. Existing callers
      // destructure { link } and are unaffected.
      // `upload` is the provider's whole answer (D5c-2c): the staff route needs
      // its method, headers, key and size cap on storage that hands out keys.
      const upload = await storage().directUpload(db, sharedLink
        ? { humanLink: sharedLink, filename, subfolder: SUBFOLDER }
        : { path: folder, filename, subfolder: SUBFOLDER }, ...asked);
      return { case_id: cid, link: upload.url, placement, path: upload.path, upload };
    } catch (err) {
      ladderNote = `case folder ${sharedLink ? 'link ' : ''}unusable (${err.message})`;
      console.warn(`[UPLOAD TARGET] ${cid}: ${ladderNote} — falling back to unsorted`);
    }
  }

  // ── rung 3: the unsorted client-uploads folder ────────────────────────────
  try {
    const path = await unsortedCaseFolderPath(db, cid);
    const upload = await storage().directUpload(db, { path, filename }, ...asked);
    return { case_id: cid, link: upload.url, placement: 'unsorted', path, upload };
  } catch (err) {
    // ── rung 4: nothing worked ──────────────────────────────────────────────
    err.message = `unsorted upload fallback failed (${err.message})` +
                  (ladderNote ? `; earlier: ${ladderNote}` : '');
    throw err;
  }
}

/**
 * The folder a client's file belongs in, worked out again from the case
 * (D5c-2d). A client door's ticket carries no path (lib/uploadTicket.js), only
 * the rung the link was issued on: 'unsorted' is the per-case unsorted folder;
 * anything else is the case folder's "Client Uploads" — and the unsorted
 * folder when the case has no folder now. Storage without human links only:
 * the binding is read as a path, and no provider is asked.
 *
 * @returns {Promise<{folder: string, placement: 'case'|'unsorted'}>}
 */
async function clientUploadFolder(db, caseId, placement) {
  if (placement !== 'unsorted') {
    const bound = await entityFolders().caseFolderLink(db, String(caseId));
    const path = bound && !bound.link && bound.bound ? (bound.path || bound.pathLower) : null;
    if (path) return { folder: storage().joinPath(String(path), SUBFOLDER), placement: 'case' };
  }
  return { folder: await unsortedCaseFolderPath(db, caseId), placement: 'unsorted' };
}

/**
 * COMPLETE-TIME: where did this batch's files land? Read-only — creates
 * nothing, raises nothing.
 *
 * @returns {Promise<{case_id:string, placement:'case', sharedLink:string} |
 *                   {case_id:string, placement:'unsorted', path:string,
 *                    link:string|null} | null>}
 *   null = case row gone. Unsorted `link` is a best-effort shared link to
 *   the per-case subfolder (null when Dropbox declines — e.g. the folder was
 *   never materialised because no file actually arrived).
 */
async function inspectUploadDestination(db, caseId) {
  const [[caseRow]] = await db.query(
    'SELECT case_id FROM cases WHERE case_id = ?',
    [String(caseId)]
  );
  if (!caseRow) return null;
  const cid = caseRow.case_id;

  const sharedLink = (await entityFolders().caseFolderLink(db, cid)).link || '';   // the binding (the record, D3d-2)
  if (sharedLink) {
    try {
      const ctx = await storage().context(db);
      await storage().resolveHumanLink(db, sharedLink, { expectFolder: true }, ctx);
      return { case_id: cid, placement: 'case', sharedLink };
    } catch (err) {
      console.warn(`[UPLOAD TARGET] ${cid}: case link did not resolve at complete time (${err.message}) — reporting unsorted placement`);
    }
  }

  const path = await unsortedCaseFolderPath(db, cid);
  let link = null;
  try {
    link = await storage().ensureSharedLink(db, path);
  } catch (err) {
    console.warn(`[UPLOAD TARGET] ${cid}: best-effort shared link for unsorted folder failed (${err.message})`);
  }
  return { case_id: cid, placement: 'unsorted', path, link };
}

/**
 * The rung-3 staff task — called by BOTH complete handlers when
 * inspectUploadDestination reports 'unsorted', once per completed batch.
 * Best-effort; never throws.
 */
async function raiseUnsortedUploadTask(db, { caseId, clientName, fileCount, path, link }) {
  const n = Number(fileCount) || 0;
  const where = link || `Dropbox path: ${path}`;
  return _raiseTask(db, {
    title: `Move client uploads to case folder: ${caseId}`,
    desc:
      `${clientName || 'A client'} uploaded ${n} document${n === 1 ? '' : 's'}, but case ${caseId} ` +
      `has no working Dropbox folder, so the files were placed in the unsorted client uploads ` +
      `folder: ${where}\n\n` +
      `Action: move the files into the correct case folder, and create or re-link the case's ` +
      `Dropbox folder on the case page so future uploads file themselves.`,
    caseId,
  });
}

module.exports = {
  issueClientUploadLink,
  inspectUploadDestination,
  clientUploadFolder,
  raiseUnsortedUploadTask,
  unsortedCaseFolderPath,
  // The BARE bin, no per-case subfolder. S4's staff upload uses it for the two
  // destinations that have no case to make a subfolder for: a CONTACT-scoped
  // upload (contacts have no folder convention at all) and a global one. Kept
  // as a named export rather than letting callers re-read the setting, so the
  // app_settings key and its leading-space handling stay in one place.
  unsortedBasePath: _unsortedBasePath,
  UNSORTED_PATH_KEY,
  DEFAULT_UNSORTED_PATH,
  TASK_SOURCE,
  // Exposed for tests (repo pattern).
  _sanitizeSegment,
};
