// services/emailCredentialRules.js
//
/**
 * What every writer of an SMTP sender (an email_credentials row) holds to.
 * Shared by the sender editor (routes/api.emailCredentials.js) and
 * services/mailboxLoginService.js, which points a mailbox's sender at
 * YisraCase's own login and makes the sender of a mailbox it creates or adds: a rule
 * added here holds for both. insertSender is the one INSERT of a sender.
 */
'use strict';

const emailService = require('./emailService');
const { encrypt } = require('../lib/credentialCrypto');
const { coerceSignature } = require('../lib/signatureValidation');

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
        return { status: 400, message: `Mailbox ${box.id} (${box.address}) sends through this sender — re-point it (Admin → Channels) before marking it bulk` };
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

/**
 * Coerce a single input value into its DB-shaped form. Returns null for
 * "blank" credential_id input (undefined/null/empty string).
 *
 * Note: smtp_pass is NOT coerced here. An INSERT encrypts it in buildDataRow;
 * the sender editor's PUT encrypts it in its own loop, where an empty string
 * means "leave unchanged".
 */
function coerceField(field, value) {
  if (field === 'smtp_port')     return Number(value);
  if (field === 'smtp_secure')   return value ? 1 : 0;
  if (field === 'credential_id') {
    if (value === undefined || value === null || value === '') return null;
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : null;
  }
  if (field === 'signature_html' || field === 'signature_text') {
    return coerceSignature(value);
  }
  // owner_user: which user may edit this sender's signature via Settings
  // (self-service). NULL = admin-only (automated/shared boxes).
  if (field === 'owner_user') {
    if (value === undefined || value === null || value === '') return null;
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : null;
  }
  // T1. bulk_ok: only an explicit true / 1 / '1' sets it.
  if (field === 'bulk_ok') return (value === true || value === 1 || value === '1') ? 1 : 0;
  if (field === 'events_driver') {
    if (value === undefined || value === null || value === '') return null;
    return String(value);
  }
  // driver_config: JSON text for the column (mysql2's `SET ?` would expand an
  // object into `key = value` pairs). A string is taken as JSON text as is.
  if (field === 'driver_config') {
    if (value === undefined || value === null || value === '') return null;
    return typeof value === 'string' ? value : JSON.stringify(value);
  }
  return value;
}

/**
 * Build the data row for INSERT from a (validated) body. Forces
 * credential_id to null when provider is not gmail. Defaults missing SMTP
 * fields to empty/zero for non-smtp providers, since the schema is NOT NULL.
 *
 * For provider=smtp, body.smtp_pass is encrypted here before insertion —
 * it has already been validated as a non-empty string by the caller.
 *
 * The caller has already validated REQUIRED fields per provider.
 */
function buildDataRow(body) {
  const data = {
    email:     body.email,
    provider:  body.provider,
    from_name: body.from_name,
  };

  // SMTP block — required only for smtp provider. Default to empty/zero
  // for other providers (schema is NOT NULL).
  if (body.provider === 'smtp') {
    data.smtp_host   = body.smtp_host;
    data.smtp_port   = Number(body.smtp_port);
    data.smtp_user   = body.smtp_user;
    // Caller has validated smtp_pass is a non-empty string, in plain text. It is
    // encrypted here; the SMTP adapter decrypts at send time.
    data.smtp_pass   = encrypt(body.smtp_pass);
    data.smtp_secure = body.smtp_secure !== undefined ? (body.smtp_secure ? 1 : 0) : 1;
  } else {
    data.smtp_host   = body.smtp_host   ?? '';
    data.smtp_port   = body.smtp_port   != null ? Number(body.smtp_port) : 0;
    data.smtp_user   = body.smtp_user   ?? '';
    // Don't encrypt an empty string — the schema default for non-smtp.
    data.smtp_pass   = body.smtp_pass   ?? '';
    data.smtp_secure = body.smtp_secure !== undefined ? (body.smtp_secure ? 1 : 0) : 0;
  }

  // credential_id — only meaningful for gmail
  if (body.provider === 'gmail') {
    data.credential_id = coerceField('credential_id', body.credential_id);
  } else {
    data.credential_id = null;
  }

  // Signature — provider-independent. Absent from the body → NULL (no
  // signature), which is the correct default for automated senders.
  data.signature_html = coerceField('signature_html', body.signature_html);
  data.signature_text = coerceField('signature_text', body.signature_text);
  data.owner_user     = coerceField('owner_user', body.owner_user);

  // T1 — SMTP rows only (validateBulkState has refused them on any other).
  const smtp = body.provider === 'smtp';
  data.bulk_ok       = smtp ? coerceField('bulk_ok', body.bulk_ok) : 0;
  data.events_driver = smtp ? coerceField('events_driver', body.events_driver) : null;
  data.driver_config = smtp ? coerceField('driver_config', body.driver_config) : null;

  return data;
}

/** Insert a sender from a (validated) body, on `db` or the caller's transaction. → {id, data: the row as stored} */
async function insertSender(db, body) {
  const data = buildDataRow(body);
  const [result] = await db.query(`INSERT INTO email_credentials SET ?`, [data]);
  return { id: result.insertId, data };
}

module.exports = {
  SMTP_REQUIRED, SMTP_PASS_MAX, missingSmtpField, smtpPassProblem, validateBulkState, coerceField, insertSender,
};
