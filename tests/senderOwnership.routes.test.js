// tests/senderOwnership.routes.test.js
//
/**
 * E2b, through the real routes/api.emailCredentials.js, auth chain and
 * services/mailboxService.js: who the sender list tells whose a sender is, and
 * the delete that is refused while a mailbox links to it. What the SQL answers
 * is tests/senderOwnership.mysql.test.js; a mailbox's `sender` and linking one
 * is tests/mailboxS0.test.js. No secret here is real.
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'sender-ownership-routes-test-secret';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'sender-ownership-routes-internal';
delete process.env.SU_STEPUP; // step-up ON (the default)

const express = require('express');
const jwt = require('jsonwebtoken');
const { mintElevationToken, _resetRateLimits } = require('../lib/auth.superuser');

const SS = 1; const RENA = 5; const SU = 6; const DEMOTED = 7;
const LIST = 'SELECT ec.id, ec.email, ec.smtp_host, ec.smtp_port, ec.smtp_user, ec.smtp_secure, ec.provider, ec.from_name, ec.credential_id, ec.owner_user, ec.bulk_ok, ec.events_driver, c.name AS credential_name '
  + 'FROM email_credentials ec LEFT JOIN credentials c ON c.id = ec.credential_id ORDER BY ec.email ASC';
const OWNERS = 'SELECT ec.id, ec.bulk_ok, ec.held_at, ec.held_reason, m.id AS mailbox_id, m.address AS mailbox_address, (m.send_credential_id = ec.id) AS linked, (m.address = ec.email) AS same_address '
  + 'FROM email_credentials ec LEFT JOIN mailboxes m ON m.send_credential_id = ec.id OR m.address = ec.email ORDER BY ec.id, m.id';

let T; let seen; let log;
async function query(raw, p = []) {
  const sql = String(raw).replace(/\s+/g, ' ').trim();
  if (/^INSERT INTO jwt_api_audit_log/.test(sql)) return [{ insertId: 1 }];
  if (/^INSERT INTO admin_audit_log/.test(sql)) { T.audit.push({ status: p[5], details: p[10] }); return [{ insertId: 1 }]; }
  seen.push(sql);
  if (/^SELECT user_auth, roles, user_type FROM users WHERE user = \?/.test(sql)) return [T.users.filter((u) => u.user === Number(p[0]))];
  if (sql === LIST) return [T.senders.map(({ held_at, held_reason, ...s }) => ({ ...s, credential_name: null }))]; // eslint-disable-line no-unused-vars
  if (sql === OWNERS) {
    return [T.senders.flatMap((s) => {
      const head = { id: s.id, bulk_ok: s.bulk_ok, held_at: s.held_at, held_reason: s.held_reason };
      const boxes = T.mailboxes.filter((m) => m.send_credential_id === s.id || m.address === s.email);
      return boxes.length ? boxes.map((m) => ({ ...head, mailbox_id: m.id, mailbox_address: m.address, linked: m.send_credential_id == null ? null : +(m.send_credential_id === s.id), same_address: +(m.address === s.email) }))
        : [{ ...head, mailbox_id: null, mailbox_address: null, linked: null, same_address: null }];
    })];
  }
  if (sql === 'SELECT id, email, provider, credential_id FROM email_credentials WHERE id = ?') return [T.senders.filter((s) => s.id === Number(p[0]))];
  if (sql === 'SELECT id, address FROM mailboxes WHERE send_credential_id = ? ORDER BY id FOR UPDATE') { log.push('lock mailboxes'); return [T.mailboxes.filter((m) => m.send_credential_id === p[0])]; }
  if (sql === 'DELETE FROM email_credentials WHERE id = ?') {
    log.push('delete');
    if (T.goneMeanwhile) return [{ affectedRows: 0 }];
    const n = T.senders.length;
    T.senders = T.senders.filter((s) => s.id !== p[0]);
    return [{ affectedRows: n - T.senders.length }];
  }
  throw new Error(`unscripted: ${sql}`);
}
const db = {
  query,
  getConnection: async () => ({
    query, release() {}, destroy() {},
    beginTransaction: async () => { log.push('begin'); }, commit: async () => { log.push('commit'); }, rollback: async () => { log.push('rollback'); },
  }),
};

const app = express();
app.use(express.json());
app.use((req, _res, next) => { req.db = db; next(); });
app.use(require('../routes/api.emailCredentials'));
let server; let base;
beforeAll(async () => {
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(async () => { await new Promise((r) => server.close(r)); });

const sender = (id, email, over = {}) => ({ id, email, smtp_host: 'mail.firm.test', smtp_port: 587, smtp_user: 'u', smtp_secure: 1, provider: 'smtp', from_name: `N${id}`, credential_id: null, owner_user: null, bulk_ok: 0, events_driver: null, held_at: null, held_reason: null, ...over });
beforeEach(() => {
  seen = []; log = [];
  _resetRateLimits();
  T = {
    audit: [],
    users: [[SS, 'staff,attorney'], [RENA, 'admin,it'], [SU, 'it,su'], [DEMOTED, 'it']].map(([user, roles]) => ({ user, user_auth: 'authorized', roles })),
    senders: [sender(1, 'office@firm.test'), sender(2, 'print@firm.test'), sender(3, 'panel@firm.test'), sender(4, 'news@firm.test', { bulk_ok: 1, held_at: new Date('2026-12-01T10:00:00Z'), held_reason: 'too many complaints' })],
    mailboxes: [{ id: 11, address: 'office@firm.test', send_credential_id: 1 }, { id: 12, address: 'panel@firm.test', send_credential_id: null }],
  };
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

const as = (user, roles, extra = {}) => ({ Authorization: `Bearer ${jwt.sign({ sub: String(user), username: `u${user}`, user_auth: 'authorized', roles, aud: 'staff', ver: 1, ...extra }, process.env.JWT_SECRET)}` });
const KEY = { 'x-api-key': process.env.INTERNAL_API_KEY };
async function call(method, url, headers) {
  const r = await fetch(base + url, { method, headers });
  return { status: r.status, json: await r.json() };
}
const OWN_FIELDS = ['kind', 'mailboxes', 'held_at', 'held_reason'];

describe('GET /api/email-credentials: whose each sender is', () => {
  test('a superuser is told, with no step-up; the rows are otherwise the ones everybody gets', async () => {
    const r = await call('GET', '/api/email-credentials', as(SU, ['su']));
    expect(r.status).toBe(200);
    const plain = (await call('GET', '/api/email-credentials', as(RENA, ['admin']))).json.email_credentials;
    const own = r.json.email_credentials.map((s) => Object.fromEntries(OWN_FIELDS.filter((f) => f in s).map((f) => [f, s[f]])));
    expect(own).toEqual([
      { kind: 'mailbox', mailboxes: [{ id: 11, address: 'office@firm.test', how: 'linked', same_address: true }] },
      { kind: 'open', mailboxes: [] },
      { kind: 'mailbox', mailboxes: [{ id: 12, address: 'panel@firm.test', how: 'same_address', same_address: true }] },
      { kind: 'marketing', mailboxes: [], held_at: '2026-12-01T10:00:00.000Z', held_reason: 'too many complaints' },
    ]);
    expect(r.json.email_credentials.map((s) => Object.fromEntries(Object.entries(s).filter(([k]) => !OWN_FIELDS.includes(k))))).toEqual(plain);
  });

  test.each([
    ['an admin', () => as(RENA, ['admin', 'it'])],
    ['an attorney', () => as(SS, ['attorney'])],
    ['someone whose token says superuser and whose row does not', () => as(DEMOTED, ['su'])],
    ['a superuser viewing as an admin', () => as(RENA, ['admin'], { view_as: true, view_as_mode: 'live', act: { sub: String(SU), username: 'IT' } })],
    ['an API key', () => KEY],
  ])('%s: the list as it was, and the question is not even asked', async (_, who) => {
    const r = await call('GET', '/api/email-credentials', who());
    expect(r.status).toBe(200);
    expect(r.json.email_credentials.map((s) => s.id)).toEqual([1, 2, 3, 4]);
    for (const s of r.json.email_credentials) expect(OWN_FIELDS.filter((f) => f in s)).toEqual([]);
    expect(seen).not.toContain(OWNERS);
  });
});

describe('DELETE /api/email-credentials/:id', () => {
  const del = (id, headers = { ...as(SU, ['su']), 'X-SU-Elevation': mintElevationToken(SU) }) => call('DELETE', `/api/email-credentials/${id}`, headers);

  test('a mailbox links to it → 409 naming the mailbox, nothing deleted, no success in the audit', async () => {
    expect(await del(1)).toEqual({ status: 409, json: { status: 'error',
      message: 'office@firm.test is the sender of the mailbox office@firm.test, so it was not deleted. Choose another sender for that mailbox, or switch its sending off, first.' } });
    expect(T.senders.map((s) => s.id)).toEqual([1, 2, 3, 4]);
    expect(log).toEqual(['begin', 'lock mailboxes', 'rollback']);
    expect(T.audit).toEqual([]);
  });
  test('linked by none — a mailbox may have its address — → deleted, the check and the delete in one transaction; audited', async () => {
    expect(await del(3)).toEqual({ status: 200, json: { status: 'success' } });
    expect(T.senders.map((s) => s.id)).toEqual([1, 2, 4]);
    expect(log).toEqual(['begin', 'lock mailboxes', 'delete', 'commit']);
    expect(T.audit).toMatchObject([{ status: 'success' }]);
  });
  test('gone, or gone meanwhile → 404', async () => {
    expect((await del(99)).status).toBe(404);
    expect(log).toEqual([]);
    T.goneMeanwhile = true;
    expect((await del(2)).status).toBe(404);
    expect(T.audit).toEqual([]);
  });
  test('still a superuser\'s, behind the step-up', async () => {
    expect((await del(2, as(SU, ['su']))).status).toBe(401);
    for (const who of [as(RENA, ['admin']), KEY]) expect([401, 403]).toContain((await del(2, who)).status);
    expect([T.senders.length, log]).toEqual([4, []]);
  });
});
