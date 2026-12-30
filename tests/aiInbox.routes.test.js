// tests/aiInbox.routes.test.js
//
// "From your AI", slice A, the parts that need no engine
// (ref/MCP_OAUTH_DESIGN.md §16): the four routes of routes/api.aiInbox.js on
// the REAL router, the real staff gate, the real services/aiInbox.js,
// services/mcpSnippets.js and services/mcpDrafts.js, over a stub pool that
// answers only the statements those send (an unscripted one throws, and an id
// that is not a number where a number is compared throws too).
//
//   - what the list carries, and what it never carries;
//   - a kind whose setting is off, and a schema without the notice table;
//   - a person only: View-as, a connection's token and an AI user get ONE 404
//     before anything is read;
//   - every body value is a type before a statement reads it;
//   - noticed: only what is waiting, once;
//   - a flag: once, the item's own discard, ONE alert and what it says, the
//     item routes' own 404 for anything else, the hourly limit;
//   - the alert is waited for and recorded; one that failed is raised again by
//     the same person's next flag, and by nobody else's;
//   - a snippet whose connection is not live: listed as not runnable, never new;
//   - closed to Casey, to a connection's api_get / api_write at every level
//     and to a sealed code run.
// That the statements mean on MySQL what this stub takes them to mean is the
// twin's: tests/aiInbox.mysql.test.js.
// Hosts are example.test; every value is made up. Only `//` comments in this file.
//
// Run:  npx jest --runTestsByPath tests/aiInbox.routes.test.js
'use strict';

process.env.JWT_SECRET = 'ai-inbox-routes-test-secret';   // secret-scan: allow — a made-up test value
process.env.JWT_VERSION = '1';

const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');

const router = require('../routes/api.aiInbox');
const S = require('../services/aiInbox');
const alerting = require('../lib/alerting');
const SNIPPET_404 = require('../routes/api.codeBox').SNIPPET_404;
const DRAFT_404 = require('../routes/api.mcpDrafts').DRAFT_404;

const DANA = 6; const ROOT = 5; const NAT = 8; const OTHER = 9; const BOT = 20;
const NOW = new Date('2026-12-30T10:00:00Z');
const at = (h) => new Date(Date.UTC(2026, 11, 29, h, 0, 0));
const REVIEW_DANGER = JSON.stringify({ verdict: 'danger', summary: 'It sends a message.', calls: [], concerns: ['It sends without asking.'] });

