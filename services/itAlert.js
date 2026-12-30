// services/itAlert.js
//
/**
 * An IT alert, sent — the shared body of "push a finding to IT" (MCP OAuth
 * P1d, ref/MCP_OAUTH_DESIGN.md §12 P1d).
 *
 * ONE CALLER TODAY: a connected AI app's `alert_it` tool
 * (services/mcp/actTools.js). The session key's route, POST /api/alert/it
 * (routes/api.alertIt.js), still holds its own copy of these steps and is to
 * adopt this module in a slice of its own (ref/plans.md) — until then a
 * change to how an alert is delivered is made in both places.
 *
 *   send({ db, subject, message, severity, byline? })   → what happened, as data
 *   audit(db, row)                             → the admin_audit_log row (tool it_alert)
 *
 * WHAT IT COPIES FROM THE ROUTE, EXACTLY
 *   WHO IS TOLD   the PLATFORM OPERATOR, for every tenant
 *                 (lib/operatorNotice.js asOperator, kind 'alert'; who that
 *                 is: its noticeOwner(), tenancy R3): every
 *                 setting read below is the operator's, the mail goes through
 *                 the operator's database, and another tenant's alert is
 *                 named in its subject and at the top of its text (mark).
 *   to            the setting email_it (lib/firmConfig cfg) — a SETTING ONLY.
 *                 This module holds no address: with none configured the
 *                 alert fails, it does not fall back to a built-in one.
 *   from          the setting alert_from_email, else email_automations.
 *   the mail      text only (emailService.textToHtml escapes it), subject
 *                 `[YC-ALERT:<SEVERITY>] <subject>`, sent_by 0 — an alert is
 *                 not a person's mail, whoever asked for it.
 *   when closed   purpose 'later' (services/sendGate.js): the email waits for
 *                 the firm to reopen and the answer says so (held).
 *   another tenant's caller is told fixed sentences only — the operator's
 *                 addresses, provider errors and closed hours are the
 *                 operator's; the detail goes to the server log.
 *
 * WHAT IT LEAVES OUT: `critical` and the text message that goes with it. A
 * caller here chooses info or warn; anything else is refused before a send.
 *
 * No budget of its own: the caller counts (the tool: per person, in the
 * database). asOperator adds its own for another tenant's notices.
 */
'use strict';

const SUBJECT_MAX = 200;
const MESSAGE_MAX = 10000;
const SEVERITIES = Object.freeze(['info', 'warn']);

/**
 * Send one alert. Never throws for a delivery failure.
 * → { ok: true,  sent: true }                       the mail relay took it
 *   { ok: true,  sent: false, held: true, until }   waiting for the firm to reopen (`until` only for the operator's own)
 *   { ok: false, sent: false, error, attempted }    not known to have gone out; `error` is safe to show the caller.
 *                                                   `attempted`: the mail relay was handed the message before it failed,
 *                                                   so it MAY have gone (a caller that counts a budget counts it)
 * Throws a TypeError for a subject, message or severity it was never meant to be handed (the caller validates).
 */
async function send({ db, subject, message, severity, byline = null }) {
  if (typeof subject !== 'string' || !subject.trim() || subject.length > SUBJECT_MAX) throw new TypeError('itAlert: subject must be 1–200 characters of text');
  if (typeof message !== 'string' || !message.trim() || message.length > MESSAGE_MAX) throw new TypeError('itAlert: message must be 1–10,000 characters of text');
  if (typeof severity !== 'string' || !SEVERITIES.includes(severity)) throw new TypeError('itAlert: severity must be info or warn');

  const { asOperator, mark } = require('../lib/operatorNotice');   // lazy require (convention)
  // Who it is from, as its first line — the caller's words (a person's name, and through what), never the model's.
  if (byline != null && (typeof byline !== 'string' || !byline.trim() || byline.length > 300 || /[\u0000-\u001F\u007F]/.test(byline))) throw new TypeError('itAlert: byline must be one line of text');
  const body = byline ? `${byline}\n\n${message}` : message;
  let forOther = false;
  let attempted = false;
  try {
    return await asOperator(db, async (opDb, origin) => {
      forOther = !!origin;
      const say = (fixed, detail) => {
        if (!forOther) return detail;
        console.error(`[itAlert] ${fixed}:`, detail);
        return fixed;
      };
      try {
        const { getSetting } = require('./settingsService');   // lazy require (convention)
        const { cfg } = require('../lib/firmConfig');
        const from = String((await getSetting(opDb, 'alert_from_email')) || '').trim() || cfg('email_automations') || '';
        if (!from) throw new Error('no sender configured (alert_from_email / email_automations)');
        const to = String(cfg('email_it') || '').trim();
        if (!to) throw new Error('no IT address configured (email_it)');
        const mail = mark(origin, { subject: `[YC-ALERT:${severity.toUpperCase()}] ${subject.trim()}`, text: body });
        attempted = true;
        const out = await require('./emailService').sendEmail(opDb, { from, to, subject: mail.subject, text: mail.text, sent_by: 0, purpose: 'later' });
        if (out && out.held) return { ok: true, sent: false, held: true, until: forOther ? null : (out.until || null) };
        return { ok: true, sent: true };
      } catch (err) {
        return { ok: false, sent: false, attempted, error: say('email to the operator failed', `email: ${err && err.message}`) };
      }
    }, { kind: 'alert' });
  } catch (err) {
    // The operator could not be reached at all, or another tenant is over its hourly budget: nothing went
    // out, and nothing falls back to the caller's own settings. Fixed sentences; the detail is logged.
    console.error('[itAlert] the operator could not be reached:', err && err.message);
    return { ok: false, sent: false, attempted, error: err && err.code === 'OPERATOR_NOTICE_BUDGET' ? 'too many notices to the operator this hour' : 'the operator could not be reached' };
  }
}

/** The admin_audit_log row of an alert (tool it_alert), in the CALLER's database. Never throws: delivery outranks the trail. */
async function audit(db, { userId = null, username = null, route, method = 'POST', status, errorMessage = null, durationMs = null, ip = null, userAgent = null, details }) {
  try {
    const { auditAdminAction } = require('../lib/auth.superuser');   // lazy require (convention)
    await auditAdminAction(db, { tool: 'it_alert', userId, username, route, method, status, errorMessage, durationMs, ip, userAgent, details });
  } catch (err) {
    console.error('[itAlert] audit write failed:', err && err.message);
  }
}

module.exports = { send, audit, SUBJECT_MAX, MESSAGE_MAX, SEVERITIES };
