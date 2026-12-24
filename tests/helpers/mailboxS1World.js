// tests/helpers/mailboxS1World.js
//
/**
 * Test world for the mailbox S1 suites (tests/mailboxS1.*.test.js).
 *
 *   makeWorld()           stateful fake MySQL: the exact statements
 *                         services/mailbox/mailboxIngestService.js and the
 *                         part route issue, evaluated against stored rows.
 *                         Unknown statements THROW (so a new query shows up as
 *                         a failing test, not a silent empty result).
 *   makeImapServer()      fake IMAP account + a SESSION object with the same
 *                         contract as imapTransport's facade (openFolder /
 *                         searchUids / listMessageIds / fetchMessages), plus
 *                         withMailbox(row, fn).
 *   makePipeline(world)   stand-in for emailIngestService.ingestEmail: writes
 *                         email_ingest_executions rows into the world and
 *                         dedupes on (source, message_id) like the real one.
 *
 * S1-G: mailboxes carry emit_source_name / emit_id_kind, mail_messages carry
 * provider_id, the fake IMAP session reports providerIdKind and lists
 * folders, and msg() takes a providerId.
 *
 * S2-L: msg() takes `labels` (the transport's array, or null), rows carry
 * gmail_labels (JSON text as bound), the fake session reports labelsKind and
 * answers fetchLabels(uids) from server.labels (uid → array; absent = the
 * message's own labels), and the label re-snapshot's SELECT / CASE UPDATE
 * are modelled.
 *
 * FIDELITY THAT MATTERS
 *   - UNIQUE(mailbox_id, folder, uid) is enforced ROW BY ROW in ascending id
 *     order, on INSERT and on every UPDATE of uid — as InnoDB does for a
 *     multi-row UPDATE. A CASE update that swaps two UIDs without parking
 *     fails here exactly as it fails on MySQL (verified on MySQL 8.0, see the
 *     S1 worker report). NULL uids never collide.
 *   - `folder` compares case-insensitively (utf8mb4_general_ci).
 *   - INSERT … ON DUPLICATE KEY UPDATE id = id → insertId 0 on a duplicate
 *     (mysql2 + MySQL 8, verified).
 *   - Transactions snapshot at BEGIN and restore on ROLLBACK.
 *   - JSON columns come back parsed (mysql2 behaviour).
 */

'use strict';

const norm = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const clone = (v) => JSON.parse(JSON.stringify(v));
const ci = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

// The worker's LOCK_EXPR (lib/dbLock, T5): names 'mailbox_ingest:<DATABASE()>'.
const LOCK = require('../../lib/dbLock').literalExpr('mailbox_ingest');

function dupErr() {
  return Object.assign(new Error("Duplicate entry for key 'uq_mail_messages_folder_uid'"), { code: 'ER_DUP_ENTRY', errno: 1062 });
}

