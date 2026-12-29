// services/mcpOauthTokens.js
//
// MCP OAuth — grants, codes and tokens (ref/MCP_OAUTH_DESIGN.md §7.2, §7.3,
// §12). Called by routes/mcpOauth.js (/oauth/token, /oauth/revoke) and, from
// P1a-3, by the consent routes (approveRequest / declineRequest).
//
// WHAT IS STORED: SHA-256 hashes only — of the request id, the code, the
// access token, the refresh token. The one exception is the pair that
// replaced a refresh token, kept ENCRYPTED on the spent row so a response lost
// on the wire can be answered again for 60 seconds. It is USABLE for 60
// seconds; it is CLEARED when its successor is used, when the grant is
// revoked, or at the grant's next refresh after the window — so a client that
// never returns leaves it at rest until the sweep (§12).
//
// EVERY revoker of a grant goes through revokeGrant() here (exported): it is
// what clears that ciphertext.
//
// EVERY DECISION IS MADE INSIDE ONE TRANSACTION, holding the grant row FOR
// UPDATE first and the token row second (always that order — two requests for
// one grant queue, they never deadlock; revokeUserGrants, which starts from a
// person, re-runs once if it meets one). A decision that must outlive a
// refused request — a replayed code or a reused refresh token REVOKES the
// grant — is RETURNED, never thrown: a throw would roll the revocation back.
//
// Times are compared by MySQL (UTC_TIMESTAMP()), never by this process: the
// flags `expired`, `in_window` come back from the SELECT that locked the row.
//
// THE REFRESH CHAIN (§12): a refresh token names the one it replaced
// (`rotated_from`, unique — one successor). Presented:
//   unknown                      → invalid_grant; nothing is revoked
//   unspent, live                → ROTATE: a new pair; this row is spent and
//                                  keeps the new pair encrypted for 60 s; its
//                                  own predecessor's ciphertext is cleared
//   unspent, expired (30 idle d) → invalid_grant
//   spent, inside its 60 s, ciphertext still there, successor refresh unused
//                                → the SAME pair again (a lost response)
//   spent, otherwise             → REUSE: the grant is revoked, committed
'use strict';

const crypto = require('crypto');
const { withTransaction, retryOnDeadlock } = require('../lib/withTransaction');
const { generateToken } = require('../lib/token');
const { setPasswordHash } = require('../lib/userSecrets');
const { sha256, CHALLENGE_RE, writeEnabled } = require('./mcpOauthService');
const mcpLevels = require('../lib/mcpLevels');   // asked through the module object, never copied (its header says why)
const userKind = require('../lib/userKind');

// ── a connection that acts as an AI user (ref/MCP_OAUTH_DESIGN.md §14.11) ───
// mcp_grants.approved_by: the superuser who approved a connection whose user_id is an AI user; NULL for a
// connection that acts for the person who approved it.
//
// SAFE ON A SCHEMA WITHOUT THE COLUMN (scripts/aiUserB1Migrate.js runs per tenant, before or after a deploy).
// ONE mechanism: no statement that a person's connection runs NAMES the column. A grant row is read WHOLE
// (`SELECT *` / `g.*`), and a row that has no `approved_by` reads as approved by nobody (approverOf) — which
// is what every grant on such a schema is. In this file the ONE statement that names it is the INSERT of an
// AI user's connection (approveRequest); on a schema without the column that INSERT fails, nothing is
// written, and the approval is refused in words (`ai_not_set_up`). So no connection that acts as an AI user
// can exist where the column does not. Two more statements name it, both in services/mcpSnippets.js and both
// reached only for such a connection (AI user B2): ownedByForAi (`replaces` through an AI user's connection)
// and reviewsLastHourForApprover (Casey's read of code such a connection filed). A person's flow still names
// it nowhere: where no such connection exists, neither statement is sent.
//
// What such a connection may ever hold: the levels below, and no other — never `dev`, never `send`,
// whatever rows mcp_grant_levels holds for it. Asked at approval, at every token answer and at every call.
const AI_LEVELS = Object.freeze(['read', 'write']);
/** users.user of the superuser who approved the grant, or null. A row read without the column has none. */
function approverOf(g) {
  return !g || g.approved_by === undefined || g.approved_by === null ? null : Number(g.approved_by);
}
/**
 * May this grant act, by WHO it acts as? → null | { reason }. Asked wherever a grant is judged (grantProblem).
 * `g`: the grant row read whole; `u`: its user's row, with user_auth and user_type, read now.
 *   a person, approved by nobody      → as it always was: nothing more is asked
 *   an AI user, approved by someone   → only while that someone is STILL an active superuser (the test of
 *                                       the approval, lib/auth.superuser.rowIsSuperuser, on a row read now)
 *   an AI user approved by nobody, or a person's grant that names an approver → dead: such a row was not
 *                                       written by this code. Refused, never repaired.
 * A refusal here ends nothing: an approver who is disabled or no longer a superuser stops the connection
 * for as long as that is so, as mode 'su' stops a person who is no longer one (resolveAccess, mode_closed).
 */
async function actorProblem(conn, g, u) {
  const approver = approverOf(g);
  const ai = userKind.isAi(u);
  if (!ai && approver === null) return null;
  if (!ai || approver === null) return { reason: 'grant_actor_mismatch' };
  const [[a]] = await conn.query(`SELECT user_auth, roles, user_type FROM users WHERE user = ?`, [approver]);
  if (!require('../lib/auth.superuser').rowIsSuperuser(a)) return { reason: 'approver_not_superuser' };   // lazy require (convention)
  return null;
}

const PREFIX = Object.freeze({ code: 'ycoc_', access: 'ycoa_', refresh: 'ycor_' });
const CODE_SECONDS = 60;
const ACCESS_SECONDS = 60 * 60;
const REFRESH_IDLE_DAYS = 30;
const GRACE_SECONDS = 60;
const DEV_DAYS = 30;
// Is a level row inside its time? A level with no end date is live — except `dev`, which always has one
// (tickDev is its only writer): a `dev` row with no end date was not written by this code and opens nothing.
const LEVEL_LIVE_SQL = `(expires_at > UTC_TIMESTAMP() OR (expires_at IS NULL AND level <> 'dev'))`;
const LEVELS = Object.freeze(['read', 'write', 'send', 'dev']);
// Has the grant `g` a key left to use — an unspent token inside its time? Without one the connection has lapsed.
const HAS_KEY_SQL = `EXISTS (SELECT 1 FROM mcp_tokens t WHERE t.grant_id = g.id AND t.spent_at IS NULL AND t.expires_at > UTC_TIMESTAMP())`;

const TOKEN_RE = /^yco[car]_[A-Za-z0-9]{22}$/;
// RFC 7636 §4.1: 43–128 unreserved characters.
const VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

const mint = (kind) => PREFIX[kind] + generateToken();

/** 'code' | 'access' | 'refresh' | null — by shape alone; says nothing about validity. */
function kindOfToken(raw) {
  if (typeof raw !== 'string' || !TOKEN_RE.test(raw)) return null;
  return raw[3] === 'c' ? 'code' : raw[3] === 'a' ? 'access' : 'refresh';
}

/** PKCE S256: BASE64URL(SHA-256(verifier)) equals the stored challenge. */
function pkceOk(verifier, challenge) {
  if (typeof verifier !== 'string' || !VERIFIER_RE.test(verifier)) return false;
  if (typeof challenge !== 'string' || !CHALLENGE_RE.test(challenge)) return false;
  const got = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
  return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(challenge));
}

/**
 * The log-everyone-out switch (env JWT_VERSION), or null when it is unset or
 * not a whole number. lib/auth.jwtOrApiKey.js checks a staff JWT's version
 * only when the env var is set; a grant is judged the same way — a deploy
 * that lost the variable, or carries a typo, must not END every connection
 * for good. Only two differing whole numbers mean "everyone was logged out".
 */
function currentJwtVersion() {
  const raw = process.env.JWT_VERSION;
  if (raw === undefined || !/^\d{1,9}$/.test(String(raw).trim())) return null;
  return parseInt(raw, 10);
}

/**
 * What a presented refresh token is, from the flags its locked row gave.
 * Pure — the whole reuse rule in one place.
 */
function decideRefresh({ spent, expired, inWindow, hasCipher, successorUnspent }) {
  if (!spent) return expired ? 'expired' : 'rotate';
  return inWindow && hasCipher && successorUnspent ? 'replay' : 'reuse';
}

// lib/credentialCrypto throws at load without its key — required only when a pair is sealed or opened.
const seal = (pair) => require('../lib/credentialCrypto').encrypt(JSON.stringify(pair));
const unseal = (enc) => JSON.parse(require('../lib/credentialCrypto').decrypt(enc));

