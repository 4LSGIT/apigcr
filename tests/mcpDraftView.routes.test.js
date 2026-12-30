// tests/mcpDraftView.routes.test.js
//
// Message drafts D2, the parts that need no engine (ref/MCP_OAUTH_DESIGN.md
// §15.2): the person's own routes in routes/api.mcpDrafts.js — GET
// /api/mcp-drafts/:id, POST …/who, POST …/discard, POST …/sent — on the REAL
// router, the real staff gate and the real services/mcpDrafts.js, over a stub
// pool that answers only the statements those two send (an unscripted one
// throws).
//
// What a mailbox or a phone line is to the person NOW is three services' own
// business (mailboxSendService.listIdentities and loadParent,
// mailboxService.getAccess, phoneCommsService.loadLine and contactsFor), so
// those five functions are stand-ins here, each recording what it was handed;
// every other export of the three modules is the real one. The real functions
// on real tables are tests/mcpDraftView.mysql.test.js.
//
//   - what the owner is answered, for an email, a reply and a text;
//   - the ONE 404: every refusal is the same status and the same bytes;
//   - a value is TEXT before a statement reads it (ids, body fields);
//   - discard and the send record: each written once, each other's refusal;
//   - closed to Casey, to a connection's api_get / api_write at every level
//     and to a sealed code run.
// Hosts are example.test and numbers 555; every value is made up.
// Only `//` comments in this file.

'use strict';

process.env.JWT_SECRET = 'mcp-draft-view-routes-test-secret';   // secret-scan: allow — a made-up test value
process.env.JWT_VERSION = '1';

const mockSend = { listIdentities: jest.fn(), loadParent: jest.fn() };
const mockMbx = { getAccess: jest.fn() };
const mockPhone = { loadLine: jest.fn(), contactsFor: jest.fn() };
jest.mock('../services/mailbox/mailboxSendService', () => ({ ...jest.requireActual('../services/mailbox/mailboxSendService'), listIdentities: (...a) => mockSend.listIdentities(...a), loadParent: (...a) => mockSend.loadParent(...a) }));
jest.mock('../services/mailboxService', () => ({ ...jest.requireActual('../services/mailboxService'), getAccess: (...a) => mockMbx.getAccess(...a) }));
jest.mock('../services/phoneCommsService', () => ({ ...jest.requireActual('../services/phoneCommsService'), loadLine: (...a) => mockPhone.loadLine(...a), contactsFor: (...a) => mockPhone.contactsFor(...a) }));

const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');

const router = require('../routes/api.mcpDrafts');
const S = require('../services/mcpDrafts');

const NOT_FOUND = { status: 404, body: { status: 'error', message: 'Draft not found' } };
const BODY = 'Dear client,\nyour hearing is on Monday.\n\n<b>not markup</b>';
const READ_SQL = 'SELECT id, grant_id, user_id, channel, from_id, recipients, subject, body, in_reply_to_message_fk, created_at, send_started_at, send_starts, sent_at, discarded_at FROM mcp_drafts WHERE id = ? AND user_id = ? LIMIT 1';
const ENDS_SQL = 'SELECT id, send_started_at, send_starts, sent_at, discarded_at FROM mcp_drafts WHERE id = ? AND user_id = ? LIMIT 1';
// The mark, as the route is expected to send it. The stub knows the statement by how it BEGINS and runs it as written
// here; the tests compare what the route really sent (db.seen) with this text.
const SENDING_SQL = 'UPDATE mcp_drafts SET send_started_at = COALESCE(send_started_at, UTC_TIMESTAMP()), send_starts = LAST_INSERT_ID(send_starts + 1) WHERE id = ? AND user_id = ? AND sent_at IS NULL AND discarded_at IS NULL AND send_starts < 200';
const isMark = (s) => /^UPDATE mcp_drafts SET send_started_at = /.test(s);
const DISCARD_SQL = 'UPDATE mcp_drafts SET discarded_at = UTC_TIMESTAMP() WHERE id = ? AND user_id = ? AND sent_at IS NULL AND discarded_at IS NULL';
const SENT_SQL = 'UPDATE mcp_drafts SET sent_at = UTC_TIMESTAMP(), provider_message_id = ? WHERE id = ? AND user_id = ? AND sent_at IS NULL AND discarded_at IS NULL';
const NOW = new Date('2026-12-30T10:00:00Z');
const STARTED = new Date('2026-12-30T09:58:00Z');   // what the scripted UTC_TIMESTAMP() of the /sending mark stores

