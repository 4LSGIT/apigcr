// services/mailProviderWatchService.js
//
/**
 * The mail provider, watched: a system alert when something there has gone
 * wrong, closed when a later check finds it gone (ref/MAILBOX_SYSTEM_DESIGN.md
 * S5). Run by every error sweep (lib/alerting.js); reads the provider at most
 * once in CHECK_EVERY_MS per tenant.
 *
 *   run(db, {now})  → {ran, reason?, found, opened, closed, raised, unread: [domain…]}
 *        Never throws. ran = the provider was asked. reason, when there is one:
 *        'no_credential' | 'switched_off' | 'not_due' | 'not_authorized' |
 *        'unreadable' (the list of domains could not be read) | 'error' (ours)
 *   conditionsOf(seen, {now, provider, waiting})   the pure part: what is wrong in one domain
 *   unlisted(seen)                                 the mailboxes read here that its lists lack
 *
 * WHAT IS WATCHED (system_alerts.source = 'mail_provider'; one open row per group_key)
 *   dns_failing      mailprov:dns:<domain>                  warning, then error
 *   forward_waiting  mailprov:fwd:<mailbox>:<forward>       warning, then error
 *   forward_blocked  the same key as forward_waiting        error
 *   cannot_read      mailprov:read:<mailboxes.id>           error
 *   not_receiving    mailprov:recv:<mailboxes.id>           error: read here, and the provider
 *                    says it takes no mail for it
 *   not_authorized   mailprov:auth                          error
 *   domain_unread    mailprov:unread:<domain>               warning, and stays one:
 *                    UNREAD_LOOKS looks in a row could not read the domain, so nothing
 *                    wrong there would be reported
 * "then error": the check after the one that opened the row still finds it. The
 * row is raised in place. Its digested_at is cleared when it is raised and when
 * it got worse (a waiting forward is now blocked, a DNS check fails that did not
 * before), or the digest, which may already have carried it, would never email
 * that. Any other change only rewrites the text.
 *
 * UNKNOWN IS NOT FIXED, and not broken either. An alert opens and closes only on
 * what this check READ:
 *   - a domain is judged when its DNS checks and its lists were read and every
 *     mailbox entry is `whole`; else it is `unread` and its rows stay as they are
 *   - "not listed as a mailbox" is asked again, mailbox by mailbox (getMailbox):
 *     one that is there after all means the list is cut off, so the domain is unread.
 *     One whose name the driver refuses is not judged, alone
 *   - a domain that is not in the list of domains closes nothing; an empty list is
 *     no answer
 *   - a DNS row closes when every check it named passes; a waiting forward's when the
 *     forward no longer waits, never because its date is not known; a read row when its
 *     mailbox is there, active and readable — or when YisraCase no longer reads it,
 *     which YisraCase knows by itself. A not_receiving row closes the same way, but only when
 *     the provider says that it receives: that it did not say is neither
 *   - a refused credential (the list of domains refused, or a 401 anywhere) touches
 *     no row but its own; a 403 on one domain makes that domain unread
 *
 * BETWEEN CHECKS nothing is kept in memory: instances and tenants share this code,
 * not its state. app_settings.mail_provider_watch_state is this file's own row,
 * written by nothing else (the sweep writes its error_sweep_state back whole, so
 * anything of ours in there could be undone by a sweep that overlaps):
 *   at       when the provider was last asked. Taken by one conditional UPDATE
 *            BEFORE the first call, so of two runs one asks, and a check that fails
 *            waits its turn like any other. Anything but a time in the last
 *            CHECK_EVERY_MS means due: a damaged stamp must not end the watch
 *   waiting  {group_key: {since, domain}}: when a waiting forward whose asked-at the
 *            provider does not give was first seen
 *   unread   {domain: {looks, since}}: looks in a row that could not read it. A look
 *            that could not read the list of domains counts for none
 * The last two are written only while `at` is still this run's.
 *
 * Reads only: listDomains, domainChecks, the panel's own line-up
 * (mailProviderViewService.lineUp) and getMailbox. A tenant's run uses the handle it
 * is given and nothing else: that tenant's setting, credential, mailboxes and alerts.
 */
'use strict';

const { createHash } = require('crypto');
const { DRIVERS, driverForMailbox } = require('./mailProvider');
const { credentialId, providerError } = require('./mailProvider/providerCommon');

