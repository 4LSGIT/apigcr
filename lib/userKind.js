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
// An AI user never has a password, an email, a phone or the roles su / it /
// admin / attorney / form_dev (routes/admin.users.js refuses each write, and
// lib/userSecrets.js refuses to store a password or a reset link for one);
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

/** The two flags the user lists carry (firm-data, /api/users, /api/admin/users), from a row holding both columns. */
function flagsOf(row) {
  const ai = isAi(row);
  return { ai, as_staff: ai && !!Number(row.ai_as_staff) };
}

// What an AI user may never hold (routes/admin.users.js enforces each).
const AI_REFUSED_ROLES = Object.freeze(['su', 'it', 'admin', 'attorney', 'form_dev']);

module.exports = {
  AUTOMATION, PERSON, AI,
  isAi, isPerson, shownAsStaff, isHiddenAi, flagsOf,
  personSql, staffSql, notAiSql, shownSql,
  AI_REFUSED_ROLES,
};