// A pool that holds drafts, one setting, the filing apps' names and the contacts' addresses.
// `column: false` is a schema where scripts/mcpDraftsD2Migrate.js has not run: mcp_drafts has no send_started_at and no send_starts.
function makeDb({ setting = '1', table = true, column = true, drafts } = {}) {
  const rows = drafts || [
    { id: 5, grant_id: 11, user_id: 6, channel: 'email', from_id: 3, recipients: { to: ['client@example.test', 'stranger@example.test'], cc: ['partner@example.test'] }, subject: 'Your hearing', body: BODY, in_reply_to_message_fk: null, created_at: new Date('2026-12-29T15:04:05Z'), send_started_at: null, sent_at: null, discarded_at: null, provider_message_id: null },
    { id: 6, grant_id: 12, user_id: 9, channel: 'email', from_id: 3, recipients: { to: ['x@example.test'], cc: [] }, subject: 'Not yours', body: 'b', in_reply_to_message_fk: null, created_at: new Date('2026-12-29T16:00:00Z'), send_started_at: null, sent_at: null, discarded_at: null, provider_message_id: null },
    // the column as text, as a driver without JSON parsing would hand it back
    { id: 7, grant_id: 11, user_id: 6, channel: 'sms', from_id: 2, recipients: '{"to": "2485550123"}', subject: null, body: 'Your hearing is on Monday.', in_reply_to_message_fk: null, created_at: new Date('2026-12-29T17:00:00Z'), send_started_at: null, sent_at: null, discarded_at: null, provider_message_id: null },
    { id: 8, grant_id: 11, user_id: 6, channel: 'email', from_id: 3, recipients: { to: ['client@example.test'], cc: [] }, subject: 'Re: Your question', body: 'Yes.', in_reply_to_message_fk: 900, created_at: new Date('2026-12-29T18:00:00Z'), send_started_at: null, sent_at: null, discarded_at: null, provider_message_id: null },
  ];
  for (const x of rows) if (x.send_starts === undefined) x.send_starts = 0;
  const seen = [];
  const missing = () => Object.assign(new Error("Table 'x.mcp_drafts' doesn't exist"), { code: 'ER_NO_SUCH_TABLE', sqlMessage: "Table 'x.mcp_drafts' doesn't exist" });
  const numbers = (...p) => { if (!p.every((v) => typeof v === 'number')) throw new Error('a non-number reached an id comparison: ' + JSON.stringify(p)); };
  return {
    rows, seen,
    query: async (sql, params = []) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      if (/INSERT INTO jwt_api_audit_log/.test(s)) return [{ affectedRows: 1 }];
      seen.push([s, params]);
      if (s === 'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1') {
        if (params[0] !== 'mcp_drafts_enabled') throw new Error('unexpected setting ' + params[0]);
        return [setting === null ? [] : [{ value: setting }]];   // null = no row
      }
      if (/mcp_drafts/.test(s) && !table) throw missing();
      // as MySQL answers a statement that names a column the table lacks
      if (/mcp_drafts/.test(s) && /send_started_at/.test(s) && !column) throw Object.assign(new Error("Unknown column 'send_started_at' in 'field list'"), { code: 'ER_BAD_FIELD_ERROR', errno: 1054, sqlMessage: "Unknown column 'send_started_at' in 'field list'" });
      if (s === READ_SQL) { numbers(...params); const r = rows.find((x) => x.id === params[0] && x.user_id === params[1]); return [r ? [{ ...r }] : []]; }
      if (s === ENDS_SQL) { numbers(...params); const r = rows.find((x) => x.id === params[0] && x.user_id === params[1]); return [r ? [{ id: r.id, send_started_at: r.send_started_at, send_starts: r.send_starts, sent_at: r.sent_at, discarded_at: r.discarded_at }] : []]; }
      if (isMark(s)) {
        numbers(...params);
        const r = rows.find((x) => x.id === params[0] && x.user_id === params[1] && x.sent_at == null && x.discarded_at == null && x.send_starts < 200);
        if (!r) return [{ affectedRows: 0, insertId: 0 }];
        if (r.send_started_at == null) r.send_started_at = STARTED;
        r.send_starts += 1;
        return [{ affectedRows: 1, insertId: r.send_starts }];   // LAST_INSERT_ID(expr): the statement's own result carries the new count
      }
      if (s === DISCARD_SQL) {
        numbers(...params);
        const r = rows.find((x) => x.id === params[0] && x.user_id === params[1] && x.sent_at == null && x.discarded_at == null);
        if (r) r.discarded_at = NOW;
        return [{ affectedRows: r ? 1 : 0 }];
      }
      if (s === SENT_SQL) {
        numbers(params[1], params[2]);
        if (params[0] !== null && typeof params[0] !== 'string') throw new Error('a reference that is not text reached the statement: ' + JSON.stringify(params[0]));
        const r = rows.find((x) => x.id === params[1] && x.user_id === params[2] && x.sent_at == null && x.discarded_at == null);
        if (r) { r.sent_at = NOW; r.provider_message_id = params[0]; }
        return [{ affectedRows: r ? 1 : 0 }];
      }
      if (s === 'SELECT c.client_name FROM mcp_grants g JOIN mcp_clients c ON c.id = g.mcp_client_id WHERE g.id = ? LIMIT 1') { numbers(params[0]); return [params[0] === 11 ? [{ client_name: 'Example AI' }] : []]; }
      if (s === 'SELECT ce.email, c.contact_id, c.contact_name FROM contact_emails ce JOIN contacts c ON c.contact_id = ce.contact_id WHERE ce.email IN (?) AND ce.end_date IS NULL ORDER BY c.contact_id') {
        if (!Array.isArray(params[0]) || !params[0].every((v) => typeof v === 'string')) throw new Error('the address list is not a list of texts: ' + JSON.stringify(params[0]));
        const held = [['client@example.test', 41, 'Jane Client'], ['client@example.test', 42, 'John Client'], ['partner@example.test', 43, '']];
        return [held.filter((h) => params[0].includes(h[0])).map(([email, contact_id, contact_name]) => ({ email: email.toUpperCase(), contact_id, contact_name }))];
      }
      if (s === 'SELECT address, display_name FROM mailboxes WHERE id = ? LIMIT 1') { numbers(params[0]); return [params[0] === 3 ? [{ address: 'office@example.test', display_name: 'Office' }] : []]; }
      throw new Error('unscripted query: ' + s);
    },
  };
}

function token({ sub = 6, username = 'dana', roles = ['staff'], extra = {} } = {}) {
  return jwt.sign({ sub, username, user_type: 1, user_auth: 'authorized', roles, aud: 'staff', ver: 1, ...extra }, process.env.JWT_SECRET, { expiresIn: '1h' });
}

// → { status, body (parsed), text (the bytes as sent) }
async function call(db, method, url, body, tok = token()) {
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(router);
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  try {
    const payload = body === undefined ? null : JSON.stringify(body);
    return await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: url, timeout: 8000,
        headers: { ...(payload === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }), ...(tok ? { Authorization: 'Bearer ' + tok } : {}) } }, (res) => {
        let data = '';
        res.on('data', (c) => { data += c; });
        res.on('end', () => { let b = null; try { b = data ? JSON.parse(data) : null; } catch (_) { b = data; } resolve({ status: res.statusCode, body: b, text: data }); });
      });
      req.on('timeout', () => req.destroy(new Error('no answer in 8 s')));
      req.on('error', reject);
      req.end(payload === null ? undefined : payload);
    });
  } finally {
    await new Promise((r) => server.close(r));
  }
}
const get = (db, id, tok) => call(db, 'GET', '/api/mcp-drafts/' + id, undefined, tok);
const who = (db, id, body, tok) => call(db, 'POST', '/api/mcp-drafts/' + id + '/who', body, tok);
const sending = (db, id, body = {}, tok) => call(db, 'POST', '/api/mcp-drafts/' + id + '/sending', body, tok);
const discard = (db, id, tok) => call(db, 'POST', '/api/mcp-drafts/' + id + '/discard', {}, tok);
const sent = (db, id, body = {}, tok) => call(db, 'POST', '/api/mcp-drafts/' + id + '/sent', body, tok);
const brief = ({ status, body }) => ({ status, body });
const touched = (db) => db.seen.filter(([s]) => /mcp_drafts|contact_|mailboxes|mcp_grants/.test(s));

