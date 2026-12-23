// lib/staffName.js
//
/**
 * What to call a member of staff. ONE place decides it, computed from the
 * users row and never stored, so it cannot go stale.
 *
 *   goesBy(u)      how the system greets them ({{staff.goes_by}}): their own
 *                  choice, users.user_name_style:
 *                    NULL / 'first'  first name
 *                    'preferred'     users.user_pname, else first name
 *                    'formal'        title + last name, else first name
 *                    'full'          first + last name, as edited
 *   formalName(u)  how others name them ({{staff.formal_name}}): title + last
 *                  name, else first + last name as edited. IGNORES the style:
 *                  "greet me as Stuart" is not "tell clients I am Stuart".
 *
 *   workingName(u) the name clients and colleagues know them by — the booking
 *                  page's provider list, "With …" on the manage page, the
 *                  office's booking alerts: first + last name as edited, else
 *                  users.user_name. No title, no style.
 *
 * NONE reads users.user_real_name: it may hold a different name on purpose
 * (a person who works under another one), and My Settings never writes it.
 * {{staff.name}} (lib/staffRef.js) is the field that shows it.
 *
 * NEVER BLANK while the row has any name: NULL, '' and spaces-only are all
 * "not set", and each falls to the next (last resort users.user_name). null
 * only for a row with no name at all (or no row).
 *
 * Pure: no I/O. A caller selects NAME_COLS beside user_fname / user_lname /
 * user_name; a row read without them behaves as style 'first'.
 */
'use strict';

const STYLES = Object.freeze(['first', 'preferred', 'formal', 'full']);
const TITLE_MAX = 20;
const PNAME_MAX = 50;

/** The columns this module adds to a users SELECT. */
const NAME_COLS = 'user_title, user_pname, user_name_style';

/** Trimmed, inner whitespace (newlines too) collapsed; '' when there is nothing. */
const text = (v) => (v == null ? '' : String(v).replace(/\s+/g, ' ').trim());

const firstOf = (...vals) => vals.find(Boolean) || null;

/** 'Mr. Sandweiss', or '' unless both halves are set. */
function titled(u) {
  const title = text(u.user_title);
  const last = text(u.user_lname);
  return title && last ? `${title} ${last}` : '';
}

/** First + last name as edited; one missing → the other. Never user_real_name (header). */
function fullName(u) {
  return [text(u.user_fname), text(u.user_lname)].filter(Boolean).join(' ');
}

function goesBy(u) {
  if (!u) return null;
  const first = text(u.user_fname);
  const style = text(u.user_name_style).toLowerCase();
  let chosen = '';
  if (style === 'formal') chosen = titled(u);
  else if (style === 'preferred') chosen = text(u.user_pname);
  else if (style === 'full') chosen = fullName(u);
  return firstOf(chosen, first, text(u.user_name));
}

function formalName(u) {
  if (!u) return null;
  return firstOf(titled(u), fullName(u), text(u.user_name));
}

function workingName(u) {
  if (!u) return null;
  return firstOf(fullName(u), text(u.user_name));
}

/** The preferred name, else the first name. */
function preferredName(u) {
  if (!u) return null;
  return firstOf(text(u.user_pname), text(u.user_fname), text(u.user_name));
}

/**
 * The name keys PRESENT in a request body → column values. Only a key that is
 * there is returned, so a client that never heard of them changes nothing.
 * '' / null clear; style 'first' is stored as NULL (the default).
 * → { values: {column: value} } or { error }
 */
function nameFieldsFromBody(body) {
  const b = body || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(b, k);
  const values = {};
  for (const [k, max] of [['user_title', TITLE_MAX], ['user_pname', PNAME_MAX]]) {
    if (!has(k)) continue;
    if (b[k] != null && typeof b[k] !== 'string') return { error: `${k} must be text` };
    const v = text(b[k]);
    if (v.length > max) return { error: `${k} exceeds ${max} characters` };
    values[k] = v || null;
  }
  if (has('user_name_style')) {
    const raw = b.user_name_style;
    const v = raw == null ? '' : (typeof raw === 'string' ? raw.trim().toLowerCase() : null);
    if (v === null || (v !== '' && !STYLES.includes(v))) {
      return { error: 'user_name_style must be "first", "preferred", "formal" or "full"' };
    }
    values.user_name_style = v === '' || v === 'first' ? null : v;
  }
  return { values };
}

module.exports = { STYLES, TITLE_MAX, PNAME_MAX, NAME_COLS, goesBy, formalName, workingName, preferredName, nameFieldsFromBody };
