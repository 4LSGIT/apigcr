// tests/keySelfRevoke.mysql.test.js
//
// Own local *_test DB only (YC_TEST_MYSQL_URL; this twin drops and rebuilds
// every table it names). routes/api.keySelfRevoke.js end to end over HTTP on
// the real engine, with the REAL auth modules (lib/auth.readonly,
// lib/apiKeys, lib/auth.jwtOrApiKey) and the tables built from their CREATE
// TABLE in ref/database.sql. Mocked: emailService (the provider boundary) and
// firmConfig (the internal key slots + the sender, which otherwise need the
// app's own pool).
//
//   - a machine key and a session key each revoke THEMSELVES: revoked_at set,
//     one admin_audit_log row (self_revoked, the family's tool, user_id NULL),
//     one email to the creator, and the key is refused everywhere after
//   - route scopes and session scopes do not apply: a key scoped to somewhere
//     else, and a session key with no surface at all, still revoke themselves
//   - a session key's children die with it; a child revokes only itself
//   - never: the internal key (409), an unknown / expired / already-revoked
//     key (401), two keys at once (400), no key (401) — nothing written
//   - a machine key another instance still has cached as live: `already`, and
//     no second audit row or email
//   - the revoke never depends on the notice: no creator, no address, a
//     failing provider → notified:false, key revoked all the same
//   - no other key is touched
//
// Run:  YC_TEST_MYSQL_URL=mysql://root@127.0.0.1:3379/yc_keys_test npx jest tests/keySelfRevoke.mysql.test.js
'use strict';

process.env.JWT_SECRET = 'key-self-revoke-test-secret';

jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({ ok: true })) }));
jest.mock('../lib/firmConfig', () => ({
  rowState: jest.requireActual('../lib/firmConfig').rowState,   // lib/firmTime.js reads the zone through it
  cfg: (k) => ({ internal_api_key: 'yci_internal_current', internal_api_key_prev: 'yci_internal_previous', email_automations: 'auto@firm.test' }[k] ?? null),
}));

const fs = require('fs');
const path = require('path');
const express = require('express');
const mysql = require('mysql2/promise');
const emailService = require('../services/emailService');
const apiKeys = require('../lib/apiKeys');
const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const { readonlyApiKeyAuth, hashKey } = require('../lib/auth.readonly');

const { checkTwinUrl } = require('./helpers/twinUrl');

// The URL is judged ONCE, here, by tests/helpers/twinUrl.js checkTwinUrl()
// (an explicit port that is not 3306, no socket path, a *_test database);
// refused, the suite is skipped — no hook runs, nothing connects. Every
// connection is built from TWIN.config, never from the URL.
const TWIN = checkTwinUrl(process.env.YC_TEST_MYSQL_URL);
if (!TWIN.ok && process.env.YC_TEST_MYSQL_URL) {
  console.warn(`[keySelfRevoke.mysql] YC_TEST_MYSQL_URL refused (${TWIN.reason}) — the suite is skipped, nothing connected`);
}
// This twin's own rule, in addition: a local host only.
const suite = TWIN.ok && ['127.0.0.1', 'localhost'].includes(TWIN.config.host) ? describe : describe.skip;
const PROD_SQL_MODE = 'IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION';
const TABLES = ['api_keys', 'readonly_api_keys', 'users', 'admin_audit_log', 'jwt_api_audit_log', 'app_settings'];

function createTableDdl(table) {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8').split('\n');
  const start = lines.findIndex((l) => l.startsWith(`CREATE TABLE \`${table}\` `));
  if (start < 0) throw new Error(`${table} missing from ref/database.sql`);
  const end = lines.findIndex((l, i) => i > start && /^\) ENGINE=.*;$/.test(l));
  return lines.slice(start, end + 1).join('\n');
}

