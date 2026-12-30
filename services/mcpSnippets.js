// services/mcpSnippets.js
//
// Snippet box S2a — the stored snippets a connected AI app files for the
// person it acts as (ref/MCP_OAUTH_DESIGN.md §13.2; the table is created by
// scripts/mcpSnippetsS2aMigrate.js). The tools that file them are
// services/mcp/snippetTools.js; the staff routes that show one to its owner
// and open its sealed run (S2b, §13.3) are routes/api.codeBox.js. NOTHING
// here compiles or runs a snippet's code: it is text, stored byte for byte.
//
//   - What was FILED never changes. An "edit" is a new row whose replaces_id
//     names the earlier one (of the same owner); a version is the length of
//     that chain. After the INSERT only withdrawn_at is written, and (S3,
//     §13.5) the five review_* columns: Casey's read of the code, made once —
//     claimReview / storeReview below, lib/snippetReview.js for the reading.
//   - The OWNER is user_id, the person the filing connection acts as. That
//     person may open, run and discard one (readOwned, withdrawOwned: the
//     owner is always the caller's own id, never a value from a request).
//   - PEOPLE THE OWNER NAMED (S4, §13.6; the table mcp_snippet_openers, made
//     by scripts/mcpSnippetOpenersS4Migrate.js) may open one too: readFor.
//     A named person counts only while they are active staff, asked at every
//     read (ACTIVE_STAFF, taskService.findAssignableStaff's own test). The
//     list is the owner's, replaced whole in one transaction (setOpeners),
//     and with the table missing nobody is named. What a named person may DO
//     with a snippet is the route's to decide (routes/api.codeBox.js).
//   - Ending a connection deletes nothing: its snippets stay as history, and
//     a reader treats the snippets of a connection that is no longer LIVE as
//     withdrawn (isRunnable) — a condition asked at read time, never a
//     cascade. Live is services/mcpOauthTokens.js grantIsLive: the one test
//     the connections page makes.
//   - CODE FILED BY AN AI USER'S CONNECTION (AI user B2, §14.12). Such a row
//     is stored like any other: user_id is the AI user, grant_id the grant.
//     An AI user never signs in, so the person it OPENS for is the superuser
//     who approved that connection (mcp_grants.approved_by, written once),
//     read from the grant row at EVERY read and never copied (openOwnerOf):
//     that person, and the people on THAT PERSON'S OWN list. A list held
//     under the AI user's id names nobody, and neither does any other
//     person's. An AI user's grant with no approver opens for nobody.
//     openFor says which of the three the caller is (owner, approver, named)
//     and what the gate's own test of the pair says (problem:
//     mcpOauthTokens.actorProblem); what each may DO is the route's to decide.
'use strict';

const crypto = require('crypto');

const TABLE = 'mcp_snippets';
const TITLE_MAX = 120;            // characters, trimmed
const PURPOSE_MAX = 2000;         // characters, trimmed
const CODE_MAX_BYTES = 100000;    // UTF-8 bytes, as given
const HELD_MAX = 500;             // snippets a person holds that are not withdrawn
const DAY_LIMIT = 100;            // snippets a person files in any 24 hours, whatever became of them
const ENABLED_SETTING = 'mcp_snippets_enabled';
const REVIEW_FINAL = Object.freeze(['ok', 'caution', 'danger']);   // a row holding one of these is never reviewed again
const REVIEW_STALE_S = 120;       // a `pending` claim older than this may be taken over (the side call's own limit is 60 s)
const REVIEW_RETRY_S = 900;       // a `failed` row may be claimed again only this long after its attempt began (15 minutes: the hourly limit counts snippets, not attempts, so this is what bounds retries of one)
const REVIEW_HOUR_LIMIT = 20;     // snippets one person may have a review attempted on in any hour
const OPENERS_TABLE = 'mcp_snippet_openers';
const OPENERS_MAX = 20;           // people one owner may name
// Active staff over the users row aliased `u` — a PERSON only (lib/userKind.js personSql): a snippet is
// opened by a person, so an AI user is never named, whatever its "show as staff" switch says.
const ACTIVE_STAFF = `u.user_auth LIKE 'authorized%' AND ${require('../lib/userKind').personSql('u')}`;
// What a reader of one snippet is handed: readOwned and readFor select the same columns.
const READ_COLUMNS = 'id, user_id, grant_id, client_name, title, purpose, code, code_sha256, OCTET_LENGTH(code) AS bytes, replaces_id, created_at, withdrawn_at';
// What a LIST of snippets is handed about each (services/aiInbox.js): never the code, never the AI's own account of it.
// openFor takes these in place of READ_COLUMNS; it is the same rule over fewer columns.
const LIST_COLUMNS = 'id, user_id, grant_id, client_name, title, created_at, withdrawn_at';

