// tests/tenantDefaults.sweep.test.js
//
/**
 * Tenancy T8d-1 — a NEW 4LSG literal is a decision, not an accident.
 *
 * A source sweep over lib/, routes/, services/, startup/ and server.js for
 * the first firm's own values in CODE lines (comment lines are skipped): its
 * domain, its site, its name, its attorney's name, its second domain, its
 * built-in logo host, its two phone numbers, a credential id written as
 * `…CREDENTIAL_ID = <n>`, and a user id written as a default — a name ending
 * `_to`, `_user`, `user_id`, `assignee`, `_by`, `_provider` or `_with` set to a number above zero
 * (`dry_run_alert_to = 6,` — T8d-3; `appt_with = 1,` — T8d-4), or given as an object's
 * property (`appt_with: 1,`).
 *
 * A line that carries one is fine when the literal is handed to
 * lib/tenantDefaults.js on that same line — implicitOnly( / implicitOrThrow( /
 * implicitElse( —
 * because then it answers the implicit tenant only. Every OTHER line is listed
 * below, by file, as [hash, class, why]; the list is EXACT. A slice that adds a
 * literal fails here until it puts the literal behind the helper or adds its
 * row and says what it is:
 *
 *   C      platform by design (one value for the whole deployment)
 *   D      a comment at the end of a code line
 *   D2     static example / description / prompt text that names 4LSG — shown
 *          to staff or sent to a model for every tenant; not a default
 *   Ag     guarded: a named constant whose ONLY reader is an implicitOnly /
 *          implicitOrThrow call (asserted below — `id` is the constant)
 *   A-open a default or recipient NOT yet behind the helper: a second tenant
 *          would inherit it. T8d-3 closed the sixteen of T8d-1; the user-id
 *          shape it added found two more, in services/courtExecutor.js. They
 *          are counted by the last test: closing one means deleting its row.
 *
 * A row is the first 10 hex of sha256(trimmed line): the list then holds no
 * second copy of any address or number. On a failure the test prints each
 * unlisted line with its hash.
 *
 * WHAT THIS IS NOT. It finds the literals it knows the shape of. A bare number
 * used as a user or credential id under another name (or in an object literal,
 * `to: 6`, or a catalog `default: 6`), a new domain, or a value
 * built from parts passes — the inventory behind this list was read by hand
 * (local/2026-12-24_TEN_T8D1_INVENTORY.md), and the next one must be too.
 *
 * Run: npx jest tests/tenantDefaults.sweep.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${e.name}`;
    if (e.isDirectory()) out.push(...walk(rel));
    else if (e.name.endsWith('.js')) out.push(rel);
  }
  return out;
}
const FILES = [...['lib', 'routes', 'services', 'startup'].flatMap(walk), 'server.js'].sort();

const LITERAL = /4lsg|legalsolutions\.group|Legal Solutions Group|Sandweiss|metrodetroit|iili\.io|559-?2400|417-?9800|CREDENTIAL_ID\s*=\s*\d|(?:_to|_user|user_id|assignee|_by|_provider|_with)\s*[=:]\s*[1-9]\d*\s*[,;)]/i;
const GUARD = /\bimplicit(Only|OrThrow|Else)\(/;
const isCommentLine = (l) => /^\s*(\/\/|\*|\/\*)/.test(l);
const hashOf = (line) => crypto.createHash('sha256').update(line.trim()).digest('hex').slice(0, 10);
const linesOf = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n');

/** file → [[hash, trimmed line], …] for every unguarded literal line. */
function found() {
  const out = {};
  for (const rel of FILES) {
    for (const l of linesOf(rel)) {
      if (isCommentLine(l) || !LITERAL.test(l) || GUARD.test(l)) continue;
      (out[rel] = out[rel] || []).push([hashOf(l), l.trim()]);
    }
  }
  return out;
}

