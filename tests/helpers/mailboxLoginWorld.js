// tests/helpers/mailboxLoginWorld.js
//
/**
 * Fake MySQL for tests/mailboxLogin.test.js, mailboxPassword.test.js, mailboxAdd.test.js and mailboxCreate.test.js: the statements
 * services/mailboxLoginService.js, mailboxService.updateMailbox / createMailbox and
 * emailCredentialRules issue, over stored rows. An unknown statement THROWS.
 * Transactions snapshot at BEGIN and restore on ROLLBACK; pool and connections
 * see one store (the real predicates are tests/mailboxLogin.mysql.test.js's).
 *
 * `events` is the journal the order assertions read: 'UPDATE mailboxes',
 * 'COMMIT', 'audit' … beside what the test's own stubs push.
 */
'use strict';

const { answerGrantRead } = require('./effectiveGrants');

const norm = (sql) => String(sql).replace(/\s+/g, ' ').trim();
const lc = (v) => String(v == null ? '' : v).toLowerCase();
const clone = (v) => JSON.parse(JSON.stringify(v));

function makeWorld() {
  const T = {
    mailboxes: [], email_credentials: [],
    users: [
      { user: 5, user_auth: 'authorized', roles: '' },
      { user: 6, user_auth: 'authorized', roles: 'su' },
      { user: 9, user_auth: 'authorized', roles: '' },
    ],
    channel_grants: [{ user: 5, channel_type: 'mailbox', channel_id: 1, can_read: 1, can_send: 1, can_manage: 1 }],
    admin_audit_log: [], app_settings: [], credentials: [],
  };
  const events = [];
  const locks = new Map();
  const conns = [];
  /** Hook `commit(landed)`: runs instead of answering; call landed() to keep the writes, then throw. */
  /** Hook `before`: a function (sql, params) that may throw before a statement runs. */
  const W = { T, events, locks, conns, before: null };

  function run(rawSql, p = [], conn = null) {
    const sql = norm(rawSql);
    if (W.before) W.before(sql, p, conn);
    const byId = (t, id) => T[t].filter((r) => Number(r.id) === Number(id)).map(clone);
    if (/^SELECT GET_LOCK/.test(sql)) {
      const free = !locks.has(p[0]);
      if (free) locks.set(p[0], conn);
      return [[{ got: free ? 1 : 0 }]];
    }
    if (/^SELECT RELEASE_LOCK/.test(sql)) {
      const mine = locks.get(p[0]) === conn;
      if (mine) locks.delete(p[0]);
      return [[{ r: mine ? 1 : 0 }]];
    }
    if (/^SELECT user_auth, roles, user_type FROM users/.test(sql)) return [T.users.filter((u) => u.user === Number(p[0])).map(clone)];
    if (/^SELECT roles, user_type FROM users/.test(sql)) return [T.users.filter((u) => u.user === Number(p[0])).map(clone)];
    const access = answerGrantRead(sql, p, T);
    if (access) return access;
    if (/FROM mailboxes m .*WHERE m\.id = \? LIMIT 1$/.test(sql)) {
      return [byId('mailboxes', p[0]).map(({ imap_secret, ...r }) => ({ ...r, has_secret: imap_secret ? 1 : 0, grant_count: 0 }))];
    }
    if (/^SELECT [^()]+ FROM mailboxes WHERE id = \? LIMIT 1( FOR UPDATE)?$/.test(sql)) return [byId('mailboxes', p[0])];
    if (/^SELECT [^()]+ FROM email_credentials WHERE id = \? LIMIT 1( FOR (UPDATE|SHARE))?$/.test(sql)) return [byId('email_credentials', p[0])];
    if (/^SELECT id, address, alias_of FROM mailboxes WHERE send_credential_id = \? AND id <> \?/.test(sql)) {
      return [T.mailboxes.filter((m) => m.send_credential_id === p[0] && m.id !== p[1]).map(clone)];
    }
    if (sql === 'SELECT id, address FROM mailboxes WHERE imap_user = ? AND alias_of IS NULL LIMIT 1') {
      return [T.mailboxes.filter((m) => lc(m.imap_user) === lc(p[0]) && m.alias_of == null).map(clone)];
    }
    if (sql === 'SELECT id, address FROM mailboxes WHERE alias_of IS NULL AND imap_host IN (?) AND imap_user = ? ORDER BY id LIMIT 1') {
      return [T.mailboxes.filter((m) => m.alias_of == null && p[0].includes(lc(m.imap_host)) && lc(m.imap_user) === lc(p[1])).map(clone)];
    }
    if (sql === 'SELECT id, email FROM email_credentials WHERE smtp_host = ? AND smtp_user = ? ORDER BY id LIMIT 1') {
      return [T.email_credentials.filter((c) => lc(c.smtp_host) === lc(p[0]) && lc(c.smtp_user) === lc(p[1])).map(clone)];
    }
    if (/^SELECT `value` FROM app_settings WHERE `key` = 'mail_provider_credential_id'/.test(sql)) return [T.app_settings.map(clone)];
    if (/FROM credentials WHERE/.test(sql)) return [T.credentials.map(clone)];
    if (/^SELECT id, address FROM mailboxes WHERE id <> \? AND active = 1 AND ingest_enabled = 1/.test(sql)) {
      return [T.mailboxes.filter((m) => m.id !== p[0] && m.active && m.ingest_enabled && lc(m.imap_host) === p[1] && lc(m.imap_user) === lc(p[2])).map(clone)];
    }
    if (sql === 'SELECT id, email FROM email_credentials WHERE smtp_user = ? LIMIT 1') {
      return [T.email_credentials.filter((c) => lc(c.smtp_user) === lc(p[0])).map(clone)];
    }
    if (/^SELECT id FROM email_credentials WHERE provider = 'smtp' AND bulk_ok = 1/.test(sql)) {
      return [T.email_credentials.filter((c) => Number(c.bulk_ok) && lc(c.smtp_host) === lc(p[0]) && lc(c.smtp_user) === lc(p[1]) && c.id !== p[2]).map(clone)];
    }
    // Adding a mailbox (tests/mailboxAdd.test.js); `address` is UNIQUE, whatever the case.
    if (/^SELECT id, (alias_of, active|imap_user) FROM mailboxes WHERE address = \? LIMIT 1( FOR UPDATE)?$/.test(sql)) {
      return [T.mailboxes.filter((x) => lc(x.address) === lc(p[0])).map(clone)];
    }
    if (sql === 'SELECT id FROM email_credentials WHERE email = ? AND bulk_ok = 0 LIMIT 1') return [T.email_credentials.filter((c) => lc(c.email) === lc(p[0]) && !Number(c.bulk_ok)).map(clone)];
    // Creating one (tests/mailboxCreate.test.js); `email` is UNIQUE, whatever the case.
    if (sql === 'SELECT id, email, provider, bulk_ok FROM email_credentials WHERE email = ? LIMIT 1 FOR UPDATE') return [T.email_credentials.filter((c) => lc(c.email) === lc(p[0])).map(clone)];
    if (sql === 'INSERT INTO email_credentials SET ?') {
      const row = { id: Math.max(0, ...T.email_credentials.map((x) => x.id)) + 1, ...p[0] };
      T.email_credentials.push(row);
      events.push('INSERT email_credentials');
      return [{ insertId: row.id }];
    }
    if (sql === 'SELECT id FROM mailboxes WHERE id = ? AND active = 1 AND ingest_enabled = 1') {
      return [byId('mailboxes', p[0]).filter((x) => Number(x.active) && Number(x.ingest_enabled))];
    }
    if (sql === 'SELECT color FROM mailboxes WHERE color IS NOT NULL') return [T.mailboxes.filter((x) => x.color).map(clone)];
    const ins = /^INSERT INTO mailboxes \((.+)\) VALUES \([?, ]+\)$/.exec(sql);
    if (ins) {
      const row = { id: Math.max(0, ...T.mailboxes.map((x) => x.id)) + 1, send_credential_id: null, alias_of: null, ingest_enabled: 1, active: 1 };
      ins[1].split(', ').forEach((c, i) => { row[c] = p[i]; });
      if (T.mailboxes.some((x) => lc(x.address) === lc(row.address))) throw Object.assign(new Error('dup'), { code: 'ER_DUP_ENTRY' });
      T.mailboxes.push(row);
      events.push('INSERT mailboxes');
      return [{ insertId: row.id }];
    }
    let m = /^UPDATE (mailboxes|email_credentials) SET (.+) WHERE id = \?$/.exec(sql);
    if (m) {
      const row = T[m[1]].find((r) => r.id === Number(p[p.length - 1]));
      m[2].split(', ').forEach((a, i) => { row[a.replace(' = ?', '')] = p[i]; });
      events.push(`UPDATE ${m[1]}`);
      return [{ affectedRows: 1 }];
    }
    if (/^INSERT INTO admin_audit_log/.test(sql)) {
      T.admin_audit_log.push({ tool: p[0], user_id: p[1], username: p[2], route: p[3], method: p[4], status: p[5], details: JSON.parse(p[10]) });
      events.push('audit');
      return [{ insertId: 1 }];
    }
    throw new Error(`mailboxLoginWorld: unknown SQL: ${sql}`);
  }

  const exec = (conn) => async (sql, p) => run(sql, p, conn);
  W.db = {
    query: exec(null),
    getConnection: async () => {
      let snap = null;
      const conn = {
        released: 0, destroyed: 0,
        beginTransaction: async () => { snap = { mailboxes: clone(T.mailboxes), email_credentials: clone(T.email_credentials) }; },
        commit: async () => { if (W.commit) await W.commit(() => { snap = null; }); events.push('COMMIT'); snap = null; },
        rollback: async () => { if (snap) Object.assign(T, snap); snap = null; },
        release: () => { conn.released++; },
        destroy: () => { conn.destroyed++; },
      };
      conn.query = exec(conn);
      conns.push(conn);
      return conn;
    },
  };
  return W;
}

module.exports = { makeWorld };
