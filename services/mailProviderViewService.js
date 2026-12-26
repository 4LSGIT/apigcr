// services/mailProviderViewService.js
//
/**
 * What exists at the mail provider, lined up with YisraCase's mailboxes: the
 * superuser's panel (its reads) in Admin → Mailboxes (ref/MAILBOX_SYSTEM_DESIGN.md S5).
 *
 *   overview(db)            null when no provider credential is chosen, else
 *        {provider: label, domains: [listDomains…]}               one provider call
 *   domainView(db, domain)  three provider calls together, then our own rows:
 *        {domain, first_on_domain, firm_domain,
 *         checks:    domainChecks's, or null (that one read failed or said nothing; the rest stands)
 *         mailboxes: [{…listMailboxes, yc: null | {id, label, own_login, active, reads},
 *                      sender_id, is_contact_email}],
 *         aliases:   [{…listAliases, yc: null | {id, alias_of, own_login, reads}}],
 *         missing:   [{id, address, alias, active, reads}]}
 *   lineUp(db, driver, domain)   domainView without `checks`, its failures the
 *        driver's own errors: for services/mailProviderWatchService.js
 *
 *   yc = the mailboxes row with that address, whatever kind it is. own_login is
 *     loginState's; null when that has none (a send-as address, or a box
 *     whose row names another host). reads = the ingest worker polls it, by the
 *     worker's own rule (mailboxIngestService: active = 1 AND ingest_enabled = 1);
 *     never on for a send-as address, whose mail is read through its parent.
 *     alias_of null = a mailbox here, not a send-as address: one that is read has no
 *     mailbox at the provider, and the watch says so.
 *   missing = our rows in the domain, retired ones too, whose IMAP host the
 *     driver serves and which the provider lists neither as a mailbox, nor as an
 *     alias, nor as an extra login (a send-as address there IS an extra login).
 *
 *   WHAT ADDING A MAILBOX WOULD CHANGE (said before "Add to YisraCase" is confirmed;
 *   nothing here refuses). A mailboxes row counts whatever its state, and is never deleted.
 *     first_on_domain   no row of ours is on the domain: with the first one, every
 *       address there is firm mail to lib/resetAddress.js landsInside (its own
 *       statement), so a recovery address there is refused.
 *     firm_domain       the email_domains setting covers the domain: its addresses are
 *       the firm's own already, and adding one changes neither of these two.
 *     sender_id         for a mailbox with yc null: the email_credentials row with that
 *       address that staff can send through (a marketing row is not one), else null.
 *     is_contact_email  for the same: a contact's address today (senderContact's
 *       rule); once it is a mailbox, isFirmSender leaves the contact out. No contact is
 *       named. Both are null where yc is not.
 *
 * Calls the driver's three lists and its DNS checks, nothing else; writes
 * nothing, keeps nothing between calls. Callable from routes/api.mailProvider.js
 * and the watch only (services/mailProvider REACH rule). Failures are httpErrors with a message
 * fit for the superuser, the statuses those of services/mailboxLoginService.js.
 */
'use strict';

const { DRIVERS, driverForMailbox, loginState } = require('./mailProvider');
const { credentialId } = require('./mailProvider/providerCommon');
const { httpError } = require('./mailboxService');
const { isFirmDomain } = require('./emailCaseMatchService');

// One credential setting, so one provider: the seam's one driver.
const configured = () => DRIVERS[0] || null;

const lower = (v) => String(v == null ? '' : v).trim().toLowerCase();

/** A driver's error as an answer; anything else as it is. */
function asAnswer(err, driver, domain) {
  if (!err || !err.provider) return err;
  switch (err.code) {
    case 'PROVIDER_CREDENTIAL_MISSING':
      return httpError(409, `No ${driver.label} credential is chosen yet. Pick one in YisraCase Config → System → Integrations → Mail provider credential.`);
    case 'PROVIDER_NOT_AUTHORIZED':
      return httpError(409, `The chosen ${driver.label} credential is missing or not allowed for ${driver.label}'s address. Check it in Connections.`);
    case 'PROVIDER_UNAUTHORIZED':
      return httpError(502, `${driver.label} did not accept YisraCase's credential. Check it in Connections.`);
    case 'PROVIDER_BAD_ADDRESS':
      return httpError(400, 'That is not a mail domain YisraCase can look up.');
    case 'PROVIDER_NOT_FOUND':
      if (domain) return httpError(404, `${driver.label} has no domain ${domain}.`);
      break;
    default:
  }
  return httpError(502, `${err.message}.`);
}