async function revokeGrant(conn, grantId, reason, by = null) {
  await conn.query(
    `UPDATE mcp_grants SET revoked_at = UTC_TIMESTAMP(), revoked_reason = ?, revoked_by = ?
      WHERE id = ? AND revoked_at IS NULL`,
    [reason, by, grantId]
  );
  // The only token material at rest goes with the grant.
  await conn.query(`UPDATE mcp_tokens SET successor_enc = NULL WHERE grant_id = ? AND successor_enc IS NOT NULL`, [grantId]);
}

/**
 * End EVERY live connection of one person (P1a-4): their password changed, or
 * they were disabled. One transaction: the ids are read WITHOUT a lock, then
 * each grant is locked by its primary key and ended through revokeGrant — the
 * same first lock as every other function here. (A locking read by user_id
 * takes the index entry first and the row second, the reverse of a refresh
 * that is itself revoking the grant: a deadlock, found in review.) A deadlock
 * all the same is re-run once. → the ids ended (often none).
 * A grant approved after the read is not seen: see ref/MCP_OAUTH_DESIGN.md §12.
 * reason: 'user_disabled' | 'user' | 'admin'. by: users.user, or null for the system.
 * 'user_disabled' also ends, with the same reason, every live connection this user APPROVED for an AI
 * user (§14.11): otherwise such a connection would only be refused while its approver is disabled and
 * would work again the moment they are enabled, with no password on them. Read as replacePassword reads
 * them — the AI users' live grants whole, matched here — so no statement of a disable names approved_by.
 * (A password change does not come through here: replacePassword, below, ends
 * the grants in the transaction that writes the hash.)
 * Callers run this BEFORE the change it guards and let a failure stop that
 * change; a connection ended for a change that then failed costs a reconnect.
 */
async function revokeUserGrants(db, userId, reason, by = null) {
  if (!Number.isInteger(userId) || userId < 0) throw new Error('revokeUserGrants: a user id is required');
  if (typeof reason !== 'string' || !reason) throw new Error('revokeUserGrants: a reason is required');
  return retryOnDeadlock(() => withTransaction(db, async (conn) => {
    const [own] = await conn.query(`SELECT id FROM mcp_grants WHERE user_id = ? AND revoked_at IS NULL ORDER BY id`, [userId]);
    const rows = reason === 'user_disabled' ? [...own, ...await approvedForAi(conn, userId, own)].sort((a, b) => a.id - b.id) : own;
    const ended = [];
    for (const r of rows) {
      const [[g]] = await conn.query(`SELECT id, revoked_at FROM mcp_grants WHERE id = ? FOR UPDATE`, [r.id]);
      if (!g || g.revoked_at) continue;            // ended by someone else since the read
      await revokeGrant(conn, r.id, reason, by);
      ended.push(r.id);
    }
    return ended;
  }, { retries: 1 }));
}

/**
 * The live connections `userId` approved for an AI user, less the ones in `own`. → [{ id }]
 * The live grants of AI users are read whole and matched here, so no statement of a password change or of
 * a disable names approved_by (the header of the AI-user section above).
 */
async function approvedForAi(conn, userId, own) {
  const [ofAi] = await conn.query(
    `SELECT g.* FROM mcp_grants g JOIN users u ON u.user = g.user_id WHERE g.revoked_at IS NULL AND ${userKind.aiSql('u')} ORDER BY g.id`);
  return ofAi.filter((g) => approverOf(g) === userId && !own.some((o) => o.id === g.id)).map((g) => ({ id: g.id }));
}

/**
 * Write a person's NEW password hash and end every connection made under the
 * old one — ONE transaction (P1a-4c). → { found, ended: [grant ids] }
 *
 * lib/userSecrets.js setPasswordHash writes the hash, the cleared reset link
 * and password_version + 1. Its first statement takes the users row's
 * exclusive lock, which waits for every approval already past its read of the
 * row (approveRequest reads it FOR SHARE), so each such approval has committed
 * its grant before the list of grants is read here — and is ended with the
 * rest. An approval that reads the row after this commits sees the new
 * version and refuses any sign-in or step-up checked against the old one,
 * whenever its token was signed. Nothing survives the change, and nothing
 * made with the old password can be made after it.
 *
 * only: what the caller's own check rested on, re-tested under the locks — the
 * routes check first and then spend a slow hash, and the row may have moved
 * meanwhile. { version } — the password_version read with the current hash
 * that was just verified (a person changing their own); { resetToken } — the
 * emailed link, still stored and unexpired. No row matched → found: false,
 * nothing written: a change that lost to another one never overwrites it. An
 * admin's set-password passes nothing: it replaces whatever is there.
 *
 * A failure anywhere rolls the password back with the rest: neither "new
 * password, old connections alive" nor "connections ended for a change that
 * failed". Grants are locked by primary key, as everywhere in this file.
 * by: users.user, or null (the emailed reset link).
 */
async function replacePassword(db, userId, hash, by = null, only = {}) {
  if (!Number.isInteger(userId) || userId < 0) throw new Error('replacePassword: a user id is required');
  if (typeof hash !== 'string' || !hash) throw new Error('replacePassword: a hash is required');
  const keys = Object.keys(only);
  const byVersion = keys.length === 1 && keys[0] === 'version' && Number.isInteger(only.version) && only.version >= 0;
  const byLink = keys.length === 1 && keys[0] === 'resetToken' && typeof only.resetToken === 'string' && !!only.resetToken;
  if (keys.length && !byVersion && !byLink) {
    throw new Error('replacePassword: only takes { version } or { resetToken }');
  }
  return retryOnDeadlock(() => withTransaction(db, async (conn) => {
    if (!await setPasswordHash(conn, userId, hash, only)) return { found: false, ended: [] };
    const [own] = await conn.query(`SELECT id FROM mcp_grants WHERE user_id = ? AND revoked_at IS NULL ORDER BY id`, [userId]);
    // …and every connection this person APPROVED for an AI user (§14.11): it was approved by someone who knew
    // the old password (approvedForAi).
    const rows = [...own, ...await approvedForAi(conn, userId, own)].sort((a, b) => a.id - b.id);
    const ended = [];
    for (const r of rows) {
      const [[g]] = await conn.query(`SELECT id, revoked_at FROM mcp_grants WHERE id = ? FOR UPDATE`, [r.id]);
      if (!g || g.revoked_at) continue;            // ended by someone else since the read
      await revokeGrant(conn, r.id, 'password_change', by);
      ended.push(r.id);
    }
    return { found: true, ended };
  }, { retries: 1 }));
}

/**
 * End ONE connection from the connections page (P1a-4b).
 * who: { userId, any } — `any` (a superuser, stepped up) may end anyone's; otherwise only their own.
 * → { ok: true, grantId, userId, already } | { ok: false, reason: 'not_found' }
 * Someone else's grant answers not_found, the same as no grant: the page never
 * confirms that an id exists. A grant already ended is ok (already: true) and
 * keeps its first reason. The reason is 'user' for one's own, 'admin' otherwise.
 * A connection that acts as an AI user is its APPROVER's own here (§14.11): the
 * person who approved it ends it as they end one of theirs, superuser or not.
 */
async function revokeOne(db, grantId, who) {
  if (!Number.isInteger(grantId) || grantId < 1) throw new Error('revokeOne: a grant id is required');
  if (!who || !Number.isInteger(who.userId)) throw new Error('revokeOne: who is required');
  return retryOnDeadlock(() => withTransaction(db, async (conn) => {
    const [[g]] = await conn.query(`SELECT * FROM mcp_grants WHERE id = ? FOR UPDATE`, [grantId]);
    const own = !!g && (g.user_id === who.userId || approverOf(g) === who.userId);
    if (!g || (!own && who.any !== true)) return { ok: false, reason: 'not_found' };
    if (g.revoked_at) return { ok: true, grantId: g.id, userId: g.user_id, already: true };
    await revokeGrant(conn, g.id, own ? 'user' : 'admin', who.userId);
    return { ok: true, grantId: g.id, userId: g.user_id, already: false };
  }, { retries: 1 }));
}

/**
 * Can this grant still be used NOW? ONE test, for the connections page (listGrants) and for whatever asks
 * whether a connection is live without presenting a token (services/mcpSnippets.js isRunnable). `g` holds the
 * grant's revoked_at and jwt_version, has_key (HAS_KEY_SQL) and its person's users.user_auth; `version` is
 * currentJwtVersion() — a whole number, or null when the switch is unset. Not ended, a key left, not signed
 * out everywhere since, its person still authorized: the tests a token request makes (grantProblem).
 * FAILS CLOSED: a field that was not read, or a `version` that was not passed (undefined), is not live.
 */
