// tests/helpers/effectiveGrants.js
//
/**
 * The fake databases' half of mailboxService.EFFECTIVE_GRANTS (E1a): the
 * derived table every grant reader joins — a person's own channel_grants rows
 * and the Everyone row, one row per channel. EG is its exact text (the worlds
 * match statements by text, so an edit to the service's SQL makes them throw);
 * effectiveGrants() is what it answers. tests/channelEveryone.mysql.test.js
 * holds this model to the real engine.
 */
'use strict';

const EVERYONE = -1; // mailboxService.EVERYONE, frozen here with the text below

const EG = '( SELECT channel_id, MAX(can_read) AS can_read, MAX(can_send) AS can_send, '
  + 'MAX(IF(user = -1, 0, can_manage)) AS can_manage, MAX(IF(user = -1, 0, can_read)) AS own_read, MAX(IF(user = -1, 0, can_send)) AS own_send '
  + 'FROM channel_grants WHERE channel_type = ? AND (user = ? OR (user = -1 AND EXISTS ( '
  + "SELECT 1 FROM users WHERE users.user = ? AND users.user > 0 AND users.user_auth LIKE 'authorized%'))) GROUP BY channel_id)";

/** The rows for the derived table's three parameters [channel_type, user, user]. */
function effectiveGrants(T, [type, uid, uid2]) {
  if (uid !== uid2) throw new Error('effectiveGrants: the two user parameters differ');
  const u = (T.users || []).find((x) => Number(x.user) === Number(uid));
  const staff = !!u && Number(u.user) > 0 && /^authorized/i.test(String(u.user_auth));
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

module.exports = { EG, EVERYONE, effectiveGrants, effectiveFor, answerGrantRead };