/** SHA-256 (hex) of the code's UTF-8 bytes. */
const sha256Of = (code) => crypto.createHash('sha256').update(Buffer.from(code, 'utf8')).digest('hex');

/** Is filing switched on? Only when the setting's row is exactly '1'. Read on every call, no cache. */
async function enabled(db) {
  const { getSetting } = require('./settingsService');   // lazy require (convention)
  return (await getSetting(db, ENABLED_SETTING)) === '1';
}

/**
 * May this snippet be offered to run? `row` is its mcp_snippets row; `grant` is what grantOf(db, row.grant_id)
 * read NOW — { id, user_id, revoked_at, jwt_version, has_key, user_auth }; `version` is
 * mcpOauthTokens.currentJwtVersion() (a whole number, or null when the switch is unset).
 * False for a withdrawn snippet, and for one whose filing connection is not LIVE: ended, lapsed (no key
 * left), signed out everywhere since, its person no longer authorized (mcpOauthTokens.grantIsLive — the
 * connections page's own test), missing, or not the owner's. FAILS CLOSED: a grant row that lacks a field,
 * or a version that was not passed, is not runnable. WHO is asking (the owner, and nobody else) is the
 * caller's own check.
 */
function isRunnable(row, grant, version) {
  if (!row || !grant) return false;
  if (row.withdrawn_at != null) return false;
  if (Number(grant.id) !== Number(row.grant_id) || Number(grant.user_id) !== Number(row.user_id)) return false;
  return require('./mcpOauthTokens').grantIsLive(grant, version);   // lazy require (convention)
}

/**
 * Why isRunnable says no, for the snippet's OWNER to read: 'withdrawn', 'connection' (the connection that
 * filed it is not live, or could not be read), or null when it is runnable. The same inputs, the same verdict.
 */
function whyNotRunnable(row, grant, version) {
  if (isRunnable(row, grant, version)) return null;
  return row && row.withdrawn_at != null ? 'withdrawn' : 'connection';
}

/** The grant row isRunnable judges, read NOW (with whether it has a key left, and its person's state), or null. */
async function grantOf(db, grantId) {
  const [[g]] = await db.query(
    `SELECT g.id, g.user_id, g.revoked_at, g.jwt_version, u.user_auth, ${require('./mcpOauthTokens').HAS_KEY_SQL} AS has_key
       FROM mcp_grants g LEFT JOIN users u ON u.user = g.user_id WHERE g.id = ? LIMIT 1`, [grantId]);   // lazy require (convention)
  return g || null;
}

/** The table is not there (the migration has not run). */
const tableMissing = (e) => !!e && e.code === 'ER_NO_SUCH_TABLE' && String(e.sqlMessage || e.message).includes(TABLE);

/**
 * (id) → version for one person's snippets: 1 for a first filing, else one more than the snippet it
 * replaces. Read from that person's (id, replaces_id) pairs in one statement; the walk is bounded by their
 * number, so a chain that looped (none can: a row names only an earlier one) would still end.
 */