const IDENT = { id: 3, address: 'office@example.test', display_name: 'Office', color: null, active: true, send_only: false, sendable: true, reason: null, reason_text: null, signature: true };
const FULL = { can_read: true, can_send: true, can_manage: false, su: false };
const NONE = { can_read: false, can_send: false, can_manage: false, su: false };
const LINE = { id: 2, phone_number: '2485550100', display_name: 'Front desk', provider: 'ringcentral', active: true, mms_capable: true };

let errSpy;
beforeEach(() => {
  errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
  for (const m of [mockSend, mockMbx, mockPhone]) for (const f of Object.values(m)) f.mockReset();
  mockSend.listIdentities.mockResolvedValue({ identities: [{ ...IDENT, id: 1, address: 'other@example.test' }, IDENT] });
  mockSend.loadParent.mockResolvedValue({ id: 900, from_addr: 'Jane Client <client@example.test>', subject: 'Your question', date: new Date('2026-12-28T09:30:00Z') });
  mockMbx.getAccess.mockResolvedValue(FULL);
  mockPhone.loadLine.mockResolvedValue(LINE);
  mockPhone.contactsFor.mockResolvedValue(new Map([['2485550123', { contact_id: 41, name: 'Jane Client' }]]));
});
afterEach(() => { errSpy.mockRestore(); });

describe('GET /api/mcp-drafts/:id', () => {
  test('the owner gets an email draft: what it is from, whether they can still send, whose each address is, the text as filed', async () => {
    const db = makeDb();
    const r = await get(db, 5);
    expect(brief(r)).toEqual({ status: 200, body: { status: 'success', draft: {
      id: 5, channel: 'email', state: 'waiting', created_at: '2026-12-29T15:04:05.000Z', sent_at: null, discarded_at: null, send_started_at: null, send_starts: 0,
      client_name: 'Example AI',
      from: { id: 3, address: 'office@example.test', name: 'Office', can_send: true, why: null, why_text: null, signature: true },
      recipients: { to: ['client@example.test', 'stranger@example.test'], cc: ['partner@example.test'] },
      who: [
        { value: 'client@example.test', contacts: [{ contact_id: 41, name: 'Jane Client' }, { contact_id: 42, name: 'John Client' }] },
        { value: 'stranger@example.test', contacts: null },
        { value: 'partner@example.test', contacts: [{ contact_id: 43, name: null }] },
      ],
      subject: 'Your hearing', body: BODY, in_reply_to_message_fk: null, reply: null,
      limits: { recipients_max: 5, subject_max: 500, body_max: 200000 },
    } } });
    // asked with the PERSON's own id, as a number, and of the mailbox the row names
    expect(mockSend.listIdentities.mock.calls).toEqual([[db, 6]]);
    expect(mockMbx.getAccess).not.toHaveBeenCalled();
  });

  test('a token that carries the id as text is the same person', async () => {
    expect((await get(makeDb(), 5, token({ sub: '6' }))).status).toBe(200);
  });

  test('a reply: the message it answers, by the send route\'s own test of whether this person can read it', async () => {
    const db = makeDb();
    const r = await get(db, 8);
    expect([r.status, r.body.draft.in_reply_to_message_fk, r.body.draft.reply]).toEqual([200, 900, { from: 'Jane Client <client@example.test>', subject: 'Your question', date: '2026-12-28T09:30:00.000Z' }]);
    expect(mockSend.loadParent.mock.calls).toEqual([[db, 6, 900, 'in_reply_to_message_fk']]);
    // a message they can no longer read, and one that is gone: one answer, and nothing of the message
    mockSend.loadParent.mockRejectedValue(Object.assign(new Error('Message not found'), { status: 404 }));
    expect((await get(makeDb(), 8)).body.draft.reply).toEqual({ unavailable: true });
    // a fault is not "unavailable"
    mockSend.loadParent.mockRejectedValue(new Error('down'));
    expect(brief(await get(makeDb(), 8))).toEqual({ status: 500, body: { status: 'error', message: 'The draft could not be read' } });
  });

  test('a text: the line, its one number and whose it is', async () => {
    const db = makeDb();
    const r = await get(db, 7);
    expect(brief(r)).toEqual({ status: 200, body: { status: 'success', draft: {
      id: 7, channel: 'sms', state: 'waiting', created_at: '2026-12-29T17:00:00.000Z', sent_at: null, discarded_at: null, send_started_at: null, send_starts: 0, client_name: 'Example AI',
      from: { id: 2, address: '2485550100', name: 'Front desk', can_send: true, why: null, why_text: null },
      recipients: { to: '2485550123' }, who: [{ value: '2485550123', contacts: [{ contact_id: 41, name: 'Jane Client' }] }],
      subject: null, body: 'Your hearing is on Monday.', in_reply_to_message_fk: null, reply: null,
      limits: { recipients_max: 1, subject_max: 500, body_max: 1000 },
    } } });
    expect(mockMbx.getAccess.mock.calls).toEqual([[db, 6, 'phone_line', 2]]);
    expect(mockPhone.contactsFor.mock.calls).toEqual([[db, ['2485550123']]]);
    expect(mockSend.listIdentities).not.toHaveBeenCalled();
  });

  test('can the person STILL send from it: each way they cannot, and no address when they have no access at all', async () => {
    // the mailbox is theirs to send from but cannot send (switched off): the service's own sentence
    mockSend.listIdentities.mockResolvedValue({ identities: [{ ...IDENT, active: false, sendable: false, reason: 'inactive', reason_text: 'This mailbox is switched off.', signature: false }] });
    expect((await get(makeDb(), 5)).body.draft.from).toEqual({ id: 3, address: 'office@example.test', name: 'Office', can_send: false, why: 'cannot_send', why_text: 'This mailbox is switched off.', signature: false });
    // not among what they may send from, but readable: named, read-only
    mockSend.listIdentities.mockResolvedValue({ identities: [] });
    mockMbx.getAccess.mockResolvedValue({ ...NONE, can_read: true });
    let db = makeDb();
    expect((await get(db, 5)).body.draft.from).toEqual({ id: 3, address: 'office@example.test', name: 'Office', can_send: false, why: 'read_only', why_text: null, signature: false });
    expect(mockMbx.getAccess.mock.calls[0]).toEqual([db, 6, 'mailbox', 3]);
    // no access at all, or no such mailbox: ONE answer, and it names nothing
    mockMbx.getAccess.mockResolvedValue(NONE);
    db = makeDb();
    const gone = (await get(db, 5)).body.draft.from;
    expect(gone).toEqual({ id: 3, address: null, name: null, can_send: false, why: 'no_access', why_text: null });
    expect(db.seen.some(([s]) => /FROM mailboxes/.test(s))).toBe(false);
    mockMbx.getAccess.mockResolvedValue({ ...NONE, can_read: true });
    db = makeDb(); db.rows[0].from_id = 404;
    expect((await get(db, 5)).body.draft.from).toEqual({ ...gone, id: 404 });
    // a phone line: none, read only, switched off
    mockMbx.getAccess.mockResolvedValue(NONE);
    expect((await get(makeDb(), 7)).body.draft.from).toEqual({ id: 2, address: null, name: null, can_send: false, why: 'no_access', why_text: null });
    expect(mockPhone.loadLine).not.toHaveBeenCalled();
    mockMbx.getAccess.mockResolvedValue({ ...NONE, can_read: true });
    expect((await get(makeDb(), 7)).body.draft.from).toEqual({ id: 2, address: '2485550100', name: 'Front desk', can_send: false, why: 'read_only', why_text: null });
    mockMbx.getAccess.mockResolvedValue(FULL);
    mockPhone.loadLine.mockResolvedValue({ ...LINE, active: false });
    expect((await get(makeDb(), 7)).body.draft.from).toEqual({ id: 2, address: '2485550100', name: 'Front desk', can_send: false, why: 'cannot_send', why_text: router.LINE_INACTIVE });
    mockPhone.loadLine.mockResolvedValue(null);
    expect((await get(makeDb(), 7)).body.draft.from.why).toBe('no_access');
  });

  test('a sent draft and a discarded one are still the owner\'s to read, with their end', async () => {
    const db = makeDb();
    db.rows[0].sent_at = new Date('2026-12-30T09:00:00Z');
    db.rows[2].discarded_at = new Date('2026-12-30T09:30:00Z');
    expect([(await get(db, 5)).body.draft.state, (await get(db, 5)).body.draft.sent_at]).toEqual(['sent', '2026-12-30T09:00:00.000Z']);
    expect([(await get(db, 7)).body.draft.state, (await get(db, 7)).body.draft.discarded_at]).toEqual(['discarded', '2026-12-30T09:30:00.000Z']);
  });

  test('a stored row that is not in the shape of its channel is a 500, never half an answer', async () => {
    for (const bad of ['{"to": "x@example.test"}', { to: [], cc: [] }, { to: [5], cc: [] }, 'not json', null]) {
      const db = makeDb(); db.rows[0].recipients = bad;
      expect([JSON.stringify(bad), (await get(db, 5)).status]).toEqual([JSON.stringify(bad), 500]);
    }
  });
});

