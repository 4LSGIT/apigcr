// tests/tenantLiteralOne.sweep.test.js
//
/**
 * Tenancy R0 — no code compares a tenant's id with the literal 1, and (H1)
 * none keeps a tenant's id as a number in a named constant.
 *
 * "Tenant 1" was three things at once: the environment-wired (implicit)
 * tenant, the platform operator, and the first row of the registry. Since R0
 * the wired tenant's id is lib/tenant.js `rules.IMPLICIT_ID` (env
 * IMPLICIT_TENANT_ID) and the platform tenant's is `rules.PLATFORM_ID`; a
 * site asks `tenant.implicit()` / `tenant.platform()` or reads the rule. A
 * new `tenant.id === 1` would be right today and wrong the day the firm is
 * tenant 3, with nothing to show it.
 *
 * Walked: every .js under lib/ routes/ services/ startup/, scripts/tenants.js
 * and the registry scripts (scripts/ycMaster*.js). Comment lines and trailing `//` comments are left out
 * (line by line: no block-comment regex — CLAUDE.md, the `/*` trap).
 * The allowlist names a file, the exact code and the reason; an entry that no
 * longer matches anything fails too, so the list cannot rot.
 *
 * Run: npx jest tests/tenantLiteralOne.sweep.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIRS = ['lib', 'routes', 'services', 'startup'];
const FILES = ['scripts/tenants.js', ...fs.readdirSync(path.join(ROOT, 'scripts')).filter((f) => /^ycMaster.*\.js$/.test(f)).map((f) => `scripts/${f}`)];

const PATTERNS = [
  // any `.id` compared with 1 for equality: no row id of this app is asked "are you 1"
  ['.id compared with 1', /\.id\s*(?:===|!==|==|!=)\s*1\b(?!\s*[.\d])/],
  ['1 compared with .id', /(?:^|[^\w.])1\s*(?:===|!==|==|!=)\s*[\w.$]*\.id\b/],
  // a name that says tenant, compared with 1
  ['a tenant id compared with 1', /\b[\w.$]*[Tt]enant[\w$]*(?:[iI]d|_id)\s*(?:===|!==|==|!=|<=|>)\s*1\b(?!\s*[.\d])/],
  ['1 compared with a tenant id', /(?:^|[^\w.])1\s*(?:===|!==|==|!=)\s*[\w.$]*[Tt]enant[\w$]*(?:[iI]d|_id)\b/],
  ['the token claim compared with 1', /\btn\s*(?:===|!==|==|!=)\s*1\b/],
  ['the implicit or platform id compared with 1', /\b(?:IMPLICIT_ID|implicitId|PLATFORM_ID|platformId)\s*(?:===|!==|==|!=|<=|>)\s*1\b/],
  ['byId(1)', /\bbyId\(\s*1\s*\)/],
  // the same question in other clothes
  ['Number(an id) compared with 1', /\bNumber\([^()]*\b(?:id|[\w$]*[Tt]enant[\w$]*)\)\s*(?:===|!==|==|!=)\s*1\b(?!\s*[.\d])/],
  ['a bare id compared with 1', /(?<![\w.$])id\s*(?:===|!==|==|!=)\s*1\b(?!\s*[.\d])/],
  ['a tenant id defaulted to 1 (|| or ??)', /(?:\.id|\b[\w.$]*[Tt]enant[\w$]*(?:[iI]d|_id)|\b(?:implicitId|platformId))\s*(?:\|\||\?\?)\s*1\b(?!\s*[.\d])/],
  ['.id above 1', /\.id\s*(?:>|<=)\s*1\b(?!\s*[.\d])/],
  ['.id below 2', /\.id\s*(?:<|>=)\s*2\b(?!\s*[.\d])/],
  ['a tenant id parameter or variable set to 1', /\b(?:[\w$]*[Tt]enant[\w$]*(?:[iI]d|_id)|implicitId|platformId)\s*=(?!=)\s*1\b(?!\s*[.\d])/],
  // H1: a NAMED CONSTANT that holds a tenant's id as a number, whatever the number. lib/roGrants.js had
  // `const ENV_TENANT_ID = 1` for "the implicit tenant": no comparison with a literal anywhere, so nothing above saw
  // it, and it stayed 1 when the wired tenant became 3. Caught: an upper-case name that says TENANT, IMPLICIT or
  // WIRED and ends in _ID, assigned a whole number. Not caught, on purpose: lib/tenant.js's `PLATFORM_ID = 1` (the
  // platform tenant IS 1, by definition) and its `IMPLICIT_ID = implicitIdFromEnv()` (asked, not written).
  ['a named constant holding a tenant id as a number', /\b[A-Z0-9_$]*(?:TENANT|IMPLICIT|WIRED)[A-Z0-9_$]*_ID\s*=(?!=)\s*\d+\b(?!\s*[.\d])/],
  ['SQL: tenant_id = 1', /\btenant_id`?\s*(?:=|<>|!=|IN\s*\()\s*1\b/i],
  ['SQL: tenants … id = 1', /tenants`?\s+WHERE\s+`?id`?\s*(?:=|<>|!=)\s*1\b/i],
];

// file → [[exact code that may stay, why]]
const ALLOW = {
  'services/platform/migrateTenants.js': [
    ['const PLATFORM_TENANT_ID = 1;', 'a copy of lib/tenant.js rules.PLATFORM_ID (the platform tenant is 1 by definition, not by environment); the file loads nothing but path, fs and crypto at module scope, and asks rules.IMPLICIT_ID lazily for the wired tenant'],
  ],
};

function walk(dir, out = []) {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) walk(rel, out);
    else if (e.name.endsWith('.js')) out.push(rel);
  }
  return out;
}

/** The code of a file, line by line, with comment lines and trailing `//` comments blanked (line numbers kept). */
function codeLines(src) {
  return src.split('\n').map((line) => {
    const t = line.trim();
    if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return '';
    return line.replace(/\s\/\/\s.*$/, '');
  });
}

