// services/clientUploadCompletionService.js
//
/**
 * CLIENT UPLOAD — WHAT HAPPENS AFTER THE FILES LAND. The one post-200 phase
 * behind both upload pages:
 *
 *   docreq   public/docReq.html   → POST /api/public/upload-complete        (routes/api.checklists.js)
 *   portal   portal docs page     → POST /api/portal/cases/:id/docs/upload-complete (portalDocsService)
 *
 * Fred, 2026-11-19: the four client-document doors (these two, the docs@ email
 * automation, Comms → File) should "all do the same thing". The email doors
 * already had the richer half — one reviewer, a notice with a link on every
 * file and the case's open Docs Needed items, a `docs` case-log row — so this
 * service gives the upload doors the same, out of the same parts:
 *
 *   1. WHERE          uploadTargetService.inspectUploadDestination — the server's
 *                     own answer (case folder / unsorted), never the client's
 *   2. WHAT LANDED    documentIngestService.registerLandedInFolder — the folder
 *                     listed, recent files registered + linked (Documents S4);
 *                     its folder_path is what the notice links to
 *   3. THE NOTICE     emailAttachmentNotice.render(kind:'upload') — the email
 *                     notice's frame with upload nouns; each reported file links
 *                     to itself when it can be matched to a registered file (the
 *                     folder link opened on it), plus the Docs Needed block
 *                     (emailAttachmentFilingService.docsChecklist)
 *   4. WHO            docsReviewerService.resolveReviewer — `email_attachments_reviewer`,
 *                     the same person every door tells. Unset ⇒ no email, a
 *                     console warning, everything else still happens.
 *   5. THE LOG ROW    docsIntakeLog — the `docs` row (client_upload / docreq|portal)
 *   6. THE TASK       uploadTargetService.raiseUnsortedUploadTask when the files
 *                     went to the bin
 *
 * NEVER THROWS past its own step: every step self-catches, the files are in
 * Dropbox either way. Returns the gathered pieces for tests and callers.
 *
 * Matching reported names to registered files is best-effort and advisory:
 * autorename makes "statement.pdf" land as "statement (1).pdf", so an unmatched
 * name simply has no link. The notice's file list is the CLIENT's list (what
 * they said they sent, capped by the route), never the folder's — a staffer's
 * own file in the same folder must not appear as the client's.
 *
 * Per-file reporting + lost-batch recovery (docs intake S3 — the client
 * closing the tab before upload-complete, Turner 2026-07-28):
 * services/clientUploadBatchService calls this with the server's own list —
 * the landed files merged with the page's (the page finished, closedBy
 * 'client'), or what had landed when the batch went quiet (closedBy 'sweep':
 * the notice says the page closed early). `files` is whatever the caller
 * trusts; `batchKey` rides into the log row for forensics.
 *
 * ── STORAGE THAT HANDS OUT KEYS (storage-seam D5c-2d) ──────────────────────
 * There is no folder to list there and no link to resolve, so steps 1 and 2
 * are not asked of the storage at all. A file is CLAIMED — shown as filed in
 * the notice, listed in the log row — only when it is in the registry: an
 * entry of services/clientUploadKeyService.js that names its document, read
 * back from `documents`. An entry that holds a key and no document is tried
 * once more here — unless it failed in this same request (`tried`: the page's
 * final call presented its ticket a moment ago). What is still not registered
 * is RAISED, never claimed: a "NOT filed" line in the notice, `failed` in the
 * log row, and — when the object may be sitting in the storage with no row —
 * ONE system_alerts row for the batch (dedup_key: the batch's key and a hash
 * of the objects' keys, so the same objects reported twice are one alert)
 * carrying each object's key, the case, the door
 * and the file name, so it can be registered by hand. A name a page reported
 * with no ticket behind it is a "NOT filed" line too: nothing can be found by
 * a name. A file whose row staff DELETED since is said nothing about. The
 * unsorted task is raised when a registered file went to the unsorted folder.
 *
 * EVERY keyed entry it is handed is judged (the batch row holds up to 200); the
 * cap of NOTICE_LINES is on the notice's lines alone, and a file that is not
 * filed always has its line — only filed files are folded into "… and N more".
 *
 * This path is taken when an entry holds a key, or when the configured storage
 * has no human links; otherwise every step below is as it was. Which storage
 * is configured is asked with clientUploadKeyService.keyed(), which THROWS
 * when it cannot tell: this function then throws before it has claimed or
 * sent anything (a batch stays unnotified and the lost-batch sweep runs it
 * again), and never falls into the folder-listing branch on a guess. The read
 * of the registry rows is the same: when it fails nothing is known of any
 * file, so it throws there too — no file is called filed, none NOT filed, and
 * no alert is raised on a read that did not happen.
 */

