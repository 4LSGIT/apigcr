// services/clientUploadKeyService.js
//
/**
 * CLIENT UPLOADS ON STORAGE THAT HANDS OUT A KEY (storage-seam D5c-2d).
 *
 * The two client upload doors —
 *
 *   docreq   public/docReq.html        routes/api.checklists.js   (not signed in)
 *   portal   public/portal/docs.html   services/portalDocsService (a signed-in client)
 *
 * — hand the browser a link, the bytes go browser → storage, and the page
 * comes back to say what landed. On Dropbox the server then LISTS the folder
 * (documentIngestService.registerLandedInFolder). Storage that hands out keys
 * (services/gcsDocumentProvider.js) has nothing to list: a file is its key, and
 * its path and name live only in the registry. So there the link answer carries
 * a signed ticket (lib/uploadTicket.js) naming the key, and each file is
 * registered BY ITS KEY, by this module, for both doors.
 *
 * ── WHAT THE TICKET PROVES ────────────────────────────────────────────────
 * That this server issued this key, on this tenant (the MAC), on this storage
 * (`source`), for this case (`link_id`) at this door (`door`), to this contact
 * (`contact`, the portal), not long ago (`exp`). The caller adds nothing: the
 * key that is statted is the ticket's, the case that is linked is the
 * ticket's, and the request's own case (and contact) must be the same or
 * nothing is asked of the storage at all. The ticket carries no path — the
 * browser can read a ticket, and the folder's name is the client's full name:
 * the folder is worked out again from the case (uploadTargetService
 * .clientUploadFolder) and the rung the link was issued on (`placement`).
 *
 * A key is registered ONCE. A second presentation of its ticket (the per-file
 * report and then the page's final call both carry it; a replay) finds a row
 * for (source, key) and does nothing at all: the storage is not asked, nothing
 * is written and nothing is linked again — whatever the row's state. Staff may
 * have deleted the document since, or unlinked it from the case, and a ticket
 * a client still holds must not undo that. Two files of one name are two keys
 * and two rows, the later "name (1).ext" (documentService.freeLogicalPath).
 *
 * ── WHAT IS KEPT ABOUT A FILE ─────────────────────────────────────────────
 * An ENTRY: { name, orig, item_id, item_name, key, source, placement,
 * document_id | error, gone? } — `name` the registered name, `orig` the name
 * the client's file had. It goes into the run's client_upload_batches row
 * (services/clientUploadBatchService.js), written by the server after the
 * ticket verified; so an entry read back from that row is the server's own
 * word, and registerEntry may try a failed one again from it with no ticket
 * (the page's final call, the lost-batch sweep).
 *
 * Exports:
 *   keyed()                                       is the configured storage one without human links
 *   ticketName(filename)                          the name a file is issued under (both doors' sanitiser)
 *   ticketOwner(req)                              the tenant a link's ticket will be signed for (null: no ticket here)
 *   linkAnswer(owner, o)                          the new keys of a link answer ({} when the answer has no key)
 *   presented(db, tenant, ticket, expect)         one ticket → an entry; THROWS .status 400 on a bad or foreign ticket
 *   presentedAll(db, tenant, tickets, expect)     many → entries; a bad one is dropped with a warning
 *   registerEntry(db, entry, ctx)                 try an entry again → the entry, registered or with its error
 */

'use strict';

const tickets = () => require('../lib/uploadTicket');                // lazy requires (convention: reached from route side-effect phases)
const sources = () => require('./documentSourceService');
const documents = () => require('./documentService');
const ingest = () => require('./documentIngestService');
const uploadTarget = () => require('./uploadTargetService');

/** Most tickets one call may present — the upload routes' MAX_UPLOAD_FILES. */
const MAX_TICKETS = 50;
const MAX_ERROR = 300;

const EVENT_SOURCE = Object.freeze({ docreq: 'client_upload', portal: 'portal_upload' });

/** What a caller is told about a ticket that is not its own: the words of an invalid one. */
function refused(why) {
  const e = new Error('the upload ticket is invalid or has expired — start the upload again');
  e.status = 400;
  e.detail = why;
  return e;
}

/**
 * Is the configured storage one without human links (the kind that hands out
 * keys)? entityFolderService.noHumanLink's answer and its rule: false only for
 * a provider this build does not know; any other failure is THROWN. A caller
 * must never read "could not tell" as "Dropbox" — the completion phase would
 * list a folder and call bare names filed.
 */
function keyed() {
  return require('./entityFolderService').noHumanLink();   // lazy (convention)
}

/**
 * Whose ticket a link issued for this request will be — settled BEFORE any
 * link or folder is asked of the storage, so a request with no tenant creates
 * nothing (the staff route's rule, tenancy T6). null on storage that hands out
 * no key: there is no ticket, and the request is asked nothing new.
 */
function ticketOwner(req) {
  return keyed() ? require('../lib/tokenTenant').ofRequest(req) : null;   // lazy (convention)
}

