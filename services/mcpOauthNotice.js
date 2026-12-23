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
 */
'use strict';

const { cfg } = require('../lib/firmConfig');

const FROM_EMAIL = () => cfg('email_automations') || 'automations@4lsg.com';
const IT_EMAIL = () => cfg('email_it') || 'IT@4lsg.com';

// One line, no control characters: the client's name and id are a stranger's text.
const oneLine = (s, max) => String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, max);

/** The message body, shared by both recipients. Pure. */
function bodyOf(g) {
  return [
    `${oneLine(g.username, 64) || `User ${g.userId}`} connected an AI app to YisraCase.`,
    '',
    `Sends the person back to: ${oneLine(g.redirectUri, 500)}`,
    `App's address:            ${oneLine(g.clientId, 500)}`,
    `App's own name (unverified): ${oneLine(g.clientName, 128) || '(none given)'}`,
    `What it may do: ${g.levels.map((l) => oneLine(l, 16)).join(', ')}`,
    `YisraCase address: ${oneLine(g.host, 255)}`,
    `Connection number: ${g.grantId}`,
    '',
    'If this was not you, or you did not mean to: tell IT now. IT can end the connection, and it stops working at once.',
  ].join('\n');
}

/**
 * Email the person and IT. Fire-and-forget: returns at once, never throws.
 * g: { grantId, userId, username, email, clientId, clientName, redirectUri, levels, host }
 */
function notifyNewGrant(db, g) {
  const emailService = require('./emailService');   // lazy (convention)
  const text = bodyOf(g);
  const who = oneLine(g.username, 64) || `user ${g.userId}`;
  if (g.email) {
    emailService.sendEmail(db, {
      from: FROM_EMAIL(),
      to: g.email,
      subject: 'An AI app was connected to your YisraCase account',
      text,
      sent_by: 0,
      purpose: 'reply',
    }).catch((err) => console.error('[mcpOauth] new-connection email to the user failed:', err && err.message));
  }
  emailService.sendEmail(db, {
    from: FROM_EMAIL(),
    to: IT_EMAIL(),
    subject: `AI app connected: ${who}`,
    text,
    sent_by: 0,
  }).catch((err) => console.error('[mcpOauth] new-connection email to IT failed:', err && err.message));
}

module.exports = { notifyNewGrant, bodyOf };
