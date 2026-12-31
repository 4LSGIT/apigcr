// services/commTagService.js
//
/**
 * Tags on a conversation (migadu-native T2, mail; T3, phone). Fred, 2026-12-30: a tag is public
 * to everyone who can read the conversation, it sits on the CONVERSATION and
 * not on one message, there is one shared list for the firm and anyone may add
 * to it, on purpose. Not Gmail labels: gmail_labels is neither read nor
 * written here, and nothing goes back to a mail provider.
 *
 *   comm_tags        the list { name, colour key (lib/commTagPalette.js) }
 *   comm_tag_links   the tags a conversation carries now
 *   comm_tag_events  who put one on or took it off (append-only)
 *
 * A CONVERSATION is { kind, key }:
 *   'email'    mail_messages.thread_key as stored — what the hub groups by. The
 *              column has the same collation, so the engine decides which keys
 *              are one conversation; JS never compares two keys.
 *   'message'  mail_messages.id in digits: a message with no thread_key.
 *   'phone'    '<line_number>|<other_party>' of phone_event_log: one firm line and
 *              one outside number, as each line's own list shows them. Both are
 *              digits (phoneKey refuses anything else), so the bar is never part
 *              of either. The same number on two lines is two conversations;
 *              "All numbers" merges them and shows the tags of each.
 *
 * WHO MAY: the CALLER judges. This file takes a conversation its caller has
 * already shown the person may read (mail: mailReadService.loadVisible; phone:
 * phoneCommsService.resolveRead + loadConversation), and messages or lines its
 * caller has already scoped. Whoever can read it may put a tag on
 * and take anyone's off.
 *
 * WRITES say what happened: one transaction, serialized on the tag's own row,
 * and an event only for a real change. READS on a list or an open thread are
 * best effort, like the task lines (taskOriginService): a failed lookup leaves
 * the tags off, never the mail or the texts.
 */
'use strict';

const { PALETTE } = require('../lib/commTagPalette');
const { withTransaction, retryOnDeadlock } = require('../lib/withTransaction');
const dbLock = require('../lib/dbLock');
const { rowId } = require('./taskOriginService');

const NAME_MAX = 30;
const TAGS_MAX = 300;        // the whole list: nothing takes a tag off it yet, so a runaway client must not fill it
const HISTORY_MAX = 20;
const CREATE_WAIT_S = 5;     // how long one person's new tag waits for another's

const fail = (status, message) => Object.assign(new Error(message), { status });
const text = (v) => (v == null || String(v).trim() === '' ? null : String(v).trim());
const person = (id, name, initials) => ({ id: Number(id), name: text(name), initials: text(initials) });

/** A tag id from a request → a number; anything that is not one positive whole number is a 400. */
function tagId(v) {
  const id = rowId(v);
  if (id === null) throw fail(400, 'tag_id must be a positive whole number');
  return id;
}

// general_ci gives every character above U+FFFF one weight, so any two of them would be one name.
const ASTRAL = /[\u{10000}-\u{10FFFF}]/u;
// The pictures below U+FFFF (a sun, a red heart), and the keycap that turns the digit before it into one.
const PICTURE = /[\p{Extended_Pictographic}\u20E3]/u;
// Zero-width, bidi, joiners, variation selectors and fillers, and the blank braille pattern, which is drawn as nothing.
const HIDDEN = /[\p{Default_Ignorable_Code_Point}\u2800]/u;

function cleanName(v) {
  if (typeof v !== 'string') throw fail(400, 'name must be text');
  const name = v.normalize('NFC').trim().replace(/\p{Zs}+/gu, ' ');
  if (!name) throw fail(400, 'a tag needs a name');
  // Nothing takes a tag off the list, so a name that shows as another one, or as nothing, would stay for good.
  if (ASTRAL.test(name) || PICTURE.test(name)) throw fail(400, 'Tag names are plain text: no emoji, picture symbols or rare characters.');
  if (HIDDEN.test(name)) throw fail(400, 'a tag name cannot hold hidden characters');
  if (/[\p{C}\p{Zl}\p{Zp}]/u.test(name)) throw fail(400, 'a tag name is one line of plain text');
  if (!/[\p{L}\p{N}\p{P}\p{S}]/u.test(name)) throw fail(400, 'a tag name needs a character that can be seen');
  if (name.length > NAME_MAX) throw fail(400, `a tag name has at most ${NAME_MAX} characters`);
  return name;
}