function grantIsLive(g, version) {
  if (!g || (version !== null && !Number.isInteger(version))) return false;
  return !g.revoked_at && !!Number(g.has_key) && (version === null || Number(g.jwt_version) === version) && String(g.user_auth || '').startsWith('authorized');
}

const LIST_ENDED_DAYS = 30;
const LIST_MAX = 200;

/**
 * The connections page's list (P1a-4b): live grants, and those ended in the
 * last 30 days, newest first. userId: whose; null = everyone's (a superuser).
 * No token, hash or ciphertext is read. `live` is false for a grant that is
 * not marked ended but can no longer be used: signed out everywhere since, its
 * person disabled (the tests a token request makes of the grant), or no key of
 * it left that could be presented — `lapsed`: its refresh token ran out
 * unused, or its code was never exchanged. A lapsed grant row is not marked
 * ended (§12 P1a-4a), so the page says so itself.
 *
 * `levels` are the levels that open something NOW by the rows — the test the
 * gate makes (LEVEL_LIVE_SQL, not removed) — and `dev` is among them only for
 * a person who may hold it (lib/mcpLevels.mayHoldDev), as at the gate.
 * `dev` says what became of the developer level's row, so the page can tell
 * "never on" from "ran out": null (no row) | { state: 'live' | 'lapsed' |
 * 'removed', expiresAt }. It is read beside `levels` and decides nothing: the
 * gate is resolveAccess, which this function does not feed. No other level's
 * dead row is reported.
 *
 * A CONNECTION THAT ACTS AS AN AI USER (§14.11) carries `actsAs`, and only such
 * a row does: { ai, name, asStaff, approvedBy: { id, username, name } | null,
 * ok }. `ok` is the gate's own test of who it acts as (actorProblem): its user
 * is an AI user and its approver is still an active superuser; `live` is false
 * without it. One's own list (userId) holds the connections one APPROVED for an
 * AI user beside one's own: the AI users' grants are read with it and matched
 * here, so the statement names no approved_by. Its levels are never more than
 * AI_LEVELS.
 */
async function listGrants(db, userId = null) {
  if (userId !== null && !Number.isInteger(userId)) throw new Error('listGrants: userId is a whole number or null');
  const [read] = await db.query(
    `SELECT g.*, u.username, u.user_auth, u.roles, u.user_type,
            c.client_id, c.client_name,
            ${HAS_KEY_SQL} AS has_key
       FROM mcp_grants g
       JOIN mcp_clients c ON c.id = g.mcp_client_id
       LEFT JOIN users u ON u.user = g.user_id
      WHERE (g.revoked_at IS NULL OR g.revoked_at > UTC_TIMESTAMP() - INTERVAL ${LIST_ENDED_DAYS} DAY)
        ${userId === null ? '' : `AND (g.user_id = ? OR ${userKind.aiSql('u')})`}
      ORDER BY ${userId === null ? '' : '(g.user_id = ?) DESC, '}(g.revoked_at IS NULL) DESC, g.id DESC
      LIMIT ${LIST_MAX}`,
    userId === null ? [] : [userId, userId]);
  // One's own list: one's own, and the AI users' connections one approved — in the order of the page.
  const rows = userId === null ? read
    : read.filter((r) => r.user_id === userId || approverOf(r) === userId)
      .sort((a, b) => (!a.revoked_at === !b.revoked_at ? b.id - a.id : a.revoked_at ? 1 : -1));
  // The statement's LIMIT may have cut rows that the filter above would have kept: said on the answer
  // (`capped`, a property of the array), from what was READ, not from what is left.
  const said = (list) => Object.defineProperty(list, 'capped', { value: read.length >= LIST_MAX, enumerable: false });
  if (!rows.length) return said([]);
  // Who approved, and the AI users' names and switch: read only when a listed connection acts as an AI user
  // or names an approver, so a list of people's own connections sends no such statement.
  const special = rows.filter((r) => userKind.isAi(r) || approverOf(r) !== null);
  const whoIds = [...new Set(special.flatMap((r) => [Number(r.user_id), approverOf(r)]).filter((id) => id !== null))];
  const [who] = whoIds.length
    ? await db.query(`SELECT user, username, user_name, user_auth, roles, user_type, ai_as_staff FROM users WHERE user IN (?)`, [whoIds])
    : [[]];
  const whoIs = (id) => who.find((x) => Number(x.user) === Number(id)) || null;
  const rowIsSuperuser = require('../lib/auth.superuser').rowIsSuperuser;   // lazy require (convention)
  const actsAsOf = (r) => {
    const by = approverOf(r);
    const ai = userKind.isAi(r);
    if (!ai && by === null) return null;                       // a person's own connection: no such key
    const a = by === null ? null : whoIs(by);
    const me = whoIs(r.user_id);
    return {
      ai,
      name: ai && me && me.user_name != null ? String(me.user_name) : null,
      asStaff: ai && !!me && userKind.flagsOf(me).as_staff,
      approvedBy: by === null ? null : { id: by, username: a && a.username != null ? String(a.username) : null, name: a && a.user_name != null ? String(a.user_name) : null },
      ok: ai && by !== null && rowIsSuperuser(a) === true,
    };
  };
  const [levels] = await db.query(
    `SELECT grant_id, level, expires_at FROM mcp_grant_levels
      WHERE grant_id IN (?) AND removed_at IS NULL AND ${LEVEL_LIVE_SQL}
      ORDER BY grant_id, id`, [rows.map((r) => r.id)]);
  // The developer level's row whatever its state (the same test of "live" devState makes).
  const [devRows] = await db.query(
    `SELECT grant_id, expires_at, (removed_at IS NOT NULL) AS removed,
            (expires_at IS NOT NULL AND expires_at > UTC_TIMESTAMP()) AS live
       FROM mcp_grant_levels WHERE grant_id IN (?) AND level = 'dev'`, [rows.map((r) => r.id)]);
  const devOf = (id) => {
    const l = devRows.find((x) => x.grant_id === id);
    if (!l) return null;
    return { state: Number(l.removed) ? 'removed' : Number(l.live) ? 'live' : 'lapsed', expiresAt: l.expires_at };
  };
  const mayDev = (r) => mcpLevels.isShipped(mcpLevels.DEV) && mcpLevels.mayHoldDev({ user_auth: r.user_auth, roles: r.roles, user_type: r.user_type });
  const version = currentJwtVersion();
  return said(rows.map((r) => ({ ...r, acts: actsAsOf(r) })).map((r) => ({
    id: r.id,
    userId: r.user_id,
    username: r.username == null ? null : String(r.username),
    clientName: r.client_name == null ? null : String(r.client_name),
    clientId: String(r.client_id),
    redirectUri: String(r.redirect_uri),
    host: String(r.host),
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    endedAt: r.revoked_at,
    endedReason: r.revoked_reason,
    live: grantIsLive(r, version) && (r.acts === null || r.acts.ok),
    lapsed: !r.revoked_at && !r.has_key,
    levels: levels.filter((l) => l.grant_id === r.id && (l.level !== mcpLevels.DEV || mayDev(r)) && (r.acts === null || AI_LEVELS.includes(l.level))).map((l) => ({ level: String(l.level), expiresAt: l.expires_at })),
    dev: devOf(r.id),
    ...(r.acts === null ? {} : { actsAs: r.acts }),
  })));
}

/** Lock the grant, with its client's id. → row | null */
async function lockGrant(conn, grantId) {
  const [[g]] = await conn.query(`SELECT * FROM mcp_grants WHERE id = ? FOR UPDATE`, [grantId]);
  if (!g) return null;
  const [[c]] = await conn.query(`SELECT client_id FROM mcp_clients WHERE id = ?`, [g.mcp_client_id]);
  g.client_url = c ? c.client_id : null;
  return g;
}

/**
 * Is this grant still good for this caller? → null | { reason, revoke? }
 * Re-checked on EVERY token request: the client, the host, the resource, the
 * log-everyone-out version, that the user is still an authorized user, and —
 * for a connection that acts as an AI user — who it acts as (actorProblem).
 * `g` is the grant row read whole (lockGrant; resolveAccess's `g.*`).
 */
async function grantProblem(conn, g, { clientId, resource, host }) {
  if (g.revoked_at) return { reason: 'grant_revoked' };
  if (g.client_url !== clientId) return { reason: 'client_mismatch' };
  // A grant belongs to the app host it was made on (§4.4) — always, not only when `resource` is sent.
  if (host !== g.host) return { reason: 'host_mismatch' };
  if (resource !== undefined && resource !== g.resource) return { reason: 'resource_mismatch' };
  const ver = currentJwtVersion();
  if (ver !== null && Number(g.jwt_version) !== ver) return { reason: 'jwt_version', revoke: 'jwt_version' };
  const [[u]] = await conn.query(`SELECT user_auth, user_type FROM users WHERE user = ?`, [g.user_id]);
  if (!u || !String(u.user_auth || '').startsWith('authorized')) return { reason: 'user_not_authorized', revoke: 'user_disabled' };
  return actorProblem(conn, g, u);
}