describe('the one 404: the same status and the same bytes, whatever the cause', () => {
  const ROUTES = [['GET', '', undefined], ['POST', '/who', { values: ['client@example.test'] }], ['POST', '/sending', {}], ['POST', '/discard', {}], ['POST', '/sent', {}]];
  const BYTES = JSON.stringify(NOT_FOUND.body);

  test.each([
    ['no such draft', '999', {}],
    ['another person\'s draft', '6', {}],
    ['the owner\'s id from another person\'s sign-in', '5', { tok: () => token({ sub: 9 }) }],
    ['the setting is 0', '5', { db: { setting: '0' } }],
    ['the setting has no row', '5', { db: { setting: null } }],
    ['the setting is another word', '5', { db: { setting: 'true' } }],
    ['the setting is 1 with a space', '5', { db: { setting: ' 1' } }],
    ['the table is not there', '5', { db: { table: false } }],
    ['an id of zero', '0', {}],
    ['a negative id', '-5', {}],
    ['an id with a leading zero', '05', {}],
    ['an id with a letter', '5x', {}],
    ['an id in another notation', '5e0', {}],
    ['an id with a decimal point', '5.0', {}],
    ['an id of seventeen digits', '12345678901234567', {}],
    ['an id that is a word', 'abc', {}],
    ['an id with a space', '5%20', {}],
  ])('%s', async (_n, id, o) => {
    for (const [method, tail, body] of ROUTES) {
      const db = makeDb(o.db);
      const r = await call(db, method, '/api/mcp-drafts/' + id + tail, body, o.tok ? o.tok() : undefined);
      expect([method + tail, r.status, r.text]).toEqual([method + tail, 404, BYTES]);
      // nothing was changed, and nothing about a mailbox, a line or a contact was asked
      expect(db.rows.map((x) => [x.send_started_at, x.sent_at, x.discarded_at])).toEqual([[null, null, null], [null, null, null], [null, null, null], [null, null, null]]);
      expect(db.seen.some(([s]) => /^UPDATE|contact_|mailboxes|mcp_clients/.test(s))).toBe(false);
      expect(mockSend.listIdentities).not.toHaveBeenCalled();
      expect(mockPhone.contactsFor).not.toHaveBeenCalled();
    }
  });

  test('an id that is not well formed reaches no statement at all — not even the setting', async () => {
    for (const id of ['0', '-5', '05', '5x', 'abc', '12345678901234567']) {
      for (const [method, tail, body] of ROUTES) {
        const db = makeDb();
        await call(db, method, '/api/mcp-drafts/' + id + tail, body);
        expect([id, method + tail, db.seen]).toEqual([id, method + tail, []]);
      }
    }
  });

  // What the staff gate hands each handler (lib/auth.requireAuth.js): asked of the handler itself.
  const handlerOf = (method, path) => {
    const layer = router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method]);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  };
  const HANDLERS = [['get', '/api/mcp-drafts/:id', {}], ['post', '/api/mcp-drafts/:id/who', { values: ['client@example.test'] }], ['post', '/api/mcp-drafts/:id/sending', {}], ['post', '/api/mcp-drafts/:id/discard', {}], ['post', '/api/mcp-drafts/:id/sent', {}]];
  const ask = async (method, path, body, auth) => {
    const db = makeDb();
    const out = { status: 200, body: null, headers: {} };
    const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; return this; }, set(k, v) { out.headers[k] = v; return this; } };
    await handlerOf(method, path)({ params: { id: '5' }, body, auth: { userId: 6, username: 'dana', user_type: 1, ...auth }, db, headers: {}, socket: {}, originalUrl: path, method: method.toUpperCase() }, res);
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
    ['a user id that is a list', { userId: [6] }],
    ['a user id that is not a whole number (text)', { userId: '6 OR 1=1' }],
    ['a user id of zero', { userId: 0 }],
    ['no user id', { userId: undefined }],
  ])('%s: the one 404 on all five, and nothing is read or changed', async (_n, auth) => {
    for (const [m, p, b] of HANDLERS) {
      const { out, db } = await ask(m, p, b, auth);
      expect([p, out.status, JSON.stringify(out.body)]).toEqual([p, 404, BYTES]);
      expect(db.seen).toEqual([]);
      expect([db.rows[0].send_started_at, db.rows[0].sent_at, db.rows[0].discarded_at]).toEqual([null, null, null]);
    }
  });
  test('no sign-in at all is the staff gate\'s own 401, before any handler', async () => {
    const db = makeDb();
    for (const [method, tail, body] of ROUTES) expect((await call(db, method, '/api/mcp-drafts/5' + tail, body, null)).status).toBe(401);
    expect(db.seen).toEqual([]);
  });
  test('every answer of these routes says no-store', async () => {
    for (const [m, p, b] of HANDLERS) expect((await ask(m, p, b, {})).out.headers['Cache-Control']).toBe('no-store');
    for (const [m, p, b] of HANDLERS) expect((await ask(m, p, b, { viewAs: true })).out.headers['Cache-Control']).toBe('no-store');
  });
});