// ─────────────────────────────────────────────────────────────────────────────
// The list
// ─────────────────────────────────────────────────────────────────────────────

async function listTags(db) {
  const [rows] = await db.query('SELECT id, name, colour FROM comm_tags ORDER BY name, id');
  return rows.map((r) => ({ id: Number(r.id), name: String(r.name), colour: r.colour }));
}

/** Add a tag to the shared list. A name already there (whatever its case) is a 409 that names it, never a second tag. */
async function createTag(db, userId, body) {
  const { name: rawName, colour } = body && typeof body === 'object' ? body : {};
  const name = cleanName(rawName);
  if (typeof colour !== 'string' || !PALETTE.includes(colour)) throw fail(400, `colour must be one of ${PALETTE.join(', ')}`);
  return oneAtATime(db, async (conn) => {
    const [[{ n }]] = await conn.query('SELECT COUNT(*) AS n FROM comm_tags');
    if (Number(n) >= TAGS_MAX) throw fail(409, `The tag list is full (${TAGS_MAX}). Use one that is there.`);
    try {
      const [r] = await conn.query('INSERT INTO comm_tags (name, colour, created_by) VALUES (?, ?, ?)', [name, colour, Number(userId)]);
      return { id: Number(r.insertId), name, colour };
    } catch (err) {
      if (!err || err.code !== 'ER_DUP_ENTRY') throw err;
      const [[there]] = await conn.query('SELECT name FROM comm_tags WHERE name = ?', [name]);
      throw fail(409, `There is already a tag "${there ? there.name : name}". Pick it from the list.`);
    }
  });
}

/**
 * Creates go one after another, so the count above still holds at the INSERT. No
 * transaction: the INSERT is committed before the name is given back. A
 * connection that may still hold the name is dropped, never reused.
 */
