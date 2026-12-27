// routes/internal/email.js
//
/**
 * Internal Email Route
 * POST /internal/email/send
 *
 * Thin HTTP wrapper around emailService.
 * Protected by jwtOrApiKey — internal use only. Despite the path this is also
 * a live STAFF send path (public/communicate.html, public/sendingform*.html).
 *
 * OPT-OUT (ruling 2026-10-27, services/optoutService.js): an API-key caller is
 * automation and is REFUSED (422 code 'opted_out') when any address in `to` is
 * opted out; a staff-JWT caller is WARNED — 409 code 'opted_out' until the
 * body carries acknowledge_optout:true (public/js/optoutAck.js turns that into
 * a confirm). Checked before anything is sent. This mail is operational and an
 * email opt-out is marketing-only (YisraMail D18), so the gate never refuses
 * today; it stays for C7's promotional sends.
 *
 * SEND GRANT (E1b): a staff-JWT caller sending from an address that belongs to
 * a mailbox needs Send on it — their own grant, Everyone's, or superuser; the
 * attorney read bypass does not send (mailboxService.staffEmailSendGate, the
 * twin of what /internal/sms/send asks about a line). 403 otherwise, before the
 * opt-out question. A sender no mailbox has is open to every staff login. An
 * API-key caller is not asked (D6). `from` is text: anything else is a 400.
 *
 * Body:
 *   from         string  - must match a row in email_credentials
 *   to           string  - recipient address
 *   subject      string
 *   text         string  - plain text body (required even with html)
 *   html         string  - optional HTML body
 *   attachments      array   - optional nodemailer attachments (smtp only)
 *   attachment_urls  array   - optional [{ url, name }] for Pabbly/Gmail
 *                             also accepts a single { url, name } object
 *                             or legacy comma-separated URL string
 *   signature        boolean - optional, default false. Append the sender's
 *                             stored signature (email_credentials
 *                             .signature_html/_text). No-op when the sender
 *                             has no signature configured.
 */

const express = require("express");
const router = express.Router();
const jwtOrApiKey = require("../../lib/auth.jwtOrApiKey");
const emailService = require("../../services/emailService");
const { sentByOf } = require("../../lib/sentBy");   // F1b: who sent it (rc_messages_log / email_log.sent_by)
const { optoutGate, overrideLine } = require("../../services/optoutService");
const { confirmClosed } = require('../../services/sendGate');
const { staffEmailSendGate } = require("../../services/mailboxService");

router.post("/internal/email/send", jwtOrApiKey, confirmClosed, async (req, res) => {
  const { to, subject, text, html, attachments, attachment_urls, signature } = req.body;
  let { from } = req.body;

  if (!from || !to || !subject || !text) {
    return res.status(400).json({
      status: "error",
      message: "Missing required fields: from, to, subject, text"
    });
  }
  // TEXT before SQL (CLAUDE.md): [0] would match nearly every sender.
  if (typeof from !== "string" || !from.trim()) {
    return res.status(400).json({ status: "error", message: "from must be an email address" });
  }

  try {
    if (req.auth && req.auth.type === "jwt") {
      const gate = await staffEmailSendGate(req.db, req.auth.userId, from);
      if (gate.ok) from = gate.sender.email;
      else if (!gate.unknown) return res.status(gate.status).json({ status: "error", message: gate.message });
      // unknown: emailService says so below, as it does to every caller
    }
    const opt = await optoutGate(req.db, {
      channel: "email", dest: to, acknowledged: req.body.acknowledge_optout,
      automation: !(req.auth && req.auth.type === "jwt"),
    });
    if (opt.refusal) return res.status(opt.refusal.status).json(opt.refusal.body);
    if (opt.overridden.length) console.log(`[internal/email] user ${req.auth.userId} acknowledged opt-out for ${overrideLine(opt.overridden)}`);
    const result = await emailService.sendEmail(req.db, {
      from, to, subject, text, html, attachments, attachment_urls,
      signature: signature === true,
      sent_by: sentByOf(req),
    });
    res.json({ status: "success", messageId: result.messageId, ...(result.signature_blocked && { signature_blocked: true }) });
  } catch (err) {
    console.error("Internal email error:", err);
    res.status(500).json({ status: "error", message: err.message });
  }
});

module.exports = router;