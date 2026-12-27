// lib/codeRunConfirm.js
//
// The single-use confirmation of ONE request of a sealed code run (snippet
// box S2c; ref/MCP_OAUTH_DESIGN.md §13.4).
//
// A tagged request to a CONFIRM route (lib/codeRunRules.js) goes on only when
// it carries `X-YC-Code-Confirm: <token>`, and the token is a row of
// code_run_confirms (scripts/codeRunConfirmS2cMigrate.js) that
//   - was minted for THIS run, by THIS user, for THIS method, THIS address
//     (path and query string, byte for byte) and THIS body (the SHA-256 of
//     the JSON text of the body as the server parsed it — boundBodyText —
//     not of the bytes on the wire; no body and an empty object are one value),
//   - less than TTL_S seconds ago by the database clock,
//   - and has not been used: consume() is ONE conditional UPDATE, so of two
//     requests carrying the same token exactly one goes on.
// One way back: a route that answered the request with a question for the
// person BEFORE doing anything (the password step-up, "the office is closed")
// has its token made unused again by unspend(), for the same request and
// inside the same two minutes, because the shell then sends that very request
// a second time. lib/codeRunGate.js names the two answers.
// The row lives in the database, not in this process: the instance that mints
// is not always the instance that receives the call.
//
// Only a hash of the token is stored. The token itself is in the mint answer
// and in the header of the one request that spends it, nowhere else.
//
// WHO CAN MINT. POST /api/code-box/runs/:id/confirm (routes/api.codeBox.js):
// the run's owner, on a plain staff session, while the run is live. A sealed
// run cannot call it — /api/code-box is on the never-allowed list — and the
// box never sees a token: the shell (public/js/ycSealedBox.js) mints it after
// its user pressed "Send it" and sends the request itself.
//
// WHAT THIS PROVES, AND WHAT IT DOES NOT. The server cannot see a person
// press a button. What it holds to: no confirm-class call of a run goes on
// without a fresh single-use token bound to exactly that request, and only
// code running as the shell can get one. Page code with the person's session
// could mint one too — as it could send the request with no run tag at all.
//
// No module state: every answer is read from the database.

'use strict';

const crypto = require('crypto');

const TABLE = 'code_run_confirms';
const TTL_S = 120;                 // a token is good for two minutes
// Tokens one run may be given. The shell asks its user at most 20 times per run (public/js/ycSealedBox.js
// LIMITS.confirms) and may mint ONE more token for a yes: when the person took longer than TTL_S at a prompt of
// the shell's own (the password, "the office is closed") the first token has run out (REMINTS there). 20 × 2.
const MAX_PER_RUN = 40;
const PATH_MAX = 2048;             // the address as sent, query string included
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;   // 32 random bytes, base64url
const SHA_RE = /^[0-9a-f]{64}$/;
const EMPTY_SHA = crypto.createHash('sha256').update('').digest('hex');

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');
const isId = (n) => Number.isSafeInteger(n) && n > 0;

/**
 * boundBodyText(body) -> the text a confirmation binds for a parsed body, or null when it has none.
 * No body, and a body that is an empty object, are the SAME text — the empty string: the shell sends a POST with
 * no content as `Content-Type: application/json` and a length of 0, which the JSON parser hands every route as
 * `{}`, exactly as it does a body of `{}`. A route cannot tell the two apart, so a confirmation does not either.
 * Everything else is JSON.stringify of the value. The one definition: lib/codeRunGate.js binds with it, and the
 * shell (public/js/ycSealedBox.js boundText) is held to it by the table in tests/codeRunConfirm.test.js.
 */
function boundBodyText(body) {
  if (body === undefined || body === null) return '';
  if (typeof body === 'object' && !Array.isArray(body)) {
    let keys;
    try { keys = Object.keys(body); } catch (_) { return null; }
    if (keys.length === 0) return '';
  }
  let json;
  try { json = JSON.stringify(body); } catch (_) { return null; }
  return typeof json === 'string' ? json : null;
}

/** The table is not there yet (the migration has not run): every confirm-class call is refused, none passes. */
function tableMissing(err) {
  return !!err && (err.code === 'ER_NO_SUCH_TABLE' || err.errno === 1146);
}

// seq = how many this run already has, plus one; UNIQUE (run_id, seq) makes two
// mints racing for the same number collide instead of both passing the cap.
const MINT_SQL = `
  INSERT INTO ${TABLE} (run_id, seq, user_id, method, path, path_sha256, body_sha256, label, token_sha256)
  SELECT ?, n.c + 1, ?, ?, ?, ?, ?, ?, ?
    FROM (SELECT COUNT(*) AS c FROM ${TABLE} WHERE run_id = ?) AS n
   WHERE n.c < ?`;

