// services/mailProvider/migaduDriver.js
//
/**
 * Migadu admin API driver (contract: services/mailProvider/index.js).
 *
 * A YisraCase login is a Migadu IDENTITY on the mailbox: its own address and
 * password, reading the parent mailbox over IMAP and sending as the parent's
 * address over SMTP. Proven on the live provider 2026-12-24: the identity sees
 * the same mailbox under the same UIDVALIDITY (no re-key), and a change of the
 * mailbox's own password leaves it working.
 *
 * API: https://api.migadu.com/v1/, HTTP Basic, JSON.
 *   GET    domains/{d}/mailboxes/{l}                  → {…, identities: [{address, local_part, …}]}
 *   POST   domains/{d}/mailboxes/{l}/identities       create
 *   GET                …/identities                   → {identities: [{address, local_part, password_use, …}]}
 *   GET | PUT | DELETE …/identities/{id}
 *   PUT    domains/{d}/mailboxes/{l}                  {password} — and nothing else, ever
 *   PUT    domains/{d}/mailboxes/{l}                  {may_receive} — and nothing else, ever; read 2026-12-29:
 *          the field table lists it as a Boolean, without the "Read Only" that is_active has, and the
 *          documented update sends one field. What the documentation does NOT say: what a sender
 *          is told, whether a catch-all takes the mail instead, and what becomes of mail an alias
 *          passes on to the mailbox. IMAP is a flag of its own (may_access_imap). `is_internal`
 *          is another thing: it still takes mail sent through the provider's own servers.
 *          The forwarding guide: a mail lands in the mailbox and is redirected from there, so
 *          a mailbox that takes no mail should forward none.
 *          Observed on the live provider 2026-12-29 (not documentation), the first real
 *          {may_receive: false}: the PUT was accepted, the read back agreed, and a sender outside got an
 *          immediate permanent bounce, "550 5.1.1 mailbox unavailable". That mailbox had no
 *          forwards; a catch-all, an alias into it, reading its stored mail over IMAP and
 *          {may_receive: true} were not tried
 *   POST   domains/{d}/mailboxes                      {name, local_part, password} — and nothing else, ever;
 *          the documented shape, read 2026-12-28 (`password_method` defaults to "password")
 *   GET    domains                                    → {domains: [{name, state, can_send, …}]}
 *   GET    domains/{d}/mailboxes                      → {mailboxes: [{address, forwardings, identities, …}]}
 *   GET    domains/{d}/aliases                        → {address_aliases: [{address, destinations, …}]}
 *   GET    domains/{d}/diagnostics                    → {status: 'ok', checks: {verify, nameservers, spf, mx, dkim: 'ok'}}
 *          (a value other than 'ok' has never been seen: what a failing one looks like is not known)
 * Errors are opaque: 400 {"error":"bad request"} for a duplicate, a weak
 * password or a missing field alike; 404 no such mailbox / identity; 401 a bad token.
 *
 * RULES
 *   - Create is NOT idempotent: after a timeout the identity is looked for and,
 *     when there, its password is SET. A create is never sent twice. A MAILBOX
 *     whose create got no answer is left to the caller to look for (err.ambiguous).
 *   - Some GETs change state (…/activate on a domain). Every URL is built by
 *     urlFor() from the shapes above, and one containing "activate" is refused.
 *   - Path segments are checked for shape AND encoded. The shape check is what
 *     keeps DELETE …/identities/.. (which a URL parser folds into DELETE of
 *     the MAILBOX) impossible. Nothing here deletes a mailbox.
 *   - The mailbox itself is written by createMailbox, setMailboxPassword and setMailboxReceiving alone.
 *     Each builds its body here from its named arguments: no caller can pass
 *     another field.
 *   - The lists return the contract's keys and nothing else of the answer (it
 *     also holds recovery addresses, allow / deny lists and limits). A field that
 *     is missing or of another type reads as the cautious value, never as fine
 *     (null where "no" would be a claim: mayReceive, catchAll).
 *   - No request without an Authorization header; no redirect is followed.
 *   - A request body or a password is never logged, returned or put in an
 *     error: an error carries the status and the provider's `error` string.
 */
