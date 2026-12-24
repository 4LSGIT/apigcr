// tests/tenantEntry.unset.capture.test.js
//
/**
 * Tenancy T8c — with MASTER_DATABASE unset, the request entry answers what it
 * answered before the resolver existed. PROVEN BY CAPTURE, not asserted:
 *
 *   tests/fixtures/tenantEntry.base.json was RECORDED BY THIS FILE on the
 *   commit before T8c (main 2d315b8, `T8C_CAPTURE_RECORD=1 npx jest
 *   tests/tenantEntry.unset.capture.test.js`), where server.js still said
 *   `req.tenant = tenant.resolveHost(frontDoor.hostOf(req))`. This suite
 *   replays the same table against the server.js of the commit it runs on and
 *   compares every row whole. (Replayed equal on main 0548d0c too — the commit
 *   this slice was rebased onto — in a detached worktree, before the rebase
 *   was kept.)
 *
 * THE TABLE: 3 modes (off / accept / enforce) × 3 door states (no secret, the
 * secret, a wrong secret) × 2 sockets (loopback, and a real non-loopback
 * connection) × 10 ways of naming a host (the raw Host: the app_url host, a
 * public row, an app row, a portal row, an unknown name, the loopback address
 * itself; x-original-host naming the app host / a public host / an unknown
 * name over an origin Host; X-Forwarded-Host naming a public host) × 6 paths.
 *
 * A ROW is (for a static file served 200 — text/css, text/html — only the
 * status, the content type and the refusal header): the status; every response header but the ones that differ by
 * checkout or by clock (date, etag, last-modified, the connection pair; the
 * build stamp is reduced to "present"); the SHA-256 of the body; and — the
 * "which handler ran" part — for the tap path, what a middleware directly
 * behind the entry saw: req.tenant's id and slug, the ambient tenant's id,
 * the host lib/frontDoor settled on, whether it counts as from the door, and
 * the sorted NAMES of the request headers that reached it.
 *
 * The real server.js is loaded the way tests/tenantChain.test.js loads it:
 * dotenv, the three pool modules and startup/init mocked, express's listen
 * replaced; the suite serves the app itself on every interface, so that a
 * request to the machine's own non-loopback address arrives on a socket that
 * lib/frontDoor.isLoopback() does not call loopback (a faked req.socket would
 * prove nothing about the entry). A machine with no such address fails the
 * suite by name — it is never skipped.
 *
 * The secrets are fixtures; `.example.test` names are made up. Every request
 * is bounded (5 s); nothing polls.
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'tenant-entry-capture-test-secret';
jest.setTimeout(120000);

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const FIXTURE = path.join(__dirname, 'fixtures', 'tenantEntry.base.json');
const RECORD = process.env.T8C_CAPTURE_RECORD === '1';
const SECRET = 'test-front-door-secret-AAAA';
const WRONG = 'test-front-door-secret-ZZZZ';
const ORIGIN = 'origin-1.example.test';

const mockSettings = { app_url: 'https://app.4lsg.com', front_door_mode: 'off', front_door_secret: SECRET };
const mockHostRows = [
  { id: 1, hostname: '4lsg.com', role: 'public', is_primary: 1, redirect_to_primary: 0, brand_id: null },
  { id: 2, hostname: 'www.4lsg.com', role: 'public', is_primary: 0, redirect_to_primary: 1, brand_id: null },
  { id: 3, hostname: '4lsg.yisracase.com', role: 'app', is_primary: 0, redirect_to_primary: 0, brand_id: null },
  { id: 4, hostname: 'portal.example.test', role: 'portal', is_primary: 0, redirect_to_primary: 0, brand_id: null },
];
const mockPool = (name) => {
  const pool = {
    __pool: name,
    query: async (sql) => {
      const s = String(sql && sql.sql ? sql.sql : sql);
      if (/min_client_build/.test(s)) return [[{ value: '2026-01-02 03:04' }], []];
      if (/FROM app_settings WHERE `key` IN/.test(s)) return [Object.entries(mockSettings).map(([key, value]) => ({ key, value })), []];
      if (/FROM hosts\b/.test(s)) return [mockHostRows.map((h) => ({ ...h })), []];
      return [[], []];
    },
    execute: async () => [[], []],
    withTransaction: async (fn) => fn(pool),
    getConnection: async () => ({ query: async () => [[], []], execute: async () => [[], []], release() {}, beginTransaction: async () => {}, commit: async () => {}, rollback: async () => {} }),
  };
  return pool;
};
const mockDb = mockPool('main');
const mockRo = mockPool('readonly');
const mockReport = mockPool('report');

jest.mock('dotenv', () => ({ config: () => ({}) }));
jest.mock('../startup/db', () => mockDb);
jest.mock('../startup/dbReadonly', () => mockRo);
jest.mock('../startup/dbReport', () => mockReport);
jest.mock('../startup/init', () => jest.fn());
jest.mock('../lib/alerting', () => ({ ...jest.requireActual('../lib/alerting'), alert: async () => ({ id: null }) }));

// The tap: the real maintenance gate, with one path answered in front of it.
// It is the first middleware behind the entry that this suite can reach
// without touching server.js.
jest.mock('../lib/maintenance', () => {
  const real = jest.requireActual('../lib/maintenance');
  return {
    ...real,
    gate: (...args) => {
      const gate = real.gate(...args);
      return function tappedMaintenanceGate(req, res, next) {
        if (req.path !== '/__t8c/tap') return gate(req, res, next);
        const fd = require('../lib/frontDoor');
        const cur = require('../lib/tenant').current();
        return res.json({
          handler: 'tap',
          tenant: req.tenant ? { id: req.tenant.id, slug: req.tenant.slug } : null,
          ambient: cur ? cur.id : null,
          host: fd.hostOf(req),
          fromDoor: fd.isFromFrontDoor(req),
          headers: Object.keys(req.headers).sort(),
        });
      };
    },
  };
});

const express = require('express');
const tenant = require('../lib/tenant');
const firmConfig = require('../lib/firmConfig');
const publicHosts = require('../lib/publicHosts');
const frontDoor = require('../lib/frontDoor');

let app, server, port, direct, kept;

/** A local address that is NOT loopback to lib/frontDoor.isLoopback, or null. */
function directAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (!a.internal && a.family === 'IPv4') return a.address;
  }
  // No fallback: a 127/8 alias would arrive FROM 127.0.0.1 and prove nothing.
  return null;
}
const NO_DIRECT = 'this machine has no non-internal IPv4 address: the non-loopback rows cannot be proven here (the suite is never skipped)';

