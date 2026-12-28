// tests/helpers/effectiveGrants.js
//
/**
 * The fake databases' half of mailboxService.EFFECTIVE_GRANTS (E1a): the
 * derived table every grant reader joins — a person's own channel_grants rows
 * and the Everyone row, one row per channel. EG is its exact text (the worlds
 * match statements by text, so an edit to the service's SQL makes them throw);
 * effectiveGrants() is what it answers. tests/channelEveryone.mysql.test.js
 * holds this model to the real engine.
 * answerSenderGate() does the same for the staff-email send gate (E1b), and
 * SENDER_COLS / SENDER_JOINS / senderColumns() for a mailbox's sender in the
 * mailbox lists (E2b; tests/senderOwnership.mysql.test.js holds that one).
 */
'use strict';

const EVERYONE = -1; // mailboxService.EVERYONE, frozen here with the text below

const EG = '( SELECT channel_id, MAX(can_read) AS can_read, MAX(can_send) AS can_send, '
  + 'MAX(IF(user = -1, 0, can_manage)) AS can_manage, MAX(IF(user = -1, 0, can_read)) AS own_read, MAX(IF(user = -1, 0, can_send)) AS own_send '
  + 'FROM channel_grants WHERE channel_type = ? AND (user = ? OR (user = -1 AND EXISTS ( '
  + "SELECT 1 FROM users WHERE users.user = ? AND users.user > 0 AND users.user_auth LIKE 'authorized%' "
  + 'AND (users.user_type <> 2 OR users.ai_as_staff = 1)))) GROUP BY channel_id)';

/** The rows for the derived table's three parameters [channel_type, user, user]. */
function effectiveGrants(T, [type, uid, uid2]) {
  if (uid !== uid2) throw new Error('effectiveGrants: the two user parameters differ');
  const u = (T.users || []).find((x) => Number(x.user) === Number(uid));
  // an AI user (user_type 2) is reached by Everyone only when shown as staff (lib/userKind.js shownSql)
  const staff = !!u && Number(u.user) > 0 && /^authorized/i.test(String(u.user_auth)) && (Number(u.user_type) !== 2 || Number(u.ai_as_staff) === 1);
  const by = new Map();
  for (const g of T.channel_grants) {
    const mine = Number(g.user) === Number(uid);
    const all = Number(g.user) === EVERYONE;
    if (g.channel_type !== type || !(mine || (all && staff))) continue;
    const id = Number(g.channel_id);
    const r = by.get(id) || { channel_id: id, can_read: 0, can_send: 0, can_manage: 0, own_read: 0, own_send: 0 };
    const [read, send, manage] = [g.can_read, g.can_send, g.can_manage].map(Number);
    r.can_read = Math.max(r.can_read, read);
    r.can_send = Math.max(r.can_send, send);
    if (!all) {
      r.can_manage = Math.max(r.can_manage, manage);
      r.own_read = Math.max(r.own_read, read);
      r.own_send = Math.max(r.own_send, send);
    }
    by.set(id, r);
  }
  return [...by.values()];
}

/** The row a LEFT JOIN on it gives channel `id`: the grant's, or all NULL. */
function effectiveFor(T, params, id) {
  return effectiveGrants(T, params).find((g) => g.channel_id === Number(id))
    || { channel_id: null, can_read: null, can_send: null, can_manage: null, own_read: null, own_send: null };
}

const GET_ACCESS = `SELECT g.can_read, g.can_send, g.can_manage, g.own_read, g.own_send FROM ${EG} g WHERE g.channel_id = ? LIMIT 1`;
const GRANTED_SEND = `SELECT g.channel_id FROM ${EG} g WHERE g.can_send = 1`;

/** getAccess's grant read / grantedSendIds, answered; null when `sql` is neither. */
function answerGrantRead(sql, p, T) {
  if (sql === GET_ACCESS) {
    return [effectiveGrants(T, p).filter((g) => g.channel_id === Number(p[3])).map(({ channel_id, ...r }) => r)];
  }
  if (sql === GRANTED_SEND) return [effectiveGrants(T, p).filter((g) => g.can_send === 1).map((g) => ({ channel_id: g.channel_id }))];
  return null;
}

const SENDER_ROWS = 'SELECT ec.id, ec.email, ec.from_name, ec.bulk_ok, m.id AS mailbox_id, (m.address = ec.email) AS same_address, g.can_send '
  + 'FROM email_credentials ec LEFT JOIN mailboxes m ON m.send_credential_id = ec.id OR m.address = ec.email '
  + `LEFT JOIN ${EG} g ON g.channel_id = m.id WHERE `;
