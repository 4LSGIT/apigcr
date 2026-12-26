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
 * GET /code-box/frame — the sealed frame's document (lib/codeBoxFrame.js):
 * fixed bytes, no user data, no login, served with the policy that locks it.
 */

const express = require('express');
const router = express.Router();
const requireAuth = require('../lib/auth.requireAuth');
const { markViewAsControl } = require('../lib/auth.impersonation');
const { auditAdminAction } = require('../lib/auth.superuser');
const codeBoxFrame = require('../lib/codeBoxFrame');
const { RUN_LIFETIME_MIN } = require('../lib/codeRunGate');
const { getClientIp } = require('../lib/rateLimiter');

const TOOL = 'code_box';      // admin_audit_log tag
const CODE_MAX = 65536;       // characters; public/js/ycCodeBox.js CODE_MAX
const SEALED_REFUSED = 'Sealed runs are not open to your account.';

router.get(codeBoxFrame.FRAME_PATH, codeBoxFrame.serve);

router.post('/api/code-box/runs', markViewAsControl, requireAuth({ audience: 'staff' }), async (req, res) => {
  const code = req.body && req.body.code;
  if (typeof code !== 'string' || !code.trim()) {
    return res.status(400).json({ status: 'error', message: 'code must be a non-empty string' });
  }
  if (code.length > CODE_MAX) {
    return res.status(400).json({ status: 'error', message: `code is longer than ${CODE_MAX} characters` });
  }
  // typeof first: a JSON body can make `mode` an array, and ['sealed'] is not the word.
  const mode = req.body.mode;
  if (mode !== undefined && mode !== 'page' && mode !== 'sealed') {
    return res.status(400).json({ status: 'error', message: "mode must be 'page' or 'sealed'" });
  }
  const sealed = mode === 'sealed';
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
        ...(actor ? { target_user_id: req.auth.userId, target_username: req.auth.username } : {}),
      },
    });
    return res.json({
      status: 'success', run_id: result.insertId,
      ...(sealed ? { mode: 'sealed', lifetime_s: RUN_LIFETIME_MIN * 60 } : {}),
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

module.exports = router;
module.exports.CODE_MAX = CODE_MAX;
