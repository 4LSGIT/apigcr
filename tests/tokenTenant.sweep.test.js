// tests/tokenTenant.sweep.test.js
//
/**
 * Tenancy T6 — source pins. The behaviour is proven in tokenTenant.test.js,
 * tokenTenant.sites.test.js and tokenTenant.chain.test.js; this file keeps
 * the NEXT edit honest: a new mint, verify or MAC that never heard of the
 * tenant claim fails here, by name, before it ships.
 *
 * It reads lib/, routes/ and services/ (every .js file, recursively) and
 * strips comments before matching, so a comment can neither satisfy nor trip
 * a pin.
 *
 * Mutation-checked by jest exit code (T6 report).
 * Run: npx jest tests/tokenTenant.sweep.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const DIRS = ['lib', 'routes', 'services'];

function walk(dir, out = []) {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) walk(rel, out);
    else if (e.name.endsWith('.js')) out.push(rel);
  }
  return out;
}

/** Source without comments. Strings are kept (a quoted '//' inside a string survives: only `//` after whitespace or line start, or after `;`/`,`/`{`/`)` + space, is a comment here). */
function code(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ''))
    .replace(/(^|[\s;,{})])\/\/[^\n]*/g, '$1');
}

const FILES = DIRS.flatMap((d) => walk(d)).sort();
const SRC = new Map(FILES.map((f) => [f, code(f)]));
const MODULE = 'lib/tokenTenant.js';

/** Every call `name(` in a file's code, with its balanced-parenthesis text and line. */
function calls(src, name) {
  const out = [];
  const re = new RegExp(`${name.replace(/\./g, '\\.')}\\(`, 'g');
  let m;
  while ((m = re.exec(src))) {
    if (/[\w$.]/.test(src[m.index - 1] || '')) continue;                 // part of a longer name
    let depth = 0;
    let j = m.index + m[0].length - 1;
    for (; j < src.length; j++) {
      if (src[j] === '(') depth++;
      else if (src[j] === ')' && --depth === 0) break;
    }
    out.push({ text: src.slice(m.index, j + 1), line: src.slice(0, m.index).split('\n').length, end: j + 1 });
  }
  return out;
}
const everywhere = (name) => FILES.flatMap((f) => calls(SRC.get(f), name).map((c) => ({ file: f, ...c })));
const where = (list) => list.map((c) => `${c.file}`).sort();

describe('the sweep reads what it thinks it reads', () => {
  test('hundreds of files, the module among them, and comments are gone', () => {
    expect(FILES.length).toBeGreaterThan(300);
    expect(FILES).toContain(MODULE);
    expect(fs.readFileSync(path.join(ROOT, MODULE), 'utf8')).toMatch(/JEST_WORKER_ID[\s\S]*JEST_WORKER_ID/);   // raw: header + code
    expect(code(MODULE).match(/JEST_WORKER_ID/g)).toHaveLength(1);                                                              // code only
  });
});

