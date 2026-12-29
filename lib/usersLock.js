// lib/usersLock.js
//
// THE LOCK on `users`, and what is judged under it (ref/MCP_OAUTH_DESIGN.md
// §14.10). One home for every route that must agree with the others:
// routes/admin.users.js (create, edit, enable) and routes/auth.profile.js
// (a person's own name and username).
//
// `users` has no unique key but its id, so whatever must hold across
// requests — at most AI_USER_CAP active AI users, an active AI user's name
// being nobody else's, a username being one row's — is judged on the rows of
// users read FOR UPDATE inside ONE transaction, before that transaction's
// first write, and written in that transaction on that connection. Every
// writer takes the same statement, so they queue in one order. Inside it
// nothing reads the pool: with more requests waiting for the lock than the
// pool has connections, a statement on the pool would wait for a connection
// that only the holder's commit frees.
//
// "Is this edit an enable, is this name changed" is decided on the LOCKED
// row, never on a row read before the transaction: that read can be stale by
// the time the lock is given.
//
// The wait for the lock is short. innodb_lock_wait_timeout cannot be set for
// one statement (MySQL refuses it in a SET_VAR hint, warning 3637, measured
// on 8.4.11), so lockUsers sets it for the session, takes the lock, and puts
// the session back to the server's own value in a `finally` on the same
// connection, before anything else runs on it — whether the lock was given
// or not. If putting it back fails the error is thrown: the transaction
// rolls back, and lib/withTransaction.js destroys a connection whose
// rollback fails, so a pooled connection never keeps the short wait. A lock
// that is not given (1205) and a deadlock (1213) are one error,
// `usersLockBusy`, which a route answers 503 with BUSY_MESSAGE.
//
// Comments in this file are line comments only (tests/tenantCaches.sweep).

const userKind = require('./userKind');

const LOCK_SQL = 'SELECT user, username, user_type, ai_as_staff, user_auth, user_name, user_real_name, user_fname, user_lname FROM users FOR UPDATE';
const LOCK_WAIT_SECONDS = 5;
const SET_WAIT_SQL = `SET SESSION innodb_lock_wait_timeout = ${LOCK_WAIT_SECONDS}`;
const RESTORE_WAIT_SQL = 'SET SESSION innodb_lock_wait_timeout = DEFAULT';
const BUSY_MESSAGE = 'Another change to the users list is in progress. Try again in a moment.';

// Every row of users, locked, on a transaction's own connection. Returns the
// rows; everything judged under the lock is judged on them.
async function lockUsers(conn) {
  await conn.query(SET_WAIT_SQL);
  try {
    const [rows] = await conn.query(LOCK_SQL);
    return rows;
  } catch (err) {
    if (err && (err.errno === 1205 || err.errno === 1213)) {
      throw Object.assign(new Error(BUSY_MESSAGE), { usersLockBusy: true, cause: err });
    }
    throw err;
  } finally {
    await conn.query(RESTORE_WAIT_SQL);
  }
}

// true for the error lockUsers throws when the lock was not given.
function isBusy(err) {
  return !!err && err.usersLockBusy === true;
}

// The four columns a user's names are read from (userKind.nameKeysOf).
const NAME_KEYS = ['user_name', 'user_real_name', 'user_fname', 'user_lname'];

const CAP_MESSAGE = `At most ${userKind.AI_USER_CAP} AI users can be active at once. Disable one first.`;
const NAME_TAKEN = name => `The name "${name}" is already an active user's`;
const AI_HOLDS_NAME = u => `An AI user is using this name: "${u.user_name}" (user ${u.user}). Rename or disable it first.`;

// Stored text as it is compared with an edit's value, which arrives trimmed:
// a stored leading or trailing space is not a change.
const stored = v => String(v === null || v === undefined ? '' : v).trim();
const changed = (me, clean, k) => clean[k] !== undefined && stored(clean[k]) !== stored(me[k]);

// AI users that are not disabled, among locked rows, leaving out `excludeId`.
function activeAiAmong(rows, excludeId = null) {
  return rows.filter(u => userKind.isAi(u) && u.user_auth !== 'disabled' && Number(u.user) !== Number(excludeId)).length;
}