function makeWorld() {
  const T = {
    mailboxes: [],
    mail_messages: [],
    mail_read_state: [],
    email_ingest_sources: [{ id: 3, name: 'mailbox-imap', active: 1 }, { id: 1, name: 'gmail-firm', active: 1 }],
    email_ingest_executions: [],
    channel_grants: [],
    users: [
      { user: 1, user_auth: 'authorized' },
      { user: 5, user_auth: 'authorized' },
      { user: 6, user_auth: 'authorized', roles: 'su' },
      { user: 9, user_auth: 'authorized' },
    ],
  };
  const seq = { mail_messages: 0, email_ingest_executions: 0 };
  const statements = [];
  const lock = { holder: null, nextConn: 100 };
  let txnSnapshot = null;

  const parseRow = (r) => {
    const out = { ...r };
    for (const k of ['ingest_folders', 'ingest_state', 'attachments']) {
      if (typeof out[k] === 'string') out[k] = JSON.parse(out[k]);
    }
    return out;
  };

  function assertUnique(row, uid) {
    if (uid == null) return;
    const clash = T.mail_messages.find(r => r !== row && r.mailbox_id === row.mailbox_id &&
      ci(r.folder, row.folder) && r.uid != null && Number(r.uid) === Number(uid));
    if (clash) throw dupErr();
  }

  function msgRowsIn(mailboxId, folder) {
    return T.mail_messages.filter(r => r.mailbox_id === Number(mailboxId) && ci(r.folder, folder));
  }

  async function query(sqlIn, params = [], connId = null) {
    const sql = norm(sqlIn);
    statements.push({ sql, params: clone(params || []) });
    const p = params || [];
    let m;

    // ── locks ──
    if (sql === `SELECT GET_LOCK(${LOCK}, 0) AS got`) {
      if (lock.holder != null && lock.holder !== connId) return [[{ got: 0 }]];
      lock.holder = connId;
      return [[{ got: 1 }]];
    }
    if (sql === `SELECT IS_USED_LOCK(${LOCK}) = CONNECTION_ID() AS mine`) {
      if (lock.breakHeartbeat) throw Object.assign(new Error('Connection lost'), { code: 'PROTOCOL_CONNECTION_LOST' });
      return [[{ mine: lock.holder === connId ? 1 : 0 }]];
    }
    if (sql === `SELECT RELEASE_LOCK(${LOCK})`) {
      if (lock.holder === connId) lock.holder = null;
      return [[{ 'RELEASE_LOCK': 1 }]];
    }

    // ── sources / mailboxes ──
    if (sql === 'SELECT id, name, active FROM email_ingest_sources WHERE name IN (?)') {
      T.sourceLookups = (T.sourceLookups || 0) + 1;
      const want = new Set(p[0].map(n => String(n).toLowerCase()));
      return [T.email_ingest_sources.filter(s => want.has(String(s.name).toLowerCase())).map(clone)];
    }
    if ((m = /^SELECT (id, address, imap_host, imap_port, imap_user, imap_secret, ingest_folders, ingest_state, active, ingest_enabled, emit_source_name, emit_id_kind) FROM mailboxes WHERE active = 1 AND ingest_enabled = 1 ORDER BY id ASC$/.exec(sql))) {
      return [T.mailboxes.filter(b => b.active && b.ingest_enabled).sort((a, b) => a.id - b.id).map(b => parseRow(clone(b)))];
    }
    if (/^SELECT id, address, imap_host, imap_port, imap_user, imap_secret, ingest_folders, ingest_state, active, ingest_enabled, emit_source_name, emit_id_kind FROM mailboxes WHERE id = \? LIMIT 1$/.test(sql)) {
      return [T.mailboxes.filter(b => b.id === Number(p[0])).map(b => parseRow(clone(b)))];
    }
    if (sql === 'SELECT id, address, ingest_folders, emit_source_name, emit_id_kind FROM mailboxes WHERE id = ? LIMIT 1') {
      return [T.mailboxes.filter(b => b.id === Number(p[0])).map(b => parseRow({
        id: b.id, address: b.address, ingest_folders: b.ingest_folders,
        emit_source_name: b.emit_source_name, emit_id_kind: b.emit_id_kind,
      }))];
    }
    if (sql === 'UPDATE mailboxes SET ingest_state = ?, updated_at = updated_at WHERE id = ?') {
      if (T.failStateWrite) throw Object.assign(new Error('write failed'), { code: 'ECONNRESET' });
      const b = T.mailboxes.find(x => x.id === Number(p[1]));
      if (b) b.ingest_state = p[0];
      return [{ affectedRows: b ? 1 : 0 }];
    }
    // A2: mailboxService.isSuperuser reads BOTH user_auth and roles (su member).
    if (sql === 'SELECT user_auth, roles FROM users WHERE user = ? LIMIT 1') {
      return [T.users.filter(u => u.user === Number(p[0])).map(u => ({ user_auth: u.user_auth, roles: u.roles == null ? '' : String(u.roles) }))];
    }
    if (sql === 'SELECT user_auth FROM users WHERE user = ? LIMIT 1') {
      return [T.users.filter(u => u.user === Number(p[0])).map(clone)];
    }
    // S2: mailboxService.roleBypass (the READ bypass). users.roles is a SET —
    // mysql2 returns it as a comma-separated string ('' when empty).
    if (sql === 'SELECT roles FROM users WHERE user = ? LIMIT 1') {
      return [T.users.filter(u => u.user === Number(p[0])).map(u => ({ roles: u.roles == null ? '' : u.roles }))];
    }
    if (sql === 'SELECT can_read, can_send, can_manage FROM channel_grants WHERE user = ? AND channel_type = ? AND channel_id = ? LIMIT 1') {
      return [T.channel_grants.filter(g => g.user === Number(p[0]) && g.channel_type === p[1] && g.channel_id === Number(p[2])).map(clone)];
    }

    // ── mail_messages ──
    if (sql === 'SELECT id, uid, log_id FROM mail_messages WHERE mailbox_id = ? AND folder = ? AND uid IN (?)') {
      const set = new Set(p[2].map(Number));
      return [msgRowsIn(p[0], p[1]).filter(r => r.uid != null && set.has(Number(r.uid)))
        .map(r => ({ id: r.id, uid: r.uid, log_id: r.log_id }))];
    }
    // dedup-A: the non-provider secondary dedupe reads the subject too (the
    // worker compares it); LIMIT honoured.
    if (sql === 'SELECT id, subject FROM mail_messages WHERE mailbox_id = ? AND folder = ? AND message_id = ? LIMIT 50') {
      return [msgRowsIn(p[0], p[1]).filter(r => r.message_id != null && ci(r.message_id, p[2])).slice(0, 50)
        .map(r => ({ id: r.id, subject: r.subject ?? null }))];
    }
    if (sql === 'SELECT id FROM mail_messages WHERE mailbox_id = ? AND folder = ? AND provider_id = ? LIMIT 1') {
      return [msgRowsIn(p[0], p[1]).filter(r => r.provider_id != null && ci(r.provider_id, p[2])).slice(0, 1).map(r => ({ id: r.id }))];
    }
    if (sql === 'SELECT id, log_id FROM mail_messages WHERE mailbox_id = ? AND folder = ? AND uid = ? LIMIT 1') {
      return [msgRowsIn(p[0], p[1]).filter(r => Number(r.uid) === Number(p[2])).slice(0, 1).map(r => ({ id: r.id, log_id: r.log_id }))];
    }
    // snapshotLabels (S2-L): the page of stored rows, then the CASE write
    if (sql === 'SELECT id, uid, provider_id FROM mail_messages WHERE mailbox_id = ? AND folder = ? AND uid > ? ORDER BY uid ASC LIMIT ?') {
      return [msgRowsIn(p[0], p[1]).filter(r => r.uid != null && Number(r.uid) > Number(p[2]))
        .sort((a, b) => a.uid - b.uid).slice(0, Number(p[3]))
        .map(r => ({ id: r.id, uid: r.uid, provider_id: r.provider_id ?? null }))];
    }
    if ((m = /^UPDATE mail_messages SET gmail_labels = CASE id ((?:WHEN \? THEN CAST\(\? AS JSON\) ?)+)END WHERE mailbox_id = \? AND folder = \? AND id IN \(\?\)$/.exec(sql))) {
      const pairs = (m[1].match(/WHEN/g) || []).length;
      const map = new Map();
      for (let i = 0; i < pairs; i++) {
        JSON.parse(p[2 * i + 1]); // CAST(? AS JSON) refuses non-JSON
        map.set(Number(p[2 * i]), String(p[2 * i + 1]));
      }
      const ids = new Set(p[2 * pairs + 2].map(Number));
      let n = 0;
      // CASE without ELSE: an id in the IN-list but not in the CASE would be set NULL — as on MySQL
      for (const r of msgRowsIn(p[2 * pairs], p[2 * pairs + 1]).filter(x => ids.has(x.id))) {
        r.gmail_labels = map.has(r.id) ? map.get(r.id) : null;
        n++;
      }
      T.labelWrites = (T.labelWrites || 0) + 1;
      return [{ affectedRows: n }];
    }
    if (sql === 'SELECT id, uid, message_id, provider_id FROM mail_messages WHERE mailbox_id = ? AND folder = ?') {
      return [msgRowsIn(p[0], p[1]).map(r => ({ id: r.id, uid: r.uid, message_id: r.message_id, provider_id: r.provider_id ?? null }))];
    }
    if (sql === 'SELECT COUNT(*) AS n FROM mail_messages WHERE mailbox_id = ? AND folder = ?') {
      return [[{ n: msgRowsIn(p[0], p[1]).length }]];
    }
    if ((m = /^INSERT INTO mail_messages \(([^)]+)\) VALUES \([?, ]+\) ON DUPLICATE KEY UPDATE id = id$/.exec(sql))) {
      const cols = m[1].split(',').map(s => s.trim());
      const row = {};
      cols.forEach((c, i) => { row[c] = p[i] instanceof Date ? p[i].toISOString() : p[i]; });
      row.mailbox_id = Number(row.mailbox_id);
      row.log_id = null;
      if (T.failInsert) throw Object.assign(new Error('insert failed'), { code: 'ER_LOCK_DEADLOCK' });
      try { assertUnique(row, row.uid); } catch (_) { return [{ affectedRows: 1, insertId: 0 }]; }
      row.id = ++seq.mail_messages;
      T.mail_messages.push(row);
      return [{ affectedRows: 1, insertId: row.id }];
    }
    if (sql === 'UPDATE mail_messages SET log_id = ? WHERE id = ? AND log_id IS NULL') {
      const r = T.mail_messages.find(x => x.id === Number(p[1]) && x.log_id == null);
      if (r) r.log_id = p[0];
      return [{ affectedRows: r ? 1 : 0 }];
    }
    if (sql === 'SELECT id, folder, uid, message_id, provider_id, subject, from_addr, to_addrs, date, body_text, body_html, log_id FROM mail_messages WHERE id = ? AND mailbox_id = ? LIMIT 1') {
      return [T.mail_messages.filter(r => r.id === Number(p[0]) && r.mailbox_id === Number(p[1])).map(r => ({
        id: r.id, folder: r.folder, uid: r.uid, message_id: r.message_id ?? null, provider_id: r.provider_id ?? null,
        subject: r.subject ?? null, from_addr: r.from_addr ?? null, to_addrs: r.to_addrs ?? null, date: r.date ?? null,
        body_text: r.body_text ?? null, body_html: r.body_html ?? null, log_id: r.log_id ?? null,
      }))];
    }
    // S3-R: the part route resolves the box first (:id may be an alias) and
    // reads the row with the slice-test columns.
    if (sql === 'SELECT id, address, alias_of, alias_label FROM mailboxes WHERE id = ? LIMIT 1') {
      return [T.mailboxes.filter(b => b.id === Number(p[0]))
        .map(b => ({ id: b.id, address: b.address, alias_of: b.alias_of ?? null, alias_label: b.alias_label ?? null }))];
    }
    if (sql === 'SELECT id, folder, uid, message_id, attachments, from_addr, to_addrs, cc_addrs, gmail_labels FROM mail_messages WHERE id = ? AND mailbox_id = ? LIMIT 1') {
      return [T.mail_messages.filter(r => r.id === Number(p[0]) && r.mailbox_id === Number(p[1]))
        .map(r => parseRow({ id: r.id, folder: r.folder, uid: r.uid, message_id: r.message_id, attachments: r.attachments,
          from_addr: r.from_addr ?? null, to_addrs: r.to_addrs ?? null, cc_addrs: r.cc_addrs ?? null, gmail_labels: r.gmail_labels ?? null }))];
    }

    // ── re-key transaction statements ──
    if (sql === 'DELETE FROM mail_read_state WHERE message_fk IN (?)') {
      const set = new Set(p[0].map(Number));
      const before = T.mail_read_state.length;
      T.mail_read_state = T.mail_read_state.filter(r => !set.has(Number(r.message_fk)));
      return [{ affectedRows: before - T.mail_read_state.length }];
    }
    if (sql === 'DELETE FROM mail_messages WHERE mailbox_id = ? AND folder = ? AND id IN (?)') {
      const set = new Set(p[2].map(Number));
      const before = T.mail_messages.length;
      T.mail_messages = T.mail_messages.filter(r => !(r.mailbox_id === Number(p[0]) && ci(r.folder, p[1]) && set.has(r.id)));
      return [{ affectedRows: before - T.mail_messages.length }];
    }
    if (sql === 'UPDATE mail_messages SET uid = NULL WHERE mailbox_id = ? AND folder = ? AND id IN (?)') {
      const set = new Set(p[2].map(Number));
      for (const r of msgRowsIn(p[0], p[1]).filter(x => set.has(x.id))) r.uid = null;
      return [{ affectedRows: set.size }];
    }
    if ((m = /^UPDATE mail_messages SET uid = CASE id ((?:WHEN \? THEN \? ?)+)END WHERE mailbox_id = \? AND folder = \? AND id IN \(\?\)$/.exec(sql))) {
      const pairs = (m[1].match(/WHEN/g) || []).length;
      const map = new Map();
      for (let i = 0; i < pairs; i++) map.set(Number(p[2 * i]), Number(p[2 * i + 1]));
      const mailboxId = p[2 * pairs];
      const folder = p[2 * pairs + 1];
      const ids = new Set(p[2 * pairs + 2].map(Number));
      // Row by row, ascending id — InnoDB's unique check is not deferred.
      for (const r of msgRowsIn(mailboxId, folder).filter(x => ids.has(x.id)).sort((a, b) => a.id - b.id)) {
        const next = map.has(r.id) ? map.get(r.id) : null;
        assertUnique(r, next);
        r.uid = next;
      }
      return [{ affectedRows: ids.size }];
    }

    // ── email_log (dedup-A: the CONTENT-AWARE RFC KEY's first-row lookup) ──
    // Rows are written by makePipeline on a first sighting; message_id
    // compares case-insensitively (utf8mb4_general_ci).
    if (sql === 'SELECT subject FROM email_log WHERE source = ? AND message_id = ? LIMIT 1') {
      return [(T.email_log || []).filter(r => ci(r.source, p[0]) && ci(r.message_id, p[1])).slice(0, 1).map(r => ({ subject: r.subject }))];
    }

    // ── executions (worker's error row + recoverLogId) ──
    if (sql === "INSERT INTO email_ingest_executions (source_id, message_id, status, error, remote_ip) VALUES (?, ?, 'error', ?, NULL)") {
      T.email_ingest_executions.push({ id: ++seq.email_ingest_executions, source_id: p[0], message_id: p[1], status: 'error', error: p[2], log_id: null });
      return [{ affectedRows: 1, insertId: seq.email_ingest_executions }];
    }
    if (sql === 'SELECT log_id FROM email_ingest_executions WHERE source_id = ? AND message_id = ? AND log_id IS NOT NULL ORDER BY id ASC LIMIT 1') {
      return [T.email_ingest_executions.filter(e => e.source_id === p[0] && e.message_id != null && ci(e.message_id, p[1]) && e.log_id != null)
        .sort((a, b) => a.id - b.id).slice(0, 1).map(e => ({ log_id: e.log_id }))];
    }

    // ── auth middleware audit (fire-and-forget in lib/auth.jwtOrApiKey) ──
    // lib/auth.superuser auditAdminAction (SU routes)
    if (sql === 'INSERT INTO admin_audit_log (tool, user_id, username, route, method, status, error_message, duration_ms, ip_address, user_agent, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)') {
      T.admin_audit_log = T.admin_audit_log || [];
      T.admin_audit_log.push({ tool: p[0], user_id: p[1], route: p[3], method: p[4], status: p[5], details: p[10] == null ? null : JSON.parse(p[10]) });
      return [{ affectedRows: 1, insertId: T.admin_audit_log.length }];
    }
    if (/^INSERT INTO jwt_api_audit_log /.test(sql)) {
      T.jwt_api_audit_log = T.jwt_api_audit_log || [];
      T.jwt_api_audit_log.push(clone(p));
      return [{ affectedRows: 1 }];
    }

    // lib/accountMailScrub.liveResetTokens: the reset codes live right now (none, unless a test sets T.live_reset_tokens)
    if (sql === 'SELECT reset_token FROM user_secrets WHERE reset_token IS NOT NULL AND reset_expires > NOW()') {
      return [(T.live_reset_tokens || []).map((t) => ({ reset_token: t }))];
    }

    throw new Error(`mailboxS1World: unscripted statement: ${sql}`);
  }

  function getConnection() {
    const connId = ++lock.nextConn;
    if (T.failGetConnection) return Promise.reject(Object.assign(new Error('pool exhausted'), { code: 'ETIMEDOUT' }));
    const conn = {
      id: connId,
      released: false,
      destroyed: false,
      query: (sql, params) => {
        if (conn.released || conn.destroyed) {
          return Promise.reject(new Error("Can't add new command when connection is in closed state"));
        }
        return query(sql, params, connId);
      },
      async beginTransaction() { txnSnapshot = clone({ mm: T.mail_messages, rs: T.mail_read_state, mb: T.mailboxes }); },
      async commit() { txnSnapshot = null; },
      async rollback() {
        if (txnSnapshot) {
          T.mail_messages = txnSnapshot.mm; T.mail_read_state = txnSnapshot.rs; T.mailboxes = txnSnapshot.mb;
          txnSnapshot = null;
        }
      },
      release() { conn.released = true; },
      destroy() { conn.destroyed = true; if (lock.holder === connId) lock.holder = null; },
    };
    return Promise.resolve(conn);
  }

  return {
    T,
    statements,
    lock,
    seq,
    db: { query: (sql, params) => query(sql, params, null), getConnection },
    addMailbox(over = {}) {
      const id = (T.mailboxes.reduce((mx, b) => Math.max(mx, b.id), 0)) + 1;
      const row = {
        id,
        address: `box${id}@example.test`,
        imap_host: 'imap.example.test',
        imap_port: 993,
        imap_user: `box${id}@example.test`,
        imap_secret: 'ENCv1:fake',
        ingest_folders: JSON.stringify({ INBOX: { emit_to_rules: true } }),
        ingest_state: null,
        active: 1,
        ingest_enabled: 1,
        emit_source_name: null,
        emit_id_kind: null,
        ...over,
      };
      if (row.ingest_folders && typeof row.ingest_folders !== 'string') row.ingest_folders = JSON.stringify(row.ingest_folders);
      if (row.ingest_state && typeof row.ingest_state !== 'string') row.ingest_state = JSON.stringify(row.ingest_state);
      T.mailboxes.push(row);
      return id;
    },
    state(mailboxId) {
      const b = T.mailboxes.find(x => x.id === mailboxId);
      return b && b.ingest_state ? JSON.parse(b.ingest_state) : null;
    },
    rows(mailboxId, folder) {
      return msgRowsIn(mailboxId, folder).slice().sort((a, b) => (a.uid ?? 0) - (b.uid ?? 0));
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Fake IMAP
// ─────────────────────────────────────────────────────────────────────────────

/** A normalized transport message (the shape imapTransport.fetchMessages returns). */
function msg(uid, over = {}) {
  const mid = Object.prototype.hasOwnProperty.call(over, 'messageId') ? over.messageId : `m${uid}@example.com`;
  return {
    uid,
    providerId: over.providerId === undefined ? null : over.providerId,
    labels: over.labels === undefined ? null : over.labels,
    size: 1000 + uid,
    flags: over.flags || [],
    internalDate: over.internalDate || new Date('2026-10-01T12:00:00Z'),
    envelope: {
      date: over.date === undefined ? new Date('2026-10-01T12:00:00Z') : over.date,
      subject: over.subject || `subject ${uid}`,
      messageId: mid,
      inReplyTo: over.inReplyTo || null,
      from: over.from || [{ name: 'Client Person', address: `client${uid}@example.com` }],
      to: over.to || [{ name: '', address: 'box1@example.test' }],
      cc: over.cc || [],
      bcc: over.bcc || [],
      replyTo: over.replyTo || [],
    },
    headerBlock: over.headerBlock != null ? over.headerBlock
      : `Date: Thu, 01 Oct 2026 12:00:00 +0000\r\nMessage-ID: <${mid}>\r\nAuthentication-Results: mx; spf=pass smtp.mailfrom=x; dkim=pass; dmarc=fail\r\n`,
    text: over.text === undefined ? `body ${uid}` : over.text,
    html: over.html === undefined ? null : over.html,
    textTruncated: false,
    htmlTruncated: false,
    attachments: over.attachments || [],
  };
}

function makeImapServer() {
  const server = {
    folders: {},           // name → { uidValidity, uidNext, messages: [msg] }
    connects: 0,
    logouts: 0,
    providerIdKind: null,  // 'gmail' to model an X-GM-EXT-1 server
    labelsKind: null,      // 'gmail' to model X-GM-LABELS (S2-L)
    labels: {},            // uid → labels array the server reports NOW (fetchLabels); absent = the message's own
    labelCalls: [],
    folderList: null,      // listFolders() result override
    failConnect: null,     // Error to throw from withMailbox before fn
    failOpen: {},          // folder → Error
    failFetchOnUid: null,  // uid → Error thrown by fetchMessages when it includes that uid
    fetchCalls: [],
    searchCalls: [],
  };
  const folder = (name) => {
    const key = Object.keys(server.folders).find(k => ci(k, name));
    if (!key) throw Object.assign(new Error(`IMAP NONEXISTENT: Mailbox doesn't exist: ${name}`), { code: 'NONEXISTENT', imap: true, sanitized: true });
    return server.folders[key];
  };
  server.addFolder = (name, uidValidity = 1000, messages = []) => {
    const maxUid = messages.reduce((mx, m) => Math.max(mx, m.uid), 0);
    server.folders[name] = { uidValidity, uidNext: maxUid + 1, messages: messages.slice() };
  };
  server.deliver = (name, m) => {
    const f = folder(name);
    f.messages.push(m);
    f.uidNext = Math.max(f.uidNext, m.uid + 1);
  };
  server.session = () => {
    let opened = null;
    return {
      async openFolder(name) {
        if (server.failOpen[name]) throw server.failOpen[name];
        const f = folder(name);
        opened = f;
        return { uidValidity: f.uidValidity, uidNext: f.uidNext, exists: f.messages.length };
      },
      async searchUids(from, to = null) {
        server.searchCalls.push([from, to]);
        const lo = Math.max(1, Number(from) || 1);
        // Mirror the real facade's contract: results bounded to [lo, hi].
        return opened.messages.map(m => m.uid)
          .filter(u => u >= lo && (to == null || u <= to))
          .sort((a, b) => a - b);
      },
      async listMessageIds() {
        return opened.messages.map(m => ({ uid: m.uid, messageId: m.envelope.messageId, providerId: m.providerId ?? null }))
          .sort((a, b) => a.uid - b.uid);
      },
      async listFolders() {
        return server.folderList || Object.entries(server.folders).map(([path, f]) => ({
          path, delimiter: '/', special_use: null, flags: [], selectable: true,
          messages: f.messages.length, uid_next: f.uidNext, uid_validity: f.uidValidity,
        }));
      },
      get providerIdKind() { return server.providerIdKind; },
      get labelsKind() { return server.labelsKind; },
      async fetchLabels(uids) {
        server.labelCalls.push(uids.slice());
        if (server.labelsKind !== 'gmail') throw Object.assign(new Error('IMAP NO_GMAIL_LABELS'), { code: 'NO_GMAIL_LABELS', imap: true, sanitized: true });
        const want = new Set(uids);
        return opened.messages.filter(m => want.has(m.uid)).sort((a, b) => a.uid - b.uid).map(m => ({
          uid: m.uid,
          providerId: m.providerId ?? null,
          labels: Object.prototype.hasOwnProperty.call(server.labels, m.uid) ? server.labels[m.uid] : (m.labels ?? null),
        }));
      },
      async fetchMessages(uids) {
        server.fetchCalls.push(uids.slice());
        if (server.failFetchOnUid != null && uids.includes(server.failFetchOnUid)) throw server.failFetchErr;
        const want = new Set(uids);
        return opened.messages.filter(m => want.has(m.uid)).map(clone2).sort((a, b) => a.uid - b.uid);
      },
    };
  };
  server.withMailbox = async (row, fn) => {
    server.connects++;
    if (server.failConnect) throw server.failConnect;
    try { return await fn(server.session()); } finally { server.logouts++; }
  };
  return server;
}

/** structuredClone keeping Dates. */
function clone2(m) {
  return {
    ...m,
    internalDate: m.internalDate ? new Date(m.internalDate) : null,
    envelope: { ...m.envelope, date: m.envelope.date ? new Date(m.envelope.date) : null },
    attachments: (m.attachments || []).map(a => ({ ...a })),
    flags: (m.flags || []).slice(),
    labels: Array.isArray(m.labels) ? m.labels.slice() : (m.labels ?? null),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Fake pipeline (emailIngestService.ingestEmail stand-in)
// ─────────────────────────────────────────────────────────────────────────────

function makePipeline(world) {
  const seen = new Map(); // `${source}|${mid}` → { logId }
  let nextLog = 500;
  const pipeline = {
    envelopes: [],
    statusFor: null,      // (envelope) → 'logged' | 'skipped_suppression' | ...
    throwFor: null,       // (envelope) → Error | null
    async ingestEmail(db, source, envelope /* , remoteIp */) {
      pipeline.envelopes.push(envelope);
      const err = pipeline.throwFor && pipeline.throwFor(envelope);
      if (err) throw err;
      const mid = String(envelope.headers.message_id || '').replace(/^<|>$/g, '') || null;
      const key = `${source.name}|${mid}`;
      const T = world.T;
      const exec = (row) => {
        const id = ++world.seq.email_ingest_executions;
        T.email_ingest_executions.push({ id, source_id: source.id, message_id: mid, log_id: null, ...row });
        return id;
      };
      if (!mid) return { status: 'validation_failed', executionId: exec({ status: 'validation_failed' }), error: 'no message-id' };
      if (seen.has(key)) {
        return { status: 'duplicate', executionId: exec({ status: 'duplicate' }), emailLogId: 1 };
      }
      const status = (pipeline.statusFor && pipeline.statusFor(envelope)) || 'logged';
      const logId = status === 'logged' ? ++nextLog : null;
      seen.set(key, { logId });
      // the email_log row the real pipeline writes before Layer 3 (dedup-A reads its subject)
      (T.email_log = T.email_log || []).push({ source: source.name, message_id: mid, subject: envelope.subject == null ? '' : String(envelope.subject) });
      return { status, executionId: exec({ status, log_id: logId }), logId, emailLogId: 1 };
    },
  };
  return pipeline;
}

module.exports = { makeWorld, makeImapServer, makePipeline, msg, LOCK };
