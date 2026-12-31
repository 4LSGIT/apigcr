// tests/helpers/mailboxS2World.js
//
/**
 * Test world for the mailbox S2 suites (tests/mailboxS2.*.test.js).
 *
 *   makeWorld()   stateful fake MySQL: the exact statements
 *                 services/mailbox/mailReadService.js, the mailboxService grant
 *                 resolution it calls, and the logService paths case-link uses
 *                 issue — evaluated against stored rows. Unknown statements
 *                 THROW, so a new or edited query shows up as a failing test,
 *                 never as a silent empty result. Same contract as
 *                 tests/helpers/mailboxS1World.js.
 *
 * FIDELITY THAT MATTERS (each verified against MySQL 8.0 with ref/database.sql
 * loaded — see tests/mailboxS2.mysql.test.js, the real-engine twin):
 *   - The mixed-inbox list is parsed, not matched: one branch per mailbox,
 *     each WHERE fragment recognized by its exact text and applied as a
 *     predicate in parameter order. An unrecognized fragment throws.
 *   - LIKE is MySQL's: '%' / '_' wildcards, '\' escapes the next character
 *     (sql_mode has no NO_BACKSLASH_ESCAPES), case-insensitive (general_ci).
 *   - ORDER BY date DESC puts NULL dates LAST (NULL sorts first ascending).
 *   - Comparisons on folder / thread_key / message_id are case-insensitive.
 *   - JSON columns come back parsed and DATETIMEs as Date (mysql2, timezone Z).
 *   - users.roles is a SET: a comma-separated string, '' when empty.
 *   - INSERT IGNORE counts only the rows it inserted.
 *   - Transactions snapshot at BEGIN and restore on ROLLBACK.
 *   - The list's scope predicates (mailReadService.scopeWhere) are parsed by ONE
 *     function shared by the list and the filtered bulk mark-read, so the two
 *     can only agree if the service builds them from the same fragments.
 *   - `NOW() - INTERVAL ? MINUTE` is evaluated against Date.now(); rows'
 *     ingested_at defaults to their `date` (old mail — outside any grace).
 *   - ALIAS SLICES (S3-R): the alias list branch, the scope DISJUNCTION
 *     (thread / related / first-seen / bulk mark-read), the per-slice
 *     summary / mark-all / view-count statements and the slice fragments
 *     (ALIAS_FRAG / ALIAS_SENT_FRAG / ALIAS_INBOX_FRAG) are parsed like
 *     everything else — exact texts, params in order; the label MEMBER OF is
 *     exact and case-sensitive, the address REGEXPs case-blind (ICU), a NULL
 *     From matching nothing (REGEXP on NULL), mirroring the engine
 *     (tests/mailboxS3R.mysql.test.js holds it to that).
 *   - mail_messages.in_inbox (S2-L) is the generated column's expression in JS:
 *     folder INBOX (case-blind) OR the gmail_labels array holds exactly
 *     "\Inbox" (case-sensitive, like JSON MEMBER OF) — the engine's edge
 *     matrix in tests/mailboxS2.mysql.test.js holds the world to it. A list
 *     branch must FORCE the (mailbox_id, in_inbox, date) index exactly when
 *     it scopes to the Inbox (else this world throws).
 */

'use strict';

const { EG, effectiveGrants, effectiveFor, answerGrantRead, SENDER_COLS, SENDER_JOINS, senderColumns } = require('./effectiveGrants');
const { SHARED_READER } = require('../../lib/mailReadState');

const norm = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const ci = (a, b) => a != null && b != null && String(a).toLowerCase() === String(b).toLowerCase();
const clone = (v) => structuredClone(v);

const LIST_COLS = 'm.id, m.mailbox_id, m.folder, m.gmail_labels, m.in_inbox, m.message_id, m.thread_key, m.from_addr, m.to_addrs, m.cc_addrs, ' +
  'm.subject, m.date, m.snippet, m.attachments, m.log_id, (rs.message_fk IS NULL) AS unread, (l.log_id IS NOT NULL) AS log_live, ' +
  'c.case_id AS case_id, c.case_number AS case_number, c.case_number_full AS case_number_full';
const FULL_COLS = 'm.id, m.mailbox_id, m.folder, m.uid, m.gmail_labels, m.in_inbox, m.message_id, m.in_reply_to, m.thread_key, m.provider_id, ' +
  'm.from_addr, m.to_addrs, m.cc_addrs, m.subject, m.date, m.snippet, m.body_text, m.body_html, ' +
  'm.attachments, m.flags, m.log_id, (rs.message_fk IS NULL) AS unread, (l.log_id IS NOT NULL) AS log_live, ' +
  'c.case_id AS case_id, c.case_number AS case_number, c.case_number_full AS case_number_full';
// S2P: the log-status twin fetch (store-wide copies of the page's emails)
const TWIN_COLS = 'm.id, m.mailbox_id, m.folder, m.uid, m.message_id, m.provider_id, m.log_id, ' +
  '(l.log_id IS NOT NULL) AS log_live, ' +
  'c.case_id AS case_id, c.case_number AS case_number, c.case_number_full AS case_number_full';
const JOINS = 'LEFT JOIN mail_read_state rs ON rs.user = ? AND rs.message_fk = m.id ' +
  'LEFT JOIN log l ON l.log_id = m.log_id ' +
  "LEFT JOIN cases c ON l.log_about_type = 'case' AND c.case_id = l.log_about_id";
const ALIAS_LIST_COLS = LIST_COLS.replace('m.mailbox_id', '? AS mailbox_id');

/** MySQL LIKE (default '\' escape, case-insensitive) → RegExp. */
function likeToRegExp(pattern) {
  let re = '';
  const s = String(pattern);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '\\' && i + 1 < s.length) { re += s[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); continue; }
    if (ch === '%') { re += '[\\s\\S]*'; continue; }
    if (ch === '_') { re += '[\\s\\S]'; continue; }
    re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i');
}
const like = (v, p) => v != null && likeToRegExp(p).test(String(v));

/** A MySQL (ICU) REGEXP as the engine runs it on a general_ci column: case-blind; POSIX classes → JS. */
const icu = (p) => new RegExp(String(p).replace(/\[:space:\]/g, '\\s'), 'i');

// mailReadService.scopeWhere's client_only / has_files fragments, verbatim
// (whitespace-normalized like every statement). The world evaluates the SAME
// semantics in JS; tests/mailboxS2.mysql.test.js proves them on the engine.
const ADDR_TOKEN = `'[^[:space:]<>,;:"()]+@[^[:space:]<>,;:"()]+'`;
const CLIENT_RECIPIENTS = 5;
const JT = 'CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci';
const CLIENT_FRAG = norm(`0 < (SELECT COUNT(*) FROM JSON_TABLE(JSON_ARRAY(SUBSTRING_INDEX(SUBSTRING_INDEX(m.from_addr, '<', -1), '>', 1), ${
  Array.from({ length: CLIENT_RECIPIENTS }, (_, i) => `REGEXP_SUBSTR(CONCAT_WS(',', m.to_addrs, m.cc_addrs), ${ADDR_TOKEN}, 1, ${i + 1})`).join(', ')}),
  '$[*]' COLUMNS (addr VARCHAR(255) ${JT} PATH '$')) x
  JOIN contact_emails ce ON ce.email = x.addr AND ce.end_date IS NULL
  JOIN case_relate cr ON cr.case_relate_client_id = ce.contact_id AND cr.case_relate_type IN (?)
  WHERE ce.email NOT REGEXP ?
  AND NOT EXISTS (SELECT 1 FROM mailboxes mb WHERE mb.address = ce.email))`);
const FILES_FRAG = norm(`0 < (SELECT COUNT(*) FROM JSON_TABLE(m.attachments, '$[*]' COLUMNS (
  part VARCHAR(64) ${JT} PATH '$.part', mime VARCHAR(255) ${JT} PATH '$.mime', cid VARCHAR(512) ${JT} PATH '$.cid')) a
  WHERE a.part IS NOT NULL
  AND NOT (COALESCE(a.mime, '') LIKE 'image/%' AND COALESCE(a.cid, '') <> ''
  AND (LOCATE(CONCAT('cid:', REGEXP_REPLACE(a.cid, '^<|>$', '')), COALESCE(m.body_html, '')) > 0
  OR LOCATE(CONCAT('cid:', REPLACE(REGEXP_REPLACE(a.cid, '^<|>$', ''), '@', '%40')), COALESCE(m.body_html, '')) > 0)))`);
const ADDR_TOKEN_RE = /[^\s<>,;:"()]+@[^\s<>,;:"()]+/g;

// mailReadService's ALIAS SLICE fragments (S3-R), verbatim (normalized).
const ALIAS_FRAG = norm(`(? MEMBER OF (m.gmail_labels)
  OR ((m.from_addr LIKE ? OR m.to_addrs LIKE ? OR m.cc_addrs LIKE ?)
  AND CONCAT_WS(',', m.from_addr, m.to_addrs, m.cc_addrs) REGEXP ?))`);
const ALIAS_SENT_FRAG = 'm.from_addr REGEXP ?';
const ALIAS_INBOX_FRAG = '(m.from_addr IS NULL OR NOT (m.from_addr REGEXP ?))';
/** ALIAS_SENT_FRAG row by row: the From alone against the pinned pattern; NULL From never matches. */
const fromHit = (m, re) => m.from_addr != null && re.test(String(m.from_addr));

/** 'YYYY-MM-DD HH:MM:SS' (UTC, as the service binds) | Date → epoch ms. */
function ms(v) {
  if (v == null) return null;
  if (v instanceof Date) return v.getTime();
  const s = String(v);
  return Date.parse(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s) ? `${s.replace(' ', 'T')}Z` : s);
}

