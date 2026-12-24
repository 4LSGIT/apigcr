// services/emailCredentialRules.js
//
/**
 * What every writer of an SMTP sender (an email_credentials row) holds to.
 * Shared by the sender editor (routes/api.emailCredentials.js) and
 * services/mailboxLoginService.js, which points a mailbox's sender at
 * YisraCase's own login: a rule added here holds for both.
 */
'use strict';

const emailService = require('./emailService');
const { encrypt } = require('../lib/credentialCrypto');

/** An SMTP sender has all four. */
const SMTP_REQUIRED = Object.freeze(['smtp_host', 'smtp_port', 'smtp_user', 'smtp_pass']);

/**
 * email_credentials.smtp_pass is varchar(255), and the server's SQL mode is not
 * strict: a longer value would be stored CUT, and never decrypt again.
 */
const SMTP_PASS_MAX = 255;

/** Why this SMTP password (plain text) cannot be stored, or null. */
function smtpPassProblem(password) {
  return encrypt(password).length > SMTP_PASS_MAX ? 'The SMTP password is too long to store' : null;
}

/** The first SMTP field the row (as it will be after the write) lacks, or null. */
function missingSmtpField(row) {
  return SMTP_REQUIRED.find((f) => row[f] === undefined || row[f] === null || row[f] === '') || null;
}

/**
 * T1 rules for bulk_ok / events_driver / driver_config on the FINAL state.
 * `id` = the row being saved (null on create). → null, or { status, message }.
 */
async function validateBulkState(db, { id, provider, smtp_host, smtp_user }, st) {
  if (st.events_driver != null && !emailService.VALID_EVENTS_DRIVERS.includes(st.events_driver)) {
    return { status: 400, message: `events_driver must be one of: ${emailService.VALID_EVENTS_DRIVERS.join(', ')} (or empty)` };
  }
  if (provider !== 'smtp' && (st.bulk_ok || st.events_driver != null || st.driver_config != null)) {
    return { status: 400, message: 'bulk_ok, events_driver and driver_config are for SMTP senders only' };
  }
  if (!st.bulk_ok && (st.events_driver != null || st.driver_config != null)) {
    return { status: 400, message: 'An events driver and configuration set are for bulk (marketing) senders only — tick Bulk, or clear them' };
  }
  const cfgProblem = emailService.validateDriverConfig(st.events_driver, st.driver_config);
  if (cfgProblem) return { status: 400, message: cfgProblem };
  if (provider !== 'smtp') return null;

  // §5.2: no other row may share a bulk row's SMTP login — else the hub's
  // budget (mailboxSendService.transportOf groups by host + user) would count
  // newsletters, and a plain sender could leave through the marketing account.
  const selfId = id == null ? 0 : Number(id);
  if (st.bulk_ok) {
    const [[other]] = await db.query(
      `SELECT id FROM email_credentials
        WHERE provider = 'smtp' AND smtp_host = ? AND smtp_user = ? AND id <> ? LIMIT 1`,
      [smtp_host, smtp_user, selfId]
    );
    if (other) {
      return { status: 400, message: `A bulk (marketing) sender cannot share its SMTP login with another sender — email_credentials ${other.id} uses the same host and user` };
    }
    if (id != null) {
      const [[box]] = await db.query('SELECT id, address FROM mailboxes WHERE send_credential_id = ? LIMIT 1', [selfId]);
      if (box) {
        return { status: 400, message: `Mailbox ${box.id} (${box.address}) sends through this sender — re-point it (Admin → Mailboxes) before marking it bulk` };
      }
    }
  } else {
    const [[bulkRow]] = await db.query(
      `SELECT id FROM email_credentials
        WHERE provider = 'smtp' AND bulk_ok = 1 AND smtp_host = ? AND smtp_user = ? AND id <> ? LIMIT 1`,
      [smtp_host, smtp_user, selfId]
    );
    if (bulkRow) {
      return { status: 400, message: `That SMTP login belongs to a bulk (marketing) sender — email_credentials ${bulkRow.id}` };
    }
  }
  return null;
}

module.exports = { SMTP_REQUIRED, SMTP_PASS_MAX, missingSmtpField, smtpPassProblem, validateBulkState };