'use strict';

const SOURCES = Object.freeze({
  docreq: { title: 'Documents Needed page', reason: 'Uploaded through the Documents Needed page.' },
  portal: { title: 'Client portal', reason: 'Uploaded through the client portal.' },
});

const SUBJECT_PREFIX = 'Client upload — ';

// Lazy requires (convention: this is reached from route side-effect phases).
const uploadTarget = () => require('./uploadTargetService');
const ingest = () => require('./documentIngestService');
const notice = () => require('./emailAttachmentNotice');
const filing = () => require('./emailAttachmentFilingService');
const reviewer = () => require('./docsReviewerService');
const docsLog = () => require('./docsIntakeLog');
const storage = () => { const s = require('./documentSourceService'); return s.get(s.configured()); };
const uploadKeys = () => require('./clientUploadKeyService');

/** The words a file that is not in the registry is given in the notice and the log row. */
const NOT_FILED = Object.freeze({
  no_ticket: 'reported by the upload page, but no upload was recorded for it',
  gone: 'the upload did not finish',
  failed: (why) => `uploaded, but it could not be recorded (${why || 'error'})`,
});
const ALERT_KIND = 'client_upload_unregistered';
/** Lines of files in one notice on storage that hands out keys (the routes' MAX_UPLOAD_FILES). */
const NOTICE_LINES = 50;

function previewLink(folderLink, name) {
  return `${folderLink}${String(folderLink).includes('?') ? '&' : '?'}preview=${encodeURIComponent(name)}`;
}
const lower = (v) => String(v == null ? '' : v).trim().toLowerCase();

/**
 * @param {object} db
 * @param {object} o
 * @param {'docreq'|'portal'} o.source
 * @param {string} o.caseId
 * @param {number} [o.contactId]        the uploader (portal knows; docReq does not)
 * @param {string} [o.clientName]       the uploader's name (portal) — else the case's Primary contact
 * @param {Array}  o.files              [{ name, item_id?, item_name? }] — the client's list, already capped
 * @param {number} [o.fileCount]        the true count when the list was capped
 * @param {string} [o.comment]          the client's note
 * @param {'client'|'sweep'} [o.closedBy]  'sweep' = the page never finished (a lost batch the
 *                                      cron reported) — the notice and the log row say so
 * @param {string} [o.batchKey]         the upload run's key (clientUploadBatchService) — log data only
 * @returns {Promise<{dest, registered, reviewer, sent: boolean, subject: string|null, log, warnings: string[]}>}
 */