// What the server fills in for an AI user from its name (one userKind.aiNameOf
// passed: ASCII, starting with a letter or a digit), the same way every time:
// the first name and the real name are the name, the last name is empty, and
// the initials are the first letter or digit of its first three words,
// upper-cased.
function aiNameColumns(name) {
  const initials = (name.match(/[A-Za-z0-9]+/g) || []).slice(0, 3).map(w => w[0]).join('').toUpperCase();
  return { user_fname: name, user_real_name: name, user_initials: initials };
}

// The locked row `id` as it will be after `clean` (name columns and user_auth).
function rowAfter(me, clean) {
  const after = { ...me };
  for (const k of [...NAME_KEYS, 'user_auth']) if (clean[k] !== undefined) after[k] = clean[k];
  return after;
}

// A PERSON's edit judged on the locked rows: the active AI user that goes by
// one of the names the person will have, or null. Judged only when the edit
// changes a name or makes the person active, and the person is active after it.
function personNameClash(rows, id, clean) {
  const me = rows.find(u => Number(u.user) === Number(id));
  if (!me || userKind.isAi(me)) return null;
  const after = rowAfter(me, clean);
  const becomesActive = userKind.isActive(after) && !userKind.isActive(me);
  const renamed = NAME_KEYS.some(k => changed(me, clean, k));
  if (!(renamed || becomesActive) || !userKind.isActive(after)) return null;
  return userKind.nameHolder(rows, [after.user_name, after.user_real_name, `${after.user_fname || ''} ${after.user_lname || ''}`],
    { excludeId: id, only: userKind.isAi });
}

// An enable or an admin's edit, judged on the locked rows: null, or
// [status, message]. `clean` is the validated edit (an enable is
// { user_auth: 'authorized' }); for an AI user whose name changes it GAINS
// the columns that follow the name.
//   - an AI user that becomes active: the cap, and its name is no active user's;
//   - an AI user renamed (active or not): its name is no active user's;
//   - a person who becomes active, or whose name changes: none of their names
//     is an active AI user's.
function lockedRefusal(rows, id, clean) {
  const me = rows.find(u => Number(u.user) === Number(id));
  if (!me) return [404, 'User not found'];
  if (!userKind.isAi(me)) {
    const held = personNameClash(rows, id, clean);
    return held ? [409, AI_HOLDS_NAME(held)] : null;
  }
  const after = rowAfter(me, clean);
  const becomesActive = userKind.isActive(after) && !userKind.isActive(me);
  const renamed = changed(me, clean, 'user_name');
  if (renamed) Object.assign(clean, aiNameColumns(clean.user_name));
  if (becomesActive && activeAiAmong(rows, id) >= userKind.AI_USER_CAP) return [409, CAP_MESSAGE];
  if (renamed || becomesActive) {
    const held = userKind.nameHolder(rows, [after.user_name], { excludeId: id });
    if (held) {
      return [409, renamed ? NAME_TAKEN(after.user_name)
        : `This AI user's name, "${after.user_name}", is now another active user's (user ${held.user}). Rename it first.`];
    }
  }
  return null;
}

// Is `username` another row's, asked of the engine on the connection that
// holds the lock: "taken" is what it always was, equality under the column's
// own collation (utf8mb4_general_ci: no case, no accent, trailing spaces not
// counted), whatever the row's kind or state.
async function usernameTaken(conn, username, excludeId = null) {
  const [rows] = await conn.query(
    'SELECT user FROM users WHERE username = ?' + (excludeId != null ? ' AND user != ?' : '') + ' LIMIT 1',
    excludeId != null ? [username, excludeId] : [username]
  );
  return rows.length > 0;
}

module.exports = {
  lockUsers, isBusy, BUSY_MESSAGE, LOCK_SQL, SET_WAIT_SQL, RESTORE_WAIT_SQL, LOCK_WAIT_SECONDS,
  NAME_KEYS, CAP_MESSAGE, NAME_TAKEN, AI_HOLDS_NAME,
  activeAiAmong, aiNameColumns, personNameClash, lockedRefusal, usernameTaken,
};
