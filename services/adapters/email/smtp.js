// services/adapters/email/smtp.js
//
// SMTP adapter for emailService. Uses nodemailer; auth comes from the
// emailRow.smtp_* columns (NOT from the credentials table — `credential`
// param will be null for SMTP rows in this slice).
//
// Attachment URLs are merged into nodemailer's `attachments` array using
// the `path` field. The adapter fetches each one itself before the send
// (lib/attachmentFetch.js: a private or internal address is refused, 25 MB in
// all, 60 s each) and hands nodemailer the bytes; the transport sets
// disableUrlAccess, so nodemailer fetches nothing. So: `httpHeaders` on an
// entry are not sent with the fetch, an entry with both `raw` and an address
// is fetched, and a part given as an address that is not an attachment (text,
// html, a calendar event, `raw`) fails the send.
//
// Behavior preserved from the pre-refactor monolith:
//   - No transporter pooling/caching — new transporter per call.
//   - `from_name`, when set on the emailRow, builds From as
//     `"<from_name>" <from>`; only a row WITHOUT from_name sends the bare
//     address. The comms hub relies on this: mailboxSendService passes
//     from_name=null for a box sending through a shared credential
//     precisely to get the bare address.
//   - On send failure, log a FAILED-<ts> row to email_log BEFORE rethrowing.
//
// Hub-only options (mailbox S3, emailService HUB-ONLY OPTIONS): cc, bcc,
// inReplyTo, references, messageId reach nodemailer's mailOptions ONLY when
// present — a call without them builds exactly the mailOptions it built
// before (tests/mailboxS3.adapters.test.js pins the key set). email_log is
// untouched: still one 'outbound-smtp' row keyed by info.messageId (= the
// caller's messageId when it passed one), to_email = `to` only.
//
// Bulk-send options (YisraMail T1, emailService MARKETING-ONLY OPTIONS — sent
// by the campaign marketing path, C2, and by an operational campaign confirmed
// over the cap, C1/D16, which passes tags only): headers (already held to the
// List-Unsubscribe / List-Unsubscribe-Post / List-Id allowlist by
// emailService), replyTo, tags, and the row's `driver`
// (services/adapters/email/drivers/). They reach mailOptions ONLY when
// present, exactly like the hub's: `headers` = the caller's allowlisted ones
// then the driver's headersFor({emailRow, tags}) — the driver may add only
// the names in its own driver.HEADERS (anything else throws before the
// send); `replyTo` as given. The returned info gains providerMessageId =
// driver.messageIdFromResponse(info.response), null without a driver or when
// the reply does not parse. delivery_info.response carries the raw reply line.
// logBody:false (C2's marketing send only — emailService refuses it without a
// List-Unsubscribe header) writes the success row's body as LOG_BODY_OMITTED:
// the campaign's send_snapshot is the copy, so a 5k send adds rows, not
// megabytes. The FAILED row's body is the error text either way.
//
// email_log.delivery_info — WHAT A ROW DOES AND DOESN'T PROVE:
//   The row is written as soon as transporter.sendMail RESOLVES. That means
//   the relay returned 250 on the handoff and nothing more — it is NOT
//   evidence of delivery — the message can still be spam-foldered, deferred,
//   or bounced after the fact, and none of that comes back through this call.
//   (A 2026-09-14 smoke test looked like message loss and was not: three of
//   seven went to SPAM because the sending domain publishes no DKIM key for
//   the selector it signs with. See the migration below for the full writeup.)
//   So every row now carries delivery_info: info.response (which holds the
//   relay's queue id), plus accepted / rejected / envelope. `rejected` is the
//   one that hides — nodemailer RESOLVES when at least one recipient is
//   accepted, so a partially-rejected send looks like a clean success to
//   every caller. Recording it does not change that contract; callers still
//   see a resolved promise. It just stops the evidence being thrown away.
//   See ref/migrations/2026-09-15_email_log_delivery_info.sql.
//
// Local files: the transport sets disableFileAccess (see sendEmail) — an
// attachment `path` must be a URL; a local path fails the send (EFILEACCESS).
// With disableUrlAccess beside it, a text / html / calendar part given as an
// address fails the send too (EURLACCESS); no caller passes one.
//
// Encryption-at-rest:
//   - emailRow.smtp_pass is ENCv1: ciphertext (lib/credentialCrypto).
//     The adapter decrypts inside the existing try/catch block, so any
//     decrypt failure (corrupt ciphertext, wrong key) or "not encrypted"
//     defensive throw is logged to email_log as a FAILED row, then
//     rethrown to the caller. There is NO plaintext fallback — a row
//     whose smtp_pass is not ENCv1:-prefixed will hard-fail; run
//     scripts/encrypt-smtp-passwords.js to migrate any legacy plaintext.