const EXAMPLE = 'a function\'s catalog text (__meta example / description / default) in the automations editor';
const PROMPT = 'an example inside the summariser\'s prompt';
const ALLOWED = {
  'lib/aiPrompts/commsSummary.js': [
    ['fa351d7333', 'D2', PROMPT], ['4a6291679f', 'D2', PROMPT], ['8c0712aeb3', 'D2', PROMPT], ['af97f2e2ad', 'D2', PROMPT],
  ],
  'lib/internal_functions/communication.js': [
    ['9d3f2d8d54', 'D2', EXAMPLE], ['748bbd4325', 'D2', EXAMPLE], ['3713745cc0', 'D2', EXAMPLE], ['6b7a562503', 'D2', EXAMPLE],
  ],
  'lib/internal_functions/court.js': [
    ['5494b5c19f', 'D2', EXAMPLE], ['927eaff926', 'D2', EXAMPLE],
  ],
  'lib/internal_functions/emailAttachments.js': [['d272a9be4f', 'D2', EXAMPLE], ['8687fea6cc', 'D2', EXAMPLE]],
  'lib/internal_functions/followupDigest.js': [['da6981fe14', 'D2', EXAMPLE]],
  'lib/internal_functions/forwarding.js': [
    ['68d842e76e', 'D2', EXAMPLE], ['9d3f2d8d54', 'D2', EXAMPLE], ['b637da770b', 'D2', EXAMPLE], ['20c5a8d5fb', 'D2', EXAMPLE],
  ],
  'lib/internal_functions/reports.js': [['ec62c4963c', 'D2', EXAMPLE], ['1441d403c9', 'D2', EXAMPLE]],
  'lib/internal_functions/tasks.js': [['e3ba9f43cb', 'D2', EXAMPLE]],
  'lib/internal_functions/trackingCheck.js': [['37645688ae', 'D2', EXAMPLE], ['0d8600a8d4', 'D2', EXAMPLE]],
  'lib/internal_functions/trustee.js': [
    ['2b460d162f', 'D2', EXAMPLE], ['966ebc87f8', 'D2', EXAMPLE],
  ],
  'lib/internal_functions/users.js': [['0fafd098ec', 'D', 'an example in a trailing comment'], ['f07da8ab2f', 'D', 'an example in a trailing comment']],
  'lib/reportSchema/manifest.js': [['75dcb95381', 'D2', 'an example in a column note Casey reads']],
  'lib/requestIdempotency.js': [['648fb938fa', 'C', 'the largest user id an idempotency key can carry — a bound, nobody\'s id']],
  'lib/tenant.js': [['3f385227e4', 'C', 'the implicit tenant\'s own slug — the registry\'s name for tenant 1']],
  'lib/uiConfigShape.js': [['884d3d9284', 'C', 'the most entries a visible_to list may hold — a cap, nobody\'s id']],
  'routes/api.oauth.js': [['8f296cb3aa', 'D2', 'an example in the error an admin reads when app_url is unset']],
  'routes/api.temp.clio.js': [['0c15e7151e', 'Ag', 'the pinned credential row', 'PINNED_CREDENTIAL_ID']],
  'routes/pages.js': [['861d7e9a94', 'D2', 'the GET /api greeting']],
  'routes/videoLanding.js': [
    ['8d1899cc20', 'Ag', 'the firm\'s head icons', 'FIRM_HEAD_ICONS'], ['3e4c50072a', 'Ag', 'the same constant, line 2'], ['eab9a2df58', 'Ag', 'the same constant, line 3'],
    ['8a104d9137', 'Ag', 'the firm\'s header', 'FIRM_HEADER_HTML'], ['3ae162c13f', 'Ag', 'the same constant, line 2'], ['4cab20a1d5', 'Ag', 'the same constant, line 3'],
  ],
  'services/commsSummaryGround.js': [
    ['1b75b1e687', 'D', 'an example in a trailing comment'], ['fc718b19b2', 'D', 'an example in a trailing comment'], ['fc8548018e', 'D', 'an example in a trailing comment'],
  ],
  'services/courtExecutor.js': [
    ['cbaa901068', 'A-open', 'court events: the provider whose calendar a court event blocks — a users.user of 4LSG\'s'],
    ['2489f407c5', 'A-open', 'Show Cause reminder task: the assignee when billing_tasks_to is unset — a users.user of 4LSG\'s'],
    ['388cda907b', 'A-open', 'the 341 meeting the court pipeline books: appt_with 1, a users.user of 4LSG\'s — the court flow is that firm\'s and stays (ref/plans.md, "Left by tenancy T8d-4")'],
  ],
  'services/emailIngestService.js': [['179eb5dafd', 'Ag', 'the implicit tenant\'s default domain set', 'IMPLICIT_DEFAULT']],
  'services/esignService.js': [['439021d3e6', 'C', 'the longest e-sign provider name stored — a length, nobody\'s id']],
  'services/platform/provisionTenant.js': [['74112f6955', 'C', 'the users row provisioning seeds for the platform operator in every NEW tenant\'s database — not a default, and no user of 4LSG\'s']],
};
const CLASSES = ['C', 'D', 'D2', 'Ag', 'A-open'];

test('every 4LSG literal in a code line is behind lib/tenantDefaults or is a classified row — the list is exact', () => {
  const seen = found();
  const unlisted = [];
  const gone = [];
  for (const rel of new Set([...Object.keys(seen), ...Object.keys(ALLOWED)])) {
    const have = (seen[rel] || []).map(([h]) => h).sort();
    const want = (ALLOWED[rel] || []).map(([h]) => h).sort();
    for (const [h, line] of seen[rel] || []) {
      if (have.filter((x) => x === h).length > want.filter((x) => x === h).length) unlisted.push(`${rel}  ${h}  ${line.slice(0, 140)}`);
    }
    for (const h of new Set(want)) {
      if (want.filter((x) => x === h).length > have.filter((x) => x === h).length) gone.push(`${rel}  ${h}`);
    }
  }
  // unlisted: put the literal behind implicitOnly / implicitOrThrow, or add its row; gone: delete the row
  expect({ unlisted: [...new Set(unlisted)], gone }).toEqual({ unlisted: [], gone: [] });
});