async function scopeOf(conn, grantId) {
  const [rows] = await conn.query(
    `SELECT level FROM mcp_grant_levels
      WHERE grant_id = ? AND removed_at IS NULL AND ${LEVEL_LIVE_SQL}
      ORDER BY id`,
    [grantId]
  );
  return rows.map((r) => r.level).join(' ');
}

/**
 * The `scope` a token answer STATES: the live levels, with `dev` among them
 * only while it would open something at the gate — the level has shipped and
 * the grant's person may hold it now (the test resolveAccess makes). The
 * string decides nothing; it is kept from saying more than the gate gives.
 */
async function scopeToSay(conn, g) {
  let live = (await scopeOf(conn, g.id)).split(' ').filter(Boolean);
  // A connection that acts as an AI user says no level it can never use (AI_LEVELS).
  if (approverOf(g) !== null) live = live.filter((l) => AI_LEVELS.includes(l));
  // `write` is said only while the firm's switch is on (the gate's own test, resolveAccess).
  if (live.includes(mcpLevels.WRITE) && !(mcpLevels.isShipped(mcpLevels.WRITE) && await writeEnabled(conn))) live = live.filter((l) => l !== mcpLevels.WRITE);
  if (!live.includes(mcpLevels.DEV)) return live.join(' ');
  const [[u]] = await conn.query(`SELECT user_auth, roles, user_type FROM users WHERE user = ?`, [g.user_id]);
  return live.filter((l) => l !== mcpLevels.DEV || (mcpLevels.isShipped(mcpLevels.DEV) && mcpLevels.mayHoldDev(u))).join(' ');
}

/** A new access + refresh pair for a grant. `rotatedFrom` = the refresh row it replaces, or null. */
async function issuePair(conn, grantId, rotatedFrom) {
  const pair = { access_token: mint('access'), refresh_token: mint('refresh') };
  await conn.query(
    `INSERT INTO mcp_tokens (token_hash, kind, grant_id, expires_at) VALUES (?, 'access', ?, UTC_TIMESTAMP() + INTERVAL ? SECOND)`,
    [sha256(pair.access_token), grantId, ACCESS_SECONDS]
  );
  await conn.query(
    `INSERT INTO mcp_tokens (token_hash, kind, grant_id, rotated_from, expires_at) VALUES (?, 'refresh', ?, ?, UTC_TIMESTAMP() + INTERVAL ? DAY)`,
    [sha256(pair.refresh_token), grantId, rotatedFrom, REFRESH_IDLE_DAYS]
  );
  await conn.query(`UPDATE mcp_grants SET last_used_at = UTC_TIMESTAMP(), idle_warned_at = NULL WHERE id = ?`, [grantId]);
  return pair;
}

const answer = (pair, scope, expiresIn = ACCESS_SECONDS) => ({
  ok: true,
  body: { access_token: pair.access_token, token_type: 'Bearer', expires_in: expiresIn, refresh_token: pair.refresh_token, scope },
});
const refuse = (reason, extra = {}) => ({ ok: false, reason, ...extra });

/**
 * grant_type=authorization_code.
 * p: { code, clientId, host, redirectUri, codeVerifier, resource?, limitGrant? }
 * → { ok, body, grantId } | { ok:false, reason, grantId?, revoked? }
 */
async function exchangeCode(db, p) {
  if (kindOfToken(p.code) !== 'code') return refuse('code_unknown');
  return withTransaction(db, async (conn) => {
    const [[seen]] = await conn.query(`SELECT id, grant_id FROM mcp_tokens WHERE token_hash = ? AND kind = 'code'`, [sha256(p.code)]);
    if (!seen) return refuse('code_unknown');
    const g = await lockGrant(conn, seen.grant_id);
    if (!g) return refuse('code_unknown');
    const [[t]] = await conn.query(
      `SELECT id, auth_request_id, spent_at, (expires_at <= UTC_TIMESTAMP()) AS expired FROM mcp_tokens WHERE id = ? FOR UPDATE`,
      [seen.id]
    );
    const out = { grantId: g.id };
    if (p.limitGrant && p.limitGrant(g.id)) return refuse('slow_down', out);

    // A code is used once. A second use means it was copied: the grant it made is ended.
    if (t.spent_at) {
      if (!g.revoked_at) await revokeGrant(conn, g.id, 'code_replay');
      return refuse('code_replay', { ...out, revoked: !g.revoked_at });
    }
    const bad = await grantProblem(conn, g, p);
    if (bad) {
      if (bad.revoke) await revokeGrant(conn, g.id, bad.revoke);
      return refuse(bad.reason, { ...out, revoked: !!bad.revoke });
    }
    if (Number(t.expired)) return refuse('code_expired', out);

    const [[rq]] = await conn.query(`SELECT redirect_uri, code_challenge FROM mcp_auth_requests WHERE id = ?`, [t.auth_request_id]);
    if (!rq) return refuse('code_unknown', out);
    if (p.redirectUri !== rq.redirect_uri) return refuse('redirect_uri_mismatch', out);
    if (!pkceOk(p.codeVerifier, rq.code_challenge)) return refuse('pkce_failed', out);
    // Fail HERE, before a connection is made, if refresh could never work
    // (the module throws at load without its key) — not an hour later.
    require('../lib/credentialCrypto');

    await conn.query(`UPDATE mcp_tokens SET spent_at = UTC_TIMESTAMP() WHERE id = ?`, [t.id]);
    const pair = await issuePair(conn, g.id, null);
    return { ...answer(pair, await scopeToSay(conn, g)), ...out };
  }, { retries: 1 });
}

/**
 * grant_type=refresh_token.
 * p: { refreshToken, clientId, host, resource?, limitGrant? }
 */
async function refresh(db, p) {
  if (kindOfToken(p.refreshToken) !== 'refresh') return refuse('refresh_unknown');
  return withTransaction(db, async (conn) => {
    const [[seen]] = await conn.query(`SELECT id, grant_id FROM mcp_tokens WHERE token_hash = ? AND kind = 'refresh'`, [sha256(p.refreshToken)]);
    if (!seen) return refuse('refresh_unknown');
    const g = await lockGrant(conn, seen.grant_id);
    if (!g) return refuse('refresh_unknown');
    const [[t]] = await conn.query(
      `SELECT id, rotated_from, spent_at, successor_enc,
              (expires_at <= UTC_TIMESTAMP()) AS expired,
              (successor_until IS NOT NULL AND successor_until >= UTC_TIMESTAMP()) AS in_window,
              TIMESTAMPDIFF(SECOND, spent_at, UTC_TIMESTAMP()) AS since_spent
         FROM mcp_tokens WHERE id = ? FOR UPDATE`,
      [seen.id]
    );
    const out = { grantId: g.id };
    if (p.limitGrant && p.limitGrant(g.id)) return refuse('slow_down', out);

    const bad = await grantProblem(conn, g, p);
    if (bad) {
      if (bad.revoke) await revokeGrant(conn, g.id, bad.revoke);
      return refuse(bad.reason, { ...out, revoked: !!bad.revoke });
    }

    let successorUnspent = false;
    if (t.spent_at) {
      const [[next]] = await conn.query(`SELECT spent_at FROM mcp_tokens WHERE rotated_from = ? FOR UPDATE`, [t.id]);
      successorUnspent = !!next && !next.spent_at;
    }
    const what = decideRefresh({
      spent: !!t.spent_at, expired: !!Number(t.expired), inWindow: !!Number(t.in_window),
      hasCipher: !!t.successor_enc, successorUnspent,
    });

    // Any ciphertext of this grant whose 60 seconds are over goes now — after
    // the decision above, which read this row's own. (One left by a client
    // that never comes back is the sweep's: §12.)
    await conn.query(
      `UPDATE mcp_tokens SET successor_enc = NULL WHERE grant_id = ? AND successor_enc IS NOT NULL AND successor_until < UTC_TIMESTAMP()`,
      [g.id]
    );
    if (what === 'expired') return refuse('refresh_expired', out);
    if (what === 'reuse') {
      await revokeGrant(conn, g.id, 'refresh_reuse');
      return refuse('refresh_reuse', { ...out, revoked: true });
    }
    if (what === 'replay') {
      const pair = unseal(t.successor_enc);
      return { ...answer(pair, await scopeToSay(conn, g), Math.max(1, ACCESS_SECONDS - Number(t.since_spent || 0))), ...out, replayed: true };
    }
    // rotate
    const pair = await issuePair(conn, g.id, t.id);
    const sealed = seal(pair);
    await conn.query(
      `UPDATE mcp_tokens SET spent_at = UTC_TIMESTAMP(), successor_enc = ?, successor_until = UTC_TIMESTAMP() + INTERVAL ? SECOND WHERE id = ?`,
      [sealed, GRACE_SECONDS, t.id]
    );
    // The successor of the row before this one has now been used: its window is over.
    if (t.rotated_from != null) await conn.query(`UPDATE mcp_tokens SET successor_enc = NULL WHERE id = ?`, [t.rotated_from]);
    return { ...answer(pair, await scopeToSay(conn, g)), ...out };
  }, { retries: 1 });
}