function parseJsonCol(v) {
  if (v == null) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch (_) { return v; }
}

/** mail_messages.in_inbox, as the generated column computes it (S2-L). */
function inInbox(m) {
  if (ci(m.folder, 'INBOX')) return 1;
  const l = parseJsonCol(m.gmail_labels);
  // MEMBER OF treats a scalar document as a one-element array
  return (Array.isArray(l) ? l : [l]).some(x => x === '\\Inbox') ? 1 : 0;
}

/** DESC on date with NULL last, then id DESC — MySQL's order for the list. */
function cmpDesc(a, b) {
  const da = ms(a.date);
  const dbb = ms(b.date);
  if (da == null && dbb != null) return 1;
  if (da != null && dbb == null) return -1;
  if (da != null && dbb != null && da !== dbb) return dbb - da;
  return Number(b.id) - Number(a.id);
}
function cmpAsc(a, b) { return -cmpDesc(a, b); }

const TASKS_OF_MAIL = "SELECT src.mail_id, t.task_id, t.task_title, t.task_status, DATE_FORMAT(t.task_due, '%Y-%m-%d') AS due, t.task_to, u.user_name FROM (SELECT task_id, task_origin_id AS mail_id FROM tasks WHERE task_origin_type = 'email' AND task_origin_id IN (?) UNION SELECT task_id, CAST(task_link_id AS UNSIGNED) FROM tasks WHERE task_link_type = 'email' AND task_link_id IN (?)) src JOIN tasks t ON t.task_id = src.task_id LEFT JOIN users u ON u.user = t.task_to WHERE t.task_status <> 'Deleted'";

// services/commTagService.js, verbatim (normalized): the tags of a page's conversations, and the list's "tag = X".
const NO_KEY = "(m.thread_key IS NULL OR m.thread_key = '')";
const ID_KEY = 'CAST(m.id AS CHAR CHARACTER SET utf8mb4) COLLATE utf8mb4_general_ci';
const TAG_COLS = 'm.id AS mail_id, t.id AS tag_id, t.name AS name, t.colour, tl.set_by, tl.set_at, u.user_name, u.user_initials';
const TAG_JOINS = 'JOIN comm_tags t ON t.id = tl.tag_id LEFT JOIN users u ON u.user = tl.set_by';
const TAGS_OF_MAIL = `SELECT ${TAG_COLS} FROM mail_messages m JOIN comm_tag_links tl ON tl.kind = 'email' AND tl.conv_key = m.thread_key ${TAG_JOINS} WHERE m.id IN (?) UNION ALL SELECT ${TAG_COLS} FROM mail_messages m JOIN comm_tag_links tl ON tl.kind = 'message' AND tl.conv_key = ${ID_KEY} ${TAG_JOINS} WHERE m.id IN (?) AND ${NO_KEY} ORDER BY name, tag_id`;
const TAG_FRAG = `(0 < (SELECT COUNT(*) FROM comm_tag_links tl WHERE tl.kind = 'email' AND tl.conv_key = m.thread_key AND tl.tag_id = ?) OR (${NO_KEY} AND 0 < (SELECT COUNT(*) FROM comm_tag_links tl WHERE tl.kind = 'message' AND tl.conv_key = ${ID_KEY} AND tl.tag_id = ?)))`;