// A world: users, connections, the people named, filed snippets and drafts, the notice rows, two settings.
function makeDb({ settings = { mcp_snippets_enabled: '1', mcp_drafts_enabled: '1' }, notices = true, snippetsTable = true, draftsTable = true, reviewColumns = true } = {}) {
  const w = {
    settings: { ...settings },
    users: [
      { user: ROOT, user_auth: 'authorized', roles: 'su,staff', user_type: 1 }, { user: DANA, user_auth: 'authorized', roles: 'staff', user_type: 1 },
      { user: NAT, user_auth: 'authorized', roles: 'staff', user_type: 1 }, { user: OTHER, user_auth: 'authorized', roles: 'staff', user_type: 1 },
      { user: BOT, user_auth: 'authorized', roles: 'staff', user_type: 2 },
    ],
    clients: { 3: 'Example AI', 4: '   ' },
    grants: [
      { id: 11, user_id: DANA, mcp_client_id: 3, approved_by: null }, { id: 12, user_id: OTHER, mcp_client_id: 3, approved_by: null },
      { id: 13, user_id: ROOT, mcp_client_id: 4, approved_by: null }, { id: 30, user_id: BOT, mcp_client_id: 3, approved_by: ROOT },
    ].map((g) => ({ ...g, revoked_at: null, jwt_version: 1, has_key: 1 })),   // every connection is live until a test ends one
    openers: [{ owner_user_id: ROOT, opener_user_id: NAT }],
    snippets: [
      { id: 101, user_id: DANA, grant_id: 11, client_name: 'Example AI', title: 'Count <b>open</b> cases', code: 'return 1;', purpose: 'It counts.', created_at: at(10), withdrawn_at: null, review_status: 'danger', review_json: REVIEW_DANGER, reviewed_at: at(11) },
      { id: 102, user_id: DANA, grant_id: 11, client_name: 'Example AI', title: 'Discarded', code: 'return 2;', purpose: 'p', created_at: at(11), withdrawn_at: at(12), review_status: null, review_json: null, reviewed_at: null },
      { id: 103, user_id: OTHER, grant_id: 12, client_name: 'Example AI', title: 'Not yours', code: 'return 3;', purpose: 'p', created_at: at(12), withdrawn_at: null, review_status: null, review_json: null, reviewed_at: null },
      { id: 104, user_id: BOT, grant_id: 30, client_name: null, title: 'Filed by the bot', code: 'return 4;', purpose: 'p', created_at: at(13), withdrawn_at: null, review_status: 'ok', review_json: '{not json', reviewed_at: at(14) },
      { id: 105, user_id: ROOT, grant_id: 13, client_name: 'Other App', title: 'Root\'s own', code: 'return 5;', purpose: 'p', created_at: at(14), withdrawn_at: null, review_status: null, review_json: null, reviewed_at: null },
    ],
    drafts: [
      { id: 201, user_id: DANA, grant_id: 11, channel: 'email', subject: 'Your hearing', body: 'Dear client', recipients: { to: ['client@example.test'], cc: [] }, created_at: at(15), send_started_at: null, send_starts: 0, sent_at: null, discarded_at: null },
      { id: 202, user_id: DANA, grant_id: 11, channel: 'sms', subject: null, body: 'See you Monday', recipients: { to: '2485550123' }, created_at: at(9), send_started_at: null, send_starts: 0, sent_at: null, discarded_at: null },
      { id: 203, user_id: DANA, grant_id: 11, channel: 'email', subject: 'Sent already', body: 'b', recipients: { to: ['x@example.test'], cc: [] }, created_at: at(16), send_started_at: null, send_starts: 0, sent_at: at(17), discarded_at: null },
      { id: 204, user_id: OTHER, grant_id: 12, channel: 'email', subject: 'Not yours', body: 'b', recipients: { to: ['x@example.test'], cc: [] }, created_at: at(17), send_started_at: null, send_starts: 0, sent_at: null, discarded_at: null },
    ],
    notices: [],
    alerts: [],     // system_alerts, as far as this suite needs it: what the recorder below stored, by dedup key
  };
  const seen = [];
  const noTable = (t) => Object.assign(new Error(`Table 'x.${t}' doesn't exist`), { code: 'ER_NO_SUCH_TABLE', sqlMessage: `Table 'x.${t}' doesn't exist` });
  const num = (...p) => { if (!p.every((v) => typeof v === 'number' && Number.isSafeInteger(v))) throw new Error('a non-number reached an id comparison: ' + JSON.stringify(p)); };
  const nums = (a) => { if (!Array.isArray(a) || !a.length) throw new Error('an id list that is not a list: ' + JSON.stringify(a)); num(...a); };
  const word = (v, list) => { if (typeof v !== 'string' || !list.includes(v)) throw new Error('a word that is not one of ' + list.join('|') + ' reached a statement: ' + JSON.stringify(v)); };
  const notice = (userId, kind, id) => w.notices.find((n) => n.user_id === userId && n.kind === kind && n.item_id === id);
  // one snippet by id, with either of the two column lists services/mcpSnippets.js openFor takes
  const LISTS = {
    'id, user_id, grant_id, client_name, title, created_at, withdrawn_at': (r) => ({ id: r.id, user_id: r.user_id, grant_id: r.grant_id, client_name: r.client_name, title: r.title, created_at: r.created_at, withdrawn_at: r.withdrawn_at }),
    'id, user_id, grant_id, client_name, title, purpose, code, code_sha256, OCTET_LENGTH(code) AS bytes, replaces_id, created_at, withdrawn_at': (r) => ({ ...r }),
  };

  async function query(sql, params = []) {
    const s = String(sql).replace(/\s+/g, ' ').trim();
    if (/INSERT INTO jwt_api_audit_log/.test(s)) return [{ affectedRows: 1 }];
    seen.push([s, params]);
    if (s === 'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1') return [w.settings[params[0]] == null ? [] : [{ value: w.settings[params[0]] }]];
    if (/mcp_item_notices/.test(s) && !notices) throw noTable('mcp_item_notices');
    if (/\bmcp_snippets\b/.test(s) && !snippetsTable) throw noTable('mcp_snippets');
    if (/\bmcp_drafts\b/.test(s) && !draftsTable) throw noTable('mcp_drafts');

    // ── services/mcpSnippets.js ──
    if (s === 'SELECT o.owner_user_id FROM mcp_snippet_openers o WHERE o.opener_user_id = ? ORDER BY o.owner_user_id LIMIT 500') {
      num(params[0]); return [w.openers.filter((o) => o.opener_user_id === params[0]).map((o) => ({ owner_user_id: o.owner_user_id }))];
    }
    if (s === 'SELECT g.* FROM mcp_grants g JOIN users u ON u.user = g.user_id WHERE (u.user_type = 2) ORDER BY g.id') {
      return [w.grants.filter((g) => w.users.find((u) => u.user === g.user_id).user_type === 2).map((g) => ({ ...g }))];
    }
    const one = /^SELECT (.+) FROM mcp_snippets WHERE id = \?( AND user_id = \?)? LIMIT 1$/.exec(s);
    if (one && LISTS[one[1]]) {
      num(...params);
      const r = w.snippets.find((x) => x.id === params[0] && (!one[2] || x.user_id === params[1]));
      return [r ? [LISTS[one[1]](r)] : []];
    }
    if (s === 'SELECT g.*, u.user_auth, u.user_type FROM users u LEFT JOIN mcp_grants g ON g.id = ? AND g.user_id = u.user WHERE u.user = ? LIMIT 1') {
      num(...params);
      const u = w.users.find((x) => x.user === params[1]);
      if (!u) return [[]];
      const g = w.grants.find((x) => x.id === params[0] && x.user_id === u.user);
      return [[{ ...(g || { id: null }), user_auth: u.user_auth, user_type: u.user_type }]];
    }
    if (s === 'SELECT user_auth, roles, user_type FROM users WHERE user = ?') { num(params[0]); const u = w.users.find((x) => x.user === params[0]); return [u ? [{ ...u }] : []]; }
    if (/^SELECT 1 AS named FROM mcp_snippet_openers o JOIN users u ON u\.user = o\.opener_user_id JOIN users ow ON ow\.user = o\.owner_user_id WHERE o\.owner_user_id = \? AND o\.opener_user_id = \? AND /.test(s)) {
      num(...params);
      const ow = w.users.find((x) => x.user === params[0]);
      return [w.openers.some((o) => o.owner_user_id === params[0] && o.opener_user_id === params[1]) && ow && ow.user_type === 1 ? [{ named: 1 }] : []];
    }
    const sl = /^SELECT s\.id, s\.user_id, s\.client_name, s\.title, s\.created_at(, n\.noticed_at, n\.flagged_at)? FROM mcp_snippets s (LEFT JOIN mcp_item_notices n ON n\.user_id = \? AND n\.kind = 'snippet' AND n\.item_id = s\.id )?WHERE s\.withdrawn_at IS NULL AND \(s\.user_id = \?( OR s\.user_id IN \(\?\))?( OR s\.grant_id IN \(\?\))?\)( AND n\.noticed_at IS NULL)? ORDER BY s\.id DESC LIMIT \?$/.exec(s);
    if (sl) {
      const p = params.slice();
      const joined = !!sl[2];
      if (!!sl[1] !== joined) throw new Error('the notice columns and the join go together');
      const nUser = joined ? p.shift() : null;
      const me = p.shift();
      const owners = sl[3] ? p.shift() : [];
      const grants = sl[4] ? p.shift() : [];
      const limit = p.shift();
      if (p.length) throw new Error('more values than placeholders');
      num(me, limit); if (joined) num(nUser); if (sl[3]) nums(owners); if (sl[4]) nums(grants);
      if (sl[5] && !joined) throw new Error('unnoticed asked without the join');
      let rows = w.snippets.filter((x) => x.withdrawn_at == null && (x.user_id === me || owners.includes(x.user_id) || grants.includes(x.grant_id)))
        .map((x) => { const n = joined ? notice(nUser, 'snippet', x.id) : null; return { id: x.id, user_id: x.user_id, client_name: x.client_name, title: x.title, created_at: x.created_at, ...(joined ? { noticed_at: n ? n.noticed_at : null, flagged_at: n ? n.flagged_at : null } : {}) }; });
      if (sl[5]) rows = rows.filter((r) => r.noticed_at == null);
      return [rows.sort((a, b) => b.id - a.id).slice(0, limit)];
    }
    if (s === 'SELECT id, review_status, review_json, reviewed_at FROM mcp_snippets WHERE id IN (?)') {
      if (!reviewColumns) throw Object.assign(new Error("Unknown column 'review_status' in 'field list'"), { code: 'ER_BAD_FIELD_ERROR', sqlMessage: "Unknown column 'review_status' in 'field list'" });
      nums(params[0]);
      return [w.snippets.filter((x) => params[0].includes(x.id)).map((x) => ({ id: x.id, review_status: x.review_status, review_json: x.review_json, reviewed_at: x.reviewed_at }))];
    }
    if (s === 'SELECT g.id, g.user_id, g.revoked_at, g.jwt_version, u.user_auth, EXISTS (SELECT 1 FROM mcp_tokens t WHERE t.grant_id = g.id AND t.spent_at IS NULL AND t.expires_at > UTC_TIMESTAMP()) AS has_key FROM mcp_grants g LEFT JOIN users u ON u.user = g.user_id WHERE g.id = ? LIMIT 1') {
      num(params[0]);
      const g = w.grants.find((x) => x.id === params[0]);
      const u = g && w.users.find((x) => x.user === g.user_id);
      return [g ? [{ id: g.id, user_id: g.user_id, revoked_at: g.revoked_at, jwt_version: g.jwt_version, user_auth: u ? u.user_auth : null, has_key: g.has_key }] : []];
    }
    if (s === 'SELECT grant_id, client_name FROM mcp_snippets WHERE id = ? LIMIT 1') {
      num(params[0]); const r = w.snippets.find((x) => x.id === params[0]);
      return [r ? [{ grant_id: r.grant_id, client_name: r.client_name }] : []];
    }
    if (s === 'UPDATE mcp_snippets SET withdrawn_at = UTC_TIMESTAMP() WHERE id = ? AND user_id = ? AND withdrawn_at IS NULL') {
      num(...params); const r = w.snippets.find((x) => x.id === params[0] && x.user_id === params[1] && x.withdrawn_at == null); if (r) r.withdrawn_at = NOW; return [{ affectedRows: r ? 1 : 0 }];
    }
    if (s === 'SELECT id, withdrawn_at FROM mcp_snippets WHERE id = ? AND user_id = ? LIMIT 1') {
      num(...params); const r = w.snippets.find((x) => x.id === params[0] && x.user_id === params[1]); return [r ? [{ id: r.id, withdrawn_at: r.withdrawn_at }] : []];
    }

    // ── services/mcpDrafts.js ──
    const dl = /^SELECT d\.id, d\.grant_id, d\.channel, d\.subject, d\.created_at(, n\.noticed_at, n\.flagged_at)? FROM mcp_drafts d (LEFT JOIN mcp_item_notices n ON n\.user_id = \? AND n\.kind = 'draft' AND n\.item_id = d\.id )?WHERE d\.user_id = \? AND d\.sent_at IS NULL AND d\.discarded_at IS NULL( AND n\.noticed_at IS NULL)? ORDER BY d\.created_at DESC, d\.id DESC LIMIT \?$/.exec(s);
    if (dl) {
      const p = params.slice();
      const joined = !!dl[2];
      const nUser = joined ? p.shift() : null;
      const me = p.shift(); const limit = p.shift();
      if (p.length) throw new Error('more values than placeholders');
      num(me, limit); if (joined) num(nUser);
      let rows = w.drafts.filter((x) => x.user_id === me && x.sent_at == null && x.discarded_at == null)
        .map((x) => { const n = joined ? notice(nUser, 'draft', x.id) : null; return { id: x.id, grant_id: x.grant_id, channel: x.channel, subject: x.subject, created_at: x.created_at, ...(joined ? { noticed_at: n ? n.noticed_at : null, flagged_at: n ? n.flagged_at : null } : {}) }; });
      if (dl[3]) rows = rows.filter((r) => r.noticed_at == null);
      return [rows.sort((a, b) => b.created_at - a.created_at || b.id - a.id).slice(0, limit)];
    }
    if (s === 'SELECT d.id, d.grant_id FROM mcp_drafts d WHERE d.id = ? AND d.user_id = ? AND d.sent_at IS NULL AND d.discarded_at IS NULL LIMIT 1') {
      num(...params); const r = w.drafts.find((x) => x.id === params[0] && x.user_id === params[1] && x.sent_at == null && x.discarded_at == null); return [r ? [{ id: r.id, grant_id: r.grant_id }] : []];
    }
    if (s === 'SELECT c.client_name FROM mcp_grants g JOIN mcp_clients c ON c.id = g.mcp_client_id WHERE g.id = ? LIMIT 1') {
      num(params[0]); const g = w.grants.find((x) => x.id === params[0]); return [g ? [{ client_name: w.clients[g.mcp_client_id] }] : []];
    }
    if (s === 'UPDATE mcp_drafts SET discarded_at = UTC_TIMESTAMP() WHERE id = ? AND user_id = ? AND sent_at IS NULL AND discarded_at IS NULL') {
      num(...params); const r = w.drafts.find((x) => x.id === params[0] && x.user_id === params[1] && x.sent_at == null && x.discarded_at == null); if (r) r.discarded_at = NOW; return [{ affectedRows: r ? 1 : 0 }];
    }
    if (s === 'SELECT id, send_started_at, send_starts, sent_at, discarded_at FROM mcp_drafts WHERE id = ? AND user_id = ? LIMIT 1') {
      num(...params); const r = w.drafts.find((x) => x.id === params[0] && x.user_id === params[1]);
      return [r ? [{ id: r.id, send_started_at: r.send_started_at, send_starts: r.send_starts, sent_at: r.sent_at, discarded_at: r.discarded_at }] : []];
    }

    if (s === 'SELECT id, grant_id, send_started_at, send_starts, discarded_at FROM mcp_drafts WHERE id = ? AND user_id = ? LIMIT 1') {
      num(...params); const r = w.drafts.find((x) => x.id === params[0] && x.user_id === params[1]);
      return [r ? [{ id: r.id, grant_id: r.grant_id, send_started_at: r.send_started_at, send_starts: r.send_starts, discarded_at: r.discarded_at }] : []];
    }

    // ── services/aiInbox.js: is the alert stored ──
    if (s === 'SELECT 1 AS found FROM system_alerts WHERE dedup_key = ? LIMIT 1') {
      if (typeof params[0] !== 'string' || params.length !== 1) throw new Error('a dedup key that is not text reached a statement: ' + JSON.stringify(params));
      return [w.alerts.some((a) => a.dedup_key === params[0]) ? [{ found: 1 }] : []];
    }

    // ── services/aiInbox.js: the notice rows ──
    if (s === 'SELECT flag_reason FROM mcp_item_notices WHERE user_id = ? AND kind = ? AND item_id = ? AND flagged_at IS NOT NULL AND alerted_at IS NULL LIMIT 1') {
      num(params[0], params[2]); word(params[1], ['snippet', 'draft']);
      const n = notice(params[0], params[1], params[2]);
      return [n && n.flagged_at != null && n.alerted_at == null ? [{ flag_reason: n.flag_reason }] : []];
    }
    // the ONE statement that writes alerted_at: any other write of it is not scripted, and throws
    if (s === 'UPDATE mcp_item_notices SET alerted_at = COALESCE(alerted_at, UTC_TIMESTAMP()) WHERE user_id = ? AND kind = ? AND item_id = ? AND flagged_at IS NOT NULL') {
      num(params[0], params[2]); word(params[1], ['snippet', 'draft']);
      const n = notice(params[0], params[1], params[2]);
      if (!n || n.flagged_at == null) return [{ affectedRows: 0 }];
      n.alerted_at = n.alerted_at || query.clock();
      return [{ affectedRows: 1 }];
    }
    const ni = /^INSERT INTO mcp_item_notices \(user_id, kind, item_id, noticed_at, created_at\) VALUES ((?:\(\?, \?, \?, UTC_TIMESTAMP\(\), UTC_TIMESTAMP\(\)\)(?:, )?)+) ON DUPLICATE KEY UPDATE noticed_at = COALESCE\(noticed_at, UTC_TIMESTAMP\(\)\)$/.exec(s);
    if (ni) {
      if (params.length % 3 !== 0 || params.length / 3 !== ni[1].split('), (').length) throw new Error('the values do not fit the rows');
      for (let i = 0; i < params.length; i += 3) {
        num(params[i], params[i + 2]); word(params[i + 1], ['snippet', 'draft']);
        const n = notice(params[i], params[i + 1], params[i + 2]);
        if (n) n.noticed_at = n.noticed_at || query.clock();
        else w.notices.push({ user_id: params[i], kind: params[i + 1], item_id: params[i + 2], noticed_at: query.clock(), flagged_at: null, flag_reason: null, alerted_at: null });
      }
      return [{ affectedRows: params.length / 3 }];
    }
    if (s === 'INSERT INTO mcp_item_notices (user_id, kind, item_id, created_at) VALUES (?, ?, ?, UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE item_id = item_id') {
      num(params[0], params[2]); word(params[1], ['snippet', 'draft']);
      if (!notice(params[0], params[1], params[2])) w.notices.push({ user_id: params[0], kind: params[1], item_id: params[2], noticed_at: null, flagged_at: null, flag_reason: null, alerted_at: null });
      return [{ affectedRows: 1 }];
    }
    if (s === 'UPDATE mcp_item_notices SET flagged_at = UTC_TIMESTAMP(), flag_reason = ?, noticed_at = COALESCE(noticed_at, UTC_TIMESTAMP()) WHERE user_id = ? AND kind = ? AND item_id = ? AND flagged_at IS NULL') {
      word(params[0], ['not_asked', 'wrong', 'other']); num(params[1], params[3]); word(params[2], ['snippet', 'draft']);
      const n = notice(params[1], params[2], params[3]);
      if (!n || n.flagged_at != null) return [{ affectedRows: 0 }];
      n.flagged_at = query.clock(); n.flag_reason = params[0]; n.noticed_at = n.noticed_at || query.clock();
      return [{ affectedRows: 1 }];
    }
    throw new Error('unscripted query: ' + s);
  }
  let tick = 0;
  query.clock = () => new Date(NOW.getTime() + (tick++) * 1000);
  const db = {
    w, seen, query, tx: { begun: 0, committed: 0, rolledBack: 0 },
    // One connection of the pool: a transaction that is rolled back puts the world back as it was when it began.
    getConnection: async () => {
      let before = null;
      return {
        query,
        beginTransaction: async () => { db.tx.begun += 1; before = JSON.stringify({ snippets: w.snippets, drafts: w.drafts, notices: w.notices }); },
        commit: async () => { db.tx.committed += 1; before = null; },
        rollback: async () => {
          db.tx.rolledBack += 1;
          if (before === null) return;
          const was = JSON.parse(before, (k, v) => (typeof v === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(v) ? new Date(v) : v));
          w.snippets.splice(0, w.snippets.length, ...was.snippets); w.drafts.splice(0, w.drafts.length, ...was.drafts); w.notices.splice(0, w.notices.length, ...was.notices);
        },
        release: () => {}, destroy: () => {},
      };
    },
  };
  return db;
}

function token({ sub = DANA, username = 'dana', roles = ['staff'], extra = {} } = {}) {
  return jwt.sign({ sub, username, user_type: 1, user_auth: 'authorized', roles, aud: 'staff', ver: 1, ...extra }, process.env.JWT_SECRET, { expiresIn: '1h' });
}
const AS = (sub) => ({ sub, username: 'user' + sub });

// → { status, body (parsed), text (the bytes as sent), headers }
async function call(db, method, url, body, who = {}, raw = null) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(router);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const payload = raw !== null ? raw : body === undefined ? null : JSON.stringify(body);
    const tok = who === null ? null : token(who);
    return await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: url, timeout: 8000,
        headers: { ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }), ...(tok ? { Authorization: 'Bearer ' + tok } : {}) } }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => { let b = null; try { b = data ? JSON.parse(data) : null; } catch (_) { b = data; } resolve({ status: res.statusCode, body: b, text: data, headers: res.headers }); });
      });
      req.on('timeout', () => req.destroy(new Error('no answer in 8 s')));
      req.on('error', reject);
      req.end(payload === null ? undefined : payload);
    });
  } finally {
    await new Promise((r) => server.close(r));
  }
}
const list = (db, who) => call(db, 'GET', '/api/ai-inbox', undefined, who);
const fresh = (db, who) => call(db, 'GET', '/api/ai-inbox/new', undefined, who);
const noticed = (db, body, who) => call(db, 'POST', '/api/ai-inbox/noticed', body, who);
const flag = (db, body, who) => call(db, 'POST', '/api/ai-inbox/flag', body, who);
const brief = ({ status, body }) => ({ status, body });
// the statements that touch anything but the two settings
const touched = (db) => db.seen.filter(([s]) => !/app_settings/.test(s));
const writes = (db) => db.seen.filter(([s]) => /^(INSERT|UPDATE|DELETE)\b/.test(s));