/**
 * /oauth/revoke (RFC 7009): an access or refresh token of a live grant, from
 * that grant's own client, ends the grant. Anything else changes nothing —
 * and the route answers 200 either way.
 * → { revoked: boolean, grantId? }
 */
async function revokeByToken(db, { token, clientId }) {
  const kind = kindOfToken(token);
  if (kind !== 'access' && kind !== 'refresh') return { revoked: false };
  return withTransaction(db, async (conn) => {
    const [[seen]] = await conn.query(`SELECT grant_id FROM mcp_tokens WHERE token_hash = ? AND kind = ?`, [sha256(token), kind]);
    if (!seen) return { revoked: false };
    const g = await lockGrant(conn, seen.grant_id);
    if (!g || g.revoked_at || g.client_url !== clientId) return { revoked: false, grantId: g ? g.id : undefined };
    await revokeGrant(conn, g.id, 'client');
    return { revoked: true, grantId: g.id };
  }, { retries: 1 });
}

// ── /mcp, per request (P1b-4) ───────────────────────────────────────────────

/**
 * Whose connection is this access token, and what may it do NOW (§4.2)?
 * p: { token, host, mode } — host: the verified app host of the request;
 *    mode: 'su' (only a superuser's connection answers) | 'on'.
 * → { ok:true, grant: { id, clientId, clientUrl, clientName, levels, approvedBy },
 *     user: { id, username, user_type, user_auth, roles, su, ai } }
 *   | { ok:false, reason, grantId?, revoked? }
 *
 * Nothing here is cached: the token row, the grant, the users row and the
 * levels are read on every request, so a revoked grant, a disabled user, a
 * removed or lapsed level and a role taken away all hold from the next call.
 * It only READS — unless the grant has to end (the user is no longer
 * authorized; everyone was logged out): then one transaction locks the grant
 * and ends it through revokeGrant, as a token request would, and the refusal
 * is returned.
 *
 * `levels` are the grant's live ones in LEVELS order. `dev` is among them only
 * while ALL THREE hold, each asked here on every request (§5): the level has
 * shipped (lib/mcpLevels.isShipped), its own 30-day clock has not run out and
 * it was not removed (scopeOf), and the person may hold it NOW
 * (lib/mcpLevels.mayHoldDev, on the row just read). devState() below says
 * which of them failed, for the refusal a tool gives.
 * `write` is among them only while the level has shipped and the firm's
 * switch mcp_write_enabled is on, read here on every request.
 *
 * A CONNECTION THAT ACTS AS AN AI USER (§14.11; `user.ai`, `grant.approvedBy`):
 * `user` is the AI user's OWN row — its id, its name, its roles less every
 * role an AI user may never hold (lib/userKind.AI_REFUSED_ROLES), never a
 * superuser. Nothing of its approver is in the answer but the id. It answers
 * only while grantProblem's actorProblem passes — on this request. In mode
 * 'su' it answers on its APPROVER's standing, which that test has just read:
 * the one case where the user of a connection is not itself a superuser.
 * Its levels are never more than AI_LEVELS.
 */
async function resolveAccess(db, p) {
  if (kindOfToken(p.token) !== 'access') return refuse('token_unknown');
  if (typeof p.host !== 'string' || !p.host) return refuse('host_mismatch');
  if (p.mode !== 'su' && p.mode !== 'on') return refuse('mode_closed');
  const [[t]] = await db.query(
    `SELECT grant_id, (expires_at <= UTC_TIMESTAMP()) AS expired FROM mcp_tokens WHERE token_hash = ? AND kind = 'access'`,
    [sha256(p.token)]
  );
  if (!t) return refuse('token_unknown');
  const out = { grantId: t.grant_id };
  if (Number(t.expired) !== 0) return refuse('token_expired', out);
  const [[g]] = await db.query(
    `SELECT g.*, c.client_id AS client_url, c.client_name
       FROM mcp_grants g JOIN mcp_clients c ON c.id = g.mcp_client_id
      WHERE g.id = ?`,
    [t.grant_id]
  );
  if (!g) return refuse('token_unknown', out);

  // The same questions a token request asks (the client is the grant's own here: the token names the grant).
  let bad = await grantProblem(db, g, { clientId: g.client_url, resource: `https://${p.host}/mcp`, host: p.host });
  let u = null;
  if (!bad) {
    [[u]] = await db.query(`SELECT user, username, user_type, user_auth, roles FROM users WHERE user = ?`, [g.user_id]);
    if (!u || !String(u.user_auth || '').startsWith('authorized')) bad = { reason: 'user_not_authorized', revoke: 'user_disabled' };
  }
  if (bad) {
    if (bad.revoke) {
      await withTransaction(db, async (conn) => {
        const locked = await lockGrant(conn, g.id);
        if (locked && !locked.revoked_at) await revokeGrant(conn, g.id, bad.revoke);
      }, { retries: 1 });
    }
    return refuse(bad.reason, { ...out, revoked: !!bad.revoke });
  }

  const su = require('../lib/auth.superuser').rowIsSuperuser(u);   // lazy require (convention)
  // The row just read and the grant must still say the same thing about who this is (grantProblem judged a
  // read of its own a moment ago): an AI user exactly when the grant names an approver. Fail closed.
  const ai = userKind.isAi(u);
  const approvedBy = approverOf(g);
  if (ai !== (approvedBy !== null)) return refuse('grant_actor_mismatch', out);
  if (p.mode === 'su' && !su && !ai) return refuse('mode_closed', out);
  const live = (await scopeOf(db, g.id)).split(' ');
  // `write` (P3) opens something only while the level has shipped AND the firm's switch (mcp_write_enabled) is
  // exactly '1' — asked here on every request, never cached; a switch that cannot be read is off (writeEnabled
  // never throws). A grant whose `write` is switched off keeps its other levels.
  const writeOn = live.includes(mcpLevels.WRITE) && mcpLevels.isShipped(mcpLevels.WRITE) && await writeEnabled(db) === true;
  const levels = LEVELS.filter((l) => live.includes(l)
    && (!ai || AI_LEVELS.includes(l))
    && (l !== mcpLevels.DEV || (mcpLevels.isShipped(mcpLevels.DEV) && mcpLevels.mayHoldDev(u)))
    && (l !== mcpLevels.WRITE || writeOn));
  const roles = String(u.roles || '').split(',').filter(Boolean).filter((r) => !ai || !userKind.AI_REFUSED_ROLES.includes(r));
  return {
    ok: true,
    grant: { id: g.id, clientId: g.mcp_client_id, clientUrl: g.client_url, clientName: g.client_name || null, levels, approvedBy },
    user: { id: u.user, username: u.username, user_type: u.user_type, user_auth: u.user_auth, roles, su, ai },
  };
}

// ── the developer level (P1c-3a) ────────────────────────────────────────────
// Its row is mcp_grant_levels (grant_id, 'dev'): `expires_at` is its own clock
// — DEV_DAYS after the last password-confirmed tick, by MySQL's clock — and
// `removed_at` a narrowing. A lapsed or removed level ends nothing: the grant
// and its other levels go on; the level just stops opening its tools
// (resolveAccess). Who may hold it and whether it has shipped: lib/mcpLevels.js.

/**
 * Why `dev` is, or is not, live on this grant NOW — for the refusal a tool
 * gives and its log row. The DECISION is resolveAccess's; this only names it.
 * → 'not_shipped' | 'not_allowed' | 'not_held' | 'removed' | 'lapsed' | 'live'
 */