async function versionsOf(db, userId) {
  const [rows] = await db.query(`SELECT id, replaces_id FROM ${TABLE} WHERE user_id = ?`, [userId]);
  const parent = new Map(rows.map((r) => [Number(r.id), r.replaces_id == null ? null : Number(r.replaces_id)]));
  return (id) => {
    let n = 1;
    for (let at = parent.get(Number(id)); at != null && parent.has(at) && n <= parent.size; at = parent.get(at)) n += 1;
    return n;
  };
}

/** The person's snippet `id` (no code), or null — the same answer for a missing id and for another person's. */
async function ownedBy(db, id, userId) {
  const [[row]] = await db.query(`SELECT id, user_id, grant_id, replaces_id, withdrawn_at FROM ${TABLE} WHERE id = ? AND user_id = ? LIMIT 1`, [id, userId]);
  return row || null;
}

/** The person's snippet `id` WITH its code (and its byte length), or null — one answer for a missing id and for another person's. */
async function readOwned(db, id, userId) {
  const [[row]] = await db.query(
    `SELECT ${READ_COLUMNS}
       FROM ${TABLE} WHERE id = ? AND user_id = ? LIMIT 1`, [id, userId]);
  return row || null;
}

// ── people the owner named (S4): the table mcp_snippet_openers ──────────────
/** The openers table is not there (scripts/mcpSnippetOpenersS4Migrate.js has not run): nobody is named. */
const openersTableMissing = (e) => !!e && e.code === 'ER_NO_SUCH_TABLE' && String(e.sqlMessage || e.message).includes(OPENERS_TABLE);
const isId = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;

/** The people `ownerId` has named who are STILL active staff, by name → [{ user, user_name }]. No table: []. */
async function openersOf(db, ownerId) {
  if (!isId(ownerId)) return [];
  try {
    const [rows] = await db.query(
      `SELECT u.user, u.user_name FROM ${OPENERS_TABLE} o JOIN users u ON u.user = o.opener_user_id
        WHERE o.owner_user_id = ? AND ${ACTIVE_STAFF} ORDER BY u.user_name, u.user`, [ownerId]);
    return rows.map((r) => ({ user: Number(r.user), user_name: r.user_name == null ? '' : String(r.user_name) }));
  } catch (e) {
    if (openersTableMissing(e)) return [];
    throw e;
  }
}

/** Every active staff member but `exceptId`, by name → [{ user, user_name }]: whom an owner may name. */
async function staffToName(db, exceptId) {
  const [rows] = await db.query(`SELECT u.user, u.user_name FROM users u WHERE ${ACTIVE_STAFF} AND u.user <> ? ORDER BY u.user_name, u.user`, [exceptId]);
  return rows.map((r) => ({ user: Number(r.user), user_name: r.user_name == null ? '' : String(r.user_name) }));
}

/**
 * Has `ownerId` named `userId`, and is `userId` active staff NOW? Both are numbers, or the answer is no. No table: no.
 * The list must be a PERSON's (personSql over the owner's own users row `ow`, in this one statement): rows held
 * under an AI user's id, the automations user's or an id with no users row name nobody, whatever led the caller
 * to ask under that id. Not "active": a person's list reads as it did while that person is disabled.
 */
async function isOpener(db, ownerId, userId) {
  if (!isId(ownerId) || !isId(userId) || ownerId === userId) return false;
  try {
    const [rows] = await db.query(
      `SELECT 1 AS named FROM ${OPENERS_TABLE} o JOIN users u ON u.user = o.opener_user_id JOIN users ow ON ow.user = o.owner_user_id
        WHERE o.owner_user_id = ? AND o.opener_user_id = ? AND ${ACTIVE_STAFF} AND ${require('../lib/userKind').personSql('ow')} LIMIT 1`, [ownerId, userId]);   // lazy require (convention)
    return rows.length === 1;
  } catch (e) {
    if (openersTableMissing(e)) return false;
    throw e;
  }
}

/** A refusal the route answers 400 with, in words for the person. */
const badList = (message) => Object.assign(new Error(message), { status: 400 });