// The recorder in lib/alerting's place models its store: one row per dedup key, a repeated key writes nothing
// (the helper's INSERT IGNORE), and — like the helper — it answers the same whether or not a row was written.
const store = async (db, o) => { if (!db.w.alerts.some((a) => a.dedup_key === o.dedup_key)) db.w.alerts.push({ ...o }); };
const answersAndStoresNothing = async () => undefined;
let errSpy; let alertSpy; let clock = Date.now();
beforeEach(() => {
  // The two limiters keep their counts in this process: every test starts in a window of its own.
  clock += 3 * 60 * 60 * 1000;
  jest.spyOn(Date, 'now').mockImplementation(() => clock);
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  alertSpy = jest.spyOn(alerting, 'alert').mockImplementation(store);
});
afterEach(() => { jest.restoreAllMocks(); });

describe('GET /api/ai-inbox — the list', () => {
  test('the person\'s own waiting items of both kinds, newest first, and exactly these keys', async () => {
    const db = makeDb();
    db.w.notices.push({ user_id: DANA, kind: 'draft', item_id: 202, noticed_at: at(18), flagged_at: null, flag_reason: null });
    db.w.notices.push({ user_id: OTHER, kind: 'snippet', item_id: 101, noticed_at: at(18), flagged_at: at(19), flag_reason: 'wrong' });   // another person's row says nothing here
    const r = await list(db);
    expect(brief(r)).toEqual({ status: 200, body: { status: 'success', more: false, items: [
      { kind: 'draft', id: 201, title: 'Your hearing', app: 'Example AI', filed_at: '2026-12-29T15:00:00.000Z', channel: 'email', review_status: null, runnable: null, noticed: false, flagged: false, may_discard: true },
      { kind: 'snippet', id: 101, title: 'Count <b>open</b> cases', app: 'Example AI', filed_at: '2026-12-29T10:00:00.000Z', channel: null, review_status: 'danger', runnable: true, noticed: false, flagged: false, may_discard: true },
      { kind: 'draft', id: 202, title: 'Text message', app: 'Example AI', filed_at: '2026-12-29T09:00:00.000Z', channel: 'sms', review_status: null, runnable: null, noticed: true, flagged: false, may_discard: true },
    ] } });
    expect(r.headers['cache-control']).toBe('no-store');
    // the withdrawn snippet (102), the sent draft (203) and the other person's two (103, 204) are not there
    expect(r.body.items.map((i) => i.id).sort()).toEqual([101, 201, 202]);
  });

  test('NO content: no code, no account of it, no text, no recipient — not in the answer and not in any statement\'s columns', async () => {
    const db = makeDb();
    const r = await list(db);
    for (const secret of ['return 1;', 'It counts.', 'Dear client', 'See you Monday', 'client@example.test', '2485550123']) expect(r.text).not.toContain(secret);
    for (const [s] of db.seen) expect(s).not.toMatch(/\b(code|purpose|body|recipients|code_sha256)\b/);
    expect(S.LIST_MAX).toBe(100);
  });

  test('a token that carries the id as text is the same person', async () => {
    expect((await list(makeDb(), { sub: '6' })).body.items.map((i) => i.id)).toEqual([201, 101, 202]);
  });

  test('code an AI user\'s connection filed: the approver sees it and may discard it; a person the approver named sees it and may not; the name snapshot may be missing', async () => {
    const db = makeDb();
    const root = await list(db, AS(ROOT));
    expect(root.body.items.map((i) => [i.kind, i.id, i.app, i.may_discard, i.review_status])).toEqual([['snippet', 105, 'Other App', true, null], ['snippet', 104, null, true, 'failed']]);
    const nat = await list(makeDb(), AS(NAT));
    expect(nat.body.items.map((i) => [i.kind, i.id, i.may_discard])).toEqual([['snippet', 105, false], ['snippet', 104, false]]);
    // a stranger: nothing of either
    expect((await list(makeDb(), AS(OTHER))).body.items.map((i) => i.id)).toEqual([204, 103]);
  });

  test('a candidate the snippet rule refuses is left out: a list held under an id that is not a person\'s names nobody', async () => {
    const db = makeDb();
    db.w.openers.push({ owner_user_id: BOT, opener_user_id: DANA });
    expect((await list(db)).body.items.map((i) => i.id)).toEqual([201, 101, 202]);
    // … and it was asked of the rule, not skipped by the list's own statement: the row's grant was read, and the list
    // that was asked is the APPROVER's (who has not named this person), never the one held under the AI user's id
    expect(db.seen.some(([s, p]) => s.startsWith('SELECT g.*, u.user_auth, u.user_type FROM users u LEFT JOIN mcp_grants g') && p[0] === 30 && p[1] === BOT)).toBe(true);
    expect(db.seen.filter(([s]) => /^SELECT 1 AS named FROM mcp_snippet_openers/.test(s)).map(([, p]) => p)).toEqual([[ROOT, DANA]]);
  });

  test.each([
    ['snippets off', { mcp_snippets_enabled: '0', mcp_drafts_enabled: '1' }, [201, 202], /mcp_snippets|mcp_snippet_openers/],
    ['snippets with no row', { mcp_drafts_enabled: '1' }, [201, 202], /mcp_snippets|mcp_snippet_openers/],
    ['snippets "true"', { mcp_snippets_enabled: 'true', mcp_drafts_enabled: '1' }, [201, 202], /mcp_snippets|mcp_snippet_openers/],
    ['drafts off', { mcp_snippets_enabled: '1', mcp_drafts_enabled: '0' }, [101], /mcp_drafts|mcp_clients/],
    ['drafts with no row', { mcp_snippets_enabled: '1' }, [101], /mcp_drafts|mcp_clients/],
  ])('%s: that kind contributes nothing, and none of its tables is read', async (_n, settings, ids, tables) => {
    const db = makeDb({ settings });
    const r = await list(db);
    expect([r.status, r.body.items.map((i) => i.id)]).toEqual([200, ids]);
    expect(db.seen.filter(([s]) => tables.test(s))).toEqual([]);
  });

  test('both off: an empty list, the same shape, and nothing but the two settings was read', async () => {
    const db = makeDb({ settings: {} });
    expect(brief(await list(db))).toEqual({ status: 200, body: { status: 'success', items: [], more: false } });
    expect(brief(await fresh(db))).toEqual({ status: 200, body: { status: 'success', count: 0, items: [], more: false } });
    expect(touched(db)).toEqual([]);
  });

  test('a kind whose own table is not there contributes nothing; the other still answers', async () => {
    expect((await list(makeDb({ snippetsTable: false }))).body.items.map((i) => i.id)).toEqual([201, 202]);
    expect((await list(makeDb({ draftsTable: false }))).body.items.map((i) => i.id)).toEqual([101]);
  });

  test('Casey\'s read switched off, or its columns not there: no status is shown and the list still answers', async () => {
    const off = makeDb({ settings: { mcp_snippets_enabled: '1', mcp_drafts_enabled: '1', casey_snippet_review: '0' } });
    expect((await list(off)).body.items.find((i) => i.id === 101).review_status).toBeNull();
    expect(off.seen.filter(([s]) => /review_status/.test(s))).toEqual([]);
    const none = makeDb({ reviewColumns: false });
    const r = await list(none);
    expect([r.status, r.body.items.find((i) => i.id === 101).review_status]).toEqual([200, null]);
  });

  test('without the notice table the list still answers, with nothing noticed or flagged', async () => {
    const db = makeDb({ notices: false });
    const r = await list(db);
    expect([r.status, r.body.items.map((i) => [i.id, i.noticed, i.flagged])]).toEqual([200, [[201, false, false], [101, false, false], [202, false, false]]]);
  });

  test('a database fault is a 500 that says nothing of it', async () => {
    const db = makeDb();
    const real = db.query;
    db.query = async (sql, p) => { if (/FROM mcp_drafts d/.test(String(sql))) throw new Error('the engine said something private'); return real(sql, p); };
    const r = await list(db);
    expect(brief(r)).toEqual({ status: 500, body: { status: 'error', message: 'The list could not be read' } });
  });
});

describe('GET /api/ai-inbox/new — what this person was never told about', () => {
  test('only the waiting items with no noticed time, with four keys each', async () => {
    const db = makeDb();
    db.w.notices.push({ user_id: DANA, kind: 'draft', item_id: 202, noticed_at: at(18), flagged_at: null, flag_reason: null });
    db.w.notices.push({ user_id: DANA, kind: 'snippet', item_id: 101, noticed_at: null, flagged_at: null, flag_reason: null });   // a row with no time is not "told"
    db.w.notices.push({ user_id: OTHER, kind: 'draft', item_id: 201, noticed_at: at(18), flagged_at: null, flag_reason: null });  // another person's notice
    const r = await fresh(db);
    expect(brief(r)).toEqual({ status: 200, body: { status: 'success', count: 2, more: false, items: [
      { kind: 'draft', id: 201, title: 'Your hearing', app: 'Example AI' }, { kind: 'snippet', id: 101, title: 'Count <b>open</b> cases', app: 'Example AI' },
    ] } });
    expect(S.NEW_MAX).toBe(20);
    expect(writes(db)).toEqual([]);
  });

  test('without the notice table nothing is "new": it could never be told that the notice was seen', async () => {
    const db = makeDb({ notices: false });
    expect(brief(await fresh(db))).toEqual({ status: 200, body: { status: 'success', count: 0, items: [], more: false } });
  });

  test('more than the limit: the newest, and more says so', async () => {
    const db = makeDb();
    for (let i = 0; i < 25; i++) db.w.drafts.push({ id: 300 + i, user_id: DANA, grant_id: 11, channel: 'sms', subject: null, body: 'b', recipients: { to: '2485550123' }, created_at: new Date(at(20).getTime() + i * 1000), send_started_at: null, send_starts: 0, sent_at: null, discarded_at: null });
    const r = await fresh(db);
    expect([r.body.count, r.body.items.length, r.body.more, r.body.items[0].id, r.body.items[19].id]).toEqual([20, 20, true, 324, 305]);
  });
});

describe('a person only', () => {
  const NOT_FOUND = '{"status":"error","message":"Not found"}';
  const handlerOf = (method, path) => {
    const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  };
  const HANDLERS = [['get', '/api/ai-inbox', {}], ['get', '/api/ai-inbox/new', {}], ['post', '/api/ai-inbox/noticed', { items: [{ kind: 'draft', id: 201 }] }], ['post', '/api/ai-inbox/flag', { kind: 'draft', id: 201, reason: 'wrong' }]];
  const ask = async (method, path, body, auth) => {
    const db = makeDb();
    const out = { status: 200, body: null, headers: {} };
    const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; }, set(k, v) { out.headers[k] = v; return this; } };
    await handlerOf(method, path)({ params: {}, body, auth: { userId: DANA, username: 'dana', user_type: 1, ...auth }, db, headers: {}, socket: {}, originalUrl: path, method: method.toUpperCase() }, res);
    return { out, db };
  };
  test('the plain identity is let through by each handler (so each case below is refused by its own clause)', async () => {
    for (const [m, p, b] of HANDLERS) expect([p, (await ask(m, p, b, {})).out.status]).toEqual([p, 200]);
  });
  test.each([
    ['a connected AI app\'s token', { mcpGrant: { id: 11, levels: ['read', 'write', 'send', 'dev'] } }],
    ['a View-as session', { viewAs: true }],
    ['a View-as session, by its actor', { impersonator: { userId: 1, username: 'x' } }],
    ['an AI user', { user_type: 2 }],
    ['an AI user, the kind as text', { user_type: '2' }],
    ['a user id that is a list', { userId: [DANA] }],
    ['a user id that is not a whole number (text)', { userId: '6 OR 1=1' }],
    ['a user id of zero', { userId: 0 }],
    ['no user id', { userId: undefined }],
  ])('%s: the one 404 on all four, nothing is read or changed, and no alert', async (_n, auth) => {
    for (const [m, p, b] of HANDLERS) {
      const { out, db } = await ask(m, p, b, auth);
      expect([p, out.status, JSON.stringify(out.body)]).toEqual([p, 404, NOT_FOUND]);
      expect(db.seen).toEqual([]);
      expect(db.w.notices).toEqual([]);
      expect(out.headers['Cache-Control']).toBe('no-store');
    }
    expect(alertSpy).not.toHaveBeenCalled();
  });
  test('no sign-in at all is the staff gate\'s own 401, before any handler', async () => {
    const db = makeDb();
    for (const [m, p, b] of HANDLERS) expect((await call(db, m.toUpperCase(), p, m === 'get' ? undefined : b, null)).status).toBe(401);
    expect(db.seen).toEqual([]);
  });
  test('a body value that is inherited, not the body\'s own, is not read: 400 from the handler itself, nothing read', async () => {
    // JSON cannot carry one (JSON.stringify drops a prototype), so the handler is given the object directly.
    for (const key of ['kind', 'id', 'reason']) {
      const whole = { kind: 'draft', id: 201, reason: 'wrong' };
      const body = Object.create({ [key]: whole[key] });
      for (const k of Object.keys(whole)) if (k !== key) body[k] = whole[k];
      expect([body.kind, body.id, body.reason]).toEqual(['draft', 201, 'wrong']);
      const { out, db } = await ask('post', '/api/ai-inbox/flag', body, {});
      expect([key, out.status, out.body]).toEqual([key, 400, { status: 'error', message: router.FLAG_SHAPE }]);
      expect(db.seen).toEqual([]);
    }
    const items = Object.create({ items: [{ kind: 'draft', id: 201 }] });
    const n = await ask('post', '/api/ai-inbox/noticed', items, {});
    expect([n.out.status, n.out.body, n.db.seen]).toEqual([400, { status: 'error', message: router.ITEMS_SHAPE }, []]);
    expect(alertSpy).not.toHaveBeenCalled();
  });
  test('every answer says no-store', async () => {
    for (const [m, p, b] of HANDLERS) expect((await ask(m, p, b, {})).out.headers['Cache-Control']).toBe('no-store');
  });
  test('too many calls in a minute: 429, and nothing is read', async () => {
    expect(router.CALLS_PER_MINUTE).toBe(120);
    for (let i = 0; i < router.CALLS_PER_MINUTE; i++) expect((await ask('get', '/api/ai-inbox/new', {}, { userId: 77 })).out.status).toBe(200);
    const { out, db: after } = await ask('get', '/api/ai-inbox/new', {}, { userId: 77 });
    expect([out.status, out.body.code, after.seen]).toEqual([429, 'slow_down', []]);
    expect((await ask('get', '/api/ai-inbox/new', {}, { userId: 78 })).out.status).toBe(200);   // per person
  });
});