async function overview(db) {
  const driver = configured();
  if (!driver) return null;
  try {
    await credentialId(db);
  } catch (err) {
    if (err.code === 'PROVIDER_CREDENTIAL_MISSING') return null;
    throw err;
  }
  try {
    return { provider: driver.label, domains: await driver.listDomains(db) };
  } catch (err) {
    throw asAnswer(err, driver);
  }
}

async function domainView(db, rawDomain) {
  const driver = configured();
  if (!driver) throw httpError(404, 'No mail provider is set up.');
  const domain = typeof rawDomain === 'string' ? rawDomain.trim().toLowerCase() : rawDomain;   // the driver refuses what is not a domain
  try {
    const [{ domain: name, ...lists }, checks] = await Promise.all([
      lineUp(db, driver, domain),
      driver.domainChecks(db, domain).catch((err) => { if (err && err.provider) return null; throw err; }),
    ]);
    return { domain: name, ...(await ifAdded(db, name, lists.mailboxes)), checks, ...lists };
  } catch (err) {
    throw asAnswer(err, driver, domain);
  }
}

/** What adding a mailbox would change (header). Marks each of `mailboxes`; → the domain's two answers. */
async function ifAdded(db, domain, mailboxes) {
  const [onDomain] = await db.query('SELECT 1 FROM mailboxes WHERE domain = ? LIMIT 1', [domain]);
  const absent = mailboxes.filter((m) => !m.yc && m.address).map((m) => m.address);
  const [senders] = absent.length
    ? await db.query('SELECT id, email FROM email_credentials WHERE email IN (?) AND bulk_ok = 0', [absent]) : [[]];
  const [contacts] = absent.length
    ? await db.query('SELECT email FROM contact_emails WHERE email IN (?) AND end_date IS NULL', [absent]) : [[]];
  const senderOf = new Map(senders.map((s) => [lower(s.email), s.id]));
  const contactMail = new Set(contacts.map((c) => lower(c.email)));
  for (const m of mailboxes) {
    m.sender_id = m.yc ? null : senderOf.get(m.address) ?? null;
    m.is_contact_email = m.yc ? null : contactMail.has(m.address);
  }
  return { first_on_domain: !onDomain.length, firm_domain: isFirmDomain(domain) };
}

async function lineUp(db, driver, domain) {
  const [mailboxes, aliases] = await Promise.all([driver.listMailboxes(db, { domain }), driver.listAliases(db, { domain })]);

  const [rows] = await db.query(
    `SELECT id, address, display_name, alias_of, imap_host, imap_user, active, ingest_enabled
       FROM mailboxes WHERE SUBSTRING_INDEX(address, '@', -1) = ? ORDER BY address`,
    [domain]
  );
  const ours = new Map(rows.map((r) => [lower(r.address), r]));
  const there = new Set([
    ...mailboxes.flatMap((m) => [m.address, ...m.logins.map((l) => l.address)]),
    ...aliases.map((a) => a.address),
  ]);

  const reads = (r) => !!r.active && !!r.ingest_enabled;
  const mailboxHere = (r) => {
    const login = loginState(r);
    return {
      id: r.id, label: r.display_name || r.address, own_login: login ? login.own_login : null,
      active: !!r.active, reads: reads(r),
    };
  };
  const aliasHere = (r) => {
    const { id, own_login, reads: read } = mailboxHere(r);
    return { id, alias_of: r.alias_of == null ? null : r.alias_of, own_login, reads: read };
  };
  const beside = (item, here) => ({ ...item, yc: ours.has(item.address) ? here(ours.get(item.address)) : null });

  return {
    domain,
    mailboxes: mailboxes.map((m) => beside(m, mailboxHere)),
    aliases: aliases.map((a) => beside(a, aliasHere)),
    missing: rows.filter((r) => driverForMailbox(r) === driver && !there.has(lower(r.address)))
      .map((r) => ({ id: r.id, address: r.address, alias: r.alias_of != null, active: !!r.active, reads: reads(r) })),
  };
}

module.exports = { overview, domainView, lineUp };