function findings(rel, src) {
  const allowed = (ALLOW[rel] || []).map(([code]) => code);
  const out = [];
  codeLines(src).forEach((line, i) => {
    for (const [what, re] of PATTERNS) {
      if (re.test(line) && !allowed.some((code) => line.includes(code))) out.push(`${rel}:${i + 1} ${what}: ${line.trim().slice(0, 140)}`);
    }
  });
  return out;
}

describe('no tenant id is compared with a literal 1', () => {
  const files = [...DIRS.flatMap((d) => walk(d)), ...FILES].sort();

  test('the walk covers the tree', () => {
    expect(files.length).toBeGreaterThan(300);
    for (const must of ['lib/tenant.js', 'lib/tenantRegistry.js', 'lib/tokenTenant.js', 'lib/internal_functions/index.js', 'routes/admin.platform.js', 'services/platform/provisionTenant.js', 'services/platform/migrateTenants.js', 'startup/dbMaster.js', 'scripts/tenants.js', 'scripts/ycMasterCreate.js', 'scripts/ycMasterRenumber.js']) expect(files).toContain(must);
  });

  test('nothing in lib/ routes/ services/ startup/ scripts/tenants.js scripts/ycMaster*.js does', () => {
    const all = files.flatMap((rel) => findings(rel, fs.readFileSync(path.join(ROOT, rel), 'utf8')));
    expect(all).toEqual([]);
  });

  test('every allowlist entry still matches code that is there', () => {
    for (const [rel, list] of Object.entries(ALLOW)) {
      const lines = codeLines(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
      for (const [code, why] of list) {
        expect(typeof why === 'string' && why.length > 20).toBe(true);
        expect([rel, code, lines.some((l) => l.includes(code) && PATTERNS.some(([, re]) => re.test(l)))]).toEqual([rel, code, true]);
      }
    }
  });

  test('the patterns catch what they are for, and leave the neighbours alone', () => {
    const hit = (line) => findings('x.js', line).length > 0;
    for (const bad of [
      'if (tenant.id === 1) return;', 'if (req.tenant.id !== 1) throw x;', 'const first = t.id == 1;', 'return 1 === owner.id;',
      'if (tenantId === 1) {', 'if (row.tenant_id != 1) {', 'if (tenantId <= 1) problems.push(x);', 'if (h.tenant_id > 1) n += 1;', 'if (1 !== tenantId) {',
      'if (payload.tn === 1) ok();', 'if (rules.IMPLICIT_ID === 1) {', 'const p = tenant.byId(1);', 'const p = tenant.byId( 1 );',
      "await db.query('SELECT 1 FROM tenant_hosts WHERE tenant_id = 1');", 'send("DELETE FROM reg.tenants WHERE id <> 1");', "'… WHERE tenant_id IN (1, 2)'",
      'if (t.id === 1) go(); // the firm',
      'const row1 = rows.find((r) => Number(r.id) === 1);', 'if (Number(r.tenant_id) !== 1) continue;', 'if (Number(tenantId) == 1) x();',
      'if (id === 1) return wired;', 'rows.filter((r) => id !== 1)', 'const t = tenantId || 1;', 'const t = req.tenantId ?? 1;', 'const t = row.tenant_id || 1;', 'const who = owner.id ?? 1;', 'const i = implicitId ?? 1;',
      'if (t.id > 1) other();', 'if (t.id <= 1) wired();', 'if (t.id < 2) wired();', 'if (t.id >= 2) other();',
      'async function inspect(conn, { masterDb, implicitId = 1 }) {', 'function f(tenantId = 1) {', 'let tenant_id = 1;',
      'const ENV_TENANT_ID = 1;           // lib/tenant.js: the implicit tenant', 'const ENV_TENANT_ID = 3;', 'const WIRED_TENANT_ID = 3;', 'const IMPLICIT_ID = 1;', 'const FIRM_TENANT_ID=3;', 'let DEFAULT_TENANT_ID = 1;', 'const PLATFORM_TENANT_ID = 1;', 'const TENANT_ID = 2;',
    ]) expect([bad, hit(bad)]).toEqual([bad, true]);
    for (const fine of [
      '// if (tenant.id === 1) return;', ' * tenant.byId(1) is the platform tenant', 'const PLATFORM_ID = 1;', 'if (t.id === rules.IMPLICIT_ID) return;',
      'if (!Number.isSafeInteger(id) || id < 1) throw x;', 'if (tenants.length > 1) many();', 'if (rows.length === 1) one();', 'if (t.id === 10) x();', 'if (t.id === 1.5) x();',
      'if (tenant.id === implicitId) {', 'if (Number(r.id) === implicitId) {', 'if (Number(r.n) === 1) one();', 'if (id === 10) x();', 'if (c.id < 1) return null;', 'if (g.id >= 1) ok();', 'const n = count || 1;', 'const tenantIds = 1 + n;', 'const MAX_TENANTS_KEPT = 500;', 'const IMPLICIT_ID = implicitIdFromEnv();', 'const ENV_TENANT_ID = rules.IMPLICIT_ID;', 'if (id === ENV_TENANT_ID) x();', 'const TENANT_ID_MAX_LEN = 16;', 'const TENANT_IDLE_MS = 1000;', 'const ENV_TENANT_ID = 1.5;', 'if (x.tenantId === implicitId) {', 'function f(tenantId = implicit().id) {', 'if (uuid === 1) x();', 'if (t.id > 10) x();', "db.query('… WHERE tenant_id = ?', [id])", 'const n = byId(id);', 'go(); // tenant.id === 1 once',
    ]) expect([fine, hit(fine)]).toEqual([fine, false]);
  });
});