'use strict';

const { providerError, credentialId } = require('./providerCommon');

const API = 'https://api.migadu.com/v1/';
const LABEL = 'Migadu';
const CALL_TIMEOUT_MS = 15_000;
const MAX_LOCAL = 64;
const MAX_SAID = 200;   // the longest piece of an answer that is quoted anywhere

const LOCAL_RE = /^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/;
const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

const validLocal = (v) => typeof v === 'string' && LOCAL_RE.test(v) && !v.includes('..');
const validDomain = (v) => typeof v === 'string' && v.length <= 253 && v.includes('.') && v.split('.').every((p) => LABEL_RE.test(p));

function domainPath(domain) {
  if (!validDomain(domain)) throw providerError('PROVIDER_BAD_ADDRESS', 'not a mail domain the provider can hold');
  return ['domains', domain];
}

function mailboxPath({ domain, local }) {
  const at = domainPath(domain);
  if (!validLocal(local)) throw providerError('PROVIDER_BAD_ADDRESS', 'not a mailbox name the provider can hold');
  return [...at, 'mailboxes', local];
}

function loginPath({ domain, local, loginLocal }) {
  if (!validLocal(loginLocal)) throw providerError('PROVIDER_BAD_ADDRESS', 'not a login name the provider can hold');
  return [...mailboxPath({ domain, local }), 'identities', loginLocal];
}

/** May this driver be asked about the mailbox {domain, local}? No request, no throw. */
function canHold(at) {
  try {
    return !!urlFor(mailboxPath(at));
  } catch (_) {
    return false;
  }
}

function urlFor(segments) {
  const url = API + segments.map(encodeURIComponent).join('/');
  if (/activate/i.test(url)) throw providerError('PROVIDER_BAD_ADDRESS', 'refused: the provider changes state on that address');
  return url;
}

async function authHeaders(db, url) {
  const { buildHeadersForCredential } = require('../../lib/credentialInjection'); // lazy require (convention)
  const id = await credentialId(db);
  // { system: true }: this driver IS the integration a system-only credential is
  // reserved for (AI_CONTEXT "System-only credentials"). Written here, never
  // taken from a request, a step or a setting.
  const headers = await buildHeadersForCredential(db, id, url, { system: true });
  if (!headers || !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization' && headers[k])) {
    throw providerError('PROVIDER_NOT_AUTHORIZED', `the ${LABEL} credential is missing, or not allowed for ${new URL(url).host}`);
  }
  return headers;
}

/** The provider's own `error` string, and nothing else of the answer. */
function providerText(text, body) {
  let said = null;
  try { said = JSON.parse(text).error; } catch (_) { /* not JSON: nothing is quoted */ }
  if (typeof said !== 'string') return '';
  if (body && body.password) said = said.split(body.password).join('[REDACTED]');
  return said.slice(0, MAX_SAID);
}