describe('who asks whether jest is running (lib/, routes/, services/, startup/, server.js)', () => {
  // The EXACT list, each with why. A new file here is a new branch production
  // code takes only under test: it fails this until it is named, with a reason.
  // The request-tenant allowance has ONE home (lib/tokenTenant.js ofHolder);
  // lib/doorbellTenant.js held a second copy of it until the T7 review.
  const ASKERS = {
    'lib/appBuild.js': 'never lazy-open the platform pool under jest (refreshMinBuild)',
    'lib/firmConfig.js': 'never lazy-open a pool under jest (refresh)',
    'lib/guardedFetch.js': 'under jest the send is handed to global.fetch and no resolver is asked; the judging is the same code. Its test seams exist only under jest',
    'lib/healthProbe.js': 'never lazy-open the platform pool under jest (the probe answers down)',
    'lib/platformDb.js': 'the _test seam (who owns the alert sink, for a test) exists only under jest',
    'lib/processAlertMeta.js': 'NODE_ENV as the environment LABEL on an alert; no branch',
    'lib/publicHosts.js': 'never lazy-open a pool under jest (refresh)',
    'lib/tenant.js': 'the no-ambient tally stays off under jest; the _test seam exists only under jest',
    'lib/tenantDb.js': 'the _test seam (look at the retired pools now, read the counts) exists only under jest',
    'lib/tenantRegistry.js': 'never lazy-open the control-plane pool under jest (a load fails instead)',
    'lib/tokenTenant.js': 'the one request-tenant allowance (ofHolder)',
  };
  const WIDE = [...FILES, ...walk('startup'), 'server.js'].sort();

  test('exactly these files spell JEST_WORKER_ID or NODE_ENV in code', () => {
    expect(WIDE).toEqual(expect.arrayContaining(['server.js', 'startup/init.js']));
    const askers = WIDE.filter((f) => /JEST_WORKER_ID|NODE_ENV/.test(code(f)));
    expect(askers).toEqual(Object.keys(ASKERS).sort());
    for (const why of Object.values(ASKERS)) expect(why.length).toBeGreaterThan(10);
  });

  test('none of them detects jest another way', () => {
    const other = WIDE.filter((f) => /typeof jest\b|global\.jest\b|globalThis\.jest\b|process\.env\.JEST_(?!WORKER_ID)/.test(code(f)));
    expect(other).toEqual([]);
  });

  test('the allowance "no tenant → the implicit one" is written in one file', () => {
    const copies = WIDE.filter((f) => /\.all\(\)\.length === 1\) return \w+\.implicit\(\)/.test(code(f)));
    expect(copies).toEqual([MODULE]);
  });
});