const nodemailer = require('nodemailer');

/**
 * Time limits, read at call time (tests shrink them). nodemailer's own are 2 min
 * to connect and 10 min of silence, so a dead server held every send for 2 min.
 *   connection — all of connecting: DNS, every address tried, TLS, the greeting.
 *   greeting   — the wait for the server's first line, inside the above.
 *   socket     — silence once connected. Kept long on purpose: the server may be
 *                slow to answer after it has the message, and giving up there
 *                leaves a send that may have gone out (ETIMEDOUT = ambiguous,
 *                campaignService.isAmbiguousSendError).
 */
const limits = {
  connectionTimeoutMs: 20_000,
  greetingTimeoutMs: 15_000,
  socketTimeoutMs: 120_000,
};

/** email_log.body of a marketing send (logBody:false) — the body is not stored. */
const LOG_BODY_OMITTED = '[marketing send: body not stored; campaigns.send_snapshot holds the copy]';
const { decrypt, isEncrypted } = require('../../../lib/credentialCrypto');
const { reportLogWriteFailure } = require('../../../lib/logWriteAlert');
const { scrub } = require('../../../lib/accountMailScrub');
const { materializeUrlAttachments } = require('../../../lib/attachmentFetch');

/** Raw bytes of all attachments fetched by address for one message. */
const ATTACHMENT_URL_MAX_BYTES = 25 * 1024 * 1024;

function urlToNodemailerAttachment(item) {
  if (typeof item === 'string' && item) {
    return {
      filename: item.split('/').pop().split('?')[0] || 'attachment',
      path: item,
    };
  }
  if (item?.url) {
    return {
      filename: item.name || item.url.split('/').pop().split('?')[0] || 'attachment',
      path: item.url,
    };
  }
  return null;
}

function buildAttachments(attachments, attachmentUrls) {
  const out = Array.isArray(attachments) ? [...attachments] : [];
  if (attachmentUrls) {
    const items = Array.isArray(attachmentUrls) ? attachmentUrls : [attachmentUrls];
    for (const item of items) {
      const a = urlToNodemailerAttachment(item);
      if (a) out.push(a);
    }
  }
  return out;
}

// sentBy (Follow-ups F1b): users.user | 0 | null, from emailService.
function logEmail(db, messageId, from, to, subject, body, deliveryInfo = null, sentBy = null) {
  db.query(
    `INSERT INTO email_log (source, message_id, from_email, to_email, subject, body, delivery_info, sent_by, processed_at)
     VALUES ('outbound-smtp', ?, ?, ?, ?, ?, ?, ?, NOW())`,
    [messageId, from, to, scrub(subject), scrub(body), deliveryInfo, sentBy ?? null]   // no reset link is kept (lib/accountMailScrub.js)
  ).catch(e => {
    console.error('Failed to log email:', e);
    reportLogWriteFailure(db, 'email_log', e, 'smtp adapter logEmail');   // F1b review: a missing column alerts once a day
  });
}

// What nodemailer hands back on a RESOLVED send. `response` is the relay's
// reply line, which carries its queue id — the only handle that follows the
// message past our process. `rejected` is recorded because a non-empty one
// still resolves (see the header note).
function describeSend(info) {
  return JSON.stringify({
    response: info?.response ?? null,
    accepted: info?.accepted ?? [],
    rejected: info?.rejected ?? [],
    ...(info?.pending?.length ? { pending: info.pending } : {}),
    envelope: info?.envelope ?? null,
  });
}

// An SMTP refusal puts the server's own words on .response / .responseCode and
// the verb that drew them on .command. err.message alone loses all three, and
// they are what distinguishes a throttle from a bad mailbox from bad auth.
function describeError(err) {
  return JSON.stringify({
    error:        err?.message ?? String(err),
    code:         err?.code ?? null,
    responseCode: err?.responseCode ?? null,
    response:     err?.response ?? null,
    command:      err?.command ?? null,
  });
}

/**
 * The caller's (allowlisted) headers, then the driver's. A driver header name
 * outside driver.HEADERS, or a value with CR/LF/NUL, is a programming error:
 * throw before anything is sent.
 */
function mergeHeaders(headers, driver, emailRow, tags) {
  const out = { ...(headers || {}) };
  if (driver) {
    const own = driver.HEADERS || [];
    for (const [name, value] of Object.entries(driver.headersFor({ emailRow, tags }) || {})) {
      if (!own.includes(name)) throw new Error(`smtp adapter: driver ${driver.name} may not set header "${name}"`);
      if (typeof value !== 'string' || /[\r\n\0]/.test(value)) {
        throw new Error(`smtp adapter: driver ${driver.name} header ${name} has an invalid value`);
      }
      out[name] = value;
    }
  }
  return out;
}

