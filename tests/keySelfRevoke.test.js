/**
 * tests/keySelfRevoke.test.js — a key revokes itself
 * (routes/api.keySelfRevoke.js). The no-DB half: the REAL route and the REAL
 * auth modules over an in-memory store that answers exactly the statements
 * they send (an unknown statement throws — a new query fails here by text).
 * The real-engine half is tests/keySelfRevoke.mysql.test.js.
 *
 *   - both key families revoke themselves; scopes do not gate it
 *   - the internal key, two keys, no key, an unknown key: refused, nothing written
 *   - `already` when the row was revoked under a still-live cache entry
 *   - the notice never decides the revoke; the email never carries the key
 *   - the route is classified 'key' in the route catalog (never proposable to Casey)
 *
 *   npx jest tests/keySelfRevoke.test.js
 */
'use strict';

process.env.JWT_SECRET = 'key-self-revoke-test-secret';

jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({ ok: true })) }));
jest.mock('../lib/firmConfig', () => ({
  cfg: (k) => ({ internal_api_key: 'yci_internal_current', internal_api_key_prev: 'yci_internal_previous', email_automations: 'auto@firm.test' }[k] ?? null),
  rowState: jest.requireActual('../lib/firmConfig').rowState,   // lib/firmTime.js reads the zone through it
}));

const express = require('express');
const emailService = require('../services/emailService');
const apiKeys = require('../lib/apiKeys');
const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const { hashKey } = require('../lib/auth.readonly');
const route = require('../routes/api.keySelfRevoke');

function store() {
  const t = { api_keys: [], readonly_api_keys: [], audit: [],
    users: [{ user: 6, username: 'it', email: 'it@firm.test' }] };
  const creator = (k) => { const u = t.users.find((x) => x.user === k.created_by) || {}; return { creator_username: u.username ?? null, creator_email: u.email ?? null }; };
  const db = {
    t,
    query: async (sql, p = []) => {
      const s = sql.replace(/\s+/g, ' ').trim();
      if (/^INSERT INTO jwt_api_audit_log/.test(s)) return [{}];
      if (/^INSERT INTO admin_audit_log/.test(s)) { t.audit.push({ tool: p[0], user_id: p[1], status: p[5], details: p[10] ? JSON.parse(p[10]) : null }); return [{}]; }
      if (/^SELECT `value` FROM app_settings/.test(s)) return [[]];
      if (/^SELECT id, label, revoked_at, expires_at, scopes FROM api_keys WHERE key_hash = \?/.test(s)) return [t.api_keys.filter((k) => k.key_hash === p[0])];
      if (/^UPDATE api_keys SET last_used_at/.test(s)) return [{}];
      if (/^SELECT k\.id, k\.label, k\.expires_at, k\.revoked_at, k\.scopes, k\.parent_key_id, k\.created_by, p\.id AS parent_id/.test(s)) {
        return [t.readonly_api_keys.filter((k) => k.key_hash === p[0]).map((k) => {
          const par = t.readonly_api_keys.find((x) => x.id === k.parent_key_id);
          return { ...k, parent_id: par ? par.id : null, parent_expires_at: par ? par.expires_at : null, parent_revoked_at: par ? par.revoked_at : null, parent_scopes: par ? par.scopes : null };
        })];
      }
      if (/^UPDATE readonly_api_keys SET last_used_at/.test(s) || /^UPDATE readonly_api_keys SET use_count/.test(s)) return [{}];
      const up = /^UPDATE (api_keys|readonly_api_keys) SET revoked_at = NOW\(\) WHERE id = \? AND revoked_at IS NULL$/.exec(s);
      if (up) { const k = t[up[1]].find((x) => x.id === p[0] && !x.revoked_at); if (k) k.revoked_at = new Date(); return [{ affectedRows: k ? 1 : 0 }]; }
      const sel = /^SELECT k\.id, k\.label, k\.key_prefix, k\.created_by, .* FROM (api_keys|readonly_api_keys) k LEFT JOIN users u ON u\.user = k\.created_by WHERE k\.id = \?$/.exec(s);
      if (sel) return [t[sel[1]].filter((k) => k.id === p[0]).map((k) => ({ id: k.id, label: k.label, key_prefix: k.key_prefix, created_by: k.created_by, parent_key_id: k.parent_key_id ?? null, ...creator(k) }))];
      throw new Error('unexpected statement: ' + s);
    },
  };
  return db;
}