const SU_ROW = 'SELECT user_auth, roles, user_type FROM users WHERE user = ? LIMIT 1';

// utf8mb4_general_ci: the long s is "s" and the dotted I is "i", but the Kelvin sign (JS: "k") is no k
const fold = (v) => String(v).replace(/\u017f/g, 's').replace(/\u0130/g, 'i').replace(/[^\u212a]/g, (c) => c.toLowerCase()).trimEnd();
const sameText = (a, b) => fold(a) === fold(b);

const SENDER_COLS = 'ec.id AS sender_id, ec.email AS sender_email, ec.from_name AS sender_from_name, ec.provider AS sender_provider, '
  + '(m.address = ec.email) AS sender_same_address, '
  + 'own.id AS own_sender_id, own.email AS own_sender_email, own.from_name AS own_sender_from_name, own.provider AS own_sender_provider';
const SENDER_JOINS = 'LEFT JOIN email_credentials ec ON m.send_credential_id = ec.id '
  + 'LEFT JOIN email_credentials own ON m.address = own.email AND own.bulk_ok = 0';

/** SENDER_COLS for mailbox row `b` over SENDER_JOINS (+ what it links to, which the lists read beside them). */
function senderColumns(T, b) {
  const all = T.email_credentials || [];
  const link = all.find((c) => b.send_credential_id != null && Number(c.id) === Number(b.send_credential_id));
  const own = all.find((c) => sameText(c.email, b.address) && !Number(c.bulk_ok || 0));
  const cols = (prefix, c) => Object.fromEntries(['id', 'email', 'from_name', 'provider'].map((f) => [prefix + f, c ? c[f] ?? null : null]));
  return {
    send_credential_id: b.send_credential_id ?? null, ...cols('sender_', link),
    sender_same_address: link ? +sameText(link.email, b.address) : null, ...cols('own_sender_', own),
  };
}

/**
 * The staff-email send gate's statements (E1b, mailboxService senderRowsSql /
 * isSuperuser) over T = { email_credentials, mailboxes,
 * channel_grants, users }; null when `sql` is none of them. A string parameter
 * is demanded where the column is text: a fake cannot show what the engine does
 * with an array. tests/emailSendGate.mysql.test.js holds this model to the engine.
 */
function answerSenderGate(raw, p, T) {
  const sql = String(raw).replace(/\s+/g, ' ').trim();
  const same = sameText;
  const text = (v) => { if (typeof v !== 'string') throw new Error(`answerSenderGate: ${JSON.stringify(v)} reached a text column`); return v; };
  if (sql === SU_ROW) return [(T.users || []).filter((u) => Number(u.user) === Number(p[0])).map(({ user_auth, roles }) => ({ user_auth, roles }))];
  if (!sql.startsWith(SENDER_ROWS)) return null;
  const where = { 'ec.email = ?': (c) => same(c.email, text(p[3])), 'ec.id = ?': (c) => Number(c.id) === Number(p[3]), 'ec.bulk_ok = 0': (c) => !Number(c.bulk_ok || 0) };
  const pick = where[sql.slice(SENDER_ROWS.length).replace(/ ORDER BY ec\.id, m\.id$/, '')];
  if (!pick) throw new Error(`answerSenderGate: unknown predicate: ${sql}`);
  const rows = [];
  for (const c of T.email_credentials.filter(pick).sort((a, b) => a.id - b.id)) {
    const head = { id: c.id, email: c.email, from_name: c.from_name ?? null, bulk_ok: c.bulk_ok ?? 0 };
    const boxes = T.mailboxes.filter((m) => (m.send_credential_id != null && Number(m.send_credential_id) === Number(c.id)) || same(m.address, c.email)).sort((a, b) => a.id - b.id);
    if (!boxes.length) rows.push({ ...head, mailbox_id: null, same_address: null, can_send: null });
    for (const m of boxes) rows.push({ ...head, mailbox_id: m.id, same_address: same(m.address, c.email) ? 1 : 0, can_send: effectiveFor(T, p, m.id).can_send });
  }
  return [rows];
}

module.exports = { EG, EVERYONE, effectiveGrants, effectiveFor, answerGrantRead, answerSenderGate, SENDER_COLS, SENDER_JOINS, senderColumns };