beforeAll(async () => {
  kept = { mode: process.env.FRONT_DOOR_MODE, secret: process.env.FRONT_DOOR_SECRET, master: process.env.MASTER_DATABASE };
  delete process.env.FRONT_DOOR_MODE;
  delete process.env.FRONT_DOOR_SECRET;
  delete process.env.MASTER_DATABASE;
  const hadGuards = global.__ycProcessGuards;
  global.__ycProcessGuards = true;
  const quiet = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  const listen = jest.spyOn(express.application, 'listen').mockImplementation(function captureApp() { app = this; return { close() {} }; });
  firmConfig._test({ viaTenantDb: true });
  publicHosts._test({ viaTenantDb: true });
  require('../lib/appBuild')._test({ viaPlatformDb: true });
  try {
    require('../server.js');
  } finally {
    listen.mockRestore();
    quiet.forEach((s) => s.mockRestore());
    global.__ycProcessGuards = hadGuards;
  }
  await publicHosts.forTenant(tenant.implicit()).prime();
  await new Promise((resolve) => { server = http.createServer(app).listen(0, () => { port = server.address().port; resolve(); }); });
  direct = directAddress();
  if (!direct) throw new Error(NO_DIRECT);
});

afterAll(async () => {
  for (const [k, v] of [['FRONT_DOOR_MODE', kept.mode], ['FRONT_DOOR_SECRET', kept.secret], ['MASTER_DATABASE', kept.master]]) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  if (!server) return;
  if (server.closeAllConnections) server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

function call(address, { method = 'GET', p, headers }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: address, port, path: p, method, headers, timeout: 5000, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('timeout', () => req.destroy(new Error('request timed out')));
    req.on('error', reject);
    req.end();
  });
}

const DROP = new Set(['date', 'etag', 'last-modified', 'connection', 'keep-alive']);
function rowOf(r) {
  const headers = {};
  for (const k of Object.keys(r.headers).sort()) {
    if (DROP.has(k)) continue;
    headers[k] = k === 'x-app-build' ? '(present)' : r.headers[k];
  }
  // A STATIC FILE served 200 (text/css, text/html) is compared by status, content type and the refusal
  // header only: its bytes and length are the file's, and the next slice that edits public/style.css or
  // public/index.html must not fail here. The stored fixture was reduced the same way (not re-recorded).
  if (r.status === 200 && /^text\/(css|html)\b/.test(String(r.headers['content-type'] || ''))) {
    const kept = { 'content-type': r.headers['content-type'] };
    if (r.headers['x-yc-refused'] !== undefined) kept['x-yc-refused'] = r.headers['x-yc-refused'];
    return { status: 200, static: true, headers: kept };
  }
  const row = { status: r.status, headers, sha256: crypto.createHash('sha256').update(r.body).digest('hex') };
  if (/^application\/json/.test(String(r.headers['content-type'] || ''))) {
    try { const j = JSON.parse(r.body.toString('utf8')); if (j && j.handler === 'tap') row.tap = j; } catch (_) { /* not the tap */ }
  }
  return row;
}