let db; let server; let base; let seq = 0;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.db = db; next(); });
  app.use(route);
  app.get('/api/staff-thing', jwtOrApiKey, (_req, res) => res.json({ ok: true }));
  server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
});
afterAll(() => new Promise((r) => server.close(r)));
beforeEach(() => { db = store(); apiKeys.invalidateCache(); emailService.sendEmail.mockReset(); emailService.sendEmail.mockResolvedValue({ ok: true }); });

function machineKey(over = {}) {
  const id = ++seq; const raw = `yck_unit${id}${'x'.repeat(14)}`;
  db.t.api_keys.push({ id, label: 'Job key', key_hash: apiKeys.hashKey(raw), key_prefix: raw.slice(0, 10), created_by: 6, revoked_at: null, expires_at: null, scopes: null, ...over });
  return { id, raw };
}
function sessionKey(over = {}) {
  const id = ++seq; const raw = `ycro_unit${id}${'y'.repeat(14)}_20991231T0000Z`;
  db.t.readonly_api_keys.push({ id, label: 'Session', key_hash: hashKey(raw), key_prefix: raw.slice(0, 12), created_by: 6, revoked_at: null,
    expires_at: new Date(Date.now() + 864e5), scopes: JSON.stringify(['sql.ro']), parent_key_id: null, ...over });
  return { id, raw };
}
const call = async (headers, body, pathName = '/api/keys/self/revoke', method = 'POST') => {
  const res = await fetch(base + pathName, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: method === 'POST' ? JSON.stringify(body || {}) : undefined });
  return [res.status, await res.json().catch(() => null)];
};
const self = () => db.t.audit.filter((a) => a.status === 'self_revoked');

test('a machine key revokes itself — audited as the key, the creator told, the key never in the email', async () => {
  const key = machineKey({ label: 'Calendly job' });
  const other = machineKey();
  expect(await call({ 'x-api-key': key.raw }, { reason: ' finished\nthe job ' })).toEqual(
    [200, { status: 'success', revoked: true, kind: 'api_key', id: key.id, label: 'Calendly job', notified: true }]);
  expect(db.t.api_keys.map((k) => !!k.revoked_at)).toEqual([true, false]);
  expect(self()).toEqual([{ tool: 'api_keys', user_id: null, status: 'self_revoked',
    details: { key_id: key.id, label: 'Calendly job', parent_key_id: null, created_by: 6, reason: 'finished the job', notified: true } }]);
  const mail = emailService.sendEmail.mock.calls[0][1];
  expect(mail).toMatchObject({ from: 'auto@firm.test', to: 'it@firm.test', subject: `[YisraCase] API key #${key.id} "Calendly job" revoked itself` });
  expect(mail.text + mail.html).not.toContain(key.raw);
  expect((await call({ 'x-api-key': key.raw }))[0]).toBe(401);
  expect((await call({ 'x-api-key': other.raw }, null, '/api/staff-thing', 'GET'))[0]).toBe(200);
});

test('scopes do not gate it: a route-scoped machine key and a surface-less session key', async () => {
  const scoped = machineKey({ scopes: JSON.stringify(['route:/api/somewhere-else']) });
  expect((await call({ 'x-api-key': scoped.raw }, null, '/api/staff-thing', 'GET'))[0]).toBe(403);
  expect((await call({ 'x-api-key': scoped.raw }))[1]).toMatchObject({ revoked: true, kind: 'api_key' });

  const bare = sessionKey({ scopes: JSON.stringify([]) });
  expect(await call({ 'X-Readonly-Api-Key': bare.raw })).toEqual(
    [200, { status: 'success', revoked: true, kind: 'session_key', id: bare.id, label: 'Session', notified: true }]);
  expect(self().map((a) => a.tool)).toEqual(['api_keys', 'readonlyKeys']);
  expect(await call({ 'X-Readonly-Api-Key': bare.raw })).toEqual([401, { error: 'Readonly API key revoked' }]);
});

