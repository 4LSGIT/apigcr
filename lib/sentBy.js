// lib/sentBy.js
//
/**
 * Who sent an outgoing text or email — the value of rc_messages_log.sent_by
 * and email_log.sent_by (Follow-ups F1b, Fred's ruling 2026-12-09):
 *
 *   a users.user (1…127)  a signed-in staff member typed and sent it
 *   0                      an automation (users.user 0 = "Automations"), or an
 *                          API-key caller — a key is never a person typing,
 *                          and optoutGate already treats one as automation
 *   NULL                   written before F1b, or a send path that states
 *                          nothing (the legacy /ringcentral shims, deleted 2026-12-24). NULL is
 *                          never read as staff or as automation.
 *
 * phoneService.sendSms / sendMms and emailService.sendEmail / sendEmailDirect
 * take it as an option and write it; a caller that passes nothing writes NULL
 * (no default inside a service). Every caller's value is pinned in
 * tests/followupsF1bSentByCallers.test.js, which also fails on a new call
 * site that is not in its table.
 */
'use strict';

const AUTOMATION = 0;

/** users.user is a signed tinyint: 0 = Automations, staff ids 1…127. */
function isUserId(n) {
  return Number.isInteger(n) && n >= 0 && n <= 127;
}

/**
 * The value an interactive route passes: a staff JWT → the person at the
 * keyboard (under live View-as, the ACTOR, req.auth.impersonator — the column
 * says who typed it); an API key → 0; anything else → null.
 */
function sentByOf(req) {
  return sentByOfAuth(req && req.auth);
}

/** sentByOf for a caller holding req.auth itself (campaignService.testSendMarketing). */
function sentByOfAuth(a) {
  if (!a) return null;
  if (a.type === 'api_key') return AUTOMATION;
  if (a.type !== 'jwt') return null;
  const who = a.impersonator || a;
  const n = Number(who.userId);
  return who.userId != null && who.userId !== '' && isUserId(n) && n >= 1 ? n : null;
}

/**
 * A service's check of the option it was handed → the value to store. Absent
 * (undefined / null) → null. Anything else that is not a users.user is a
 * programming error and throws BEFORE anything is sent: relaxed SQL mode would
 * otherwise clamp 300 to 127 or store 'x' as 0 — someone else's id, or a
 * false "automation".
 */
function checkSentBy(v, where) {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number' || !isUserId(v)) {
    throw new TypeError(`${where}: sentBy must be a users.user (0-127) or absent, got ${typeof v === 'string' ? JSON.stringify(v.slice(0, 20)) : String(v)}`);
  }
  return v;
}

module.exports = { AUTOMATION, sentByOf, sentByOfAuth, checkSentBy };
