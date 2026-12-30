// routes/api.codeBox.js
/**
 * POST /api/code-box/runs — the Code dialog's audit row (public/js/ycCodeBox.js).
 *
 * The dialog runs a staff member's pasted JavaScript in the shell, as them —
 * no more than the browser console already lets them do. Every request the
 * snippet makes is already in jwt_api_audit_log; what is NOT is the snippet
 * itself, nor anything it does that never reaches this server (reading the
 * session token and sending it elsewhere). So the dialog posts the code here
 * BEFORE it runs it, and runs nothing unless this answers success: one
 * admin_audit_log row per run (tool 'code_box', details.code).
 *
 * Gate: any staff JWT (requireAuth staff; no API keys — only the browser
 * dialog calls this). Allowed in read-only View-as (markViewAsControl): the
 * row records a run, it changes no data, and the snippet's own writes are
 * still refused by every other route. Under View-as the row names the REAL
 * actor as the user and the View-as target in details (target_user_id /
 * target_username), the way the view_as rows do (routes/api.impersonation.js).
 *
 * Awaited, not fire-and-forget: a run the audit could not record does not
 * happen (the dialog fails closed on any non-success answer).
 *
 * POST /api/code-box/runs/:id/finish records browser-reported success/error
 * and elapsed milliseconds on that same row (no console output or result).
 * A row left at 'run' has no received outcome; it does not prove a failure.
 *
 * What a row proves: the dialog recorded this code before running it. Not
 * the reverse — anyone may POST here without running anything, and code run
 * in the real browser console leaves no row at all.
 *
 * SEALED RUNS (snippet box S1). `mode: 'sealed'` in the body opens the same
 * row with details.mode 'sealed': the dialog then runs the code in a locked
 * frame + worker (public/js/ycSealedBox.js) instead of as page code, and
 * every request that run makes carries X-YC-Code-Run: <run id>, judged by
 * lib/codeRunGate.js before any route runs. A page-mode row is written exactly
 * as before (no `mode` key), and its run id is not a sealed run to that gate.
 * Sealed is superuser-only, decided HERE from the users row read
 * now (services/mailboxService isSuperuser), never from the token and never by the dialog hiding
 * its switch; it is refused under View-as and to an AI connection's token.
 * The one exception is a FILED snippet run by a person its owner named
 * (PEOPLE THE OWNER NAMED, below): free-form sealed code stays superuser-only.
 * The answer to a sealed open also says `mode: 'sealed'` — the dialog runs
 * nothing sealed unless it reads that back, so a server that predates this
 * cannot be taken for one that tags and judges the run's calls.
 * A run stops being live for the gate when it is finished here, or
 * lib/codeRunGate RUN_LIFETIME_MIN minutes after it was opened.
 *
 * FILED SNIPPETS (snippet box S2b; ref/MCP_OAUTH_DESIGN.md §13.3). A connected
 * AI app files code for its person (services/mcp/snippetTools.js); these are
 * the routes a person's own shell uses (public/js/ycSnippetView.js):
 *   GET  /api/code-box/snippets/:id            the snippet, with its code
 *   POST /api/code-box/snippets/:id/withdraw   the owner discards it
 *   POST /api/code-box/runs { snippet_id, mode: 'sealed' }   opens its run
 * - THE OWNER'S, and the owner is the token's own user id — and, to open and
 *   read, the people the owner named (below). Every other case is
 *   ONE answer (SNIPPET_404, the same status and body): an id that is not a
 *   whole number above zero, no such snippet, another person's who has not
 *   named the caller, the setting
 *   mcp_snippets_enabled not '1' (the switch is a real kill switch: off, no
 *   snippet is shown, discarded or run), the table not there, View-as, a
 *   connected AI app's token. Nothing here says whether an id exists.
 *   Discarding is the owner's alone: a named person gets that 404.
 * - A snippet runs SEALED only, opened by its owner or by a person the owner
 *   named. The code
 *   comes FROM THE ROW: a body that carries `code` beside `snippet_id` is
 *   refused, so what runs and what is recorded is the filed text and the
 *   page cannot put another in its place. The row is checked against its
 *   stored SHA-256 first; a mismatch is a 500, nothing runs, and IT is
 *   alerted (lib/alerting, severity error, without the code). details gains snippet_id and snippet_sha256, and
 *   the answer hands the code back with the run id.
 * - Runnable is asked NOW (services/mcpSnippets isRunnable): not withdrawn,
 *   and the connection that filed it still live. Otherwise 409 with the
 *   reason in words — to someone who may read the snippet anyway.
 * - Everything else about the OWNER'S run is the sealed run above, unchanged:
 *   superuser by the stored row, never View-as, never a connection.
 *
 * PEOPLE THE OWNER NAMED (snippet box S4; ref/MCP_OAUTH_DESIGN.md §13.6). An
 * owner names staff who may open the code the owner's AI connections file
 * (the table mcp_snippet_openers; services/mcpSnippets readFor / isOpener):
 *   GET /api/code-box/snippet-openers   the caller's list, and — for someone
 *                                       who may name people — whom to pick from
 *   PUT /api/code-box/snippet-openers { users: [ids] }   replaces that list
 * - A named person OPENS and READS the owner's snippet at its link, and may
 *   ask for Casey's read of it (counted against the owner's hourly limit).
 *   The answer says mine: false and the owner's name, and nothing else of
 *   the owner. Named is asked NOW, with every request: the row is there AND
 *   the named person is active staff.
 * - A named person RUNS it as THEMSELVES — the run's row, its gate and every
 *   call it makes are the caller's own — only while ALL of these hold, each
 *   read from the database at that moment: the caller is named; the OWNER is
 *   a superuser (else 403, the sealed refusal); the snippet is runnable and
 *   matches its hash. Casey's read asks of a named person exactly what it
 *   asks of the owner (CASEY'S READ, below): ok or caution runs; danger, or
 *   no review to show, needs the caller's own review_ack; with the read off
 *   nothing is asked. So Casey's read does not bar a named person from any
 *   snippet — being named is the check. The caller need NOT be a
 *   superuser: that is the point. A superuser the owner named is still a
 *   named person here, held to the same rules; the owner's rules apply only
 *   when the snippet's user_id is the caller's own.
 * - WHO LEARNS WHAT. Someone who is not a superuser and may not run a snippet
 *   is answered the sealed refusal (403), byte for byte the same for a
 *   snippet that is not theirs to open, for one that does not exist, for a
 *   malformed id and for their own — so a run request says nothing about an
 *   id. A superuser gets the one 404 for a snippet they may not open.
 * - The run's row gains snippet_owner_user_id when the caller is not the
 *   owner. Its user is the caller, as for every run.
 * - THE LIST is the caller's own, never another person's. Naming is limited
 *   to superusers by the stored row, with the password step-up
 *   (X-SU-Elevation; 401 elevation_required is the shell's cue to ask and
 *   replay) and an admin_audit_log row holding the list before and after.
 *   At most OPENERS_MAX people, each active staff, never the owner. `users`
 *   is an array of numbers before anything reads it. Both routes are a plain
 *   staff session's only: View-as and a connection's token get 404. No tool
 *   sets the list, and no tool is told who is named — except that the table
 *   and its audit rows are in the sensitive tier, which a developer-level
 *   connection's readonly_sql reads (lib/sqlGuard.js).
 * - With the table missing (scripts/mcpSnippetOpenersS4Migrate.js has not
 *   run) nobody is named: every route answers as before S4, and PUT is 503.
 * - No route here tells a connection anything: nothing is written that a
 *   tool reads, and lib/caseySensitivity.js closes /api/code-box to Casey
 *   and to a connection's api_get. A sealed run cannot call them either
 *   (lib/codeRunRules.js `code-runs`).
 *
 * CODE FILED BY AN AI USER'S CONNECTION (AI user B2; ref/MCP_OAUTH_DESIGN.md
 * §14.12). An AI user never signs in, so such a snippet opens for the
 * superuser who APPROVED the filing connection (mcp_grants.approved_by, read
 * from the grant row on every request — services/mcpSnippets openFor) and
 * for the people on THAT person's own list above. Nobody else: the one 404.
 * - THE APPROVER stands where an owner stands: reads it, asks for Casey's
 *   read, runs it only while a superuser by the stored row, and discards it.
 * - A PERSON THE APPROVER NAMED stands where a named person stands: reads,
 *   asks for Casey's read, runs it as themselves only while the approver is
 *   a superuser now; never discards.
 * - RUNNABLE also asks what the /mcp gate asks of such a connection
 *   (services/mcpOauthTokens actorProblem, on rows read now): the grant's
 *   user is an AI user and its approver is still an active superuser. With
 *   anything else the snippet is read-only, as one whose connection ended is
 *   (409 snippet_not_runnable, the `connection` sentence).
 * - The run is the CALLER'S OWN, as every run is. Its row names the AI user
 *   (snippet_owner_user_id, the row's user_id) and the approver
 *   (snippet_approver_user_id) whoever ran it.
 * - The answer of GET says mine: false to both, with `ai`: { user_name,
 *   approver_name, approved_by_you } — the view never shows such code as the
 *   reader's own — and may_discard: true to the approver alone. A snippet a
 *   person's connection filed carries neither key.
 * - Casey's read is claimed under the row's user_id (the AI user), whoever
 *   asked. Its hourly limit is counted per APPROVER, across the AI users and
 *   connections that person approved (reviewsLastHourForApprover) — apart
 *   from that person's own snippets and from every other approver.
 *
 * CASEY'S READ (snippet box S3; ref/MCP_OAUTH_DESIGN.md §13.5). A second AI
 * reads a filed snippet's code once and says in plain words what it does
 * (lib/snippetReview.js: a side call that holds only the title and the code).
 *   POST /api/code-box/snippets/:id/review   asks for it; the view does
 *   GET  /api/code-box/snippets/:id          also answers review_enabled, review
 * - ADVISORY. It adds words and, at most, one tick-box: it removes, relaxes
 *   and skips no check above or below. The reviewer read untrusted code, so
 *   what it wrote is untrusted too: stored only after lib/snippetReview.validate
 *   passed it, validated AGAIN on the way out (shownReview), shown as text.
 * - The setting casey_snippet_review: on unless its row is exactly '0', read
 *   on every request. Off — or the review columns not there yet
 *   (scripts/mcpSnippetsS3Migrate.js) — nothing is asked, stored, shown or
 *   required: every route answers as it did before S3.
 * - The review route is for whoever may open the snippet (its owner, a
 *   person the owner named), with the one 404 of the other snippet
 *   routes, and a sealed run cannot call it (rule `code-runs`). Its claim and
 *   its hourly limit are the OWNER'S, whoever asked. A row is
 *   reviewed ONCE: ok / caution / danger are final. Otherwise the request
 *   CLAIMS the row with one conditional UPDATE (services/mcpSnippets
 *   claimReview) — two requests at once make one side call; the loser is
 *   answered 202 { status: 'pending' } — makes the call outside any
 *   transaction, and stores the outcome only while the row is still pending.
 *   At most REVIEW_HOUR_LIMIT of a person's snippets start a review in any
 *   hour (429), and a failed one waits REVIEW_RETRY_S before another try.
 * - A `danger` review alerts IT once per snippet (lib/alerting, severity
 *   error): the snippet's id, its owner, the verdict and HOW MANY
 *   concerns — never the code, never the review's text.
 * - A RUN — the owner's, or a named person's (below) — with the setting on, needs the caller's own acknowledgement unless the
 *   review is ok or caution: body.review_ack 'danger' for a danger review,
 *   'none' when there is no usable review (never asked, pending, failed).
 *   Without it: 409, code snippet_review_ack_required, naming the one needed.
 *   The run's row records review_status and review_ack, and a run of a
 *   `danger` snippet alerts IT (a person's deliberate override; the alert
 *   says whether the owner or a named person, by user id, ticked).
 *
 * CONFIRMING ONE CALL (snippet box S2c; ref/MCP_OAUTH_DESIGN.md §13.4).
 *   POST /api/code-box/runs/:id/confirm { method, path, body_sha256 }
 * A sealed run's request that sends to a destination it names (a rule flagged
 * `ask` in lib/codeRunRules.js) is answered 428 until it carries a token from here. The shell
 * (public/js/ycSealedBox.js) calls this after its user pressed "Send it" in
 * the dialog that showed the request, then sends the request with the token.
 * - The run's OWNER only, on a plain staff session (never View-as, never a
 *   connection's token), while the run is a live sealed run — the same row
 *   test the gate makes (lib/codeRunGate liveSealedRun). Anything else: 404.
 * - Only for a request the gate would ask a confirmation for: a method and a
 *   path that classify() answers `confirm` for. A route that is
 *   not asked about gets none (400 `not_confirm_class`). `path` is the address exactly as it will be
 *   sent, query string included; `body_sha256` the SHA-256 of the JSON text
 *   of the body, or of nothing. Every field is text before it is read.
 * - At most lib/codeRunConfirm MAX_PER_RUN per run; a token is good once,
 *   for TTL_S seconds. The store is the table code_run_confirms: with the
 *   table missing this answers 503 and no confirm-class call can pass.
 * - A sealed run cannot call it: /api/code-box is never allowed to a tagged
 *   request, so the box cannot confirm its own call.
 *
 * GET /code-box/frame — the sealed frame's document (lib/codeBoxFrame.js):
 * fixed bytes, no user data, no login, served with the policy that locks it.
 */

