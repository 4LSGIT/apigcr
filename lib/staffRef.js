// lib/staffRef.js
//
// {{staff.X}} — the person a message is from (ref/BRANDS_DESIGN.md "The person
// a message is from"). ONE place decides who that is:
//
//   1. refs.staff_user, when the caller passes the key (null = skip it)
//   2. the appointment's provider          appts.appt_with
//   3. the case's staff                    cases.staff_user
//   4. the send's brand's default person   brands.staff_user
//   5. the firm's                          app_settings firm_default_staff
//
// The FIRST of these that names an ACTIVE user (users.user_auth LIKE
// 'authorized%', the userRefs rule) wins: a provider who has since left does
// not sign a message, the next in line does. Nobody → null, and every
// {{staff.X}} is unresolved (use |default:).
//
// Unlike the brand, an appointment does not "decide alone": its provider is
// passed over when empty (appt_with is nullable, DEFAULT 1) or deactivated.
//
// FIELDS: id, fname, lname, name, initials, email, phone, title, pname, goes_by,
// formal_name. The last three never come out blank for a user who has a name
// (lib/staffName.js: the fallbacks); title is null until one is set. email / phone are the
// user's default SENDER (users.default_email / default_phone) when set, else
// their own (users.email / phone) — the address a client would be answered from.
'use strict';

const { NAME_COLS, goesBy, formalName, preferredName } = require('./staffName');

const FIELDS = Object.freeze(['id', 'fname', 'lname', 'name', 'initials', 'email', 'phone',
  'title', 'pname', 'goes_by', 'formal_name']);

const has = (v) => v != null && v !== '';

/** A positive users.user (tinyint) from a number or a digit string, else null. 0 is automation, never a person. */
function userId(v) {
  if (!(typeof v === 'number' || (typeof v === 'string' && /^\d{1,3}$/.test(v)))) return null;
  const n = Number(v);
  return Number.isInteger(n) && n > 0 && n <= 127 ? n : null;
}

function bad(message) {
  const e = new Error(message);
  e.status = 400;
  return e;
}

/**
 * The user a STAFF write may store in a staff_user column: null / '' / absent
 * → null (nobody set); else the id of an ACTIVE user. A malformed id, an
 * unknown user and a deactivated one are each a 400.
 */
async function assignable(db, v, what = 'staff_user') {
  if (v === undefined || v === null || v === '') return null;
  const n = userId(v);
  if (!n) throw bad(`${what} must be a user id or null.`);
  const [[row]] = await db.query('SELECT user, user_auth, user_type, ai_as_staff FROM users WHERE user = ? LIMIT 1', [n]);
  if (!row) throw bad(`User ${n} does not exist.`);
  if (!/^authorized/i.test(String(row.user_auth || ''))) throw bad('That user is not active — pick an active user or nobody.');
  // An AI user carries a case only when its row says "show as staff" (lib/userKind.js).
  if (require('./userKind').isHiddenAi(row)) throw bad('That is an AI user not shown as staff — pick a staff member or nobody.');   // lazy require (convention)
  return n;
}

/**
 * assignable for an UPDATE: the value the row already holds is kept as it is,
 * so a form that sends every field back still saves on a row whose person has
 * since been deactivated.
 */
async function assignableKeeping(db, v, prior, what = 'staff_user') {
  const n = userId(v);
  if (n && prior != null && n === Number(prior)) return n;
  return assignable(db, v, what);
}

function valuesOf(u) {
  const full = has(u.user_real_name) ? String(u.user_real_name).trim() : '';
  // No prototype: {{staff.constructor}} and its kin find nothing.
  return Object.assign(Object.create(null), {
    id: u.user,
    fname: has(u.user_fname) ? u.user_fname : null,
    lname: has(u.user_lname) ? u.user_lname : null,
    name: full || [u.user_fname, u.user_lname].filter(has).join(' ') || null,
    initials: has(u.user_initials) ? u.user_initials : null,
    email: has(u.default_email) ? u.default_email : (has(u.email) ? u.email : null),
    phone: has(u.default_phone) ? u.default_phone : (has(u.phone) ? u.phone : null),
    title: has(u.user_title) ? u.user_title : null,
    pname: preferredName(u),
    goes_by: goesBy(u),
    formal_name: formalName(u),
  });
}

/**
 * Who a message is from → the FIELDS object, or null.
 * @param refs   the resolver's refs (appts / cases anchors, staff_user)
 * @param brand  the send's brand row, or null (the resolver's Step 4b)
 */
async function resolveFor(db, refs, brand) {
  const r = refs || {};
  const candidates = [];
  const add = (v) => { const n = userId(v); if (n && !candidates.includes(n)) candidates.push(n); };
  const anchored = (table, key) => r[table] && typeof r[table] === 'object' && !Array.isArray(r[table])
    && Object.keys(r[table])[0] === key && ['string', 'number'].includes(typeof r[table][key]) && r[table][key] !== '';

  if (r.staff_user !== undefined) add(r.staff_user);
  if (anchored('appts', 'appt_id')) {
    const [[appt]] = await db.query('SELECT appt_with FROM appts WHERE appt_id = ? LIMIT 1', [r.appts.appt_id]);
    if (appt) add(appt.appt_with);
  }
  if (anchored('cases', 'case_id')) {
    const [[kase]] = await db.query('SELECT staff_user FROM cases WHERE case_id = ? LIMIT 1', [r.cases.case_id]);
    if (kase) add(kase.staff_user);
  }
  if (brand) add(brand.staff_user);
  const settings = await require('../services/settingsService').getSettings(db, ['firm_default_staff']);   // lazy require
  const firmDefault = settings ? settings.firm_default_staff : null;
  add(typeof firmDefault === 'string' ? firmDefault.trim() : firmDefault);

  if (!candidates.length) return null;
  const [rows] = await db.query(
    `SELECT user, user_name, user_fname, user_lname, user_real_name, user_initials, email, default_email, phone, default_phone,
            ${NAME_COLS}
       FROM users WHERE user IN (?) AND user_auth LIKE 'authorized%' AND ${require('./userKind').shownSql()}`, [candidates]);   // lazy require (convention)
  for (const id of candidates) {
    const u = rows.find((x) => Number(x.user) === id);
    if (u) return valuesOf(u);
  }
  return null;
}

module.exports = { FIELDS, userId, assignable, assignableKeeping, valuesOf, resolveFor };