const MODES = ['off', 'accept', 'enforce'];
const DOORS = { none: {}, secret: { 'x-yc-front-door': SECRET }, wrong: { 'x-yc-front-door': WRONG } };
const SOCKETS = ['loopback', 'direct'];
const HOSTS = {
  'host=app_url': () => ({ host: 'app.4lsg.com' }),
  'host=public': () => ({ host: '4lsg.com' }),
  'host=app-row': () => ({ host: '4lsg.yisracase.com' }),
  'host=portal': () => ({ host: 'portal.example.test' }),
  'host=unknown': () => ({ host: 'unknown.example.test' }),
  'host=loopback-address': () => ({ host: `127.0.0.1:${port}` }),
  'xoh=app_url': () => ({ host: ORIGIN, 'x-original-host': 'app.4lsg.com' }),
  'xoh=public': () => ({ host: ORIGIN, 'x-original-host': '4lsg.com' }),
  'xoh=unknown': () => ({ host: ORIGIN, 'x-original-host': 'unknown.example.test' }),
  'xfh=public': () => ({ host: ORIGIN, 'x-forwarded-host': '4lsg.com' }),
};
const PATHS = [
  ['GET', '/__t8c/tap'],
  ['GET', '/style.css'],
  ['GET', '/'],
  ['GET', '/api/healthz'],
  ['POST', '/process-jobs'],
  ['GET', '/t8c-nope/zz'],
];

async function setMode(word) {
  mockSettings.front_door_mode = word;
  await firmConfig.prime(tenant.implicit());
  frontDoor._test({ reset: true });
}

async function capture() {
  const out = {};
  const quiet = ['log', 'warn', 'error'].map((m) => jest.spyOn(console, m).mockImplementation(() => {}));
  try {
    for (const mode of MODES) {
      await setMode(mode);
      for (const door of Object.keys(DOORS)) {
        for (const socket of SOCKETS) {
          for (const hostCase of Object.keys(HOSTS)) {
            for (const [method, p] of PATHS) {
              const key = `${mode} | door:${door} | ${socket} | ${hostCase} | ${method} ${p}`;
              const r = await call(socket === 'loopback' ? '127.0.0.1' : direct, { method, p, headers: { ...HOSTS[hostCase](), ...DOORS[door] } });
              // the port is this run's own: it is in a redirect or an echoed host, never a fact to compare
              out[key] = JSON.parse(JSON.stringify(rowOf(r)).split(`:${port}`).join(':(port)'));
            }
          }
        }
      }
    }
  } finally { quiet.forEach((s) => s.mockRestore()); }
  return out;
}

test('the machine offers a socket that is not loopback (the direct rows are real, never skipped)', () => {
  expect(direct).toEqual(expect.any(String));
  expect(frontDoor.isLoopback({ socket: { remoteAddress: direct } })).toBe(false);
});

test('MASTER_DATABASE unset: every row of the table is what the commit before the resolver answered', async () => {
  expect(require('../lib/tenantRegistry').enabled()).toBe(false);
  expect(tenant.all()).toEqual([tenant.implicit()]);
  const got = await capture();
  if (RECORD) {
    // 1080 rows, some thirty distinct answers: each answer is stored once, a row is its number
    const answers = [];
    const rows = {};
    for (const [k, v] of Object.entries(got)) {
      const s = JSON.stringify(v);
      let i = answers.indexOf(s);
      if (i < 0) i = answers.push(s) - 1;
      rows[k] = i;
    }
    fs.writeFileSync(FIXTURE, JSON.stringify({ recordedOn: 'main 2d315b8 (before T8c)', answers: answers.map((s) => JSON.parse(s)), rows }, null, 1) + '\n');
    return;
  }
  const fixture = JSON.parse(fs.readFileSync(FIXTURE, 'utf8'));
  // x-app-min-build is the mocked setting '2026-01-02 03:04' read in the PROCESS's zone (lib/appBuild.js), so its
  // number is the recording machine's zone, not the entry's answer: the fixture was recorded at UTC+2 and CI
  // runs in UTC (a land NO-GO, 2026-12-24). Both sides keep that the header is there and is a number.
  const zoneFree = (row) => {
    if (row && row.headers && row.headers['x-app-min-build'] !== undefined) {
      expect(String(row.headers['x-app-min-build'])).toMatch(/^\d{13}$/);
      return { ...row, headers: { ...row.headers, 'x-app-min-build': '(a time)' } };
    }
    return row;
  };
  for (const k of Object.keys(got)) got[k] = zoneFree(got[k]);
  const want = Object.fromEntries(Object.entries(fixture.rows).map(([k, i]) => [k, zoneFree(fixture.answers[i])]));
  expect(Object.keys(got)).toEqual(Object.keys(want));
  expect(Object.keys(got)).toHaveLength(MODES.length * 3 * SOCKETS.length * Object.keys(HOSTS).length * PATHS.length);
  const differing = Object.keys(want).filter((k) => JSON.stringify(got[k]) !== JSON.stringify(want[k]));
  expect(differing).toEqual([]);
  // not vacuous: the table holds each kind of answer, and the tap really ran as the implicit tenant
  const statuses = new Set(Object.values(want).map((r) => r.status));
  for (const s of [200, 401, 403, 404, 421]) expect([s, statuses.has(s)]).toEqual([s, true]);
  const taps = Object.values(got).filter((r) => r.tap);
  expect(taps.length).toBeGreaterThan(100);
  expect(taps.every((r) => r.tap.tenant.id === 1 && r.tap.ambient === 1)).toBe(true);
});