/**
 * What can be said of a list before the database is asked: `ids` is an array of at most OPENERS_MAX distinct
 * whole numbers above zero, none the owner's own. Anything else throws an Error with status 400 and a plain
 * message. A JSON body can make `ids` anything, so each test is on the type first. → the ids, ascending.
 */
function checkOpenerIds(ownerId, ids) {
  if (!Array.isArray(ids)) throw badList('users must be a list of user ids');
  if (ids.length > OPENERS_MAX) throw badList(`At most ${OPENERS_MAX} people can be named`);
  if (!ids.every(isId)) throw badList('users must be a list of user ids: whole numbers above zero');
  if (new Set(ids).size !== ids.length) throw badList('A person is named once');
  if (ids.includes(ownerId)) throw badList('You do not name yourself: your own snippets already open for you');
  return ids.slice().sort((a, b) => a - b);
}

/**
 * REPLACE the whole list of `ownerId` with `ids`, in ONE transaction: the old rows go and the new ones come
 * together, or nothing changes. `ids` passes checkOpenerIds and every one is active staff NOW — anything
 * else throws an Error with status 400 and a
 * plain message, and nothing is written. The staff test is the INSERT's own (it selects from users), so a
 * person who is not active staff is never written, whatever a check made earlier said.
 * → { before, after }: the ids named before and now, ascending. Throws the engine's error when the table is
 * not there (openersTableMissing).
 */
async function setOpeners(db, ownerId, ids) {
  if (!isId(ownerId)) throw new Error(`${OPENERS_TABLE}: the owner is not a user id`);
  const after = checkOpenerIds(ownerId, ids);
  const { withTransaction } = require('../lib/withTransaction');   // lazy require (convention)
  // A pure-DB span: nothing outside the database happens in it, so the one retry of a dead connection is safe.
  return withTransaction(db, async (conn) => {
    const [had] = await conn.query(`SELECT opener_user_id FROM ${OPENERS_TABLE} WHERE owner_user_id = ? ORDER BY opener_user_id FOR UPDATE`, [ownerId]);
    await conn.query(`DELETE FROM ${OPENERS_TABLE} WHERE owner_user_id = ?`, [ownerId]);
    if (after.length) {
      const [r] = await conn.query(
        `INSERT INTO ${OPENERS_TABLE} (owner_user_id, opener_user_id, added_at)
         SELECT ?, u.user, UTC_TIMESTAMP() FROM users u WHERE u.user IN (?) AND ${ACTIVE_STAFF}`, [ownerId, after]);
      // Fewer rows than names: one of them is not active staff. Thrown inside the span, so the DELETE is undone too.
      if (!r || r.affectedRows !== after.length) throw badList('Everyone named must be an active staff member');
    }
    return { before: had.map((x) => Number(x.opener_user_id)), after };
  });
}

/**
 * For WHOM does this snippet row open — by the kind of its own user and the grant that filed it, both read NOW;
 * the grant is read whole (this statement does not name approved_by: services/mcpOauthTokens.js approverOf
 * reads it off the row).
 * → { ownerId, ai, problem }
 *   ownerId   the PERSON it opens for, whose list names the others: the row's own user for a person's
 *             snippet; the grant's approver when the row's user is an AI user; null (nobody) for an AI
 *             user's row whose grant is missing, is another user's or names no approver, and for a row
 *             whose user has no users row.
 *   ai        null, or { userId, approverId } when the row was filed by an AI user's connection.
 *   problem   null, or the reason the /mcp gate would refuse that grant for WHO it acts as
 *             (mcpOauthTokens.actorProblem: 'approver_not_superuser', 'grant_actor_mismatch') — the same
 *             test, on rows read now. The caller treats a snippet whose grant has one as not runnable.
 * A PERSON's row whose grant is not there (or is another user's) opens as it always did — for that person
 * and the people that person named — and is not runnable: isRunnable refuses it. An AI user's row is never
 * opened on the row's user_id: without its own grant there is no approver, so there is nobody.
 */