/**
 * The keys a link answer gains when the provider's answer names the object:
 * how the browser must send (method, exactly these headers, the size limit)
 * and the ticket. {} on a provider that answers no key — its answer is the one
 * it always was. No `key` field and no path: the page needs neither. (The key
 * is not a secret from the page — it is in the signed URL and readable in the
 * ticket; the folder's path is what must not reach it, and it is in neither.)
 *
 * @param {object} owner the ticket's tenant, from ticketOwner(req) BEFORE the link was asked for
 * @param {object} o     { door, out (issueClientUploadLink's answer), name, caseId, contactId?, itemId? }
 */
function linkAnswer(owner, { door, out, name, caseId, contactId = null, itemId = null } = {}) {
  const issued = out && out.upload;
  const key = issued && issued.externalId != null && issued.externalId !== '' ? String(issued.externalId) : null;
  if (!key) return {};
  const s = sources();
  if (!owner) throw new Error('clientUploadKeyService.linkAnswer: a key was issued and no tenant was settled for its ticket');
  const ticket = tickets().sign({
    source: s.configured(),
    key,
    name: String(name),
    link_type: 'case',
    link_id: String(caseId),
    door,
    placement: out.placement === 'unsorted' ? 'unsorted' : 'case',
    ...(contactId != null ? { contact: Number(contactId) } : {}),
    ...(itemId != null ? { item: Number(itemId) } : {}),
  }, undefined, owner);
  return { method: issued.method, headers: issued.headers, max_bytes: issued.maxBytes, ticket };
}

const clip = (v) => String(v == null ? '' : v).slice(0, MAX_ERROR);

/**
 * The name a client's file is given before a link is asked for — and so the
 * name its ticket carries and its entry keeps as `orig`. Both doors' rule:
 * path separators become "_", leading dots go, 200 characters, never empty.
 * ONE function: the doors issue with it, and a page's own list — which names a
 * file by its raw name — is matched to an entry through it
 * (clientUploadBatchService, clientUploadCompletionService).
 */
function ticketName(filename) {
  return String(filename).replace(/[\/\\]/g, '_').replace(/^\.+/, '').slice(0, 200)
    || 'upload.dat';
}

/**
 * Register the object under `entry.key` and link it to the case (and, at the
 * portal, to the uploader). Throws; `err.gone` marks an object that is not
 * there (the upload never finished), as the provider itself judges it.
 *
 * @returns {Promise<{row: object, placement?: 'case'|'unsorted'}>} the document
 *   row, and the rung the file was filed on when THIS call filed it — the
 *   case's folder can be gone since the link was issued, and the file is then
 *   in the unsorted folder whatever the ticket said. No placement for a key
 *   that was handled before: where that row went is not asked again.
 */
async function register(db, entry, { door, caseId, contactId = null }) {
  const source = String(entry.source);
  const key = String(entry.key);
  const provider = sources().get(source);
  const eventSource = EVENT_SOURCE[door] || 'upload';
  const links = [{ type: 'case', id: String(caseId) }];
  if (contactId != null) links.push({ type: 'contact', id: contactId });

  // ANY row of this key — deleted included — means the key was handled before:
  // nothing is asked, written or linked (see the header).
  const prior = await documents().getByExternal(db, source, key);
  if (prior) return { row: prior };

  let stat;
  try {
    stat = await provider.stat(db, key);
  } catch (err) {
    if (typeof provider.isNotFound === 'function' && provider.isNotFound(err)) err.gone = true;
    throw err;
  }
  const orig = String(entry.orig || entry.name);
  const { folder, placement } = await uploadTarget().clientUploadFolder(db, caseId, entry.placement);
  const at = await documents().freeLogicalPath(db, source, provider.joinPath(folder, orig), orig, { exceptExternalId: key });
  let out;
  try {
    out = await ingest().registerWritten(db, {
      entry: { ...stat, id: key, name: at.name, path_display: at.path, path_lower: at.path.toLowerCase() },
      source, links, createdBy: null, eventSource,
      // The row and its links, or neither: a row is what the next presentation
      // of this ticket goes by (above), so one must never exist without them.
      atomic: true,
    });
  } catch (err) {
    // The same key presented twice at one moment: both read no row above, one
    // transaction wrote it, and the other's fails (inside its own snapshot the
    // row it collided with cannot be read). A row that exists now was
    // committed WITH its links, so the key was handled — by the other one.
    const now = await documents().getByExternal(db, source, key);
    if (now) return { row: now };
    throw err;
  }
  return { row: out.document, placement: placement === 'unsorted' ? 'unsorted' : 'case' };
}

/**
 * Try an entry (again): registered → { ...entry, name, document_id }, with no
 * error; not → { ...entry, error, gone?, transient? }. NEVER THROWS. An entry
 * that already names its document is handed back as it is.
 *
 * @param {object} db
 * @param {object} entry  { key, source, name, orig?, placement?, … }
 * @param {object} ctx    { door, caseId, contactId? }
 */
