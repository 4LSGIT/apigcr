// services/mcpOauthNotice.js
//
/**
 * MCP OAuth connector — the email that follows a new connection
 * (ref/MCP_OAUTH_DESIGN.md §7.2: "a new grant emails the user and IT").
 *
 * It is the defence against consent phishing that still works after the
 * click: a person who approved something they did not mean to — or did not
 * approve anything — is told what was connected, to where, and how to end it.
 *
 * Sent AFTER the grant has committed, never inside its transaction, and never
 * awaited by the request: a mail failure must not undo or delay a connection
 * the person was already sent back to. Failures are logged, not thrown.
 *
 * Plain text only, and nothing secret: no code, no token, no request id.
 *
 * WHOSE MAILBOX. The sender and the IT address are the TENANT's own settings
 * (email_automations, email_it); the literals below are 4LSG's and answer the
 * implicit tenant only (lib/tenantDefaults.js). A tenant that has not named a
 * sender gets no mail, one that has not named an IT address no IT copy — and
 * in either case the same text is written to that tenant's OWN alert list
 * (system_alerts through the handle given), so the connection is still
 * reported to whoever that firm named. Never another firm's mailbox.
 */
'use strict';

const { cfg } = require('../lib/firmConfig');
const { implicitOnly } = require('../lib/tenantDefaults');

const FROM_EMAIL = () => cfg('email_automations') || implicitOnly('automations@4lsg.com', 'email_automations');
const IT_EMAIL = () => cfg('email_it') || implicitOnly('IT@4lsg.com', 'email_it');

// One line, no control characters: the client's name and id are a stranger's text.
const oneLine = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);

// Everything the developer level opens, named in the mail about a tick (the tools: services/mcp/grantTools.js).
const DEV_OPENS = 'dev (developer tools, for 30 days: read-only SQL over the whole database, the sensitive tables included — audit logs, AI call records, everyone\'s Casey chats; '
  + 'reading the settings; and scratch notes in any namespace — read, write and delete)';
const WRITE_OPENS = 'write (it may change records inside YisraCase without asking each time: no sending, no deleting, no settings)';

/** The message body, shared by both recipients. Pure. `g.widened`: an existing connection was given more (the developer level), not a new one made. */
function bodyOf(g) {
  return [
    g.widened
      ? `${oneLine(g.username, 64) || `User ${g.userId}`} gave an AI app's connection to YisraCase more access.`
      : `${oneLine(g.username, 64) || `User ${g.userId}`} connected an AI app to YisraCase.`,
    // A connection that acts as an AI user (ref/MCP_OAUTH_DESIGN.md §14.11): said in a line of its own.
    ...(g.actsAs ? [`It acts as the AI user "${oneLine(g.actsAs.name, 64) || '(no name)'}" (user ${Number(g.actsAs.id)}), not as the person who connected it: what it does is recorded under that AI user's name.`] : []),
    '',
    `Sends the person back to: ${oneLine(g.redirectUri, 500)}`,
    `App's address:            ${oneLine(g.clientId, 500)}`,
    `App's own name (unverified): ${oneLine(g.clientName, 128) || '(none given)'}`,
    `${g.widened ? 'What was added' : 'What it may do'}: ${g.levels.map((l) => (l === 'dev' ? DEV_OPENS : l === 'write' ? WRITE_OPENS : oneLine(l, 16))).join(', ')}`,
    `YisraCase address: ${oneLine(g.host, 255)}`,
    `Connection number: ${g.grantId}`,
    '',
    'If this was not you, or you did not mean to: tell IT now. IT can end the connection, and it stops working at once.',
  ].join('\n');
}

/**
 * Email the person and IT. Fire-and-forget: returns at once, never throws.
 * g: { grantId, userId, username, email, clientId, clientName, redirectUri, levels, host, widened?, actsAs? }
 * actsAs: { id, name } — the AI user the connection acts as; userId / username / email are then its APPROVER's.
 * widened: true — the same mail for a level ADDED to a connection that exists
 * (§5: a widening is told like a new connection); `levels` is what was added.
 */