suite('a key revokes itself — real engine', () => {
  let pool; let server; let base;
  const q = (s, p) => pool.query(s, p);
  const settle = () => new Promise((r) => setTimeout(r, 60));   // fire-and-forget audit / last-used writes

  beforeAll(async () => {
    pool = mysql.createPool({ ...TWIN.config, timezone: 'Z', connectionLimit: 4 });
    pool.on('connection', (c) => { c.query(`SET SESSION sql_mode = '${PROD_SQL_MODE}'`); c.query("SET time_zone = '+00:00'"); });
    for (const t of TABLES) { await q(`DROP TABLE IF EXISTS \`${t}\``); await q(createTableDdl(t)); }
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.db = pool; next(); });
    app.use(require('../routes/api.keySelfRevoke'));
    // two ordinary gated routes, to prove the key is dead (and that scopes still bind elsewhere)
    app.get('/api/staff-thing', jwtOrApiKey, (_req, res) => res.json({ ok: true }));
    app.get('/api/session-thing', readonlyApiKeyAuth, (_req, res) => res.json({ ok: true }));
    server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  afterAll(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (pool) { await settle(); for (const t of TABLES) await q(`DROP TABLE IF EXISTS \`${t}\``); await pool.end(); }
  });
  beforeEach(async () => {
    await settle();
    for (const t of TABLES) await q(`DELETE FROM \`${t}\``);
    apiKeys.invalidateCache();
    emailService.sendEmail.mockReset(); emailService.sendEmail.mockResolvedValue({ ok: true });
    await q("INSERT INTO users (user, username, user_name, email) VALUES (6, 'it', 'IT', 'it@firm.test'), (7, 'noaddr', 'NA', NULL)");
  });

  let seq = 0;
  async function machineKey({ label = 'Job key', scopes = null, createdBy = 6, expires = null } = {}) {
    const id = ++seq; const raw = `yck_test_${id}_${'x'.repeat(12)}`;
    await q('INSERT INTO api_keys (id, label, key_hash, key_prefix, created_by, expires_at, scopes) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [id, label, apiKeys.hashKey(raw), raw.slice(0, 10), createdBy, expires, scopes == null ? null : JSON.stringify(scopes)]);
    return { id, raw };
  }
  async function sessionKey({ label = 'Session', scopes = ['sql.ro'], createdBy = 6, parent = null, expiresSql = 'NOW() + INTERVAL 1 DAY' } = {}) {
    const id = ++seq; const raw = `ycro_body${id}${'y'.repeat(12)}_20991231T0000Z`;   // identity = ycro_<body>; the suffix is advisory
    await q(`INSERT INTO readonly_api_keys (id, key_hash, key_prefix, label, created_by, expires_at, scopes, parent_key_id)
             VALUES (?, ?, ?, ?, ?, ${expiresSql}, ?, ?)`,
    [id, hashKey(raw), raw.slice(0, 12), label, createdBy, scopes == null ? null : JSON.stringify(scopes), parent]);
    return { id, raw };
  }
  const call = async (headers, body, pathName = '/api/keys/self/revoke', method = 'POST') => {
    const res = await fetch(base + pathName, { method, headers: { 'Content-Type': 'application/json', ...headers },
      body: method === 'POST' ? JSON.stringify(body || {}) : undefined });
    return [res.status, await res.json().catch(() => null)];
  };
  const mk = (k) => ({ 'x-api-key': k.raw });
  const sk = (k) => ({ 'X-Readonly-Api-Key': k.raw });
  const revokedAt = async (table, id) => (await q(`SELECT revoked_at FROM ${table} WHERE id = ?`, [id]))[0][0].revoked_at;
  const selfAudits = async () => (await q("SELECT tool, user_id, status, route, details FROM admin_audit_log WHERE status = 'self_revoked'"))[0]
    .map((r) => ({ ...r, details: typeof r.details === 'string' ? JSON.parse(r.details) : r.details }));

  test('a machine key revokes itself: row, audit, creator email, and it is dead afterwards', async () => {
    const key = await machineKey({ label: 'Calendly job' });
    const other = await machineKey({ label: 'Other' });
    expect((await call(mk(key), null, '/api/staff-thing', 'GET'))[0]).toBe(200);

    const [status, body] = await call(mk(key), { reason: '  done with\n the   job ' });
    expect(status).toBe(200);
    expect(body).toEqual({ status: 'success', revoked: true, kind: 'api_key', id: key.id, label: 'Calendly job', notified: true });
    expect(await revokedAt('api_keys', key.id)).not.toBeNull();
    expect(await revokedAt('api_keys', other.id)).toBeNull();

    const audits = await selfAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ tool: 'api_keys', user_id: null, status: 'self_revoked', route: '/api/keys/self/revoke',
      details: { key_id: key.id, label: 'Calendly job', created_by: 6, reason: 'done with the job', notified: true, parent_key_id: null } });

    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    const mail = emailService.sendEmail.mock.calls[0][1];
    expect(mail).toMatchObject({ from: 'auto@firm.test', to: 'it@firm.test', subject: `[YisraCase] API key #${key.id} "Calendly job" revoked itself` });
    expect(mail.text).toMatch(/Reason:\s+done with the job/);
    expect(mail.text).not.toContain(key.raw);
    expect(mail.html).not.toContain(key.raw);

    expect((await call(mk(key), null, '/api/staff-thing', 'GET'))[0]).toBe(401);
    expect(await call(mk(key))).toEqual([401, { error: 'Unauthorized' }]);
    expect((await call(mk(other), null, '/api/staff-thing', 'GET'))[0]).toBe(200);
    expect(await selfAudits()).toHaveLength(1);
  });

  test('scopes do not apply: a machine key scoped elsewhere and a session key with no surface still revoke themselves', async () => {
    const scoped = await machineKey({ scopes: ['route:/api/somewhere-else'] });
    expect((await call(mk(scoped), null, '/api/staff-thing', 'GET'))[0]).toBe(403);   // the scope binds on an ordinary route
    expect((await call(mk(scoped)))[1]).toMatchObject({ revoked: true, kind: 'api_key' });
    expect(await revokedAt('api_keys', scoped.id)).not.toBeNull();

    const bare = await sessionKey({ scopes: [] });
    expect((await call(sk(bare)))[1]).toMatchObject({ revoked: true, kind: 'session_key', id: bare.id });
    expect(await revokedAt('readonly_api_keys', bare.id)).not.toBeNull();
  });

  test('a session key revokes itself and its children die with it; a child revokes only itself', async () => {
    const parent = await sessionKey({ label: 'Manager', scopes: ['sql.ro', 'keys.mint'] });
    const childA = await sessionKey({ label: 'Worker A', parent: parent.id });
    const childB = await sessionKey({ label: 'Worker B', parent: parent.id });

    const [s1, b1] = await call(sk(childA), { reason: 'worker finished' });
    expect([s1, b1]).toEqual([200, { status: 'success', revoked: true, kind: 'session_key', id: childA.id, label: 'Worker A', notified: true }]);
    expect(await revokedAt('readonly_api_keys', parent.id)).toBeNull();
    expect(await revokedAt('readonly_api_keys', childB.id)).toBeNull();
    expect(emailService.sendEmail.mock.calls[0][1].text).toContain(`child of session key #${parent.id}`);
    expect((await selfAudits())[0]).toMatchObject({ tool: 'readonlyKeys', user_id: null, details: { key_id: childA.id, parent_key_id: parent.id } });
    expect((await call(sk(childB), null, '/api/session-thing', 'GET'))[0]).toBe(200);

    expect((await call(sk(parent)))[1]).toMatchObject({ revoked: true, id: parent.id });
    expect(await call(sk(parent), null, '/api/session-thing', 'GET')).toEqual([401, { error: 'Readonly API key revoked' }]);
    expect(await call(sk(childB), null, '/api/session-thing', 'GET')).toEqual([401, { error: "Readonly API key's parent key revoked" }]);
    expect(await revokedAt('readonly_api_keys', childB.id)).toBeNull();   // dead through its parent, its own row untouched
    expect(await call(sk(parent))).toEqual([401, { error: 'Readonly API key revoked' }]);
    expect(await selfAudits()).toHaveLength(2);
  });

  test('refused, with nothing written: the internal key, two keys, no key, unknown, expired, a non-text reason', async () => {
    const live = await machineKey();
    const session = await sessionKey();
    const deadSession = await sessionKey({ expiresSql: 'NOW() - INTERVAL 1 HOUR' });
    const deadMachine = await machineKey({ expires: new Date(Date.now() - 3600e3) });

    expect((await call({ 'x-api-key': 'yci_internal_current' }))[0]).toBe(409);
    expect((await call({ 'x-api-key': 'yci_internal_previous' }))[0]).toBe(409);
    expect((await call({ ...mk(live), ...sk(session) }))[0]).toBe(400);
    expect((await call({}))[0]).toBe(401);
    expect((await call({ 'x-api-key': 'yck_nobody_knows_this_one' }))[0]).toBe(401);
    expect((await call({ 'X-Readonly-Api-Key': 'ycro_nobodyknowsthisone' }))[0]).toBe(401);
    expect((await call(sk(deadSession)))[0]).toBe(401);
    expect((await call(mk(deadMachine)))[0]).toBe(401);
    expect(await call(mk(live), { reason: { not: 'text' } })).toEqual([400, { status: 'error', message: 'reason must be text' }]);
    // a JWT is not a key: no self to revoke
    expect((await call({ Authorization: 'Bearer ' + require('jsonwebtoken').sign({ userId: 6, username: 'it' }, process.env.JWT_SECRET) }))[0]).toBe(401);

    for (const [t, k] of [['api_keys', live], ['api_keys', deadMachine], ['readonly_api_keys', session], ['readonly_api_keys', deadSession]]) {
      expect(await revokedAt(t, k.id)).toBeNull();
    }
    expect(await selfAudits()).toEqual([]);
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  test('a machine key revoked elsewhere but still cached live here: `already`, no second audit row or email', async () => {
    const key = await machineKey();
    expect((await call(mk(key), null, '/api/staff-thing', 'GET'))[0]).toBe(200);          // now cached as live
    await q('UPDATE api_keys SET revoked_at = NOW() WHERE id = ?', [key.id]);             // "another instance" revoked it
    expect(await call(mk(key))).toEqual([200, { status: 'success', revoked: true, already: true, kind: 'api_key', id: key.id, label: 'Job key', notified: false }]);
    expect(await selfAudits()).toEqual([]);
    expect(emailService.sendEmail).not.toHaveBeenCalled();
    expect((await call(mk(key), null, '/api/staff-thing', 'GET'))[0]).toBe(401);          // and the stale cache entry is gone
  });

  test('the revoke never depends on the notice; a long reason is clipped', async () => {
    const noCreator = await machineKey({ createdBy: null });
    expect((await call(mk(noCreator)))[1]).toMatchObject({ revoked: true, notified: false });
    const noAddress = await sessionKey({ createdBy: 7 });
    expect((await call(sk(noAddress)))[1]).toMatchObject({ revoked: true, notified: false });
    expect(emailService.sendEmail).not.toHaveBeenCalled();

    emailService.sendEmail.mockRejectedValueOnce(new Error('provider down'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    const failing = await machineKey();
    expect((await call(mk(failing), { reason: 'r'.repeat(500) }))[1]).toMatchObject({ revoked: true, notified: false });
    warn.mockRestore();

    for (const [t, k] of [['api_keys', noCreator], ['readonly_api_keys', noAddress], ['api_keys', failing]]) expect(await revokedAt(t, k.id)).not.toBeNull();
    const audits = await selfAudits();
    expect(audits.map((a) => a.details.notified)).toEqual([false, false, false]);
    expect(audits[2].details.reason).toHaveLength(200);
  });
});