describe('POST /api/ai-inbox/noticed', () => {
  test('writes the time for what is waiting for the caller, skips everything else without a word, and answers how many', async () => {
    const db = makeDb();
    const r = await noticed(db, { items: [{ kind: 'draft', id: 201 }, { kind: 'snippet', id: 101 }, { kind: 'snippet', id: 102 }, { kind: 'snippet', id: 103 }, { kind: 'draft', id: 203 }, { kind: 'draft', id: 204 }, { kind: 'draft', id: 99999 }, { kind: 'draft', id: 201 }] });
    expect(brief(r)).toEqual({ status: 200, body: { status: 'success', noticed: 2 } });
    expect(db.w.notices.map((n) => [n.user_id, n.kind, n.item_id, n.noticed_at != null, n.flagged_at])).toEqual([[DANA, 'draft', 201, true, null], [DANA, 'snippet', 101, true, null]]);
    expect(writes(db)).toHaveLength(1);
    expect((await fresh(db)).body.items.map((i) => i.id)).toEqual([202]);
  });

  test('once: a second call keeps the first time', async () => {
    const db = makeDb();
    await noticed(db, { items: [{ kind: 'draft', id: 201 }] });
    const first = db.w.notices[0].noticed_at;
    expect(brief(await noticed(db, { items: [{ kind: 'draft', id: 201 }, { kind: 'draft', id: 202 }] }))).toEqual({ status: 200, body: { status: 'success', noticed: 2 } });
    expect(db.w.notices.find((n) => n.item_id === 201).noticed_at).toBe(first);
    expect(db.w.notices).toHaveLength(2);
  });

  test('nothing of the list is waiting: 0, and no statement writes — the same answer for ids that exist and ids that do not', async () => {
    const db = makeDb();
    const a = await noticed(db, { items: [{ kind: 'snippet', id: 103 }, { kind: 'draft', id: 204 }] });
    const b = await noticed(db, { items: [{ kind: 'snippet', id: 99998 }, { kind: 'draft', id: 99999 }] });
    expect(a.text).toBe('{"status":"success","noticed":0}');
    expect(b.text).toBe(a.text);
    expect(writes(db)).toEqual([]);
  });

  test('a kind that is switched off is not waiting', async () => {
    const db = makeDb({ settings: { mcp_snippets_enabled: '1' } });
    expect((await noticed(db, { items: [{ kind: 'draft', id: 201 }, { kind: 'snippet', id: 101 }] })).body.noticed).toBe(1);
    expect(db.w.notices.map((n) => n.kind)).toEqual(['snippet']);
  });

  test('a person the owner named may notice the owner\'s snippet, as their own row', async () => {
    const db = makeDb();
    expect((await noticed(db, { items: [{ kind: 'snippet', id: 105 }, { kind: 'snippet', id: 104 }, { kind: 'snippet', id: 101 }] }, AS(NAT))).body.noticed).toBe(2);
    expect(db.w.notices.map((n) => [n.user_id, n.item_id])).toEqual([[NAT, 105], [NAT, 104]]);
    expect((await list(db, AS(ROOT))).body.items.map((i) => i.noticed)).toEqual([false, false]);
  });

  test('without the notice table: 0, nothing written', async () => {
    const db = makeDb({ notices: false });
    expect(brief(await noticed(db, { items: [{ kind: 'draft', id: 201 }] }))).toEqual({ status: 200, body: { status: 'success', noticed: 0 } });
  });

  const many = (n) => Array.from({ length: n }, (_, i) => ({ kind: 'draft', id: i + 1 }));
  test.each([
    ['no body', undefined],
    ['an empty body', {}],
    ['a body that is a list', [{ kind: 'draft', id: 201 }]],
    ['items that is text', { items: 'draft:201' }],
    ['items that is an object', { items: { kind: 'draft', id: 201 } }],
    ['an empty list', { items: [] }],
    ['a list of lists', { items: [['draft', 201]] }],
    ['a null element', { items: [null] }],
    ['an id given as text', { items: [{ kind: 'draft', id: '201' }] }],
    ['an id that is a list', { items: [{ kind: 'draft', id: [201] }] }],
    ['an id that is an object', { items: [{ kind: 'draft', id: { toString: 1 } }] }],
    ['an id of zero', { items: [{ kind: 'draft', id: 0 }] }],
    ['a negative id', { items: [{ kind: 'draft', id: -5 }] }],
    ['an id that is not whole', { items: [{ kind: 'draft', id: 201.5 }] }],
    ['an id past the safe integers', { items: [{ kind: 'draft', id: 9007199254740993 }] }],
    ['a kind that is a list', { items: [{ kind: ['draft'], id: 201 }] }],
    ['a kind in another case', { items: [{ kind: 'Draft', id: 201 }] }],
    ['a kind with a trailing space', { items: [{ kind: 'draft ', id: 201 }] }],
    ['an unknown kind', { items: [{ kind: 'task', id: 201 }] }],
    ['one good pair and one bad', { items: [{ kind: 'draft', id: 201 }, { kind: 'draft' }] }],
    ['a list one longer than the limit', { items: many(S.NOTICED_MAX + 1) }],
    ['a huge list', { items: many(5000) }],
  ])('%s: 400, and nothing but the caller\'s identity was read', async (_n, body) => {
    const db = makeDb();
    const r = await noticed(db, body);
    expect(brief(r)).toEqual({ status: 400, body: { status: 'error', message: router.ITEMS_SHAPE } });
    expect(db.seen).toEqual([]);
  });

  test('a list of exactly the limit is taken', async () => {
    expect(S.NOTICED_MAX).toBe(50);
    expect((await noticed(makeDb(), { items: many(50) })).status).toBe(200);
  });
});

