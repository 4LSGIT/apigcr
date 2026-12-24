// tests/firmZone.sweep.test.js
//
/**
 * THE FIRM'S TIME ZONE HAS ONE SOURCE (tenancy T8d-2) — a permanent sweep.
 *
 * lib/firmTime.js firmTz() answers the zone of the tenant the code works
 * for. Anything else that names a zone under lib/ routes/ services/ startup/
 * and server.js gives EVERY tenant the same zone, so this suite fails on:
 *   - a read of env FIRM_TIMEZONE (or the env var's name in a string), and
 *   - a time-zone name in any string or template literal (an IANA
 *     `Region/City` name or a POSIX-style EST5EDT),
 * outside the rows of ALLOW below, each classified with its reason. A new
 * hit is a decision: call firmTz(), or add a row and say why. A row whose
 * code is gone fails too — delete it in the same commit.
 *
 * It reads TOKENS, not text (@babel/parser, which jest itself runs on), so a
 * comment never counts and a string always does.
 *
 * WHAT IT CANNOT SEE is pinned by hand in UNSEEN: a zone carried as a number
 * or a label rather than a name. Those rows assert the code is still there,
 * so the list cannot outlive what it lists.
 *
 * GREEN ONLY ON THE THREE CALL-SITE LANES TOGETHER (2b, 2c, 2d): on any one
 * of them alone the other lanes' files still read the env var.
 *
 * Run:  npx jest --maxWorkers=2 tests/firmZone.sweep.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { parse } = require('@babel/parser');

const ROOT = path.join(__dirname, '..');
function walk(dir) {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : e.name.endsWith('.js') ? [`${dir}/${e.name}`] : []));
}
const FILES = [...['lib', 'routes', 'services', 'startup'].flatMap(walk), 'server.js'].sort();

const ZONE = /\b(?:America|US|Asia|Europe|Africa|Australia|Pacific|Atlantic|Indian|Antarctica|Etc)\/[A-Za-z_][A-Za-z_+\-0-9/]*|\b(?:EST5EDT|CST6CDT|MST7MDT|PST8PDT)\b/g;

/** { 'file | what': count } — what is a zone name, ENV (the identifier FIRM_TIMEZONE in code) or ENVNAME (it, inside a string). */
function scan(files) {
  const hits = {};
  const add = (rel, what) => { const k = `${rel} | ${what}`; hits[k] = (hits[k] || 0) + 1; };
  for (const rel of files) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    if (!/FIRM_TIMEZONE|[A-Z][a-z]+\/[A-Z]|[ECMP]ST\d[ECMP]DT/.test(src)) continue;   // cheap pre-filter: nothing to tokenize for
    const ast = parse(src, { sourceType: 'script', tokens: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true });
    for (const t of ast.tokens) {
      const label = t.type && t.type.label;
      if (label === 'name' && t.value === 'FIRM_TIMEZONE') add(rel, 'ENV');
      if ((label === 'string' || label === 'template') && typeof t.value === 'string') {
        for (const z of t.value.match(ZONE) || []) add(rel, z);
        for (let i = 0; i < (t.value.match(/FIRM_TIMEZONE/g) || []).length; i++) add(rel, 'ENVNAME');
      }
    }
  }
  return hits;
}