/**
 * mint(db, { runId, userId, method, path, bodySha256, label })
 *   -> { ok: true, token, expiresInS } | { ok: false, why: 'cap' | 'busy' }
 * The caller has already checked every field (routes/api.codeBox.js) and that the run is live.
 * Throws on a database fault (a missing table included).
 */
async function mint(db, { runId, userId, method, path, bodySha256, label }) {
  if (!isId(runId) || !isId(userId) || typeof method !== 'string' || typeof path !== 'string'
      || path.length === 0 || path.length > PATH_MAX || typeof bodySha256 !== 'string' || !SHA_RE.test(bodySha256)) {
    throw new Error('codeRunConfirm.mint: bad arguments');
  }
  const token = crypto.randomBytes(32).toString('base64url');
  const params = [runId, userId, method, path, sha256(path), bodySha256, String(label || '').slice(0, 120), sha256(token), runId, MAX_PER_RUN];
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const [r] = await db.query(MINT_SQL, params);
      if (r && r.affectedRows === 1) return { ok: true, token, expiresInS: TTL_S };
      return { ok: false, why: 'cap' };
    } catch (err) {
      // another mint of this run took the same seq, or the engine picked this one as the
      // victim of two mints locking the same gap (seen on real MySQL): count again
      if (err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062 || err.code === 'ER_LOCK_DEADLOCK' || err.errno === 1213)) continue;
      throw err;
    }
  }
  return { ok: false, why: 'busy' };
}

const CONSUME_SQL = `
  UPDATE ${TABLE} SET used_at = NOW()
   WHERE token_sha256 = ? AND run_id = ? AND user_id = ? AND method = ?
     AND path_sha256 = ? AND body_sha256 = ?
     AND used_at IS NULL
     AND created_at > NOW() - INTERVAL ${TTL_S} SECOND`;

/**
 * consume(db, { token, runId, userId, method, path, bodySha256 }) -> boolean
 * true: this request is the one the token was minted for, and the token is now spent.
 * Every value is text or a number before it is a SQL parameter. Throws on a database fault.
 */
async function consume(db, { token, runId, userId, method, path, bodySha256 }) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return false;
  if (!isId(runId) || !isId(userId)) return false;
  if (typeof method !== 'string' || typeof path !== 'string' || path.length === 0 || path.length > PATH_MAX) return false;
  if (typeof bodySha256 !== 'string' || !SHA_RE.test(bodySha256)) return false;
  const [r] = await db.query(CONSUME_SQL, [sha256(token), runId, userId, method, sha256(path), bodySha256]);
  return !!r && r.affectedRows === 1;
}

// The way back. Only a row that IS spent, for exactly the request that spent it, and only inside its own two
// minutes: an unused, an expired or somebody else's row is not touched, and the life of the token is not renewed.
const UNSPEND_SQL = `
  UPDATE ${TABLE} SET used_at = NULL
   WHERE token_sha256 = ? AND run_id = ? AND user_id = ? AND method = ?
     AND path_sha256 = ? AND body_sha256 = ?
     AND used_at IS NOT NULL
     AND created_at > NOW() - INTERVAL ${TTL_S} SECOND`;

/**
 * unspend(db, { token, runId, userId, method, path, bodySha256 }) -> boolean
 * For the gate alone, with the very values its consume() just passed, when the route then did nothing but ask the
 * person a question. true: the token is unused again. Throws on a database fault.
 */
async function unspend(db, { token, runId, userId, method, path, bodySha256 }) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return false;
  if (!isId(runId) || !isId(userId)) return false;
  if (typeof method !== 'string' || typeof path !== 'string' || path.length === 0 || path.length > PATH_MAX) return false;
  if (typeof bodySha256 !== 'string' || !SHA_RE.test(bodySha256)) return false;
  const [r] = await db.query(UNSPEND_SQL, [sha256(token), runId, userId, method, sha256(path), bodySha256]);
  return !!r && r.affectedRows === 1;
}

module.exports = { mint, consume, unspend, boundBodyText, tableMissing, sha256, TABLE, TTL_S, MAX_PER_RUN, PATH_MAX, TOKEN_RE, SHA_RE, EMPTY_SHA, MINT_SQL, CONSUME_SQL, UNSPEND_SQL };