describe('POST /api/mcp-drafts/:id/who', () => {
  test('whose each typed address is: the same exact lookup, in lower case, in the order asked', async () => {
    const db = makeDb();
    const r = await who(db, 5, { values: ['  Client@Example.TEST ', 'new@example.test', 'not an address'] });
    expect(brief(r)).toEqual({ status: 200, body: { status: 'success', who: [
      { value: '  Client@Example.TEST ', contacts: [{ contact_id: 41, name: 'Jane Client' }, { contact_id: 42, name: 'John Client' }] },
      { value: 'new@example.test', contacts: null },
      { value: 'not an address', contacts: null },
    ] } });
    const [, params] = db.seen.find(([s]) => /contact_emails/.test(s));
    expect(params).toEqual([['client@example.test', 'new@example.test', 'not an address']]);
  });

  test('for a text draft the value is read as the phone route reads a number; what is no number belongs to nobody and is not looked up', async () => {
    const db = makeDb();
    const r = await who(db, 7, { values: ['(248) 555-0123', '+1 248 555 0199', 'client@example.test', '12'] });
    expect(r.body.who).toEqual([
      { value: '(248) 555-0123', contacts: [{ contact_id: 41, name: 'Jane Client' }] },
      { value: '+1 248 555 0199', contacts: null },
      { value: 'client@example.test', contacts: null },
      { value: '12', contacts: null },
    ]);
    expect(mockPhone.contactsFor.mock.calls).toEqual([[db, ['2485550123', '2485550199']]]);
    expect(db.seen.some(([s]) => /contact_emails/.test(s))).toBe(false);
  });

  test.each([
    ['no body', undefined],
    ['no values', {}],
    ['text, not a list', { values: 'client@example.test' }],
    ['an empty list', { values: [] }],
    ['six values', { values: ['a@example.test', 'b@example.test', 'c@example.test', 'd@example.test', 'e@example.test', 'f@example.test'] }],
    ['a number in the list', { values: ['a@example.test', 0] }],
    ['a list in the list', { values: [['a@example.test']] }],
    ['an object in the list', { values: [{ toString: 'x' }] }],
    ['null in the list', { values: [null] }],
    ['an empty text', { values: [''] }],
    ['a value of 255 characters', { values: ['a'.repeat(255)] }],
    ['the body is a list', [{ values: ['a@example.test'] }]],
  ])('%s: 400, and no lookup is made', async (_n, body) => {
    const db = makeDb();
    const r = await who(db, 5, body);
    expect(brief(r)).toEqual({ status: 400, body: { status: 'error', message: 'values must be a list of 1 to 5 texts of at most 254 characters' } });
    expect(db.seen.some(([s]) => /contact_/.test(s))).toBe(false);
    expect(mockPhone.contactsFor).not.toHaveBeenCalled();
  });
});