// class: 'accessor' — the one home; 'registry' — the key's descriptors;
// 'prose' — text shown to a person or a model, not a zone the code computes in.
// SQL has no class: a statement takes the zone as a bound parameter (firmTz()).
const ALLOW = [
  ['lib/firmTime.js', 'ENV', 1, 'accessor', 'the one read of the env var — the implicit tenant\'s fallback'],
  ['lib/firmTime.js', 'America/Detroit', 1, 'accessor', 'DEFAULT_ZONE — the implicit tenant\'s last resort, the literal every site used to default to'],
  ['lib/firmConfig.js', 'ENVNAME', 1, 'registry', 'REGISTRY.firm_timezone.env'],
  ['lib/settingsRegistry.js', 'ENVNAME', 1, 'registry', 'the firm_timezone entry\'s env'],
  ['lib/settingsRegistry.js', 'America/Chicago', 1, 'registry', 'the validator\'s message gives an example name'],
  ['lib/internal_functions/timing.js', 'America/Detroit', 2, 'prose', 'the wait_until_time step\'s two editor examples of a zone to type; its default is firmTz() and its help text says "the firm\'s time zone"'],
  ['lib/reportSchema/manifest.js', 'America/Detroit', 2, 'prose', 'column notes for report authors and Casey ("normally …")'],
  ['lib/reportSchema/manifest.js', 'ENVNAME', 2, 'prose', 'the same notes'],
  ['services/casey/tools/sql_read.js', 'America/Detroit', 1, 'prose', 'the tool description, built at load; the zone a chat really uses is in its context block (casey/loop.js, firmTz())'],
];

// A firm zone the scan cannot see. [file, the code, how many times, why it stays]
const UNSEEN = [
  ['routes/functions.js', 'const estOffset = -4;', 1, 'out of the arc: before a tenant outside US Eastern — GET /date computes Eastern time from a fixed offset'],
  ['services/emailAttachmentNotice.js', "+ ' ET'", 2, 'out of the arc: before a tenant outside US Eastern — the notice labels its times "ET"'],
];

const CLASSES = ['accessor', 'registry', 'prose'];

test('the scanner sees what it must and ignores what it must', () => {
  const tmp = path.join(require('os').tmpdir(), `firmZoneSweep-${process.pid}.js`);
  const rel = path.relative(ROOT, tmp);
  fs.writeFileSync(tmp, [
    "// process.env.FIRM_TIMEZONE and 'America/Detroit' in a comment",
    "/* 'EST5EDT' */",
    "const a = process.env.FIRM_TIMEZONE || 'America/Detroit';",
    "const b = `CONVERT_TZ(NOW(), 'UTC', 'America/New_York') ${a} and EST5EDT`;",
    "const c = \"set FIRM_TIMEZONE\"; const d = 'Asia/Jerusalem'; const e = 'a/b'; const f = 'utc'; const g = /America\\/Detroit/;",
  ].join('\n'));
  try {
    expect(scan([rel])).toEqual({
      [`${rel} | ENV`]: 1, [`${rel} | America/Detroit`]: 1, [`${rel} | America/New_York`]: 1, [`${rel} | EST5EDT`]: 1,
      [`${rel} | ENVNAME`]: 1, [`${rel} | Asia/Jerusalem`]: 1,
    });
  } finally {
    fs.unlinkSync(tmp);
  }
});

test('no env read and no zone name outside the accessor and the classified rows', () => {
  expect(FILES.length).toBeGreaterThan(400);
  const want = Object.fromEntries(ALLOW.map(([file, what, n]) => [`${file} | ${what}`, n]));
  expect(Object.keys(want)).toHaveLength(ALLOW.length);                 // no row twice
  expect(scan(FILES)).toEqual(want);
});

test('every row has a class and a reason', () => {
  for (const [file, what, n, cls, why] of ALLOW) {
    expect([file, what, CLASSES.includes(cls), Number.isInteger(n) && n > 0, typeof why === 'string' && why.length > 10]).toEqual([file, what, true, true, true]);
  }
});

test('the env var is read in one file', () => {
  expect(ALLOW.filter(([, what]) => what === 'ENV').map(([file]) => file)).toEqual(['lib/firmTime.js']);
});

test('what the scan cannot see is still there, as often as listed', () => {
  for (const [file, code, n, why] of UNSEEN) {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
    expect([file, code, src.split(code).length - 1]).toEqual([file, code, n]);
    expect(why).toMatch(/^out of the arc: before a tenant outside US Eastern/);
  }
});