test('refused, nothing written: the internal key (both slots), two keys, no key, an unknown key, a non-text reason', async () => {
  const key = machineKey(); const session = sessionKey();
  expect(await call({ 'x-api-key': 'yci_internal_current' })).toEqual([409, { error: 'The internal key is rotated, not revoked (POST /api/api-keys/rotate-internal, superuser)' }]);
  expect((await call({ 'x-api-key': 'yci_internal_previous' }))[0]).toBe(409);
  expect((await call({ 'x-api-key': key.raw, 'X-Readonly-Api-Key': session.raw }))[0]).toBe(400);
  expect((await call({}))[0]).toBe(401);
  expect((await call({ 'x-api-key': 'yck_whoknows' }))[0]).toBe(401);
  expect((await call({ 'x-api-key': key.raw }, { reason: 5 }))[0]).toBe(400);
  expect(db.t.api_keys[0].revoked_at).toBeNull();
  expect(db.t.readonly_api_keys[0].revoked_at).toBeNull();
  expect(self()).toEqual([]);
  expect(emailService.sendEmail).not.toHaveBeenCalled();
});

test('revoked under a live cache entry → already, no second audit row or email; a child names its parent', async () => {
  const key = machineKey();
  expect((await call({ 'x-api-key': key.raw }, null, '/api/staff-thing', 'GET'))[0]).toBe(200);   // cached live
  db.t.api_keys[0].revoked_at = new Date();
  expect(await call({ 'x-api-key': key.raw })).toEqual(
    [200, { status: 'success', revoked: true, already: true, kind: 'api_key', id: key.id, label: 'Job key', notified: false }]);
  expect(self()).toEqual([]);
  expect(emailService.sendEmail).not.toHaveBeenCalled();
  expect((await call({ 'x-api-key': key.raw }, null, '/api/staff-thing', 'GET'))[0]).toBe(401);   // cache dropped

  const parent = sessionKey({ label: 'Manager' });
  const child = sessionKey({ label: 'Worker', parent_key_id: parent.id });
  expect((await call({ 'X-Readonly-Api-Key': child.raw }))[1]).toMatchObject({ revoked: true, id: child.id });
  expect(db.t.readonly_api_keys.map((k) => !!k.revoked_at)).toEqual([false, true]);
  expect(emailService.sendEmail.mock.calls[0][1].text).toContain(`child of session key #${parent.id}`);
});

test('the notice never decides the revoke: no creator, a failing provider; the reason is clipped to 200', async () => {
  const orphan = machineKey({ created_by: null });
  expect((await call({ 'x-api-key': orphan.raw }))[1]).toMatchObject({ revoked: true, notified: false });
  emailService.sendEmail.mockRejectedValueOnce(new Error('provider down'));
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  const key = machineKey();
  expect((await call({ 'x-api-key': key.raw }, { reason: 'r'.repeat(500) }))[1]).toMatchObject({ revoked: true, notified: false });
  warn.mockRestore();
  expect(db.t.api_keys.every((k) => k.revoked_at)).toBe(true);
  expect(self().map((a) => [a.details.notified, (a.details.reason || '').length])).toEqual([[false, 0], [false, 200]]);
});

test('buildEmail escapes what a caller typed', () => {
  const m = route.buildEmail({ kind: 'session_key', key: { id: 3, label: '<b>x</b>', key_prefix: 'ycro_abc', parent_key_id: null },
    reason: '<script>1</script>', ip: '1.2.3.4', userAgent: 'curl/8 <i>', at: new Date('2026-12-01T15:00:00Z') });
  expect(m.subject).toBe('[YisraCase] Session key #3 "<b>x</b>" revoked itself');
  expect(m.html).not.toMatch(/<script>|<b>x|<i>/);
  expect(m.html).toContain('&lt;script&gt;1&lt;/script&gt;');
  expect(m.text).toMatch(/When:\s+Dec 1, 2026 10:00 AM EST/);
});

test('the route catalog classifies it as a key route — never proposable, never auto-run', () => {
  const catalog = require('../lib/routeCatalog');
  const app = express(); app.use(route);
  const cat = catalog.buildCatalog(app);
  const row = cat.rows.find((r) => r.path === '/api/keys/self/revoke');
  expect(cat.unknown).toEqual([]);
  expect(row).toMatchObject({ method: 'POST', authClass: 'key' });
  expect(row.proposable).toBe(false);
});
