// tests/helpers/phoneSPHWorld.js
//
/**
 * Test world for the comms slice S-PH suites (tests/phoneSPH.*.test.js):
 * per-line phone reading (services/phoneCommsService.js), the phone_line
 * branches of services/mailboxService.js (getAccess / listReadable /
 * listSendable / grant CRUD on phone lines), routes/api.phoneComms.js and the
 * staff-JWT gate in routes/internal/{sms,mms}.js.
 *
 * A stateful fake MySQL in the tests/helpers/mailboxS1World.js style: each
 * statement the code issues is matched by its EXACT normalized text and
 * evaluated against stored rows. UNKNOWN STATEMENTS THROW — a new or edited
 * query fails a test instead of returning nothing. The SQL itself (the
 * generated column, the GROUP BY, the keyset, the contact probe, the plans)
 * runs on MySQL 8 in tests/phoneSPH.mysql.test.js (gated), which also holds
 * this world's answers to the engine's on one shared seed (SPH_SEED).
 *
 * Fidelity notes:
 *   - line attribution = lineOf(): direction 'incoming' → to_number, else
 *     from_number (NULL direction included) — the generated column
 *     phone_event_log.line_number; the twin proves the two agree.
 *   - ORDER BY processed_at DESC, id DESC; keyset (processed_at < t OR
 *     (processed_at = t AND id < i)); GROUP BY other_party with MAX(id) /
 *     COUNT(*); HAVING MAX(id) < ?; LIMIT — all evaluated, not scripted.
 *   - processed_at is a Date (mysql2 + timezone 'Z'); a keyset param is the
 *     'YYYY-MM-DD HH:MM:SS' UTC text the service binds.
 *   - JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.k')) → the string, or null
 *     when the key is absent.
 *   - contact_phones.phone_active_uniq = phone while end_date IS NULL, else
 *     NULL (the generated unique column).
 *   - channel_grants UNIQUE(user, channel_type, channel_id) → ER_DUP_ENTRY.
 *   - search (slice PS): LIKE with '\\' escapes, case-insensitive (general_ci);
 *     `x LIKE NULL` / `x IN (NULL)` / `id = NULL` match nothing; the list reads' search
 *     predicate is evaluated, the matcher statements' DISTINCT / ORDER BY /
 *     LIMIT too. cases + case_relate rows come from W.kase().
 *   - tags: ?tag_id='s JOIN and HAVING are evaluated on the groups; a JOIN without
 *     its HAVING narrows nothing, as on the engine.
 */

'use strict';

const { answerOptout } = require('./optoutFake');
const { answerTags, rowsOf } = require('./commTagFake');
const { EG, effectiveGrants, effectiveFor, answerGrantRead } = require('./effectiveGrants');

const norm = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const clone = (v) => structuredClone(v);