const express = require('express');
const router = express.Router();
const requireAuth = require('../lib/auth.requireAuth');
const { markViewAsControl } = require('../lib/auth.impersonation');
const { auditAdminAction, stepupEnabled, verifyElevationToken } = require('../lib/auth.superuser');
const codeBoxFrame = require('../lib/codeBoxFrame');
const { RUN_LIFETIME_MIN, liveSealedRun } = require('../lib/codeRunGate');
const codeRunRules = require('../lib/codeRunRules');
const confirms = require('../lib/codeRunConfirm');
const { getClientIp } = require('../lib/rateLimiter');
const snippets = require('../services/mcpSnippets');

const TOOL = 'code_box';      // admin_audit_log tag
const CODE_MAX = 65536;       // characters; public/js/ycCodeBox.js CODE_MAX
const SEALED_REFUSED = 'Sealed runs are not open to your account.';
const SNIPPET_404 = Object.freeze({ status: 'error', message: 'Snippet not found' });
const SNIPPET_SEALED_ONLY = "A filed snippet runs sealed only: send mode 'sealed'";
const SNIPPET_NO_CODE = 'code is not sent with snippet_id: the filed code is what runs';
const SNIPPET_ID_RE = /^[1-9]\d{0,15}$/;
const OPENERS_404 = Object.freeze({ status: 'error', message: 'Not found' });
const OPENERS_SU_ONLY = 'Naming people is limited to superusers for now.';
const OPENERS_NOT_SET_UP = 'Naming people is not set up on this server yet.';
// Why a snippet is not offered to run, in the owner's words.
const NOT_RUNNABLE = Object.freeze({
  withdrawn: 'This snippet was discarded. It can no longer be run.',
  connection: 'The AI connection that filed this snippet is no longer active. It can no longer be run.',
});