async function openOwnerOf(db, row) {
  const tokens = require('./mcpOauthTokens');   // lazy require (convention)
  const [[g]] = await db.query(
    `SELECT g.*, u.user_auth, u.user_type FROM users u LEFT JOIN mcp_grants g ON g.id = ? AND g.user_id = u.user WHERE u.user = ? LIMIT 1`,
    [row.grant_id, row.user_id]);
  if (!g) return { ownerId: null, ai: null, problem: null };          // no users row: nobody
  const kind = require('../lib/userKind');      // lazy require (convention)
  const u = { user_auth: g.user_auth, user_type: g.user_type };
  if (g.id == null) return { ownerId: kind.isAi(u) ? null : Number(row.user_id), ai: null, problem: null };   // no grant of this user's
  const approverId = tokens.approverOf(g);
  const bad = await tokens.actorProblem(db, g, u);
  const problem = bad ? bad.reason : null;
  if (!kind.isAi(u)) return { ownerId: Number(row.user_id), ai: null, problem };
  if (!isId(approverId)) return { ownerId: null, ai: null, problem };
  return { ownerId: approverId, ai: { userId: Number(row.user_id), approverId }, problem };
}

/**
 * Snippet `id` for someone who may OPEN it, and as what → { row, as, ownerId, ai, problem } | null.
 *   as 'owner'     the row is the caller's own (exactly what readOwned returns; nothing else is read)
 *   as 'approver'  an AI user's connection filed it, and the caller approved that connection
 *   as 'named'     the person it opens for (ownerId: the owner, or that approver) has named the caller, who
 *                  is active staff now (isOpener) — asked only when `named` is not false
 * Anyone else, and a missing id: null — one answer. ownerId, ai and problem are openOwnerOf's (for 'owner':
 * the caller, null, null).
 */
async function openFor(db, id, userId, { named = true, columns = READ_COLUMNS } = {}) {
  if (!isId(id) || !isId(userId)) return null;
  // The columns are one of this file's two lists, never a caller's text. The rule below is the same for both.
  if (columns !== READ_COLUMNS && columns !== LIST_COLUMNS) throw new Error(`${TABLE}: openFor reads READ_COLUMNS or LIST_COLUMNS`);
  const own = columns === READ_COLUMNS ? await readOwned(db, id, userId)
    : (await db.query(`SELECT ${columns} FROM ${TABLE} WHERE id = ? AND user_id = ? LIMIT 1`, [id, userId]))[0][0] || null;
  if (own) return { row: own, as: 'owner', ownerId: userId, ai: null, problem: null };
  const [[row]] = await db.query(`SELECT ${columns}
       FROM ${TABLE} WHERE id = ? LIMIT 1`, [id]);
  if (!row) return null;
  const who = await openOwnerOf(db, row);
  if (who.ownerId === null) return null;
  if (who.ai && who.ownerId === userId) return { row, as: 'approver', ...who };
  if (named === false) return null;
  return (await isOpener(db, who.ownerId, userId)) ? { row, as: 'named', ...who } : null;
}

/**
 * Snippet `id` for someone who may OPEN it: its owner (exactly what readOwned returns), a person its owner
 * has named who is active staff now — or, for one an AI user's connection filed, the superuser who approved
 * that connection and the people THAT person named (openFor). Anyone else, and a missing id: null — one answer.
 */
async function readFor(db, id, userId) {
  const o = await openFor(db, id, userId);
  return o ? o.row : null;
}

/**
 * For an AI user's connection: its snippet `id` that `replaces` may name — one of the same AI user's, filed
 * by a connection that the SAME person approved as approved `grantId` — or null. A new version then opens for
 * the person the earlier one opens for. (A person's connection asks ownedBy, as it always did.)
 */
