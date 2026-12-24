// tests/masterCredentials.test.js
//
/**
 * Tenancy T8b — lib/masterCredentials.js: the cipher of
 * yc_master.tenant_credentials.password_enc. AES-256-GCM, prefix "MCv1:",
 * bound to the row it belongs to (tenant id, role, username), key from env
 * MASTER_CREDENTIALS_KEY read once and lazily.
 *
 * Pure: no database, no other module. Every key and value here is made up in
 * this file.
 *
 * Mutation-checked by jest exit code (T8b report).
 *
 * Run: npx jest tests/masterCredentials.test.js
 */
'use strict';

const crypto = require('crypto');

const KEY = Buffer.alloc(32, 5).toString('base64');
const OTHER = Buffer.alloc(32, 6).toString('base64');
const ROW = { tenantId: 2, role: 'app', username: 'acct_two_app' };
const PLAIN = 'pässword with spaces & “quotes” 🔑';

let kept;
beforeEach(() => { kept = process.env.MASTER_CREDENTIALS_KEY; });
afterEach(() => { if (kept === undefined) delete process.env.MASTER_CREDENTIALS_KEY; else process.env.MASTER_CREDENTIALS_KEY = kept; });

function load(key) {
  if (key === undefined) delete process.env.MASTER_CREDENTIALS_KEY; else process.env.MASTER_CREDENTIALS_KEY = key;
  let mc;
  jest.isolateModules(() => { mc = require('../lib/masterCredentials'); });
  return mc;
}
const codeOf = (fn) => { try { fn(); } catch (e) { return e.code; } return null; };
const messageOf = (fn) => { try { fn(); } catch (e) { return e.message; } return null; };