/**
 * The caller's own user id on a PLAIN staff session, as a number — or null: View-as (either side of it), a
 * connected AI app's token, an id that is not a whole number above zero (a token may carry it as text).
 */
function plainUserId(req) {
  if (req.auth.viewAs || req.auth.impersonator || req.auth.mcpGrant) return null;
  const sub = req.auth.userId;
  const userId = typeof sub === 'number' ? sub : (typeof sub === 'string' && SNIPPET_ID_RE.test(sub) ? Number(sub) : null);
  return Number.isSafeInteger(userId) && userId >= 1 ? userId : null;
}
/** Snippet `id` as `read(db, id, userId)` hands it to this caller, or null — every "no" there is (see the header). */
async function snippetBy(req, id, read) {
  const userId = plainUserId(req);
  if (!Number.isSafeInteger(id) || id < 1 || userId === null) return null;
  try {
    if (!(await snippets.enabled(req.db))) return null;
    return await read(req.db, id, userId);
  } catch (e) {
    if (snippets.tableMissing(e)) return null;
    throw e;
  }
}
/**
 * Snippet `id` (a whole number above zero) when it is the caller's to DISCARD — their own, or one an AI user's
 * connection filed that the caller approved (header: CODE FILED BY AN AI USER'S CONNECTION) — as
 * services/mcpSnippets openFor hands it ({ row, as, ownerId, ai, problem }), or null. Null is every "no" there
 * is — see the header — and the caller answers SNIPPET_404 for all of them. Throws only on a database fault.
 */
const ownSnippet = (req, id) => snippetBy(req, id, (db, i, userId) => snippets.openFor(db, i, userId, { named: false }));
/**
 * Snippet `id` when the caller may OPEN it — as ownSnippet, or one whose owner (or, for an AI user's, whose
 * approver) has named them (asked now) — or null, with the same refusals. `as` says which the caller is.
 */