/** One request → the parsed JSON of a 2xx (null when it holds none), or a providerError. */
async function call(db, method, segments, body) {
  const changes = method !== 'GET';   // a read that failed changed nothing: never ambiguous
  const url = urlFor(segments);
  const headers = await authHeaders(db, url);
  let res;
  let text = '';
  try {
    res = await fetch(url, {
      method,
      headers: body ? { ...headers, 'Content-Type': 'application/json' } : headers,
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    text = await res.text();
  } catch (err) {
    // A 2xx whose body was lost still happened; its content is not needed to act on.
    if (res && res.ok && changes) return null;
    const why = err && err.name === 'TimeoutError' ? 'did not answer in time' : 'could not be reached';
    throw providerError('PROVIDER_UNREACHABLE', `${LABEL} ${why}`, { ambiguous: changes });
  }
  if (!res.ok) {
    const said = providerText(text, body);
    const code = { 401: 'PROVIDER_UNAUTHORIZED', 403: 'PROVIDER_UNAUTHORIZED', 404: 'PROVIDER_NOT_FOUND' }[res.status]
      || (res.status >= 500 ? 'PROVIDER_FAILED' : 'PROVIDER_REFUSED');
    throw providerError(code, `${LABEL} answered ${res.status}${said ? `: ${said}` : ''}`,
      { httpStatus: res.status, ambiguous: changes && res.status >= 500 });
  }
  try { return JSON.parse(text); } catch (_) { return null; }
}

const unreadable = () => providerError('PROVIDER_FAILED', `${LABEL} sent an answer YisraCase could not read`);

/** A mailbox's extra logins, from the `identities` of its record. */
const loginsOf = (box, domain) => (Array.isArray(box.identities) ? box.identities : [])
  .filter((i) => i && typeof i.local_part === 'string')
  .map((i) => ({ address: `${i.local_part}@${domain}`.toLowerCase(), local: i.local_part.toLowerCase() }));

async function getMailbox(db, { domain, local }) {
  const box = await call(db, 'GET', mailboxPath({ domain, local }));
  if (!box || typeof box !== 'object' || Array.isArray(box)) throw unreadable();
  return {
    address: `${local}@${domain}`, logins: loginsOf(box, domain),
    receiving: trueOrFalse(box.may_receive), forwards: Array.isArray(box.forwardings) ? forwardsOf(box) : null,
  };
}

/** GET a list; `key` holds it. Each item is an object ({} for one that is not). */
async function list(db, path, key) {
  const got = await call(db, 'GET', path);
  if (!got || !Array.isArray(got[key])) throw unreadable();
  return got[key].map((i) => (i && typeof i === 'object' ? i : {}));
}

const text = (v) => (typeof v === 'string' ? v : '');
const lower = (v) => text(v).trim().toLowerCase();
const trueOrFalse = (v) => (typeof v === 'boolean' ? v : null);
const addresses = (v) => (Array.isArray(v) ? v.map(lower).filter(Boolean) : []);
/** {address, local} of a mailbox or an alias; '' when the provider sent neither. */
function named(i, domain) {
  const local = lower(i.local_part) || lower(i.address).split('@')[0];
  return { address: lower(i.address) || (local && `${local}@${domain}`), local };
}

function forwardState(f) {
  if (f.blocked_at) return 'blocked';
  if (f.is_active === false) return 'off';
  // Confirmed only when every field says so; anything missing or odd is not.
  return f.is_active === true && f.blocked_at === null && text(f.confirmed_at) ? 'confirmed' : 'waiting';
}

/** A mailbox's forwards, from the `forwardings` of its record. */
const forwardsOf = (box) => (Array.isArray(box.forwardings) ? box.forwardings : [])
  .map((f) => (f && typeof f === 'object' ? f : {}))
  .map((f) => ({ address: lower(f.address), state: forwardState(f), askedAt: text(f.confirmation_sent_at) || null }));

/** Where mail to unknown addresses goes; [] = nowhere, null = the provider did not say. */
function catchAllOf(v) {
  const to = addresses(v);
  return Array.isArray(v) && (to.length || !v.length) ? to : null;
}

const textOrNull = (v) => v === null || typeof v === 'string';

/**
 * Did the provider say everything a judgement of this mailbox rests on? A list
 * entry shows what it did not say as the cautious value, which is right for
 * reading it and wrong for concluding that something there broke, or was fixed.
 */
const saidWhole = (m, domain) => !!named(m, domain).address
  && typeof m.is_active === 'boolean' && typeof m.may_access_imap === 'boolean'
  && Array.isArray(m.identities) && Array.isArray(m.forwardings)
  && m.forwardings.every((f) => f && lower(f.address) && typeof f.is_active === 'boolean' && textOrNull(f.blocked_at) && textOrNull(f.confirmed_at));

async function listDomains(db) {
  return (await list(db, ['domains'], 'domains')).map((d) => ({
    name: lower(d.name),
    active: d.state === 'active',
    canSend: d.can_send === true,
    canReceive: d.can_receive === true,
    catchAll: catchAllOf(d.catchall_destinations),
  }));
}

async function listMailboxes(db, { domain }) {
  return (await list(db, [...domainPath(domain), 'mailboxes'], 'mailboxes')).map((m) => ({
    ...named(m, domain),
    name: text(m.name),
    active: m.is_active === true,
    maySend: m.may_send === true,
    mayReceive: trueOrFalse(m.may_receive),
    mayReadImap: m.may_access_imap === true,
    forwards: forwardsOf(m),
    logins: loginsOf(m, domain),
    whole: saidWhole(m, domain),
  }));
}

async function listAliases(db, { domain }) {
  return (await list(db, [...domainPath(domain), 'aliases'], 'address_aliases'))
    .map((a) => ({ ...named(a, domain), destinations: addresses(a.destinations) }));
}

/** A check's value as text, cut to length. */
const quoted = (v) => String(typeof v === 'string' ? v : JSON.stringify(v)).slice(0, MAX_SAID);

/**
 * The provider's own checks of a domain's DNS records. Only 'ok' passes; any
 * other value fails and is quoted. An answer that says "not ok" and names no
 * failing check fails as `status`, so what failed is never blank. One that holds
 * no checks, or passes them all without a status, did not say: an error.
 */
async function domainChecks(db, domain) {
  const got = await call(db, 'GET', [...domainPath(domain), 'diagnostics']);
  const { status, checks } = got || {};
  if (!checks || typeof checks !== 'object' || Array.isArray(checks) || !Object.keys(checks).length) throw unreadable();
  const all = Object.entries(checks).map(([check, v]) => ({ check: quoted(check), value: quoted(v), ok: v === 'ok' }));
  const failing = all.filter((c) => !c.ok).map(({ check, value }) => ({ check, value }));
  if (!failing.length && status !== 'ok') {
    if (typeof status !== 'string') throw unreadable();
    failing.push({ check: 'status', value: quoted(status) });
  }
  return { ok: !failing.length, failing, passing: all.filter((c) => c.ok).map((c) => c.check) };
}

async function loginExists(db, path) {
  try {
    await call(db, 'GET', path);
    return true;
  } catch (err) {
    if (err.code === 'PROVIDER_NOT_FOUND') return false;
    throw err;
  }
}

const rights = (password) => ({
  password_use: 'custom',
  password,
  may_send: true,
  may_receive: false,
  may_access_imap: true,
  may_access_pop3: false,
  may_access_managesieve: false,
});

/**
 * Create the identity. One that is there already is refused, never touched
 * (PROVIDER_LOGIN_EXISTS). The PUT is for a create of OURS whose answer was
 * lost. A failure after it was made carries err.created = true.
 */
async function ensureLogin(db, { domain, local, loginLocal, name, password }) {
  if (typeof password !== 'string' || !password) throw new TypeError('ensureLogin: a password is required');
  const path = loginPath({ domain, local, loginLocal });
  const address = `${loginLocal}@${domain}`;
  if (await loginExists(db, path)) throw providerError('PROVIDER_LOGIN_EXISTS', `${LABEL} already has a login ${address}`);
  try {
    await call(db, 'POST', path.slice(0, -1), { local_part: loginLocal, name, ...rights(password) });
    return { address };
  } catch (err) {
    // The look-up's own failure must not hide that the create may have landed.
    if (!err.ambiguous || !(await loginExists(db, path).catch(() => false))) throw err;
  }
  try {
    await call(db, 'PUT', path, rights(password));   // it did land: never a second create
  } catch (err) {
    err.created = true;
    throw err;
  }
  return { address };
}

/** Remove one identity. Already gone = {removed: false}. Never the mailbox. */
async function removeLogin(db, { domain, local, loginLocal }) {
  try {
    await call(db, 'DELETE', loginPath({ domain, local, loginLocal }));
    return { removed: true };
  } catch (err) {
    if (err.code === 'PROVIDER_NOT_FOUND') return { removed: false };
    throw err;
  }
}

// password_use values known NOT to be the mailbox's own password: one of the
// login's own, or no password at all.
const OWN_PASSWORD_USES = ['custom', 'none'];

/**
 * The extra logins on a mailbox, and which of them sign in with the MAILBOX's
 * own password (so stop when it changes). The caller decides from it whether a
 * change is safe, so doubt counts against one: an answer without the list is an
 * error, never "none", and a login with no password_use, or one not known
 * here, counts as using the mailbox's password.
 */
async function listLogins(db, { domain, local }) {
  const got = await call(db, 'GET', [...mailboxPath({ domain, local }), 'identities']);
  if (!got || !Array.isArray(got.identities) || !got.identities.every((i) => i && typeof i.local_part === 'string')) {
    throw providerError('PROVIDER_FAILED', `${LABEL} sent an answer YisraCase could not read`);
  }
  return got.identities.map((i) => ({
    address: `${i.local_part}@${domain}`.toLowerCase(),
    usesMailboxPassword: !OWN_PASSWORD_USES.includes(i.password_use),
  }));
}

/**
 * Create a mailbox. Sent once, whatever comes back: err.ambiguous = it may be
 * there. Of the provider's record only the address is returned.
 */
async function createMailbox(db, { domain, local, name, password }) {
  if (typeof password !== 'string' || !password) throw new TypeError('createMailbox: a password is required');
  const at = mailboxPath({ domain, local });     // checks the name too, though the POST is on the list
  urlFor(at);
  await call(db, 'POST', at.slice(0, -1), { name, local_part: local, password });
  return { address: `${local}@${domain}` };
}

/** Set the mailbox's own password. Sent once: err.ambiguous = it may have changed. */
async function setMailboxPassword(db, { domain, local, password }) {
  if (typeof password !== 'string' || !password) throw new TypeError('setMailboxPassword: a password is required');
  await call(db, 'PUT', mailboxPath({ domain, local }), { password });
}

/**
 * Let the mailbox receive mail, or stop it, and read back what the provider says then.
 * Resolves only when it says what was asked. PROVIDER_NOT_APPLIED = it took the change and
 * still says the other; err.ambiguous = it may have changed. Setting it twice does no harm.
 */
async function setMailboxReceiving(db, { domain, local, receive }) {
  if (typeof receive !== 'boolean') throw new TypeError('setMailboxReceiving: receive must be true or false');
  let lost = null;
  try {
    await call(db, 'PUT', mailboxPath({ domain, local }), { may_receive: receive });
  } catch (err) {
    if (!err.ambiguous) throw err;
    lost = err;                      // the read decides
  }
  const { receiving } = await getMailbox(db, { domain, local }).catch(() => ({ receiving: null }));
  if (receiving === receive) return;
  if (lost) throw lost;
  if (receiving === null) throw providerError('PROVIDER_FAILED', `${LABEL} did not say whether the mailbox receives mail now`, { ambiguous: true });
  throw providerError('PROVIDER_NOT_APPLIED', `${LABEL} took the change and still says the mailbox ${receiving ? 'receives' : 'does not receive'} mail`);
}

/** yc-<mailbox>, or yc-<mailbox>-<tail>, the mailbox part cut so that it fits. */
function loginLocalFor(local, tail = null) {
  const end = tail ? `-${tail}` : '';
  return `yc-${local}`.slice(0, MAX_LOCAL - end.length).replace(/[^a-z0-9]+$/, '') + end;
}

module.exports = Object.freeze({
  name: 'migadu',
  label: LABEL,
  imapHosts: Object.freeze(['imap.migadu.com']),
  imapPort: 993,
  smtp: Object.freeze({ host: 'smtp.migadu.com', port: 465, secure: true }),
  loginLocalFor,
  canHold,
  listDomains,
  listMailboxes,
  listAliases,
  domainChecks,
  getMailbox,
  createMailbox,
  ensureLogin,
  removeLogin,
  listLogins,
  setMailboxPassword,
  setMailboxReceiving,
});