const SOURCE = 'mail_provider';
const AUTH_KEY = 'mailprov:auth';
const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;
const WAITING_TOO_LONG_MS = 3 * 24 * 60 * 60 * 1000;
// The sweep runs inside the job runner's request: past this, the domains left are `unread`.
const BUDGET_MS = 2 * 60 * 1000;
const MAX_KEY = 200;       // system_alerts.group_key; a longer one would be cut silently and never match again
// app_settings.value is TEXT (65,535 bytes), and a cut one is no JSON.
const MAX_WAITING = 100;
const MAX_STATE_BYTES = 60000;
// Two instances' clocks differ a little: a stamp this far ahead is a turn just taken, not a wrong date.
const CLOCK_SLACK_MS = 5 * 60 * 1000;
const UNREAD_LOOKS = 4;
const MAX_SHOWN = 10;      // failing DNS checks spelled out in one alert
const MAX_NAMES = 50;      // and named in its context

const NOT_AUTHORIZED = ['PROVIDER_UNAUTHORIZED', 'PROVIDER_NOT_AUTHORIZED'];
const WHERE = 'Look in Admin → Channels → At the mail provider';

const asTime = (iso) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;
const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** A group key that fits its column; a long one keeps its start and ends in a hash of the whole. */
function groupKey(kind, subject) {
  const key = `mailprov:${kind}:${subject}`;
  if (key.length <= MAX_KEY) return key;
  return `${key.slice(0, MAX_KEY - 33)}#${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;
}

/** The mailboxes YisraCase reads here that the provider's list of mailboxes lacks: in no list, or there only as an alias. */
function unlisted({ mailboxes, aliases, missing }) {
  const listed = new Set(mailboxes.map((m) => m.address));
  return [
    ...missing.filter((m) => m.reads && !m.alias),
    // own_login null = a send-as address, or a box read at another mail host.
    ...aliases.filter((a) => a.yc && a.yc.reads && a.yc.own_login !== null && !listed.has(a.address)).map((a) => ({ id: a.yc.id, address: a.address })),
  ].map(({ id, address }) => ({ id, address }));
}

/**
 * What is wrong in one domain that was read whole.
 *   seen     {domain, checks, mailboxes, absent}: domainChecks's answer, lineUp's
 *            mailboxes, and those of unlisted() the provider confirmed it does not have
 *   waiting  {group_key: {since}}: forwards with no asked-at, as first seen
 * → {conditions: [{key, kind, severity, domain, title, message, context, ref}],
 *    undated: [group_key…],   the forwards that need `waiting` next time
 *    unconfirmed: [group_key…]}   every forward that still waits, however long
 */
function conditionsOf({ domain, checks, mailboxes, absent }, { now, provider, waiting = {} }) {
  const conditions = [];
  const undated = [];
  const unconfirmed = [];
  const add = (key, kind, severity, title, message, context = {}, ref = null) => conditions.push({ key, kind, severity, domain, title, message, context: { domain, ...context }, ref });

  if (!checks.ok) {
    const shown = checks.failing.slice(0, MAX_SHOWN);
    const more = checks.failing.length > shown.length ? ` and ${checks.failing.length - shown.length} more` : '';
    const names = `${shown.map((f) => f.check).join(', ')}${more}`;
    add(groupKey('dns', domain), 'dns_failing', 'warning',
      `${domain}: DNS checks failing at ${provider} (${names})`,
      `${provider} checks this domain's DNS records and these do not pass: ${names}. Mail to or from ${domain} may be lost or marked as spam until the records are corrected where the domain's DNS is kept. ${WHERE}, ${domain}. ${provider} said: ${shown.map((f) => `${f.check} = ${f.value}`).join('; ')}${more}`,
      { failing: shown, names: checks.failing.slice(0, MAX_NAMES).map((f) => f.check) });
  }

  for (const box of mailboxes) {
    for (const f of box.forwards) {
      if (f.state !== 'blocked' && f.state !== 'waiting') continue;
      const to = f.address || '(no address sent)';
      const key = groupKey('fwd', `${box.address}:${f.address}`);
      const context = { mailbox: box.address, forward: f.address };
      if (f.state === 'blocked') {
        add(key, 'forward_blocked', 'error',
          `${box.address}: its forward to ${to} is blocked at ${provider}`,
          `${provider} has blocked this forward, so mail to ${box.address} is not passed on to ${to}. Remove or replace the forward at ${provider}. ${WHERE}, ${domain}.`, context);
        continue;
      }
      unconfirmed.push(key);
      let since = Date.parse(f.askedAt);
      if (Number.isNaN(since)) {
        undated.push(key);
        since = Date.parse(waiting[key] && waiting[key].since);
      }
      if (!(now - since > WAITING_TOO_LONG_MS)) continue;   // NaN = first seen now
      add(key, 'forward_waiting', 'warning',
        `${box.address}: its forward to ${to} was never confirmed`,
        `The person at ${to} has not accepted this forward in more than 3 days, so mail to ${box.address} is not passed on. Ask them to use the link in ${provider}'s message, or have it sent again at ${provider}, or remove the forward. ${WHERE}, ${domain}.`, context);
    }
  }

  const cannotRead = (id, address, why) => add(groupKey('read', id), 'cannot_read', 'error',
    `${address}: YisraCase cannot read this mailbox at ${provider}`,
    `YisraCase is set to read ${address} (mailbox #${id}), but ${why}. New mail there does not reach YisraCase. Put it right at ${provider}, or switch off reading for the mailbox in Admin → Channels. ${WHERE}, ${domain}.`,
    { mailbox_id: id, address }, { table: 'mailboxes', id });
  for (const m of absent) cannotRead(m.id, m.address, `${provider} does not have it as a mailbox`);
  for (const m of mailboxes) {
    // own_login null = a send-as address, or a box read at another mail host.
    if (!m.yc || !m.yc.reads || m.yc.own_login === null) continue;
    if (!m.active) cannotRead(m.yc.id, m.address, `${provider} lists it as not active`);
    else if (!m.mayReadImap) cannotRead(m.yc.id, m.address, `${provider} does not let it be read over IMAP`);
  }
  for (const m of mailboxes) {
    // mayReceive null = the provider did not say.
    if (m.mayReceive !== false || !m.yc || !m.yc.reads || m.yc.own_login === null) continue;
    add(groupKey('recv', m.yc.id), 'not_receiving', 'error',
      `${m.address}: ${provider} takes no mail for this mailbox`,
      `YisraCase is set to read ${m.address} (mailbox #${m.yc.id}), but ${provider} is set to take no mail for it, so new mail to it does not arrive. In Admin → Channels → At the mail provider press Show on ${domain}, then "Receive mail again" on the mailbox's row. If it is not meant to receive, retire it or switch off reading for it there.`,
      { mailbox_id: m.yc.id, address: m.address }, { table: 'mailboxes', id: m.yc.id });
  }
  return { conditions, undated, unconfirmed };
}