const openableSnippet = (req, id) => snippetBy(req, id, snippets.openFor);
/** Does the caller stand as the snippet's owner: it is their own, or they approved the AI user's connection that filed it? */
const asOwner = (o) => o.as === 'owner' || o.as === 'approver';
/** Who the caller is to this snippet, for an alert's sentence. */
const whoRan = (req, o) => (o.as === 'owner' ? 'Its owner'
  : o.as === 'approver' ? `User ${plainUserId(req)}, who approved the AI user's connection that filed it,`
    : o.ai ? `User ${plainUserId(req)}, a person named by the approver of the AI user's connection that filed it,`
      : `User ${plainUserId(req)}, a person its owner named,`);
/**
 * → 'withdrawn' | 'connection' | null (runnable now). `o` is openFor's answer: a grant the /mcp gate would
 * refuse for who it acts as (o.problem) is a connection that is not live.
 */
async function whyNot(req, o) {
  const { currentJwtVersion } = require('../services/mcpOauthTokens'); // lazy require (convention)
  const why = snippets.whyNotRunnable(o.row, await snippets.grantOf(req.db, o.row.grant_id), currentJwtVersion());
  return why === null && o.problem ? 'connection' : why;
}
const paramId = (raw) => (typeof raw === 'string' && SNIPPET_ID_RE.test(raw) ? Number(raw) : null);
const iso = (v) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));

// ── Casey's read (header: CASEY'S READ) ─────────────────────────────────────
const REVIEW_ACKS = Object.freeze(['danger', 'none']);
const REVIEW_ACK_NEEDED = Object.freeze({
  danger: 'Casey flagged this code. Open the snippet, read the code yourself, and tick the box there to run it anyway.',
  none: 'Casey could not read this code. Open the snippet, read the code yourself, and tick the box there to run it.',
});
const REVIEW_OFF = "Casey's read is switched off.";
const REVIEW_LIMIT = "Casey has read as many snippets for you as it may in one hour. Read the code yourself, or try again later.";
/**
 * Casey's read for the caller's snippet `row`, NOW → { enabled, state }. `state` is the row's review columns.
 * Not enabled — the setting is '0', or the columns are not there — means: nothing is asked, shown or required.
 */
async function reviewFor(req, row) {
  const reviewer = require('../lib/snippetReview');   // lazy require (convention)
  if (!(await reviewer.enabled(req.db))) return { enabled: false, state: null };
  try {
    return { enabled: true, state: await snippets.reviewOf(req.db, row.id, row.user_id) };
  } catch (e) {
    if (snippets.reviewColumnsMissing(e)) return { enabled: false, state: null };
    throw e;
  }
}
/**
 * What the owner is shown of a row's review columns, or null (never asked). A final review leaves only after
 * lib/snippetReview.validate passed the stored text AGAIN and its verdict is the column's; one that does not
 * pass is shown, and counted for the run, as failed. → { status, verdict, summary, calls, concerns, reviewed_at }
 * | { status: 'pending' } | { status: 'failed', reviewed_at } | null
 */
function shownReview(state) {
  const st = state ? state.review_status : null;
  if (st == null) return null;
  if (st === 'pending') return { status: 'pending' };
  if (snippets.REVIEW_FINAL.includes(st)) {
    let parsed;
    try { parsed = JSON.parse(state.review_json); } catch (_) { parsed = undefined; }
    const v = require('../lib/snippetReview').validate(parsed);   // lazy require (convention)
    if (v.ok && v.review.verdict === st) return { status: st, ...v.review, reviewed_at: iso(state.reviewed_at) };
  }
  return { status: 'failed', reviewed_at: iso(state.reviewed_at) };
}
/** Fire-and-forget: an alert never changes the answer. */
function alertIt(req, o) {
  try {
    Promise.resolve(require('../lib/alerting').alert(req.db, o)).catch(() => {});   // lazy require (convention)
  } catch (_) { /* the answer stands whatever the alert does */ }
}

router.get(codeBoxFrame.FRAME_PATH, codeBoxFrame.serve);

