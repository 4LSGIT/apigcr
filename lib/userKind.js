// lib/userKind.js
//
// The kind of a `users` row, in ONE place (ref/MCP_OAUTH_DESIGN.md §14).
//
//   users.user_type   0 = the automations pseudo-user
//                     1 = a person
//                     2 = an AI user: a row that stands for an AI job, so its
//                         acts are recorded under its own name
//   users.ai_as_staff 1 = "show as staff": the AI user is offered wherever
//                         staff are picked (so a firm may give it tasks).
//                         Means nothing unless user_type = 2.
//
// An AI user never has a password, an email, a phone, a calendar or the roles
// su / it / admin / attorney / form_dev (routes/admin.users.js makes the row
// and refuses each write, and lib/userSecrets.js refuses to store a password
// or a reset link for one);
// never signs in; is never a superuser; is never emailed or texted as staff.
// Its NAME is shown wherever a name is shown for "who did this": those joins
// name no kind and are left alone.
//
// No other file in lib/ routes/ services/ compares user_type to 2
// (tests/userKind.inventory.test.js sweeps for it). A site asks one of the
// functions below, or puts one of the SQL fragments in its statement.
//
// Any other user_type value (the column takes 0..9) is read as a person, as
// it was before the AI kind existed.

const AUTOMATION = 0;
const PERSON = 1;
const AI = 2;

function typeOf(row) {
  if (!row || row.user_type === undefined || row.user_type === null) return null;
  const n = Number(row.user_type);
  return Number.isInteger(n) ? n : null;
}

/** An AI user. A row read WITHOUT user_type is not known to be one: select it. */
function isAi(row) {
  return typeOf(row) === AI;
}

/** A person: neither the automations pseudo-user nor an AI user. */
function isPerson(row) {
  const t = typeOf(row);
  return t !== null && t !== AUTOMATION && t !== AI;
}

/** Offered where staff are picked: a person, or an AI user whose switch is on. */
function shownAsStaff(row) {
  if (isPerson(row)) return true;
  return isAi(row) && !!Number(row.ai_as_staff);
}

/** An AI user whose "show as staff" switch is off. */
function isHiddenAi(row) {
  return isAi(row) && !Number(row.ai_as_staff);
}

// ── SQL ──────────────────────────────────────────────────────────────────────
// Each takes the table alias the statement uses ('' or none = the bare column
// name) and returns a parenthesised boolean expression with no bound value.
// user_type is NOT NULL, so none of these can be NULL.

const ALIAS_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
function col(alias, name) {
  if (alias === undefined || alias === null || alias === '') return name;
  if (typeof alias !== 'string' || !ALIAS_RE.test(alias)) throw new Error('userKind: a table alias is a plain name');
  return `${alias}.${name}`;
}

/** A person only: never the automations pseudo-user, never an AI user. */
function personSql(alias) {
  return `(${col(alias, 'user_type')} NOT IN (${AUTOMATION}, ${AI}))`;
}

/** A person, or an AI user shown as staff. Never the automations pseudo-user. */
function staffSql(alias) {
  const t = col(alias, 'user_type');
  return `(${t} <> ${AUTOMATION} AND (${t} <> ${AI} OR ${col(alias, 'ai_as_staff')} = 1))`;
}

/** Never an AI user. For a statement that has its own rule about the automations pseudo-user. */
function notAiSql(alias) {
  return `(${col(alias, 'user_type')} <> ${AI})`;
}

/** Not an AI user unless it is shown as staff. For a statement that has its own rule about the automations pseudo-user. */
function shownSql(alias) {
  return `(${col(alias, 'user_type')} <> ${AI} OR ${col(alias, 'ai_as_staff')} = 1)`;
}

/** An AI user, whatever its switch. For a statement that counts or lists them. */
function aiSql(alias) {
  return `(${col(alias, 'user_type')} = ${AI})`;
}

/** The two flags the user lists carry (firm-data, /api/users, /api/admin/users), from a row holding both columns. */
function flagsOf(row) {
  const ai = isAi(row);
  return { ai, as_staff: ai && !!Number(row.ai_as_staff) };
}

// What an AI user may never hold. Its roles are fixed at 'staff' when it is
// made and no edit names them (routes/admin.users.js); the list is what a
// reader of a row checks against.
const AI_REFUSED_ROLES = Object.freeze(['su', 'it', 'admin', 'attorney', 'form_dev']);

// How many AI users a firm may have that are not disabled (routes/admin.users.js:
// making one, and enabling one, is refused at the cap). A disabled one does not count.
const AI_USER_CAP = 10;

// ── An AI user's name ────────────────────────────────────────────────────────
// Deliberately narrow for now: a name must not be mistakable for a
// colleague's, and a wider alphabet has spellings that look the same and are
// not (a zero-width character, a Cyrillic letter, a combining mark, a
// right-to-left override). The value is TEXT first (a list or a number is
// refused, never read as its text), may hold no control character (refused
// before anything is trimmed, so a line break is not trimmed away), and is
// then normalised: NFKC, every run of whitespace one space, the ends trimmed.
// What is left must be 1 to 20 of ASCII letters, digits, single spaces and
// . ' & ( ) _ - ; it starts with a letter or a digit and ends with a letter,
// a digit, a full stop or a closing bracket. The NORMALISED name is the one
// stored. Each message is one a person reads: it names no column.
//
// The pattern is linear: one bounded class repeat between two single
// characters, tried on at most AI_NAME_MAX characters (the length is judged
// first).
const AI_NAME_MAX = 20;
const AI_NAME_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const AI_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9 .'&()_-]{0,18}[A-Za-z0-9.)])?$/;
const AI_NAME_RULE = "The name can hold only plain English letters, digits, single spaces and . ' & ( ) _ - ; "
  + 'it starts with a letter or a digit and ends with a letter, a digit, a full stop or a closing bracket';

