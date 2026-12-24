// services/mailProvider/providerCommon.js
//
/**
 * What every mail-provider driver shares: the credential setting and the
 * typed error. Stateless.
 *
 * The provider's admin API credential is ONE setting,
 * app_settings.mail_provider_credential_id (a Connections credential). There
 * is no fallback id: unset = refused, before any request.
 *
 * providerError carries `code`, `httpStatus` (the PROVIDER's status, never
 * named `status` — a route would answer with it) and `ambiguous` = the call
 * may have CHANGED something although it failed (a write that timed out, lost
 * its connection or got a 5xx; never a read). It never carries a request body or a password.
 */
'use strict';

const SETTING = 'mail_provider_credential_id';

function providerError(code, message, { httpStatus = null, ambiguous = false } = {}) {
  const err = new Error(message);
  err.code = code;
  err.provider = true;
  err.httpStatus = httpStatus;
  err.ambiguous = ambiguous;
  return err;
}

/** The Connections credential id the provider's API is called with, or a typed refusal. */
async function credentialId(db) {
  const [[row]] = await db.query(
    "SELECT `value` FROM app_settings WHERE `key` = 'mail_provider_credential_id' LIMIT 1"
  );
  const v = row && row.value != null ? String(row.value).trim() : '';
  if (v !== '') return v;
  throw providerError('PROVIDER_CREDENTIAL_MISSING',
    `mail provider credential not configured — set app_settings ${SETTING} (YisraCase Config → System → Integrations)`);
}

module.exports = { SETTING, providerError, credentialId };