router.post('/api/code-box/runs', markViewAsControl, requireAuth({ audience: 'staff' }), async (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  // A filed snippet's run: the key's presence decides, whatever its value is.
  const filed = Object.prototype.hasOwnProperty.call(body, 'snippet_id');
  let code = body.code;
  // The person's acknowledgement of Casey's read (header: CASEY'S READ): a word, or absent. Text before it is
  // compared: a JSON body can make it an array, and ['danger'] is not the word.
  const ack = Object.prototype.hasOwnProperty.call(body, 'review_ack') ? body.review_ack : undefined;
  if (ack !== undefined) {
    if (!filed) return res.status(400).json({ status: 'error', message: 'review_ack is sent only with snippet_id' });
    if (typeof ack !== 'string' || !REVIEW_ACKS.includes(ack)) return res.status(400).json({ status: 'error', message: "review_ack must be 'danger' or 'none'" });
  }
  if (filed) {
    if (Object.prototype.hasOwnProperty.call(body, 'code')) return res.status(400).json({ status: 'error', message: SNIPPET_NO_CODE });
  } else {
    if (typeof code !== 'string' || !code.trim()) {
      return res.status(400).json({ status: 'error', message: 'code must be a non-empty string' });
    }
    if (code.length > CODE_MAX) {
      return res.status(400).json({ status: 'error', message: `code is longer than ${CODE_MAX} characters` });
    }
  }
  // typeof first: a JSON body can make `mode` an array, and ['sealed'] is not the word.
  const mode = body.mode;
  if (mode !== undefined && mode !== 'page' && mode !== 'sealed') {
    return res.status(400).json({ status: 'error', message: "mode must be 'page' or 'sealed'" });
  }
  const sealed = mode === 'sealed';
  if (filed && !sealed) return res.status(400).json({ status: 'error', message: SNIPPET_SEALED_ONLY });
  const actor = req.auth.impersonator || null;   // View-as: the real person at the keyboard
  try {
    const { isSuperuser } = require('../services/mailboxService'); // lazy require (convention)
    let superuser = false;
    if (sealed) {
      // Superuser, by the row as it is now. Never under View-as (the run would act as
      // the target), never for a connected AI app's token.
      if (req.auth.viewAs || actor || req.auth.mcpGrant) {
        return res.status(403).json({ status: 'error', message: SEALED_REFUSED });
      }
      // The superuser role, read from the row (it answers no under a connection). Free-form sealed code is a
      // superuser's alone; a FILED snippet may also be run by a person its owner named — decided below.
      superuser = await isSuperuser(req.db, req.auth.userId);
      if (!superuser && !filed) {
        return res.status(403).json({ status: 'error', message: SEALED_REFUSED });
      }
    }
    let snippet = null;
    let opened = null;     // services/mcpSnippets openFor's answer for the caller
    let mine = true;       // the caller stands as the owner: their own, or an AI user's that they approved (false: a named person)
    let reviewed = null;   // { review_status, review_ack } for the run's row, when Casey's read is on
    if (filed) {
      // Whoever may not run learns nothing about an id: to someone who is not a superuser every "no" below is
      // the sealed refusal itself, the same bytes for a missing id, a malformed one, another person's and their own.
      const refused = () => res.status(403).json({ status: 'error', message: SEALED_REFUSED });
      // A number, or nothing: "5", [5] and { } are not ids (the engine would read [5] as 5).
      opened = await openableSnippet(req, typeof body.snippet_id === 'number' ? body.snippet_id : null);
      if (!opened) return superuser ? res.status(404).json(SNIPPET_404) : refused();
      snippet = opened.row;
      mine = asOwner(opened);
      if (mine) {
        if (!superuser) return refused();             // one's own filed code (or an AI user's one approved): a superuser's to run, as free-form code is
      } else {
        // A person the owner named (openFor proved it a moment ago), a superuser or not.
        // The OWNER must be a superuser NOW: the code was filed for that person, on that person's standing.
        // For an AI user's snippet that person is the approver of its connection (opened.ownerId).
        if (!(await isSuperuser(req.db, opened.ownerId))) return refused();
      }
      const why = await whyNot(req, opened);
      if (why) return res.status(409).json({ status: 'error', code: 'snippet_not_runnable', message: NOT_RUNNABLE[why] });
      // The filed text, exactly, or nothing: a row that no longer matches its own hash is not run.
      if (typeof snippet.code !== 'string' || !snippet.code || snippets.sha256Of(snippet.code) !== snippet.code_sha256) {
        console.error(`[api.codeBox] snippet ${snippet.id}: the stored code does not match its stored SHA-256 — not run`);
        // Not transient, and nobody would otherwise hear of it: an error-severity alert (CLAUDE.md, alert severity).
        // Fire-and-forget, after the decision; it names the row and never carries the code.
        try {
          Promise.resolve(require('../lib/alerting').alert(req.db, {   // lazy require (convention)
            source: 'app', kind: 'snippet_hash_mismatch', severity: 'error',
            group_key: 'code_box:snippet_hash_mismatch',
            title: 'A filed snippet no longer matches its stored hash — it was not run',
            message: `Snippet ${snippet.id} (owner user ${snippet.user_id}, AI connection ${snippet.grant_id}): the code in mcp_snippets does not match its stored SHA-256. `
              + `${whoRan(req, opened)} pressed Run and the run was refused; nothing ran. The code of a row never changes after it is filed, so find out what wrote to it.`,
            ref_table: 'mcp_snippets', ref_id: snippet.id,
          })).catch(() => {});
        } catch (_) { /* the refusal below stands whatever the alert does */ }
        return res.status(500).json({ status: 'error', message: 'The snippet could not be verified' });
      }
      code = snippet.code;
      // Casey's read, when it is on: anything but an ok or caution review needs the person's own word for it.
      // This ADDS a refusal; every check above already passed and none below is skipped.
      const rv = await reviewFor(req, snippet);
      // The same rule for the owner and for a person the owner named: the word is the caller's own.
      if (rv.enabled) {
        const shown = shownReview(rv.state);
        const st = shown ? shown.status : null;
        const need = st === 'ok' || st === 'caution' ? null : st === 'danger' ? 'danger' : 'none';
        if (need !== null && ack !== need) {
          return res.status(409).json({ status: 'error', code: 'snippet_review_ack_required', review_ack: need, message: REVIEW_ACK_NEEDED[need] });
        }
        reviewed = { review_status: st, review_ack: ack === undefined ? null : ack };
      }
    }
    const [result] = await auditAdminAction(req.db, {
      tool: TOOL,
      userId: actor ? actor.userId : req.auth.userId,
      username: actor ? actor.username : req.auth.username,
      route: req.originalUrl,
      method: req.method,
      status: 'run',
      ip: getClientIp(req),
      userAgent: req.headers['user-agent'] || 'unknown',
      details: {
        code,
        ...(sealed ? { mode: 'sealed' } : {}),
        ...(snippet ? { snippet_id: snippet.id, snippet_sha256: snippet.code_sha256 } : {}),
        ...(snippet && opened.as !== 'owner' ? { snippet_owner_user_id: Number(snippet.user_id) } : {}),
        // Filed by an AI user's connection: who approved it, whoever ran it (snippet_owner_user_id is then the AI user).
        ...(snippet && opened.ai ? { snippet_approver_user_id: opened.ai.approverId } : {}),
        ...(reviewed || {}),
        ...(actor ? { target_user_id: req.auth.userId, target_username: req.auth.username } : {}),
      },
    });
    if (snippet && reviewed && reviewed.review_status === 'danger') {
      // Not transient, and a person's deliberate act: an error-severity alert per such run (CLAUDE.md, alert severity).
      alertIt(req, {
        source: 'app', kind: 'snippet_danger_run', severity: 'error',
        group_key: 'code_box:snippet_danger_run',
        title: 'A filed snippet that Casey flagged was run anyway',
        message: `Snippet ${snippet.id} (owner user ${snippet.user_id}, AI connection ${snippet.grant_id}): Casey's read of its code was "danger". `
          + `${whoRan(req, opened)} ticked the box that says they read the code themselves and pressed Run — a deliberate override by a person, not a fault. Run ${result.insertId} in admin_audit_log (tool code_box) holds the code that ran.`,
        ref_table: 'mcp_snippets', ref_id: snippet.id,
      });
    }
    return res.json({
      status: 'success', run_id: result.insertId,
      ...(sealed ? { mode: 'sealed', lifetime_s: RUN_LIFETIME_MIN * 60 } : {}),
      ...(snippet ? { snippet_id: snippet.id, sha256: snippet.code_sha256, code } : {}),
    });
  } catch (err) {
    console.error('[api.codeBox] audit write failed:', err.message);
    return res.status(500).json({ status: 'error', message: 'The run could not be recorded' });
  }
});

