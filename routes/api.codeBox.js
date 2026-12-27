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
 * Sealed is superuser-only in this slice, decided HERE from the users row read
 * now (services/mailboxService isSuperuser), never from the token and never by the dialog hiding
 * its switch; it is refused under View-as and to an AI connection's token.
 * The answer to a sealed open also says `mode: 'sealed'` — the dialog runs
 * nothing sealed unless it reads that back, so a server that predates this
 * cannot be taken for one that tags and judges the run's calls.
 * A run stops being live for the gate when it is finished here, or
 * lib/codeRunGate RUN_LIFETIME_MIN minutes after it was opened.
 *
 * FILED SNIPPETS (snippet box S2b; ref/MCP_OAUTH_DESIGN.md §13.3). A connected
 * AI app files code for its person (services/mcp/snippetTools.js); these are
 * the routes that person's own shell uses (public/js/ycSnippetView.js):
 *   GET  /api/code-box/snippets/:id            the snippet, with its code
 *   POST /api/code-box/snippets/:id/withdraw   the owner discards it
 *   POST /api/code-box/runs { snippet_id, mode: 'sealed' }   opens its run
 * - OWNER ONLY, and the owner is the token's own user id. Every other case is
 *   ONE answer (SNIPPET_404, the same status and body): an id that is not a
 *   whole number above zero, no such snippet, another person's, the setting
 *   mcp_snippets_enabled not '1' (the switch is a real kill switch: off, no
 *   snippet is shown, discarded or run), the table not there, View-as, a
 *   connected AI app's token. Nothing here says whether an id exists.
 * - A snippet runs SEALED only, and only its owner opens the run. The code
 *   comes FROM THE ROW: a body that carries `code` beside `snippet_id` is
 *   refused, so what runs and what is recorded is the filed text and the
 *   page cannot put another in its place. The row is checked against its
 *   stored SHA-256 first; a mismatch is a 500, nothing runs, and IT is
 *   alerted (lib/alerting, severity error, without the code). details gains snippet_id and snippet_sha256, and
 *   the answer hands the code back with the run id.
 * - Runnable is asked NOW (services/mcpSnippets isRunnable): not withdrawn,
 *   and the connection that filed it still live. Otherwise 409 with the
 *   reason in words — to the owner, who may read the snippet anyway.
 * - Everything else about the run is the sealed run above, unchanged:
 *   superuser by the stored row, never View-as, never a connection.
 * - No route here tells a connection anything: nothing is written that a
 *   tool reads, and lib/caseySensitivity.js closes /api/code-box to Casey
 *   and to a connection's api_get. A sealed run cannot call them either
 *   (lib/codeRunRules.js `code-runs`).
 *
 * CONFIRMING ONE CALL (snippet box S2c; ref/MCP_OAUTH_DESIGN.md §13.4).
 *   POST /api/code-box/runs/:id/confirm { method, path, body_sha256 }
 * A sealed run's request to a route that reaches outside (lib/codeRunRules.js
 * CONFIRM) is answered 428 until it carries a token from here. The shell
 * (public/js/ycSealedBox.js) calls this after its user pressed "Send it" in
 * the dialog that showed the request, then sends the request with the token.
 * - The run's OWNER only, on a plain staff session (never View-as, never a
 *   connection's token), while the run is a live sealed run — the same row
 *   test the gate makes (lib/codeRunGate liveSealedRun). Anything else: 404.
 * - Only for a request the gate would ask a confirmation for: a method and a
 *   path of the CONFIRM class. `path` is the address exactly as it will be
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
const { auditAdminAction } = require('../lib/auth.superuser');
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
// Why a snippet is not offered to run, in the owner's words.
const NOT_RUNNABLE = Object.freeze({
  withdrawn: 'This snippet was discarded. It can no longer be run.',
  connection: 'The AI connection that filed this snippet is no longer active. It can no longer be run.',
});

/**
 * The caller's OWN snippet `id` (a whole number above zero), or null. Null is every "no" there is — see the
 * header — and the caller answers SNIPPET_404 for all of them. Throws only on a database fault.
 */
async function ownSnippet(req, id) {
  if (req.auth.viewAs || req.auth.impersonator || req.auth.mcpGrant) return null;
  // The token's own user id, as a number or nothing (a token may carry it as text).
  const sub = req.auth.userId;
  const userId = typeof sub === 'number' ? sub : (typeof sub === 'string' && SNIPPET_ID_RE.test(sub) ? Number(sub) : null);
  if (!Number.isSafeInteger(id) || id < 1 || !Number.isSafeInteger(userId) || userId < 1) return null;
  try {
    if (!(await snippets.enabled(req.db))) return null;
    return await snippets.readOwned(req.db, id, userId);
  } catch (e) {
    if (snippets.tableMissing(e)) return null;
    throw e;
  }
}
/** → 'withdrawn' | 'connection' | null (runnable now). */
async function whyNot(req, row) {
  const { currentJwtVersion } = require('../services/mcpOauthTokens'); // lazy require (convention)
  return snippets.whyNotRunnable(row, await snippets.grantOf(req.db, row.grant_id), currentJwtVersion());
}
const paramId = (raw) => (typeof raw === 'string' && SNIPPET_ID_RE.test(raw) ? Number(raw) : null);
const iso = (v) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));