test('every row has a known class and says why', () => {
  for (const [rel, rows] of Object.entries(ALLOWED)) {
    expect(FILES).toContain(rel);
    for (const [h, cls, why] of rows) {
      expect([rel, h, CLASSES.includes(cls)]).toEqual([rel, h, true]);
      expect([rel, h, typeof why === 'string' && why.length > 8]).toEqual([rel, h, true]);
    }
  }
});

test('a guarded constant (Ag) is read ONLY on lines that hand it to implicitOnly / implicitOrThrow', () => {
  let checked = 0;
  for (const [rel, rows] of Object.entries(ALLOWED)) {
    for (const [h, cls, , id] of rows) {
      if (cls !== 'Ag' || !id) continue;
      const word = new RegExp(`\\b${id}\\b`);
      const code = linesOf(rel).filter((l) => !isCommentLine(l) && word.test(l));
      const decl = code.filter((l) => new RegExp(`^const ${id}\\s*=`).test(l));
      expect([rel, id, decl.length, decl.map(hashOf)]).toEqual([rel, id, 1, [h]]);
      const readers = code.filter((l) => !decl.includes(l));
      // a reader may also sit in a message built AFTER the guarded call on the implicit tenant's path:
      // those lines are listed here, exactly
      const unguarded = readers.filter((l) => !GUARD.test(l)).map((l) => l.trim());
      expect([rel, id, readers.length > 0, unguarded]).toEqual([rel, id, true, UNGUARDED_READERS[`${rel}:${id}`] || []]);
      checked += 1;
    }
  }
  expect(checked).toBe(4);
});

// The Clio proxy names the pinned id in diagnostics that run only AFTER the guarded auth call
// returned without a header — i.e. on the implicit tenant's path (any other tenant has thrown).
const DIAG = (n) => [
  '[PINNED_CREDENTIAL_ID]',
  'if (!row) return { reason: `Credential ${PINNED_CREDENTIAL_ID} not found.` };',
  'return { reason: `Credential ${PINNED_CREDENTIAL_ID} is type=${row.type}, expected oauth2.`, credential: row };',
  'return { reason: `Credential ${PINNED_CREDENTIAL_ID} oauth_status=${row.oauth_status}. Re-authorize at /connections.html.`, credential: row };',
  'reason: `Credential ${PINNED_CREDENTIAL_ID} yielded no auth header — token refresh failed or URL fell outside allowed_urls. See server logs for the [credentialInjection] warning.`,',
].slice(0, n);
const UNGUARDED_READERS = {
  'routes/api.temp.clio.js:PINNED_CREDENTIAL_ID': DIAG(5),
};

test('the sweep sees what it claims to: a planted literal is found, a guarded one and a comment are not', () => {
  const probe = (line) => !isCommentLine(line) && LITERAL.test(line) && !GUARD.test(line);
  expect(probe("const u = cfg('app_url') || 'https://app.4lsg.com';")).toBe(true);
  expect(probe("const n = cfg('firm_name') || 'Legal Solutions Group';")).toBe(true);
  expect(probe('const DEFAULT_CREDENTIAL_ID = 11;')).toBe(true);
  // T8d-3: a user id as a default
  expect(probe('    dry_run_alert_to = 6,                  // someone')).toBe(true);
  expect(probe('const { assignee = 12 } = params;')).toBe(false);   // not followed by , ; or ) — the shape has limits
  expect(probe('function f(reviewed_by = 3) {')).toBe(true);
  expect(probe('let ALERT_USER = 41;')).toBe(true);
  // T8d-4: the same as an object's property
  expect(probe('          appt_with: 1,')).toBe(true);
  expect(probe('  assigned_to: 22 }')).toBe(false);                 // not followed by , ; or )
  expect(probe('          appt_with: 0,')).toBe(false);
  expect(probe('    sent_by = 0,')).toBe(false);                    // 0 is the automations pseudo-user, nobody's own
  expect(probe("    dry_run_alert_to = implicitOnly(6, 'dry_run_alert_to'),")).toBe(false);
  expect(probe("    debug_email_to = implicitElse('x@4lsg.com', 'email_it', () => cfg('email_it')),")).toBe(false);
  expect(probe("const u = cfg('app_url') || implicitOrThrow('https://app.4lsg.com', 'app_url');")).toBe(false);
  expect(probe("  // the firm's host is 4lsg.com")).toBe(false);
  expect(probe("const u = cfg('app_url');")).toBe(false);
});

test('open rows are counted: closing one means deleting its row here', () => {
  const open = Object.entries(ALLOWED).flatMap(([rel, rows]) => rows.filter(([, c]) => c === 'A-open').map(([h]) => `${rel}:${h}`));
  expect(open).toHaveLength(3);
});