// A browser-reported outcome, not proof of execution. Only the same real
// actor AND effective user may finish an initial row, and only once. Keep
// the code and original receipt timestamp; never store console/result data.
router.post('/api/code-box/runs/:id/finish', markViewAsControl, requireAuth({ audience: 'staff' }), async (req, res) => {
  const id = Number(req.params.id);
  const { status, duration_ms: duration } = req.body || {};
  if (!/^[1-9]\d*$/.test(req.params.id) || !Number.isSafeInteger(id)
      || !['success', 'error'].includes(status)
      || !Number.isInteger(duration) || duration < 0 || duration > 2147483647) {
    return res.status(400).json({ status: 'error', message: 'Invalid run outcome' });
  }
  const actor = req.auth.impersonator || req.auth;
  try {
    const [result] = await req.db.query(`
      UPDATE admin_audit_log SET status = ?, duration_ms = ?
      WHERE id = ? AND tool = ? AND status = 'run' AND user_id = ?
        AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(details, '$.target_user_id')), user_id) = ?
    `, [status, duration, id, TOOL, actor.userId, req.auth.userId]);
    if (!result.affectedRows) {
      return res.status(404).json({ status: 'error', message: 'Pending run not found' });
    }
    return res.json({ status: 'success' });
  } catch (err) {
    console.error('[api.codeBox] outcome write failed:', err.message);
    return res.status(500).json({ status: 'error', message: 'The outcome could not be recorded' });
  }
});

// ── the confirmation of one request that is asked about (header: CONFIRMING ONE CALL) ──
const CONFIRM_404 = Object.freeze({ status: 'error', message: 'Live sealed run not found' });
router.post('/api/code-box/runs/:id/confirm', requireAuth({ audience: 'staff' }), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const bad = (message) => res.status(400).json({ status: 'error', message });
  if (req.auth.viewAs || req.auth.impersonator || req.auth.mcpGrant) return res.status(404).json(CONFIRM_404);
  const runId = paramId(req.params.id);
  const sub = req.auth.userId;
  const userId = typeof sub === 'number' ? sub : (typeof sub === 'string' && SNIPPET_ID_RE.test(sub) ? Number(sub) : null);
  if (!Number.isSafeInteger(runId) || !Number.isSafeInteger(userId) || userId < 1) return res.status(404).json(CONFIRM_404);
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const { method, path: target, body_sha256: bodySha256 } = body;
  // Text, each of them, before anything reads it: a JSON body can make any of these an array.
  if (typeof method !== 'string' || !codeRunRules.METHODS.includes(method)) return bad('method must be one of ' + codeRunRules.METHODS.join(', '));
  if (typeof target !== 'string' || target.length === 0 || target.length > confirms.PATH_MAX || target[0] !== '/' || target.includes('#')) {
    return bad(`path must be a root-relative address of at most ${confirms.PATH_MAX} characters`);
  }
  if (typeof bodySha256 !== 'string' || !confirms.SHA_RE.test(bodySha256)) return bad('body_sha256 must be 64 lower-case hex characters');
  const q = target.indexOf('?');
  const verdict = codeRunRules.classify(method, q === -1 ? target : target.slice(0, q));
  if (verdict.verdict !== 'confirm') {
    return res.status(400).json({ status: 'error', code: 'not_confirm_class', message: 'This request is not one a sealed run needs a confirmation for' });
  }
  try {
    if (!(await liveSealedRun(req.db, runId, userId))) return res.status(404).json(CONFIRM_404);
    const out = await confirms.mint(req.db, { runId, userId, method, path: target, bodySha256, label: verdict.label });
    if (!out.ok && out.why !== 'cap') return res.status(503).json({ status: 'error', message: 'The confirmation could not be recorded; try again' });
    if (!out.ok) {
      return res.status(429).json({ status: 'error', code: 'code_run_confirm_cap', message: `This run has used its ${confirms.MAX_PER_RUN} confirmations` });
    }
    return res.json({ status: 'success', token: out.token, expires_in_s: out.expiresInS });
  } catch (err) {
    if (confirms.tableMissing(err)) {
      return res.status(503).json({ status: 'error', code: 'code_run_confirm_not_set_up', message: 'Confirmations are not set up on this server' });
    }
    console.error('[api.codeBox] confirmation mint failed:', err.message);
    return res.status(500).json({ status: 'error', message: 'The confirmation could not be recorded' });
  }
});