async function ownedByForAi(db, id, userId, grantId) {
  const [[row]] = await db.query(
    `SELECT s.id FROM ${TABLE} s JOIN mcp_grants g ON g.id = s.grant_id AND g.user_id = s.user_id
      WHERE s.id = ? AND s.user_id = ?
        AND g.approved_by = (SELECT g2.approved_by FROM mcp_grants g2 WHERE g2.id = ? AND g2.user_id = ?) LIMIT 1`, [id, userId, grantId, userId]);
  return row || null;
}

/**
 * The snippet `id` that `replaces` may name for the connection `grantId` of `userId`, or null. WHICH rule
 * applies is decided here from the calling grant's own user, read now — never from a claim on the request, so
 * a missing kind can not select the wider rule: a person's connection asks ownedBy, an AI user's ownedByForAi,
 * and a grant that is not this user's (or a user with no row) names nothing.
 */
async function replaceable(db, id, userId, grantId) {
  if (!isId(id) || !isId(userId) || !isId(grantId)) return null;
  const [[u]] = await db.query(`SELECT u.user_type FROM mcp_grants g JOIN users u ON u.user = g.user_id WHERE g.id = ? AND g.user_id = ? LIMIT 1`, [grantId, userId]);
  if (!u || u.user_type == null) return null;
  return require('../lib/userKind').isAi(u) ? ownedByForAi(db, id, userId, grantId) : ownedBy(db, id, userId);   // lazy require (convention)
}

// ── Casey's read (S3): the review_* columns ─────────────────────────────────
/** A review column is not there (scripts/mcpSnippetsS3Migrate.js has not run). */
const reviewColumnsMissing = (e) => !!e && e.code === 'ER_BAD_FIELD_ERROR' && /review(ed)?_/.test(String(e.sqlMessage || e.message));

/** The person's snippet `id`: its review columns, or null (a missing id, another person's). */
async function reviewOf(db, id, userId) {
  const [[row]] = await db.query(
    `SELECT review_status, review_json, review_model, review_started_at, reviewed_at FROM ${TABLE} WHERE id = ? AND user_id = ? LIMIT 1`, [id, userId]);
  return row || null;
}

/**
 * CLAIM the review of the person's snippet `id`, in ONE statement: true for exactly one caller. A row can be
 * claimed when it was never asked, when its attempt failed at least REVIEW_RETRY_S seconds after it began, or
 * when a `pending` claim is older than REVIEW_STALE_S (its holder is taken for dead). A final row never.
 */
async function claimReview(db, id, userId) {
  const [r] = await db.query(
    `UPDATE ${TABLE} SET review_status = 'pending', review_started_at = UTC_TIMESTAMP()
      WHERE id = ? AND user_id = ?
        AND (review_status IS NULL
          OR (review_status = 'failed' AND (review_started_at IS NULL OR review_started_at <= UTC_TIMESTAMP() - INTERVAL ${REVIEW_RETRY_S} SECOND))
          OR (review_status = 'pending' AND (review_started_at IS NULL OR review_started_at < UTC_TIMESTAMP() - INTERVAL ${REVIEW_STALE_S} SECOND)))`, [id, userId]);
  return !!r && r.affectedRows === 1;
}

/**
 * Store a claimed review's outcome — only while the row is still `pending`, so a claim that was taken over
 * and an outcome that arrives twice write once. `status` is ok | caution | danger (with `json`, the validated
 * review as JSON text) or failed (json NULL). → true when this call wrote it.
 */
async function storeReview(db, { id, userId, status, json, model }) {
  const final = REVIEW_FINAL.includes(status);
  if (!final && status !== 'failed') throw new Error(`${TABLE}: not a review outcome`);
  if (final !== (typeof json === 'string' && json.length > 0)) throw new Error(`${TABLE}: a final review carries its text, a failed one none`);
  const [r] = await db.query(
    `UPDATE ${TABLE} SET review_status = ?, review_json = ?, review_model = ?, reviewed_at = UTC_TIMESTAMP()
      WHERE id = ? AND user_id = ? AND review_status = 'pending'`, [status, final ? json : null, model == null ? null : String(model).slice(0, 64), id, userId]);
  return !!r && r.affectedRows === 1;
}