const LINE_COLS = 'pl.id, pl.phone_number, pl.display_name, pl.provider, pl.active, pl.mms_capable';
const LINE_COUNTS = "(SELECT COUNT(*) FROM channel_grants cg WHERE cg.channel_type = 'phone_line' AND cg.channel_id = pl.id AND cg.user <> -1) AS grant_count, (SELECT COUNT(*) FROM channel_grants cg WHERE cg.channel_type = 'phone_line' AND cg.channel_id = pl.id AND cg.user = -1) AS grant_everyone";
const LINE_SELECT = 'SELECT id, phone_number, display_name, provider, active, mms_capable FROM phone_lines';
const GRANT_SELECT = 'SELECT g.id, g.user, u.username, u.user_name, u.user_auth, g.channel_type, g.channel_id, g.can_read, g.can_send, g.can_manage, g.granted_by, gb.username AS granted_by_username, g.created_at FROM channel_grants g LEFT JOIN users u ON u.user = g.user LEFT JOIN users gb ON gb.user = g.granted_by';
// ?kind=sms (texts only) adds this before the GROUP BY of both conversation lists
const SMS_ONLY = " AND event_type = 'sms'";
const withKind = (group) => [group, group.replace(' GROUP BY other_party', `${SMS_ONLY} GROUP BY other_party`)];
const groupTail = (sql, group) => withKind(group).flatMap((g) => [`${g} ORDER BY last_id DESC LIMIT ?`, `${g} HAVING MAX(id) < ? ORDER BY last_id DESC LIMIT ?`]).includes(sql);
const CONVO_GROUP = "SELECT other_party, MAX(id) AS last_id, COUNT(*) AS n FROM phone_event_log FORCE INDEX (idx_phone_event_line) WHERE line_number = ? AND suppressed = 0 AND other_party IS NOT NULL GROUP BY other_party";
const CONVO_LATEST = "SELECT id, event_type, direction, body, processed_at, line_number, JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.ts')) AS ts, JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.started_at')) AS started_at, JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.ended_at')) AS ended_at, JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.provider_status')) AS provider_status FROM phone_event_log WHERE id IN (?)";
const MSGS = "SELECT id, event_type, direction, body, processed_at, log_id, delivery_state, delivery_reason, delivery_code, JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.ts')) AS ts, JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.started_at')) AS started_at, JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.ended_at')) AS ended_at, JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.provider_status')) AS provider_status FROM phone_event_log WHERE line_number = ? AND other_party = ? AND suppressed = 0";
const CALLS = "SELECT id, direction, other_party, processed_at, log_id, JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.started_at')) AS started_at, JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.ended_at')) AS ended_at, JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.provider_status')) AS provider_status FROM phone_event_log FORCE INDEX (idx_phone_event_line) WHERE line_number = ? AND event_type = 'call' AND suppressed = 0";
const JSONS = "JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.ts')) AS ts, JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.started_at')) AS started_at, JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.ended_at')) AS ended_at, JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.provider_status')) AS provider_status";
// All numbers (every readable line at once)
const ALL_GROUP = "SELECT other_party, MAX(id) AS last_id, COUNT(*) AS n, GROUP_CONCAT(DISTINCT line_number ORDER BY line_number SEPARATOR ',') AS line_numbers FROM phone_event_log e WHERE line_number IN (?) AND suppressed = 0 AND other_party IS NOT NULL AND NOT EXISTS (SELECT 1 FROM phone_lines pl WHERE pl.phone_number = e.other_party) GROUP BY other_party";
const ALL_MSGS = `SELECT id, event_type, direction, body, processed_at, log_id, line_number, delivery_state, delivery_reason, delivery_code, ${JSONS} FROM phone_event_log WHERE other_party = ? AND line_number IN (?) AND suppressed = 0`;
const ALL_USED = 'SELECT DISTINCT line_number FROM phone_event_log WHERE other_party = ? AND line_number IN (?) AND suppressed = 0';
const ALL_CALLS = "SELECT id, direction, other_party, processed_at, log_id, line_number, JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.started_at')) AS started_at, JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.ended_at')) AS ended_at, JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.provider_status')) AS provider_status FROM phone_event_log WHERE line_number IN (?) AND event_type = 'call' AND suppressed = 0";
const KEYSET = ' AND (processed_at < ? OR (processed_at = ? AND id < ?))';
const ORDER_TAIL = ' ORDER BY processed_at DESC, id DESC LIMIT ?';
const CONTACTS = 'SELECT cp.phone, c.contact_id, c.contact_name FROM contact_phones cp JOIN contacts c ON c.contact_id = cp.contact_id WHERE cp.phone_active_uniq IN (?)';
const FIRST_SEEN = 'SELECT MIN(processed_at) AS first_at FROM phone_event_log WHERE other_party = ? AND line_number IN (?) AND suppressed = 0';
// comms-polish-2 B: read state (phoneCommsService "READ STATE") — statement text lifted from the service at patch time
const RS_ROWS = "SELECT line_number, other_party, read_through_id FROM phone_read_state WHERE user = ? AND (line_number IN (?) OR line_number = '*')";
const RS_LAST_IN = "SELECT line_number, other_party, MAX(id) AS last_in_id FROM phone_event_log WHERE other_party IN (?) AND line_number IN (?) AND suppressed = 0 AND direction = 'incoming' AND (event_type = 'sms' OR LOWER(JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.provider_status'))) IN ('no-answer', 'missed')) GROUP BY line_number, other_party";
const RS_COUNTS = "SELECT line_number, other_party, MAX(id) AS last_in_id FROM phone_event_log FORCE INDEX (idx_phone_event_line) WHERE line_number IN (?) AND suppressed = 0 AND other_party IS NOT NULL AND direction = 'incoming' AND (event_type = 'sms' OR LOWER(JSON_UNQUOTE(JSON_EXTRACT(raw_extra, '$.provider_status'))) IN ('no-answer', 'missed')) GROUP BY line_number, other_party";
const RS_UPSERT = "INSERT INTO phone_read_state (user, line_number, other_party, read_through_id, read_at) VALUES (?, ?, ?, ?, UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE read_through_id = ?, read_at = UTC_TIMESTAMP()";
const RS_MAX_PARTY = "SELECT MAX(id) AS m FROM phone_event_log WHERE other_party = ? AND line_number IN (?) AND suppressed = 0";
const RS_MAX_LINES = "SELECT MAX(id) AS m FROM phone_event_log WHERE line_number IN (?) AND suppressed = 0";
const RS_DELETE = "DELETE FROM phone_read_state WHERE user = ? AND line_number IN (?) AND other_party <> ? AND read_through_id <= ?";
const RS_LOCK = "INSERT INTO phone_read_state (user, line_number, other_party, read_through_id, read_at) VALUES (?, '*', '*', 0, UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE read_through_id = read_through_id";
const RS_MARKS = "SELECT rs.user, rs.line_number, rs.other_party, rs.read_through_id, rs.read_at, u.user_name, u.user_initials FROM phone_read_state rs LEFT JOIN users u ON u.user = rs.user WHERE rs.user > 0 AND rs.line_number IN (?) AND rs.other_party IN (?) ORDER BY rs.read_at DESC, rs.user DESC";
// comms-polish-2 A4: the case a logged item is about (one probe per thread page; phoneCommsService.caseTagsFor)
const CASE_TAGS = "SELECT l.log_id, l.log_about_id AS case_id, c.case_number, c.case_number_full FROM log l LEFT JOIN cases c ON c.case_id = l.log_about_id WHERE l.log_id IN (?) AND l.log_about_type = 'case'";
// Search (slice PS): the list reads' predicate (its three params follow the
// statement's FIRST param in all four), the two name matchers and the ref
// matcher's PK lookup.
const SEARCH = ' AND (other_party LIKE ? OR other_party IN (?) OR id = ?)';
const REF_MATCH = 'SELECT e.id, e.event_type, e.other_party, e.line_number, EXISTS (SELECT 1 FROM phone_lines pl WHERE pl.phone_number = e.other_party) AS firm_party FROM phone_event_log e WHERE e.id = ? AND e.line_number IN (?) AND e.suppressed = 0';
const IN_LINES_LOGGED = 'EXISTS (SELECT 1 FROM phone_event_log e WHERE e.other_party = cp.phone_active_uniq AND e.line_number IN (?) AND e.suppressed = 0)';
const CONTACT_MATCH = `SELECT cp.phone_active_uniq AS phone FROM contacts c JOIN contact_phones cp ON cp.contact_id = c.contact_id WHERE c.contact_name LIKE ? AND cp.phone_active_uniq IS NOT NULL AND ${IN_LINES_LOGGED} ORDER BY c.contact_id DESC, cp.phone_active_uniq LIMIT ?`;
const CASE_MATCH = `SELECT DISTINCT cp.phone_active_uniq AS phone, cs.case_id, cs.case_number, cs.case_number_full, cs.case_caption FROM cases cs JOIN case_relate cr ON cr.case_relate_case_id = cs.case_id JOIN contact_phones cp ON cp.contact_id = cr.case_relate_client_id WHERE (cs.case_number LIKE ? OR cs.case_number_full LIKE ? OR cs.case_caption LIKE ?) AND cr.case_relate_type IN ('Primary', 'Secondary') AND cp.phone_active_uniq IS NOT NULL AND ${IN_LINES_LOGGED} ORDER BY cs.case_id DESC, cp.phone_active_uniq LIMIT ?`;