async function devState(db, { grantId, userId }) {
  if (!mcpLevels.isShipped(mcpLevels.DEV)) return 'not_shipped';
  const [[u]] = await db.query(`SELECT user_auth, roles, user_type FROM users WHERE user = ?`, [userId]);
  if (!mcpLevels.mayHoldDev(u)) return 'not_allowed';
  const [[l]] = await db.query(
    `SELECT removed_at, (expires_at IS NOT NULL AND expires_at > UTC_TIMESTAMP()) AS live
       FROM mcp_grant_levels WHERE grant_id = ? AND level = 'dev'`,
    [grantId]
  );
  if (!l) return 'not_held';
  if (l.removed_at) return 'removed';
  return Number(l.live) ? 'live' : 'lapsed';
}

/**
 * Why `write` is, or is not, open on this grant NOW — for the refusal its
 * tool gives and the log row. The DECISION is resolveAccess's; this only
 * names it. → 'not_shipped' | 'not_held' | 'off' | 'live'
 *   not_held  the grant has no live row of the level (never ticked, or removed)
 *   off       it holds the level, and the firm's switch is off or unreadable
 */
async function writeState(db, { grantId }) {
  if (!mcpLevels.isShipped(mcpLevels.WRITE)) return 'not_shipped';
  const [[l]] = await db.query(
    `SELECT id FROM mcp_grant_levels WHERE grant_id = ? AND level = 'write' AND removed_at IS NULL AND ${LEVEL_LIVE_SQL}`,
    [grantId]
  );
  if (!l) return 'not_held';
  return (await writeEnabled(db)) === true ? 'live' : 'off';
}

/**
 * One connection, as its OWNER may see it — for the routes that change a
 * level. Someone else's grant is null, the same as no grant.
 * `lapsed`: not ended, but no key of it is left to use (the test listGrants
 * makes) — the app has to connect again before anything is added to it.
 * → null | { id, host, redirectUri, clientId, clientName, ended, lapsed }
 */
async function ownGrant(db, grantId, userId) {
  if (!Number.isInteger(grantId) || grantId < 1 || !Number.isInteger(userId)) return null;
  const [[g]] = await db.query(
    `SELECT g.id, g.host, g.redirect_uri, g.revoked_at, c.client_id, c.client_name,
            ${HAS_KEY_SQL} AS has_key
       FROM mcp_grants g JOIN mcp_clients c ON c.id = g.mcp_client_id
      WHERE g.id = ? AND g.user_id = ?`,
    [grantId, userId]
  );
  if (!g) return null;
  return { id: g.id, host: String(g.host), redirectUri: String(g.redirect_uri), clientId: String(g.client_id), clientName: g.client_name == null ? null : String(g.client_name), ended: !!g.revoked_at, lapsed: !g.revoked_at && !Number(g.has_key) };
}

/**
 * Tick, or tick again, the developer level on one of a person's OWN live
 * connections: the clock starts over — DEV_DAYS from now.
 *
 * WHO may ask is the caller's rule (a real sign-in, the password step-up, the
 * reset-address rule: routes/api.mcpOauthConsent.js). What is refused HERE,
 * under the locks, whatever the caller checked: a level that has not shipped;
 * a grant that is not this person's (not_found — the same as no grant), that
 * has ended, has lapsed (no key left to use), or that belongs to another app
 * host; everyone logged out since;
 * a person no longer authorized or who may not hold the level NOW; and a
 * password that is no longer theirs — `passwordVersion` is the
 * users.password_version the step-up (or the sign-in) behind this was checked
 * against, and must equal the row's.
 *
 * Locks: the grant's row, FOR UPDATE, and no other. That one lock is what
 * orders a tick against a password change, because replacePassword ends EVERY
 * live grant of the person under the same lock and a tick needs a live grant:
 * whichever takes the row first, the grant ends — a tick that won it commits
 * and is ended with its grant; one that lost it reads the grant as ended and
 * is refused. (approveRequest locks the users row instead because it makes a
 * NEW grant, which a password change already under way would not list.) The
 * users row is read after the lock is held, without one of its own.
 *
 * p: { grantId, userId, host, passwordVersion?: integer (absent = 0) }
 * → { ok: true, grantId, expiresAt, renewed } | { ok: false, reason }
 *   renewed: the level was live already (a re-tick); false for a first tick,
 *   or one after it lapsed or was removed.
 */
async function tickDev(db, p) {
  if (!mcpLevels.isShipped(mcpLevels.DEV)) return refuse('not_shipped');
  if (!Number.isInteger(p.grantId) || p.grantId < 1) return refuse('not_found');
  if (!Number.isInteger(p.userId)) return refuse('user');
  return retryOnDeadlock(() => withTransaction(db, async (conn) => {
    const [[g]] = await conn.query(`SELECT id, user_id, host, jwt_version, revoked_at FROM mcp_grants WHERE id = ? FOR UPDATE`, [p.grantId]);
    const [[u]] = await conn.query(`SELECT user_auth, roles, user_type, password_version FROM users WHERE user = ?`, [p.userId]);
    if (!u || !String(u.user_auth || '').startsWith('authorized')) return refuse('user');
    if (!g || g.user_id !== p.userId) return refuse('not_found');
    if (g.revoked_at) return refuse('grant_revoked');
    if (p.host !== g.host) return refuse('host_mismatch');
    const ver = currentJwtVersion();
    if (ver !== null && Number(g.jwt_version) !== ver) return refuse('jwt_version');
    const [[k]] = await conn.query(`SELECT ${HAS_KEY_SQL} AS has_key FROM mcp_grants g WHERE g.id = ?`, [g.id]);
    if (!k || !Number(k.has_key)) return refuse('grant_lapsed');   // no key left: nothing is added to a connection that no longer works
    if (!mcpLevels.mayHoldDev(u)) return refuse('not_allowed');
    const proven = p.passwordVersion === undefined ? 0 : p.passwordVersion;
    if (!Number.isInteger(proven) || proven !== Number(u.password_version)) return refuse('password_changed');

    const [[was]] = await conn.query(
      `SELECT id, removed_at, (expires_at IS NOT NULL AND expires_at > UTC_TIMESTAMP()) AS live
         FROM mcp_grant_levels WHERE grant_id = ? AND level = 'dev' FOR UPDATE`,
      [g.id]
    );
    if (was) {
      await conn.query(
        `UPDATE mcp_grant_levels
            SET granted_at = UTC_TIMESTAMP(), expires_at = UTC_TIMESTAMP() + INTERVAL ? DAY, granted_by = ?, expiry_warned_at = NULL, removed_at = NULL
          WHERE id = ?`,
        [DEV_DAYS, p.userId, was.id]
      );
    } else {
      await conn.query(
        `INSERT INTO mcp_grant_levels (grant_id, level, granted_at, granted_by, expires_at) VALUES (?, 'dev', UTC_TIMESTAMP(), ?, UTC_TIMESTAMP() + INTERVAL ? DAY)`,
        [g.id, p.userId, DEV_DAYS]
      );
    }
    const [[now]] = await conn.query(`SELECT expires_at FROM mcp_grant_levels WHERE grant_id = ? AND level = 'dev'`, [g.id]);
    return { ok: true, grantId: g.id, expiresAt: now ? now.expires_at : null, renewed: !!(was && !was.removed_at && Number(was.live)) };
  }, { retries: 1 }));
}

/**
 * Narrow one's OWN connection by one level: the level is off until it is
 * ticked again. No password is asked — taking access away is always safe.
 * → { ok: true, grantId, already } | { ok: false, reason: 'not_found' }
 * Someone else's grant, an ended one and a level the grant never held are all
 * not_found. A level already removed is ok (already: true).
 */
async function removeLevel(db, p) {
  if (!Number.isInteger(p.grantId) || p.grantId < 1 || !Number.isInteger(p.userId)) return refuse('not_found');
  if (typeof p.level !== 'string' || !LEVELS.includes(p.level)) return refuse('not_found');
  return retryOnDeadlock(() => withTransaction(db, async (conn) => {
    const [[g]] = await conn.query(`SELECT id, user_id, revoked_at FROM mcp_grants WHERE id = ? FOR UPDATE`, [p.grantId]);
    if (!g || g.user_id !== p.userId || g.revoked_at) return refuse('not_found');
    const [[l]] = await conn.query(`SELECT id, removed_at FROM mcp_grant_levels WHERE grant_id = ? AND level = ? FOR UPDATE`, [g.id, p.level]);
    if (!l) return refuse('not_found');
    if (l.removed_at) return { ok: true, grantId: g.id, already: true };
    await conn.query(`UPDATE mcp_grant_levels SET removed_at = UTC_TIMESTAMP() WHERE id = ?`, [l.id]);
    return { ok: true, grantId: g.id, already: false };
  }, { retries: 1 }));
}