describe('POST /api/mcp-drafts/:id/sending — the mark made before a send; it sends nothing', () => {
  test('the time is set once and kept; every call raises the count by one and is answered ITS OWN count, from the statement\'s own result', async () => {
    const db = makeDb();
    const first = await sending(db, 5);
    expect(brief(first)).toEqual({ status: 200, body: { status: 'success', id: 5, state: 'waiting', send_started_at: '2026-12-30T09:58:00.000Z', send_starts: 1 } });
    db.rows[0].send_started_at = new Date('2026-12-30T09:58:00Z');
    const again = await sending(db, 5);
    expect(brief(again)).toEqual({ status: 200, body: { status: 'success', id: 5, state: 'waiting', send_started_at: '2026-12-30T09:58:00.000Z', send_starts: 2 } });
    // what the route SENT: one statement per call, the text and the two ids — the time kept, the count raised and
    // handed back by the same statement, only while the draft waits and below the limit
    expect(db.seen.filter(([s]) => /^UPDATE/.test(s))).toEqual([[SENDING_SQL, [5, 6]], [SENDING_SQL, [5, 6]]]);
    // GET shows both; the draft still waits, and nothing else on the row moved
    const d = (await get(db, 5)).body.draft;
    expect([d.state, d.send_started_at, d.send_starts, d.sent_at, d.discarded_at]).toEqual(['waiting', '2026-12-30T09:58:00.000Z', 2, null, null]);
    expect(db.rows.map((x) => [x.send_started_at !== null, x.send_starts])).toEqual([[true, 2], [false, 0], [false, 0], [false, 0]]);
  });

  test('the count answered is the statement\'s own (insertId), not a later read of the row: another start landing in between does not change it', async () => {
    const db = makeDb();
    const real = db.query;
    // between the UPDATE and the read of the ends, another call's start is written
    db.query = async (sql, params) => {
      const out = await real(sql, params);
      if (isMark(String(sql).replace(/\s+/g, ' ').trim())) db.rows[0].send_starts += 1;
      return out;
    };
    expect((await sending(db, 5)).body).toEqual({ status: 'success', id: 5, state: 'waiting', send_started_at: '2026-12-30T09:58:00.000Z', send_starts: 1 });
    expect(db.rows[0].send_starts).toBe(2);
  });

  test('a start that was written but whose count the statement did not answer is a 500, never a success', async () => {
    for (const insertId of [0, undefined, 201, 1.5, '1x']) {
      const db = makeDb();
      const real = db.query;
      db.query = async (sql, params) => { const out = await real(sql, params); return isMark(String(sql).replace(/\s+/g, ' ').trim()) ? [{ affectedRows: 1, insertId }] : out; };
      expect([String(insertId), brief(await sending(db, 5))]).toEqual([String(insertId), { status: 500, body: { status: 'error', message: 'The draft could not be marked' } }]);
    }
  });

  test('the limit: at 200 starts the statement writes nothing and the route says so with its own sentence; the count stays 200', async () => {
    const db = makeDb();
    db.rows[0].send_starts = 199; db.rows[0].send_started_at = new Date('2026-12-30T09:00:00Z');
    expect((await sending(db, 5)).body.send_starts).toBe(200);
    const r = await sending(db, 5);
    expect(brief(r)).toEqual({ status: 409, body: { status: 'error', code: 'draft_start_limit', send_started_at: '2026-12-30T09:00:00.000Z', send_starts: 200,
      message: 'A send was started from this draft 200 times. It cannot be sent from here any more. Discard it and ask your AI app again.' } });
    expect(db.rows[0].send_starts).toBe(200);
    expect(require('../services/mcpDrafts').SEND_STARTS_MAX).toBe(200);
    // it can still be discarded
    expect((await discard(db, 5)).status).toBe(200);
  });

  test('a sent draft and a discarded one take no mark: 409 as the other routes, the row as it was', async () => {
    const a = makeDb();
    a.rows[0].sent_at = new Date('2026-12-30T09:00:00Z');
    expect(brief(await sending(a, 5))).toEqual({ status: 409, body: { status: 'error', code: 'draft_sent', message: 'This draft was already sent. It cannot be sent again.', sent_at: '2026-12-30T09:00:00.000Z' } });
    const b = makeDb();
    b.rows[0].discarded_at = new Date('2026-12-30T09:30:00Z');
    expect(brief(await sending(b, 5))).toEqual({ status: 409, body: { status: 'error', code: 'draft_discarded', message: 'This draft was discarded. It cannot be sent.', discarded_at: '2026-12-30T09:30:00.000Z', send_starts: 0 } });
    expect([a.rows[0].send_started_at, a.rows[0].send_starts, b.rows[0].send_started_at, b.rows[0].send_starts]).toEqual([null, 0, null, 0]);
  });

  test('a body is not read: whatever it holds, the time and the count are the server\'s and the draft is the one the address and the sign-in name', async () => {
    const db = makeDb();
    const r = await sending(db, 5, { id: 6, user_id: 9, send_started_at: '2020-01-01T00:00:00Z', send_starts: 77 });
    expect(r.body).toEqual({ status: 'success', id: 5, state: 'waiting', send_started_at: '2026-12-30T09:58:00.000Z', send_starts: 1 });
    expect(db.rows.map((x) => x.send_starts)).toEqual([1, 0, 0, 0]);
  });

  test('a draft that is gone by the time the mark is written: the one 404, not an error', async () => {
    const db = makeDb();
    const real = db.query;
    db.query = async (sql, params) => {
      if (!isMark(String(sql).replace(/\s+/g, ' ').trim())) return real(sql, params);
      db.rows.splice(0, 1);
      return [{ affectedRows: 0, insertId: 0 }];
    };
    expect(brief(await sending(db, 5))).toEqual(NOT_FOUND);
  });

  test('a waiting draft below the limit that the statement did not write is a 500, never a success the view would send on', async () => {
    const db = makeDb();
    const real = db.query;
    db.query = async (sql, params) => (isMark(String(sql).replace(/\s+/g, ' ').trim()) ? [{ affectedRows: 0, insertId: 0 }] : real(sql, params));
    expect(brief(await sending(db, 5))).toEqual({ status: 500, body: { status: 'error', message: 'The draft could not be marked' } });
  });
});

