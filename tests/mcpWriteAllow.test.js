// tests/mcpWriteAllow.test.js
//
// MCP OAuth P3 — the `write` level of a connected AI app: WHAT it opens, and
// the firm's switch (lib/mcpGrantRule.js WRITE_ALLOW, lib/mcpLevels.js,
// services/mcpOauthService.writeEnabled, services/mcpOauthTokens.resolveAccess;
// ref/MCP_OAUTH_DESIGN.md §4.3, §5, §6, §12 P3).
//
// Held here:
//   1. THE LIST IS THE DERIVATION, WRITTEN OUT. WRITE_ALLOW is recomputed from
//      lib/codeRunOrdinary.js ORDINARY and the catalog of every real route
//      (routes/*.js mounted as server.js mounts them): a line of ORDINARY that
//      is not a DELETE and that every other refusal of the rule lets through,
//      LESS the lines ruled out by name below (RULED_OUT, each with its reason).
//      Any difference, in either direction, fails; so does a ruled-out line
//      that is no longer derived, and a listed route that takes firm.settings,
//      automations.manage or system.settings. Each line is also judged
//      alone: never a DELETE, never a superuser route, never tier 2 or 3,
//      always on ORDINARY, and a real route its own path is dispatched to.
//   2. every refusal of the rule with `write` held — and that holding `write`
//      changes nothing about a GET;
//   3. the level has shipped, and nothing else has;
//   4. the firm's switch: registered, console-only, unwritable by a sealed code
//      run, on only when exactly '1', off when it cannot be read;
//   5. the /mcp gate leaves `write` out of a grant's levels while the switch is
//      off or unreadable, on every request, and keeps the other levels.
//
// The tool is tests/mcpWriteTool.test.js; consent and the pages
// tests/mcpWriteConsent.test.js and the two pane suites.
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'mcp-write-allow-test-secret';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');

const catalog = require('../lib/routeCatalog');
const rule = require('../lib/mcpGrantRule');
const levels = require('../lib/mcpLevels');
const { ORDINARY } = require('../lib/codeRunOrdinary');
const codeRunSettings = require('../lib/codeRunSettings');
const registry = require('../lib/settingsRegistry');

const { grantMayCall, WRITE_ALLOW } = rule;
const ROUTES = path.join(__dirname, '..', 'routes');
const HELD = ['read', 'write'];

const app = express();
for (const f of fs.readdirSync(ROUTES).filter((n) => n.endsWith('.js')).sort()) app.use(require(path.join(ROUTES, f)));
const cat = catalog.catalogFor(app);

const split = (line) => { const at = line.indexOf(' '); return { method: line.slice(0, at), path: line.slice(at + 1) }; };
const rowOf = (line) => { const { method, path: p } = split(line); return cat.rows.filter((r) => r.method === method && r.path === p); };
// a concrete path the row's own matcher accepts: every :param (with or without a pattern) becomes 1
const concrete = (p) => p.replace(/:[A-Za-z0-9_]+(\((?:[^()]|\([^()]*\))*\))?[?*+]?/g, '1').replace(/\*/g, 'x');