// ── the week-before email of the developer level (P1c-3b) ───────────────────
// The mark is mcp_grant_levels.expiry_warned_at: NULL = nobody has been told
// about THIS expires_at. tickDev clears it with every tick (and is the only
// writer of expires_at), so a mark never outlives the date it was made for.
// The three functions below are everything that touches it; the daily job
// (services/mcpOauthSweep.js warnDevExpiry) calls them in this order, and
// services/mcpOauthNotice.js sends between the claim and the release.
const DEV_WARN_DAYS = 7;
const DEV_WARN_BATCH = 200;

/**
 * The developer levels that end within DEV_WARN_DAYS and have had no warning:
 * the row is not removed, not yet lapsed, on a connection that has not ended.
 * Whether its person may still hold the level, and whether the connection
 * predates a log-everyone-out, are judged here on the rows read (a level that
 * opens nothing needs no warning). Read without a lock; claimDevWarning
 * restates the test under the row's lock. All times are MySQL's:
 * `endsUtc` and `expiresKey` are text made by MySQL, never a Date of this
 * process, and `hoursLeft` is counted there.
 * → [{ levelId, grantId, userId, username, email, host, clientId, clientName, redirectUri, endsUtc, hoursLeft, expiresKey }]
 */
async function devExpiring(db) {
  const [rows] = await db.query(
    `SELECT l.id AS level_id, l.grant_id, g.user_id, g.host, g.redirect_uri, g.jwt_version,
            u.username, u.email, u.user_auth, u.roles, u.user_type, c.client_id, c.client_name,
            DATE_FORMAT(l.expires_at, '%Y-%m-%d %H:%i') AS ends_utc,
            DATE_FORMAT(l.expires_at, '%Y-%m-%d %H:%i:%s') AS expires_key,
            TIMESTAMPDIFF(HOUR, UTC_TIMESTAMP(), l.expires_at) AS hours_left
       FROM mcp_grant_levels l
       JOIN mcp_grants g ON g.id = l.grant_id
       JOIN mcp_clients c ON c.id = g.mcp_client_id
       JOIN users u ON u.user = g.user_id
      WHERE l.level = 'dev' AND l.removed_at IS NULL AND l.expiry_warned_at IS NULL
        AND l.expires_at > UTC_TIMESTAMP() AND l.expires_at <= UTC_TIMESTAMP() + INTERVAL ? DAY
        AND g.revoked_at IS NULL
      ORDER BY l.id
      LIMIT ${DEV_WARN_BATCH}`,
    [DEV_WARN_DAYS]
  );
  const version = currentJwtVersion();
  return rows
    .filter((r) => mcpLevels.isShipped(mcpLevels.DEV) && mcpLevels.mayHoldDev({ user_auth: r.user_auth, roles: r.roles, user_type: r.user_type })
      && (version === null || Number(r.jwt_version) === version))
    .map((r) => ({
      levelId: r.level_id, grantId: r.grant_id, userId: r.user_id,
      username: r.username == null ? null : String(r.username), email: r.email ? String(r.email) : null,
      host: String(r.host), clientId: String(r.client_id), clientName: r.client_name == null ? null : String(r.client_name),
      redirectUri: String(r.redirect_uri), endsUtc: String(r.ends_utc), hoursLeft: Number(r.hours_left), expiresKey: String(r.expires_key),
    }));
}

/**
 * Take the warning of one level for THIS run: one conditional UPDATE, the
 * whole test restated, so of two runs at once exactly one is answered true
 * (the row's lock orders them; the second finds the mark set). False too when
 * the level was ticked again, removed or ran out since it was read.
 */
async function claimDevWarning(db, levelId) {
  const [r] = await db.query(
    `UPDATE mcp_grant_levels SET expiry_warned_at = UTC_TIMESTAMP()
      WHERE id = ? AND level = 'dev' AND removed_at IS NULL AND expiry_warned_at IS NULL
        AND expires_at > UTC_TIMESTAMP() AND expires_at <= UTC_TIMESTAMP() + INTERVAL ? DAY`,
    [levelId, DEV_WARN_DAYS]
  );
  return r.affectedRows === 1;
}

/**
 * Give a claimed warning back — the mail could not be sent, so the next run
 * tries again. Only while the row still holds the date the claim was made
 * for (`expiresKey`, from devExpiring): a tick in between has cleared the
 * mark and set a new date, and is left alone.
 */
async function releaseDevWarning(db, levelId, expiresKey) {
  const [r] = await db.query(
    `UPDATE mcp_grant_levels SET expiry_warned_at = NULL
      WHERE id = ? AND level = 'dev' AND expiry_warned_at IS NOT NULL AND expires_at = ?`,
    [levelId, expiresKey]
  );
  return r.affectedRows === 1;
}

// ── consent (called by P1a-3's routes) ──────────────────────────────────────

function redirectWith(redirectUri, host, params) {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v);
  u.searchParams.set('iss', `https://${host}`);
  return u.href;
}

async function lockRequest(conn, requestId) {
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9]{22}$/.test(requestId)) return null;
  const [[r]] = await conn.query(
    `SELECT *, (expires_at <= UTC_TIMESTAMP()) AS expired FROM mcp_auth_requests WHERE request_hash = ? FOR UPDATE`,
    [sha256(requestId)]
  );
  return r || null;
}

/**
 * A pending request as the consent pane shows it — read, not locked, nothing
 * spent. → null when the id is unknown, answered or expired.
 */
async function readRequest(db, requestId) {
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9]{22}$/.test(requestId)) return null;
  const [[r]] = await db.query(
    `SELECT r.host, r.redirect_uri, r.resource, r.scope,
            TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(), r.expires_at) AS seconds_left,
            c.client_id, c.client_name, c.redirect_uris
       FROM mcp_auth_requests r JOIN mcp_clients c ON c.id = r.mcp_client_id
      WHERE r.request_hash = ? AND r.used_at IS NULL AND r.expires_at > UTC_TIMESTAMP()`,
    [sha256(requestId)]
  );
  if (!r) return null;
  let uris = r.redirect_uris;
  if (typeof uris === 'string') { try { uris = JSON.parse(uris); } catch (_) { uris = []; } }
  return {
    host: r.host, redirectUri: r.redirect_uri, resource: r.resource, scope: r.scope,
    secondsLeft: Number(r.seconds_left), clientId: r.client_id, clientName: r.client_name || null,
    clientRedirectUris: Array.isArray(uris) ? uris.filter((u) => typeof u === 'string') : [],
  };
}

/**
 * The person said yes. Spends the pending request, makes the grant, its
 * levels and a single-use code, and returns where to send the browser.
 *
 * WHO may approve WHAT is the caller's rule (the setting's 'su', the `dev`
 * step-up, which levels are offered); this function only refuses what can
 * never be right: an unknown, expired or already-answered request, a request
 * made on another app host, an unauthorized user, no level, an unknown or
 * repeated level — and a password that is no longer the person's: the caller
 * says which users.password_version the sign-in (or step-up) behind this was
 * checked against, and it must be the row's, read under a share lock.
 *
 * p: { requestId, userId, host, levels: string[], resetRiskAck?: boolean, passwordVersion?: integer (absent = 0),
 *      actAs?: integer }
 * → { ok, grantId, redirectUrl } | { ok:false, reason }
 *
 * `actAs` (§14.11): the connection is to act as that AI user, and `userId` is
 * the superuser approving it. Absent, nothing below this line is reached and
 * every statement is the one it always was. Given, and under the same
 * transaction:
 *   - it is a whole number 1–127 that is not the approver (the caller proved it text and digits first);
 *   - the levels are AI_LEVELS only;
 *   - both users rows are locked in the order of their ids, the order lib/usersLock.js takes them in: the
 *     approver FOR SHARE (a password change waits for it, as above), the AI user FOR UPDATE;
 *   - the approver is an active superuser NOW (rowIsSuperuser, the row just locked) with the password proven;
 *   - the target is an AI user and active NOW.
 * Whatever fails about the TARGET is one reason, `ai_user`: the caller says one sentence for it, so the
 * answer never tells which ids exist or what they are. The grant's user_id is the AI user, approved_by the
 * approver, no reset acknowledgement (it is about the mailbox of the connection's own user; an AI user has
 * none). The INSERT names approved_by — the one statement that does. On a schema without the column it
 * fails; nothing was written before it, and the answer is `ai_not_set_up`.
 */