/** MySQL LIKE ('\\' escapes, case-insensitive like utf8mb4_general_ci); a NULL side matches nothing. */
function likeMatch(value, pattern) {
  if (value == null || pattern == null) return false;
  let re = '';
  const pat = String(pattern);
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i];
    if (ch === '\\' && i + 1 < pat.length) { re += pat[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); continue; }
    if (ch === '%') re += '[\\s\\S]*';
    else if (ch === '_') re += '[\\s\\S]';
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`, 'i').test(String(value));
}

/** The attribution rule — the JS twin of phone_event_log.line_number. */
function lineOf(e) {
  return e.direction === 'incoming' ? e.to_number : e.from_number;
}

/** 'YYYY-MM-DD HH:MM:SS' (UTC) → ms. */
function sqlTimeMs(s) {
  return Date.parse(`${String(s).replace(' ', 'T')}Z`);
}

function dupErr() {
  return Object.assign(new Error("Duplicate entry for key 'uq_channel_grants_user_channel'"), { code: 'ER_DUP_ENTRY', errno: 1062 });
}

/** Lines as live (2026-10-12) + one inactive line (7). */
const LINES = [
  { id: 1, phone_number: '2485592400', display_name: 'Stuart', provider: 'ringcentral', active: 1, mms_capable: 1, credential_id: 1, provider_id: null },
  { id: 2, phone_number: '2489654574', display_name: 'Shoshana', provider: 'quo', active: 1, mms_capable: 0, credential_id: 2, provider_id: 'PNx2' },
  { id: 3, phone_number: '2489655355', display_name: 'Rena', provider: 'quo', active: 1, mms_capable: 0, credential_id: 2, provider_id: 'PNx3' },
  { id: 4, phone_number: '2486213656', display_name: 'rc2', provider: 'ringcentral', active: 1, mms_capable: 1, credential_id: 1, provider_id: null },
  { id: 6, phone_number: '2484179800', display_name: 'office', provider: 'quo', active: 1, mms_capable: 0, credential_id: 2, provider_id: 'PNx6' },
  { id: 7, phone_number: '2480000007', display_name: 'retired', provider: 'quo', active: 0, mms_capable: 0, credential_id: 2, provider_id: 'PNx7' },
];

const USERS = [
  { user: 0, username: 'automations', user_name: 'Automations', user_auth: 'authorized', roles: 'automation', default_phone: null },
  { user: 1, username: 'Ssandweiss', user_name: 'Stuart', user_auth: 'authorized', roles: 'staff,attorney', default_phone: '2485592400' },
  { user: 5, username: 'sb', user_name: 'Shoshana', user_auth: 'authorized', roles: 'staff', default_phone: '2489654574' },
  { user: 6, username: 'IT', user_name: 'Fred', user_auth: 'authorized', roles: 'it,admin,form_dev,su', default_phone: '2486213656' },
  { user: 7, username: 'demoted', user_name: 'Demoted', user_auth: 'authorized', roles: 'staff', default_phone: null },
  { user: 9, username: 'nobody', user_name: 'Nobody', user_auth: 'authorized', roles: 'staff', default_phone: null },
  { user: 22, username: 'RENA', user_name: 'Rena', user_auth: 'authorized', roles: 'staff', default_phone: '2489655355' },
];

const TASKS_OF_PHONE = "SELECT e.other_party, t.task_id, t.task_title, t.task_status, DATE_FORMAT(t.task_due, '%Y-%m-%d') AS due, t.task_to, u.user_name FROM tasks t JOIN phone_event_log e ON e.id = t.task_origin_id LEFT JOIN users u ON u.user = t.task_to WHERE t.task_origin_type = 'phone' AND t.task_status <> 'Deleted' AND e.line_number IN (?) AND e.other_party IN (?)";

// services/commTagService.js, verbatim (normalized): the lists' "tag = X" and the tags of a page or a thread.
const TAG_JOIN = " LEFT JOIN comm_tag_links tl ON tl.kind = 'phone' AND tl.conv_key = CONCAT(line_number, '|', other_party) AND tl.tag_id = ?";
const TAG_COUNT = 'COUNT(tl.tag_id) > 0';
const TAGS_OF_PHONE = "SELECT tl.conv_key, t.id AS tag_id, t.name, t.colour, tl.set_by, tl.set_at, u.user_name, u.user_initials FROM comm_tag_links tl JOIN comm_tags t ON t.id = tl.tag_id LEFT JOIN users u ON u.user = tl.set_by WHERE tl.kind = 'phone' AND tl.conv_key IN (?) ORDER BY t.name, t.id, tl.set_at, tl.conv_key";

function makeWorld() {
  const T = {
    users: clone(USERS),
    phone_lines: clone(LINES),
    channel_grants: [],
    phone_event_log: [],
    tasks: [],
    comm_tags: [], comm_tag_links: [], comm_tag_events: [],
    contacts: [],
    contact_phones: [],
    cases: [],
    case_relate: [],
    log: [],              // comms-polish-2 A4: firm-log rows the thread items point at (log_id → about-link)
    phone_read_state: [], // comms-polish-2 B: { user, line_number, other_party, read_through_id, read_at }
    admin_audit_log: [],
    jwt_api_audit_log: [],
    mailboxes: [],
    app_settings: {},     // key → value (comms archive S4: comms_archive_admins)
    comms_media: [],      // comms archive S4: the thread decoration reads it (empty = no archive)
  };
  const seq = { channel_grants: 0, phone_event_log: 0, admin_audit_log: 0, log: 9000 };
  const statements = [];
  let clock = Date.parse('2026-10-01T12:00:00Z');

  const W = { T, statements, lineOf };

  /** A phone_event_log row; processed_at advances 1 minute per call unless given. */
  W.ev = (over = {}) => {
    clock += 60_000;
    const row = {
      id: ++seq.phone_event_log, provider: 'quo', provider_ref: `r${seq.phone_event_log}`, event_type: 'sms',
      direction: 'incoming', from_number: null, to_number: null, other_party: null, body: null,
      suppressed: 0, log_id: null, raw_extra: null, processed_at: new Date(clock), ...over,
    };
    if (!(row.processed_at instanceof Date)) row.processed_at = new Date(row.processed_at);
    T.phone_event_log.push(row);
    return row.id;
  };
  /** An SMS between a line and another party (direction decides the sides). */
  W.sms = (lineNum, party, direction = 'incoming', over = {}) => W.ev({
    event_type: 'sms', direction,
    from_number: direction === 'incoming' ? party : lineNum,
    to_number: direction === 'incoming' ? lineNum : party,
    other_party: party, body: over.body ?? `text ${seq.phone_event_log + 1}`,
    raw_extra: over.raw_extra !== undefined ? over.raw_extra : JSON.stringify({ ts: new Date(clock + 60_000 - 4000).toISOString(), line: lineNum }),
    ...over,
  });
  W.call = (lineNum, party, direction = 'incoming', over = {}) => W.ev({
    event_type: 'call', direction,
    from_number: direction === 'incoming' ? party : lineNum,
    to_number: direction === 'incoming' ? lineNum : party,
    other_party: party,
    raw_extra: over.raw_extra !== undefined ? over.raw_extra : JSON.stringify({
      line: lineNum, started_at: new Date(clock + 60_000 - 90_000).toISOString(),
      ended_at: new Date(clock + 60_000 - 5_000).toISOString(), provider_status: 'completed',
    }),
    ...over,
  });
  W.grant = (user, lineId, flags = {}) => {
    const row = { id: ++seq.channel_grants, user, channel_type: 'phone_line', channel_id: lineId,
      can_read: 0, can_send: 0, can_manage: 0, granted_by: 6, created_at: new Date('2026-10-12T00:00:00Z') };
    for (const [k, v] of Object.entries(flags)) row[k] = v ? 1 : 0;
    T.channel_grants.push(row);
    return row.id;
  };
  W.contact = (contactId, name, phone, { ended = false } = {}) => {
    if (!T.contacts.some(c => c.contact_id === contactId)) T.contacts.push({ contact_id: contactId, contact_name: name });
    T.contact_phones.push({ id: T.contact_phones.length + 1, contact_id: contactId, phone, end_date: ended ? '2026-01-01' : null });
  };
  /** A case and its relations: relates = [[contact_id, type], …]. */
  /** A firm-log row (what a phone event's log_id points at); `about` = { type, id } or nothing. Returns its log_id. */
  W.logRow = ({ about = null } = {}) => {
    const row = { log_id: ++seq.log, log_about_type: about ? about.type : null, log_about_id: about ? String(about.id) : null };
    T.log.push(row);
    return row.log_id;
  };
  W.kase = (caseId, { number = null, full = null, caption = null } = {}, relates = []) => {
    T.cases.push({ case_id: caseId, case_number: number, case_number_full: full, case_caption: caption });
    for (const [client, type] of relates) {
      T.case_relate.push({ case_relate_id: T.case_relate.length + 1, case_relate_case_id: caseId, case_relate_client_id: client, case_relate_type: type });
    }
  };

  const userRow = (id) => T.users.find(u => u.user === Number(id));
  const lineById = (id) => T.phone_lines.find(l => l.id === Number(id));
  const lineCols = (l) => ({ id: l.id, phone_number: l.phone_number, display_name: l.display_name, provider: l.provider, active: l.active, mms_capable: l.mms_capable });
  const grantFor = (user, type, id) => T.channel_grants.find(g => g.user === Number(user) && g.channel_type === type && g.channel_id === Number(id));
  const byLineId = (a, b) => a.id - b.id;
  const lineCounts = (l) => {
    const on = T.channel_grants.filter((x) => x.channel_type === 'phone_line' && Number(x.channel_id) === l.id);
    return { grant_count: on.filter((x) => x.user !== -1).length, grant_everyone: on.filter((x) => x.user === -1).length };
  };
  const json = (row, key) => {
    if (row.raw_extra == null) return null;
    const o = typeof row.raw_extra === 'string' ? JSON.parse(row.raw_extra) : row.raw_extra;
    if (!o || !Object.prototype.hasOwnProperty.call(o, key)) return null;
    const v = o[key];
    return v === null ? 'null' : (typeof v === 'string' ? v : JSON.stringify(v));
  };
  const desc = (a, b) => (b.processed_at - a.processed_at) || (b.id - a.id);
  function keyset(rows, p, at) {
    // (processed_at < t OR (processed_at = t AND id < i))
    const t = sqlTimeMs(p[at]);
    const t2 = sqlTimeMs(p[at + 1]);
    const id = Number(p[at + 2]);
    return rows.filter(r => r.processed_at.getTime() < t || (r.processed_at.getTime() === t2 && r.id < id));
  }
  function shapeGrant(g) {
    const u = userRow(g.user);
    const gb = userRow(g.granted_by);
    return {
      id: g.id, user: g.user, username: u ? u.username : null, user_name: u ? u.user_name : null, user_auth: u ? u.user_auth : null,
      channel_type: g.channel_type, channel_id: g.channel_id, can_read: g.can_read, can_send: g.can_send, can_manage: g.can_manage,
      granted_by: g.granted_by, granted_by_username: gb ? gb.username : null, created_at: g.created_at,
    };
  }

  async function query(sqlIn, params = []) {
    let sql = norm(sqlIn);
    let p = params || [];
    statements.push({ sql, params: clone(p) });
    let m;

    // ── services/optoutService (the send routes' opt-out gate) ──
    const oo = answerOptout(sql, p, { phones: T.contact_phones, contacts: T.contacts });
    if (oo) return oo;

    // ── tags: strip the conversation lists' JOIN and HAVING, keep them as a test of each group ──
    let tagIn = null;      // the tag asked for; a group counts when ANY of its events is on a conversation that has it
    if (sql.includes(TAG_JOIN)) {
      const tagId = p[0];
      const having = sql.includes(` HAVING ${TAG_COUNT}`) || sql.includes(` AND ${TAG_COUNT}`);
      if (having) tagIn = tagId;
      sql = sql.replace(TAG_JOIN, '').replace(` HAVING ${TAG_COUNT}`, '').replace(` AND ${TAG_COUNT}`, '');
      p = p.slice(1);
    }
    const hasTag = (e) => T.comm_tag_links.some(l => l.kind === 'phone' && l.conv_key === `${lineOf(e)}|${e.other_party}` && l.tag_id === tagIn);
    const tagsAnswer = answerTags(sql, p, W);
    if (tagsAnswer) return tagsAnswer;
    if (sql === TAGS_OF_PHONE) {
      const order = (a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.tag_id - b.tag_id || a.set_at - b.set_at || a.conv_key.localeCompare(b.conv_key);
      return [T.comm_tag_links.filter(l => l.kind === 'phone' && p[0].includes(l.conv_key)).map(l => ({ conv_key: l.conv_key, ...rowsOf(T, [l])[0] })).sort(order)];
    }
    if (sql === 'SELECT line_number, other_party FROM phone_event_log WHERE line_number = ? AND other_party = ? AND suppressed = 0 LIMIT 1') {
      const e = T.phone_event_log.find(x => lineOf(x) === String(p[0]) && x.other_party === String(p[1]) && Number(x.suppressed) === 0);
      return [e ? [{ line_number: lineOf(e), other_party: e.other_party }] : []];
    }

    // ── search (slice PS): strip the list reads' predicate, keep it as a filter ──
    let rowOk = () => true;
    if (sql.includes(SEARCH)) {
      const bare = sql.replace(SEARCH, '');
      const isList = groupTail(bare, CONVO_GROUP) || groupTail(bare, ALL_GROUP) ||
        [CALLS, ALL_CALLS].some(c => bare === `${c}${ORDER_TAIL}` || bare === `${c}${KEYSET}${ORDER_TAIL}`);
      if (!isList) throw new Error(`phoneSPHWorld: search predicate on an unscripted statement: ${sql}`);
      const [like, list, id] = [p[1], p[2], p[3]];
      rowOk = (e) => (e.other_party != null && (likeMatch(e.other_party, like) || list.some(x => x != null && String(x) === String(e.other_party))))
        || (id != null && e.id === Number(id));
      sql = bare;
      p = [p[0], ...p.slice(4)];
    }
    const logged = (phone, lines) => T.phone_event_log.some(e => e.other_party === phone && lines.has(String(lineOf(e))) && Number(e.suppressed) === 0);
    const activePhones = (contactId) => T.contact_phones.filter(cp => cp.contact_id === contactId && cp.end_date == null).map(cp => cp.phone);
    if (sql === REF_MATCH) {
      const lines = new Set(p[1].map(String));
      const firm = new Set(T.phone_lines.map(l => l.phone_number));
      const e = T.phone_event_log.find(x => x.id === Number(p[0]) && lineOf(x) != null && lines.has(String(lineOf(x))) && Number(x.suppressed) === 0);
      return [e ? [{ id: e.id, event_type: e.event_type, other_party: e.other_party, line_number: lineOf(e), firm_party: e.other_party != null && firm.has(e.other_party) ? 1 : 0 }] : []];
    }
    if (sql === CONTACT_MATCH) {
      const lines = new Set(p[1].map(String));
      const rows = [];
      for (const c of T.contacts) {
        if (!likeMatch(c.contact_name, p[0])) continue;
        for (const phone of activePhones(c.contact_id)) if (logged(phone, lines)) rows.push({ contact_id: c.contact_id, phone });
      }
      rows.sort((a, b) => (b.contact_id - a.contact_id) || a.phone.localeCompare(b.phone));
      return [rows.slice(0, Number(p[2])).map(r => ({ phone: r.phone }))];
    }
    if (sql === CASE_MATCH) {
      const lines = new Set(p[3].map(String));
      const seen = new Set();
      const rows = [];
      for (const cs of T.cases) {
        if (![cs.case_number, cs.case_number_full, cs.case_caption].some((v, i) => likeMatch(v, p[i]))) continue;
        for (const cr of T.case_relate) {
          if (cr.case_relate_case_id !== cs.case_id || !['Primary', 'Secondary'].includes(cr.case_relate_type)) continue;
          for (const phone of activePhones(cr.case_relate_client_id)) {
            const key = `${phone}|${cs.case_id}`;
            if (!logged(phone, lines) || seen.has(key)) continue;
            seen.add(key);
            rows.push({ phone, case_id: cs.case_id, case_number: cs.case_number, case_number_full: cs.case_number_full, case_caption: cs.case_caption });
          }
        }
      }
      const ci = (x) => String(x).toLowerCase();
      rows.sort((a, b) => (ci(a.case_id) < ci(b.case_id) ? 1 : ci(a.case_id) > ci(b.case_id) ? -1 : 0) || a.phone.localeCompare(b.phone));
      return [rows.slice(0, Number(p[4]))];
    }

    // ── comms-polish-2 B: read state ──
    // the unread-making rows: an incoming text, or a missed / unanswered incoming call (provider_status in raw_extra)
    const statusOf = (e) => { try { const j = JSON.parse(e.raw_extra || 'null'); return j && j.provider_status != null ? String(j.provider_status).toLowerCase() : null; } catch (_) { return null; } };
    const unreadMaking = (e) => e.direction === 'incoming' && (e.event_type === 'sms' || ['no-answer', 'missed'].includes(statusOf(e)));
    const groupLastIn = (rows) => {
      const g = new Map();
      for (const e of rows) { const k = `${lineOf(e)}|${e.other_party}`; g.set(k, Math.max(g.get(k) || 0, e.id)); }
      return [...g.entries()].map(([k, id]) => ({ line_number: k.split('|')[0], other_party: k.split('|')[1], last_in_id: id }));
    };
    if (sql === RS_ROWS) {
      const lines = new Set(p[1].map(String));
      return [T.phone_read_state.filter(r => r.user === Number(p[0]) && (lines.has(String(r.line_number)) || r.line_number === '*'))
        .map(r => ({ line_number: r.line_number, other_party: r.other_party, read_through_id: r.read_through_id }))];
    }
    if (sql === RS_LAST_IN) {
      const parties = new Set(p[0].map(String));
      const lines = new Set(p[1].map(String));
      return [groupLastIn(T.phone_event_log.filter(e => e.other_party != null && parties.has(String(e.other_party)) && lineOf(e) != null && lines.has(String(lineOf(e))) && Number(e.suppressed) === 0 && unreadMaking(e)))];
    }
    if (sql === RS_COUNTS) {
      const lines = new Set(p[0].map(String));
      return [groupLastIn(T.phone_event_log.filter(e => lineOf(e) != null && lines.has(String(lineOf(e))) && Number(e.suppressed) === 0 && e.other_party != null && unreadMaking(e)))];
    }
    if (sql === RS_UPSERT) {
      const [user, line, party, through] = [Number(p[0]), String(p[1]), String(p[2]), Number(p[3])];
      const row = T.phone_read_state.find(r => r.user === user && r.line_number === line && r.other_party === party);
      if (row) { row.read_through_id = Number(p[4]); row.read_at = new Date(clock); return [{ affectedRows: 2 }]; }
      T.phone_read_state.push({ user, line_number: line, other_party: party, read_through_id: through, read_at: new Date(clock) });
      return [{ affectedRows: 1 }];
    }
    if (sql === RS_LOCK) {
      if (T.phone_read_state.some(r => r.user === Number(p[0]) && r.line_number === '*' && r.other_party === '*')) return [{ affectedRows: 0 }];
      T.phone_read_state.push({ user: Number(p[0]), line_number: '*', other_party: '*', read_through_id: 0, read_at: new Date(clock) });
      return [{ affectedRows: 1 }];
    }
    if (sql === RS_MARKS) {
      const lines = new Set(p[0].map(String));
      const parties = new Set(p[1].map(String));
      return [T.phone_read_state.filter(r => r.user > 0 && lines.has(String(r.line_number)) && parties.has(String(r.other_party)))
        .sort((a, b) => new Date(b.read_at) - new Date(a.read_at) || b.user - a.user)
        .map(r => { const u = T.users.find(x => x.user === r.user); return { user: r.user, line_number: r.line_number, other_party: r.other_party, read_through_id: r.read_through_id, read_at: r.read_at, user_name: u && u.user_name != null ? u.user_name : null, user_initials: u && u.user_initials != null ? u.user_initials : null }; })];
    }
    if (sql === RS_MAX_PARTY) {
      const lines = new Set(p[1].map(String));
      const ids = T.phone_event_log.filter(e => e.other_party === String(p[0]) && lineOf(e) != null && lines.has(String(lineOf(e))) && Number(e.suppressed) === 0).map(e => e.id);
      return [[{ m: ids.length ? Math.max(...ids) : null }]];
    }
    if (sql === RS_MAX_LINES) {
      const lines = new Set(p[0].map(String));
      const ids = T.phone_event_log.filter(e => lineOf(e) != null && lines.has(String(lineOf(e))) && Number(e.suppressed) === 0).map(e => e.id);
      return [[{ m: ids.length ? Math.max(...ids) : null }]];
    }
    if (sql === RS_DELETE) {
      const lines = new Set(p[1].map(String));
      const before = T.phone_read_state.length;
      T.phone_read_state = T.phone_read_state.filter(r => !(r.user === Number(p[0]) && lines.has(String(r.line_number)) && r.other_party !== String(p[2]) && r.read_through_id <= Number(p[3])));
      return [{ affectedRows: before - T.phone_read_state.length }];
    }

    // ── comms-polish-2 A4: the thread page's case tags ──
    if (sql === CASE_TAGS) {
      const ids = new Set((p[0] || []).map(Number));
      return [T.log.filter(l => ids.has(Number(l.log_id)) && l.log_about_type === 'case').map(l => {
        const c = T.cases.find(x => String(x.case_id) === String(l.log_about_id));
        return { log_id: l.log_id, case_id: l.log_about_id, case_number: c ? c.case_number : null, case_number_full: c ? c.case_number_full : null };
      })];
    }

    // ── auth middleware + audit ──
    if (/^INSERT INTO jwt_api_audit_log/.test(sql)) {
      T.jwt_api_audit_log.push({ route: p[0], method: p[1], headers: JSON.parse(p[2]), query: JSON.parse(p[3]), body: JSON.parse(p[4]), auth_type: p[7], username: p[8] });
      return [{ insertId: T.jwt_api_audit_log.length, affectedRows: 1 }];
    }
    if (/^INSERT INTO admin_audit_log/.test(sql)) {
      T.admin_audit_log.push({ id: ++seq.admin_audit_log, tool: p[0], user_id: p[1], route: p[3], method: p[4], status: p[5], error_message: p[6], details: p[10] == null ? null : JSON.parse(p[10]) });
      return [{ insertId: seq.admin_audit_log, affectedRows: 1 }];
    }

    // ── mailboxService identity ──
    // A2: mailboxService.isSuperuser reads BOTH user_auth and roles (su member).
    if (sql === 'SELECT user_auth, roles, user_type FROM users WHERE user = ? LIMIT 1') {
      const u = T.users.find(x => x.user === Number(p[0]));
      return [u ? [{ user_auth: u.user_auth, roles: u.roles == null ? '' : String(u.roles) }] : []];
    }
    if (sql === 'SELECT user_auth, user_type FROM users WHERE user = ? LIMIT 1') {
      const u = userRow(p[0]);
      return [u ? [{ user_auth: u.user_auth }] : []];
    }
    if (sql === 'SELECT roles, user_type FROM users WHERE user = ? LIMIT 1') {
      const u = userRow(p[0]);
      return [u ? [{ roles: u.roles == null ? '' : u.roles }] : []];
    }
    if (sql === 'SELECT user, user_type, ai_as_staff FROM users WHERE user = ? LIMIT 1') {
      const u = userRow(p[0]);
      return [u ? [{ user: u.user }] : []];
    }
    const access = answerGrantRead(sql, p, T);
    if (access) return access;

    // ── mailboxService phone_line projections ──
    if (sql === `SELECT ${LINE_COLS} FROM phone_lines pl ORDER BY pl.id ASC`) {
      return [[...T.phone_lines].sort(byLineId).map(lineCols)];
    }
    if (sql === `SELECT ${LINE_COLS}, g.can_send, g.can_manage, g.own_send FROM phone_lines pl LEFT JOIN ${EG} g ON g.channel_id = pl.id ORDER BY pl.id ASC`) {
      return [[...T.phone_lines].sort(byLineId).map((l) => {
        const g = effectiveFor(T, p, l.id);
        return { ...lineCols(l), can_send: g.can_send, can_manage: g.can_manage, own_send: g.own_send };
      })];
    }
    if (sql === `SELECT ${LINE_COLS}, g.can_read, g.can_send, g.can_manage, g.own_read, g.own_send FROM ${EG} g JOIN phone_lines pl ON pl.id = g.channel_id WHERE g.can_read = 1 ORDER BY pl.id ASC`) {
      const rows = [];
      for (const g of effectiveGrants(T, p)) {
        if (g.can_read !== 1) continue;
        const l = lineById(g.channel_id);
        if (l) rows.push({ ...lineCols(l), can_read: g.can_read, can_send: g.can_send, can_manage: g.can_manage, own_read: g.own_read, own_send: g.own_send });
      }
      return [rows.sort(byLineId)];
    }
    // listLinesFor (GET /api/phone-lines/readable): who is on a line, for whoever manages it
    if (sql === `SELECT pl.id, ${LINE_COUNTS} FROM phone_lines pl`) return [T.phone_lines.map((l) => ({ id: l.id, ...lineCounts(l) }))];
    if (sql === `SELECT ${LINE_COLS}, ${LINE_COUNTS}, g.can_read, g.can_send, g.can_manage, g.own_read, g.own_send FROM ${EG} g JOIN phone_lines pl ON pl.id = g.channel_id WHERE g.can_manage = 1 ORDER BY pl.id ASC`) {
      return [effectiveGrants(T, p).filter((g) => g.can_manage === 1 && lineById(g.channel_id)).map(({ channel_id, ...g }) => {
        const l = lineById(channel_id);
        return { ...lineCols(l), ...lineCounts(l), ...g };
      }).sort(byLineId)];
    }
    if (sql === `SELECT ${LINE_COLS} FROM ${EG} g JOIN phone_lines pl ON pl.id = g.channel_id WHERE g.can_send = 1 ORDER BY pl.id ASC`) {
      const rows = [];
      for (const g of effectiveGrants(T, p)) {
        if (g.can_send !== 1) continue;
        const l = lineById(g.channel_id);
        if (l) rows.push(lineCols(l));
      }
      return [rows.sort(byLineId)];
    }
    if (sql === 'SELECT id FROM phone_lines WHERE id = ? LIMIT 1') {
      const l = lineById(p[0]);
      return [l ? [{ id: l.id }] : []];
    }
    if (sql === 'SELECT id FROM mailboxes WHERE id = ? LIMIT 1') {
      const b = T.mailboxes.find(x => x.id === Number(p[0]));
      return [b ? [{ id: b.id }] : []];
    }

    // ── grants CRUD ──
    if (sql === `${GRANT_SELECT} WHERE g.channel_type = ? AND g.channel_id = ? ORDER BY u.user_name ASC, g.user ASC`) {
      const rows = T.channel_grants.filter(g => g.channel_type === p[0] && g.channel_id === Number(p[1])).map(shapeGrant);
      rows.sort((a, b) => String(a.user_name || '').localeCompare(String(b.user_name || '')) || a.user - b.user);
      return [rows];
    }
    if (sql === `${GRANT_SELECT} WHERE g.id = ? LIMIT 1`) {
      const g = T.channel_grants.find(x => x.id === Number(p[0]));
      return [g ? [shapeGrant(g)] : []];
    }
    if (sql === 'INSERT INTO channel_grants (user, channel_type, channel_id, can_read, can_send, can_manage, granted_by) VALUES (?, ?, ?, ?, ?, ?, ?)') {
      if (grantFor(p[0], p[1], p[2])) throw dupErr();
      const row = { id: ++seq.channel_grants, user: Number(p[0]), channel_type: p[1], channel_id: Number(p[2]),
        can_read: p[3], can_send: p[4], can_manage: p[5], granted_by: Number(p[6]), created_at: new Date('2026-10-12T00:00:00Z') };
      T.channel_grants.push(row);
      return [{ insertId: row.id, affectedRows: 1 }];
    }
    if ((m = /^UPDATE channel_grants SET ((?:can_(?:read|send|manage) = \?(?:, )?)+) WHERE id = \? AND channel_type = \? AND channel_id = \?$/.exec(sql))) {
      const cols = m[1].split(', ').map(s => s.replace(' = ?', ''));
      const [id, type, cid] = p.slice(cols.length);
      const g = T.channel_grants.find(x => x.id === Number(id) && x.channel_type === type && x.channel_id === Number(cid));
      if (g) cols.forEach((c, i) => { g[c] = p[i]; });
      return [{ affectedRows: g ? 1 : 0 }];
    }
    if (sql === 'DELETE FROM channel_grants WHERE id = ? AND channel_type = ? AND channel_id = ?') {
      const before = T.channel_grants.length;
      T.channel_grants = T.channel_grants.filter(x => !(x.id === Number(p[0]) && x.channel_type === p[1] && x.channel_id === Number(p[2])));
      return [{ affectedRows: before - T.channel_grants.length }];
    }

    // ── phoneCommsService ──
    if (sql === `${LINE_SELECT} WHERE id = ? LIMIT 1`) {
      const l = lineById(p[0]);
      return [l ? [lineCols(l)] : []];
    }
    if (sql === `${LINE_SELECT} WHERE phone_number = ? LIMIT 1`) {
      const l = T.phone_lines.find(x => x.phone_number === String(p[0]));
      return [l ? [lineCols(l)] : []];
    }
    if (groupTail(sql, CONVO_GROUP)) {
      const having = sql.includes('HAVING');
      const smsOnly = sql.includes(SMS_ONLY);
      const groups = new Map();
      for (const e of T.phone_event_log) {
        // texts AND calls (no event_type predicate since calls joined the list) — texts only under ?kind=sms
        if (lineOf(e) !== String(p[0]) || Number(e.suppressed) !== 0 || e.other_party == null) continue;
        if (smsOnly && e.event_type !== 'sms') continue;
        if (!rowOk(e)) continue;
        const g = groups.get(e.other_party) || { other_party: e.other_party, last_id: 0, n: 0 };
        g.last_id = Math.max(g.last_id, e.id);
        g.n += 1;
        g.tagged = g.tagged || (tagIn !== null && hasTag(e));
        groups.set(e.other_party, g);
      }
      let rows = [...groups.values()].filter(g => tagIn === null || g.tagged).map(({ tagged, ...g }) => g);
      if (having) rows = rows.filter(g => g.last_id < Number(p[1]));
      rows.sort((a, b) => b.last_id - a.last_id);
      return [rows.slice(0, Number(p[having ? 2 : 1]))];
    }
    if (sql === CONVO_LATEST) {
      const ids = new Set(p[0].map(Number));
      return [T.phone_event_log.filter(e => ids.has(e.id)).map(e => ({
        id: e.id, event_type: e.event_type, direction: e.direction, body: e.body, processed_at: new Date(e.processed_at), line_number: lineOf(e),
        ts: json(e, 'ts'), started_at: json(e, 'started_at'), ended_at: json(e, 'ended_at'), provider_status: json(e, 'provider_status'),
      }))];
    }
    if (sql === `${MSGS}${ORDER_TAIL}` || sql === `${MSGS}${KEYSET}${ORDER_TAIL}`) {
      // texts AND calls (no event_type predicate since calls joined the thread)
      let rows = T.phone_event_log.filter(e => lineOf(e) === String(p[0]) && e.other_party === String(p[1]) &&
        Number(e.suppressed) === 0);
      const ks = sql.includes(KEYSET);
      if (ks) rows = keyset(rows, p, 2);
      rows.sort(desc);
      return [rows.slice(0, Number(p[ks ? 5 : 2])).map(e => ({
        id: e.id, event_type: e.event_type, direction: e.direction, body: e.body, processed_at: new Date(e.processed_at), log_id: e.log_id,
        delivery_state: e.delivery_state ?? null, delivery_reason: e.delivery_reason ?? null, delivery_code: e.delivery_code ?? null,
        ts: json(e, 'ts'), started_at: json(e, 'started_at'), ended_at: json(e, 'ended_at'), provider_status: json(e, 'provider_status'),
      }))];
    }
    if (sql === `${CALLS}${ORDER_TAIL}` || sql === `${CALLS}${KEYSET}${ORDER_TAIL}`) {
      let rows = T.phone_event_log.filter(e => lineOf(e) === String(p[0]) && e.event_type === 'call' && Number(e.suppressed) === 0 && rowOk(e));
      const ks = sql.includes(KEYSET);
      if (ks) rows = keyset(rows, p, 1);
      rows.sort(desc);
      return [rows.slice(0, Number(p[ks ? 4 : 1])).map(e => ({
        id: e.id, direction: e.direction, other_party: e.other_party, processed_at: new Date(e.processed_at), log_id: e.log_id,
        started_at: json(e, 'started_at'), ended_at: json(e, 'ended_at'), provider_status: json(e, 'provider_status'),
      }))];
    }
    // ── All numbers ──
    if (groupTail(sql, ALL_GROUP)) {
      const having = sql.includes('HAVING');
      const smsOnly = sql.includes(SMS_ONLY);
      const lines = new Set(p[0].map(String));
      const firm = new Set(T.phone_lines.map(l => l.phone_number));
      const groups = new Map();
      for (const e of T.phone_event_log) {
        const ln = lineOf(e);
        if (ln == null || !lines.has(String(ln)) || Number(e.suppressed) !== 0 || e.other_party == null || firm.has(e.other_party)) continue;
        if (smsOnly && e.event_type !== 'sms') continue;
        if (!rowOk(e)) continue;
        const g = groups.get(e.other_party) || { other_party: e.other_party, last_id: 0, n: 0, nums: new Set() };
        g.last_id = Math.max(g.last_id, e.id);
        g.n += 1;
        g.nums.add(String(ln));
        g.tagged = g.tagged || (tagIn !== null && hasTag(e));
        groups.set(e.other_party, g);
      }
      let rows = [...groups.values()].filter(g => tagIn === null || g.tagged).map(({ nums, tagged, ...g }) => ({ ...g, line_numbers: [...nums].sort().join(',') }));
      if (having) rows = rows.filter(g => g.last_id < Number(p[1]));
      rows.sort((a, b) => b.last_id - a.last_id);
      return [rows.slice(0, Number(p[having ? 2 : 1]))];
    }
    if (sql === `${ALL_MSGS}${ORDER_TAIL}` || sql === `${ALL_MSGS}${KEYSET}${ORDER_TAIL}`) {
      const lines = new Set(p[1].map(String));
      let rows = T.phone_event_log.filter(e => e.other_party === String(p[0]) && lineOf(e) != null && lines.has(String(lineOf(e))) && Number(e.suppressed) === 0);
      const ks = sql.includes(KEYSET);
      if (ks) rows = keyset(rows, p, 2);
      rows.sort(desc);
      return [rows.slice(0, Number(p[ks ? 5 : 2])).map(e => ({
        id: e.id, event_type: e.event_type, direction: e.direction, body: e.body, processed_at: new Date(e.processed_at), log_id: e.log_id, line_number: lineOf(e),
        delivery_state: e.delivery_state ?? null, delivery_reason: e.delivery_reason ?? null, delivery_code: e.delivery_code ?? null,
        ts: json(e, 'ts'), started_at: json(e, 'started_at'), ended_at: json(e, 'ended_at'), provider_status: json(e, 'provider_status'),
      }))];
    }
    if (sql === ALL_USED) {
      const lines = new Set(p[1].map(String));
      const used = new Set();
      for (const e of T.phone_event_log) {
        if (e.other_party === String(p[0]) && lineOf(e) != null && lines.has(String(lineOf(e))) && Number(e.suppressed) === 0) used.add(String(lineOf(e)));
      }
      return [[...used].map(line_number => ({ line_number }))];
    }
    if (sql === `${ALL_CALLS}${ORDER_TAIL}` || sql === `${ALL_CALLS}${KEYSET}${ORDER_TAIL}`) {
      const lines = new Set(p[0].map(String));
      let rows = T.phone_event_log.filter(e => lineOf(e) != null && lines.has(String(lineOf(e))) && e.event_type === 'call' && Number(e.suppressed) === 0 && rowOk(e));
      const ks = sql.includes(KEYSET);
      if (ks) rows = keyset(rows, p, 1);
      rows.sort(desc);
      return [rows.slice(0, Number(p[ks ? 4 : 1])).map(e => ({
        id: e.id, direction: e.direction, other_party: e.other_party, processed_at: new Date(e.processed_at), log_id: e.log_id, line_number: lineOf(e),
        started_at: json(e, 'started_at'), ended_at: json(e, 'ended_at'), provider_status: json(e, 'provider_status'),
      }))];
    }
    if (sql === FIRST_SEEN) {
      const lines = new Set(p[1].map(String));
      const at = T.phone_event_log
        .filter(e => e.other_party === String(p[0]) && lines.has(String(lineOf(e))) && Number(e.suppressed) === 0)
        .map(e => e.processed_at.getTime());
      return [[{ first_at: at.length ? new Date(Math.min(...at)) : null }]];
    }
    if (sql === CONTACTS) {
      const want = new Set(p[0].map(String));
      const rows = [];
      for (const cp of T.contact_phones) {
        const active = cp.end_date == null ? cp.phone : null; // phone_active_uniq
        if (active == null || !want.has(active)) continue;
        const c = T.contacts.find(x => x.contact_id === cp.contact_id);
        if (c) rows.push({ phone: cp.phone, contact_id: c.contact_id, contact_name: c.contact_name });
      }
      return [rows];
    }

    // ── comms archive (S4): the thread decoration (services/commsArchiveView.js) ──
    // The SQL itself is held to MySQL in tests/commsArchive.s4.mysql.test.js;
    // here the archive is a list of rows, empty unless a test seeds it.
    if (sql === 'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1') {
      return [Object.prototype.hasOwnProperty.call(T.app_settings, p[0]) ? [{ value: T.app_settings[p[0]] }] : []];
    }
    if (/FROM comms_media m LEFT JOIN users u ON u\.user = m\.purged_by WHERE m\.source_table = 'phone_event_log'/.test(sql)) {
      const ids = new Set(p[0].map(Number));
      const kinds = new Set(p[1]);
      return [T.comms_media.filter(r => r.source_table === 'phone_event_log' && ids.has(Number(r.source_id)) && kinds.has(r.kind))];
    }
    if (/FROM comms_media m LEFT JOIN users u ON u\.user = m\.purged_by WHERE m\.party = \?/.test(sql)) {
      const lo = sqlTimeMs(p[1]);
      const hi = sqlTimeMs(p[2]);
      return [T.comms_media.filter(r => r.kind === 'voicemail' && r.source_table === 'rc_message' && r.party === String(p[0])
        && new Date(r.captured_at).getTime() >= lo && new Date(r.captured_at).getTime() <= hi)];
    }
    // the tasks made from a conversation (services/taskOriginService.js), and the event one is made from
    if (sql === 'SELECT id, line_number, other_party FROM phone_event_log WHERE id = ? AND suppressed = 0 LIMIT 1') {
      return [T.phone_event_log.filter(e => e.id === Number(p[0]) && Number(e.suppressed) === 0).map(e => ({ id: e.id, line_number: lineOf(e), other_party: e.other_party }))];
    }
    if (sql === TASKS_OF_PHONE) {
      const out = [];
      for (const t of T.tasks.filter(x => x.task_status !== 'Deleted' && x.task_origin_type === 'phone')) {
        const e = T.phone_event_log.find(x => x.id === t.task_origin_id);
        if (!e || !p[0].includes(String(lineOf(e))) || !p[1].includes(String(e.other_party))) continue;
        out.push({ other_party: e.other_party, task_id: t.task_id, task_title: t.task_title, task_status: t.task_status, due: t.task_due || null, task_to: t.task_to, user_name: (T.users.find(u => u.user === t.task_to) || {}).user_name || null });
      }
      return [out];
    }
    if (/FROM comms_transcripts/.test(sql)) {
      throw Object.assign(new Error("Table 'comms_transcripts' doesn't exist"), { code: 'ER_NO_SUCH_TABLE', errno: 1146 });
    }
    if (/^SELECT source_id, restricted FROM comms_media WHERE source_table = 'comms_media' AND kind = 'stt_raw'/.test(sql)) {
      return [[]];
    }

    throw new Error(`phoneSPHWorld: unscripted statement: ${sql}`);
  }

  // one connection at a time is all these suites need: a rolled-back transaction puts every read mark, tag and tag change back
  const UNDONE = ['phone_read_state', 'comm_tags', 'comm_tag_links', 'comm_tag_events'];
  let snapshot = null;
  const conn = {
    query,
    async beginTransaction() { snapshot = clone(Object.fromEntries(UNDONE.map(k => [k, T[k]]))); },
    async commit() { snapshot = null; },
    async rollback() { if (snapshot) { Object.assign(T, snapshot); snapshot = null; } },
    release() {},
    destroy() {},
  };
  W.db = { query, getConnection: async () => conn };
  return W;
}

/**
 * One seed both the fake world and the MySQL twin load (the twin INSERTs the
 * same rows), so the engine's answers can be held to this world's.
 * Times are fixed; ids follow processed_at (as live). Lines: 1 Stuart,
 * 3 Rena, 6 office; parties P1..P4; an orphan; a line-to-line text; a
 * suppressed row; a shortcode; an ended contact number.
 */
function SPH_SEED(W) {
  const L1 = '2485592400';
  const L3 = '2489655355';
  const L6 = '2484179800';
  const P1 = '3135550001';
  const P2 = '3135550002';
  const P3 = '3135550003';
  const P4 = '3135550004';
  const ORPHAN = '7344663328';
  W.sms(L1, P1, 'incoming', { body: 'hello from P1' });                  // 1
  W.sms(L1, P1, 'outgoing', { body: 'reply to P1' });                    // 2
  W.call(L1, P2, 'incoming');                                            // 3 call
  W.sms(L1, P2, 'incoming', { body: 'P2 texts' });                       // 4
  W.sms(L1, P3, 'incoming', { body: 'spam', suppressed: 1 });            // 5 suppressed — P3 has no other text
  W.ev({ event_type: 'call', direction: 'incoming', from_number: P4, to_number: ORPHAN, other_party: P4, provider: 'ringcentral' }); // 6 orphan
  W.sms(L1, L3, 'outgoing', { body: 'internal to Rena' });               // 7 line 1 copy of a line-to-line text
  W.sms(L3, L1, 'incoming', { body: 'internal to Rena' });               // 8 line 3 copy
  W.sms(L1, '22395', 'incoming', { body: 'Your code is 1234' });         // 9 shortcode
  W.call(L6, P1, 'incoming', { raw_extra: JSON.stringify({ line: L6, started_at: '2026-10-01T12:08:00.000Z', ended_at: '2026-10-01T12:08:30+00:00', provider_status: 'no-answer' }) }); // 10 missed
  W.call(L6, P2, 'outgoing', { raw_extra: JSON.stringify({ line: L6, started_at: '2026-10-01T12:09:00.000Z', ended_at: '2026-10-01T12:11:05.000Z', provider_status: 'completed' }) }); // 11
  W.ev({ event_type: 'sms', direction: 'incoming', from_number: L1, to_number: P2, other_party: P2, body: 'misdirected' }); // 12 incoming, line on the FROM side only → no line
  W.sms(L1, P1, 'incoming', { body: 'P1 again', raw_extra: JSON.stringify({ line: L1 }) }); // 13 no ts → at = processed_at
  W.ev({ event_type: 'call', direction: null, from_number: L6, to_number: P4, other_party: P4, raw_extra: null }); // 14 NULL direction → from side (line 6)
  W.call(L1, null, 'incoming', { other_party: null, from_number: null });  // 15 call with no other party
  W.contact(501, 'Pat One', P1);
  W.contact(502, 'Old Owner', P2, { ended: true });
  return { L1, L3, L6, P1, P2, P3, P4, ORPHAN };
}

/**
 * Search (slice PS) on top of SPH_SEED — both the fake world and the MySQL
 * twin load it (the twin INSERTs W.T's new rows). NUM is an outside number in
 * plain digits; a contact whose name holds LIKE wildcards; a Secondary client;
 * a case reached only through a Bystander / Other relation (never searched);
 * a contact whose number is on lines 3 and 6 (scope: a line-3 reader sees one
 * of its two texts).
 */
function SEARCH_SEED(W, S) {
  const NUM = '2026702603';
  const P5 = '3135550005';
  const P6 = '3135550006';
  const P7 = '3135550007';
  W.sms(S.L1, NUM, 'incoming', { body: 'about my case' });
  W.call(S.L6, NUM, 'outgoing');
  W.sms(S.L1, P5, 'incoming', { body: 'percent' });
  W.sms(S.L3, P6, 'incoming', { body: 'on Rena' });
  W.sms(S.L6, P6, 'incoming', { body: 'and on the office line' });
  W.sms(S.L1, P7, 'incoming', { body: 'bystander' });
  W.contact(503, 'Dana Smith', S.P4);
  W.contact(504, 'Lee 50%_Off', P5);
  W.contact(505, 'Rena Pal', P6);
  W.contact(506, 'Pat Bystander', P7);
  W.kase('CASE0001', { number: '24-41234', full: '2:24-bk-41234', caption: 'In re Pat One' }, [[501, 'Primary'], [503, 'Secondary']]);
  W.kase('CASE0002', { number: '24-55555' }, [[506, 'Bystander']]);
  W.kase('CASE0003', { full: '24-41234-tjt' }, [[504, 'Other']]);
  return { NUM, P5, P6, P7 };
}

/**
 * The ref matcher (bubble reference numbers, 2026-10-15) on top of
 * SEARCH_SEED — both worlds load it. REF_ID is an id whose digits are inside
 * NUM ('702' in 2026702603) on a party that is not: bare "702" is a number
 * AND a ref. SUPP_CALL is a suppressed call on line 1.
 */
function REF_SEED(W, S) {
  const REF_PARTY = '8105550123';
  const REF_ID = 702;
  W.sms(S.L1, REF_PARTY, 'incoming', { id: REF_ID, body: 'the one with the ref' });
  const SUPP_CALL = W.call(S.L1, S.P2, 'incoming', { suppressed: 1 });
  return { REF_PARTY, REF_ID, SUPP_CALL };
}

module.exports = { makeWorld, lineOf, likeMatch, SPH_SEED, SEARCH_SEED, REF_SEED, LINES, USERS };