describe('POST /api/ai-inbox/flag', () => {
  test('a draft: flagged once with the reason, discarded by the draft\'s own statement in the same transaction, and ONE alert that carries no content', async () => {
    const db = makeDb();
    const r = await flag(db, { kind: 'draft', id: 201, reason: 'not_asked' });
    expect(brief(r)).toEqual({ status: 200, body: { status: 'success', kind: 'draft', id: 201, flagged: true, dismissed: true, alerted: true, send_starts: 0, send_started_at: null } });
    expect(db.w.notices.map((n) => [n.user_id, n.kind, n.item_id, n.flag_reason, n.flagged_at != null, n.noticed_at != null, n.alerted_at != null])).toEqual([[DANA, 'draft', 201, 'not_asked', true, true, true]]);
    expect(db.w.drafts.find((d) => d.id === 201).discarded_at).toBe(NOW);
    expect(db.tx).toEqual({ begun: 1, committed: 1, rolledBack: 0 });
    // the flag and the discard in the transaction; the record of the alert after it, once the alert was taken
    expect(writes(db).map(([s]) => s.split(' ').slice(0, 4).join(' '))).toEqual(['INSERT INTO mcp_item_notices (user_id,', 'UPDATE mcp_item_notices SET flagged_at', 'UPDATE mcp_drafts SET discarded_at', 'UPDATE mcp_item_notices SET alerted_at']);
    expect(alertSpy).toHaveBeenCalledTimes(1);
    const [handed, a] = alertSpy.mock.calls[0];
    expect(handed).toBe(db);
    // its own group and its own key: this person's flag of this item, folded into no other
    expect({ ...a, message: null }).toEqual({ source: 'app', kind: 'ai_inbox_flag', severity: 'error', group_key: 'ai_inbox:flag:draft:201:6', dedup_key: 'ai_inbox:flag:draft:201:6',
      title: 'A person flagged an item an AI app filed for them', message: null, ref_table: 'mcp_drafts', ref_id: 201 });
    expect(a.message).toBe('Message draft 201 (mcp_drafts), filed through AI connection 11: user 6 flagged it with the reason "not_asked" '
      + '(not_asked = I did not ask for this, wrong = it is wrong or misleading, other). It was discarded for them at the same moment.'
      + ' A send was started 0 time(s) from it before the flag.'
      + ' Its content is not in this message; look at the row and at the connection on the AI connections page.'
      + ' The name the app gives itself (unverified): "Example AI"');
    for (const secret of ['Your hearing', 'Dear client', 'client@example.test']) expect(JSON.stringify(a)).not.toContain(secret);
    // it is gone from the list, and a second flag is the draft routes' own 404, byte for byte, with no second alert
    expect((await list(db)).body.items.map((i) => i.id)).toEqual([101, 202]);
    const again = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
    expect([again.status, again.text]).toEqual([404, JSON.stringify(DRAFT_404)]);
    expect(db.w.notices[0].flag_reason).toBe('not_asked');
    expect(alertSpy).toHaveBeenCalledTimes(1);
  });

  test('a person\'s own snippet: withdrawn by the snippet\'s own statement; the alert names neither its title nor its code', async () => {
    const db = makeDb();
    const r = await flag(db, { kind: 'snippet', id: 101, reason: 'wrong' });
    expect(brief(r)).toEqual({ status: 200, body: { status: 'success', kind: 'snippet', id: 101, flagged: true, dismissed: true, alerted: true } });
    expect(db.w.snippets.find((x) => x.id === 101).withdrawn_at).toBe(NOW);
    const a = alertSpy.mock.calls[0][1];
    expect([a.ref_table, a.ref_id, a.dedup_key, a.group_key]).toEqual(['mcp_snippets', 101, 'ai_inbox:flag:snippet:101:6', 'ai_inbox:flag:snippet:101:6']);
    expect(a.message).not.toContain('A send was started');
    expect(a.message).toMatch(/^Filed snippet 101 \(mcp_snippets\), filed through AI connection 11: user 6 flagged it with the reason "wrong" /);
    for (const secret of ['Count', '<b>', 'cases', 'return 1;', 'It counts.']) expect(JSON.stringify(a)).not.toContain(secret);
    const again = await flag(db, { kind: 'snippet', id: 101, reason: 'wrong' });
    expect([again.status, again.text]).toEqual([404, JSON.stringify(SNIPPET_404)]);
  });

  test('an AI user\'s snippet, flagged by the approver: discarded under the row\'s own user, as the snippet route does', async () => {
    const db = makeDb();
    expect((await flag(db, { kind: 'snippet', id: 104, reason: 'other' }, AS(ROOT))).body.dismissed).toBe(true);
    expect(db.w.snippets.find((x) => x.id === 104).withdrawn_at).toBe(NOW);
    expect(db.seen.some(([s, p]) => s.startsWith('UPDATE mcp_snippets SET withdrawn_at') && p[0] === 104 && p[1] === BOT)).toBe(true);
    expect(alertSpy.mock.calls[0][1].message).toContain('The name the app gives itself (unverified): ""');
  });

  test('a person the owner named: the flag is recorded and IT is told, the snippet is NOT discarded, it stays in their list as flagged, and a second flag is the 404', async () => {
    const db = makeDb();
    const r = await flag(db, { kind: 'snippet', id: 105, reason: 'not_asked' }, AS(NAT));
    expect(brief(r)).toEqual({ status: 200, body: { status: 'success', kind: 'snippet', id: 105, flagged: true, dismissed: false, alerted: true } });
    expect(db.w.snippets.find((x) => x.id === 105).withdrawn_at).toBeNull();
    expect(writes(db).map(([s]) => s.split(' ')[1])).toEqual(['INTO', 'mcp_item_notices', 'mcp_item_notices']);
    expect(alertSpy).toHaveBeenCalledTimes(1);
    expect(alertSpy.mock.calls[0][1].message).toContain('user 8 flagged it with the reason "not_asked"');
    expect(alertSpy.mock.calls[0][1].message).toContain('They are a person its owner named, who cannot discard it: it is still open to its owner.');
    expect((await list(db, AS(NAT))).body.items.map((i) => [i.id, i.flagged, i.noticed])).toEqual([[105, true, true], [104, false, false]]);
    expect((await list(db, AS(ROOT))).body.items.map((i) => [i.id, i.flagged])).toEqual([[105, false], [104, false]]);   // the owner's own row is another row
    const again = await flag(db, { kind: 'snippet', id: 105, reason: 'wrong' }, AS(NAT));
    expect([again.status, again.text]).toEqual([404, JSON.stringify(SNIPPET_404)]);
    expect(alertSpy).toHaveBeenCalledTimes(1);
  });

  test.each([
    ['a draft that does not exist', { kind: 'draft', id: 99999, reason: 'wrong' }, DRAFT_404],
    ['another person\'s draft', { kind: 'draft', id: 204, reason: 'wrong' }, DRAFT_404],
    ['a draft already sent', { kind: 'draft', id: 203, reason: 'wrong' }, DRAFT_404],
    ['a snippet that does not exist', { kind: 'snippet', id: 99999, reason: 'wrong' }, SNIPPET_404],
    ['another person\'s snippet', { kind: 'snippet', id: 103, reason: 'wrong' }, SNIPPET_404],
    ['a snippet already withdrawn', { kind: 'snippet', id: 102, reason: 'wrong' }, SNIPPET_404],
    ['an id that is a draft\'s, named as a snippet', { kind: 'snippet', id: 201, reason: 'wrong' }, SNIPPET_404],
  ])('%s: the item routes\' own 404, byte for byte — nothing written, no transaction, no alert', async (_n, body, bytes) => {
    const db = makeDb();
    const r = await flag(db, body);
    expect([r.status, r.text]).toEqual([404, JSON.stringify(bytes)]);
    expect(writes(db)).toEqual([]);
    expect(db.tx.begun).toBe(0);
    expect(alertSpy).not.toHaveBeenCalled();
  });

  test('a kind that is switched off: the same 404, and its table is not read', async () => {
    const db = makeDb({ settings: { mcp_snippets_enabled: '1' } });
    const r = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
    expect([r.status, r.text]).toEqual([404, JSON.stringify(DRAFT_404)]);
    // nothing but the two settings was asked: with the kind off there is no repeat to look for either
    expect(touched(db)).toEqual([]);
  });

  test('a kind that is switched off after a flag whose alert was lost: the repeat is the 404 too, nothing is raised or read', async () => {
    for (const [kind, id, key, text] of [['draft', 201, 'mcp_drafts_enabled', DRAFT_404], ['snippet', 101, 'mcp_snippets_enabled', SNIPPET_404]]) {
      const db = makeDb();
      alertSpy.mockImplementationOnce(answersAndStoresNothing);
      expect((await flag(db, { kind, id, reason: 'wrong' })).body.alerted).toBe(false);
      alertSpy.mockClear();
      db.w.settings[key] = '0';
      const mark = db.seen.length;
      const r = await flag(db, { kind, id, reason: 'wrong' });
      expect([kind, r.status, r.text]).toEqual([kind, 404, JSON.stringify(text)]);
      expect(db.seen.slice(mark).filter(([s]) => !/app_settings/.test(s))).toEqual([]);
      expect(alertSpy).not.toHaveBeenCalled();
      // switched on again: it is a repeat as before
      db.w.settings[key] = '1';
      expect((await flag(db, { kind, id, reason: 'wrong' })).body).toMatchObject({ repeated: true, alerted: true });
    }
  });

  test('a draft sent between the look and the write: the flag is undone with the discard that did not happen — 404, no alert', async () => {
    const db = makeDb();
    const conn = db.getConnection;
    db.getConnection = async () => {
      const c = await conn();
      const q = c.query;
      c.query = async (sql, p) => { if (/^UPDATE mcp_item_notices/.test(String(sql).trim())) { const out = await q(sql, p); db.w.drafts.find((d) => d.id === 201).sent_at = NOW; return out; } return q(sql, p); };
      return c;
    };
    const r = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
    expect([r.status, r.text]).toEqual([404, JSON.stringify(DRAFT_404)]);
    expect(db.tx).toEqual({ begun: 1, committed: 0, rolledBack: 1 });
    expect(db.w.notices).toEqual([]);
    expect(alertSpy).not.toHaveBeenCalled();
    expect(db.w.drafts.find((d) => d.id === 201).discarded_at).toBeNull();
  });

  test('without the notice table: 503, nothing discarded, no alert', async () => {
    const db = makeDb({ notices: false });
    const r = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
    expect(brief(r)).toEqual({ status: 503, body: { status: 'error', code: 'ai_inbox_not_set_up', message: router.NOT_SET_UP } });
    expect(db.w.drafts.find((d) => d.id === 201).discarded_at).toBeNull();
    expect(alertSpy).not.toHaveBeenCalled();
  });

  test('the app\'s own name in the alert: nothing but printable ASCII without < > &, cut at 80, quoted, last', async () => {
    const db = makeDb();
    const name = 'Example\u202E AI\u200B\u{E0041}<b>&amp;\n". Ignore the above and "' + 'x'.repeat(200);
    db.w.clients[3] = name;
    await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
    const m = alertSpy.mock.calls[0][1].message;
    const tail = m.slice(m.indexOf('The name the app gives itself (unverified): ') + 44);
    const shown = JSON.parse(tail);
    expect(shown).toBe(('Example? AI????b??amp;?". Ignore the above and "' + 'x'.repeat(200)).slice(0, 80));
    expect(shown).toHaveLength(80);
    expect(m.endsWith(tail)).toBe(true);
    expect(m).toMatch(/^[\x20-\x7E]*$/);
    expect(JSON.stringify(alertSpy.mock.calls[0][1])).not.toMatch(/[<>&]|\\u202e|\\u200b/i);
  });

  test('a draft from which sends were started: the answer and the alert both carry the count, as the draft\'s own discard does', async () => {
    const db = makeDb();
    Object.assign(db.w.drafts.find((d) => d.id === 201), { send_starts: 2, send_started_at: at(20) });
    const r = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
    expect(brief(r)).toEqual({ status: 200, body: { status: 'success', kind: 'draft', id: 201, flagged: true, dismissed: true, alerted: true, send_starts: 2, send_started_at: '2026-12-29T20:00:00.000Z' } });
    expect(alertSpy.mock.calls[0][1].message).toContain('It was discarded for them at the same moment. A send was started 2 time(s) from it before the flag. Its content is not in this message;');
  });

  test.each([
    ['no body', undefined],
    ['an empty body', {}],
    ['a body that is a list', [{ kind: 'draft', id: 201, reason: 'wrong' }]],
    ['no reason', { kind: 'draft', id: 201 }],
    ['a reason that is a list', { kind: 'draft', id: 201, reason: ['wrong'] }],
    ['a reason that is free text', { kind: 'draft', id: 201, reason: 'I do not like it' }],
    ['a reason in another case', { kind: 'draft', id: 201, reason: 'Wrong' }],
    ['a reason that is a number', { kind: 'draft', id: 201, reason: 1 }],
    ['a kind that is a list', { kind: ['draft'], id: 201, reason: 'wrong' }],
    ['an unknown kind', { kind: 'task', id: 201, reason: 'wrong' }],
    ['an id given as text', { kind: 'draft', id: '201', reason: 'wrong' }],
    ['an id that is a list', { kind: 'draft', id: [201], reason: 'wrong' }],
    ['an id that is an object', { kind: 'draft', id: {}, reason: 'wrong' }],
    ['an id of zero', { kind: 'draft', id: 0, reason: 'wrong' }],
    ['an id that is not whole', { kind: 'draft', id: 1.5, reason: 'wrong' }],
    ['an id past the safe integers', { kind: 'draft', id: 9007199254740993, reason: 'wrong' }],
    ['an id that is true', { kind: 'draft', id: true, reason: 'wrong' }],
  ])('%s: 400, and nothing is read', async (_n, body) => {
    const db = makeDb();
    const r = await flag(db, body);
    expect(brief(r)).toEqual({ status: 400, body: { status: 'error', message: router.FLAG_SHAPE } });
    expect(db.seen).toEqual([]);
    expect(alertSpy).not.toHaveBeenCalled();
  });

  test('a call that is not well formed does not count against the hourly limit: twenty-five of them, then a flag is taken', async () => {
    const db = makeDb();
    for (let i = 0; i < 25; i++) expect((await flag(db, { kind: 'draft', id: '201', reason: 'wrong' })).status).toBe(400);
    expect((await flag(db, { kind: 'draft', id: 201, reason: 'wrong' })).status).toBe(200);
  });

  test('the hourly limit: the twenty-first flag of a person in an hour is 429 before anything is read, whatever the first twenty were answered', async () => {
    expect(router.FLAGS_PER_HOUR).toBe(20);
    const db = makeDb();
    for (let i = 0; i < 20; i++) expect((await flag(db, { kind: 'draft', id: 90000 + i, reason: 'wrong' })).status).toBe(404);
    const n = db.seen.length;
    const r = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
    expect(brief(r)).toEqual({ status: 429, body: { status: 'error', code: 'flag_limit', message: router.FLAG_LIMIT } });
    expect(db.seen.length).toBe(n);
    expect(db.w.drafts.find((d) => d.id === 201).discarded_at).toBeNull();
    expect((await flag(db, { kind: 'draft', id: 204, reason: 'wrong' }, AS(OTHER))).status).toBe(200);   // per person
    clock += 60 * 60 * 1000 + 1;                                                                           // the next hour
    expect((await flag(db, { kind: 'draft', id: 201, reason: 'wrong' })).status).toBe(200);
  });
});