router.get(codeBoxFrame.FRAME_PATH, codeBoxFrame.serve);

router.post('/api/code-box/runs', markViewAsControl, requireAuth({ audience: 'staff' }), async (req, res) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  // A filed snippet's run: the key's presence decides, whatever its value is.
  const filed = Object.prototype.hasOwnProperty.call(body, 'snippet_id');
  let code = body.code;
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
    if (sealed) {
      // Superuser, by the row as it is now. Never under View-as (the run would act as
      // the target), never for a connected AI app's token.
      if (req.auth.viewAs || actor || req.auth.mcpGrant) {
        return res.status(403).json({ status: 'error', message: SEALED_REFUSED });
      }
      // The one place that reads the superuser role from the row (it answers no under a connection).
      const { isSuperuser } = require('../services/mailboxService'); // lazy require (convention)
      if (!(await isSuperuser(req.db, req.auth.userId))) {
        return res.status(403).json({ status: 'error', message: SEALED_REFUSED });
      }
    }
    let snippet = null;
    if (filed) {
      // Only now, after the sealed checks: whoever may not open a sealed run learns nothing about an id.
      // A number, or nothing: "5", [5] and { } are not ids (the engine would read [5] as 5).
      snippet = await ownSnippet(req, typeof body.snippet_id === 'number' ? body.snippet_id : null);
      if (!snippet) return res.status(404).json(SNIPPET_404);
      const why = await whyNot(req, snippet);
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
              + 'Its owner pressed Run and the run was refused; nothing ran. A row of that table never changes after it is filed, so find out what wrote to it.',
            ref_table: 'mcp_snippets', ref_id: snippet.id,
          })).catch(() => {});
        } catch (_) { /* the refusal below stands whatever the alert does */ }
        return res.status(500).json({ status: 'error', message: 'The snippet could not be verified' });
      }
      code = snippet.code;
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
        ...(actor ? { target_user_id: req.auth.userId, target_username: req.auth.username } : {}),
      },
    });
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

// ── the confirmation of one call that reaches outside (header: CONFIRMING ONE CALL) ──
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

// ── filed snippets, for their owner (header: FILED SNIPPETS) ────────────────
router.get('/api/code-box/snippets/:id', requireAuth({ audience: 'staff' }), async (req, res) => {
  try {
    const row = await ownSnippet(req, paramId(req.params.id));
    if (!row) return res.status(404).json(SNIPPET_404);
    const why = await whyNot(req, row);
    const version = (await snippets.versionsOf(req.db, row.user_id))(row.id);
    const newer = await snippets.newerOf(req.db, row.id, row.user_id);
    return res.json({
      status: 'success',
      snippet: {
        id: row.id, title: row.title, purpose: row.purpose, client_name: row.client_name == null ? null : String(row.client_name),
        created_at: iso(row.created_at), version, bytes: Number(row.bytes), sha256: row.code_sha256, code: row.code,
        runnable: why === null, reason: why === null ? null : NOT_RUNNABLE[why], withdrawn: row.withdrawn_at != null, newer_id: newer,
      },
    });
  } catch (err) {
    console.error('[api.codeBox] snippet read failed:', err.message);
    return res.status(500).json({ status: 'error', message: 'The snippet could not be read' });
  }
});

router.post('/api/code-box/snippets/:id/withdraw', requireAuth({ audience: 'staff' }), async (req, res) => {
  try {
    const row = await ownSnippet(req, paramId(req.params.id));
    if (!row) return res.status(404).json(SNIPPET_404);
    const done = await snippets.withdrawOwned(req.db, { id: row.id, userId: row.user_id });
    if (!done) return res.status(404).json(SNIPPET_404);
    return res.json({ status: 'success', id: done.id, withdrawn_at: iso(done.withdrawn_at) });
  } catch (err) {
    console.error('[api.codeBox] snippet withdraw failed:', err.message);
    return res.status(500).json({ status: 'error', message: 'The snippet could not be discarded' });
  }
});

module.exports = router;
module.exports.CODE_MAX = CODE_MAX;
module.exports.SNIPPET_404 = SNIPPET_404;
module.exports.NOT_RUNNABLE = NOT_RUNNABLE;