/** How many of the person's snippets had a review attempt begin in the last hour (the per-person limit's count). */
async function reviewsLastHour(db, userId) {
  const [[r]] = await db.query(`SELECT COUNT(*) AS n FROM ${TABLE} WHERE user_id = ? AND review_started_at > UTC_TIMESTAMP() - INTERVAL 1 HOUR`, [userId]);
  return Number(r.n);
}

/**
 * The same count for code AI users' connections filed, per the person who APPROVED those connections — the
 * person such code opens for — across every AI user and connection of theirs. Kept apart from that person's
 * own snippets' count, and from every other approver's. (An AI-only path: it names approved_by.)
 */
async function reviewsLastHourForApprover(db, approverId) {
  const [[r]] = await db.query(
    `SELECT COUNT(*) AS n FROM ${TABLE} s JOIN mcp_grants g ON g.id = s.grant_id AND g.user_id = s.user_id
      WHERE g.approved_by = ? AND s.review_started_at > UTC_TIMESTAMP() - INTERVAL 1 HOUR`, [approverId]);
  return Number(r.n);
}

/** The id of the newest snippet of the same person that replaces `id` and is not withdrawn, or null. */
async function newerOf(db, id, userId) {
  const [[r]] = await db.query(`SELECT MAX(id) AS id FROM ${TABLE} WHERE replaces_id = ? AND user_id = ? AND withdrawn_at IS NULL`, [id, userId]);
  return r && r.id != null ? Number(r.id) : null;
}

/**
 * The OWNER discards a snippet, whichever of their connections filed it. Idempotent: the first time is kept.
 * → { id, withdrawn_at } | null (a missing id and another person's answer null).
 */
async function withdrawOwned(db, { id, userId }) {
  const where = 'id = ? AND user_id = ?';
  await db.query(`UPDATE ${TABLE} SET withdrawn_at = UTC_TIMESTAMP() WHERE ${where} AND withdrawn_at IS NULL`, [id, userId]);
  const [[row]] = await db.query(`SELECT id, withdrawn_at FROM ${TABLE} WHERE ${where} LIMIT 1`, [id, userId]);
  return row && row.withdrawn_at != null ? row : null;
}

/**
 * How many snippets the person holds: not withdrawn, on a connection that is not marked ended. This is the
 * CAP's count and goes by revoked_at alone — narrower than isRunnable's "live" on purpose: a connection that
 * lapsed or was signed out is not marked ended, and its snippets still count as held.
 */
async function heldBy(db, userId) {
  const [[r]] = await db.query(
    `SELECT COUNT(*) AS n FROM ${TABLE} s JOIN mcp_grants g ON g.id = s.grant_id
      WHERE s.user_id = ? AND s.withdrawn_at IS NULL AND g.revoked_at IS NULL`, [userId]);
  return Number(r.n);
}

/** How many snippets the person filed in the last 24 hours — any state, through any connection. */
async function filedToday(db, userId) {
  const [[r]] = await db.query(`SELECT COUNT(*) AS n FROM ${TABLE} WHERE user_id = ? AND created_at > UTC_TIMESTAMP() - INTERVAL 24 HOUR`, [userId]);
  return Number(r.n);
}