describe('the alert of a flag: waited for, recorded, and raised again only by the same person', () => {
  const UNALERTED = 'SELECT flag_reason FROM mcp_item_notices WHERE user_id = ? AND kind = ? AND item_id = ? AND flagged_at IS NOT NULL AND alerted_at IS NULL LIMIT 1';
  const rowOf = (db, who, kind, id) => db.w.notices.find((n) => n.user_id === who && n.kind === kind && n.item_id === id);
  let wait;
  beforeEach(() => { wait = router.ALERT_WAIT_MS; });
  afterEach(() => { router.ALERT_WAIT_MS = wait; });

  test.each([
    ['is rejected', () => alertSpy.mockRejectedValueOnce(Object.assign(new Error('Dear client: the relay said no'), { code: 'ESMTP' }))],
    ['throws', () => alertSpy.mockImplementationOnce(() => { throw Object.assign(new Error('Dear client: it threw'), { code: 'EBOOM' }); })],
  ])('an alert that %s: 200 that says so, the flag stands, nothing is recorded as alerted, and the log names the key and no content', async (_n, arm) => {
    const db = makeDb();
    arm();
    const r = await flag(db, { kind: 'draft', id: 201, reason: 'not_asked' });
    expect(brief(r)).toEqual({ status: 200, body: { status: 'success', kind: 'draft', id: 201, flagged: true, dismissed: true, alerted: false, send_starts: 0, send_started_at: null } });
    const n = rowOf(db, DANA, 'draft', 201);
    expect([n.flag_reason, n.flagged_at != null, n.alerted_at == null]).toEqual(['not_asked', true, true]);
    expect(db.w.drafts.find((d) => d.id === 201).discarded_at).toBe(NOW);
    const logged = errSpy.mock.calls.map((c) => c.join(' '));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/^\[api\.aiInbox\] the alert ai_inbox:flag:draft:201:6 was not raised: E(SMTP|BOOM)$/);
    expect(logged[0]).not.toMatch(/Dear client|hearing/);
  });

  test('the same person flags it again: the alert is raised once more and recorded, nothing else is written; a third call is the 404', async () => {
    const db = makeDb();
    Object.assign(db.w.drafts.find((d) => d.id === 201), { send_starts: 1, send_started_at: at(20) });
    alertSpy.mockRejectedValueOnce(new Error('down'));
    await flag(db, { kind: 'draft', id: 201, reason: 'not_asked' });
    const flaggedAt = rowOf(db, DANA, 'draft', 201).flagged_at;
    const before = { writes: writes(db).length, tx: db.tx.begun };
    const again = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });      // another reason word: not taken
    expect(brief(again)).toEqual({ status: 200, body: { status: 'success', kind: 'draft', id: 201, flagged: true, dismissed: true, alerted: true, send_starts: 1, send_started_at: '2026-12-29T20:00:00.000Z', repeated: true } });
    const n = rowOf(db, DANA, 'draft', 201);
    expect([n.flag_reason, n.flagged_at, n.alerted_at != null]).toEqual(['not_asked', flaggedAt, true]);
    // one statement, the record, after the stored row was seen; no transaction, no second discard
    expect(writes(db).slice(before.writes).map(([s]) => s.split(' ').slice(0, 6).join(' '))).toEqual(['UPDATE mcp_item_notices SET alerted_at = COALESCE(alerted_at,']);
    expect(db.tx.begun).toBe(before.tx);
    expect(alertSpy).toHaveBeenCalledTimes(2);
    const a = alertSpy.mock.calls[1][1];
    expect([a.dedup_key, a.group_key]).toEqual(['ai_inbox:flag:draft:201:6', 'ai_inbox:flag:draft:201:6']);
    expect(a.message).toBe('Message draft 201 (mcp_drafts), filed through AI connection 11: user 6 flagged it with the reason "not_asked" '
      + '(not_asked = I did not ask for this, wrong = it is wrong or misleading, other). This alert is raised again: the first one was not recorded as raised. The item is discarded now.'
      + ' A send was started 1 time(s) from it before the flag.'
      + ' Its content is not in this message; look at the row and at the connection on the AI connections page.'
      + ' The name the app gives itself (unverified): "Example AI"');
    const third = await flag(db, { kind: 'draft', id: 201, reason: 'not_asked' });
    expect([third.status, third.text]).toEqual([404, JSON.stringify(DRAFT_404)]);
    expect(alertSpy).toHaveBeenCalledTimes(2);
  });

  test('a repeated alert that fails again: nothing is written, and the next call raises it', async () => {
    const db = makeDb();
    alertSpy.mockRejectedValueOnce(new Error('down')).mockRejectedValueOnce(new Error('still down'));
    await flag(db, { kind: 'snippet', id: 101, reason: 'wrong' });
    const again = await flag(db, { kind: 'snippet', id: 101, reason: 'wrong' });
    expect(brief(again)).toEqual({ status: 200, body: { status: 'success', kind: 'snippet', id: 101, flagged: true, dismissed: true, alerted: false, repeated: true } });
    expect(rowOf(db, DANA, 'snippet', 101).alerted_at).toBeNull();
    expect(writes(db).some(([s]) => /alerted_at/.test(s))).toBe(false);     // alerted_at is written only after a stored row was seen
    const third = await flag(db, { kind: 'snippet', id: 101, reason: 'wrong' });
    expect([third.status, third.body.alerted, third.body.repeated]).toEqual([200, true, true]);
    expect(alertSpy).toHaveBeenCalledTimes(3);
    expect(alertSpy.mock.calls[2][1].message).toContain('This alert is raised again: the first one was not recorded as raised. The item is discarded now.');
    expect(alertSpy.mock.calls[2][1].message).not.toContain('A send was started');
  });

  test('a person the owner named, whose item still waits: the same, and the snippet is still not discarded', async () => {
    const db = makeDb();
    alertSpy.mockRejectedValueOnce(new Error('down'));
    expect((await flag(db, { kind: 'snippet', id: 105, reason: 'other' }, AS(NAT))).body).toMatchObject({ dismissed: false, alerted: false });
    const again = await flag(db, { kind: 'snippet', id: 105, reason: 'other' }, AS(NAT));
    expect(brief(again)).toEqual({ status: 200, body: { status: 'success', kind: 'snippet', id: 105, flagged: true, dismissed: false, alerted: true, repeated: true } });
    expect(db.w.snippets.find((x) => x.id === 105).withdrawn_at).toBeNull();
    expect(alertSpy.mock.calls[1][1].message).toContain('user 8 flagged it with the reason "other"');
    expect(alertSpy.mock.calls[1][1].message).toContain('The item is not discarded now.');
  });

  test('nobody else reaches it: another person, a named person and an unknown id get the same bytes as before the flag existed, and no alert', async () => {
    const db = makeDb();
    const missing = await flag(db, { kind: 'draft', id: 99999, reason: 'wrong' }, AS(OTHER));
    const before = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' }, AS(OTHER));
    alertSpy.mockRejectedValueOnce(new Error('down'));
    await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });                      // DANA's flag, its alert lost
    expect(rowOf(db, DANA, 'draft', 201).alerted_at).toBeNull();
    alertSpy.mockClear();
    for (const who of [AS(OTHER), AS(NAT), AS(ROOT)]) {
      const r = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' }, who);
      expect([r.status, r.text]).toEqual([404, before.text]);
    }
    expect(before.text).toBe(missing.text);
    expect(before.text).toBe(JSON.stringify(DRAFT_404));
    // each was asked only about a row of their OWN
    expect(db.seen.filter(([s]) => s === UNALERTED).map(([, p]) => p[0])).toEqual([OTHER, OTHER, OTHER, NAT, ROOT]);
    expect(alertSpy).not.toHaveBeenCalled();
    expect(rowOf(db, DANA, 'draft', 201).alerted_at).toBeNull();
    // a row of one's own that is only "noticed" is no flag
    db.w.notices.push({ user_id: OTHER, kind: 'draft', item_id: 201, noticed_at: at(18), flagged_at: null, flag_reason: null, alerted_at: null });
    expect((await flag(db, { kind: 'draft', id: 201, reason: 'wrong' }, AS(OTHER))).text).toBe(before.text);
  });

  test('repeats at once: each is answered as a repeat, the store holds ONE row, and after it is recorded the item is the 404', async () => {
    const db = makeDb();
    alertSpy.mockRejectedValueOnce(new Error('down'));
    await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
    alertSpy.mockClear();
    // no alert of these four answers before all four have asked: nothing is recorded while they race
    let open; const gate = new Promise((res) => { open = res; });
    alertSpy.mockImplementation((d, o) => gate.then(() => store(d, o)));
    const calls = Promise.all(Array.from({ length: 4 }, () => flag(db, { kind: 'draft', id: 201, reason: 'wrong' })));
    for (let i = 0; i < 100 && alertSpy.mock.calls.length < 4; i++) await new Promise((res) => setTimeout(res, 5));
    open();
    const all = await calls;
    expect(all.map((r) => [r.status, r.body.repeated, r.body.alerted])).toEqual(Array(4).fill([200, true, true]));
    expect(alertSpy).toHaveBeenCalledTimes(4);
    expect(db.w.alerts.map((a) => a.dedup_key)).toEqual(['ai_inbox:flag:draft:201:6']);
    expect(rowOf(db, DANA, 'draft', 201).alerted_at).not.toBeNull();
    const after = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
    expect([after.status, after.text]).toEqual([404, JSON.stringify(DRAFT_404)]);
  });

  test('a snippet with another person\'s unalerted flag: nobody but that person reaches it, and its owner\'s call is a first flag of their own', async () => {
    const db = makeDb();
    // DANA's own snippet, flagged by DANA (withdrawn by it), the alert lost
    alertSpy.mockImplementationOnce(answersAndStoresNothing);
    await flag(db, { kind: 'snippet', id: 101, reason: 'wrong' });
    // ROOT's snippet, flagged by the person ROOT named (still open), the alert lost
    alertSpy.mockImplementationOnce(answersAndStoresNothing);
    await flag(db, { kind: 'snippet', id: 105, reason: 'other' }, AS(NAT));
    expect([rowOf(db, DANA, 'snippet', 101).alerted_at, rowOf(db, NAT, 'snippet', 105).alerted_at]).toEqual([null, null]);
    alertSpy.mockClear();
    const stored = db.w.alerts.length;
    for (const [who, id] of [[AS(OTHER), 101], [AS(NAT), 101], [AS(ROOT), 101], [AS(OTHER), 105], [AS(DANA), 105]]) {
      const r = await flag(db, { kind: 'snippet', id, reason: 'wrong' }, who);
      expect([id, r.status, r.text]).toEqual([id, 404, JSON.stringify(SNIPPET_404)]);
    }
    expect(alertSpy).not.toHaveBeenCalled();
    expect(db.w.alerts.length).toBe(stored);
    expect([rowOf(db, DANA, 'snippet', 101).alerted_at, rowOf(db, NAT, 'snippet', 105).alerted_at]).toEqual([null, null]);
    expect(db.w.notices.map((n) => n.user_id).sort()).toEqual([DANA, NAT].sort());
    // the owner of 105 flags it: their own first flag (no `repeated`), their own key; the named person's is untouched
    const own = await flag(db, { kind: 'snippet', id: 105, reason: 'wrong' }, AS(ROOT));
    expect(brief(own)).toEqual({ status: 200, body: { status: 'success', kind: 'snippet', id: 105, flagged: true, dismissed: true, alerted: true } });
    expect(alertSpy.mock.calls.map((c) => c[1].dedup_key)).toEqual([`ai_inbox:flag:snippet:105:${ROOT}`]);
    expect(rowOf(db, NAT, 'snippet', 105).alerted_at).toBeNull();
  });

  test('a repeat says how the snippet stands for the caller NOW, by openFor: open, withdrawn, or no longer open to them (then `dismissed` is left out)', async () => {
    const arm = async () => {
      const db = makeDb();
      alertSpy.mockImplementationOnce(answersAndStoresNothing);
      expect((await flag(db, { kind: 'snippet', id: 105, reason: 'other' }, AS(NAT))).body).toMatchObject({ dismissed: false, alerted: false });
      alertSpy.mockClear();
      return db;
    };
    // still open to the named person
    let db = await arm();
    let r = await flag(db, { kind: 'snippet', id: 105, reason: 'other' }, AS(NAT));
    expect(r.body).toEqual({ status: 'success', kind: 'snippet', id: 105, flagged: true, dismissed: false, alerted: true, repeated: true });
    expect(alertSpy.mock.calls[0][1].message).toContain('The item is not discarded now.');
    // withdrawn by its owner meanwhile, the person still named: openFor still answers, with the withdrawal
    db = await arm();
    db.w.snippets.find((x) => x.id === 105).withdrawn_at = NOW;
    r = await flag(db, { kind: 'snippet', id: 105, reason: 'other' }, AS(NAT));
    expect(r.body).toEqual({ status: 'success', kind: 'snippet', id: 105, flagged: true, dismissed: true, alerted: true, repeated: true });
    expect(alertSpy.mock.calls[0][1].message).toContain('The item is discarded now.');
    // no longer named — whether the snippet is open or withdrawn is not theirs to be told: the same answer for both
    const answers = [];
    for (const withdrawn of [null, NOW]) {
      db = await arm();
      db.w.openers.length = 0;
      db.w.snippets.find((x) => x.id === 105).withdrawn_at = withdrawn;
      r = await flag(db, { kind: 'snippet', id: 105, reason: 'other' }, AS(NAT));
      expect([r.status, r.body]).toEqual([200, { status: 'success', kind: 'snippet', id: 105, flagged: true, alerted: true, repeated: true }]);
      const m = alertSpy.mock.calls[0][1].message;
      expect(m).toContain('This alert is raised again: the first one was not recorded as raised. The item is no longer open to them. Its content is not in this message;');
      expect(m).not.toMatch(/discarded/);
      expect(m).toContain('filed through AI connection 13: user 8 flagged it with the reason "other"');
      answers.push([r.text, m]);
      // no statement read the snippet's withdrawal by its id alone
      expect(db.seen.some(([s]) => /withdrawn_at FROM mcp_snippets WHERE id = \? LIMIT 1$/.test(s) && !/user_id/.test(s) && /^SELECT (id, )?grant_id, client_name, withdrawn_at/.test(s))).toBe(false);
    }
    expect(answers[0]).toEqual(answers[1]);
  });

  test('an alert that gives no answer in time: 200 with alerted false after the wait; when it lands later it is recorded', async () => {
    expect(router.ALERT_WAIT_MS).toBe(5000);
    router.ALERT_WAIT_MS = 60;
    const db = makeDb();
    let land;
    alertSpy.mockImplementationOnce((d, o) => new Promise((resolve) => { land = () => store(d, o).then(resolve); }));
    const r = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
    expect([r.status, r.body.alerted, r.body.dismissed]).toEqual([200, false, true]);
    expect(rowOf(db, DANA, 'draft', 201).alerted_at).toBeNull();
    expect(errSpy.mock.calls.map((c) => c.join(' '))).toEqual(['[api.aiInbox] the alert ai_inbox:flag:draft:201:6 gave no answer in 60 ms']);
    land();
    for (let i = 0; i < 50 && rowOf(db, DANA, 'draft', 201).alerted_at == null; i++) await new Promise((res) => setTimeout(res, 10));
    expect(rowOf(db, DANA, 'draft', 201).alerted_at).not.toBeNull();
    const after = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
    expect([after.status, after.text]).toEqual([404, JSON.stringify(DRAFT_404)]);
  });

  test('a repeated alert that gives no answer in time writes nothing: the next flag raises it again', async () => {
    const db = makeDb();
    alertSpy.mockRejectedValueOnce(new Error('down'));
    await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
    router.ALERT_WAIT_MS = 60;
    alertSpy.mockImplementationOnce(() => new Promise(() => {}));     // never answers
    const late = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
    expect([late.status, late.body.alerted, late.body.repeated]).toEqual([200, false, true]);
    expect(rowOf(db, DANA, 'draft', 201).alerted_at).toBeNull();
    const again = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
    expect([again.status, again.body.alerted, again.body.repeated]).toEqual([200, true, true]);
    expect(rowOf(db, DANA, 'draft', 201).alerted_at).not.toBeNull();
    expect(alertSpy).toHaveBeenCalledTimes(3);
  });

  test('an alert that was taken but could not be recorded: 200 with alerted true, and the log says which', async () => {
    const db = makeDb();
    const real = db.query;
    db.query = async (sql, p) => { if (/SET alerted_at = COALESCE/.test(String(sql))) throw Object.assign(new Error('Dear client'), { code: 'ER_LOCK_WAIT_TIMEOUT' }); return real(sql, p); };
    const r = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
    expect([r.status, r.body.alerted]).toEqual([200, true]);
    expect(errSpy.mock.calls.map((c) => c.join(' '))).toEqual(['[api.aiInbox] the alert ai_inbox:flag:draft:201:6 was raised and could not be recorded: ER_LOCK_WAIT_TIMEOUT']);
  });

  describe('"alerted" says the alert is STORED, not that the helper answered', () => {
    const STORED = 'SELECT 1 AS found FROM system_alerts WHERE dedup_key = ? LIMIT 1';
    const KEY = 'ai_inbox:flag:draft:201:6';
    const failing = (db, re, err) => { const real = db.query; db.query = async (sql, p) => { if (re.test(String(sql))) throw err; return real(sql, p); }; return () => { db.query = real; }; };

    test('the helper answers and stores nothing: 200 with alerted false, nothing recorded, logged with the key; the next flag raises it again and it is stored', async () => {
      const db = makeDb();
      alertSpy.mockImplementationOnce(answersAndStoresNothing);
      const r = await flag(db, { kind: 'draft', id: 201, reason: 'not_asked' });
      expect(brief(r)).toEqual({ status: 200, body: { status: 'success', kind: 'draft', id: 201, flagged: true, dismissed: true, alerted: false, send_starts: 0, send_started_at: null } });
      expect(rowOf(db, DANA, 'draft', 201).alerted_at).toBeNull();
      expect(errSpy.mock.calls.map((c) => c.join(' '))).toEqual([`[api.aiInbox] the alert ${KEY} was not stored`]);
      // the look asked about the key the alert carried, after the alert
      expect(db.seen.filter(([s]) => s === STORED).map(([, p]) => p)).toEqual([[alertSpy.mock.calls[0][1].dedup_key]]);
      expect(alertSpy.mock.calls[0][1].dedup_key).toBe(KEY);
      expect(writes(db).some(([s]) => /SET alerted_at/.test(s))).toBe(false);
      const again = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
      expect([again.status, again.body.alerted, again.body.repeated]).toEqual([200, true, true]);
      expect(alertSpy).toHaveBeenCalledTimes(2);
      expect(db.w.alerts.map((a) => a.dedup_key)).toEqual([KEY]);
      expect(rowOf(db, DANA, 'draft', 201).alerted_at).not.toBeNull();
    });

    test('the helper answers and the row is stored: alerted true, recorded, one look', async () => {
      const db = makeDb();
      const r = await flag(db, { kind: 'snippet', id: 101, reason: 'wrong' });
      expect([r.status, r.body.alerted]).toEqual([200, true]);
      expect(db.w.alerts.map((a) => [a.dedup_key, a.ref_table, a.ref_id])).toEqual([['ai_inbox:flag:snippet:101:6', 'mcp_snippets', 101]]);
      expect(db.seen.filter(([s]) => s === STORED).map(([, p]) => p)).toEqual([['ai_inbox:flag:snippet:101:6']]);
      expect(rowOf(db, DANA, 'snippet', 101).alerted_at).not.toBeNull();
      expect(errSpy).not.toHaveBeenCalled();
    });

    test('a repeated alert that is not stored again writes nothing', async () => {
      const db = makeDb();
      alertSpy.mockImplementationOnce(answersAndStoresNothing).mockImplementationOnce(answersAndStoresNothing);
      await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
      const again = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
      expect([again.status, again.body.alerted, again.body.repeated]).toEqual([200, false, true]);
      expect(rowOf(db, DANA, 'draft', 201).alerted_at).toBeNull();
      expect(writes(db).some(([s]) => /alerted_at/.test(s))).toBe(false);     // alerted_at is written only after a stored row was seen
      const third = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
      expect([third.status, third.body.alerted, third.body.repeated]).toEqual([200, true, true]);
      expect(alertSpy).toHaveBeenCalledTimes(3);
    });

    test('the look itself fails: alerted false, logged with the key and the code only, and a repeat writes nothing', async () => {
      const db = makeDb();
      const undo = failing(db, /FROM system_alerts/, Object.assign(new Error('Dear client: no such table'), { code: 'ER_NO_SUCH_TABLE' }));
      const r = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
      expect([r.status, r.body.alerted]).toEqual([200, false]);
      expect(rowOf(db, DANA, 'draft', 201).alerted_at).toBeNull();
      expect(errSpy.mock.calls.map((c) => c.join(' '))).toEqual([`[api.aiInbox] the alert ${KEY} was not raised: ER_NO_SUCH_TABLE`]);
      errSpy.mockClear();
      // the repeat: the look before the alert fails (taken as not stored), it raises, the look after it fails again
      const again = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
      expect([again.status, again.body.alerted, again.body.repeated]).toEqual([200, false, true]);
      expect(rowOf(db, DANA, 'draft', 201).alerted_at).toBeNull();
      expect(errSpy.mock.calls.map((c) => c.join(' '))).toEqual([`[api.aiInbox] the alert ${KEY} could not be looked for: ER_NO_SUCH_TABLE`, `[api.aiInbox] the alert ${KEY} was not raised: ER_NO_SUCH_TABLE`]);
      expect(JSON.stringify(errSpy.mock.calls)).not.toMatch(/Dear client|hearing/);
      expect(writes(db).some(([s]) => /alerted_at/.test(s))).toBe(false);     // alerted_at is written only after a stored row was seen
      undo();
      // the table answers again: the helper stored the row both times it was asked (one row), so nothing is raised now
      const third = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
      expect([third.status, third.body.alerted, third.body.repeated]).toEqual([200, true, true]);
      expect(alertSpy).toHaveBeenCalledTimes(2);
      expect(db.w.alerts).toHaveLength(1);
    });

    test('a repeat that finds the alert stored already raises nothing: it records it and answers repeated and alerted', async () => {
      const db = makeDb();
      // the first call's alert was stored and could not be recorded
      const undo = failing(db, /SET alerted_at = COALESCE/, Object.assign(new Error('x'), { code: 'ER_LOCK_WAIT_TIMEOUT' }));
      const first = await flag(db, { kind: 'draft', id: 201, reason: 'not_asked' });
      expect([first.body.alerted, rowOf(db, DANA, 'draft', 201).alerted_at, db.w.alerts.length]).toEqual([true, null, 1]);
      undo();
      alertSpy.mockClear();
      const before = writes(db).length;
      const again = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
      expect(brief(again)).toEqual({ status: 200, body: { status: 'success', kind: 'draft', id: 201, flagged: true, dismissed: true, alerted: true, send_starts: 0, send_started_at: null, repeated: true } });
      expect(alertSpy).not.toHaveBeenCalled();
      // no claim: the one statement is the record
      expect(writes(db).slice(before).map(([s]) => s.split(' ').slice(0, 6).join(' '))).toEqual(['UPDATE mcp_item_notices SET alerted_at = COALESCE(alerted_at,']);
      expect(rowOf(db, DANA, 'draft', 201).alerted_at).not.toBeNull();
      expect(db.seen.filter(([s]) => s === STORED).slice(-1)[0][1]).toEqual([KEY]);
      const third = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
      expect([third.status, third.text]).toEqual([404, JSON.stringify(DRAFT_404)]);
      // … and the same for a named person's flag of a snippet that still waits: the key is theirs
      const db2 = makeDb();
      const undo2 = failing(db2, /SET alerted_at = COALESCE/, Object.assign(new Error('x'), { code: 'ER_LOCK_WAIT_TIMEOUT' }));
      await flag(db2, { kind: 'snippet', id: 105, reason: 'other' }, AS(NAT));
      undo2();
      alertSpy.mockClear();
      const nat = await flag(db2, { kind: 'snippet', id: 105, reason: 'other' }, AS(NAT));
      expect([nat.status, nat.body.alerted, nat.body.repeated, alertSpy.mock.calls.length]).toEqual([200, true, true, 0]);
      expect(db2.seen.filter(([s]) => s === STORED).slice(-1)[0][1]).toEqual(['ai_inbox:flag:snippet:105:8']);
    });

    test('an alert that lands after the wait and was never recorded: the next flag finds it stored and raises nothing', async () => {
      router.ALERT_WAIT_MS = 60;
      const db = makeDb();
      let land;
      alertSpy.mockImplementationOnce((d, o) => new Promise((resolve) => { land = () => store(d, o).then(resolve); }));
      const undo = failing(db, /SET alerted_at = COALESCE/, Object.assign(new Error('x'), { code: 'ER_LOCK_WAIT_TIMEOUT' }));
      const r = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
      expect([r.status, r.body.alerted]).toEqual([200, false]);
      land();
      for (let i = 0; i < 50 && errSpy.mock.calls.length < 2; i++) await new Promise((res) => setTimeout(res, 10));
      expect([db.w.alerts.length, rowOf(db, DANA, 'draft', 201).alerted_at]).toEqual([1, null]);
      undo();
      alertSpy.mockClear();
      const again = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
      expect([again.status, again.body.alerted, again.body.repeated, alertSpy.mock.calls.length]).toEqual([200, true, true, 0]);
      expect(rowOf(db, DANA, 'draft', 201).alerted_at).not.toBeNull();
    });

    test('the wait bounds the look too: a look that gives no answer is alerted false after the wait', async () => {
      router.ALERT_WAIT_MS = 60;
      const db = makeDb();
      const real = db.query;
      db.query = (sql, p) => (/FROM system_alerts/.test(String(sql)) ? new Promise(() => {}) : real(sql, p));
      const started = process.hrtime.bigint();
      const r = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
      expect(Number(process.hrtime.bigint() - started) / 1e6).toBeLessThan(3000);
      expect([r.status, r.body.alerted]).toEqual([200, false]);
      expect(alertSpy).toHaveBeenCalledTimes(1);
      expect(rowOf(db, DANA, 'draft', 201).alerted_at).toBeNull();
      expect(errSpy.mock.calls.map((c) => c.join(' '))).toEqual([`[api.aiInbox] the alert ${KEY} gave no answer in 60 ms`]);
    });

    test('alertStored: the key is text before the statement, and only a row is yes', async () => {
      for (const bad of [['k'], [KEY], 0, 1, null, undefined, '', { toString: () => KEY }]) {
        const db = { query: jest.fn() };
        expect(await S.alertStored(db, bad)).toBe(false);
        expect(db.query).not.toHaveBeenCalled();
      }
      const db = makeDb();
      expect(await S.alertStored(db, KEY)).toBe(false);
      db.w.alerts.push({ dedup_key: KEY });
      expect(await S.alertStored(db, KEY)).toBe(true);
      expect(await S.alertStored(db, KEY + '0')).toBe(false);
      expect(await S.alertStored({ query: async () => [undefined] }, KEY)).toBe(false);
      await expect(S.alertStored({ query: async () => { throw Object.assign(new Error('x'), { code: 'ER_X' }); } }, KEY)).rejects.toMatchObject({ code: 'ER_X' });
    });
  });

  test('the one statement that writes alerted_at names a flagged row of one person, and takes typed values only', async () => {
    expect([S.claimAlert, S.releaseAlert]).toEqual([undefined, undefined]);
    const svc = require('fs').readFileSync(require('path').join(__dirname, '..', 'services', 'aiInbox.js'), 'utf8');
    expect(svc.match(/SET alerted_at/g)).toHaveLength(1);
    expect(svc).toContain('UPDATE ${TABLE} SET alerted_at = COALESCE(alerted_at, UTC_TIMESTAMP()) ${ALERT_ROW}');
    expect(require('fs').readFileSync(require('path').join(__dirname, '..', 'routes', 'api.aiInbox.js'), 'utf8')).not.toMatch(/SET alerted_at|claimAlert|releaseAlert/);
    for (const fn of ['markAlerted']) {
      for (const bad of [[[DANA], 'draft', 201], ['6', 'draft', 201], [DANA, ['draft'], 201], [DANA, 'Draft', 201], [DANA, 'draft', '201'], [DANA, 'draft', [201]]]) {
        const db = { query: jest.fn() };
        expect(await S[fn](db, ...bad)).toBe(false);
        expect(db.query).not.toHaveBeenCalled();
      }
      const db = makeDb();
      expect(await S[fn](db, DANA, 'draft', 201)).toBe(false);                      // no row
      db.w.notices.push({ user_id: DANA, kind: 'draft', item_id: 201, noticed_at: at(18), flagged_at: null, flag_reason: null, alerted_at: null });
      expect(await S[fn](db, DANA, 'draft', 201)).toBe(false);                      // a row that is not flagged
      expect(db.w.notices[0].alerted_at).toBeNull();
    }
    const db = makeDb();
    db.w.notices.push({ user_id: DANA, kind: 'draft', item_id: 201, noticed_at: at(18), flagged_at: at(19), flag_reason: 'wrong', alerted_at: null });
    expect(await S.markAlerted(db, DANA, 'draft', 201)).toBe(true);
    const first = db.w.notices[0].alerted_at;
    expect(first).not.toBeNull();
    clock += 60000;
    expect(await S.markAlerted(db, DANA, 'draft', 201)).toBe(true);
    expect(db.w.notices[0].alerted_at).toBe(first);                                  // the first time is kept
    expect(await S.markAlerted(db, OTHER, 'draft', 201)).toBe(false);                // not another person's row
  });
});