function makeWorld() {
  const T = {
    users: [],
    mailboxes: [],
    channel_grants: [],
    mail_messages: [],
    mail_read_state: [],
    inbox_views: [],
    log: [],
    cases: [],
    email_ingest_executions: [],
    mail_image_senders: [],
    contacts: [],
    contact_emails: [],
    case_relate: [],
    mail_sends: [],
    tasks: [],
    comm_tags: [], comm_tag_links: [], comm_tag_events: [],
  };
  const seq = { channel_grants: 0, inbox_views: 0, log: 0, email_ingest_executions: 0, mail_image_senders: 0, contact_emails: 0, case_relate: 0, mail_sends: 0 };
  const statements = [];
  let snapshot = null;

  // ── seeding helpers ──
  const W = {
    T,
    statements,
    user(user, { auth = 'authorized', roles = '' } = {}) {
      T.users.push({ user, username: `u${user}`, user_name: `User ${user}`, user_initials: `U${user}`, user_auth: auth, roles });
      return user;
    },
    mailbox(id, over = {}) {
      T.mailboxes.push({
        id, address: `box${id}@firm.test`, domain: 'firm.test', display_name: null, color: null, active: 1,
        ingest_folders: JSON.stringify({ INBOX: { emit_to_rules: true } }),
        ingest_state: JSON.stringify({ INBOX: { uidvalidity: 1, last_uid: 1000 } }),
        ...over,
      });
      return id;
    },
    grant(user, mailboxId, { read = 1, send = 0, manage = 0 } = {}) {
      T.channel_grants.push({
        id: ++seq.channel_grants, user, channel_type: 'mailbox', channel_id: mailboxId,
        can_read: read, can_send: send, can_manage: manage, granted_by: 6,
      });
    },
    message(id, over = {}) {
      const row = {
        id, mailbox_id: 1, folder: 'INBOX', uid: id, message_id: `m${id}@x.test`, provider_id: null, gmail_labels: null,
        in_reply_to: null, thread_key: `m${id}@x.test`, from_addr: `Sender ${id} <s${id}@outside.test>`,
        to_addrs: 'box1@firm.test', cc_addrs: null, subject: `Subject ${id}`,
        date: new Date(Date.UTC(2026, 9, 1, 12, 0, 0) + id * 60_000), snippet: `snippet ${id}`,
        body_text: `text ${id}`, body_html: `<p>html ${id}</p>`, attachments: '[]', flags: '', log_id: null,
        ...over,
      };
      if (row.date != null && !(row.date instanceof Date)) row.date = new Date(ms(row.date));
      if (row.ingested_at === undefined) row.ingested_at = row.date ? new Date(row.date) : new Date(Date.UTC(2026, 9, 1));
      else if (row.ingested_at != null && !(row.ingested_at instanceof Date)) row.ingested_at = new Date(ms(row.ingested_at));
      T.mail_messages.push(row);
      return id;
    },
    caseRow(case_id, case_number, case_number_full = null, over = {}) {
      T.cases.push({ case_id, case_number, case_number_full, case_type: 'BK', case_stage: 'Open', case_status: 'New', case_open_date: null, ...over });
    },
    /** A contact with active (or, via over.end_date, ended) email rows. */
    contact(contact_id, name, emails = [], { kind = 'person', ended = [] } = {}) {
      T.contacts.push({ contact_id, contact_name: name, contact_kind: kind });
      for (const e of emails) T.contact_emails.push({ id: ++seq.contact_emails, contact_id, email: e, end_date: null });
      for (const e of ended) T.contact_emails.push({ id: ++seq.contact_emails, contact_id, email: e, end_date: new Date('2025-01-01') });
      return contact_id;
    },
    relate(case_id, contact_id, type = 'Primary') {
      T.case_relate.push({ case_relate_id: ++seq.case_relate, case_relate_case_id: case_id, case_relate_client_id: contact_id, case_relate_type: type });
    },
    trust(user, address) {
      T.mail_image_senders.push({ id: ++seq.mail_image_senders, user, address, created_at: new Date('2026-10-09T10:00:00Z') });
    },
    logRow(over = {}) {
      const id = over.log_id || ++seq.log;
      seq.log = Math.max(seq.log, id);
      T.log.push({ log_id: id, log_type: 'email', log_date: new Date(), log_link: '', log_link_type: 'email', log_link_id: 'x@y.test',
        log_about_type: null, log_about_id: null, log_by: 0, log_data: '{}', log_extra: null, log_from: null, log_to: null,
        log_subject: null, log_message: '', log_direction: 'incoming', ...over });
      return id;
    },
    /** An email_ingest_executions row (another source's pipeline run). */
    execution(over = {}) {
      const row = { id: ++seq.email_ingest_executions, source_id: 1, message_id: null, status: 'logged', log_id: null, ...over };
      T.email_ingest_executions.push(row);
      return row.id;
    },
    /** A mail_sends row (S2P hub-send attribution). */
    send(over = {}) {
      const row = { id: ++seq.mail_sends, mailbox_id: 1, user: 6, message_id: null, provider_id: null,
        email_log_id: null, case_id: null, case_link_state: null, case_log_id: null,
        sent_at: new Date('2026-10-12T12:00:00Z'), ...over };
      T.mail_sends.push(row);
      return row.id;
    },
    /** `user` opened it: their own row, and the shared one that makes it read for everyone. */
    read(user, message_fk, read_at = new Date()) {
      T.mail_read_state.push({ user, message_fk, read_at });
      if (!isRead(SHARED_READER, message_fk)) T.mail_read_state.push({ user: SHARED_READER, message_fk, read_at });
    },
    /** The messages that are read (the shared rows). */
    sharedSet() { return W.readSet(SHARED_READER); },
    /** The messages `user` has opened (their own rows). */
    readSet(user) {
      return T.mail_read_state.filter(r => r.user === user).map(r => r.message_fk).sort((a, b) => a - b);
    },
  };

  // ── row helpers ──
  const userRow = (u) => T.users.find(x => x.user === Number(u));
  const mailboxRow = (id) => T.mailboxes.find(b => b.id === Number(id));
  const logRow = (id) => (id == null ? null : T.log.find(l => l.log_id === Number(id)) || null);
  const isRead = (user, mid) => T.mail_read_state.some(r => r.user === Number(user) && r.message_fk === Number(mid));

  /** ALIAS_FRAG, row by row: the label exact (JSON MEMBER OF), else the LIKEs AND the pinning REGEXP. */
  function aliasHit(m, label, l1, l2, l3, re) {
    const l = parseJsonCol(m.gmail_labels);
    const labels = Array.isArray(l) ? l : (l == null ? null : [l]);
    if (label != null && labels && labels.some(x => x === label)) return true;
    return (like(m.from_addr, l1) || like(m.to_addrs, l2) || like(m.cc_addrs, l3))
      && re.test([m.from_addr, m.to_addrs, m.cc_addrs].filter(v => v != null).join(','));
  }

  /** CLIENT_FRAG, row by row: SUBSTRING_INDEX sender + the first N address tokens of "To,Cc". */
  function isClientMail(m, types, firm) {
    const cands = [];
    if (m.from_addr != null) cands.push(String(m.from_addr).split('<').pop().split('>')[0]);
    const rcpt = [m.to_addrs, m.cc_addrs].filter(v => v != null).join(',');
    cands.push(...(rcpt.match(ADDR_TOKEN_RE) || []).slice(0, CLIENT_RECIPIENTS));
    return T.contact_emails.some(e => e.end_date == null
      && cands.some(c => ci(c, e.email))
      && T.case_relate.some(r => r.case_relate_client_id === e.contact_id && types.has(r.case_relate_type))
      && !firm.test(String(e.email))
      && !T.mailboxes.some(b => ci(b.address, e.email)));
  }

  /** FILES_FRAG, row by row: a part that is not (image + cid + a LOCATE hit for cid:<id> or its %40 form). */
  function hasFiles(m) {
    const list = parseJsonCol(m.attachments);
    if (!Array.isArray(list)) return false;
    const body = String(m.body_html == null ? '' : m.body_html).toLowerCase();
    return list.some(a => {
      if (!a || typeof a !== 'object' || a.part == null) return false;
      const mime = String(a.mime == null ? '' : a.mime).toLowerCase();
      const cid = a.cid == null ? '' : String(a.cid);
      if (!mime.startsWith('image/') || cid === '') return true;
      const bare = cid.replace(/^<|>$/g, '').toLowerCase();
      return !(body.includes(`cid:${bare}`) || body.includes(`cid:${bare.replace(/@/g, '%40')}`));
    });
  }

  function joined(m, user) {
    const l = logRow(m.log_id);
    const c = l && l.log_about_type === 'case' ? T.cases.find(x => ci(x.case_id, l.log_about_id)) || null : null;
    return { m, unread: isRead(user, m.id) ? 0 : 1, l, c };
  }

  function project(j, cols) {
    const { m, unread, l, c } = j;
    const out = {};
    for (const col of cols) {
      if (col === 'unread') out.unread = unread;
      else if (col === 'log_live') out.log_live = l ? 1 : 0;
      else if (col === 'case_id') out.case_id = c ? c.case_id : null;
      else if (col === 'case_number') out.case_number = c ? c.case_number : null;
      else if (col === 'case_number_full') out.case_number_full = c ? c.case_number_full : null;
      else if (col === 'in_inbox') out.in_inbox = inInbox(m);
      else if (col === 'attachments' || col === 'gmail_labels') out[col] = parseJsonCol(m[col]);
      else out[col] = m[col] instanceof Date ? new Date(m[col]) : m[col];
    }
    return out;
  }
  const listCols = ['id', 'mailbox_id', 'folder', 'gmail_labels', 'in_inbox', 'message_id', 'thread_key', 'from_addr', 'to_addrs', 'cc_addrs', 'subject', 'date', 'snippet', 'attachments', 'log_id', 'unread', 'log_live', 'case_id', 'case_number', 'case_number_full'];
  const fullCols = ['id', 'mailbox_id', 'folder', 'uid', 'gmail_labels', 'in_inbox', 'message_id', 'in_reply_to', 'thread_key', 'provider_id', 'from_addr', 'to_addrs', 'cc_addrs', 'subject', 'date', 'snippet', 'body_text', 'body_html', 'attachments', 'flags', 'log_id', 'unread', 'log_live', 'case_id', 'case_number', 'case_number_full'];
  const twinCols = ['id', 'mailbox_id', 'folder', 'uid', 'message_id', 'provider_id', 'log_id', 'log_live', 'case_id', 'case_number', 'case_number_full'];

  // ── the list: parse the UNION ALL ──
  const BRANCH_RE = new RegExp(
    '^\\(SELECT ' + esc(LIST_COLS) + ' FROM mail_messages m FORCE INDEX \\((idx_mail_messages_mailbox_date|idx_mail_messages_mailbox_inbox_date)(?:, ft_mail_messages_text)?\\) ' + esc(JOINS) +
    ' WHERE m\\.mailbox_id = \\?(.*?) ORDER BY m\\.date DESC, m\\.id DESC LIMIT \\?\\)$'
  );
  // S3-R alias branch: the ALIAS id bound into the projection, the parent
  // walked on (mailbox_id, date) — never the Inbox index (slice rows are
  // archived; the slice's own Inbox rule rides the predicates).
  const BRANCH2_RE = new RegExp(
    '^\\(SELECT ' + esc(ALIAS_LIST_COLS) + ' FROM mail_messages m FORCE INDEX \\(idx_mail_messages_mailbox_date(?:, ft_mail_messages_text)?\\) ' + esc(JOINS) +
    ' WHERE m\\.mailbox_id = \\?(.*?) ORDER BY m\\.date DESC, m\\.id DESC LIMIT \\?\\)$'
  );
  function esc(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  /** Split `s` on ' AND ' at paren depth 0. */
  function splitAnd(s) {
    const out = []; let depth = 0; let cur = '';
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === '(') depth++;
      else if (c === ')') depth--;
      if (depth === 0 && s.startsWith(' AND ', i)) { out.push(cur); cur = ''; i += 4; continue; }
      cur += c;
    }
    if (cur) out.push(cur);
    return out.map(x => x.trim()).filter(Boolean);
  }

  /** Split `s` on ' OR ' at paren depth 0. */
  function splitOr(s) {
    const out = []; let depth = 0; let cur = '';
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (c === '(') depth++;
      else if (c === ')') depth--;
      if (depth === 0 && s.startsWith(' OR ', i)) { out.push(cur); cur = ''; i += 3; continue; }
      cur += c;
    }
    if (cur) out.push(cur);
    return out.map(x => x.trim()).filter(Boolean);
  }

  /**
   * The S3-R scope DISJUNCTION (mailReadService.scopeDisjunction): the plain
   * pre-S3-R 'm.mailbox_id IN (?)', or '(term OR term …)' where a term is
   * 'm.mailbox_id IN (?)' or '(m.mailbox_id = ? AND <ALIAS_FRAG>)'. Returns
   * a row test + the param cursor. Unknown shape → throw.
   */
  function parseDisj(textIn, p, piIn) {
    let pi = piIn;
    const t = norm(textIn);
    if (t === 'm.mailbox_id IN (?)') {
      const ids = new Set(p[pi++].map(Number));
      return { test: (m) => ids.has(Number(m.mailbox_id)), pi };
    }
    if (!t.startsWith('(') || !t.endsWith(')')) throw new Error(`mailboxS2World: unparsed scope disjunction: ${t.slice(0, 160)}`);
    const tests = [];
    for (const term of splitOr(t.slice(1, -1).trim())) {
      if (term === 'm.mailbox_id IN (?)') {
        const ids = new Set(p[pi++].map(Number));
        tests.push((m) => ids.has(Number(m.mailbox_id)));
        continue;
      }
      const mm = /^\(m\.mailbox_id = \? AND (.+)\)$/.exec(term);
      if (!mm || norm(mm[1]) !== ALIAS_FRAG) throw new Error(`mailboxS2World: unparsed scope term: ${term.slice(0, 160)}`);
      const parent = Number(p[pi++]);
      const label = p[pi++]; const l1 = p[pi++]; const l2 = p[pi++]; const l3 = p[pi++]; const re = icu(p[pi++]);
      tests.push((m) => Number(m.mailbox_id) === parent && aliasHit(m, label, l1, l2, l3, re));
    }
    return { test: (m) => tests.some(f => f(m)), pi };
  }

  /**
   * The scope predicates (mailReadService.scopeWhere) in `extra` (leading
   * ' AND ' optional), consuming params from p[pi…]. Unknown fragment → throw.
   * @returns {{preds: Function[], pi: number}}
   */
  function parsePreds(extraIn, p, piIn) {
    let pi = piIn;
    const preds = [];
    const extra = String(extraIn || '').replace(/^ AND /, '');
    for (const frag of extra ? splitAnd(extra) : []) {
      if (frag === 'm.in_inbox = 1') preds.push(j => inInbox(j.m) === 1);
      else if (frag === '(m.date < ? OR (m.date = ? AND m.id < ?) OR m.date IS NULL)') {
        const d1 = ms(p[pi++]); const d2 = ms(p[pi++]); const id = Number(p[pi++]);
        preds.push(j => { const d = ms(j.m.date); return d == null || d < d1 || (d === d2 && j.m.id < id); });
      }
      else if (frag === 'm.date IS NULL') preds.push(j => j.m.date == null);
      else if (frag === 'm.id < ?') { const id = Number(p[pi++]); preds.push(j => j.m.id < id); }
      else if (frag === 'rs.message_fk IS NULL') preds.push(j => j.unread === 1);
      else if (frag === 'c.case_id IS NOT NULL') preds.push(j => !!j.c);
      else if (frag === 'c.case_id IS NULL') preds.push(j => !j.c);
      else if (frag === CLIENT_FRAG) {
        const types = new Set(p[pi++]); const firm = icu(p[pi++]);
        preds.push(j => isClientMail(j.m, types, firm));
      }
      else if (frag === FILES_FRAG) preds.push(j => hasFiles(j.m));
      else if (frag === TAG_FRAG) {
        const a = p[pi++]; const b = p[pi++];
        preds.push(j => tagLinksOf(j.m).some(l => l.tag_id === (l.kind === 'email' ? a : b)));
      }
      // S3-R: the alias slice + its Sent / Inbox split by From (see ALIAS_FRAG)
      else if (frag === ALIAS_FRAG) {
        const label = p[pi++]; const l1 = p[pi++]; const l2 = p[pi++]; const l3 = p[pi++]; const re = icu(p[pi++]);
        preds.push(j => aliasHit(j.m, label, l1, l2, l3, re));
      }
      else if (frag === ALIAS_SENT_FRAG) {
        const re = icu(p[pi++]);
        preds.push(j => fromHit(j.m, re));
      }
      else if (frag === ALIAS_INBOX_FRAG) {
        const re = icu(p[pi++]);
        preds.push(j => !fromHit(j.m, re));
      }
      // S3's Sent scope (mailReadService SENT_WHERE): the bound label is an
      // exact JSON MEMBER OF match (case-sensitive), the folder REGEXP is
      // case-blind (general_ci) — tests/mailboxS3.mysql.test.js holds the
      // engine to the same edge matrix.
      else if (frag === '(? MEMBER OF (m.gmail_labels) OR m.folder REGEXP ?)') {
        const label = p[pi++]; const re = icu(p[pi++]);
        preds.push(j => {
          const l = parseJsonCol(j.m.gmail_labels);
          return (Array.isArray(l) ? l : (l == null ? [] : [l])).some(x => x === label) || re.test(String(j.m.folder || ''));
        });
      }
      else if (frag === '(m.from_addr LIKE ? OR m.from_addr LIKE ?)') {
        const a = p[pi++]; const bb = p[pi++]; preds.push(j => like(j.m.from_addr, a) || like(j.m.from_addr, bb));
      }
      else if (frag === '(m.from_addr LIKE ? OR m.subject LIKE ?)') {
        const a = p[pi++]; const bb = p[pi++]; preds.push(j => like(j.m.from_addr, a) || like(j.m.subject, bb));
      }
      // comms-polish-2 C1: MATCH(subject, body_text) AGAINST ('+w1* +w2*' IN BOOLEAN MODE) — every
      // required prefix matches some token of subject + body (InnoDB's tokenizer: runs of letters /
      // digits; case-blind). tests/mailboxS2.mysql.test.js holds the engine to this on the index.
      else if (frag === '(m.from_addr LIKE ? OR m.subject LIKE ? OR MATCH(m.subject, m.body_text) AGAINST (? IN BOOLEAN MODE))') {
        const a = p[pi++]; const bb = p[pi++]; const ft = String(p[pi++]);
        const need = ft.split(/\s+/).filter(Boolean).map(t => t.replace(/^\+/, '').replace(/\*$/, '').toLowerCase());
        preds.push(j => {
          if (like(j.m.from_addr, a) || like(j.m.subject, bb)) return true;
          const toks = (`${j.m.subject || ''} ${j.m.body_text || ''}`).toLowerCase().match(/[\p{L}\p{N}_]+/gu) || [];   // '_' is a word character to InnoDB
          return need.length > 0 && need.every(n => toks.some(t => t.startsWith(n)));
        });
      }
      else throw new Error(`mailboxS2World: unknown list predicate: ${frag}`);
    }
    return { preds, pi };
  }

  /** The links on a message's conversation: by its thread key, or by its id when it has none. */
  const tagLinksOf = (m) => (m.thread_key == null || m.thread_key === ''
    ? T.comm_tag_links.filter(l => l.kind === 'message' && l.conv_key === String(m.id))
    : T.comm_tag_links.filter(l => l.kind === 'email' && ci(l.conv_key, m.thread_key)));
  const tagRows = (links) => links.map(l => {
    const t = T.comm_tags.find(x => x.id === l.tag_id); const u = T.users.find(x => x.user === l.set_by) || {};
    return { tag_id: t.id, name: t.name, colour: t.colour, set_by: l.set_by, set_at: l.set_at, user_name: u.user_name || null, user_initials: u.user_initials || null };
  }).sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.tag_id - b.tag_id);

  function runList(sql, p) {
    const m = /^(.*) ORDER BY `date` DESC, id DESC LIMIT \?$/.exec(sql);
    if (!m) throw new Error(`mailboxS2World: unparsed list statement: ${sql.slice(0, 200)}`);
    const branches = m[1].split(' UNION ALL ');
    let pi = 0;
    const all = [];
    for (const b of branches) {
      let bm = BRANCH_RE.exec(b);
      let presented = null;
      if (bm) {
        // The Inbox walk and the Inbox predicate go together (S2-L): the
        // (mailbox_id, in_inbox, date) index only orders the Inbox rows.
        const inboxScoped = splitAnd(String(bm[2] || '').replace(/^ AND /, '')).includes('m.in_inbox = 1');
        if ((bm[1] === 'idx_mail_messages_mailbox_inbox_date') !== inboxScoped) {
          throw new Error(`mailboxS2World: FORCE INDEX (${bm[1]}) with${inboxScoped ? '' : 'out'} the Inbox predicate`);
        }
      } else {
        bm = BRANCH2_RE.exec(b);
        if (!bm) throw new Error(`mailboxS2World: unparsed list branch: ${b.slice(0, 300)}`);
        const frags = splitAnd(String(bm[1] || '').replace(/^ AND /, ''));
        // An alias branch IS the slice: its first predicate is the slice
        // itself, and the generated-column Inbox never applies to it.
        if (frags[0] !== ALIAS_FRAG) throw new Error('mailboxS2World: alias branch without a leading slice predicate');
        if (frags.includes('m.in_inbox = 1')) throw new Error('mailboxS2World: alias branch scoped by in_inbox');
        bm = [bm[0], 'idx_mail_messages_mailbox_date', bm[1]];
        presented = Number(p[pi++]);
      }
      const user = p[pi++];
      const mailboxId = p[pi++];
      const parsed = parsePreds(bm[2], p, pi);
      const preds = parsed.preds;
      pi = parsed.pi;
      const lim = Number(p[pi++]);
      const rows = T.mail_messages
        .filter(x => x.mailbox_id === Number(mailboxId))
        .map(x => joined(x, user))
        .filter(j => preds.every(f => f(j)))
        .sort((a, bb) => cmpDesc(a.m, bb.m))
        .slice(0, lim)
        .map(j => (presented == null ? project(j, listCols) : { ...project(j, listCols), mailbox_id: presented }));
      all.push(...rows);
    }
    const outer = Number(p[pi++]);
    if (pi !== p.length) throw new Error(`mailboxS2World: list params mismatch (${pi} used of ${p.length})`);
    return [all.sort(cmpDesc).slice(0, outer)];
  }

  async function query(sqlIn, params = []) {
    const sql = norm(sqlIn);
    const p = params || [];
    statements.push({ sql, params: clone(p) });
    let m;

    // ── mailboxService ──
    // A2: mailboxService.isSuperuser reads BOTH user_auth and roles (su member).
    if (sql === 'SELECT user_auth, roles, user_type FROM users WHERE user = ? LIMIT 1') {
      const u = userRow(p[0]); return [u ? [{ user_auth: u.user_auth, roles: u.roles == null ? '' : String(u.roles) }] : []];
    }
    if (sql === 'SELECT user_auth, user_type FROM users WHERE user = ? LIMIT 1') {
      const u = userRow(p[0]); return [u ? [{ user_auth: u.user_auth }] : []];
    }
    if (sql === 'SELECT roles, user_type FROM users WHERE user = ? LIMIT 1') {
      const u = userRow(p[0]); return [u ? [{ roles: u.roles == null ? '' : String(u.roles) }] : []];
    }
    const access = answerGrantRead(sql, p, T);
    if (access) return access;
    const byAddr = (a, b) => String(a.address).localeCompare(String(b.address));
    const aliasCols = (b) => ({ alias_of: b.alias_of ?? null, alias_label: b.alias_label ?? null });
    if (sql === 'SELECT m.id, m.address, m.domain, m.display_name, m.color, m.active, m.alias_of, m.alias_label FROM mailboxes m ORDER BY m.address ASC') {
      return [[...T.mailboxes].sort(byAddr).map(b => ({ id: b.id, address: b.address, domain: b.domain, display_name: b.display_name, color: b.color, active: b.active, ...aliasCols(b) }))];
    }
    if (sql === "SELECT m.id, m.address, m.domain, m.display_name, m.color, m.active, m.alias_of, m.alias_label, g.can_send, g.can_manage, g.own_send FROM mailboxes m LEFT JOIN " + EG + " g ON g.channel_id = m.id ORDER BY m.address ASC") {
      return [[...T.mailboxes].sort(byAddr).map(b => {
        const g = effectiveFor(T, p, b.id);
        return { id: b.id, address: b.address, domain: b.domain, display_name: b.display_name, color: b.color, active: b.active, ...aliasCols(b), can_send: g.can_send, can_manage: g.can_manage, own_send: g.own_send };
      })];
    }
    // listMailboxesFor (GET /api/mailboxes), the READ-bypass branch: public projection.
    if (sql === "SELECT m.id, m.address, m.domain, m.display_name, m.color, m.active, (SELECT COUNT(*) FROM channel_grants cg WHERE cg.channel_type = 'mailbox' AND cg.channel_id = m.id AND cg.user <> -1) AS grant_count, (SELECT COUNT(*) FROM channel_grants cg WHERE cg.channel_type = 'mailbox' AND cg.channel_id = m.id AND cg.user = -1) AS grant_everyone, m.imap_host, m.imap_user, m.alias_of, m.send_credential_id, " + SENDER_COLS + ", g.can_send, g.can_manage, g.own_send FROM mailboxes m " + SENDER_JOINS + " LEFT JOIN " + EG + " g ON g.channel_id = m.id ORDER BY m.address ASC") {
      return [[...T.mailboxes].sort(byAddr).map(b => {
        const g = effectiveFor(T, p, b.id);
        return {
          id: b.id, address: b.address, domain: b.domain, display_name: b.display_name, color: b.color, active: b.active,
          grant_count: T.channel_grants.filter(x => x.channel_type === 'mailbox' && x.channel_id === b.id && x.user !== -1).length,
          grant_everyone: T.channel_grants.filter(x => x.channel_type === 'mailbox' && x.channel_id === b.id && x.user === -1).length,
          imap_host: b.imap_host, imap_user: b.imap_user, alias_of: b.alias_of ?? null, ...senderColumns(T, b),
          can_send: g.can_send, can_manage: g.can_manage, own_send: g.own_send,
        };
      })];
    }
    if (sql === "SELECT m.id, m.address, m.domain, m.display_name, m.color, m.active, m.alias_of, m.alias_label, g.can_read, g.can_send, g.can_manage, g.own_read, g.own_send FROM " + EG + " g JOIN mailboxes m ON m.id = g.channel_id WHERE g.can_read = 1 ORDER BY m.address ASC") {
      const rows = [];
      for (const g of effectiveGrants(T, p)) {
        if (g.can_read !== 1) continue;
        const b = mailboxRow(g.channel_id);
        if (b) rows.push({ id: b.id, address: b.address, domain: b.domain, display_name: b.display_name, color: b.color, active: b.active, ...aliasCols(b), can_read: g.can_read, can_send: g.can_send, can_manage: g.can_manage, own_read: g.own_read, own_send: g.own_send });
      }
      return [rows.sort(byAddr)];
    }

    // ── mailReadService: send-only = ALIAS boxes (S3-R; the From picker's flag) ──
    if (sql === 'SELECT id FROM mailboxes WHERE id IN (?) AND alias_of IS NOT NULL') {
      const ids = new Set(p[0].map(Number));
      return [T.mailboxes.filter(b => ids.has(Number(b.id)) && b.alias_of != null).map(b => ({ id: b.id }))];
    }

    // ── mailReadService: summary ──
    if (sql === 'SELECT m.mailbox_id, COUNT(*) AS total, SUM(rs.message_fk IS NULL) AS unread FROM mail_messages m LEFT JOIN mail_read_state rs ON rs.user = ? AND rs.message_fk = m.id WHERE m.mailbox_id IN (?) AND m.in_inbox = 1 GROUP BY m.mailbox_id') {
      if (p.length !== 2) throw new Error('mailboxS2World: summary params mismatch');
      const ids = new Set(p[1].map(Number));
      const by = new Map();
      for (const x of T.mail_messages) {
        if (!ids.has(x.mailbox_id) || inInbox(x) !== 1) continue;
        const r = by.get(x.mailbox_id) || { mailbox_id: x.mailbox_id, total: 0, unread: 0 };
        r.total++; if (!isRead(p[0], x.id)) r.unread++;
        by.set(x.mailbox_id, r);
      }
      // MySQL returns COUNT as a number, SUM as a DECIMAL string.
      return [[...by.values()].map(r => ({ mailbox_id: r.mailbox_id, total: r.total, unread: String(r.unread) }))];
    }
    // S3-R: one count per readable ALIAS box — its slice's Inbox (no rows → SUM NULL, as the engine).
    if (sql === `SELECT COUNT(*) AS total, SUM(rs.message_fk IS NULL) AS unread FROM mail_messages m LEFT JOIN mail_read_state rs ON rs.user = ? AND rs.message_fk = m.id WHERE m.mailbox_id = ? AND ${ALIAS_FRAG} AND ${ALIAS_INBOX_FRAG}`) {
      const user = p[0]; const parent = Number(p[1]);
      const label = p[2]; const l1 = p[3]; const l2 = p[4]; const l3 = p[5]; const re = icu(p[6]); const own = icu(p[7]);
      const rows = T.mail_messages.filter(x => x.mailbox_id === parent
        && aliasHit(x, label, l1, l2, l3, re)
        && !fromHit(x, own));
      const unread = rows.filter(x => !isRead(user, x.id)).length;
      return [[{ total: rows.length, unread: rows.length ? String(unread) : null }]];
    }

    // ── list ──
    if (sql.startsWith('(SELECT ' + LIST_COLS) || sql.startsWith('(SELECT ' + ALIAS_LIST_COLS)) return runList(sql, p);

    // ── thread / single ──
    const THREAD_HEAD = `SELECT ${FULL_COLS} FROM mail_messages m ${JOINS} WHERE m.thread_key = ? AND `;
    const THREAD_TAIL = ' ORDER BY m.date DESC, m.id DESC LIMIT ?';
    if (sql.startsWith(THREAD_HEAD) && sql.endsWith(THREAD_TAIL)) {
      const d = parseDisj(sql.slice(THREAD_HEAD.length, sql.length - THREAD_TAIL.length), p, 2);
      if (d.pi !== p.length - 1) throw new Error('mailboxS2World: thread params mismatch');
      return [T.mail_messages
        .filter(x => ci(x.thread_key, p[1]) && d.test(x))
        .sort(cmpDesc).slice(0, Number(p[d.pi]))
        .map(x => project(joined(x, p[0]), fullCols))];
    }
    // listMessages: the page's bodies, for the inline-vs-attached count only
    if (sql === 'SELECT id, body_html FROM mail_messages WHERE id IN (?)') {
      const ids = new Set(p[0].map(Number));
      return [T.mail_messages.filter(x => ids.has(x.id)).map(x => ({ id: x.id, body_html: x.body_html }))];
    }
    if (sql === `SELECT ${FULL_COLS} FROM mail_messages m ${JOINS} WHERE m.id = ? LIMIT 1`) {
      const x = T.mail_messages.find(r => r.id === Number(p[1]));
      return [x ? [project(joined(x, p[0]), fullCols)] : []];
    }
    if (sql === 'SELECT id, mailbox_id, from_addr, to_addrs, cc_addrs, gmail_labels FROM mail_messages WHERE id = ? LIMIT 1') {
      const x = T.mail_messages.find(r => r.id === Number(p[0]));
      return [x ? [{ id: x.id, mailbox_id: x.mailbox_id, from_addr: x.from_addr, to_addrs: x.to_addrs, cc_addrs: x.cc_addrs, gmail_labels: parseJsonCol(x.gmail_labels) }] : []];
    }

    // ── S2P: log status (batched) ──
    const TWIN_HEAD = `SELECT ${TWIN_COLS} FROM mail_messages m LEFT JOIN log l ON l.log_id = m.log_id ` +
      "LEFT JOIN cases c ON l.log_about_type = 'case' AND c.case_id = l.log_about_id WHERE ";
    if (sql === `${TWIN_HEAD}m.id IN (?) OR m.message_id IN (?)` || sql === `${TWIN_HEAD}m.id IN (?)`) {
      const ids = new Set(p[0].map(Number));
      const mids = p[1] ? new Set(p[1].map(x => String(x).toLowerCase())) : new Set();
      return [T.mail_messages
        .filter(x => ids.has(x.id) || (x.message_id != null && mids.has(String(x.message_id).toLowerCase())))
        .map(x => project(joined(x, -1), twinCols))];
    }
    if (sql === 'SELECT e.id, e.message_id, e.status, e.log_id, (l.log_id IS NOT NULL) AS log_live, '
      + 'c.case_id AS case_id, c.case_number AS case_number, c.case_number_full AS case_number_full '
      + 'FROM email_ingest_executions e LEFT JOIN log l ON l.log_id = e.log_id '
      + "LEFT JOIN cases c ON l.log_about_type = 'case' AND c.case_id = l.log_about_id "
      + 'WHERE e.message_id IN (?) ORDER BY e.id ASC') {
      const keys = new Set(p[0].map(k => String(k).toLowerCase()));
      return [T.email_ingest_executions
        .filter(e => e.message_id != null && keys.has(String(e.message_id).toLowerCase()))
        .sort((a, b) => a.id - b.id)
        .map(e => {
          const l = logRow(e.log_id);
          const c = l && l.log_about_type === 'case' ? T.cases.find(x => ci(x.case_id, l.log_about_id)) || null : null;
          return { id: e.id, message_id: e.message_id, status: e.status, log_id: e.log_id, log_live: l ? 1 : 0,
            case_id: c ? c.case_id : null, case_number: c ? c.case_number : null, case_number_full: c ? c.case_number_full : null };
        })];
    }
    // Two reads, one with `active` (summary, for syncOf) and one without: each gets the columns it named.
    const cfgRead = /^SELECT id, (address, active, )?ingest_enabled, ingest_folders, ingest_state FROM mailboxes WHERE id IN \(\?\)$/.exec(sql);
    if (cfgRead) {
      const ids = new Set(p[0].map(Number));
      return [T.mailboxes.filter(b => ids.has(Number(b.id)))
        .map(b => ({ id: b.id, ...(cfgRead[1] ? { address: b.address, active: b.active !== undefined ? b.active : 1 } : {}), ingest_enabled: b.ingest_enabled !== undefined ? b.ingest_enabled : 1,
          ingest_folders: parseJsonCol(b.ingest_folders), ingest_state: parseJsonCol(b.ingest_state) }))];
    }

    // ── S2P: sent-by attribution (mail_sends) ──
    const SENDS_HEAD = 'SELECT s.id, s.user, s.message_id, s.provider_id, s.case_id, s.case_link_state, s.case_log_id, s.sent_at, '
      + 'u.user_name, c.case_number, c.case_number_full FROM mail_sends s '
      + 'LEFT JOIN users u ON u.user = s.user LEFT JOIN cases c ON c.case_id = s.case_id WHERE ';
    if (sql.startsWith(SENDS_HEAD)) {
      const conds = sql.slice(SENDS_HEAD.length).split(' OR ');
      let pi = 0;
      const tests = [];
      for (const cond of conds) {
        if (cond === 's.message_id IN (?)') { const mids = new Set(p[pi++].map(x => String(x).toLowerCase())); tests.push(s => s.message_id != null && mids.has(String(s.message_id).toLowerCase())); }
        else if (cond === 's.provider_id IN (?)') { const pids = new Set(p[pi++].map(x => String(x).toLowerCase())); tests.push(s => s.provider_id != null && pids.has(String(s.provider_id).toLowerCase())); }
        else throw new Error(`mailboxS2World: unknown mail_sends condition: ${cond}`);
      }
      return [(T.mail_sends || []).filter(s => tests.some(f => f(s))).map(s => {
        const u = userRow(s.user);
        const c = T.cases.find(x => ci(x.case_id, s.case_id)) || null;
        return { id: s.id, user: s.user, message_id: s.message_id, provider_id: s.provider_id, case_id: s.case_id,
          case_link_state: s.case_link_state, case_log_id: s.case_log_id, sent_at: s.sent_at ? new Date(s.sent_at) : null,
          user_name: u ? u.user_name : null, case_number: c ? c.case_number : null, case_number_full: c ? c.case_number_full : null };
      })];
    }

    // ── S2P: distinct-unread badge count (emails, not copies) ──
    const DISTINCT = "COUNT(DISTINCT COALESCE(LOWER(m.message_id), CONCAT('id:', m.id)))";
    const distinctOf = (rows) => new Set(rows.map(x => x.message_id != null ? String(x.message_id).toLowerCase() : `id:${x.id}`)).size;
    if (sql === `SELECT ${DISTINCT} AS n FROM mail_messages m LEFT JOIN mail_read_state rs ON rs.user = ? AND rs.message_fk = m.id WHERE m.mailbox_id IN (?) AND m.in_inbox = 1 AND rs.message_fk IS NULL`) {
      const ids = new Set(p[1].map(Number));
      return [[{ n: distinctOf(T.mail_messages.filter(x => ids.has(x.mailbox_id) && inInbox(x) === 1 && !isRead(p[0], x.id))) }]];
    }
    if (sql === `SELECT ${DISTINCT} AS n FROM mail_messages m LEFT JOIN mail_read_state rs ON rs.user = ? AND rs.message_fk = m.id WHERE m.mailbox_id = ? AND ${ALIAS_FRAG} AND ${ALIAS_INBOX_FRAG} AND rs.message_fk IS NULL`) {
      const user = p[0]; const parent = Number(p[1]);
      const label = p[2]; const l1 = p[3]; const l2 = p[4]; const l3 = p[5]; const re = icu(p[6]); const own = icu(p[7]);
      return [[{ n: distinctOf(T.mail_messages.filter(x => x.mailbox_id === parent
        && aliasHit(x, label, l1, l2, l3, re) && !fromHit(x, own) && !isRead(user, x.id))) }]];
    }

    // ── read state ──
    // The two writes of mailReadService.writeRead: the shared row (IGNORE counts
    // only what it inserted) and the reader's own (a later open moves read_at).
    const WRITE_SRC = ' INTO mail_read_state (user, message_fk, read_at) SELECT ?, m.id, UTC_TIMESTAMP() FROM mail_messages m WHERE m.id IN (?) ORDER BY m.id';
    if (sql === `INSERT IGNORE${WRITE_SRC}` || sql === `INSERT${WRITE_SRC} ON DUPLICATE KEY UPDATE read_at = UTC_TIMESTAMP()`) {
      const ignore = sql.startsWith('INSERT IGNORE');
      const ids = new Set(p[1].map(Number));
      let n = 0;
      for (const x of T.mail_messages.filter(r => ids.has(r.id))) {
        const have = T.mail_read_state.find(r => r.user === Number(p[0]) && r.message_fk === x.id);
        if (!have) { T.mail_read_state.push({ user: Number(p[0]), message_fk: x.id, read_at: new Date() }); n++; }
        else if (!ignore) { have.read_at = new Date(); n++; }
      }
      return [{ affectedRows: n }];
    }
    // readByFor: every read row of the messages, with the person's name
    if (sql === 'SELECT rs.message_fk, rs.user, rs.read_at, u.user_name, u.user_initials FROM mail_read_state rs LEFT JOIN users u ON u.user = rs.user WHERE rs.message_fk IN (?)') {
      const ids = new Set(p[0].map(Number));
      return [T.mail_read_state.filter(r => ids.has(r.message_fk)).map(r => {
        const u = userRow(r.user);
        return { message_fk: r.message_fk, user: r.user, read_at: new Date(r.read_at), user_name: u ? u.user_name : null, user_initials: u ? u.user_initials : null };
      })];
    }
    if (sql === 'DELETE FROM mail_read_state WHERE user = ? AND message_fk = ?') {
      const before = T.mail_read_state.length;
      T.mail_read_state = T.mail_read_state.filter(r => !(r.user === Number(p[0]) && r.message_fk === Number(p[1])));
      return [{ affectedRows: before - T.mail_read_state.length }];
    }
    // A13X: the {ids} form's own SELECT, read before the writes — the ids the
    // route answers.
    const IDS_SEL_HEAD = 'SELECT m.id FROM mail_messages m LEFT JOIN mail_read_state rs ON rs.user = ? AND rs.message_fk = m.id WHERE m.id IN (?) AND ';
    const IDS_SEL_TAIL = ' AND rs.message_fk IS NULL ORDER BY m.id ASC';
    if (sql.startsWith(IDS_SEL_HEAD) && sql.endsWith(IDS_SEL_TAIL)) {
      const ids = new Set(p[1].map(Number));
      const d = parseDisj(sql.slice(IDS_SEL_HEAD.length, sql.length - IDS_SEL_TAIL.length), p, 2);
      if (d.pi !== p.length) throw new Error('mailboxS2World: bulk read id-select params mismatch');
      return [T.mail_messages.filter(x => ids.has(x.id) && d.test(x) && !isRead(p[0], x.id)).sort((a, b) => a.id - b.id).map(x => ({ id: x.id }))];
    }
    // {all}: the ids of the unread rows in scope, direct boxes then one per alias
    const ALL_HEAD = `SELECT m.id FROM mail_messages m ${JOINS} WHERE m.mailbox_id IN (?) AND rs.message_fk IS NULL`;
    const ALL_HEAD2 = `SELECT m.id FROM mail_messages m ${JOINS} WHERE m.mailbox_id = ? AND rs.message_fk IS NULL`;
    if (sql.startsWith(ALL_HEAD) || sql.startsWith(ALL_HEAD2)) {
      const direct = sql.startsWith(ALL_HEAD);
      const rest = sql.slice((direct ? ALL_HEAD : ALL_HEAD2).length);
      const mbs = new Set((direct ? p[1] : [p[1]]).map(Number));
      const { preds, pi } = parsePreds(rest, p, 2);
      if (pi !== p.length) throw new Error(`mailboxS2World: bulk-all params mismatch (${pi} used of ${p.length})`);
      if (!direct && splitAnd(rest.replace(/^ AND /, ''))[0] !== ALIAS_FRAG) throw new Error('mailboxS2World: alias mark-all without a leading slice predicate');
      return [T.mail_messages.filter(x => mbs.has(x.mailbox_id)).filter(x => { const j = joined(x, p[0]); return j.unread === 1 && preds.every(f => f(j)); }).map(x => ({ id: x.id }))];
    }

    // viewCounts: one COUNT per view's direct boxes + one per alias slice
    const COUNT_HEAD = `SELECT COUNT(*) AS n FROM mail_messages m ${JOINS} WHERE m.mailbox_id IN (?)`;
    if (sql.startsWith(COUNT_HEAD)) {
      const mbs = new Set(p[1].map(Number));
      const { preds, pi } = parsePreds(sql.slice(COUNT_HEAD.length), p, 2);
      if (pi !== p.length) throw new Error(`mailboxS2World: view-count params mismatch (${pi} used of ${p.length})`);
      // COUNT(*) comes back as a number (mysql2)
      return [[{ n: T.mail_messages.filter(x => mbs.has(x.mailbox_id)).filter(x => { const j = joined(x, p[0]); return preds.every(f => f(j)); }).length }]];
    }
    const COUNT_HEAD2 = `SELECT COUNT(*) AS n FROM mail_messages m ${JOINS} WHERE m.mailbox_id = ?`;
    if (sql.startsWith(COUNT_HEAD2)) {
      const parent = Number(p[1]);
      const { preds, pi } = parsePreds(sql.slice(COUNT_HEAD2.length), p, 2);
      if (pi !== p.length) throw new Error(`mailboxS2World: alias view-count params mismatch (${pi} used of ${p.length})`);
      const frags = splitAnd(sql.slice(COUNT_HEAD2.length).replace(/^ AND /, ''));
      if (frags[0] !== ALIAS_FRAG) throw new Error('mailboxS2World: alias view-count without a leading slice predicate');
      return [[{ n: T.mail_messages.filter(x => x.mailbox_id === parent).filter(x => { const j = joined(x, p[0]); return preds.every(f => f(j)); }).length }]];
    }

    // ── views ──
    const viewOut = (v) => ({ id: v.id, name: v.name, mailbox_ids: parseJsonCol(v.mailbox_ids), filters: parseJsonCol(v.filters), is_default: v.is_default, sort_order: v.sort_order });
    if (sql === 'SELECT id, name, mailbox_ids, filters, is_default, sort_order FROM inbox_views WHERE user = ? ORDER BY sort_order ASC, id ASC') {
      return [T.inbox_views.filter(v => v.user === Number(p[0])).sort((a, b) => a.sort_order - b.sort_order || a.id - b.id).map(viewOut)];
    }
    if (sql === 'SELECT id, name, mailbox_ids, filters, is_default, sort_order FROM inbox_views WHERE id = ? AND user = ? LIMIT 1') {
      const v = T.inbox_views.find(x => x.id === Number(p[0]) && x.user === Number(p[1]));
      return [v ? [viewOut(v)] : []];
    }
    if (sql === 'SELECT id FROM inbox_views WHERE id = ? AND user = ? LIMIT 1 FOR UPDATE') {
      const v = T.inbox_views.find(x => x.id === Number(p[0]) && x.user === Number(p[1]));
      return [v ? [{ id: v.id }] : []];
    }
    if (sql === 'SELECT COUNT(*) AS n FROM inbox_views WHERE user = ?') {
      return [[{ n: T.inbox_views.filter(v => v.user === Number(p[0])).length }]];
    }
    if (sql === 'INSERT INTO inbox_views (user, name, mailbox_ids, filters, is_default, sort_order) VALUES (?, ?, ?, ?, ?, ?)') {
      const id = ++seq.inbox_views;
      T.inbox_views.push({ id, user: Number(p[0]), name: p[1], mailbox_ids: p[2], filters: p[3], is_default: Number(p[4]), sort_order: Number(p[5]) });
      return [{ insertId: id, affectedRows: 1 }];
    }
    if (sql === 'UPDATE inbox_views SET is_default = 0 WHERE user = ? AND id <> ?') {
      let n = 0;
      for (const v of T.inbox_views) if (v.user === Number(p[0]) && v.id !== Number(p[1])) { v.is_default = 0; n++; }
      return [{ affectedRows: n }];
    }
    if ((m = /^UPDATE inbox_views SET (.+) WHERE id = \? AND user = \?$/.exec(sql))) {
      const cols = m[1].split(', ').map(s => { const mm = /^(name|mailbox_ids|filters|is_default|sort_order) = \?$/.exec(s); if (!mm) throw new Error(`mailboxS2World: unknown view SET ${s}`); return mm[1]; });
      const id = Number(p[cols.length]); const user = Number(p[cols.length + 1]);
      const v = T.inbox_views.find(x => x.id === id && x.user === user);
      if (v) cols.forEach((c, i) => { v[c] = c === 'is_default' || c === 'sort_order' ? Number(p[i]) : p[i]; });
      return [{ affectedRows: v ? 1 : 0 }];
    }
    if (sql === 'DELETE FROM inbox_views WHERE id = ? AND user = ?') {
      const before = T.inbox_views.length;
      T.inbox_views = T.inbox_views.filter(v => !(v.id === Number(p[0]) && v.user === Number(p[1])));
      return [{ affectedRows: before - T.inbox_views.length }];
    }

    // ── case link ──
    if (sql === 'SELECT case_id, case_number, case_number_full FROM cases WHERE case_id = ? LIMIT 1') {
      const c = T.cases.find(x => ci(x.case_id, p[0]));
      return [c ? [clone(c)] : []];
    }
    if (sql === 'SELECT id, mailbox_id, folder, uid, message_id, provider_id, from_addr, to_addrs, subject, date, ingested_at, (ingested_at > NOW() - INTERVAL ? MINUTE) AS fresh, body_text, body_html, log_id FROM mail_messages WHERE id = ? LIMIT 1 FOR UPDATE') {
      const x = T.mail_messages.find(r => r.id === Number(p[1]));
      const fresh = x && x.ingested_at ? (x.ingested_at.getTime() > Date.now() - Number(p[0]) * 60_000 ? 1 : 0) : null;
      return [x ? [{ id: x.id, mailbox_id: x.mailbox_id, folder: x.folder, uid: x.uid, message_id: x.message_id, provider_id: x.provider_id, from_addr: x.from_addr, to_addrs: x.to_addrs, subject: x.subject, date: x.date ? new Date(x.date) : null, ingested_at: x.ingested_at ? new Date(x.ingested_at) : null, fresh, body_text: x.body_text, body_html: x.body_html, log_id: x.log_id }] : []];
    }
    if (sql === 'SELECT DISTINCT provider_id FROM mail_messages WHERE message_id = ? AND provider_id IS NOT NULL') {
      const seen = new Set();
      for (const r of T.mail_messages) if (ci(r.message_id, p[0]) && r.provider_id != null) seen.add(r.provider_id);
      return [[...seen].map(provider_id => ({ provider_id }))];
    }
    if (sql === 'SELECT e.log_id FROM email_ingest_executions e JOIN log l ON l.log_id = e.log_id WHERE e.message_id IN (?) ORDER BY e.id ASC LIMIT 1') {
      const keys = p[0].map(k => String(k).toLowerCase());
      const e = T.email_ingest_executions
        .filter(x => x.log_id != null && x.message_id != null && keys.includes(String(x.message_id).toLowerCase()) && logRow(x.log_id))
        .sort((a, b) => a.id - b.id)[0];
      return [e ? [{ log_id: e.log_id }] : []];
    }
    if (sql === 'SELECT log_id FROM mail_messages WHERE message_id = ? AND id <> ? AND log_id IS NOT NULL ORDER BY id ASC LIMIT 1') {
      const x = T.mail_messages.filter(r => ci(r.message_id, p[0]) && r.id !== Number(p[1]) && r.log_id != null).sort((a, b) => a.id - b.id)[0];
      return [x ? [{ log_id: x.log_id }] : []];
    }
    if (sql === 'SELECT id, ingest_folders, ingest_state FROM mailboxes WHERE id = ? LIMIT 1') {
      const b = mailboxRow(p[0]);
      return [b ? [{ id: b.id, ingest_folders: parseJsonCol(b.ingest_folders), ingest_state: parseJsonCol(b.ingest_state) }] : []];
    }
    if (sql === 'UPDATE mail_messages SET log_id = ? WHERE id = ? AND log_id IS NULL') {
      const x = T.mail_messages.find(r => r.id === Number(p[1]) && r.log_id == null);
      if (x) x.log_id = Number(p[0]);
      return [{ affectedRows: x ? 1 : 0 }];
    }
    // ── case UNLINK (A13X) ──
    if (sql === 'SELECT id, message_id, provider_id, log_id FROM mail_messages WHERE id = ? LIMIT 1 FOR UPDATE') {
      const x = T.mail_messages.find(r => r.id === Number(p[0]));
      return [x ? [{ id: x.id, message_id: x.message_id, provider_id: x.provider_id, log_id: x.log_id }] : []];
    }
    if (sql === "SELECT l.log_about_type, l.log_about_id, c.case_number, c.case_number_full FROM log l LEFT JOIN cases c ON l.log_about_type = 'case' AND c.case_id = l.log_about_id WHERE l.log_id = ? LIMIT 1") {
      const l = logRow(p[0]);
      if (!l) return [[]];
      const c = l.log_about_type === 'case' ? T.cases.find(x => ci(x.case_id, l.log_about_id)) : null;
      return [[{ log_about_type: l.log_about_type == null ? null : l.log_about_type, log_about_id: l.log_about_id == null ? null : l.log_about_id,
        case_number: c ? c.case_number : null, case_number_full: c ? c.case_number_full : null }]];
    }
    if (sql === 'UPDATE log SET log_about_type = NULL, log_about_id = NULL WHERE log_id = ?') {
      const l = logRow(p[0]);
      if (l) { l.log_about_type = null; l.log_about_id = null; }
      return [{ affectedRows: l ? 1 : 0 }];
    }

    // ── logService.createLogEntry ──
    if ((m = /^INSERT INTO log \(log_type, log_date, log_link, log_link_type, log_link_id, log_about_type, log_about_id, log_by, log_data, log_extra, log_from, log_to, log_subject, log_message, log_direction\) VALUES \(\?, (CONVERT_TZ\(\?, '\+00:00', \?\)|CONVERT_TZ\(NOW\(\), @@session\.time_zone, \?\)), \?, \?, \?, \?, \?, \?, \?, \?, \?, \?, \?, \?, \?\)$/.exec(sql))) {
      const withDate = m[1].startsWith('CONVERT_TZ(?');
      const q = [...p];
      const row = { log_type: q.shift() };
      row.log_date_utc = withDate ? q.shift() : null; // the UTC instant bound (the conversion to the firm's zone is the engine's)
      row.log_zone = q.shift();                       // the firm's zone, bound into that CONVERT_TZ
      if (typeof row.log_zone !== 'string' || !/^[A-Za-z]+\/[A-Za-z_]+$/.test(row.log_zone)) throw new Error('mailboxS2World: log insert has no zone parameter');
      Object.assign(row, {
        log_link: q[0], log_link_type: q[1], log_link_id: q[2], log_about_type: q[3], log_about_id: q[4],
        log_by: q[5], log_data: q[6], log_extra: q[7], log_from: q[8], log_to: q[9], log_subject: q[10],
        log_message: q[11], log_direction: q[12],
      });
      if (q.length !== 13) throw new Error('mailboxS2World: log insert params mismatch');
      row.log_id = ++seq.log;
      T.log.push(row);
      return [{ insertId: row.log_id, affectedRows: 1 }];
    }
    // ── logService.getLogEntry (setLogAbout's existence check) ──
    if (sql.startsWith('SELECT l.*, u.user_name AS by_name,') && sql.endsWith('WHERE l.log_id = ?')) {
      const l = logRow(p[0]);
      return [l ? [{ ...clone(l), by_name: null, about_case_id: null, about_case_number: null, about_contact_id: null, about_contact_name: null }] : []];
    }
    if (sql === 'UPDATE log SET log_about_type = ?, log_about_id = ? WHERE log_id = ?') {
      const l = logRow(p[2]);
      if (l) { l.log_about_type = p[0]; l.log_about_id = p[1]; }
      return [{ affectedRows: l ? 1 : 0 }];
    }

    // ── the tasks made from a message (services/taskOriginService.js) ──
    if (sql === 'SELECT id, message_id FROM mail_messages WHERE message_id IN (?)') {
      return [T.mail_messages.filter(r => r.message_id && p[0].some(x => ci(r.message_id, x))).map(r => ({ id: r.id, message_id: r.message_id }))];
    }
    if (sql === TASKS_OF_MAIL) {
      const out = [];
      for (const t of T.tasks.filter(x => x.task_status !== 'Deleted')) {
        const from = new Set();
        if (t.task_origin_type === 'email' && p[0].includes(t.task_origin_id)) from.add(t.task_origin_id);
        if (t.task_link_type === 'email' && p[1].includes(t.task_link_id)) from.add(Number(t.task_link_id));
        for (const mail_id of from) out.push({ mail_id, task_id: t.task_id, task_title: t.task_title, task_status: t.task_status, due: t.task_due || null, task_to: t.task_to, user_name: (T.users.find(u => u.user === t.task_to) || {}).user_name || null });
      }
      return [out];
    }

    // ── tags (services/commTagService.js) ──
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
    if (sql === 'SELECT id, thread_key FROM mail_messages WHERE id = ? LIMIT 1') return [T.mail_messages.filter(m => m.id === p[0]).map(m => ({ id: m.id, thread_key: m.thread_key }))];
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
    if (sql === TAGS_OF_MAIL) {
      const of = (ids, kind) => T.mail_messages.filter(m => ids.includes(m.id)).flatMap(m => tagRows(tagLinksOf(m).filter(l => l.kind === kind)).map(r => ({ mail_id: m.id, ...r })));
      return [[...of(p[0], 'email'), ...of(p[1], 'message')].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.tag_id - b.tag_id)];
    }

    // ── trusted image senders (per user) ──
    if (sql === 'SELECT address FROM mail_image_senders WHERE user = ? AND address IN (?)') {
      const want = new Set(p[1].map(a => String(a).toLowerCase()));
      return [T.mail_image_senders.filter(r => r.user === Number(p[0]) && want.has(String(r.address).toLowerCase())).map(r => ({ address: r.address }))];
    }
    if (sql === 'SELECT address, created_at FROM mail_image_senders WHERE user = ? ORDER BY address ASC') {
      return [T.mail_image_senders.filter(r => r.user === Number(p[0])).sort((a, b) => String(a.address).localeCompare(String(b.address)))
        .map(r => ({ address: r.address, created_at: new Date(r.created_at) }))];
    }
    if (sql === 'INSERT INTO mail_image_senders (user, address) VALUES (?, ?) ON DUPLICATE KEY UPDATE address = address') {
      const dup = T.mail_image_senders.find(r => r.user === Number(p[0]) && ci(r.address, p[1]));
      if (dup) return [{ affectedRows: 1, insertId: dup.id }];   // CLIENT_FOUND_ROWS: unchanged row = 1
      const id = ++seq.mail_image_senders;
      T.mail_image_senders.push({ id, user: Number(p[0]), address: p[1], created_at: new Date() });
      return [{ affectedRows: 1, insertId: id }];
    }
    if (sql === 'DELETE FROM mail_image_senders WHERE user = ? AND address = ?') {
      const before = T.mail_image_senders.length;
      T.mail_image_senders = T.mail_image_senders.filter(r => !(r.user === Number(p[0]) && ci(r.address, p[1])));
      return [{ affectedRows: before - T.mail_image_senders.length }];
    }

    // ── related (contacts + client cases behind a conversation) ──
    if (sql === 'SELECT thread_key FROM mail_messages WHERE id = ? LIMIT 1') {
      const x = T.mail_messages.find(r => r.id === Number(p[0]));
      return [x ? [{ thread_key: x.thread_key }] : []];
    }
    const REL_HEAD = 'SELECT m.from_addr, m.to_addrs, m.cc_addrs FROM mail_messages m WHERE m.thread_key = ? AND ';
    const REL_TAIL = ' ORDER BY m.date DESC, m.id DESC LIMIT ?';
    if (sql.startsWith(REL_HEAD) && sql.endsWith(REL_TAIL)) {
      const d = parseDisj(sql.slice(REL_HEAD.length, sql.length - REL_TAIL.length), p, 1);
      if (d.pi !== p.length - 1) throw new Error('mailboxS2World: related params mismatch');
      return [T.mail_messages.filter(x => ci(x.thread_key, p[0]) && d.test(x)).sort(cmpDesc).slice(0, Number(p[d.pi]))
        .map(x => ({ from_addr: x.from_addr, to_addrs: x.to_addrs, cc_addrs: x.cc_addrs }))];
    }
    if (sql === 'SELECT from_addr, to_addrs, cc_addrs FROM mail_messages WHERE id = ? LIMIT 1') {
      const x = T.mail_messages.find(r => r.id === Number(p[0]));
      return [x ? [{ from_addr: x.from_addr, to_addrs: x.to_addrs, cc_addrs: x.cc_addrs }] : []];
    }
    if (sql === 'SELECT address FROM mailboxes') return [T.mailboxes.map(b => ({ address: b.address }))];
    // firstSeen: the scope disjunction, then LIKE narrows and the REGEXP pins
    const FS_HEAD = 'SELECT MIN(m.date) AS first_date FROM mail_messages m WHERE ';
    const FS_TAIL = " AND (m.from_addr LIKE ? OR m.to_addrs LIKE ? OR m.cc_addrs LIKE ?) AND CONCAT_WS(',', m.from_addr, m.to_addrs, m.cc_addrs) REGEXP ?";
    if (sql.startsWith(FS_HEAD) && sql.endsWith(FS_TAIL)) {
      const d = parseDisj(sql.slice(FS_HEAD.length, sql.length - FS_TAIL.length), p, 0);
      if (d.pi !== p.length - 4) throw new Error('mailboxS2World: first-seen params mismatch');
      const re = icu(p[d.pi + 3]);
      const hits = T.mail_messages.filter(x => d.test(x)
        && (like(x.from_addr, p[d.pi]) || like(x.to_addrs, p[d.pi + 1]) || like(x.cc_addrs, p[d.pi + 2]))
        && re.test([x.from_addr, x.to_addrs, x.cc_addrs].filter(v => v != null).join(','))
        && x.date != null);
      const min = hits.reduce((acc, x) => (acc == null || ms(x.date) < acc ? ms(x.date) : acc), null);
      return [[{ first_date: min == null ? null : new Date(min) }]];
    }
    if (sql === 'SELECT ce.email, c.contact_id, c.contact_name, c.contact_kind FROM contact_emails ce JOIN contacts c ON c.contact_id = ce.contact_id WHERE ce.email IN (?) AND ce.end_date IS NULL') {
      const want = new Set(p[0].map(a => String(a).toLowerCase()));
      const out = [];
      for (const e of T.contact_emails) {
        if (e.end_date != null || !want.has(String(e.email).toLowerCase())) continue;
        const c = T.contacts.find(x => x.contact_id === e.contact_id);
        if (c) out.push({ email: e.email, contact_id: c.contact_id, contact_name: c.contact_name, contact_kind: c.contact_kind });
      }
      return [out];
    }
    if (sql === 'SELECT cr.case_relate_client_id AS contact_id, cr.case_relate_type AS relation, ca.case_id, ca.case_number, ca.case_number_full, ca.case_type, ca.case_stage, ca.case_status, ca.case_open_date FROM case_relate cr JOIN cases ca ON ca.case_id = cr.case_relate_case_id WHERE cr.case_relate_client_id IN (?) AND cr.case_relate_type IN (?)') {
      const who = new Set(p[0].map(Number)); const types = new Set(p[1]);
      const out = [];
      for (const r of T.case_relate) {
        if (!who.has(r.case_relate_client_id) || !types.has(r.case_relate_type)) continue;
        const ca = T.cases.find(x => ci(x.case_id, r.case_relate_case_id));
        if (ca) out.push({ contact_id: r.case_relate_client_id, relation: r.case_relate_type, case_id: ca.case_id, case_number: ca.case_number, case_number_full: ca.case_number_full,
          case_type: ca.case_type, case_stage: ca.case_stage, case_status: ca.case_status, case_open_date: ca.case_open_date ? new Date(ca.case_open_date) : null });
      }
      return [out];
    }

    // ── lib/auth.jwtOrApiKey's fire-and-forget audit row ──
    if (sql === 'INSERT INTO jwt_api_audit_log (route, method, headers, query_params, body, ip_address, user_agent, auth_type, username, auth_status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)') {
      T.jwt_api_audit_log = T.jwt_api_audit_log || [];
      T.jwt_api_audit_log.push({ route: p[0], method: p[1], auth_type: p[7], username: p[8], auth_status: p[9] });
      return [{ affectedRows: 1 }];
    }

    throw new Error(`mailboxS2World: unknown statement: ${sql.slice(0, 240)}`);
  }

  const conn = {
    query,
    async beginTransaction() { snapshot = clone(T); },
    async commit() { snapshot = null; },
    async rollback() { if (snapshot) { for (const k of Object.keys(T)) T[k] = snapshot[k]; snapshot = null; } },
    release() {},
    destroy() {},
  };
  W.db = { query, getConnection: async () => conn };
  return W;
}

module.exports = { makeWorld, likeToRegExp };