function notifyNewGrant(db, g) {
  const emailService = require('./emailService');   // lazy (convention)
  const text = bodyOf(g);
  const who = oneLine(g.username, 64) || `user ${g.userId}`;
  const from = FROM_EMAIL();
  const it = IT_EMAIL();
  if (!from || !it) {
    // This tenant has no sender or no IT address: its own alert list carries the notice.
    const missing = [!from && 'email_automations', !it && 'email_it'].filter(Boolean);
    require('../lib/alerting').alert(db, {   // lazy (convention); never throws
      source: 'mcp_oauth',
      kind: 'new_connection_notice_not_mailed',
      severity: 'warning',
      group_key: 'mcp_oauth_new_connection',
      dedup_key: `mcp_oauth_new_connection:${g.grantId}${g.widened ? ':widened' : ''}`,
      title: `${g.widened ? 'AI app given more access' : 'AI app connected'}: ${who} — ${from ? 'IT was not emailed' : 'nobody was emailed'} (${missing.join(', ')} not set)`,
      message: text,
      context: { grantId: g.grantId, userId: g.userId, missing },
    });
  }
  if (from && g.email) {
    emailService.sendEmail(db, {
      from,
      to: g.email,
      subject: g.widened ? 'An AI app\'s connection to your YisraCase account was given more access'
        : g.actsAs ? 'You connected an AI app to YisraCase as an AI user' : 'An AI app was connected to your YisraCase account',
      text,
      sent_by: 0,
      purpose: 'reply',
    }).catch((err) => console.error('[mcpOauth] new-connection email to the user failed:', err && err.message));
  }
  if (from && it) emailService.sendEmail(db, {
    from,
    to: it,
    subject: `${g.widened ? 'AI app given more access' : 'AI app connected'}: ${who}`,
    text,
    sent_by: 0,
  }).catch((err) => console.error('[mcpOauth] new-connection email to IT failed:', err && err.message));
}

/** The week-before warning's body. Pure. `w`: a row of services/mcpOauthTokens.devExpiring. */
function devExpiryBodyOf(w) {
  const days = Math.floor(Number(w.hoursLeft) / 24);
  const left = days >= 2 ? `in ${days} days` : days === 1 ? 'in 1 day' : 'in less than a day';
  return [
    `The developer tools on one of your AI app connections to YisraCase end ${left}: ${oneLine(w.endsUtc, 16)} UTC.`,
    '',
    `Sends the person back to: ${oneLine(w.redirectUri, 500)}`,
    `App's address:            ${oneLine(w.clientId, 500)}`,
    `App's own name (unverified): ${oneLine(w.clientName, 128) || '(none given)'}`,
    `YisraCase address: ${oneLine(w.host, 255)}`,
    `Connection number: ${w.grantId}`,
    '',
    'To keep them: open YisraCase, go to AI connections, and choose "Renew for 30 days" on that connection. You will be asked for your password. Nothing has to be connected again.',
    'If you do nothing, only the developer tools stop on that date. The connection and its other tools go on working.',
  ].join('\n');
}

/**
 * Email the holder that the developer level on a connection ends within a
 * week (§5; the daily job, services/mcpOauthSweep.js warnDevExpiry). To the
 * person's staff address only — it tells them what they already agreed to.
 * AWAITED, unlike the new-connection mail: the caller keeps its mark only for
 * a mail that was handed over.
 * → true (handed to the mail service, or held by it for the firm's opening
 *   hours) | false (this tenant names no sender, or the person has no
 *   address: nothing was sent). A send that fails THROWS.
 */
async function sendDevExpiryWarning(db, w) {
  const from = FROM_EMAIL();
  if (!from || !w.email) return false;
  await require('./emailService').sendEmail(db, {   // lazy (convention)
    from,
    to: w.email,
    subject: 'The developer tools on your AI app connection end soon',
    text: devExpiryBodyOf(w),
    sent_by: 0,
  });
  return true;
}

module.exports = { notifyNewGrant, bodyOf, sendDevExpiryWarning, devExpiryBodyOf };