async function completeClientUpload(db, o = {}) {
  const src = SOURCES[o.source];
  if (!src) throw new Error(`completeClientUpload: unknown source "${o.source}"`);
  const caseId = String(o.caseId || '');
  const files = (Array.isArray(o.files) ? o.files : [])
    .map(f => (f && typeof f === 'object'
      ? { name: String(f.name ?? ''), item_id: f.item_id ?? null, item_name: f.item_name ?? null, ...(typeof f.key === 'string' && f.key ? { keyed: f } : {}) }
      : { name: String(f ?? ''), item_id: null, item_name: null }))
    .filter(f => f.name);
  const fileCount = Number.isInteger(o.fileCount) && o.fileCount >= files.length ? o.fileCount : files.length;
  const comment = o.comment == null ? '' : String(o.comment);
  const swept = o.closedBy === 'sweep';
  const warnings = [];
  const out = { dest: null, registered: null, reviewer: null, sent: false, subject: null, log: null, warnings };

  // ── the case and the client ──
  let caseRow = null;
  try {
    [[caseRow]] = await db.query(
      `SELECT c.case_id, COALESCE(c.case_number_full, c.case_number, c.case_id) AS case_display FROM cases c WHERE c.case_id = ?`, [caseId]);
  } catch (err) { warnings.push(`case read failed: ${err.message}`); }
  if (!caseRow) return out;   // the case vanished — nothing to notify about
  let clientName = o.clientName ? String(o.clientName) : '';
  if (!clientName) {
    try {
      const [[p]] = await db.query(
        `SELECT co.contact_name FROM contacts co JOIN case_relate cr ON co.contact_id = cr.case_relate_client_id
          WHERE cr.case_relate_case_id = ? AND cr.case_relate_type = 'Primary' LIMIT 1`, [caseId]);
      clientName = (p && p.contact_name) || '';
    } catch (err) { warnings.push(`client read failed: ${err.message}`); }
  }
  clientName = clientName || 'Unknown client';

  // Storage that hands out keys: nothing is listed, a file is its registry row.
  // keyed() throws when it cannot tell (see the header) — deliberately not caught.
  const byKey = files.some(f => f.keyed) || uploadKeys().keyed();
  const keyedOut = byKey ? await _registeredByKey(db, o, caseId, files, warnings) : null;
  const omitted = keyedOut ? keyedOut.omitted : fileCount - files.length;

  // ── 1. where ──
  let dest = null;
  if (keyedOut) dest = keyedOut.dest;
  else try { dest = await uploadTarget().inspectUploadDestination(db, caseId); } catch (err) { warnings.push(`destination inspection failed: ${err.message}`); }
  out.dest = dest;
  const unsorted = !!(dest && dest.placement === 'unsorted');

  // ── 2. what landed (registered + linked; the folder it listed) ──
  let reg = null;
  if (keyedOut) {
    reg = keyedOut.registered;
    if (reg.registered) console.log(`[UPLOAD ${o.source}] ${reg.registered} document(s) registered by key for case ${caseId}`);
  } else if (dest) {
    const target = unsorted ? { folderPath: dest.path } : { sharedLink: dest.sharedLink, subfolder: 'Client Uploads' };
    const links = [{ type: 'case', id: caseId }];
    if (o.contactId != null) links.push({ type: 'contact', id: o.contactId });
    reg = await ingest().registerLandedInFolder(db, { ...target, links, createdBy: null, eventSource: o.source === 'portal' ? 'portal_upload' : 'client_upload' });
    if (reg && reg.registered) console.log(`[UPLOAD ${o.source}] registered ${reg.registered} document(s) for case ${caseId}`);
  }
  out.registered = reg;
  const folderPath = (reg && reg.folder_path) || (unsorted ? dest.path : null);
  let listedLink = null;   // a link to THE FOLDER LISTED — the only link a per-file preview= works on
  if (folderPath && !keyedOut) {
    try { listedLink = await storage().ensureSharedLink(db, folderPath); } catch (err) { warnings.push(`folder link: ${err.message}`); }
  }
  // The folder button: the listed folder when it has a link, else the case folder itself (as before)
  const folderLink = listedLink || (dest && !unsorted && dest.sharedLink) || null;

  // ── match the client's names to what is on disk (advisory: links + sizes) ──
  const byName = new Map();
  for (const d of (reg && reg.documents) || []) if (d && d.name) byName.set(lower(d.name), d);
  const noticeFiles = keyedOut ? keyedOut.noticeFiles : files.map(f => {
    const d = byName.get(lower(f.name));
    const entry = { part: null, filename: f.name, filed_name: (d && d.name) || f.name, status: 'filed', bytes: d && d.size != null ? Number(d.size) : null, path: (d && (d.path || d.path_lower)) || null, document_id: d ? Number(d.id) : null, note: f.item_name || null };
    if (d && listedLink) entry.link = previewLink(listedLink, d.name);
    return entry;
  });

  // ── 3. the notice ──
  // Every link in it hangs off the app's address. A tenant that has none
  // (TENANT_SETTING_MISSING) loses the notice and nothing else: the log row and
  // the task below are still written.
  let base = null;
  try { base = filing().appUrl(); } catch (err) { warnings.push(`notice not sent: ${err.message}`); }
  let n = null;
  if (base !== null) {
    const shell = require('../lib/shellLinks');   // lazy (convention)
    const docsChecklist = await filing().docsChecklist(db, caseId, base, warnings);
    const result = {
      from: { name: clientName, email: null },
      subject: null,
      date: new Date(),
      text: comment,
      match: {
        reason: swept
          ? `${src.reason} The client's page closed before it finished — this is what had landed by then.`
          : src.reason,
        candidates: [],
      },
      placement: unsorted ? 'unsorted' : 'case',
      case_id: caseId,
      folder_path: folderPath,
      folder_link: folderLink,
      app_url: base,
      case_link: shell.caseLink(base, caseId),
      files: noticeFiles,
      skipped: omitted > 0 ? [{ filename: `… and ${omitted} more file${omitted === 1 ? '' : 's'} not listed`, reason: 'not_listed' }] : [],
      docs_checklist: docsChecklist,
    };
    n = notice().render({ result, kind: 'upload', subjectPrefix: SUBJECT_PREFIX, title: src.title });
    out.subject = n.subject;
  }

  // ── 4. who ──
  let who = null;
  try { who = await reviewer().resolveReviewer(db); } catch (err) { warnings.push(`reviewer read failed: ${err.message}`); }
  out.reviewer = who;
  if (who && !n) {
    console.warn(`[UPLOAD ${o.source}] notice skipped — ${warnings[warnings.length - 1]}`);
  } else if (who) {
    try {
      const { cfg } = require('../lib/firmConfig');   // lazy (convention)
      await require('./emailService').sendEmail(db, {
        from: cfg('email_automations') || require('../lib/tenantDefaults').implicitOnly('automations@4lsg.com', 'email_automations'),   // null for a tenant with none: the send is refused, a warning below
        to: who.email, subject: n.subject, html: n.html, text: n.text, sent_by: 0,
      });
      out.sent = true;
    } catch (err) {
      console.error(`[UPLOAD ${o.source}] notice email failed:`, err.message);
      warnings.push(`notice email failed: ${err.message}`);
    }
  } else {
    console.warn(`[UPLOAD ${o.source}] notice skipped — ${reviewer().REVIEWER_SETTING} unset or not an active user with an email (notifications off)`);
  }

  // ── 5. the log row ──
  out.log = await docsLog().logDocsIntake(db, {
    action: 'client_upload',
    source: o.source,
    caseId,
    contactId: o.contactId,
    files: keyedOut
      ? keyedOut.logFiles
      : noticeFiles.map(f => ({ name: f.filed_name, path: f.path, document_id: f.document_id, item_id: files.find(x => x.name === f.filename)?.item_id ?? null, item_name: f.note })),
    fileCount: keyedOut ? keyedOut.logFiles.length : fileCount,
    ...(keyedOut && keyedOut.failed.length ? { failed: keyedOut.failed.map(f => ({ name: f.name, error: f.error })) } : {}),
    comment: comment || null,
    placement: dest ? dest.placement : null,
    folderPath: unsorted ? dest.path : null,
    batchKey: o.batchKey || undefined,
    closedBy: swept ? 'sweep' : undefined,
  });

  // ── 6. the task ──
  if (unsorted) {   // on keys: only when a file that IS filed went to that folder (_registeredByKey)
    await uploadTarget().raiseUnsortedUploadTask(db, { caseId, clientName, fileCount: keyedOut ? keyedOut.logFiles.length : fileCount, path: dest.path, link: dest.link });
  }

  // ── 7. what could not be registered (storage that hands out keys) ──
  if (keyedOut) {
    out.failed = keyedOut.failed;
    out.alert = await _raiseUnregistered(db, { source: o.source, caseId, batchKey: o.batchKey, failed: keyedOut.failed });
  }
  return out;
}