async function oneAtATime(db, fn) {
  const conn = await db.getConnection();
  let discard = false;
  try {
    let lock;
    try { lock = await dbLock.acquire(conn, 'comm_tags_create', CREATE_WAIT_S); } catch (err) { discard = !!(err && err.dbLockMayBeHeld); throw err; }
    if (!lock.granted) throw fail(409, 'Other tags are being added right now. Try again.');
    try { return await fn(conn); } finally {
      await dbLock.release(conn, lock).catch((err) => { discard = true; console.warn('[commTags] lock release failed:', err && err.code, err && err.message); });
    }
  } finally {
    if (discard) conn.destroy(); else conn.release();
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// A conversation's tags
// ─────────────────────────────────────────────────────────────────────────────

/** The conversation a message belongs to → { kind, key }. The caller has already shown the person may read the message. */
async function conversationOfMail(db, messageId) {
  const [[m]] = await db.query('SELECT id, thread_key FROM mail_messages WHERE id = ? LIMIT 1', [Number(messageId)]);
  if (!m) throw fail(404, 'Message not found');
  return text(m.thread_key) === null ? { kind: 'message', key: String(m.id) } : { kind: 'email', key: String(m.thread_key) };
}

/** One phone conversation's key. The ONE place JS builds it; PHONE_TAG_JOIN is the same rule in SQL. */
function phoneKey(lineNumber, party) {
  if (!/^\d+$/.test(String(lineNumber)) || !/^\d+$/.test(String(party))) throw new Error('a phone conversation is two numbers in digits');
  return `${lineNumber}|${party}`;
}
/** The conversation of a stored event, { line_number, other_party }. The caller has already shown the person may read the line. */
const conversationOfPhone = (event) => ({ kind: 'phone', key: phoneKey(event.line_number, event.other_party) });

/**
 * Put a tag on, or take it off → { changed }. The tag's own row is locked first: it
 * proves the tag exists, and two people changing one tag at once go one after
 * the other. Already so = no change, no event, and set_by stays the first person's.
 */
function change(db, conv, rawTagId, userId, on) {
  const id = tagId(rawTagId);
  const uid = Number(userId);
  return retryOnDeadlock(() => withTransaction(db, async (conn) => {
    const [[tag]] = await conn.query('SELECT id FROM comm_tags WHERE id = ? FOR UPDATE', [id]);
    if (!tag) throw fail(404, 'There is no such tag');
    const [r] = on
      ? await conn.query('INSERT IGNORE INTO comm_tag_links (kind, conv_key, tag_id, set_by) VALUES (?, ?, ?, ?)', [conv.kind, conv.key, id, uid])
      : await conn.query('DELETE FROM comm_tag_links WHERE kind = ? AND conv_key = ? AND tag_id = ?', [conv.kind, conv.key, id]);
    const changed = Number(r.affectedRows) === 1;
    if (changed) {
      await conn.query('INSERT INTO comm_tag_events (kind, conv_key, tag_id, action, user) VALUES (?, ?, ?, ?, ?)', [conv.kind, conv.key, id, on ? 'set' : 'removed', uid]);
    }
    return { changed };
  }));
}
const setTag = (db, conv, id, userId) => change(db, conv, id, userId, true);
const removeTag = (db, conv, id, userId) => change(db, conv, id, userId, false);

const shape = (r) => ({ id: Number(r.tag_id), name: String(r.name), colour: r.colour, by: person(r.set_by, r.user_name, r.user_initials), at: r.set_at });

/** What a conversation carries, and its last changes, newest first. */
async function ofConversation(db, conv) {
  const [tags] = await db.query(
    `SELECT t.id AS tag_id, t.name, t.colour, tl.set_by, tl.set_at, u.user_name, u.user_initials
       FROM comm_tag_links tl
       JOIN comm_tags t ON t.id = tl.tag_id
       LEFT JOIN users u ON u.user = tl.set_by
      WHERE tl.kind = ? AND tl.conv_key = ?
      ORDER BY t.name, t.id`, [conv.kind, conv.key]);
  const [events] = await db.query(
    `SELECT e.action, e.at, e.user, t.name, u.user_name, u.user_initials
       FROM comm_tag_events e
       LEFT JOIN comm_tags t ON t.id = e.tag_id
       LEFT JOIN users u ON u.user = e.user
      WHERE e.kind = ? AND e.conv_key = ?
      ORDER BY e.id DESC LIMIT ?`, [conv.kind, conv.key, HISTORY_MAX]);
  return {
    tags: tags.map(shape),
    history: events.map((e) => ({ action: e.action, tag: text(e.name), by: person(e.user, e.user_name, e.user_initials), at: e.at })),
  };
}

// A message with no thread_key is found by its id; the CAST is written with the column's own
// character set and collation, or the key cannot be probed.
const NO_KEY = "(m.thread_key IS NULL OR m.thread_key = '')";
const ID_KEY = 'CAST(m.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_general_ci';
const OF_MAIL_COLS = 'm.id AS mail_id, t.id AS tag_id, t.name AS name, t.colour, tl.set_by, tl.set_at, u.user_name, u.user_initials';
const OF_MAIL_JOINS = 'JOIN comm_tags t ON t.id = tl.tag_id LEFT JOIN users u ON u.user = tl.set_by';

/** The tags of these messages' conversations → Map(message id → tags, by name). One statement, however many messages. */
async function tagsOfMail(db, ids) {
  const out = new Map(ids.map((id) => [Number(id), []]));
  if (!ids.length) return out;
  const [rows] = await db.query(
    `SELECT ${OF_MAIL_COLS} FROM mail_messages m
       JOIN comm_tag_links tl ON tl.kind = 'email' AND tl.conv_key = m.thread_key ${OF_MAIL_JOINS}
      WHERE m.id IN (?)
     UNION ALL
     SELECT ${OF_MAIL_COLS} FROM mail_messages m
       JOIN comm_tag_links tl ON tl.kind = 'message' AND tl.conv_key = ${ID_KEY} ${OF_MAIL_JOINS}
      WHERE m.id IN (?) AND ${NO_KEY}
     ORDER BY name, tag_id`,
    [ids, ids]
  );
  for (const r of rows) out.get(Number(r.mail_id)).push(shape(r));
  return out;
}

// The mail list's "tag = X", one scalar subquery per walked row and never an EXISTS
// (mailReadService's note above CLIENT_WHERE). Two bound values: the tag id, twice.
const MAIL_TAG_WHERE = `(0 < (SELECT COUNT(*) FROM comm_tag_links tl WHERE tl.kind = 'email' AND tl.conv_key = m.thread_key AND tl.tag_id = ?)
     OR (${NO_KEY} AND 0 < (SELECT COUNT(*) FROM comm_tag_links tl WHERE tl.kind = 'message' AND tl.conv_key = ${ID_KEY} AND tl.tag_id = ?)))`;

/** The tags on these phone conversations, by name, then the first put on first. One statement, however many conversations. */
async function tagsOfPhone(db, keys) {
  if (!keys.length) return [];
  const [rows] = await db.query(
    `SELECT tl.conv_key, t.id AS tag_id, t.name, t.colour, tl.set_by, tl.set_at, u.user_name, u.user_initials
       FROM comm_tag_links tl
       JOIN comm_tags t ON t.id = tl.tag_id
       LEFT JOIN users u ON u.user = tl.set_by
      WHERE tl.kind = 'phone' AND tl.conv_key IN (?)
      ORDER BY t.name, t.id, tl.set_at, tl.conv_key`,
    [keys]
  );
  return rows.map((r) => ({ key: String(r.conv_key), tag: shape(r) }));
}
/**
 * One number's tags over `lines` ([{ id, number }], lines the caller's reader may
 * read AND the number has used), each tag once: who put it on first and when,
 * and `line_ids`, the lines it is on.
 */
function overLines(found, party, lines) {
  const lineOf = new Map(lines.map((l) => [phoneKey(l.number, party), l.id]));
  const out = new Map();
  for (const { key, tag } of found) {
    if (!lineOf.has(key)) continue;
    if (!out.has(tag.id)) out.set(tag.id, { ...tag, line_ids: [] });
    out.get(tag.id).line_ids.push(lineOf.get(key));
  }
  return [...out.values()];
}

// The phone lists' "tag = X": the conversation of each event the list reads, then the groups
// that hold one with the tag. In All numbers a number shows when ANY pair the list counts has
// it, and its other lines still count. One bound value, before the WHERE's.
const PHONE_TAG_JOIN = " LEFT JOIN comm_tag_links tl ON tl.kind = 'phone' AND tl.conv_key = CONCAT(line_number, '|', other_party) AND tl.tag_id = ?";
const PHONE_TAG_HAVING = 'COUNT(tl.tag_id) > 0';

async function bestEffort(what, fn) {
  try { await fn(); } catch (err) {
    console.warn(`[commTags] ${what} unavailable:`, err && err.code ? err.code : '', err && err.message);
  }
}

/** The mail list's rows: each gets `tags` ([{ id, name, colour }], possibly empty). */
function onList(db, messages) {
  return bestEffort('the tags of the mail list', async () => {
    const found = await tagsOfMail(db, messages.map((m) => Number(m.id)));
    for (const m of messages) m.tags = found.get(Number(m.id)).map(({ id, name, colour }) => ({ id, name, colour }));
  });
}
/** An open conversation (its messages are one conversation): gets `tags`, each with who put it on and when. */
function onThread(db, out) {
  return bestEffort('the tags of a conversation', async () => {
    const id = Number(out.messages[0].id);
    out.tags = (await tagsOfMail(db, [id])).get(id);
  });
}

/**
 * The phone lists' conversations: each gets `tags` ([{ id, name, colour, line_ids }]).
 * `linesOf(row)` = the lines the row merges, [{ id, number }]: one in a line's
 * own list, those the reader may read and the number used in All numbers.
 */
function onPhoneList(db, conversations, linesOf) {
  return bestEffort('the tags of the phone list', async () => {
    const at = conversations.map((c) => ({ c, lines: linesOf(c) }));
    const found = await tagsOfPhone(db, at.flatMap(({ c, lines }) => lines.map((l) => phoneKey(l.number, c.other_party))));
    for (const { c, lines } of at) c.tags = overLines(found, c.other_party, lines).map(({ id, name, colour, line_ids }) => ({ id, name, colour, line_ids }));
  });
}
/** An open phone conversation (`out.other_party`) over `lines`: gets `tags`, each with who, when and on which lines. */
function onPhoneThread(db, out, lines) {
  return bestEffort('the tags of a phone conversation', async () => {
    out.tags = overLines(await tagsOfPhone(db, lines.map((l) => phoneKey(l.number, out.other_party))), out.other_party, lines);
  });
}

module.exports = {
  NAME_MAX, TAGS_MAX, HISTORY_MAX, PALETTE, MAIL_TAG_WHERE, PHONE_TAG_JOIN, PHONE_TAG_HAVING,
  tagId, listTags, createTag, conversationOfMail, conversationOfPhone, setTag, removeTag, ofConversation, onList, onThread, onPhoneList, onPhoneThread,
};
