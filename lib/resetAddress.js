// lib/resetAddress.js
//
// Where a staff member's forgotten-password link is mailed, and whether that
// place is one YisraCase itself reads (ref/MCP_OAUTH_DESIGN.md R7).
//
// The link goes to users.recovery_email when set, else to users.email
// (routes/auth.password.js is the one sender). An address YisraCase reads is
// "inside": whoever can read firm mail in YisraCase — a connected AI app
// included — could ask for the reset and read the link.
'use strict';

// One plain address: no display name, no list, no quoting. Lower-case input.
// Printable ASCII only: a mailer drops control characters, changing the address.
const ONE_ADDRESS_RE = /^[!#-'*+\-.\/0-9=?A-Z^_`a-z{|}~]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;
const MAX_LEN = 254;

const norm = (v) => String(v == null ? '' : v).trim().toLowerCase();

/** A users row ({ email, recovery_email }) → the address its reset link is mailed to ('' = none). */
function resetAddressOf(row) {
  if (!row) return '';
  return norm(row.recovery_email) || norm(row.email);
}

/** true iff `value` is one plain address of legal length (after trim + lower-case). */
function isOneAddress(value) {
  const addr = norm(value);
  return addr.length > 0 && addr.length <= MAX_LEN && ONE_ADDRESS_RE.test(addr);
}

/**
 * Would mail to this address land somewhere YisraCase reads?
 * FAILS CLOSED: a value that is not one plain address (two addresses, a
 * display name, a stray `;`) may still deliver inside — it reads as inside.
 * No address at all is the one outside case that is not an address: no
 * emailed reset can be sent.
 * Inside = a firm domain or a subdomain of one, a mailbox's own address
 * (isFirmSender), or ANY address on a domain YisraCase holds a mailbox on —
 * a catch-all delivers every such address into a box it reads.
 */
async function landsInside(db, value) {
  const addr = norm(value);
  if (!addr) return false;
  if (!isOneAddress(addr)) return true;
  if (await require('../services/emailCaseMatchService').isFirmSender(db, addr)) return true;   // lazy require (convention)
  const [rows] = await db.query('SELECT 1 FROM mailboxes WHERE domain = ? LIMIT 1', [addr.slice(addr.lastIndexOf('@') + 1)]);
  return rows.length > 0;
}

/**
 * R7's rule for a superuser: their reset must be mailed somewhere outside.
 * `row` is a users row as it WOULD be — { user_auth, roles, email,
 * recovery_email } — so a caller can ask before it writes. true = refuse.
 * Anyone who is not (or would not be) a superuser is never refused here.
 */
async function superuserResetInside(db, row) {
  if (!require('./auth.superuser').rowIsSuperuser(row)) return false;   // lazy require (convention)
  return landsInside(db, resetAddressOf(row));
}

module.exports = { ONE_ADDRESS_RE, MAX_LEN, norm, resetAddressOf, isOneAddress, landsInside, superuserResetInside };
