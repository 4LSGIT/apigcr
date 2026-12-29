// lib/uploadTicket.js
//
/**
 * SIGNED UPLOAD TICKET — carries a destination + its context across the gap
 * lib/uploadTicket.js
 *
 * Documents S4. `POST /api/documents/upload-link` composes a Dropbox
 * destination and hands the browser a temporary upload link; the bytes then go
 * browser→Dropbox and this server hears nothing until the browser comes back to
 * `POST /api/documents/upload-commit`. Two HTTP moments, and the only thing
 * travelling between them is whatever the client chooses to send back.
 *
 * ── WHY A SIGNATURE AND NOT A SHAPE CHECK ─────────────────────────────────
 * The commit has to register a file and LINK IT TO A CASE. If the case came
 * out of the commit body unauthenticated, the endpoint would be a
 * "register any file against any case" verb wearing an upload's clothes —
 * which is precisely the laundering the S4 brief rules out, and which
 * POST /api/documents/register already offers deliberately and visibly for
 * anyone who wants it.
 *
 * The obvious cheaper guard — "does the committed path start with the case
 * folder we would have issued?" — is genuinely weaker, not merely simpler. It
 * proves the file is IN a folder; it does not prove THIS request is the one
 * that put it there, so any file already sitting in a case folder could be
 * (re)registered under a fabricated context. A MAC over the issued destination
 * makes the context unforgeable rather than merely plausible, and turns the
 * commit's guard into a verification instead of a heuristic.
 *
 * ── WHY THE PATH IS IN THE PAYLOAD AND STILL RE-CHECKED ───────────────────
 * `autorename:true` means the path we issued is a request. The committed file
 * may legitimately be "<issued> (1).pdf", so the commit cannot demand equality
 * — it checks the committed file's real, STATTED path against the issued
 * PARENT FOLDER. Signing the issued path is what makes that parent
 * trustworthy; see routes/api.documents.js for the check itself.
 *
 * ── WHICH PROVIDER, AND WHICH OBJECT (storage-seam D5c-2c) ────────────────
 * The commit used to take the provider's name from its own request body. It is
 * signed now (`source`), and on storage that hands out keys so are the object's
 * key and the file's name: such a provider's stat answers neither a path nor a
 * name, so there is no parent folder to re-check — the signed key IS the file.
 * verify() holds the three to text and refuses a key without its name and
 * path. A ticket issued before D5c-2c carries none of them and still verifies.
 *
 * ── A CLIENT'S TICKET (storage-seam D5c-2d) ───────────────────────────────
 * The two client upload doors (public/docReq.html, the client portal) are
 * handed a ticket too, and a ticket's payload is readable by whoever holds it.
 * A client's ticket therefore carries NO PATH — the folder's name is the
 * client's full name and often the docket, and docReq is not signed in. It
 * carries `door` ('docreq' | 'portal') instead: the door it was issued at, the
 * only kind of ticket that may hold a key without a path, and one that may
 * hold no path at all. The folder is worked out again at registration, from
 * the case's binding (services/clientUploadKeyService.js). A door ticket is
 * refused by the staff commit, and a staff ticket by the client doors.
 *
 * ── FORMAT ────────────────────────────────────────────────────────────────
 *   <base64url(JSON payload)>.<base64url(HMAC-SHA256(payload))>
 *
 * Opaque to the client, which is the point — it is not a place to put anything
 * the client should read, and nothing here is secret (the destination path is
 * returned alongside it in plaintext); the signature protects INTEGRITY, not
 * confidentiality.
 *
 * Keyed on JWT_SECRET, the established convention for app-minted MACs in this
 * repo (services/portalAuthService.js hashes portal PINs with it,
 * routes/booking.js signs booking tokens with it). A missing secret THROWS at
 * call time rather than silently signing with `undefined` — which would
 * produce a MAC every instance agrees on and no attacker has to guess.
 *
 * ── WHOSE TICKET (tenancy T6) ─────────────────────────────────────────────
 * Every tenant's tickets are keyed on the one JWT_SECRET, so the MAC covers
 * the tenant too: it is taken over lib/tokenTenant.js macInput(tenant,
 * payload), and a ticket issued on one tenant fails the signature check on
 * another — the same 400 as a forged one. A ticket of the pre-T6 shape (MAC
 * over the bare payload) is still accepted on the implicit tenant only
 * (tokenTenant.legacyAllowed); it dies with its own exp, three hours after T6
 * deploys.
 *
 * Exports:
 *   sign(payload, ttlMs?, tenant) -> string
 *   verify(ticket, tenant)        -> payload   THROWS with .status on any failure
 *   DEFAULT_TTL_MS
 */

'use strict';

const crypto = require('crypto');
const tokenTenant = require('./tokenTenant');

/**
 * Ticket lifetime.
 *
 * Deliberately LONGER than dropboxService.getTemporaryUploadLink's own default
 * duration (7200s): the upload link is the thing that must expire on Dropbox's
 * clock, and a ticket that died first would leave a browser holding a file it
 * successfully uploaded and cannot register. An extra hour absorbs clock skew
 * and a slow last file without ever outliving the link by enough to matter.
 */
const DEFAULT_TTL_MS = (7200 + 3600) * 1000;

/** The client upload doors a ticket may be issued at (D5c-2d). */
const DOORS = Object.freeze(['docreq', 'portal']);