// ── filed snippets, for their owner and the people the owner named (header: FILED SNIPPETS) ──
router.get('/api/code-box/snippets/:id', requireAuth({ audience: 'staff' }), async (req, res) => {
  try {
    const o = await openableSnippet(req, paramId(req.params.id));
    if (!o) return res.status(404).json(SNIPPET_404);
    const row = o.row;
    // An AI user's snippet is never the reader's own, whoever reads it: mine is the row's own user and nobody else.
    const mine = o.as === 'owner';
    const why = await whyNot(req, o);
    // Would a run by this caller be accepted now, Casey's read apart? Runnable, and the OWNER a superuser by the
    // row: for one's own snippet that is the caller; for a named person's view, being named was proved just now.
    // For an AI user's snippet the owner is the approver of its connection (o.ownerId).
    const { isSuperuser } = require('../services/mailboxService'); // lazy require (convention)
    const mayRun = why === null && (await isSuperuser(req.db, o.ownerId));
    const nameOf = async (id) => {
      const [[u]] = await req.db.query('SELECT user_name FROM users WHERE user = ? LIMIT 1', [id]);
      return u && u.user_name != null ? String(u.user_name) : '';
    };
    const ownerName = mine ? null : await nameOf(o.ownerId);
    const aiName = o.ai ? await nameOf(o.ai.userId) : null;
    const version = (await snippets.versionsOf(req.db, row.user_id))(row.id);
    const newer = await snippets.newerOf(req.db, row.id, row.user_id);
    const rv = await reviewFor(req, row);
    return res.json({
      status: 'success',
      // Casey's read (header: CASEY'S READ). Off: the two keys are absent and the answer is what it was before S3.
      ...(rv.enabled ? { review_enabled: true, review: shownReview(rv.state) } : {}),
      snippet: {
        id: row.id, title: row.title, purpose: row.purpose, client_name: row.client_name == null ? null : String(row.client_name),
        created_at: iso(row.created_at), version, bytes: Number(row.bytes), sha256: row.code_sha256, code: row.code,
        runnable: why === null, reason: why === null ? null : NOT_RUNNABLE[why], withdrawn: row.withdrawn_at != null, newer_id: newer,
        // S4: whose it is — and of the owner, to a named person, the name alone — and the server's own answer to "may I run it".
        mine, ...(mine ? {} : { owner_name: ownerName }), may_run: mayRun,
        // AI user B2: filed by an AI user's connection — the AI user's name, who approved the connection, and
        // whether that is the reader. Absent for a person's snippet. The approver alone may discard it.
        ...(o.ai ? { ai: { user_name: aiName, approver_name: ownerName, approved_by_you: o.as === 'approver' } } : {}),
        ...(o.as === 'approver' ? { may_discard: true } : {}),
      },
    });
  } catch (err) {
    console.error('[api.codeBox] snippet read failed:', err.message);
    return res.status(500).json({ status: 'error', message: 'The snippet could not be read' });
  }
});

// Casey's read of a snippet the caller may open: made once, by whichever request claims it (header: CASEY'S READ).
// The claim names row.user_id, the row's own user, whoever asked; the hourly limit is counted per opening owner (below).
router.post('/api/code-box/snippets/:id/review', requireAuth({ audience: 'staff' }), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const o = await openableSnippet(req, paramId(req.params.id));
    if (!o) return res.status(404).json(SNIPPET_404);
    const row = o.row;
    const rv = await reviewFor(req, row);
    if (!rv.enabled) return res.status(409).json({ status: 'error', code: 'snippet_review_off', message: REVIEW_OFF });
    const had = shownReview(rv.state);
    if (had && snippets.REVIEW_FINAL.includes(had.status)) return res.json({ status: 'success', review: had });   // reviewed once
    const why = await whyNot(req, o);
    if (why) return res.status(409).json({ status: 'error', code: 'snippet_not_runnable', message: NOT_RUNNABLE[why] });
    // The hourly limit is the opening owner's: a person's own snippets by that person; code AI users' connections
    // filed, by the person who approved them — so one approver's volume never uses up another's.
    const asked = o.ai ? await snippets.reviewsLastHourForApprover(req.db, o.ai.approverId) : await snippets.reviewsLastHour(req.db, row.user_id);
    if (asked >= snippets.REVIEW_HOUR_LIMIT) {
      return res.status(429).json({ status: 'error', code: 'snippet_review_limit', message: REVIEW_LIMIT });
    }
    if (!(await snippets.claimReview(req.db, row.id, row.user_id))) {
      // Not ours: another request holds it, it became final meanwhile, or it failed moments ago.
      const now = shownReview(await snippets.reviewOf(req.db, row.id, row.user_id));
      if (now && now.status !== 'pending') return res.json({ status: 'success', review: now });
      return res.status(202).json({ status: 'pending', review: { status: 'pending' } });
    }
    // Claimed. The side call runs here, outside any transaction; it does not throw for a provider failure.
    const reviewer = require('../lib/snippetReview');   // lazy require (convention)
    let out;
    try {
      out = await reviewer.review(req.db, { code: row.code, title: row.title, userId: row.user_id, snippetId: row.id });
    } catch (e) {
      console.error(`[api.codeBox] snippet ${row.id}: Casey's read threw:`, e && e.message);
      out = { status: 'failed', review: null, model: null, reason: 'error' };
    }
    if (!snippets.REVIEW_FINAL.includes(out.status)) {
      if (out.reason !== 'off') console.error(`[api.codeBox] snippet ${row.id}: Casey's read failed (${out.reason})`);
      out = { status: 'failed', review: null, model: out.model || null, reason: out.reason };
    }
    const wrote = await snippets.storeReview(req.db, {
      id: row.id, userId: row.user_id, status: out.status, json: out.review ? JSON.stringify(out.review) : null, model: out.model,
    });
    if (wrote && out.status === 'danger') {
      // Once per snippet: only the request whose UPDATE made the row final gets here, and dedup_key backs it.
      alertIt(req, {
        source: 'app', kind: 'snippet_review_danger', severity: 'error',
        group_key: 'code_box:snippet_review_danger', dedup_key: `snippet_review_danger:${row.id}`,
        title: "Casey's read of a filed snippet came back: danger",
        // No title: it is the filing AI's own text, and inside this sentence it could finish the sentence its own way.
        message: `Snippet ${row.id} (owner user ${row.user_id}, AI connection ${row.grant_id}): verdict danger, ${out.review.concerns.length} concern(s) listed. `
          + 'Nothing ran: the review is advice to the owner and to anyone the owner named, who are shown it and must tick a box to run the code anyway. Neither the code nor the review is in this message; they see both at the snippet\'s link.',
        ref_table: 'mcp_snippets', ref_id: row.id,
      });
    }
    const now = shownReview(await snippets.reviewOf(req.db, row.id, row.user_id));
    return res.json({ status: 'success', review: now || { status: 'failed', reviewed_at: null } });
  } catch (err) {
    console.error('[api.codeBox] snippet review failed:', err.message);
    return res.status(500).json({ status: 'error', message: 'The snippet could not be reviewed' });
  }
});

