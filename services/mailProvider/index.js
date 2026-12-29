// services/mailProvider/index.js
//
/**
 * The mail-provider driver seam (ref/MAILBOX_SYSTEM_DESIGN.md D2 / D3 / S5).
 *
 * A driver talks to a mail host's ADMIN API to give YisraCase its own login on
 * a mailbox, to create a mailbox, to set a mailbox's password for a person, to stop
 * a retired mailbox receiving mail there (and let it again), and
 * to show a superuser what exists there. Using that login stays plain IMAP / SMTP: the transports never
 * know a driver exists. A mailbox whose IMAP host no driver serves has none,
 * and everything else about it works as before.
 *
 * DRIVER CONTRACT (provider-neutral names)
 *   name, label                 'migadu', 'Migadu' (label = what staff read)
 *   imapHosts                   the IMAP hosts it serves — how a row finds it; the
 *                               first is the one a new row is given
 *   imapPort                    the port there (TLS), for a new row
 *   smtp {host, port, secure}   where its logins send
 *   loginLocalFor(local, tail?) the local part of YisraCase's login for a mailbox;
 *                               `tail` = a few characters that make another one
 *   canHold({domain, local})    could a mailbox there have this address? Shape only:
 *                               no request, never throws
 *   listDomains(db)
 *        → [{name, active, canSend, canReceive, catchAll: [address…] | null}]
 *   listMailboxes(db, {domain})
 *        → [{address, local, name, active, maySend, mayReceive, mayReadImap,
 *            forwards: [{address, state, askedAt}], logins: [{address, local}], whole}]
 *          state = 'confirmed' | 'waiting' (for its confirmation) | 'blocked' | 'off'
 *          mayReceive = true | false | null (it did not say)
 *          whole = the provider said all of: its address, active, mayReadImap, forwards,
 *          logins. false = a value above is only the cautious one, and nothing may be
 *          concluded from it
 *          askedAt = when that address was asked to confirm, the provider's text; null = it did not say
 *   listAliases(db, {domain})
 *        → [{address, local, destinations: [address…]}]
 *          The three lists only read, and return these keys alone. What the
 *          provider did not say, or said oddly, reads as the cautious value
 *          (false, 'waiting'; an address it did not send is ''), but null for mayReceive and
 *          catchAll, where "no" would be a claim
 *   domainChecks(db, domain)
 *        → {ok, failing: [{check, value}], passing: [check…]}   the provider's checks of
 *          the domain's DNS records. Reads only. ok = its answer says so and no check
 *          fails; a value is text, at most 200 characters. An answer that cannot be
 *          read, or holds no checks, is an error
 *   getMailbox(db, {domain, local})
 *        → {address, logins: [{address, local}], receiving: true | false | null, forwards: […] | null}
 *          (logins = extra logins on it; forwards as in listMailboxes; null = the provider did not say)
 *   createMailbox(db, {domain, local, name, password})
 *        → {address}   create the mailbox itself, these fields and no other. Not
 *          idempotent, so sent once. err.ambiguous = it may be there: the caller looks
 *          (listMailboxes), and never sends it again. A refusal does not say why it was
 *          refused. No driver has a call that deletes a mailbox or a domain
 *   ensureLogin(db, {domain, local, loginLocal, name, password})
 *        → {address}   create it; one that exists is refused (PROVIDER_LOGIN_EXISTS),
 *          its password never set. err.created / err.ambiguous = it is / may be there
 *   removeLogin(db, {domain, local, loginLocal}) → {removed}
 *   listLogins(db, {domain, local})
 *        → [{address, usesMailboxPassword}]   the extra logins; true = it signs in
 *          with the mailbox's own password, so a change of that stops it
 *          (also when the provider does not say)
 *   setMailboxPassword(db, {domain, local, password})
 *        the mailbox's own password, no other field. err.ambiguous = it may have changed
 *   setMailboxReceiving(db, {domain, local, receive: true | false})
 *        may mail arrive there: that one setting, no other field, then read back. Resolves only
 *          when the provider says what was asked. PROVIDER_NOT_APPLIED = it still says the
 *          other; err.ambiguous = it may have changed. Safe to repeat. The pages say
 *          that a sender gets a bounce at once: seen at Migadu (its driver's header), so
 *          another driver establishes it for its provider first
 * Failures are providerCommon.providerError.
 *
 * REACH. The drivers are called by three services: services/mailboxLoginService.js
 * (what changes something, and what the Bring back dialog asks), behind signed-in routes of
 * routes/api.mailboxes.js and the superuser's two in routes/api.mailProvider.js
 * ("Add to YisraCase", and creating a mailbox); services/mailProviderViewService.js (the three
 * lists and the DNS checks, nothing else), behind the superuser's reads in
 * routes/api.mailProvider.js; and services/mailProviderWatchService.js (the
 * same reads, and getMailbox to make sure one is really gone), from the error sweep
 * in lib/alerting.js. Nothing under
 * lib/internal_functions/ may wrap one: a provider call must stay out of reach
 * of workflows, CTA links and Casey (tests/mailProvider.reach.test.js pins who
 * requires these files). The one thing they can set off is the sweep itself
 * (`run_error_sweep`): it takes no address, only reads, asks the provider at most
 * once in 6 hours per tenant whoever starts it, two at once included, and returns counts and domain names.
 */
'use strict';

const migadu = require('./migaduDriver');

const DRIVERS = Object.freeze([migadu]);

const lower = (v) => String(v == null ? '' : v).trim().toLowerCase();

/** The driver serving this mailboxes row's IMAP host, or null. */
function driverForMailbox(row) {
  const host = lower(row && row.imap_host);
  return DRIVERS.find((d) => d.imapHosts.includes(host)) || null;
}

/**
 * For the superuser's mailbox read: does a driver serve this box, and does
 * YisraCase already read it with a login of its own? No provider call, no
 * secret. null = an alias box, or a host no driver serves.
 */
function loginState(row) {
  if (!row || row.alias_of != null) return null;
  const driver = driverForMailbox(row);
  if (!driver) return null;
  return { provider: driver.label, own_login: lower(row.imap_user) !== lower(row.address) };
}

module.exports = { driverForMailbox, loginState, DRIVERS };