/** → { name } (normalised, the value to store) or { error } (a plain sentence). */
function aiNameOf(v) {
  if (typeof v !== 'string') return { error: 'The name must be text' };
  if (AI_NAME_CONTROL.test(v)) return { error: 'The name cannot hold a line break or a control character' };
  const name = v.normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (!name) return { error: 'A name is required' };
  if (name.length > AI_NAME_MAX) return { error: `The name is longer than ${AI_NAME_MAX} characters` };
  if (!AI_NAME_RE.test(name)) return { error: AI_NAME_RULE };
  return { name };
}

// "The same name", for telling an AI user from a colleague. Done here, on
// rows the caller holds locked, and not left to a column's collation. Two
// keys, and a clash on either is a clash:
//   nameKey       no case; no accent (NFKD with the combining marks dropped);
//                 no invisible character (the format class: a zero-width
//                 space or joiner, a soft hyphen, a direction mark); every
//                 apostrophe one apostrophe and every dash one hyphen; the
//                 letters NFKD leaves whole folded to plain ones (o for a
//                 slashed o, l for a barred l, ss for a sharp s ...); runs of
//                 whitespace one space; the ends trimmed.
//   nameKeyLoose  the same with every space and . ' _ - ( ) & removed, so
//                 "Sam-Stone", "Sam_Stone", "Sam.Stone" and "SamStone" all
//                 meet "Sam Stone".
// Letters that only LOOK alike in some typefaces (a capital I and a small l,
// a zero and a capital O) are left alone: they are different letters.
// '' for a value that is no text. Each step is one pass over the text.
const NAME_FOLD = Object.freeze({
  '\u00f8': 'o', '\u0142': 'l', '\u0111': 'd', '\u00e6': 'ae', '\u0153': 'oe', '\u00df': 'ss', '\u0131': 'i',
  '\u2019': "'", '\u02bc': "'", '\u2018': "'", '`': "'",
  '\u2010': '-', '\u2011': '-', '\u2012': '-', '\u2013': '-', '\u2014': '-', '\u2212': '-',
});
const NAME_FOLD_RE = /[\u00f8\u0142\u0111\u00e6\u0153\u00df\u0131\u2019\u02bc\u2018`\u2010-\u2014\u2212]/g;
function nameKey(v) {
  if (typeof v !== 'string') return '';
  return v.normalize('NFKD').toLowerCase().replace(/[\p{M}\p{Cf}]+/gu, '').replace(NAME_FOLD_RE, c => NAME_FOLD[c])
    .replace(/\s+/g, ' ').trim();
}
function nameKeyLoose(v) {
  return nameKey(v).replace(/[ .'_\-()&]+/g, '');
}
/** Both keys of each of `values`, without the empty ones. */
function keysOf(values) {
  const out = new Set();
  for (const v of values) { out.add(nameKey(v)); out.add(nameKeyLoose(v)); }
  out.delete('');
  return [...out];
}

/** Every name a row goes by: its display name, its real name, and first + last. Keys (both kinds), without the empty ones. */
function nameKeysOf(row) {
  if (!row) return [];
  const full = `${typeof row.user_fname === 'string' ? row.user_fname : ''} ${typeof row.user_lname === 'string' ? row.user_lname : ''}`;
  return keysOf([row.user_name, row.user_real_name, full]);
}

/** May sign in or be picked: user_auth starts 'authorized'. */
function isActive(row) {
  return !!row && String(row.user_auth || '').startsWith('authorized');
}

/**
 * The row that already goes by one of `names` (strings), or null. `rows` are
 * users rows holding user, user_type, user_auth and the four name columns.
 * A row counts when it is active, or is the automations pseudo-user whatever
 * its state. `excludeId` is the row being made or edited; `only` narrows the
 * rows that count (e.g. isAi).
 */
function nameHolder(rows, names, { excludeId = null, only = null } = {}) {
  const keys = new Set(keysOf(Array.isArray(names) ? names : [names]));
  if (!keys.size) return null;
  for (const u of Array.isArray(rows) ? rows : []) {
    if (excludeId !== null && Number(u.user) === Number(excludeId)) continue;
    if (!(isActive(u) || typeOf(u) === AUTOMATION)) continue;
    if (only && !only(u)) continue;
    if (nameKeysOf(u).some(k => keys.has(k))) return u;
  }
  return null;
}

module.exports = {
  AUTOMATION, PERSON, AI,
  AI_NAME_MAX, aiNameOf, nameKey, nameKeyLoose, nameKeysOf, nameHolder, isActive,
  isAi, isPerson, shownAsStaff, isHiddenAi, flagsOf,
  personSql, staffSql, notAiSql, shownSql, aiSql,
  AI_REFUSED_ROLES, AI_USER_CAP,
};