async function sendEmail(db, {
  from, fromName, to, subject, text, html,
  attachments, attachmentUrls,
  // attachmentNames, credential, emailRow.credential_id: ignored for SMTP
  emailRow,
  sentBy = null,   // F1b: written on the email_log row
  // hub-only (S3) — see the header
  cc, bcc, inReplyTo, references, messageId,
  // bulk sends (T1; logBody C2) — see the header
  headers, replyTo, tags, driver, logBody,
}) {
  const mergedAttachments = buildAttachments(attachments, attachmentUrls);
  const allHeaders = mergeHeaders(headers, driver, emailRow, tags);

  const mailOptions = {
    from: fromName ? `"${fromName.replace(/"/g, '\\"')}" <${from}>` : from,
    to,
    subject,
    text,
    html,
    ...(mergedAttachments.length && { attachments: mergedAttachments }),
    ...(cc && { cc }),
    ...(bcc && { bcc }),
    ...(inReplyTo && { inReplyTo }),
    ...(references && { references }),
    ...(messageId && { messageId }),
    ...(Object.keys(allHeaders).length && { headers: allHeaders }),
    ...(replyTo && { replyTo }),
  };

  let info;
  try {
    // Decrypt smtp_pass at the adapter boundary. No plaintext fallback —
    // a row that isn't ENCv1: prefixed is treated as a hard error so the
    // operator runs the migration script. Both this throw and any throw
    // from decrypt() (e.g. auth-tag failure) land in the catch below,
    // producing an email_log FAILED row and propagating the error.
    if (!isEncrypted(emailRow.smtp_pass)) {
      throw new Error(
        `SMTP adapter: emailRow id=${emailRow.id} smtp_pass is not encrypted. ` +
        `Run scripts/encrypt-smtp-passwords.js.`
      );
    }
    const smtpPassPlain = decrypt(emailRow.smtp_pass);

    const transporter = nodemailer.createTransport({
      host:   emailRow.smtp_host,
      port:   emailRow.smtp_port,
      secure: !!emailRow.smtp_secure,
      auth: {
        user: emailRow.smtp_user,
        pass: smtpPassPlain,
      },
      connectionTimeout: limits.connectionTimeoutMs,
      greetingTimeout:   limits.greetingTimeoutMs,
      socketTimeout:     limits.socketTimeoutMs,
      // NEVER read a local file (YisraMail C2 security fix): nodemailer reads
      // any attachment `path` that is not a URL from disk, so a caller-chosen
      // '/proc/self/environ' would mail the server's secrets. Set on the
      // TRANSPORT, which nodemailer forces onto every message (a message
      // cannot switch it back off). Inline {content} still works. No caller
      // passes a local path (swept 2026-11-04).
      // tests/emailService.marketingOptions.test.js.
      disableFileAccess: true,
      // NEVER fetch an address either: the attachments named by address are
      // fetched just below, by lib/attachmentFetch.js, and reach nodemailer
      // as bytes.
      disableUrlAccess: true,
    });

    await materializeUrlAttachments(mergedAttachments, ATTACHMENT_URL_MAX_BYTES);
    info = await transporter.sendMail(mailOptions);
  } catch (err) {
    logEmail(db, `FAILED-${Date.now()}`, from, to, subject, `SEND FAILED: ${err.message}`,
             describeError(err), sentBy);
    throw err;
  }

  // Resolved-but-rejected is invisible to the caller by nodemailer's contract,
  // so say it out loud here as well as persisting it.
  if (info?.rejected?.length) {
    console.warn(
      `[smtp] send RESOLVED with ${info.rejected.length} rejected recipient(s): ` +
      `${info.rejected.join(', ')} | from=${from} subject=${subject}`
    );
  }
  logEmail(db, info.messageId || `SENT-${Date.now()}`, from, to, subject,
           logBody === false ? LOG_BODY_OMITTED : text, describeSend(info), sentBy);
  info.providerMessageId = driver ? driver.messageIdFromResponse(info.response) : null;
  return info;
}

module.exports = {
  capabilities: {
    html: true,
    attachments_inline: true,  // nodemailer's {filename, content, ...}
    attachments_url: true,     // fetched here before the send (lib/attachmentFetch.js)
    // T1 (emailService MARKETING-ONLY OPTIONS):
    bulk: true,                // may send from a bulk_ok row (campaign bulk sends)
    headers: true,             // mailOptions.headers / replyTo + a driver's headers
    tags: true,                // forwarded to the row's driver (no driver → unused)
    log_without_body: true,    // honours logBody:false (C2 marketing — the body is not logged)
    batch: false,              // one recipient list per call
    events: false,             // events come from the DRIVER, not the transport
  },
  sendEmail,
  LOG_BODY_OMITTED,
  limits,
};