async function approveRequest(db, p) {
  const levels = Array.isArray(p.levels) ? p.levels : [];
  if (!levels.length || new Set(levels).size !== levels.length || !levels.every((l) => typeof l === 'string' && LEVELS.includes(l))) return refuse('levels');
  // The developer level is never part of an approval, whoever calls and whatever has shipped: its row is
  // written by tickDev alone, which asks who may hold it and for the current password (P1c-3a).
  if (levels.includes(mcpLevels.DEV)) return refuse('levels');
  if (!Number.isInteger(p.userId)) return refuse('user');
  // The key is there: the connection is to act as an AI user, and the value is judged whatever it holds (a
  // null is not "as myself").
  const forAi = p.actAs !== undefined;
  const actAs = forAi ? p.actAs : null;
  if (forAi) {
    if (!Number.isInteger(actAs) || actAs < 1 || actAs > 127 || actAs === p.userId) return refuse('ai_user');
    if (!levels.every((l) => AI_LEVELS.includes(l))) return refuse('levels');
  }
  return withTransaction(db, async (conn) => {
    const r = await lockRequest(conn, p.requestId);
    if (!r) return refuse('request_unknown');
    if (r.used_at) return refuse('request_used');
    if (Number(r.expired)) return refuse('request_expired');
    if (p.host !== r.host) return refuse('host_mismatch');
    if (forAi) return approveForAi(conn, p, r, levels, actAs);
    // FOR SHARE: a password change (replacePassword) takes this row's exclusive lock first and so waits for
    // us — whatever is approved here is committed before that change lists the grants to end.
    const [[u]] = await conn.query(`SELECT user_auth, password_version FROM users WHERE user = ? FOR SHARE`, [p.userId]);
    if (!u || !String(u.user_auth || '').startsWith('authorized')) return refuse('user');
    // The password this approval rests on (the sign-in's, or a superuser's step-up's) is the CURRENT one.
    // Equality of a number read with the hash, not a comparison of times. Absent = 0: a token from before
    // the claim counts only while the row still reads 0 — no change by this code since the column was added.
    const proven = p.passwordVersion === undefined ? 0 : p.passwordVersion;
    if (!Number.isInteger(proven) || proven !== Number(u.password_version)) return refuse('password_changed');

    const [g] = await conn.query(
      `INSERT INTO mcp_grants (user_id, mcp_client_id, auth_request_id, redirect_uri, resource, host, jwt_version, reset_risk_ack_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ${p.resetRiskAck === true ? 'UTC_TIMESTAMP()' : 'NULL'})`,
      [p.userId, r.mcp_client_id, r.id, r.redirect_uri, r.resource, r.host, currentJwtVersion() ?? 1]
    );
    for (const level of levels) {
      await conn.query(
        `INSERT INTO mcp_grant_levels (grant_id, level, granted_by, expires_at) VALUES (?, ?, ?, NULL)`,
        [g.insertId, level, p.userId]
      );
    }
    const code = mint('code');
    await conn.query(
      `INSERT INTO mcp_tokens (token_hash, kind, grant_id, auth_request_id, expires_at) VALUES (?, 'code', ?, ?, UTC_TIMESTAMP() + INTERVAL ? SECOND)`,
      [sha256(code), g.insertId, r.id, CODE_SECONDS]
    );
    await conn.query(`UPDATE mcp_auth_requests SET used_at = UTC_TIMESTAMP(), outcome = 'approved', user_id = ? WHERE id = ?`, [p.userId, r.id]);
    return { ok: true, grantId: g.insertId, redirectUrl: redirectWith(r.redirect_uri, r.host, { code, state: r.state }) };
  }, { retries: 1 });
}

/**
 * The rest of approveRequest for a connection that acts as an AI user (its comment has the rules).
 * `r`: the pending request, locked and judged. → what approveRequest returns.
 */
async function approveForAi(conn, p, r, levels, actAs) {
  const lockApprover = () => conn.query(`SELECT user_auth, roles, user_type, password_version FROM users WHERE user = ? FOR SHARE`, [p.userId]);
  const lockTarget = () => conn.query(`SELECT user, user_name, user_auth, user_type FROM users WHERE user = ? FOR UPDATE`, [actAs]);
  let u; let t;
  if (actAs < p.userId) { [[t]] = await lockTarget(); [[u]] = await lockApprover(); } else { [[u]] = await lockApprover(); [[t]] = await lockTarget(); }
  if (!u || !String(u.user_auth || '').startsWith('authorized')) return refuse('user');
  if (!require('../lib/auth.superuser').rowIsSuperuser(u)) return refuse('approver_not_superuser');   // lazy require (convention)
  const proven = p.passwordVersion === undefined ? 0 : p.passwordVersion;
  if (!Number.isInteger(proven) || proven !== Number(u.password_version)) return refuse('password_changed');
  if (!t || !userKind.isAi(t) || !userKind.isActive(t)) return refuse('ai_user');

  let g;
  try {
    [g] = await conn.query(
      `INSERT INTO mcp_grants (user_id, mcp_client_id, auth_request_id, redirect_uri, resource, host, jwt_version, reset_risk_ack_at, approved_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      [actAs, r.mcp_client_id, r.id, r.redirect_uri, r.resource, r.host, currentJwtVersion() ?? 1, p.userId]
    );
  } catch (err) {
    // The schema has no approved_by yet (the migration is owed): nothing has been written in this transaction.
    if (err && err.code === 'ER_BAD_FIELD_ERROR' && /approved_by/.test(String(err.sqlMessage || err.message || ''))) return refuse('ai_not_set_up');
    throw err;
  }
  for (const level of levels) {
    await conn.query(
      `INSERT INTO mcp_grant_levels (grant_id, level, granted_by, expires_at) VALUES (?, ?, ?, NULL)`,
      [g.insertId, level, p.userId]
    );
  }
  const code = mint('code');
  await conn.query(
    `INSERT INTO mcp_tokens (token_hash, kind, grant_id, auth_request_id, expires_at) VALUES (?, 'code', ?, ?, UTC_TIMESTAMP() + INTERVAL ? SECOND)`,
    [sha256(code), g.insertId, r.id, CODE_SECONDS]
  );
  await conn.query(`UPDATE mcp_auth_requests SET used_at = UTC_TIMESTAMP(), outcome = 'approved', user_id = ? WHERE id = ?`, [p.userId, r.id]);
  return { ok: true, grantId: g.insertId, actsAs: { id: actAs, name: t.user_name == null ? '' : String(t.user_name) }, redirectUrl: redirectWith(r.redirect_uri, r.host, { code, state: r.state }) };
}

/**
 * The AI users a superuser may connect an app as, for the consent pane: active ones, by name.
 * → [{ id, name, asStaff }]
 */
async function aiUsersToActAs(db) {
  const [rows] = await db.query(
    `SELECT user, user_name, user_type, ai_as_staff FROM users WHERE user_auth LIKE 'authorized%' AND ${userKind.aiSql()} ORDER BY user_name, user`);
  return rows.filter((u) => userKind.isAi(u)).map((u) => ({ id: Number(u.user), name: u.user_name == null ? '' : String(u.user_name), asStaff: userKind.flagsOf(u).as_staff }));
}

/** The person said no. Spends the request; nothing else is made. */
async function declineRequest(db, p) {
  if (!Number.isInteger(p.userId)) return refuse('user');
  return withTransaction(db, async (conn) => {
    const r = await lockRequest(conn, p.requestId);
    if (!r) return refuse('request_unknown');
    if (r.used_at) return refuse('request_used');
    if (Number(r.expired)) return refuse('request_expired');
    if (p.host !== r.host) return refuse('host_mismatch');
    const [[u]] = await conn.query(`SELECT user_auth FROM users WHERE user = ?`, [p.userId]);
    if (!u || !String(u.user_auth || '').startsWith('authorized')) return refuse('user');
    await conn.query(`UPDATE mcp_auth_requests SET used_at = UTC_TIMESTAMP(), outcome = 'declined', user_id = ? WHERE id = ?`, [p.userId, r.id]);
    return { ok: true, redirectUrl: redirectWith(r.redirect_uri, r.host, { error: 'access_denied', state: r.state }) };
  }, { retries: 1 });
}

module.exports = {
  PREFIX, LEVELS, TOKEN_RE, VERIFIER_RE,
  CODE_SECONDS, ACCESS_SECONDS, REFRESH_IDLE_DAYS, GRACE_SECONDS, DEV_DAYS,
  kindOfToken, pkceOk, decideRefresh, currentJwtVersion, grantIsLive, HAS_KEY_SQL,
  AI_LEVELS, approverOf, actorProblem, aiUsersToActAs,
  devState, writeState, ownGrant, tickDev, removeLevel,
  DEV_WARN_DAYS, DEV_WARN_BATCH, devExpiring, claimDevWarning, releaseDevWarning,
  exchangeCode, refresh, revokeByToken, resolveAccess, revokeGrant, revokeUserGrants, replacePassword, revokeOne, listGrants, LIST_ENDED_DAYS, LIST_MAX, readRequest, approveRequest, declineRequest,
};
