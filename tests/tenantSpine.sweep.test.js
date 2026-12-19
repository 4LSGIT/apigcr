// tests/tenantSpine.sweep.test.js
//
/**
 * Tenancy P0, slice T1 — the spine ships DARK: nothing reads it yet.
 *
 * A source sweep over lib/, routes/, services/, startup/ and server.js
 * (startup/init.js runs at server load). The ambient (tenant.current() /
 * must()) and the by-tenant database handles can only be reached by requiring
 * lib/tenant or lib/tenantDb, so the first guard is the exact list of files
 * that do:
 *
 *   lib/tenant     ← lib/tenantDb.js, server.js
 *   lib/tenantDb   ← nobody
 *
 * and, inside those two, what they use: lib/tenantDb.js never reads the
 * ambient (it takes the tenant as an argument), and server.js calls
 * resolveHost once and run twice — it does not read current() / must().
 *
 * The second guard is the one handle that needs NO require: req.tenant. No
 * file under those directories reads a `.tenant` property, a ['tenant'] key,
 * or destructures `tenant` out of a request; server.js names req.tenant
 * exactly three times (the assignment and the two entries).
 *
 * A LATER SLICE THAT ADDS A CONSUMER EDITS THE LISTS BELOW, deliberately, in
 * the same commit. That is the point of the guard.
 *
 * Mutation-checked by jest exit code (T1 report).
 *
 * Run: npx jest tests/tenantSpine.sweep.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIRS = ['lib', 'routes', 'services', 'startup'];

// A require / import of a module whose last path segment is tenant or tenantDb.
const REQ = /(?:require|import)\s*\(\s*['"`]([^'"`]*\/)?(tenant|tenantDb)(?:\.js)?['"`]\s*\)/g;
// import … from '…/tenant'
const FROM = /from\s+['"`]([^'"`]*\/)?(tenant|tenantDb)(?:\.js)?['"`]/g;

const REQUIRERS = {
  tenant: ['lib/tenantDb.js', 'server.js'],
  tenantDb: [],
};

function walk(dir, out) {
  for (const ent of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    if (ent.name === 'node_modules') continue;
    const rel = dir + '/' + ent.name;
    if (ent.isDirectory()) walk(rel, out);
    else if (/\.(js|cjs|mjs)$/.test(ent.name)) out.push(rel);
  }
  return out;
}

// The handle that needs no require: a `.tenant` property, a ['tenant'] key, or
// `tenant` destructured out of a request.
const PROP = [
  /\.\s*tenant\b/,
  /\[\s*['"`]tenant['"`]\s*\]/,
  /\{[^{}]*\btenant\b[^{}]*\}\s*=\s*(?:req|request)\b/,
];
const propRead = (line) => PROP.some((re) => re.test(line));
const isCommentLine = (line) => /^\s*(\/\/|\*|\/\*)/.test(line);
// Files that may NAME req.tenant — in comments only (checked line by line).
const PROP_IN_COMMENTS_ONLY = ['lib/tenant.js'];

function sweep() {
  const files = [...DIRS.flatMap((d) => walk(d, [])), 'server.js'];
  const found = { tenant: [], tenantDb: [], prop: [] };
  for (const rel of files) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    if (rel !== 'server.js') {
      const commentsOnly = PROP_IN_COMMENTS_ONLY.includes(rel);
      src.split('\n').forEach((line, i) => {
        if (!propRead(line)) return;
        if (commentsOnly && isCommentLine(line)) return;
        found.prop.push(`${rel}:${i + 1}`);
      });
    }
    for (const re of [REQ, FROM]) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(src))) {
        if (!found[m[2]].includes(rel)) found[m[2]].push(rel);
      }
    }
  }
  return { files, found };
}

const { files, found } = sweep();

test('the sweep reads the tree it claims to (not an empty walk)', () => {
  expect(files.length).toBeGreaterThan(300);
  for (const must of ['lib/tenant.js', 'lib/tenantDb.js', 'lib/frontDoor.js', 'routes/api.hooks.js', 'services/hookService.js', 'startup/init.js', 'startup/db.js', 'server.js']) {
    expect(files).toContain(must);
  }
  // nested directories are walked
  expect(files.some((f) => f.split('/').length > 2)).toBe(true);
});

test('the patterns see every way of loading the module', () => {
  const hit = (s) => { REQ.lastIndex = 0; FROM.lastIndex = 0; return REQ.test(s) || FROM.test(s); };
  for (const s of [
    "require('./tenant')", 'require("../lib/tenant")', "require('../../lib/tenant.js')", "require( '../lib/tenantDb' )",
    'require(`../lib/tenant`)', "await import('../lib/tenant.js')", "import t from '../lib/tenantDb.js'",
  ]) expect(hit(s)).toBe(true);
  for (const s of ["require('./tenantish')", "require('../lib/multitenant')", "require('./tenants')", "'../lib/tenant'"]) {
    expect(hit(s)).toBe(false);
  }
});

test('lib/tenant is required by lib/tenantDb.js and server.js — and by nothing else', () => {
  expect(found.tenant.sort()).toEqual(REQUIRERS.tenant);
});

test('lib/tenantDb is required by nothing yet', () => {
  expect(found.tenantDb.sort()).toEqual(REQUIRERS.tenantDb);
});

test('the property patterns see every way of reading the tenant off a request', () => {
  for (const s of [
    'const t = req.tenant;', 'getDb(req.tenant)', 'request.tenant.id', 'ctx.req . tenant', "req['tenant']", 'req["tenant"]',
    'const { tenant } = req;', 'const { db, tenant: t } = req;', 'let { tenant, body } = request;', 'res.locals.tenant',
  ]) expect([s, propRead(s)]).toEqual([s, true]);
  for (const s of ["const tenant = require('./tenant');", 'tenant.run(t, fn)', 'x.tenants', 'x.tenantId', 'const { tenant } = opts;', "'req.tenants'"]) {
    expect([s, propRead(s)]).toEqual([s, false]);
  }
  expect(isCommentLine(' * run(req.tenant, …)')).toBe(true);
  expect(isCommentLine('  // req.tenant')).toBe(true);
  expect(isCommentLine('  x = req.tenant; // why')).toBe(false);
});

test('nothing under lib/ routes/ services/ startup/ reads req.tenant (or any .tenant property)', () => {
  expect(found.prop).toEqual([]);
  // the one file allowed to name it does, in comments — so the allowance is not dead
  const header = fs.readFileSync(path.join(ROOT, 'lib/tenant.js'), 'utf8').split('\n');
  expect(header.some((l) => isCommentLine(l) && propRead(l))).toBe(true);
});

test('lib/tenantDb.js never reads the ambient: the tenant is its argument', () => {
  const src = fs.readFileSync(path.join(ROOT, 'lib/tenantDb.js'), 'utf8');
  expect(src).not.toMatch(/\.(current|must)\s*\(/);
  expect(src.match(/tenants\.\w+/g).sort()).toEqual(['tenants.implicit', 'tenants.isTenant']);
});

test('server.js resolves once and enters twice; it reads no ambient and hands out no tenant database', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  const code = src.split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  expect(code.match(/\btenant\.\w+/g)).toEqual(['tenant.resolveHost', 'tenant.run', 'tenant.run']);
  // req.tenant: assigned once, handed to run twice — read by nothing else
  expect(code.match(/req\.tenant\b[^\n]*/g)).toEqual([
    'req.tenant = tenant.resolveHost(frontDoor.hostOf(req));',
    'req.tenant, next);',
    'req.tenant, next));',
  ]);
  expect(code).not.toMatch(/\.(current|must)\s*\(/);
  // req.db is still the one pool, assigned exactly as before
  expect(code.match(/req\.db\s*=[^;]*;/g)).toEqual(['req.db = db;']);
});