// scripts/mcpDraftsD2Migrate.js adds mcp_drafts.send_started_at and send_starts, and it runs BEFORE this code is deployed. If the
// code ever meets a schema without the column, it must fail CLOSED: no draft shown, no mark, so no Send.
describe('a schema where the migration has not run (no send_started_at, no send_starts), with the setting on: every route is a clean 500, and nothing is written', () => {
  test.each([
    ['GET', '', undefined, 'The draft could not be read'],
    ['POST', '/who', { values: ['client@example.test'] }, 'The recipients could not be checked'],
    ['POST', '/sending', {}, 'The draft could not be marked'],
    ['POST', '/discard', {}, 'The draft could not be discarded'],
    ['POST', '/sent', {}, 'The send could not be recorded'],
  ])('%s /api/mcp-drafts/5%s', async (method, tail, body, message) => {
    const db = makeDb({ column: false });
    const r = await call(db, method, '/api/mcp-drafts/5' + tail, body);
    expect(brief(r)).toEqual({ status: 500, body: { status: 'error', message } });
    // the answer carries no part of the draft and no word of the engine's
    expect(r.text).not.toMatch(/send_started_at|Unknown column|hearing|example\.test/);
    expect(db.seen.some(([s]) => /^UPDATE/.test(s))).toBe(false);
    expect(db.rows.map((x) => [x.sent_at, x.discarded_at])).toEqual([[null, null], [null, null], [null, null], [null, null]]);
    expect(mockSend.listIdentities).not.toHaveBeenCalled();
  });
  test('with the setting off the same schema answers the one 404, before any statement on the table', async () => {
    const db = makeDb({ column: false, setting: '0' });
    for (const [method, tail, body] of [['GET', '', undefined], ['POST', '/who', { values: ['client@example.test'] }], ['POST', '/sending', {}], ['POST', '/discard', {}], ['POST', '/sent', {}]]) {
      expect(brief(await call(db, method, '/api/mcp-drafts/5' + tail, body))).toEqual(NOT_FOUND);
    }
    expect(db.seen.some(([s]) => /mcp_drafts\b/.test(s) && !/app_settings/.test(s))).toBe(false);
  });
  test('the missing COLUMN is not taken for the missing TABLE (which is the one 404): only that error is', () => {
    const S = require('../services/mcpDrafts');
    expect(S.tableMissing(Object.assign(new Error("Unknown column 'send_started_at' in 'field list'"), { code: 'ER_BAD_FIELD_ERROR' }))).toBe(false);
    expect(S.tableMissing(Object.assign(new Error("Table 'x.mcp_drafts' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' }))).toBe(true);
  });
  test('every statement that reads the person\'s own draft names the column, so none works without it', () => {
    const S = require('../services/mcpDrafts');
    expect(READ_SQL).toContain(' send_started_at, send_starts,');
    expect(ENDS_SQL).toContain(' send_started_at, send_starts,');
    expect(S.MARK_SQL).toBe(SENDING_SQL);
    const code = require('fs').readFileSync(require('path').join(__dirname, '..', 'services', 'mcpDrafts.js'), 'utf8');
    expect(code).toContain("const OWN_COLUMNS = 'id, grant_id, user_id, channel, from_id, recipients, subject, body, in_reply_to_message_fk, created_at, send_started_at, send_starts, sent_at, discarded_at';");
    expect(typeof S.markSendingOwned).toBe('function');
  });
});

describe('POST /api/mcp-drafts/:id/discard', () => {
  test('the owner discards it once: the first time is kept, a second call answers the same, and no row is deleted', async () => {
    const db = makeDb();
    const first = await discard(db, 5);
    expect(brief(first)).toEqual({ status: 200, body: { status: 'success', id: 5, state: 'discarded', discarded_at: '2026-12-30T10:00:00.000Z', send_starts: 0 } });
    expect(brief(await discard(db, 5))).toEqual(brief(first));
    expect(db.seen.filter(([s]) => /^UPDATE/.test(s)).map(([s, p]) => [s, p])).toEqual([[DISCARD_SQL, [5, 6]], [DISCARD_SQL, [5, 6]]]);
    expect(db.seen.some(([s]) => /^DELETE/.test(s))).toBe(false);
    expect(db.rows).toHaveLength(4);
    expect((await get(db, 5)).body.draft.state).toBe('discarded');
  });

  test('a draft that was sent is not discarded: 409, the row as it was', async () => {
    const db = makeDb();
    db.rows[0].sent_at = new Date('2026-12-30T09:00:00Z');
    expect(brief(await discard(db, 5))).toEqual({ status: 409, body: { status: 'error', code: 'draft_sent', message: 'This draft was already sent. It cannot be discarded.', sent_at: '2026-12-30T09:00:00.000Z' } });
    expect(db.rows[0].discarded_at).toBeNull();
  });

  test('a body is not read: whatever it holds, the draft named by the address and the sign-in is the one discarded', async () => {
    const db = makeDb();
    await call(db, 'POST', '/api/mcp-drafts/5/discard', { id: 6, user_id: 9, discarded_at: null });
    expect(db.rows.map((x) => x.discarded_at !== null)).toEqual([true, false, false, false]);
  });
});

describe('POST /api/mcp-drafts/:id/sent — a record of the person\'s own send; it sends nothing', () => {
  test('recorded once, with the reference as text; a second call answers the same and changes nothing', async () => {
    const db = makeDb();
    const first = await sent(db, 5, { provider_message_id: '<abc-1@example.test>' });
    expect(brief(first)).toEqual({ status: 200, body: { status: 'success', id: 5, state: 'sent', sent_at: '2026-12-30T10:00:00.000Z' } });
    expect(db.rows[0].provider_message_id).toBe('<abc-1@example.test>');
    expect(brief(await sent(db, 5, { provider_message_id: 'another' }))).toEqual(brief(first));
    expect(db.rows[0].provider_message_id).toBe('<abc-1@example.test>');
    expect((await get(db, 5)).body.draft.state).toBe('sent');
  });

  test('no reference, null and empty text are stored as NULL', async () => {
    for (const body of [{}, { provider_message_id: null }, { provider_message_id: '' }, undefined]) {
      const db = makeDb();
      expect([(await sent(db, 5, body)).status, db.rows[0].sent_at, db.rows[0].provider_message_id]).toEqual([200, NOW, null]);
      expect(db.seen.find(([s]) => s === SENT_SQL)[1]).toEqual([null, 5, 6]);
    }
  });

  test.each([
    ['a list', ['x']], ['a list of one number', [0]], ['a number', 0], ['true', true], ['an object', { id: 'x' }], ['513 characters', 'r'.repeat(513)],
  ])('a reference that is %s is refused before any statement writes: 400, the draft still waiting', async (_n, ref) => {
    const db = makeDb();
    expect(brief(await sent(db, 5, { provider_message_id: ref }))).toEqual({ status: 400, body: { status: 'error', message: 'provider_message_id must be text of at most 512 characters, or left out' } });
    expect(db.seen.some(([s]) => /^UPDATE/.test(s))).toBe(false);
    expect(db.rows[0].sent_at).toBeNull();
  });
  test('512 characters are taken', async () => {
    const db = makeDb();
    expect((await sent(db, 5, { provider_message_id: 'r'.repeat(512) })).status).toBe(200);
  });

  test('a discarded draft takes no send record: 409, the row as it was', async () => {
    const db = makeDb();
    db.rows[0].discarded_at = new Date('2026-12-30T09:00:00Z');
    expect(brief(await sent(db, 5, { provider_message_id: 'x' }))).toEqual({ status: 409, body: { status: 'error', code: 'draft_discarded', message: 'This draft was discarded. The send was not recorded on it.', discarded_at: '2026-12-30T09:00:00.000Z' } });
    expect([db.rows[0].sent_at, db.rows[0].provider_message_id]).toEqual([null, null]);
  });

  test('nothing in this file\'s routes or their service calls a function that sends', () => {
    const fs = require('fs'); const path = require('path');
    for (const f of ['routes/api.mcpDrafts.js', 'services/mcpDrafts.js']) {
      const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
      expect([f, /sendFromMailbox|sendSms|sendMms|sendEmail|sendEmailDirect|\.send\(/.test(src)]).toEqual([f, false]);
    }
  });
});

describe('services/mcpDrafts: a value is a type the function names before any statement', () => {
  const never = { query: async () => { throw new Error('a statement was sent'); } };
  test('an id or a person that is not a whole number above zero is no draft, and reaches no statement', async () => {
    for (const bad of [[5], '5', 0, -1, 5.5, null, undefined, {}, true, NaN, 2 ** 53]) {
      expect(await S.readOwned(never, bad, 6)).toBeNull();
      expect(await S.readOwned(never, 5, bad)).toBeNull();
      expect(await S.discardOwned(never, { id: bad, userId: 6 })).toBeNull();
      expect(await S.discardOwned(never, { id: 5, userId: bad })).toBeNull();
      expect(await S.markSentOwned(never, { id: bad, userId: 6, reference: null })).toBeNull();
      expect(await S.markSentOwned(never, { id: 5, userId: bad, reference: null })).toBeNull();
      expect(await S.clientNameOf(never, bad)).toBeNull();
    }
  });
  test('a reference that is not text throws before the statement', async () => {
    for (const bad of [['x'], 0, {}, true, 'r'.repeat(513)]) await expect(S.markSentOwned(never, { id: 5, userId: 6, reference: bad })).rejects.toThrow('the reference is text of at most 512 characters');
  });
  test('whoseEmails asks only about texts, each once, in lower case; nothing to ask is no statement', async () => {
    expect((await S.whoseEmails(never, [])).size).toBe(0);
    expect((await S.whoseEmails(never, 'client@example.test')).size).toBe(0);
    expect((await S.whoseEmails(never, [[0], 5, null, {}, '', 'a'.repeat(255)])).size).toBe(0);
    const db = makeDb();
    const m = await S.whoseEmails(db, ['Client@example.test', 'client@EXAMPLE.test', ['client@example.test'], 7]);
    expect(db.seen[0][1]).toEqual([['client@example.test']]);
    expect([...m.keys()]).toEqual(['client@example.test']);
  });
  test('recipientsOf: the two shapes and nothing else', () => {
    expect(S.recipientsOf({ channel: 'email', recipients: '{"to": ["a@example.test"], "cc": []}' })).toEqual({ to: ['a@example.test'], cc: [] });
    expect(S.recipientsOf({ channel: 'email', recipients: { to: ['a@example.test'] } })).toEqual({ to: ['a@example.test'], cc: [] });
    expect(S.recipientsOf({ channel: 'sms', recipients: { to: '2485550123' } })).toEqual({ to: '2485550123' });
    for (const bad of [{ channel: 'sms', recipients: { to: ['2485550123'] } }, { channel: 'email', recipients: { to: 'a@example.test', cc: [] } }, { channel: 'email', recipients: { to: ['a@example.test'], cc: [1] } },
      { channel: 'fax', recipients: { to: 'x' } }, { channel: 'email', recipients: [] }, { channel: 'email', recipients: null }, null]) expect(S.recipientsOf(bad)).toBeNull();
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
  const ALL = [['GET', '/api/mcp-drafts/:id'], ['POST', '/api/mcp-drafts/:id/who'], ['POST', '/api/mcp-drafts/:id/sending'], ['POST', '/api/mcp-drafts/:id/discard'], ['POST', '/api/mcp-drafts/:id/sent']];

  test('the router holds exactly these five routes, each behind the staff gate', () => {
    const have = router.stack.filter((l) => l.route).map((l) => Object.keys(l.route.methods)[0].toUpperCase() + ' ' + l.route.path).sort();
    expect(have).toEqual(ALL.map(([m, p]) => m + ' ' + p).sort());
  });
  test.each(ALL)('%s %s: a staff route Casey never reads on her own and never puts on a card', (method, path) => {
    const row = cat.rows.find((r) => r.method === method && r.path === path);
    expect(row).toBeTruthy();
    expect([row.authClass, row.proposable]).toEqual(['staff', false]);
    if (method === 'GET') expect(row.autoGet).toBe(false);
    expect(sensitivity.NEVER_PROPOSABLE.some((re) => re.test(method + ' ' + path.replace(':id', '5')))).toBe(true);
  });
  test('no level of a connection reaches any of them, by api_get or api_write', () => {
    const LEVELS = [[], ['read'], ['write'], ['read', 'write'], ['read', 'send'], ['read', 'write', 'send'], ['read', 'write', 'send', 'dev']];
    for (const levels of LEVELS) {
      for (const [method, path] of ALL) {
        const r = rule.grantMayCall(levels, method, path.replace(':id', '5'), cat);
        expect([levels.join('+'), method, path, r.ok, r.reason]).toEqual([levels.join('+'), method, path, false, 'this route is closed to a connection']);
      }
      for (const m of ['PUT', 'PATCH', 'DELETE', 'HEAD']) expect(rule.grantMayCall(levels, m, '/api/mcp-drafts/5', cat).ok).toBe(false);
    }
    expect(rule.WRITE_ALLOW ? rule.WRITE_ALLOW.some((l) => /mcp-drafts/.test(l)) : false).toBe(false);
  });
  test('a sealed code run may call none of them, in any spelling', () => {
    for (const [method, p] of [['GET', '/api/mcp-drafts/5'], ['POST', '/api/mcp-drafts/5/who'], ['POST', '/api/mcp-drafts/5/sending'], ['POST', '/api/mcp-drafts/5/discard'], ['POST', '/api/mcp-drafts/5/sent'],
      ['GET', '/API/MCP-Drafts/5/'], ['POST', '/api/mcp-drafts/5/s%65nt'], ['GET', '/api/mcp-drafts']]) {
      expect([method, p, runRules.classify(method, p).verdict]).toEqual([method, p, 'never']);
    }
  });
});
