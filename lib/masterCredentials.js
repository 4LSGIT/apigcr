// lib/masterCredentials.js
//
/**
 * The cipher of `yc_master.tenant_credentials.password_enc` (tenancy T8b): a
 * tenant's database passwords, stored encrypted in the control plane and
 * decrypted by lib/tenantDb.js at the moment it opens that tenant's pool.
 *
 *   WIRE FORMAT   "MCv1:" + base64( iv (12) | tag (16) | ciphertext (≥ 1) )
 *   CIPHER        AES-256-GCM, a fresh random iv per encrypt()
 *   AAD           the row the value belongs to: tenant id, role and username.
 *                 A ciphertext copied to another tenant's row, another role's
 *                 row, or kept under a changed username does not decrypt.
 *   KEY           env MASTER_CREDENTIALS_KEY: base64 of exactly 32 bytes
 *                 (canonical base64 — the value must re-encode to itself, so
 *                 a typo is refused instead of silently shortened).
 *                 Generate: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
 *
 * It is NOT lib/credentialCrypto.js and does not share its key: that module
 * guards a tenant's own integration tokens, inside the tenant's database, and
 * throws at load when its key is missing. This one is control plane, and
 * requiring it reads nothing — the key is read ONCE, the first time
 * keyState() / encrypt() / decrypt() is called, which lib/tenantRegistry.js
 * does only when the switch (MASTER_DATABASE) is set.
 *
 *   keyState()  'ok' | 'unset' | 'invalid'. Never throws. The loader refuses
 *               to boot on 'invalid'; on 'unset' tenants that have credential
 *               rows have no database (TENANT_DB_UNAVAILABLE, reason no_key).
 *   looksEncrypted(s)  the literal prefix + a body long enough to be one.
 *   encrypt(plain, { tenantId, role, username }) → string
 *   decrypt(value, { tenantId, role, username }) → string
 *
 * Errors carry a code and NOTHING of the value, the key or the username:
 *   MASTER_CREDENTIALS_KEY_UNSET / MASTER_CREDENTIALS_KEY_INVALID
 *   MASTER_CREDENTIALS_BAD_BINDING   tenantId / role / username unusable
 *   MASTER_CREDENTIALS_BAD_VALUE     not this format (prefix, length)
 *   MASTER_CREDENTIALS_DECRYPT_FAILED  wrong key, wrong row, or altered
 * A caller must not attach the value to what it logs either.
 */
'use strict';

const crypto = require('crypto');

const PREFIX = 'MCv1:';
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;
const ROLES = Object.freeze(['app', 'ro', 'report']);
const USERNAME_RE = /^[A-Za-z0-9_]{1,32}$/;       // MySQL's own limit is 32

const failure = (code, text) => Object.assign(new Error(text), { code });

// PLATFORM state: one key per process. undefined = not read yet.
let state;                 // 'ok' | 'unset' | 'invalid'
let key = null;            // the 32 bytes when state is 'ok'

function load() {
  if (state !== undefined) return;
  const raw = process.env.MASTER_CREDENTIALS_KEY;
  if (raw === undefined || String(raw).trim() === '') { state = 'unset'; return; }
  const text = String(raw).trim();
  const buf = Buffer.from(text, 'base64');
  // Buffer.from is permissive (it drops what is not base64): the round trip is the check.
  if (buf.length !== KEY_LENGTH || buf.toString('base64') !== text) { state = 'invalid'; return; }
  key = buf;
  state = 'ok';
}

/** 'ok' | 'unset' | 'invalid' — reads the env the first time, then never again. */
function keyState() {
  load();
  return state;
}

function theKey() {
  load();
  if (state === 'unset') throw failure('MASTER_CREDENTIALS_KEY_UNSET', 'MASTER_CREDENTIALS_KEY is not set');
  if (state !== 'ok') throw failure('MASTER_CREDENTIALS_KEY_INVALID', 'MASTER_CREDENTIALS_KEY is not base64 of exactly 32 bytes');
  return key;
}

/** The additional authenticated data of one row. Unambiguous: the id is digits, the role is from a fixed list, neither holds the separator. */
function aad(binding) {
  const b = binding || {};
  if (!Number.isSafeInteger(b.tenantId) || b.tenantId < 1 || !ROLES.includes(b.role) || typeof b.username !== 'string' || !USERNAME_RE.test(b.username)) {
    throw failure('MASTER_CREDENTIALS_BAD_BINDING', 'masterCredentials: tenantId, role and username must name a credential row');
  }
  return Buffer.from(`yc_master.tenant_credentials|${b.tenantId}|${b.role}|${b.username}`, 'utf8');
}

function looksEncrypted(value) {
  return typeof value === 'string' && value.startsWith(PREFIX)
    && /^[A-Za-z0-9+/]+={0,2}$/.test(value.slice(PREFIX.length))
    && Buffer.from(value.slice(PREFIX.length), 'base64').length > IV_LENGTH + TAG_LENGTH;
}

function encrypt(plain, binding) {
  const data = aad(binding);
  if (typeof plain !== 'string' || plain === '') throw failure('MASTER_CREDENTIALS_BAD_VALUE', 'masterCredentials.encrypt: nothing to encrypt');
  const k = theKey();
  const iv = crypto.randomBytes(IV_LENGTH);
  const cipher = crypto.createCipheriv('aes-256-gcm', k, iv, { authTagLength: TAG_LENGTH });
  cipher.setAAD(data);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return PREFIX + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
}

function decrypt(value, binding) {
  const data = aad(binding);
  if (!looksEncrypted(value)) throw failure('MASTER_CREDENTIALS_BAD_VALUE', 'masterCredentials.decrypt: not an encrypted credential');
  const k = theKey();
  const buf = Buffer.from(value.slice(PREFIX.length), 'base64');
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', k, buf.subarray(0, IV_LENGTH), { authTagLength: TAG_LENGTH });
    decipher.setAAD(data);
    decipher.setAuthTag(buf.subarray(IV_LENGTH, IV_LENGTH + TAG_LENGTH));
    return Buffer.concat([decipher.update(buf.subarray(IV_LENGTH + TAG_LENGTH)), decipher.final()]).toString('utf8');
  } catch (_) {
    // node's own error says nothing useful and must not be passed on with the value near it
    throw failure('MASTER_CREDENTIALS_DECRYPT_FAILED', 'masterCredentials.decrypt: the credential does not decrypt for this row with this key');
  }
}

module.exports = Object.freeze({ keyState, looksEncrypted, encrypt, decrypt, PREFIX, ROLES, USERNAME_RE });