describe('round trip', () => {
  test('encrypt → decrypt for the same row gives the plain text back; the wire format is MCv1: + base64(iv 12 | tag 16 | body)', () => {
    const mc = load(KEY);
    const enc = mc.encrypt(PLAIN, ROW);
    expect(enc.startsWith('MCv1:')).toBe(true);
    expect(mc.PREFIX).toBe('MCv1:');
    const raw = Buffer.from(enc.slice(5), 'base64');
    expect(raw.length).toBe(12 + 16 + Buffer.byteLength(PLAIN, 'utf8'));
    expect(raw.toString('base64')).toBe(enc.slice(5));
    expect(enc).not.toContain(PLAIN);
    expect(mc.decrypt(enc, ROW)).toBe(PLAIN);
    expect(mc.looksEncrypted(enc)).toBe(true);
  });

  test('a fresh iv each time: the same value encrypts differently, and both decrypt', () => {
    const mc = load(KEY);
    const a = mc.encrypt(PLAIN, ROW);
    const b = mc.encrypt(PLAIN, ROW);
    expect(a).not.toBe(b);
    expect(a.slice(5, 21)).not.toBe(b.slice(5, 21));
    expect([mc.decrypt(a, ROW), mc.decrypt(b, ROW)]).toEqual([PLAIN, PLAIN]);
  });

  test('it is AES-256-GCM over exactly this additional data — decryptable by hand with node:crypto', () => {
    const mc = load(KEY);
    const raw = Buffer.from(mc.encrypt('hand', ROW).slice(5), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(KEY, 'base64'), raw.subarray(0, 12));
    d.setAAD(Buffer.from('yc_master.tenant_credentials|2|app|acct_two_app', 'utf8'));
    d.setAuthTag(raw.subarray(12, 28));
    expect(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8')).toBe('hand');
  });
});

describe('bound to its row', () => {
  test.each([
    ['another tenant', { ...ROW, tenantId: 3 }],
    ['another role', { ...ROW, role: 'ro' }],
    ['another username', { ...ROW, username: 'acct_two_app2' }],
  ])('a value moved to %s does not decrypt', (_n, other) => {
    const mc = load(KEY);
    const enc = mc.encrypt(PLAIN, ROW);
    expect(codeOf(() => mc.decrypt(enc, other))).toBe('MASTER_CREDENTIALS_DECRYPT_FAILED');
    expect(mc.decrypt(enc, ROW)).toBe(PLAIN);
  });

  test.each([
    ['no binding', undefined],
    ['tenant id 0', { ...ROW, tenantId: 0 }],
    ['a tenant id that is a string', { ...ROW, tenantId: '2' }],
    ['an unknown role', { ...ROW, role: 'admin' }],
    ['a username with the separator', { ...ROW, username: 'a|b' }],
    ['an empty username', { ...ROW, username: '' }],
    ['a username of 33 characters', { ...ROW, username: 'u'.repeat(33) }],
  ])('%s is refused by encrypt and by decrypt (MASTER_CREDENTIALS_BAD_BINDING)', (_n, binding) => {
    const mc = load(KEY);
    const enc = mc.encrypt(PLAIN, ROW);
    expect(codeOf(() => mc.encrypt(PLAIN, binding))).toBe('MASTER_CREDENTIALS_BAD_BINDING');
    expect(codeOf(() => mc.decrypt(enc, binding))).toBe('MASTER_CREDENTIALS_BAD_BINDING');
  });

  test('the roles and the username rule are the registry\'s: app | ro | report, 1–32 of [A-Za-z0-9_]', () => {
    const mc = load(KEY);
    expect(mc.ROLES).toEqual(['app', 'ro', 'report']);
    for (const role of mc.ROLES) expect(mc.decrypt(mc.encrypt('x', { ...ROW, role }), { ...ROW, role })).toBe('x');
    expect(mc.USERNAME_RE.test('u'.repeat(32))).toBe(true);
    expect(mc.USERNAME_RE.test('u'.repeat(33))).toBe(false);
    expect(mc.USERNAME_RE.test('a-b')).toBe(false);
  });
});

describe('what does not decrypt', () => {
  test('the wrong key', () => {
    const enc = load(KEY).encrypt(PLAIN, ROW);
    expect(codeOf(() => load(OTHER).decrypt(enc, ROW))).toBe('MASTER_CREDENTIALS_DECRYPT_FAILED');
  });

  test('one altered byte — in the iv, the tag or the body', () => {
    const mc = load(KEY);
    const raw = Buffer.from(mc.encrypt(PLAIN, ROW).slice(5), 'base64');
    for (const at of [0, 12, 28, raw.length - 1]) {
      const bent = Buffer.from(raw);
      bent[at] ^= 1;
      expect(codeOf(() => mc.decrypt('MCv1:' + bent.toString('base64'), ROW))).toBe('MASTER_CREDENTIALS_DECRYPT_FAILED');
    }
  });

  test('truncated: a body cut short fails the tag; cut to the header or less it is not a value at all', () => {
    const mc = load(KEY);
    const raw = Buffer.from(mc.encrypt(PLAIN, ROW).slice(5), 'base64');
    expect(codeOf(() => mc.decrypt('MCv1:' + raw.subarray(0, raw.length - 3).toString('base64'), ROW))).toBe('MASTER_CREDENTIALS_DECRYPT_FAILED');
    for (const n of [28, 27, 12, 0]) {
      const cut = 'MCv1:' + raw.subarray(0, n).toString('base64');
      expect(mc.looksEncrypted(cut)).toBe(false);
      expect(codeOf(() => mc.decrypt(cut, ROW))).toBe('MASTER_CREDENTIALS_BAD_VALUE');
    }
  });

  test.each([
    ['no prefix', (enc) => enc.slice(5)],
    ['lib/credentialCrypto.js\'s prefix', (enc) => 'ENCv1:' + enc.slice(5)],
    ['a lower-case prefix', (enc) => 'mcv1:' + enc.slice(5)],
    ['a body that is not base64', (enc) => enc.slice(0, 20) + '*' + enc.slice(21)],
    ['plain text', () => 'hunter2'],
    ['an empty string', () => ''],
    ['null', () => null],
    ['a Buffer', (enc) => Buffer.from(enc)],
  ])('%s: looksEncrypted is false and decrypt throws MASTER_CREDENTIALS_BAD_VALUE', (_n, bend) => {
    const mc = load(KEY);
    const v = bend(mc.encrypt(PLAIN, ROW));
    expect(mc.looksEncrypted(v)).toBe(false);
    expect(codeOf(() => mc.decrypt(v, ROW))).toBe('MASTER_CREDENTIALS_BAD_VALUE');
  });

  test.each([['an empty string', ''], ['null', null], ['a number', 7]])('encrypt refuses %s', (_n, v) => {
    expect(codeOf(() => load(KEY).encrypt(v, ROW))).toBe('MASTER_CREDENTIALS_BAD_VALUE');
  });

  test('no error carries the value, the plain text, the username or the key', () => {
    const mc = load(KEY);
    const enc = mc.encrypt(PLAIN, ROW);
    const said = [
      messageOf(() => mc.decrypt(enc, { ...ROW, tenantId: 3 })),
      messageOf(() => mc.decrypt('MCv1:nonsense-value', ROW)),
      messageOf(() => mc.decrypt(enc, { ...ROW, username: 'bad name here' })),
      messageOf(() => load(OTHER).decrypt(enc, ROW)),
      messageOf(() => load('bad-key-value').decrypt(enc, ROW)),
      messageOf(() => load(undefined).decrypt(enc, ROW)),
    ].join('\n');
    for (const secret of [enc, enc.slice(5), PLAIN, ROW.username, 'bad name here', 'nonsense-value', KEY, OTHER, 'bad-key-value']) expect(said).not.toContain(secret);
    expect(said.split('\n')).toHaveLength(6);
    expect(said).not.toMatch(/null|undefined/);
  });
});

describe('the key', () => {
  test('requiring the module reads nothing: the key is judged at the first call, once, and never again', () => {
    const mc = load('not-a-key');
    process.env.MASTER_CREDENTIALS_KEY = KEY;          // set before the first call: this is what is read
    expect(mc.keyState()).toBe('ok');
    process.env.MASTER_CREDENTIALS_KEY = 'changed-later';
    expect(mc.keyState()).toBe('ok');
    expect(mc.decrypt(mc.encrypt('x', ROW), ROW)).toBe('x');
    delete process.env.MASTER_CREDENTIALS_KEY;
    expect(mc.keyState()).toBe('ok');
  });

  test.each([
    ['unset', undefined, 'unset', 'MASTER_CREDENTIALS_KEY_UNSET'],
    ['empty', '', 'unset', 'MASTER_CREDENTIALS_KEY_UNSET'],
    ['blank', '   ', 'unset', 'MASTER_CREDENTIALS_KEY_UNSET'],
    ['31 bytes', Buffer.alloc(31, 1).toString('base64'), 'invalid', 'MASTER_CREDENTIALS_KEY_INVALID'],
    ['33 bytes', Buffer.alloc(33, 1).toString('base64'), 'invalid', 'MASTER_CREDENTIALS_KEY_INVALID'],
    ['64 hex characters (32 bytes written the other way)', 'ab'.repeat(32), 'invalid', 'MASTER_CREDENTIALS_KEY_INVALID'],
    ['base64url of 32 bytes', Buffer.alloc(32, 0xfb).toString('base64url'), 'invalid', 'MASTER_CREDENTIALS_KEY_INVALID'],
    ['a good key with a character base64 drops', `${KEY.slice(0, 8)}!${KEY.slice(8)}`, 'invalid', 'MASTER_CREDENTIALS_KEY_INVALID'],
    ['a good key without its padding', KEY.replace(/=+$/, ''), 'invalid', 'MASTER_CREDENTIALS_KEY_INVALID'],
  ])('%s → keyState %s; encrypt and decrypt throw %s', (_n, value, state, code) => {
    const enc = load(KEY).encrypt(PLAIN, ROW);
    const mc = load(value);
    expect(mc.keyState()).toBe(state);
    expect(mc.keyState()).toBe(state);
    expect(codeOf(() => mc.encrypt(PLAIN, ROW))).toBe(code);
    expect(codeOf(() => mc.decrypt(enc, ROW))).toBe(code);
  });

  test('a good key with surrounding white space is the key', () => {
    const enc = load(KEY).encrypt(PLAIN, ROW);
    const mc = load(` ${KEY}\n`);
    expect(mc.keyState()).toBe('ok');
    expect(mc.decrypt(enc, ROW)).toBe(PLAIN);
  });

  test('it is not CREDENTIALS_ENCRYPTION_KEY: that env is never read here', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'masterCredentials.js'), 'utf8');
    expect(src.match(/process\.env\.\w+/g)).toEqual(['process.env.MASTER_CREDENTIALS_KEY']);
    expect(src).not.toMatch(/require\([^)]*credentialCrypto/);
  });

  test('frozen, and no seam: nothing can make a loaded module forget or replace its key', () => {
    const mc = load(KEY);
    expect(Object.isFrozen(mc)).toBe(true);
    expect(Object.keys(mc).sort()).toEqual(['PREFIX', 'ROLES', 'USERNAME_RE', 'decrypt', 'encrypt', 'keyState', 'looksEncrypted']);
  });
});