/**
 * Steps 1 and 2 on storage that hands out keys: which of the batch's files are
 * in the registry (trying once more those that hold a key and no document),
 * and which are not. Asks the storage for nothing but the stat of such a key.
 * THROWS when the registry cannot be read (nothing was claimed or sent yet).
 *
 * @returns {Promise<{dest, registered, noticeFiles, logFiles, failed}>}
 *   failed: [{ name, error, key?, source?, gone? }]
 */
async function _registeredByKey(db, o, caseId, files, warnings) {
  const ctx = { door: o.source, caseId, contactId: o.contactId != null ? o.contactId : null };

  // One entry per object; a name with no key behind it is set aside.
  const entries = [];
  const seen = new Map();   // key → its index in `entries`
  const names = [];
  for (const f of files) {
    if (!f.keyed) { names.push(f); continue; }
    const e = { ...f.keyed, item_id: f.item_id, item_name: f.item_name };
    const i = seen.get(f.keyed.key);
    if (i === undefined) { seen.set(f.keyed.key, entries.length); entries.push(e); continue; }
    // the same object twice: one file, registered if either says so
    if (entries[i].document_id == null && e.document_id != null) entries[i] = e;
  }

  const done = [];
  for (const e of entries) {
    // One more try for an entry that holds no document — but not for one that
    // failed in this same request (`tried`): its ticket was presented a moment
    // ago, and a public door must not buy two tries of the storage with one call.
    done.push(e.document_id != null || e.tried ? e : await uploadKeys().registerEntry(db, e, ctx));
  }

  // Claimed = in the registry NOW, read back by id. A read that FAILS is not
  // caught: it says nothing about any file, and with no rows every registered
  // file would be called "its registry row is gone" — a NOT filed line and an
  // alert for files that are filed. It throws, before anything is claimed or
  // sent (see the header: the batch stays unnotified and is run again).
  const ids = [...new Set(done.filter(e => e.document_id != null).map(e => Number(e.document_id)))];
  const rows = new Map();
  if (ids.length) {
    const [found] = await db.query('SELECT id, name, path, size, status FROM documents WHERE id IN (?)', [ids]);
    for (const r of found || []) rows.set(Number(r.id), r);
  }

  const noticeFiles = [];
  const logFiles = [];
  const failed = [];
  const documents = [];
  let anyUnsorted = false;
  for (const e of done) {
    const d = e.document_id != null ? rows.get(Number(e.document_id)) : null;
    const shown = e.orig || e.name;
    // Deleted since it was registered: staff's doing. Neither claimed nor raised.
    if (d && d.status === 'deleted') continue;
    if (d) {
      documents.push(d);
      if (e.placement === 'unsorted') anyUnsorted = true;
      noticeFiles.push({ part: null, filename: shown, filed_name: d.name, status: 'filed', bytes: d.size != null ? Number(d.size) : null, path: d.path || null, document_id: Number(d.id), note: e.item_name || null });
      logFiles.push({ name: d.name, path: d.path || null, document_id: Number(d.id), item_id: e.item_id ?? null, item_name: e.item_name || null });
      continue;
    }
    const error = e.gone ? NOT_FILED.gone : NOT_FILED.failed(e.error || (e.document_id != null ? 'its registry row is gone' : null));
    failed.push({ name: shown, error, key: e.key, source: e.source, ...(e.gone ? { gone: true } : {}) });
    noticeFiles.push({ part: null, filename: shown, filed_name: shown, status: 'failed', error, bytes: null, path: null, document_id: null, note: e.item_name || null });
  }

  // A page's own list names each file by the name the client's file had. Each
  // such name stands for one keyed file of that name; one with none is a file
  // nothing is known of.
  const left = new Map();
  for (const e of done) { const k = lower(e.orig || e.name); left.set(k, (left.get(k) || 0) + 1); }
  for (const f of names) {
    // as the page sent it, else as its ticket named it: the page sends the raw
    // name, `orig` is the ticket's (leading dots gone, 200 characters)
    const k = [lower(f.name), lower(uploadKeys().ticketName(f.name))].find((x) => (left.get(x) || 0) > 0);
    if (k !== undefined) { left.set(k, left.get(k) - 1); continue; }
    failed.push({ name: f.name, error: NOT_FILED.no_ticket });
    noticeFiles.push({ part: null, filename: f.name, filed_name: f.name, status: 'failed', error: NOT_FILED.no_ticket, bytes: null, path: null, document_id: null, note: f.item_name || null });
  }

  let dest = { case_id: caseId, placement: anyUnsorted ? 'unsorted' : 'case', sharedLink: null };
  if (anyUnsorted) {
    let path = null;
    try { path = await uploadTarget().unsortedCaseFolderPath(db, caseId); } catch (err) { warnings.push(`unsorted folder: ${err.message}`); }
    dest = { case_id: caseId, placement: 'unsorted', path, link: null };
  }
  // The notice's lines: every file that is NOT filed has one; filed files take
  // what is left of NOTICE_LINES, and the rest of them are "… and N more".
  const notFiled = noticeFiles.filter(f => f.status !== 'filed');
  const filed = noticeFiles.filter(f => f.status === 'filed');
  const room = Math.max(0, NOTICE_LINES - notFiled.length);
  return {
    dest,
    registered: { registered: documents.length, scanned: 0, documents, folder_path: null },
    noticeFiles: [...filed.slice(0, room), ...notFiled],
    omitted: Math.max(0, filed.length - room),
    logFiles, failed,
  };
}