async function registerEntry(db, entry, ctx) {
  if (!entry || !entry.key || !entry.source) return entry;
  if (entry.document_id != null) return entry;
  const base = { ...entry };
  delete base.error; delete base.gone; delete base.transient;
  try {
    const { row, placement } = await register(db, base, ctx);
    // `placement`: the rung it was filed on, which is what the completion goes
    // by (the unsorted wording and the staff task), not the rung of the ticket.
    return { ...base, name: String(row.name || base.name), document_id: Number(row.id), ...(placement ? { placement } : {}) };
  } catch (err) {
    let transient = false;
    try {
      const p = sources().get(String(entry.source));
      transient = typeof p.isTransient === 'function' && !!p.isTransient(err);
    } catch (_) { /* an unknown provider is not a passing fault */ }
    console.error(`[UPLOAD KEY] ${ctx && ctx.door} case ${ctx && ctx.caseId}: ${entry.key} was not registered: ${err && err.message}`);
    return {
      ...base,
      error: clip(err && err.message),
      ...(err && err.gone ? { gone: true } : {}),
      ...(transient ? { transient: true } : {}),
    };
  }
}

/**
 * One presented ticket → an entry, registered when the storage and the
 * registry allow it (else carrying its error, to be tried again).
 *
 * THROWS (.status 400, one wording) on anything that makes the ticket not this
 * caller's: not text, forged, expired, another tenant's, a staff ticket,
 * another door's, another case's, another contact's, a provider this app does
 * not know. Nothing is asked of the storage before all of that holds.
 *
 * @param {object} db
 * @param {object} tenant   the request's registry tenant
 * @param {*}      ticket   as it came in the body
 * @param {object} expect   { door, caseId (canonical), contactId? }
 * @returns {Promise<{entry: object, claim: object}>}
 */
async function presented(db, tenant, ticket, { door, caseId, contactId = null } = {}) {
  if (typeof ticket !== 'string') throw refused('not text');
  const claim = tickets().verify(ticket, tenant);
  if (claim.door === undefined || claim.door !== door) throw refused('another door');
  if (claim.link_type !== 'case' || typeof claim.link_id !== 'string' || claim.link_id !== String(caseId)) throw refused('another case');
  if (door === 'portal') {
    if (!Number.isInteger(claim.contact) || claim.contact !== Number(contactId)) throw refused('another contact');
  } else if (claim.contact !== undefined) {
    throw refused('a contact at a door that has none');
  }
  if (claim.item !== undefined && !(Number.isInteger(claim.item) && claim.item > 0)) throw refused('bad item');
  if (typeof claim.source !== 'string') throw refused('no source');
  try { sources().get(claim.source); } catch (_) { throw refused('unknown source'); }

  const entry = await registerEntry(db, {
    name: claim.name,
    orig: claim.name,
    item_id: claim.item !== undefined ? claim.item : null,
    item_name: null,
    key: claim.key,
    source: claim.source,
    placement: claim.placement === 'unsorted' ? 'unsorted' : 'case',
  }, { door, caseId, contactId });
  return { entry, claim };
}

/**
 * The tickets of a page's final call → entries (at most MAX_TICKETS are read;
 * a file past that was recorded by its own upload-landed call, or the page
 * showed it as failed). A ticket that is not this
 * caller's is dropped with a warning (the rest of the batch is still
 * reported); what is not a list is no tickets. Never throws.
 */
async function presentedAll(db, tenant, list, expect) {
  const out = [];
  const seen = new Set();
  for (const t of (Array.isArray(list) ? list : []).slice(0, MAX_TICKETS)) {
    try {
      const { entry } = await presented(db, tenant, t, expect);
      if (seen.has(entry.key)) continue;
      seen.add(entry.key);
      // `tried`: it failed in THIS request — the completion phase, which runs
      // next in the same request, does not try it a second time. Never stored.
      out.push(entry.document_id == null ? { ...entry, tried: true } : entry);
    } catch (err) {
      console.warn(`[UPLOAD KEY] ${expect && expect.door} case ${expect && expect.caseId}: a ticket was refused (${(err && (err.detail || err.message)) || 'error'})`);
    }
  }
  return out;
}

/**
 * After upload-landed's batch write: must the page be told this keyed file was
 * NOT recorded? True when it is not registered and either its object is not in
 * the storage, or its entry did not get into the batch row (the row is full,
 * closed, or another batch's) — so nothing would try it again or raise it.
 * A file that is not registered but IS in the row is false: the server holds it.
 *
 * @param {object} entry  presented()'s entry
 * @param {object} taken  clientUploadBatchService.landed's answer
 */
function unrecorded(entry, taken) {
  if (!entry || entry.document_id != null) return false;
  return !!entry.gone || !taken || !taken.accepted || taken.stored === false;
}

module.exports = {
  keyed,
  ticketName,
  unrecorded,
  ticketOwner,
  linkAnswer,
  presented,
  presentedAll,
  registerEntry,
  MAX_TICKETS,
  EVENT_SOURCE,
};