const unreadCondition = (provider, domain, { looks, since }, why) => ({
  key: groupKey('unread', domain), kind: 'domain_unread', severity: 'warning', domain, context: { domain, since, looks }, ref: null,
  title: `${domain}: not checked at ${provider} since ${asTime(since)}`,
  message: `YisraCase has not been able to check ${domain} at ${provider} since ${asTime(since)}, so problems there would not be reported. At the last look ${why}. ${WHERE}, ${domain}.`,
});

const notAuthorized = (provider) => ({
  key: AUTH_KEY, kind: 'not_authorized', severity: 'error', context: {}, ref: null,
  title: `${provider} no longer accepts YisraCase's credential`,
  message: `YisraCase cannot look at ${provider}: the credential chosen in YisraCase Config → System → Integrations → Mail provider credential was refused, is gone, or is not allowed for ${provider}'s address. Until that is put right in Connections the provider is not watched, and giving YisraCase its own login on a mailbox or changing a mailbox's password there does not work. Reading and sending mail are not affected. ${WHERE}.`,
});

const switchedOff = async (db) => {
  const [[row]] = await db.query("SELECT `value` FROM app_settings WHERE `key` = 'mail_provider_watch' LIMIT 1");
  return !!row && String(row.value == null ? '' : row.value).trim() === '0';
};

// Our row as a JSON object: anything else in it (blank, cut, edited by hand) counts as empty.
const STATE = "IF(IF(JSON_VALID(`value`), JSON_TYPE(`value`), '') = 'OBJECT', `value`, '{}')";

