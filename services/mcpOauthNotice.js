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

/** The message body, shared by both recipients. Pure. `g.widened`: an existing connection was given more (the developer level), not a new one made. */
function bodyOf(g) {
  return [
    g.widened
      ? `${oneLine(g.username, 64) || `User ${g.userId}`} gave an AI app's connection to YisraCase more access.`
      : `${oneLine(g.username, 64) || `User ${g.userId}`} connected an AI app to YisraCase.`,
    '',
    `Sends the person back to: ${oneLine(g.redirectUri, 500)}`,
    `App's address:            ${oneLine(g.clientId, 500)}`,
    `App's own name (unverified): ${oneLine(g.clientName, 128) || '(none given)'}`,
    `${g.widened ? 'What was added' : 'What it may do'}: ${g.levels.map((l) => (l === 'dev' ? 'dev (developer tools: read-only SQL over the whole database, for 30 days)' : oneLine(l, 16))).join(', ')}`,
    `YisraCase address: ${oneLine(g.host, 255)}`,
    `Connection number: ${g.grantId}`,
    '',
    'If this was not you, or you did not mean to: tell IT now. IT can end the connection, and it stops working at once.',
  ].join('\n');
}

/**
 * Email the person and IT. Fire-and-forget: returns at once, never throws.
 * g: { grantId, userId, username, email, clientId, clientName, redirectUri, levels, host, widened? }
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
      subject: g.widened ? 'An AI app\'s connection to your YisraCase account was given more access' : 'An AI app was connected to your YisraCase account',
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

module.exports = { notifyNewGrant, bodyOf };