// Discarding is the OWNER'S alone (ownSnippet) — for an AI user's snippet, the approver of its connection:
// a named person gets the one 404.
router.post('/api/code-box/snippets/:id/withdraw', requireAuth({ audience: 'staff' }), async (req, res) => {
  try {
    const own = await ownSnippet(req, paramId(req.params.id));
    if (!own) return res.status(404).json(SNIPPET_404);
    const row = own.row;
    const done = await snippets.withdrawOwned(req.db, { id: row.id, userId: row.user_id });
    if (!done) return res.status(404).json(SNIPPET_404);
    return res.json({ status: 'success', id: done.id, withdrawn_at: iso(done.withdrawn_at) });
  } catch (err) {
    console.error('[api.codeBox] snippet withdraw failed:', err.message);
    return res.status(500).json({ status: 'error', message: 'The snippet could not be discarded' });
  }
});

// ── the people the caller has named (header: PEOPLE THE OWNER NAMED) ────────
router.get('/api/code-box/snippet-openers', requireAuth({ audience: 'staff' }), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const me = plainUserId(req);
  if (me === null) return res.status(404).json(OPENERS_404);
  try {
    const { isSuperuser } = require('../services/mailboxService'); // lazy require (convention)
    const canName = await isSuperuser(req.db, me);
    return res.json({
      status: 'success', can_name: canName, max: snippets.OPENERS_MAX,
      openers: await snippets.openersOf(req.db, me),
      // The pick list goes only to someone who may use it.
      ...(canName ? { staff: await snippets.staffToName(req.db, me) } : {}),
    });
  } catch (err) {
    console.error('[api.codeBox] openers read failed:', err.message);
    return res.status(500).json({ status: 'error', message: 'The list could not be read' });
  }
});

router.put('/api/code-box/snippet-openers', requireAuth({ audience: 'staff' }), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const me = plainUserId(req);
  if (me === null) return res.status(404).json(OPENERS_404);
  const row = (status, details) => auditAdminAction(req.db, {
    tool: TOOL, userId: me, username: req.auth.username, route: req.originalUrl, method: req.method, status,
    ip: getClientIp(req), userAgent: req.headers['user-agent'] || 'unknown', details,
  }).catch((e) => { console.error('[api.codeBox] audit write failed:', e && e.message); });
  try {
    const { isSuperuser } = require('../services/mailboxService'); // lazy require (convention)
    if (!(await isSuperuser(req.db, me))) return res.status(403).json({ status: 'error', message: OPENERS_SU_ONLY });
    // An array of numbers, before anything reads it: a JSON body can make `users` text, an object, a list of lists.
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
    const users = Object.prototype.hasOwnProperty.call(body, 'users') ? body.users : undefined;
    // Judged before the password is asked for: a list that cannot be stored is refused at once.
    try {
      snippets.checkOpenerIds(me, users);
    } catch (e) {
      if (e && e.status === 400) return res.status(400).json({ status: 'error', message: e.message });
      throw e;
    }
    // The password step-up, as routes/api.mcpOauthConnections.js asks it. No other 401 is sent from here.
    if (stepupEnabled() && !verifyElevationToken(req.headers['x-su-elevation'], me, req.tenant)) {
      await row('openers_refused', { reason: 'no_elevation' });
      return res.status(401).json({ error: 'Confirm your password to continue.', code: 'elevation_required' });
    }
    let done;
    try {
      done = await snippets.setOpeners(req.db, me, users.slice());
    } catch (e) {
      if (e && e.status === 400) return res.status(400).json({ status: 'error', message: e.message });
      if (snippets.openersTableMissing(e)) return res.status(503).json({ status: 'error', code: 'snippet_openers_not_set_up', message: OPENERS_NOT_SET_UP });
      throw e;
    }
    await row('openers_set', { before: done.before, after: done.after });
    return res.json({ status: 'success', openers: await snippets.openersOf(req.db, me) });
  } catch (err) {
    console.error('[api.codeBox] openers write failed:', err.message);
    return res.status(500).json({ status: 'error', message: 'The list could not be saved' });
  }
});

module.exports = router;
module.exports.CODE_MAX = CODE_MAX;
module.exports.OPENERS_SU_ONLY = OPENERS_SU_ONLY;
module.exports.SNIPPET_404 = SNIPPET_404;
module.exports.NOT_RUNNABLE = NOT_RUNNABLE;
module.exports.REVIEW_ACK_NEEDED = REVIEW_ACK_NEEDED;
module.exports.REVIEW_OFF = REVIEW_OFF;
module.exports.REVIEW_LIMIT = REVIEW_LIMIT;
module.exports.whyNot = whyNot;             // 'withdrawn' | 'connection' | null for openFor's answer: the list of "From your AI" says `runnable` by this one function
module.exports.shownReview = shownReview;   // what a reader is shown of a row's review columns: the list of "From your AI" (routes/api.aiInbox.js) shows its status by this one function