/** Take the next check for this run: its stamp, or null when it is not due. Of two runs at once, one gets it. */
async function takeTurn(db, now) {
  const stamp = new Date(now).toISOString();
  await db.query("INSERT IGNORE INTO app_settings (`key`, `value`, is_secret, is_editable) VALUES ('mail_provider_watch_state', '{}', 0, 0)");
  const [r] = await db.query(
    `UPDATE app_settings SET \`value\` = JSON_SET(${STATE}, '$.at', ?)
      WHERE \`key\` = 'mail_provider_watch_state'
        AND NOT (COALESCE(JSON_UNQUOTE(JSON_EXTRACT(${STATE}, '$.at')), '') > ?
                 AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(${STATE}, '$.at')), '') <= ?)`,
    [stamp, new Date(now - CHECK_EVERY_MS).toISOString(), new Date(now + CLOCK_SLACK_MS).toISOString()]
  );
  return r.affectedRows === 1 ? stamp : null;
}

/** What the last look left, without the entries that are not what it writes. */
async function readKept(db, now) {
  const [[row]] = await db.query("SELECT `value` FROM app_settings WHERE `key` = 'mail_provider_watch_state' LIMIT 1");
  const state = JSON.parse(row.value);
  const sound = (kept, ok) => Object.fromEntries(Object.entries(kept && typeof kept === 'object' ? kept : {})
    .filter(([, v]) => v && typeof v.since === 'string' && Date.parse(v.since) <= now && ok(v)));
  return {
    waiting: sound(state.waiting, (w) => typeof w.domain === 'string'),
    unread: sound(state.unread, (u) => Number.isInteger(u.looks) && u.looks > 0),
  };
}

/** Only while the turn is still ours: a later run read the old values and will write its own. */
async function keep(db, stamp, { waiting, unread }, openKeys) {
  // Those with an open alert first: they are the last to go when there are too many.
  const all = Object.entries(waiting).sort(([a], [b]) => openKeys.has(b) - openKeys.has(a));
  const kept = all.slice(0, Math.max(MAX_WAITING, all.filter(([key]) => openKeys.has(key)).length));
  while (kept.length && Buffer.byteLength(JSON.stringify([Object.fromEntries(kept), unread])) > MAX_STATE_BYTES) kept.pop();
  await db.query(
    `UPDATE app_settings SET \`value\` = JSON_SET(${STATE}, '$.waiting', CAST(? AS JSON), '$.unread', CAST(? AS JSON))
      WHERE \`key\` = 'mail_provider_watch_state' AND JSON_UNQUOTE(JSON_EXTRACT(${STATE}, '$.at')) = ?`,
    [JSON.stringify(Object.fromEntries(kept)), JSON.stringify(unread), stamp]
  );
}

const unreadable = (why) => providerError('PROVIDER_FAILED', why);

/**
 * Everything about one domain, or an error: a part of it is no answer.
 * `step.why` is what to say when it fails here: ours, never the provider's words.
 */
async function readDomain(db, driver, domain, inTime, step) {
  const { lineUp } = require('./mailProviderViewService');   // lazy: it loads the mailbox services, and most sweeps never get here
  inTime();
  step.why = 'its DNS checks could not be read';
  const checks = await driver.domainChecks(db, domain);
  step.why = 'its lists of mailboxes and aliases could not be read';
  const seen = await lineUp(db, driver, domain);
  step.why = 'a mailbox in the list came with something left out';
  if (!seen.mailboxes.every((m) => m.whole)) throw unreadable('a mailbox came with something left out');
  const absent = [];
  for (const box of unlisted(seen)) {
    const { address } = box;
    inTime();
    step.why = `it could not be asked whether ${address} is there`;
    try {
      await driver.getMailbox(db, { domain, local: address.toLowerCase().slice(0, address.lastIndexOf('@')) });
    } catch (err) {
      if (err.code === 'PROVIDER_NOT_FOUND') { absent.push(box); continue; }
      if (err.code !== 'PROVIDER_BAD_ADDRESS') throw err;
      console.warn(`[mailProviderWatch] mailbox #${box.id} is not judged: ${driver.label} cannot be asked for that name`);
      continue;
    }
    step.why = `the list of mailboxes was incomplete (${address} is there and was not in it)`;
    throw unreadable(`${address} is there and was not in the list of mailboxes`);
  }
  return { domain, checks, mailboxes: seen.mailboxes, absent };
}