describe('the claim has one owner', () => {
  test('no file but lib/tokenTenant.js spells the claim', () => {
    const offenders = FILES.filter((f) => f !== MODULE)
      .filter((f) => /\.tn\b|['"`]tn['"`]|\btn\s*:|\[\s*['"`]tn/.test(SRC.get(f)));
    expect(offenders).toEqual([]);
  });

  test('the module spells it once, as CLAIM, and never reads the ambient tenant', () => {
    const src = SRC.get(MODULE);
    expect(src.match(/['"`]tn['"`]/g)).toHaveLength(1);
    expect(src).toMatch(/const CLAIM = 'tn';/);
    expect(src).not.toMatch(/\.current\(|currentOrOnly|\.must\(|AsyncLocalStorage/);
  });

  test('the jest allowance: ONE guard expression, read by ONE function, which both entries call', () => {
    const src = SRC.get(MODULE);
    expect(src.match(/JEST_WORKER_ID/g)).toHaveLength(1);
    expect(src.match(/NODE_ENV/g)).toHaveLength(1);
    expect(src.match(/\bUNDER_JEST\b/g)).toHaveLength(2);                       // its definition, and ofHolder()
    const resolve = src.slice(src.indexOf('function ofHolder('), src.indexOf('function ofArgument('));
    expect(resolve).toMatch(/if \(UNDER_JEST && tenants\.all\(\)\.length === 1\) return tenants\.implicit\(\);/);
    for (const fn of ['ofArgument', 'ofRequest', 'forVerify']) {
      const body = src.slice(src.indexOf(`function ${fn}(`)).split('\n}\n')[0];
      expect([fn, /const t = ofHolder\(/.test(body)]).toEqual([fn, true]);
    }
    expect(calls(src, 'ofHolder')).toHaveLength(4);                             // the definition + those three
    const holder = src.slice(src.indexOf('function ofHolder(')).split('\n}\n')[0];
    expect(holder).not.toMatch(/console\./);                                    // the exported resolver says nothing
    expect(src).not.toMatch(/_test|Date\.now|new Date/);                         // no seam, no clock, no cutoff
  });

  test('exactly these files use the module', () => {
    const users = FILES.filter((f) => f !== MODULE && /tokenTenant/.test(SRC.get(f)));
    expect(users).toEqual([
      'lib/apiKeys.js',            // T4: ofHolder only — whose api_keys table a key is looked up in, minted in
      'lib/auth.jwtOrApiKey.js', 'lib/auth.requireAuth.js', 'lib/auth.superuser.js',
      'lib/doorbellTenant.js',     // T7: ofHolder only — a request's tenant where no token is judged
      'lib/mcpInternalToken.js',   // MCP OAuth P1b-5: the 120-second token of a connection's own loopback read
      'lib/rateLimiter.js',        // T4: ofHolder only — tenantKey(req, key), the tenant of a throttle bucket
      'lib/uploadTicket.js',
      'routes/api.documents.js', 'routes/api.impersonation.js', 'routes/auth.login.js', 'routes/booking.js', 'services/clientUploadKeyService.js', 'services/portalAuthService.js',
    ]);
  });

  test('no caller softens a resolution: no `||`, `??` or ambient read beside a tokenTenant call', () => {
    const soft = [];
    for (const f of FILES) {
      if (f === MODULE) continue;
      SRC.get(f).split('\n').forEach((line, i) => {
        if (!/tokenTenant(['"]\))?\.\w+\(/.test(line)) return;
        if (/\|\||\?\?|\.current\(|currentOrOnly|\.must\(|implicit\(\)/.test(line)) soft.push(`${f}:${i + 1}`);
      });
    }
    expect(soft).toEqual([]);
  });
});

describe('the pins below match `jwt.sign(` / `jwt.verify(` literally — so the binding is pinned too', () => {
  // server.js and startup/ are read as well: a token minted or checked there would be outside lib/ routes/ services/.
  const WIDER = [...FILES, 'server.js', ...walk('startup')];
  const wide = (f) => (SRC.has(f) ? SRC.get(f) : code(f));

  test('exactly these files load jsonwebtoken, each as `const jwt = require(…)`', () => {
    const users = WIDER.filter((f) => /jsonwebtoken/.test(wide(f))).sort();
    expect(users).toEqual([
      'lib/auth.jwtOrApiKey.js', 'lib/auth.requireAuth.js', 'lib/auth.superuser.js', 'lib/mcpInternalToken.js',
      'routes/api.impersonation.js', 'routes/auth.login.js', 'services/portalAuthService.js',
    ]);
    for (const f of users) {
      const src = wide(f);
      expect([f, src.match(/jsonwebtoken/g).length]).toEqual([f, 1]);                         // one require, nothing lazy
      expect([f, /^const jwt = require\((['"])jsonwebtoken\1\);$/m.test(src)]).toEqual([f, true]);
    }
  });

  test('`jwt` is never destructured, renamed, handed on or indexed — every use is jwt.sign / jwt.verify / jwt.decode', () => {
    for (const f of WIDER.filter((x) => /jsonwebtoken/.test(wide(x)))) {
      const src = wide(f);
      const uses = src.match(/(?<![\w$.'"`-])jwt\b(?![\w'"`-])(?!\s*=\s*require)[^\n]{0,12}/g) || [];
      const odd = uses.filter((u) => !/^jwt\.(sign|verify|decode)\(/.test(u));
      expect([f, odd]).toEqual([f, []]);
    }
  });

  test('no file signs or verifies through another name (sign( / verify( / decode( imported from jsonwebtoken)', () => {
    const offenders = WIDER.filter((f) => /\{[^}]*\b(sign|verify|decode)\b[^}]*\}\s*=\s*require\((['"])jsonwebtoken\2\)/.test(wide(f))
      || /require\((['"])jsonwebtoken\1\)\s*\.\s*\w+/.test(wide(f)));
    expect(offenders).toEqual([]);
  });

  test('server.js and startup/ read no JWT_SECRET and load no jsonwebtoken', () => {
    const outside = ['server.js', ...walk('startup')];
    expect(outside.length).toBeGreaterThan(3);
    expect(outside.filter((f) => /JWT_SECRET|jsonwebtoken|createHmac/.test(code(f)))).toEqual([]);
  });
});

describe('every mint is stamped and expires', () => {
  const signs = everywhere('jwt.sign');

  test('the six mints, where they are', () => {
    expect(where(signs)).toEqual([
      'lib/auth.superuser.js', 'lib/mcpInternalToken.js', 'routes/api.impersonation.js', 'routes/api.impersonation.js',
      'routes/auth.login.js', 'services/portalAuthService.js',
    ]);
  });

  test.each(signs.map((s) => [`${s.file}:${s.line}`, s]))('%s signs a stamped payload', (_at, s) => {
    expect(s.text).toMatch(/^jwt\.sign\(\s*tokenTenant\.stamp\(/);
  });

  test.each(signs.map((s) => [`${s.file}:${s.line}`, s]))('%s carries an expiry', (_at, s) => {
    expect(/\bexpiresIn\s*:/.test(s.text) || /\bexp\s*:/.test(s.text)).toBe(true);
  });

  test('the stamp\'s tenant is the request\'s or the function\'s argument — resolved by the module', () => {
    const stamps = everywhere('tokenTenant.stamp');
    expect(stamps).toHaveLength(6);
    const tenantArg = (s) => {
      // what follows the payload object's closing brace
      const m = /\}\s*,\s*([^)]*\)?)\s*\)$/.exec(s.text.replace(/\s+/g, ' '));
      return m && m[1].trim();
    };
    expect(stamps.map((s) => [s.file, tenantArg(s)]).sort()).toEqual([
      ['lib/auth.superuser.js', 'tokenTenant.ofArgument(tenant)'],
      ['lib/mcpInternalToken.js', 'tokenTenant.ofArgument(tenant)'],
      ['routes/api.impersonation.js', 'tokenTenant.ofRequest(req)'],
      ['routes/api.impersonation.js', 'tokenTenant.ofRequest(req)'],
      ['routes/auth.login.js', 'tokenTenant.ofRequest(req)'],
      ['services/portalAuthService.js', 'tokenOwner'],
    ]);
    expect(SRC.get('services/portalAuthService.js')).toMatch(/const tokenOwner = tokenTenant\.ofArgument\(tenant\);\s*\n\s*const resolved = await resolveIdentifier/);
  });
});

describe('every verify is checked', () => {
  const verifies = everywhere('jwt.verify');

  test('the four verifies, where they are', () => {
    expect(where(verifies)).toEqual([
      'lib/auth.jwtOrApiKey.js', 'lib/auth.requireAuth.js', 'lib/auth.requireAuth.js', 'lib/auth.superuser.js',
    ]);
  });

  test.each(verifies.map((v) => [`${v.file}:${v.line}`, v]))('%s: the claim is checked before the payload is used', (_at, v) => {
    const src = SRC.get(v.file);
    // the next statements, up to the first use of the payload's other claims
    const after = src.slice(v.end, v.end + 400);
    const checkAt = after.search(/tokenTenant\.(checkRequest|check)\(/);
    expect(checkAt).toBeGreaterThanOrEqual(0);
    const firstUse = after.search(/\b(payload|p)\.(aud|sub|user_auth|ver|roles|username)\b/);
    expect(firstUse).toBeGreaterThan(checkAt);
    // a refusal leaves at once
    expect(after.slice(checkAt, checkAt + 120)).toMatch(/\)\)\s*(return fail\(\);|throw new Error\(['"]tenant['"]\);|return false;)/);
  });

  test('jwt.decode: one site, and it reads a header the verify middleware already accepted', () => {
    const decodes = everywhere('jwt.decode');
    expect(where(decodes)).toEqual(['routes/api.impersonation.js']);
    const src = SRC.get('routes/api.impersonation.js');
    // the definition, and its two callers: the mode and exit routes, both behind jwtOrApiKey
    expect(calls(src, 'bearerPayload').map((c) => c.line)).toHaveLength(3);
    expect(src).toMatch(/const viewAsControl = \[markViewAsControl, jwtOrApiKey, requireViewAsSession\];/);
    const routeOf = (line) => src.split('\n').slice(0, line).reverse().find((l) => /^router\.(get|post)\(/.test(l));
    expect(calls(src, 'bearerPayload').slice(1).map((c) => routeOf(c.line).replace(/, async.*$/, ''))).toEqual([
      "router.post('/api/impersonation/mode', ...viewAsControl",
      "router.post('/api/impersonation/exit', ...viewAsControl",
    ]);
  });
});

describe('every function that takes a tenant is handed one by its callers', () => {
  const allCalls = (name) => everywhere(name).filter((c) => !new RegExp(`function\\s+${name.split('.').pop()}\\($`).test(SRC.get(c.file).slice(0, SRC.get(c.file).indexOf(c.text) + name.length + 1).slice(-(name.length + 10))));

  test('verifyElevationToken: ten callers, each passing its request\'s or its ctx\'s tenant; elevationPasswordVersion: one', () => {
    const cs = allCalls('verifyElevationToken').filter((c) => !/^verifyElevationToken\(token, userId, tenant\)$/.test(c.text));
    expect(cs.map((c) => [c.file, c.text.replace(/\s+/g, ' ').split(',').pop().trim()]).sort()).toEqual([
      ['lib/auth.superuser.js', 'req.tenant)'],
      ['routes/api.appSettings.js', 'req.tenant)'],
      ['routes/api.codeBox.js', 'req.tenant)'],
      ['routes/api.mail.js', 'req.tenant)'],
      ['routes/api.mail.js', 'req.tenant)'],
      ['routes/api.mailboxes.js', 'req.tenant)'],
      ['routes/api.mcpOauthConnections.js', 'req.tenant)'],
      ['routes/api.phoneComms.js', 'req.tenant)'],
      ['services/casey/loop.js', 'tenant)'],
      ['services/casey/tools/whoami.js', 'ctx.tenant)'],
    ]);
    // The same token, asked WHICH password it was checked against (the AI-app consent). Both go through the one verify.
    const at = allCalls('elevationPasswordVersion').filter((c) => !/^elevationPasswordVersion\(token, userId, tenant\)$/.test(c.text));
    expect(at.map((c) => [c.file, c.text.replace(/\s+/g, ' ').split(',').pop().trim()])).toEqual([['routes/api.mcpOauthConsent.js', 'req.tenant)']]);
    const su = SRC.get('lib/auth.superuser.js');
    expect(su.match(/elevationPayload\(token, userId, tenant\)/g)).toHaveLength(4);   // its definition, and the three that ask it
  });

  test('Casey\'s ctx carries the request\'s tenant from both builders, and the turn hands it to the context block', () => {
    expect(SRC.get('services/casey/tools/index.js')).toMatch(/function ctxFromRequest\(req, via = 'tool-test'\) \{\s*return \{\s*db: req\.db,\s*auth: req\.auth,\s*tenant: req\.tenant,/);
    expect(SRC.get('routes/mcp.js')).toMatch(/function toolCtx\(req\) \{\s*return \{\s*db: req\.db, app: req\.app, auth: req\.auth, tenant: req\.tenant,/);
    expect(SRC.get('services/casey/loop.js')).toMatch(/contextBlock\(\{ auth, headers: ctx\.headers, tenant: ctx\.tenant,/);
    expect(SRC.get('services/casey/loop.js')).toMatch(/function contextBlock\(\{ auth, headers, tenant, now, context \}\)/);
  });

  test('mintElevationToken, verifyPin, the upload ticket and the booking signature: every caller names req.tenant', () => {
    expect(allCalls('mintElevationToken').filter((c) => c.file !== 'lib/auth.superuser.js').map((c) => [c.file, c.text]))
      .toEqual([['routes/admin.elevate.js', 'mintElevationToken(req.auth.userId, req.tenant, passwordVersion)']]);
    expect(everywhere('portalAuth.verifyPin').map((c) => [c.file, /\btenant: req\.tenant,?\s*\}\)$/.test(c.text)]))
      .toEqual([['routes/portal.auth.js', true]]);
    expect(everywhere('tickets.sign').map((c) => [c.file, /\}, undefined, ticketOwner\)$/.test(c.text)])).toEqual([['routes/api.documents.js', true]]);
    // …and upload-link settles that tenant as its handler's FIRST statement, before the provider is asked for anything
    expect(SRC.get('routes/api.documents.js')).toMatch(
      /router\.post\('\/api\/documents\/upload-link', jwtOrApiKey, async \(req, res\) => \{\s*try \{\s*const ticketOwner = require\('\.\.\/lib\/tokenTenant'\)\.ofRequest\(req\);/);
    // the elevation is minted before its audit row is written
    const elevate = SRC.get('routes/admin.elevate.js');
    expect(elevate.indexOf('const token = mintElevationToken(req.auth.userId, req.tenant, passwordVersion);')).toBeGreaterThan(0);
    expect(elevate.indexOf('const token = mintElevationToken(req.auth.userId, req.tenant, passwordVersion);')).toBeLessThan(elevate.indexOf("status: 'elevated'"));
    expect(everywhere('tickets.verify').map((c) => [c.file, c.text])).toEqual([['routes/api.documents.js', 'tickets.verify(b.ticket, req.tenant)']]);
    const booking = SRC.get('routes/booking.js');
    expect(calls(booking, 'signTs').map((c) => c.text).sort()).toEqual(['signTs(ts, owner)', 'signTs(ts, req.tenant)', 'signTs(ts, tenant)']);
    expect(calls(booking, 'sigValid').map((c) => c.text).sort()).toEqual(['sigValid(ts, body.sig, req.tenant)', 'sigValid(ts, sig, tenant)']);
  });
});

describe('MACs keyed on the app secret', () => {
  // A MAC keyed on JWT_SECRET is the same for every tenant unless the tenant is in the signed bytes.
  const REASONS = {
    'lib/uploadTicket.js': 'a bearer the browser carries back — the tenant is in the signed bytes (macInput)',
    'routes/booking.js': 'a bearer the browser carries back — the tenant is in the signed bytes (macInput)',
    'services/portalAuthService.js': 'pin_hash: compared with a row read through the tenant\'s own database handle; never presented across tenants',
    'services/videoService.js': 'ip_hash: stored in the tenant\'s own database to group views; never a credential',
  };

  test('exactly these four files key an HMAC on JWT_SECRET', () => {
    const users = FILES.filter((f) => /createHmac\(/.test(SRC.get(f)) && /JWT_SECRET/.test(SRC.get(f)));
    expect(users).toEqual(Object.keys(REASONS).sort());
  });

  test('the two bearers sign tokenTenant.macInput, and accept the old shape only through legacyAllowed', () => {
    for (const f of ['lib/uploadTicket.js', 'routes/booking.js']) {
      const src = SRC.get(f);
      expect([f, calls(src, 'tokenTenant.macInput').length]).toEqual([f, 1]);
      expect([f, calls(src, 'tokenTenant.legacyAllowed').length]).toEqual([f, 1]);
      expect([f, calls(src, 'tokenTenant.forVerify').length]).toEqual([f, 1]);
      expect([f, calls(src, 'tokenTenant.ofArgument').length]).toEqual([f, 1]);
    }
    expect(SRC.get('lib/uploadTicket.js')).toMatch(/&& !\(tokenTenant\.legacyAllowed\(owner\) && _same\(sig, _hmac\(p\)\)\)\) throw bad\('bad signature'\);/);
    expect(SRC.get('routes/booking.js')).toMatch(/return tokenTenant\.legacyAllowed\(owner\) && sameHex\(hmacHex\(String\(ts\)\), sig\);/);
  });

  test('the two stored hashes do not use the module (unchanged by T6)', () => {
    expect(SRC.get('services/videoService.js')).not.toMatch(/tokenTenant/);
    const portal = SRC.get('services/portalAuthService.js');
    const hashPin = portal.slice(portal.indexOf('function hashPin('), portal.indexOf('function hashPin(') + 200);
    expect(hashPin).toMatch(/createHmac\('sha256', process\.env\.JWT_SECRET\)\.update\(String\(pin\)\)/);
  });

  test('no other file in lib/ routes/ services/ reads JWT_SECRET', () => {
    const readers = FILES.filter((f) => /JWT_SECRET/.test(SRC.get(f)));
    expect(readers).toEqual([
      'lib/auth.jwtOrApiKey.js', 'lib/auth.requireAuth.js', 'lib/auth.superuser.js', 'lib/mcpInternalToken.js', 'lib/uploadTicket.js',
      'routes/api.impersonation.js', 'routes/auth.login.js', 'routes/booking.js',
      'services/portalAuthService.js', 'services/videoService.js',
    ]);
  });
});