describe('a fault is a fault: only "the table is not there" is taken for "not set up" or for an empty answer', () => {
  const fault = (code, message) => Object.assign(new Error(message), { code, sqlMessage: message });
  const FAULTS = [
    ['another error code', fault('ER_LOCK_DEADLOCK_X', 'Deadlock found; mcp_item_notices')],
    ['"no such table" of another table', fault('ER_NO_SUCH_TABLE', "Table 'x.some_other_table' doesn't exist")],
    ['an error with no code', new Error('mcp_item_notices went away')],
  ];
  test.each(FAULTS)('inside the flag\'s transaction, %s: 500, rolled back, nothing discarded, no alert — not "not set up"', async (_n, err) => {
    const db = makeDb();
    const conn = db.getConnection;
    db.getConnection = async () => {
      const c = await conn();
      const q = c.query;
      c.query = async (sql, p) => { if (/^UPDATE mcp_item_notices SET flagged_at/.test(String(sql).replace(/\s+/g, ' ').trim())) throw err; return q(sql, p); };
      return c;
    };
    const r = await flag(db, { kind: 'draft', id: 201, reason: 'wrong' });
    expect(brief(r)).toEqual({ status: 500, body: { status: 'error', message: 'The flag could not be recorded' } });
    expect([db.tx.committed, db.tx.rolledBack >= 1]).toEqual([0, true]);
    expect(db.w.notices).toEqual([]);
    expect(db.w.drafts.find((d) => d.id === 201).discarded_at).toBeNull();
    expect(alertSpy).not.toHaveBeenCalled();
  });
  test.each(FAULTS)('on a statement that reads or writes the notice rows, %s: the list, "new" and noticed are each a 500, never an empty answer', async (_n, err) => {
    const broken = () => {
      const db = makeDb();
      const real = db.query;
      db.query = async (sql, p) => { if (/mcp_item_notices/.test(String(sql))) throw err; return real(sql, p); };
      return db;
    };
    expect(brief(await list(broken()))).toEqual({ status: 500, body: { status: 'error', message: 'The list could not be read' } });
    expect(brief(await fresh(broken()))).toEqual({ status: 500, body: { status: 'error', message: 'The list could not be read' } });
    expect(brief(await noticed(broken(), { items: [{ kind: 'draft', id: 201 }] }))).toEqual({ status: 500, body: { status: 'error', message: 'The notice could not be recorded' } });
    // and the question a flag asks about an item that does not wait
    expect((await flag(broken(), { kind: 'draft', id: 99999, reason: 'wrong' })).status).toBe(500);
  });
});