/** One whole look at the provider. An error that is not one domain's own is thrown. */
async function look(db, driver, now, { waiting, unread: before }) {
  const domains = (await driver.listDomains(db)).map((d) => d.name).filter(Boolean);
  if (!domains.length) throw unreadable('the list of domains was empty');
  const started = Date.now();
  const read = new Map();
  const unread = [];
  const conditions = [];
  const unconfirmed = new Set();
  const stillWaiting = {};
  const stillUnread = {};
  for (const domain of domains) {
    const step = {};
    const inTime = () => {
      if (Date.now() - started <= BUDGET_MS) return;
      step.why = 'there was no time left for it';
      throw unreadable('no time left in this check');
    };
    try {
      const seen = await readDomain(db, driver, domain, inTime, step);
      const got = conditionsOf(seen, { now, provider: driver.label, waiting });
      conditions.push(...got.conditions);
      for (const key of got.unconfirmed) unconfirmed.add(key);
      for (const key of got.undated) stillWaiting[key] = waiting[key] || { since: new Date(now).toISOString(), domain };
      read.set(domain, seen);
    } catch (err) {
      if (!err.provider || err.httpStatus === 401) throw err;
      console.warn(`[mailProviderWatch] ${domain} could not be read, its alerts stay as they are: ${err.message}`);
      unread.push(domain);
      const last = before[domain] || { looks: 0, since: new Date(now).toISOString() };
      const u = stillUnread[domain] = { looks: last.looks + 1, since: last.since };
      if (u.looks >= UNREAD_LOOKS) conditions.push(unreadCondition(driver.label, domain, u, step.why));
    }
  }
  for (const [key, w] of Object.entries(waiting)) if (!read.has(w.domain)) stillWaiting[key] = w;
  return { conditions, unread, read, unconfirmed, kept: { waiting: stillWaiting, unread: stillUnread } };
}

/** May this open row, which `conditions` does not hold, close? See UNKNOWN IS NOT FIXED. */
async function goneTest(db, driver, { read, unconfirmed }, rows) {
  const ids = rows.filter((r) => r.kind === 'cannot_read' || r.kind === 'not_receiving').map((r) => r.ref_id);
  const [boxes] = ids.length ? await db.query('SELECT id, alias_of, imap_host, active, ingest_enabled FROM mailboxes WHERE id IN (?)', [ids]) : [[]];
  const readHere = new Set(boxes.filter((b) => b.active && b.ingest_enabled && b.alias_of == null && driverForMailbox(b) === driver).map((b) => b.id));
  // Listed is enough: one listed but not active or readable is still in `conditions`.
  const there = [...read.values()].flatMap((d) => d.mailboxes).filter((m) => m.yc);
  const listed = new Set(there.map((m) => m.yc.id));
  const receiving = new Set(there.filter((m) => m.mayReceive === true).map((m) => m.yc.id));
  return (row) => {
    if (row.group_key === AUTH_KEY) return true;
    if (row.kind === 'cannot_read') return !readHere.has(row.ref_id) || listed.has(row.ref_id);
    if (row.kind === 'not_receiving') return !readHere.has(row.ref_id) || receiving.has(row.ref_id);
    if (row.kind === 'forward_waiting' && unconfirmed.has(row.group_key)) return false;
    const context = contextOf(row);
    const seen = read.get(context.domain);
    if (!seen) return false;
    return row.kind !== 'dns_failing' || namesIn(context).every((n) => n === 'status' || seen.checks.passing.includes(n));
  };
}

const contextOf = (row) => (typeof row.context === 'string' ? JSON.parse(row.context) : row.context) || {};
const namesIn = (context) => (Array.isArray(context.names) ? context.names : []);