/** A ticket's payload part: base64url, as sign() produces it. */
const PAYLOAD_RE = /^[A-Za-z0-9_-]+$/;

/** Cap on a ticket the server will even attempt to parse (DoS hygiene). */
const MAX_TICKET_CHARS = 4096;

function _secret() {
  const s = process.env.JWT_SECRET;
  if (!s) {
    // Loud, and at call time rather than module load: this file is required by
    // the routes loader on every boot, and throwing there would take the whole
    // app down over a feature nobody may be using. (Contrast
    // lib/credentialCrypto.js, whose key IS required at module load — that one
    // guards data at rest.)
    throw new Error('uploadTicket: JWT_SECRET is not set — cannot sign or verify upload tickets');
  }
  return s;
}

function _b64u(buf) {
  return Buffer.from(buf).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function _unb64u(s) {
  return Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function _hmac(text) {
  return _b64u(crypto.createHmac('sha256', _secret()).update(text, 'utf8').digest());
}

/** The MAC of a payload for one tenant. */
function _mac(payloadB64, tenant) {
  return _hmac(tokenTenant.macInput(tenant, payloadB64));
}

function _same(sig, expected) {
  const a = Buffer.from(sig, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Mint a ticket.
 *
 * @param {object} payload   whatever the commit needs back, verbatim. The
 *                           issuing route puts { path, link_type, link_id,
 *                           source } in it, and { key, name } on storage that
 *                           hands out a key (D5c-2c); `exp` is added here so a
 *                           caller cannot forget it.
 * @param {number} [ttlMs]
 * @param {object} tenant    the registry tenant the ticket is issued on (the request's)
 * @returns {string}
 */
function sign(payload, ttlMs = DEFAULT_TTL_MS, tenant) {
  const owner = tokenTenant.ofArgument(tenant);
  const body = { ...(payload || {}), exp: Date.now() + Number(ttlMs || DEFAULT_TTL_MS) };
  const p = _b64u(JSON.stringify(body));
  return `${p}.${_mac(p, owner)}`;
}

/**
 * Verify and decode a ticket.
 *
 * Every rejection is a 400 carrying the SAME class of message, on purpose: the
 * distinction between "expired", "tampered" and "malformed" is useful to us in
 * the log and useless to a caller who is either a browser holding a stale
 * ticket (retry the whole flow) or someone probing (tell them nothing).
 *
 * timingSafeEqual on equal-length buffers only — a length mismatch is compared
 * as a boolean first, since timingSafeEqual THROWS on differing lengths and an
 * exception is itself an oracle.
 *
 * @param {string} ticket
 * @param {object} tenant   the registry tenant of the request.
 *                          None → the same 400: a ticket is never judged tenant-blind.
 * @returns {object} the payload
 * @throws Error with .status = 400
 */
function verify(ticket, tenant) {
  const bad = (why) => {
    const e = new Error('the upload ticket is invalid or has expired — start the upload again');
    e.status = 400;
    e.detail = why;
    return e;
  };

  if (typeof ticket !== 'string' || !ticket || ticket.length > MAX_TICKET_CHARS) {
    throw bad('missing or oversized');
  }
  const dot = ticket.indexOf('.');
  if (dot <= 0 || dot === ticket.length - 1) throw bad('malformed');

  const p   = ticket.slice(0, dot);
  const sig = ticket.slice(dot + 1);
  // The payload is base64url and nothing else — checked BEFORE any MAC is
  // computed. Without it the pre-T6 branch below (MAC over the bare payload)
  // would MAC-accept another tenant's framed input presented as the payload
  // ("tn=2;<payload>.<tenant 2's MAC>"): the frame's ';' and '=' are not in
  // this alphabet.
  if (!PAYLOAD_RE.test(p)) throw bad('malformed');

  const owner = tokenTenant.forVerify({ tenant, via: 'uploadTicket' });
  if (!owner) throw bad('no tenant');
  if (!_same(sig, _mac(p, owner))
      && !(tokenTenant.legacyAllowed(owner) && _same(sig, _hmac(p)))) throw bad('bad signature');

  let body;
  try {
    body = JSON.parse(_unb64u(p).toString('utf8'));
  } catch (_) {
    throw bad('unparseable payload');
  }
  if (!body || typeof body !== 'object') throw bad('non-object payload');
  if (!Number.isFinite(body.exp) || body.exp < Date.now()) throw bad('expired');

  // D5c-2c claims: absent in a ticket issued before it, text when present, and
  // a key never without the name and the path it was issued for.
  for (const k of ['source', 'key', 'name', 'door']) {
    if (body[k] !== undefined && (typeof body[k] !== 'string' || !body[k])) throw bad(`bad ${k}`);
  }
  if (body.door !== undefined) {
    // D5c-2d, a client door's ticket: one of the two doors, always for a key,
    // and never a path (see the header).
    if (!DOORS.includes(body.door)) throw bad('bad door');
    if (body.key === undefined || body.name === undefined) throw bad('door without key or name');
    if (body.path !== undefined) throw bad('door with a path');
  } else if (body.key !== undefined && (body.name === undefined || typeof body.path !== 'string' || !body.path)) {
    throw bad('key without name or path');
  }

  return body;
}

module.exports = { sign, verify, DEFAULT_TTL_MS, MAX_TICKET_CHARS, DOORS };