/**
 * ONE system_alerts row for a batch's objects that may be in the storage with
 * no registry row (never for a file whose upload did not finish, or a name
 * with no ticket: there is no object to find). Always `error`: the house rule
 * keeps `warning` for a transient FIRST failure, and by the time a file is
 * raised here it has been tried at least twice (when it landed or when its
 * ticket came with the final call, and again by this phase or that call) and
 * nothing will try it again. dedup_key: the batch's key (with none, the door
 * and the case) and a hash of the SET of objects' keys. lib/alerting writes a
 * row that carries a dedup_key with INSERT IGNORE, for good — so the same
 * objects raised twice (a stale claim re-run by the sweep, a replayed final
 * call) are one row and one page to IT, and a different set is its own row: a
 * batch is completed a second time on OTHER files when the sweep took it and
 * the page's final call then brought files the sweep never had (finishByClient's
 * lateFiles), and those must not be swallowed by the first alert's key.
 * Never throws; null when there is nothing to raise. The answer says the alert
 * was handed to lib/alerting, which does not say whether the row was new: for
 * a key seen before it is the earlier row, of these same objects.
 */
async function _raiseUnregistered(db, { source, caseId, batchKey, failed }) {
  const orphans = (failed || []).filter(f => f.key && !f.gone);
  if (!orphans.length) return null;
  const set = require('crypto').createHash('sha1').update(orphans.map(f => `${f.source}\n${f.key}`).sort().join('\n\n'), 'utf8').digest('hex');
  const dedup = batchKey
    ? `${ALERT_KIND}:${batchKey}:${set}`
    : `${ALERT_KIND}:${source}:${caseId}:${set}`;
  const opts = {
    source: 'app',
    kind: ALERT_KIND,
    severity: 'error',
    group_key: ALERT_KIND,
    dedup_key: dedup.slice(0, 190),
    title: `Client upload: ${orphans.length} file${orphans.length === 1 ? '' : 's'} stored but not registered (case ${caseId})`,
    message:
      `${orphans.length} file${orphans.length === 1 ? '' : 's'} a client uploaded for case ${caseId} ` +
      `(${source === 'portal' ? 'client portal' : 'Documents Needed page'}) ${orphans.length === 1 ? 'is' : 'are'} in the document storage ` +
      'but could not be recorded, so no document row points at ' + (orphans.length === 1 ? 'it' : 'them') + ' and nobody can see ' +
      (orphans.length === 1 ? 'it' : 'them') + ' in the app. The reviewer was told the file was NOT filed.\n\n' +
      orphans.map(f => `- ${f.name} — key ${f.key} (${f.source}): ${f.error}`).join('\n') +
      '\n\nRegister each object by its key and link it to the case. Nothing retries this batch.',
    context: {
      case_id: caseId,
      door: source,
      ...(batchKey ? { batch_key: batchKey } : {}),
      files: orphans.map(f => ({ key: f.key, source: f.source, name: f.name, error: f.error })),
    },
  };
  try {
    await require('../lib/alerting').alert(db, opts);   // lazy (convention)
    return { kind: ALERT_KIND, severity: opts.severity, files: orphans.length };
  } catch (err) {
    console.error(`[UPLOAD ${source}] the unregistered-files alert failed: ${err.message}`);
    return null;
  }
}

module.exports = { completeClientUpload, SUBJECT_PREFIX, SOURCES, _previewLink: previewLink };