async function open(db, c) {
  await db.query(
    `INSERT INTO system_alerts
       (source, kind, group_key, severity, title, message, context, ref_table, ref_id, dedup_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    [SOURCE, c.kind, c.key, c.severity, cut(c.title, 500), cut(c.message, 2000), JSON.stringify(c.context), c.ref && c.ref.table, c.ref && c.ref.id]
  );
  await db.query(
    `INSERT INTO alert_state (group_key, first_seen, last_seen, occurrence_count)
     VALUES (?, NOW(), NOW(), 1)
     ON DUPLICATE KEY UPDATE last_seen = NOW(), occurrence_count = occurrence_count + 1`,
    [c.key]
  );
}

/** Found again: the row says what is wrong NOW; `mail` = the digest carries it (again). */
const foundAgain = (db, id, c, severity, mail) => db.query(
  `UPDATE system_alerts
      SET digested_at = IF(?, NULL, digested_at), severity = ?, kind = ?, title = ?, message = ?, context = ?
    WHERE id = ?`,
  [mail ? 1 : 0, severity, c.kind, cut(c.title, 500), cut(c.message, 2000), JSON.stringify(c.context), id]
);

/** Is what was found worse than what the open row says? */
function gotWorse(row, c) {
  if (c.kind === 'forward_blocked') return row.kind === 'forward_waiting';
  if (c.kind !== 'dns_failing') return false;
  const known = namesIn(contextOf(row));
  return known.length < MAX_NAMES && c.context.names.some((n) => !known.includes(n));
}

/** Open, raise and close until `rows`, the open ones, say what `conditions` says. `seen` (look's) null = close nothing. */
async function settle(db, driver, rows, conditions, seen, out) {
  const wrong = new Map(conditions.map((c) => [c.key, c]));
  out.found = wrong.size;
  const openKeys = new Set(rows.map((r) => r.group_key));
  const gone = seen ? await goneTest(db, driver, seen, rows.filter((r) => !wrong.has(r.group_key))) : () => false;
  for (const c of wrong.values()) {
    if (openKeys.has(c.key)) continue;
    await open(db, c);
    out.opened++;
  }
  for (const row of rows) {
    const c = wrong.get(row.group_key);
    if (c) {
      const raised = c.kind !== 'domain_unread' && row.severity !== 'error';
      if (c.kind === 'dns_failing') {
        // A check that failed and is not in this answer has not been seen to pass: the row keeps it.
        const { passing } = seen.read.get(c.domain).checks;
        c.context.names.push(...namesIn(contextOf(row)).filter((n) => n !== 'status' && !passing.includes(n) && !c.context.names.includes(n)));
        c.context.names.splice(MAX_NAMES);
      }
      await foundAgain(db, row.id, c, raised ? 'error' : row.severity, raised || gotWorse(row, c));
      if (raised) out.raised++;
    } else if (gone(row)) {
      await db.query('UPDATE system_alerts SET resolved_at = NOW() WHERE id = ? AND resolved_at IS NULL', [row.id]);
      out.closed++;
    }
  }
}

const openRows = async (db) => (await db.query('SELECT id, kind, group_key, severity, context, ref_id FROM system_alerts WHERE source = ? AND resolved_at IS NULL', [SOURCE]))[0];

async function run(db, { now = new Date() } = {}) {
  const out = { ran: false, found: 0, opened: 0, closed: 0, raised: 0, unread: [] };
  const at = new Date(now).getTime();
  const driver = DRIVERS[0];   // one credential setting, so one provider
  try {
    try {
      await credentialId(db);
    } catch (err) {
      if (err.code === 'PROVIDER_CREDENTIAL_MISSING') return { ...out, reason: 'no_credential' };
      throw err;
    }
    if (await switchedOff(db)) return { ...out, reason: 'switched_off' };
    const stamp = await takeTurn(db, at);
    if (!stamp) return { ...out, reason: 'not_due' };
    out.ran = true;
    const kept = await readKept(db, at);
    let seen;
    try {
      seen = await look(db, driver, at, kept);
    } catch (err) {
      if (!err.provider) throw err;
      console.warn(`[mailProviderWatch] ${driver.label} could not be read, every alert stays as it is: ${err.message}`);
      if (!NOT_AUTHORIZED.includes(err.code)) return { ...out, reason: 'unreadable' };   // of a domain's errors only a 401 gets here
      out.reason = 'not_authorized';
      await settle(db, driver, await openRows(db), [notAuthorized(driver.label)], null, out);
      return out;
    }
    out.unread = seen.unread;
    const rows = await openRows(db);
    await keep(db, stamp, seen.kept, new Set(rows.map((r) => r.group_key)));
    await settle(db, driver, rows, seen.conditions, seen, out);
    return out;
  } catch (err) {
    console.error('[mailProviderWatch] the check failed:', err.message);
    return { ...out, reason: 'error' };
  }
}

module.exports = { run, conditionsOf, unlisted, groupKey };