beforeEach(() => { for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

// Routes the derivation admits that are NOT open to a connection (Fred, 2026-12-28; the new-tag line is T2's, on his reasoning), and why. A connection
// changes records; it does not read by another door, run or test an automation, stop one, or change how
// the firm is set up. Those go by a filed snippet, which a person reads and runs.
const WHY = {
  stop: 'stops a workflow or a sequence that is running: automations are not a connection\'s to change',
  read: 'a POST that only reads or previews: it is no change, and it would pass the rule a read must pass',
  test: 'runs code sent in the request, or tests or runs an automation',
  setup: 'the firm\'s setup: the route takes firm.settings, automations.manage or system.settings, or is a staff override of a rule the firm set',
  standing: 'a standing choice that acts outside the app (mail from that sender loads its pictures from then on), undone only by a DELETE',
  other: 'a delete by another method, a change recorded in a name the request supplies, or one that cannot be undone: a reset, or a tag on the firm\'s shared list, which nothing takes off',
};
const RULED_OUT = {
  'POST /executions/:id/cancel': 'stop',
  'POST /sequences/cancel': 'stop',
  'POST /sequences/enrollments/:id/cancel': 'stop',
  'POST /resolve': 'read',
  'POST /api/reports/preview': 'read',
  'POST /api/reports/:id(\\d+)/run': 'read',
  'POST /api/comms-archive/search': 'read',
  'POST /api/compose-docs-message': 'read',
  'POST /api/consent/preview': 'read',
  'POST /api/documents/sync-diagnostics': 'read',
  'POST /api/mail/attachments/preview': 'read',
  'POST /api/portal-cards-admin/preview': 'read',
  'POST /api/email-ingest/rules/test-match': 'test',
  'POST /api/email-ingest/rules/test-transform': 'test',
  'POST /api/phone-ingest/rules/test-match': 'test',
  'POST /api/phone-ingest/rules/test-transform': 'test',
  'POST /api/triggers/test': 'test',
  'POST /api/triggers/test-draft': 'test',
  'POST /api/hooks/:id/test': 'test',
  'POST /api/hooks/test-transform': 'test',
  'POST /api/entitlements': 'setup',
  'POST /api/calendar-types-admin': 'setup',
  'PUT /api/calendar-types-admin/:type_key': 'setup',
  'POST /api/calendar-types-admin/:type_key/adopt-unmapped': 'setup',
  'POST /api/calendar-types-admin/:type_key/options': 'setup',
  'PUT /api/calendar-types-admin/options/:id': 'setup',
  'POST /api/contact-role-types': 'setup',
  'PUT /api/contact-role-types/:code': 'setup',
  'POST /api/cases/:id/pipeline/requirements/:key/override': 'setup',
  'PATCH /api/documents/:id': 'other',
  'POST /api/comms-archive/no-transcribe': 'other',
  'POST /api/videos/:id/reset-analytics': 'other',
  'PATCH /api/tasks/:id(\\d+)/delete': 'other',
  'POST /api/mail/image-senders': 'standing',
  'POST /api/comm-tags': 'other',
};
const SETUP_CAPS = ['firm.settings', 'automations.manage', 'system.settings'];

describe('WRITE_ALLOW is ORDINARY, minus deletes, minus what the rule refuses, minus what was ruled out — written out', () => {
  // The derivation, from the rule's OWN refusals: the list is emptied of the line under test, so the only
  // thing that can say yes is the list itself — which is what is being derived. Each refusal is restated here.
  const passes = (line) => {
    const { method, path: p } = split(line);
    const rows = rowOf(line);
    if (method === 'DELETE' || rows.length !== 1) return false;
    const r = rows[0];
    return (r.authClass === 'staff' || r.authClass === 'staff:can') && !r.multipart && (r.tier === 0 || r.tier === 1) && r.proposable === true
      && !rule.OWN_ROUTES.some((re) => re.test(concrete(p))) && catalog.findRoute(cat, method, concrete(p)) === r;
  };

  test('the catalog is the real one and ORDINARY is the list that was read', () => {
    expect(cat.rows.length).toBeGreaterThan(700);
    expect(ORDINARY.length).toBeGreaterThan(100);
    for (const line of ORDINARY) expect([line, rowOf(line).length]).toEqual([line, 1]);   // every line names one live route
  });

  test('the literal list equals the derivation less the ruled-out lines, line for line, in ORDINARY\'s order — 45 routes', () => {
    const admitted = ORDINARY.filter(passes);
    expect(admitted).toHaveLength(80);
    // every ruled-out line is one the derivation admits (a line that stops being derived leaves this table), has a reason, and is off the list
    expect(Object.keys(RULED_OUT)).toHaveLength(35);
    for (const [line, why] of Object.entries(RULED_OUT)) expect([line, admitted.includes(line), typeof WHY[why], WRITE_ALLOW.includes(line)]).toEqual([line, true, 'string', false]);
    const derived = admitted.filter((l) => !Object.prototype.hasOwnProperty.call(RULED_OUT, l));
    expect(WRITE_ALLOW.filter((l) => !derived.includes(l))).toEqual([]);   // on the list, not derived: must come off
    expect(derived.filter((l) => !WRITE_ALLOW.includes(l))).toEqual([]);   // derived, not on the list: someone must add its line
    expect([...WRITE_ALLOW]).toEqual(derived);
    expect(WRITE_ALLOW).toHaveLength(45);
    expect(Object.isFrozen(WRITE_ALLOW)).toBe(true);
    expect(new Set(WRITE_ALLOW).size).toBe(WRITE_ALLOW.length);
  });

  test('each line, judged alone: POST, PUT or PATCH; a staff route; tier 0 or 1; on ORDINARY; no upload; its path is dispatched to it', () => {
    for (const line of WRITE_ALLOW) {
      const { method, path: p } = split(line);
      const rows = rowOf(line);
      expect([line, rows.length]).toEqual([line, 1]);
      const r = rows[0];
      expect([line, ['POST', 'PUT', 'PATCH'].includes(method), method === 'DELETE']).toEqual([line, true, false]);
      expect([line, r.authClass === 'su', r.authClass === 'staff' || r.authClass === 'staff:can']).toEqual([line, false, true]);
      expect([line, r.tier === 0 || r.tier === 1, r.tier >= 2]).toEqual([line, true, false]);
      expect([line, ORDINARY.includes(line), r.multipart === true, r.proposable]).toEqual([line, true, false, true]);
      expect([line, catalog.findRoute(cat, method, concrete(p)) === r]).toEqual([line, true]);
    }
  });

  test('no listed route takes firm.settings, automations.manage or system.settings at its mount; every admitted route that does is ruled out', () => {
    const takes = (line) => { const r = rowOf(line)[0]; return r.authClass === 'staff:can' && (SETUP_CAPS.includes(r.can) || typeof r.can !== 'string'); };
    for (const line of WRITE_ALLOW) expect([line, takes(line)]).toEqual([line, false]);
    const gated = ORDINARY.filter(passes).filter(takes);
    expect(gated).toHaveLength(10);
    for (const line of gated) expect([line, Object.prototype.hasOwnProperty.call(RULED_OUT, line)]).toEqual([line, true]);
    // a capability route that stays: the follow-up actions, by a capability that is not one of the three
    const kept = WRITE_ALLOW.filter((l) => rowOf(l)[0].authClass === 'staff:can');
    expect(kept.map((l) => [l, rowOf(l)[0].can])).toEqual(['done', 'not-needed', 'restore', 'snooze'].map((a) => [`POST /api/followups/:id(\\d+)/${a}`, 'followups.manage']));
  });

  test('the routes ruled out by name are refused with every level held', () => {
    for (const line of Object.keys(RULED_OUT)) {
      const { method, path: p } = split(line);
      expect([line, grantMayCall(['read', 'write', 'send', 'dev'], method, concrete(p), cat)]).toEqual([line, { ok: false, reason: 'this change is not open to a connection' }]);
    }
  });

  test('the source spells the list out one route per line: nothing computes it', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'lib', 'mcpGrantRule.js'), 'utf8');
    const body = src.slice(src.indexOf('const WRITE_ALLOW = Object.freeze(['), src.indexOf(']);', src.indexOf('const WRITE_ALLOW = Object.freeze([')));
    const lines = body.split('\n').slice(1).filter((l) => l.trim());
    expect(lines).toHaveLength(WRITE_ALLOW.length);
    for (const l of lines) expect(l).toMatch(/^  '(POST|PUT|PATCH) \/[^']+',$/);
    expect(src).not.toMatch(/require\(['"]\.\/codeRunOrdinary['"]\)/);   // the rule never reads ORDINARY: a new line there opens nothing here
  });

  test('what ORDINARY holds that the list leaves out, and why: 22 deletes, 10 superuser routes (2 are both), 4 rated tier 2, 35 ruled out', () => {
    const all = ORDINARY.filter((l) => !WRITE_ALLOW.includes(l));
    const out = all.filter((l) => !Object.prototype.hasOwnProperty.call(RULED_OUT, l));
    expect(all.length - out.length).toBe(35);
    const why = (line) => {
      const r = rowOf(line)[0];
      return [split(line).method === 'DELETE' ? 'delete' : null, r.authClass === 'su' ? 'su' : null, r.authClass !== 'su' && split(line).method !== 'DELETE' && r.tier >= 2 ? 'tier2' : null].filter(Boolean).join('+');
    };
    const by = {};
    for (const l of out) (by[why(l)] = by[why(l)] || []).push(l);
    expect(Object.fromEntries(Object.entries(by).map(([k, v]) => [k, v.length]))).toEqual({ su: 8, 'delete+su': 2, delete: 20, tier2: 4 });
    expect(by.tier2).toEqual(['POST /api/campaigns/preview', 'POST /api/esign/resolve-prefills', 'POST /api/esign/templates/:id/prefills', 'POST /api/esign/templates/:id/preview']);
    expect(all).toHaveLength(ORDINARY.length - 45);
  });
});

describe('the rule, with `write` held', () => {
  const OPEN = 'PATCH /api/contact-addresses/:id';
  const fake = (over) => ({ rows: [{ seq: 1, method: 'PATCH', path: '/api/contact-addresses/:id', authClass: 'staff', tier: 1, proposable: true, autoGet: null, multipart: false, matches: (p) => p === '/api/contact-addresses/1', ...over }] });

  test('a listed route is opened by `write` — reason "write" — whatever else is held, and by nothing else', () => {
    expect(WRITE_ALLOW).toContain(OPEN);
    expect(grantMayCall(HELD, 'PATCH', '/api/contact-addresses/1', cat)).toMatchObject({ ok: true, reason: 'write' });
    expect(grantMayCall(['write'], 'patch', '/api/contact-addresses/1?x=1', cat).ok).toBe(true);        // the method's case and a query change nothing
    expect(grantMayCall(HELD, 'PATCH', '/api/contact-addresses/1', fake({})).ok).toBe(true);           // the control for the fakes below
    // level not held
    for (const held of [['read'], ['read', 'send', 'dev'], []]) {
      expect([held, grantMayCall(held, 'PATCH', '/api/contact-addresses/1', cat)]).toEqual([held, { ok: false, reason: 'this connection was not given the write level' }]);
    }
  });

  test.each([
    ['a superuser route (and on ORDINARY)', 'POST', '/admin/system-alerts/ack', 'superuser routes are closed to a connection'],
    ['a DELETE of an ORDINARY route', 'DELETE', '/api/contact-addresses/1', 'this action needs approval inside YisraCase'],
    ['a route rated tier 2 (and on ORDINARY)', 'POST', '/api/campaigns/preview', 'this action needs approval inside YisraCase'],
    ['a staff write that is not on ORDINARY: a contact', 'PATCH', '/api/contacts/1', 'this change is not open to a connection'],
    ['a staff write that saves a definition: a workflow', 'POST', '/workflows', 'this change is not open to a connection'],
    ['a setting', 'PUT', '/api/app-settings/firm_name', null],
    ['the connector\'s own route', 'POST', '/api/mcp-oauth/consent', 'the connector\'s own routes are closed to a connection'],
    ['the connector\'s own route: narrowing', 'POST', '/api/mcp-oauth/connections/1/levels/write/remove', 'the connector\'s own routes are closed to a connection'],
    ['/mcp itself', 'POST', '/mcp', 'the connector\'s own routes are closed to a connection'],
    ['a path no route answers', 'POST', '/api/no-such-route-anywhere', 'no such route'],
  ])('refused with every level held: %s', (_n, method, p, reason) => {
    const v = grantMayCall(['read', 'write', 'send', 'dev'], method, p, cat);
    expect(v.ok).toBe(false);
    if (reason) expect(v.reason).toBe(reason);
  });

  test('each refusal, on a row that is otherwise the open one: class, upload, tier, not proposable, router.all, a DELETE even were it listed', () => {
    for (const [over, reason] of [
      [{ authClass: 'su' }, 'superuser routes are closed to a connection'],
      [{ authClass: 'unknown' }, 'this route is closed to a connection'], [{ authClass: 'public' }, 'this route is closed to a connection'],
      [{ authClass: 'key' }, 'this route is closed to a connection'], [{ authClass: 'portal' }, 'this route is closed to a connection'],
      [{ multipart: true }, 'uploads are closed to a connection'],
      [{ tier: 2 }, 'this action needs approval inside YisraCase'], [{ tier: 3 }, 'this action needs approval inside YisraCase'], [{ tier: undefined }, 'this action needs approval inside YisraCase'],
      [{ proposable: false }, 'this route is closed to a connection'], [{ proposable: undefined }, 'this route is closed to a connection'],
      [{ method: '_ALL' }, 'this route is closed to a connection'],
      [{ path: '/api/contact-addresses/:idx' }, 'this change is not open to a connection'],          // the list is matched on the registered path, exactly
    ]) {
      expect([JSON.stringify(over), grantMayCall(HELD, 'PATCH', '/api/contact-addresses/1', fake(over))]).toEqual([JSON.stringify(over), { ok: false, reason }]);
    }
    // a DELETE is refused by its own line, before the list is read: a tier-1 DELETE row whose line WERE on the list
    const del = fake({ method: 'DELETE', tier: 1, path: '/api/contact-addresses/:id' });
    const real = Array.prototype.includes;
    const spy = jest.spyOn(Array.prototype, 'includes').mockImplementation(function (v, ...rest) { return (typeof v === 'string' && v.startsWith('DELETE /')) || real.call(this, v, ...rest); });
    let verdict;
    try { verdict = grantMayCall(HELD, 'DELETE', '/api/contact-addresses/1', del); } finally { spy.mockRestore(); }
    expect(verdict).toEqual({ ok: false, reason: 'deletes are closed to a connection' });
    // levels that cannot be read, a method that is none, a catalog that is not there
    expect(grantMayCall(['write', 'root'], 'PATCH', '/api/contact-addresses/1', cat).ok).toBe(false);
    expect(grantMayCall('write', 'PATCH', '/api/contact-addresses/1', cat).ok).toBe(false);
    expect(grantMayCall(HELD, 'TRACE', '/api/contact-addresses/1', cat).ok).toBe(false);
    expect(grantMayCall(HELD, 'PATCH', '/api/contact-addresses/1', null).ok).toBe(false);
  });

  test('a GET and a HEAD are what they were: `write` opens no read, and a read needs `read`', () => {
    const gets = cat.rows.filter((r) => r.method === 'GET').map((r) => ({ r, p: concrete(r.path) })).filter((x) => x.r.matches(x.p) && catalog.findRoute(cat, 'GET', x.p) === x.r);
    expect(gets.length).toBeGreaterThan(300);
    let open = 0;
    for (const x of gets) {
      const a = grantMayCall(['read'], 'GET', x.p, cat).ok;
      expect([x.r.path, grantMayCall(HELD, 'GET', x.p, cat).ok, grantMayCall(HELD, 'HEAD', x.p, cat).ok]).toEqual([x.r.path, a, a]);
      expect([x.r.path, grantMayCall(['write'], 'GET', x.p, cat).ok]).toEqual([x.r.path, false]);
      if (a) open += 1;
    }
    expect(open).toBeGreaterThan(100);
  });
});

describe('the level has shipped; the firm\'s switch is a setting', () => {
  test('LEVELS_SHIPPED is read, write, dev — send is not on it', () => {
    expect(levels.LEVELS_SHIPPED).toEqual(['read', 'write', 'dev']);
    expect([levels.WRITE, levels.isShipped('write'), levels.isShipped('send')]).toEqual(['write', true, false]);
    expect(require('../routes/mcpOauth').LEVELS_SHIPPED).toBe(levels.LEVELS_SHIPPED);
  });

  test('mcp_write_enabled: registered beside the snippet switch, console-only, and a sealed code run cannot write it', () => {
    const e = registry.get('mcp_write_enabled'); const s = registry.get('mcp_snippets_enabled');
    expect([e.kind, e.home, e.section, e.type, e.edit]).toEqual([s.kind, s.home, s.section, s.type, 'console']);
    expect(e.desc).toMatch(/Anything else, or missing = off/);
    for (const k of ['mcp_write_enabled', 'MCP_WRITE_ENABLED', 'mcp_write_enabled  ']) expect([k, codeRunSettings.refused(k)]).toEqual([k, true]);
    expect(codeRunSettings.PREFIXES).toContain('mcp_');
    expect(codeRunSettings.KEYS).not.toContain('mcp_write_enabled');   // by its prefix: nothing was added there
  });

  const svc = require('../services/mcpOauthService');
  const dbOf = (value) => ({ seen: [], async query(sql, params) { this.seen.push([String(sql).replace(/\s+/g, ' ').trim(), params]); if (value instanceof Error) throw value; return [value === undefined ? [] : [{ key: 'mcp_write_enabled', value }], []]; } });

  test.each([['absent', undefined, false], ['\'1\'', '1', true], ['\'0\'', '0', false], ['blank', '', false], ['\'true\'', 'true', false], ['\'su\'', 'su', false], ['\' 1\'', ' 1', false], ['\'11\'', '11', false], ['the number 1', 1, false], ['true', true, false], ['null', null, false]])(
    'writeEnabled: %s', async (_n, value, on) => {
      const db = dbOf(value);
      expect(await svc.writeEnabled(db)).toBe(on);
      expect(db.seen).toEqual([['SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)', [['mcp_write_enabled']]]]);   // read each time, that key
    });

  test('writeEnabled: a setting that cannot be read is OFF, and it never throws', async () => {
    expect(await svc.writeEnabled(dbOf(new Error('settings table unreadable')))).toBe(false);
    expect(await svc.writeEnabled(null)).toBe(false);
    expect(svc.WRITE_SETTING).toBe('mcp_write_enabled');
  });
});

describe('the new-connection email says what the level opens', () => {
  test('a connection made with write: the line names it in words, beside read', () => {
    const { bodyOf } = require('../services/mcpOauthNotice');
    const body = bodyOf({ grantId: 31, userId: 7, username: 'staff.person', email: 'staff.person@outside.example.test', clientId: 'https://ai.example.test/c.json', clientName: 'Example AI', redirectUri: 'https://ai.example.test/cb', host: 'app.example.test', levels: ['read', 'write'] });
    expect(body).toContain('What it may do: read, write (it may change records inside YisraCase without asking each time: no sending, no deleting, no settings)');
    expect(bodyOf({ grantId: 31, userId: 7, username: 'staff.person', clientId: 'x', clientName: 'y', redirectUri: 'z', host: 'app.example.test', levels: ['read'] })).not.toMatch(/change records/);
  });
});

describe('the /mcp gate: `write` is in a grant\'s levels only while the switch is on (resolveAccess)', () => {
  const HOST = 'app.example.test';
  const TOKEN = 'ycoa_' + 'W'.repeat(22);   // the shape of a token; never a real one
  const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
  let T;
  function makeDb(o = {}) {
    const held = o.held || ['read', 'write']; const roles = 'staff';
    const setting = 'setting' in o ? o.setting : '1';
    const d = {
      setting, settingReads: 0,
      async query(sql, params = []) {
        const f = String(sql).replace(/\s+/g, ' ').trim();
        if (f.startsWith('SELECT grant_id, (expires_at <= UTC_TIMESTAMP()) AS expired FROM mcp_tokens')) return [params[0] === sha(TOKEN) ? [{ grant_id: 41, expired: 0 }] : [], []];
        if (f.startsWith('SELECT g.*, c.client_id AS client_url, c.client_name FROM mcp_grants g')) return [[{ id: 41, user_id: 7, mcp_client_id: 3, resource: `https://${HOST}/mcp`, host: HOST, jwt_version: 1, revoked_at: null, client_url: 'https://ai.example.test/c.json', client_name: 'Example AI' }], []];
        if (f === 'SELECT user_auth, user_type FROM users WHERE user = ?') return [[{ user_auth: 'authorized' }], []];
        if (f === 'SELECT user, username, user_type, user_auth, roles FROM users WHERE user = ?') return [[{ user: 7, username: 'staff.person', user_type: 1, user_auth: 'authorized', roles }], []];
        if (f.startsWith('SELECT level FROM mcp_grant_levels WHERE grant_id = ? AND removed_at IS NULL')) return [held.map((level) => ({ level })), []];
        if (f.startsWith("SELECT id FROM mcp_grant_levels WHERE grant_id = ? AND level = 'write' AND removed_at IS NULL AND (expires_at > UTC_TIMESTAMP() OR (expires_at IS NULL AND level <> 'dev'))")) return [held.includes('write') ? [{ id: 9 }] : [], []];
        if (f === 'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)') {
          d.settingReads += 1;
          if (d.setting instanceof Error) throw d.setting;
          return [d.setting === undefined ? [] : [{ key: 'mcp_write_enabled', value: d.setting }], []];
        }
        throw new Error('unexpected SQL: ' + f.slice(0, 120));
      },
    };
    return d;
  }
  beforeEach(() => { process.env.JWT_VERSION = '1'; T = require('../services/mcpOauthTokens'); });
  afterEach(() => { delete process.env.JWT_VERSION; });
  const ask = (db) => T.resolveAccess(db, { token: TOKEN, host: HOST, mode: 'on' });

  test('on: the levels hold write; the switch is read on EVERY request, never kept', async () => {
    const db = makeDb();
    expect((await ask(db)).grant.levels).toEqual(['read', 'write']);
    expect((await ask(db)).grant.levels).toEqual(['read', 'write']);
    expect(db.settingReads).toBe(2);
    db.setting = '0';                                             // switched off between two requests
    expect((await ask(db)).grant.levels).toEqual(['read']);
    db.setting = '1';
    expect((await ask(db)).grant.levels).toEqual(['read', 'write']);
  });

  test.each([['absent', undefined], ['\'0\'', '0'], ['\'true\'', 'true'], ['\'su\'', 'su'], ['unreadable', new Error('settings table unreadable')]])(
    'the switch %s: the grant answers with its other levels, and write opens nothing', async (_n, setting) => {
      const r = await ask(makeDb({ setting }));
      expect([r.ok, r.grant.levels]).toEqual([true, ['read']]);
      const alone = await ask(makeDb({ setting, held: ['write'] }));
      expect([alone.ok, alone.grant.levels]).toEqual([true, []]);
    });

  test('a grant that does not hold the level: the switch is not read, and being on gives it nothing', async () => {
    const db = makeDb({ held: ['read'] });
    expect((await ask(db)).grant.levels).toEqual(['read']);
    expect(db.settingReads).toBe(0);
  });

  test('were the level taken off the shipped list, the switch could not bring it back', async () => {
    jest.spyOn(levels, 'isShipped').mockImplementation((l) => l === 'read');
    const db = makeDb();
    expect((await ask(db)).grant.levels).toEqual(['read']);
    expect(db.settingReads).toBe(0);
    expect(await T.writeState(db, { grantId: 41 })).toBe('not_shipped');
  });

  test('writeState names why, for the tool\'s refusal: live, off (held but switched off or unreadable), not_held', async () => {
    expect(await T.writeState(makeDb(), { grantId: 41 })).toBe('live');
    expect(await T.writeState(makeDb({ setting: '0' }), { grantId: 41 })).toBe('off');
    expect(await T.writeState(makeDb({ setting: new Error('x') }), { grantId: 41 })).toBe('off');
    expect(await T.writeState(makeDb({ held: ['read'] }), { grantId: 41 })).toBe('not_held');
    expect(await T.writeState(makeDb({ held: ['read'], setting: '0' }), { grantId: 41 })).toBe('not_held');
  });
});