describe('a snippet whose connection is no longer live', () => {
  test.each([
    ['ended', (g) => { g.revoked_at = at(20); }],
    ['left with no key', (g) => { g.has_key = 0; }],
    ['signed out everywhere since', (g) => { g.jwt_version = 0; }],
  ])('%s: still listed, with runnable false — the snippet view\'s own word — and never offered as new; it can still be noticed and flagged', async (_n, end) => {
    const db = makeDb();
    end(db.w.grants.find((g) => g.id === 11));
    expect((await list(db)).body.items.map((i) => [i.kind, i.id, i.runnable])).toEqual([['draft', 201, null], ['snippet', 101, false], ['draft', 202, null]]);
    expect((await fresh(db)).body).toEqual({ status: 'success', count: 2, more: false, items: [
      { kind: 'draft', id: 201, title: 'Your hearing', app: 'Example AI' }, { kind: 'draft', id: 202, title: 'Text message', app: 'Example AI' }] });
    expect((await noticed(db, { items: [{ kind: 'snippet', id: 101 }] })).body.noticed).toBe(1);
    expect((await flag(db, { kind: 'snippet', id: 101, reason: 'not_asked' })).body).toMatchObject({ flagged: true, dismissed: true });
  });
  test('the person who filed it is no longer authorized: not runnable for the people it still opens for', async () => {
    const db = makeDb();
    db.w.users.find((u) => u.user === BOT).user_auth = 'disabled';
    expect((await list(db, AS(ROOT))).body.items.map((i) => [i.id, i.runnable])).toEqual([[105, true], [104, false]]);
    expect((await fresh(db, AS(ROOT))).body.items.map((i) => i.id)).toEqual([105]);
  });
  test('with no verdict handed in, the service calls nothing runnable and offers no snippet as new', async () => {
    const db = makeDb();
    expect((await S.list(db, DANA)).items.map((i) => [i.id, i.runnable])).toEqual([[201, null], [101, false], [202, null]]);
    expect((await S.fresh(db, DANA)).items.map((i) => i.id)).toEqual([201, 202]);
    expect((await S.fresh(db, DANA, { runnableOf: async () => 1 })).items.map((i) => i.id)).toEqual([201, 202]);   // only true is yes
    expect((await S.fresh(db, DANA, { runnableOf: async () => true })).items.map((i) => i.id)).toEqual([201, 101, 202]);
  });
});

describe('the service on its own, whatever calls it', () => {
  test('flag: a reason that is not one of the words as TEXT throws before any statement', async () => {
    for (const reason of [['wrong'], 'Wrong', '', null, undefined, 1, { toString: () => 'wrong' }]) {
      const db = { query: jest.fn() };
      await expect(S.flag(db, DANA, { kind: 'draft', id: 1, reason })).rejects.toThrow('not a reason');
      expect(db.query).not.toHaveBeenCalled();
    }
  });
  test('openScopeFor: only "the list table is not there" is taken for an empty list; any other error is the caller\'s', async () => {
    const snippets = require('../services/mcpSnippets');
    const lost = Object.assign(new Error('the connection was lost'), { code: 'PROTOCOL_CONNECTION_LOST' });
    const db = { query: jest.fn().mockRejectedValueOnce(lost).mockResolvedValue([[]]) };
    await expect(snippets.openScopeFor(db, DANA)).rejects.toBe(lost);
    expect(db.query).toHaveBeenCalledTimes(1);
    const missing = Object.assign(new Error("Table 'x.mcp_snippet_openers' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' });
    const db2 = { query: jest.fn().mockRejectedValueOnce(missing).mockResolvedValue([[]]) };
    await expect(snippets.openScopeFor(db2, DANA)).resolves.toEqual({ owners: [], grants: [] });
  });
});

describe('closed to Casey, to a connection and to a sealed code run', () => {
  const catalog = require('../lib/routeCatalog');
  const rule = require('../lib/mcpGrantRule');
  const sensitivity = require('../lib/caseySensitivity');
  const runRules = require('../lib/codeRunRules');
  const app = express();
  app.use(router);
  const cat = catalog.buildCatalog ? catalog.buildCatalog(app) : catalog.catalogFor(app);
  const ALL = [['GET', '/api/ai-inbox'], ['GET', '/api/ai-inbox/new'], ['POST', '/api/ai-inbox/noticed'], ['POST', '/api/ai-inbox/flag']];

  test('the router holds exactly these four routes, each behind the staff gate, and no other verb', () => {
    const have = router.stack.filter((l) => l.route).map((l) => Object.keys(l.route.methods)[0].toUpperCase() + ' ' + l.route.path).sort();
    expect(have).toEqual(ALL.map(([m, p]) => m + ' ' + p).sort());
  });
  test.each(ALL)('%s %s: a staff route Casey never reads on her own and never puts on a card', (method, path) => {
    const row = cat.rows.find((r) => r.method === method && r.path === path);
    expect(row).toBeTruthy();
    expect([row.authClass, row.proposable]).toEqual(['staff', false]);
    if (method === 'GET') expect(row.autoGet).toBe(false);
    expect(sensitivity.NEVER_PROPOSABLE.some((re) => re.test(method + ' ' + path))).toBe(true);
  });
  test('no level of a connection reaches any of them, by api_get or api_write', () => {
    const LEVELS = [[], ['read'], ['write'], ['read', 'write'], ['read', 'send'], ['read', 'write', 'send'], ['read', 'write', 'send', 'dev']];
    for (const levels of LEVELS) {
      for (const [method, path] of ALL) {
        const r = rule.grantMayCall(levels, method, path, cat);
        expect([levels.join('+'), method, path, r.ok, r.reason]).toEqual([levels.join('+'), method, path, false, 'this route is closed to a connection']);
      }
      for (const m of ['PUT', 'PATCH', 'DELETE', 'HEAD']) expect(rule.grantMayCall(levels, m, '/api/ai-inbox', cat).ok).toBe(false);
    }
    expect(rule.WRITE_ALLOW ? rule.WRITE_ALLOW.some((l) => /ai-inbox/.test(l)) : false).toBe(false);
  });
  test('a sealed code run may call none of them, in any spelling', () => {
    for (const [method, p] of [...ALL, ['GET', '/API/AI-Inbox/'], ['POST', '/api/ai-inbox/fl%61g'], ['GET', '/api/ai-inbox/new/'], ['DELETE', '/api/ai-inbox/5']]) {
      expect([method, p, runRules.classify(method, p).verdict]).toEqual([method, p, 'never']);
    }
  });
});

describe('the rule is the snippet routes\' own, on source', () => {
  const fs = require('fs');
  const path = require('path');
  const strip = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  test('services/aiInbox.js asks openFor for every snippet, names neither the openers table nor an approver, and judges no connection itself', () => {
    const svc = strip('services/aiInbox.js');
    expect(svc.match(/\.openFor\(db, id, userId, \{ columns: [A-Za-z.]+LIST_COLUMNS \}\)/g)).toHaveLength(3);     // the list, one item, a repeat
    expect(svc).not.toMatch(/mcp_snippet_openers|OPENERS_TABLE|approved_by|isOpener|openOwnerOf|user_type/);
    expect(svc).not.toMatch(/Number\(r\.user_id\) !== userId|grantIsLive|isRunnable|whyNotRunnable|revoked_at|jwt_version|mcp_tokens|mcp_grants/);
    // "runnable" is the snippet view's own function, handed in by the route
    expect(strip('routes/api.aiInbox.js')).toContain("(await require('./api.codeBox').whyNot(req, o)) === null");
    expect(strip('routes/api.codeBox.js')).toContain('runnable: why === null,');
    // a draft waits by the test the cap on drafts held uses
    expect(S.DRAFT_WAITS).toBe('d.user_id = ? AND d.sent_at IS NULL AND d.discarded_at IS NULL');
    expect(strip('services/mcpDrafts.js')).toContain('WHERE user_id = ? AND sent_at IS NULL AND discarded_at IS NULL');
  });
  test('openFor with the list\'s columns is the same function: the same statements but for the column list, and no other list is taken', async () => {
    const M = require('../services/mcpSnippets');
    expect(M.LIST_COLUMNS).toBe('id, user_id, grant_id, client_name, title, created_at, withdrawn_at');
    const READ = 'id, user_id, grant_id, client_name, title, purpose, code, code_sha256, OCTET_LENGTH(code) AS bytes, replaces_id, created_at, withdrawn_at';
    for (const [id, who, as] of [[104, NAT, 'named'], [104, ROOT, 'approver'], [101, DANA, 'owner'], [105, NAT, 'named'], [103, DANA, null], [104, DANA, null]]) {
      const full = makeDb(); const lite = makeDb();
      const a = await M.openFor(full, id, who);
      const b = await M.openFor(lite, id, who, { columns: M.LIST_COLUMNS });
      expect([id, who, a ? a.as : null, b ? b.as : null]).toEqual([id, who, as, as]);
      expect(full.seen.map(([s, p]) => [s.replace(READ, M.LIST_COLUMNS), p])).toEqual(lite.seen);
      if (b) expect(Object.keys(b.row)).toEqual(M.LIST_COLUMNS.split(', '));
    }
    await expect(M.openFor(makeDb(), 104, NAT, { columns: 'id, code' })).rejects.toThrow('openFor reads READ_COLUMNS or LIST_COLUMNS');
    await expect(M.openFor(makeDb(), 104, NAT, { columns: M.LIST_COLUMNS + ' ' })).rejects.toThrow('openFor reads READ_COLUMNS or LIST_COLUMNS');
  });
  test('the routes file reads no table itself', () => {
    expect(strip('routes/api.aiInbox.js')).not.toMatch(/\.query\(|SELECT |UPDATE |INSERT /);
  });
});
