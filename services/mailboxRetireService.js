// services/mailboxRetireService.js
//
/**
 * Retire a mailbox, and bring it back (migadu-native M5c-1). HTTP layer:
 * routes/api.mailboxes.js (superuser; the two actions step-up).
 *
 *   retireView(db, id)            what the dialog says before the press; read-only
 *   retireMailbox(db, id)         → { mailbox, switched: [{id, address}] }
 *   bringBackMailbox(db, id, aliasIds)   → the same, and `reading`
 *
 * RETIRED = `mailboxes.active` = 0, and nothing else: its grants, stored mail,
 * sender, YisraCase's login and `ingest_enabled` stay, and the mail provider is
 * never asked anything here (that it stops, or starts again, taking mail for one is an act of its
 * own: services/mailboxLoginService.js setReceiving). A mailbox takes its ACTIVE aliases with it, in one
 * transaction (an alias's own row is all that Comms looks at when it sends). An
 * alias can be retired alone, and not brought back while its mailbox is retired.
 * Nothing records which aliases went together: the person bringing a mailbox back
 * names them.
 *
 * PATCH /api/mailboxes/:id {active} is still there and does the one row only.
 *
 * Locks: the row named, then its aliases. `alias_of` has no index, so that second read
 * locks every row of this small table until the commit, and that is what makes
 * assertSinglePoller's answer hold against another bring back. Two calls can deadlock on
 * it; each span (database only) is run again once.
 */

'use strict';

const mailboxService = require('./mailboxService');
const scheduled = require('./mailbox/mailboxScheduledSendService');
const { senderUsage } = require('./senderUsageService');
const { withTransaction, retryOnDeadlock } = require('../lib/withTransaction');

const { httpError } = mailboxService;

const MAX_ALIASES = 500;
const COLS = 'id, address, active, alias_of, ingest_enabled, imap_host, imap_user';
const idOf = (r) => Number(r.id);
const brief = (r) => ({ id: idOf(r), address: r.address });
const isOn = (r) => !!Number(r.active);

async function boxRow(db, id, { lock = false } = {}) {
  const [[row]] = await db.query(`SELECT ${COLS} FROM mailboxes WHERE id = ? LIMIT 1${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (!row) throw httpError(404, 'Mailbox not found');
  return row;
}

async function aliasRows(db, id, active, { lock = false } = {}) {
  const [rows] = await db.query(`SELECT id, address FROM mailboxes WHERE alias_of = ? AND active = ? ORDER BY address, id${lock ? ' FOR UPDATE' : ''}`, [id, active]);
  return rows;
}

const span = (db, fn) => retryOnDeadlock(() => withTransaction(db, fn));

/**
 * → { mailbox: {id, address, active, alias, reading}, aliases: [{id, address}] …
 *   an active one:  the aliases that go with it; scheduled: how many scheduled sends
 *                   wait on these; senders: senderUsage() of the senders they have,
 *                   null = could not be read
 *   a retired one:  its retired aliases; parent: {id, address} when it is an alias of
 *                   a mailbox that is retired too }
 */
async function retireView(db, id) {
  const box = await boxRow(db, id);
  const aliases = await aliasRows(db, id, isOn(box) ? 1 : 0);
  const out = {
    mailbox: { ...brief(box), active: isOn(box), alias: box.alias_of != null, reading: !!Number(box.ingest_enabled) },
    aliases: aliases.map(brief),
  };
  if (!isOn(box)) {
    const parent = box.alias_of == null ? null : await boxRow(db, box.alias_of);
    return { ...out, parent: parent && !isOn(parent) ? brief(parent) : null };
  }
  const ids = [idOf(box), ...aliases.map(idOf)];
  out.scheduled = await scheduled.countWaiting(db, ids);
  try {
    out.senders = await senderUsage(db, await mailboxService.senderIdsOf(db, ids), { exceptMailboxes: ids });
  } catch (err) {
    console.error('[mailboxRetire] what uses the sender could not be read:', (err && (err.code || err.name)) || 'error');
    out.senders = null;
  }
  return out;
}

async function retireMailbox(db, id) {
  return span(db, async (conn) => {
    const box = await boxRow(conn, id, { lock: true });
    if (!isOn(box)) throw httpError(409, `${box.address} is already retired.`);
    const rows = [box, ...await aliasRows(conn, id, 1, { lock: true })];
    await conn.query('UPDATE mailboxes SET active = 0 WHERE id IN (?)', [rows.map(idOf)]);
    return { mailbox: brief(box), switched: rows.map(brief) };
  });
}

/** The alias ids of a request's body, or a 400. Numbers only (isSafeInteger converts nothing): an id becomes a SQL parameter. */
function aliasIdsOf(v) {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.length > MAX_ALIASES || !v.every((n) => Number.isSafeInteger(n) && n > 0)) {
    throw httpError(400, 'alias_ids must be a list of mailbox ids (numbers)');
  }
  return [...new Set(v)];
}

async function bringBackMailbox(db, id, aliasIds) {
  const wanted = aliasIdsOf(aliasIds);
  return span(db, async (conn) => {
    const box = await boxRow(conn, id, { lock: true });
    if (isOn(box)) throw httpError(409, `${box.address} is not retired.`);
    if (box.alias_of != null) {
      const parent = await boxRow(conn, box.alias_of, { lock: true });
      if (!isOn(parent)) throw httpError(409, `Bring back ${parent.address} first.`);
    }
    const aliases = (await aliasRows(conn, id, 0, { lock: true })).filter((a) => wanted.includes(idOf(a)));
    if (aliases.length !== wanted.length) {
      throw httpError(409, `Not every address named is a retired send-as address of ${box.address}. Nothing was brought back.`);
    }
    try {
      await mailboxService.assertSinglePoller(conn, id, { ...box, active: 1 });
    } catch (err) {
      if (!err.polledBy) throw err;
      throw httpError(409, `${box.address} was not brought back: ${err.polledBy} already reads the same account, so every message would be stored twice. ` +
        'Switch "Ingest enabled" off on one of the two (Edit on its row), then try again.');
    }
    const rows = [box, ...aliases];
    await conn.query('UPDATE mailboxes SET active = 1 WHERE id IN (?)', [rows.map(idOf)]);
    return { mailbox: brief(box), switched: rows.map(brief), reading: !!Number(box.ingest_enabled) };
  });
}

module.exports = { retireView, retireMailbox, bringBackMailbox };
