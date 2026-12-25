// services/mailProviderViewService.js
//
/**
 * What exists at the mail provider, lined up with YisraCase's mailboxes: the
 * superuser's read-only panel in Admin → Mailboxes (ref/MAILBOX_SYSTEM_DESIGN.md S5).
 *
 *   overview(db)            null when no provider credential is chosen, else
 *        {provider: label, domains: [listDomains…]}               one provider call
 *   domainView(db, domain)  three provider calls together, then one read of ours:
 *        {domain,
 *         checks:    domainChecks's, or null (that one read failed or said nothing; the rest stands)
 *         mailboxes: [{…listMailboxes, yc: null | {id, label, own_login, active, reads}}],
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
 * Calls the driver's three lists and its DNS checks, nothing else; writes
 * nothing, keeps nothing between calls. Callable from routes/api.mailProvider.js
 * and the watch only (services/mailProvider REACH rule). Failures are httpErrors with a message
 * fit for the superuser, the statuses those of services/mailboxLoginService.js.
 */
'use strict';

const { DRIVERS, driverForMailbox, loginState } = require('./mailProvider');
const { credentialId } = require('./mailProvider/providerCommon');
const { httpError } = require('./mailboxService');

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
    return { domain: name, checks, ...lists };
  } catch (err) {
    throw asAnswer(err, driver, domain);
  }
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
