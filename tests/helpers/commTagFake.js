// tests/helpers/commTagFake.js
//
/**
 * services/commTagService.js's own statements for the fake worlds (mail:
 * mailboxS2World, phone: phoneSPHWorld): the shared list, one conversation's
 * tags and history, put on and take off. Matched by exact normalized text over
 * W.T.comm_tags / comm_tag_links / comm_tag_events. What joins tags to messages
 * or to phone events stays in the world that has them. `W.tagLockAnswer` /
 * `W.tagReleaseAnswer` script the create lock.
 */
'use strict';

const ci = (a, b) => a != null && b != null && String(a).toLowerCase() === String(b).toLowerCase();
const clone = (v) => structuredClone(v);

/** Links as the service reads them back: the tag, and who put it on. */
const rowsOf = (T, links) => links.map(l => {
  const t = T.comm_tags.find(x => x.id === l.tag_id); const u = T.users.find(x => x.user === l.set_by) || {};
  return { tag_id: t.id, name: t.name, colour: t.colour, set_by: l.set_by, set_at: l.set_at, user_name: u.user_name || null, user_initials: u.user_initials || null };
}).sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.tag_id - b.tag_id);

/** → a mysql2 answer, or null when the statement is not one of these. */
function answerTags(sql, p, W) {
  const { T } = W;
  const tagRows = (links) => rowsOf(T, links);
  if (sql === 'SELECT id, name, colour FROM comm_tags ORDER BY name, id') {
    return [clone(T.comm_tags).sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase())).map(({ id, name, colour }) => ({ id, name, colour }))];
  }
  if (/^SELECT GET_LOCK\(/.test(sql) && p[0] === 'comm_tags_create') {
    if (W.tagLockAnswer instanceof Error) throw W.tagLockAnswer;
    return [[{ got: W.tagLockAnswer === undefined ? 1 : W.tagLockAnswer }]];
  }
  if (/^SELECT RELEASE_LOCK\(/.test(sql) && p[0] === 'comm_tags_create') return [[{ r: W.tagReleaseAnswer === undefined ? 1 : W.tagReleaseAnswer }]];
  if (sql === 'SELECT COUNT(*) AS n FROM comm_tags') return [[{ n: T.comm_tags.length }]];
  if (sql === 'SELECT name FROM comm_tags WHERE name = ?') return [T.comm_tags.filter(t => ci(t.name, p[0])).map(t => ({ name: t.name }))];
  if (sql === 'INSERT INTO comm_tags (name, colour, created_by) VALUES (?, ?, ?)') {
    if (T.comm_tags.some(t => ci(t.name, p[0]))) throw Object.assign(new Error('Duplicate entry'), { code: 'ER_DUP_ENTRY' });
    const id = Math.max(0, ...T.comm_tags.map(t => t.id)) + 1;
    T.comm_tags.push({ id, name: p[0], colour: p[1], created_by: p[2] });
    return [{ affectedRows: 1, insertId: id }];
  }
  if (sql === 'SELECT id FROM comm_tags WHERE id = ? FOR UPDATE') return [T.comm_tags.filter(t => t.id === p[0]).map(t => ({ id: t.id }))];
  if (sql === 'INSERT IGNORE INTO comm_tag_links (kind, conv_key, tag_id, set_by) VALUES (?, ?, ?, ?)') {
    if (T.comm_tag_links.some(l => l.kind === p[0] && ci(l.conv_key, p[1]) && l.tag_id === p[2])) return [{ affectedRows: 0 }];
    T.comm_tag_links.push({ kind: p[0], conv_key: p[1], tag_id: p[2], set_by: p[3], set_at: new Date() });
    return [{ affectedRows: 1 }];
  }
  if (sql === 'DELETE FROM comm_tag_links WHERE kind = ? AND conv_key = ? AND tag_id = ?') {
    const n = T.comm_tag_links.length;
    T.comm_tag_links = T.comm_tag_links.filter(l => !(l.kind === p[0] && ci(l.conv_key, p[1]) && l.tag_id === p[2]));
    return [{ affectedRows: n - T.comm_tag_links.length }];
  }
  if (sql === 'INSERT INTO comm_tag_events (kind, conv_key, tag_id, action, user) VALUES (?, ?, ?, ?, ?)') {
    T.comm_tag_events.push({ id: T.comm_tag_events.length + 1, kind: p[0], conv_key: p[1], tag_id: p[2], action: p[3], user: p[4], at: new Date() });
    return [{ affectedRows: 1, insertId: T.comm_tag_events.length }];
  }
  if (sql === 'SELECT t.id AS tag_id, t.name, t.colour, tl.set_by, tl.set_at, u.user_name, u.user_initials FROM comm_tag_links tl JOIN comm_tags t ON t.id = tl.tag_id LEFT JOIN users u ON u.user = tl.set_by WHERE tl.kind = ? AND tl.conv_key = ? ORDER BY t.name, t.id') {
    return [tagRows(T.comm_tag_links.filter(l => l.kind === p[0] && ci(l.conv_key, p[1])))];
  }
  if (sql === 'SELECT e.action, e.at, e.user, t.name, u.user_name, u.user_initials FROM comm_tag_events e LEFT JOIN comm_tags t ON t.id = e.tag_id LEFT JOIN users u ON u.user = e.user WHERE e.kind = ? AND e.conv_key = ? ORDER BY e.id DESC LIMIT ?') {
    return [T.comm_tag_events.filter(e => e.kind === p[0] && ci(e.conv_key, p[1])).reverse().slice(0, p[2]).map(e => {
      const u = T.users.find(x => x.user === e.user) || {};
      return { action: e.action, at: e.at, user: e.user, name: (T.comm_tags.find(t => t.id === e.tag_id) || {}).name || null, user_name: u.user_name || null, user_initials: u.user_initials || null };
    })];
  }
  return null;
}

module.exports = { answerTags, rowsOf };