/** File one. `code` is stored exactly as given. → { id, sha256 } */
async function file(db, { userId, grantId, clientName, title, purpose, code, replaces }) {
  const sha256 = sha256Of(code);
  const [r] = await db.query(
    `INSERT INTO ${TABLE} (user_id, grant_id, client_name, title, purpose, code, code_sha256, replaces_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [userId, grantId, clientName == null ? null : String(clientName).slice(0, 200), title, purpose, code, sha256, replaces == null ? null : replaces]);
  const id = r && r.insertId;
  if (!Number.isSafeInteger(id) || id < 1) throw new Error(`${TABLE}: the row was not written`);
  return { id, sha256 };
}

/** The snippets ONE connection filed for its person, newest first, without their code. */
async function listFiledBy(db, { userId, grantId, limit }) {
  const [rows] = await db.query(
    `SELECT id, title, replaces_id, created_at, withdrawn_at, OCTET_LENGTH(code) AS bytes, code_sha256
       FROM ${TABLE} WHERE grant_id = ? AND user_id = ? ORDER BY id DESC LIMIT ?`, [grantId, userId, limit]);
  return rows;
}

/**
 * Withdraw a snippet this connection filed. Idempotent: the first time is kept.
 * → { id, withdrawn_at } | null (no such snippet of this connection — a missing id, another person's and
 * another connection's all answer null).
 */
async function withdraw(db, { id, userId, grantId }) {
  const where = 'id = ? AND grant_id = ? AND user_id = ?';
  await db.query(`UPDATE ${TABLE} SET withdrawn_at = UTC_TIMESTAMP() WHERE ${where} AND withdrawn_at IS NULL`, [id, grantId, userId]);
  const [[row]] = await db.query(`SELECT id, withdrawn_at FROM ${TABLE} WHERE ${where} LIMIT 1`, [id, grantId, userId]);
  return row && row.withdrawn_at != null ? row : null;
}

/**
 * WHOSE snippets, beside their own, MAY open for `userId` — for a caller that lists (services/aiInbox.js):
 * → { owners: [user id…], grants: [grant id…] }
 *   owners   the people who named `userId` (mcp_snippet_openers; no table: none)
 *   grants   the connections of AI users that `userId` approved, or that one of those people approved — matched
 *            here on the grant rows read whole, as openOwnerOf reads them, so no statement names the approver's
 *            column (mcpOauthTokens.approverOf)
 * It says where to LOOK and decides nothing: a snippet found through it opens only if openFor says so, asked
 * per snippet. It may name more than opens (a named person who is no longer active staff, a list held under an
 * id that is not a person's), never less.
 */
async function openScopeFor(db, userId) {
  if (!isId(userId)) return { owners: [], grants: [] };
  let owners = [];
  try {
    const [rows] = await db.query(`SELECT o.owner_user_id FROM ${OPENERS_TABLE} o WHERE o.opener_user_id = ? ORDER BY o.owner_user_id LIMIT 500`, [userId]);
    owners = rows.map((r) => Number(r.owner_user_id)).filter((v) => isId(v) && v !== userId);
  } catch (e) {
    if (!openersTableMissing(e)) throw e;
  }
  const tokens = require('./mcpOauthTokens');   // lazy require (convention)
  const [all] = await db.query(`SELECT g.* FROM mcp_grants g JOIN users u ON u.user = g.user_id WHERE ${require('../lib/userKind').aiSql('u')} ORDER BY g.id`);   // lazy require (convention)
  const by = new Set([userId, ...owners]);
  const grants = all.filter((g) => by.has(tokens.approverOf(g))).map((g) => Number(g.id)).filter(isId);
  return { owners, grants };
}

module.exports = {
  LIST_COLUMNS, openScopeFor,
  TABLE, TITLE_MAX, PURPOSE_MAX, CODE_MAX_BYTES, HELD_MAX, DAY_LIMIT, ENABLED_SETTING,
  REVIEW_FINAL, REVIEW_STALE_S, REVIEW_RETRY_S, REVIEW_HOUR_LIMIT, reviewColumnsMissing, reviewOf, claimReview, storeReview, reviewsLastHour, reviewsLastHourForApprover,
  sha256Of, enabled, isRunnable, whyNotRunnable, grantOf, tableMissing, versionsOf, ownedBy, readOwned, newerOf, withdrawOwned, heldBy, filedToday, file, listFiledBy, withdraw,
  OPENERS_TABLE, OPENERS_MAX, ACTIVE_STAFF, openersTableMissing, openersOf, staffToName, isOpener, checkOpenerIds, setOpeners, readFor,
  openOwnerOf, openFor, ownedByForAi, replaceable,
};
