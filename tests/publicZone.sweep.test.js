// tests/publicZone.sweep.test.js
//
/**
 * Tenancy T8d-3 lane D — no page names a time zone of its own.
 *
 * The firm's zone reaches the browser from the server (GET /api/firm-data
 * `firmTimezone`, null when the firm has none set; a public page's own
 * endpoint for the pages outside the shell). A zone literal in a page is a
 * fallback, and a fallback zone is ANOTHER firm's wall clock shown as this
 * one's: 14 readers did `firmTimezone || 'America/Detroit'` and three sites
 * held a fixed zone. The rule now: firmZone() / firmZoneOpts() in
 * public/scripts.js for the shell, the same null in each pane, and with no
 * zone the page says so (UTC named in the text, or a "not set" state).
 *
 * WHAT FAILS HERE: under public/ (html, js; vendor bundles excluded), a line
 * holding
 *   - an IANA-style zone name in a string ('America/…', 'US/Eastern', …),
 *   - a POSIX zone rule (EST5EDT, CST6CDT, MST7MDT, PST8PDT),
 *   - a UTC (or GMT / Etc/… / fixed-offset) fallback in any spelling: `|| 'UTC'`,
 *     `?? 'UTC'`, a ternary's `: 'UTC'` arm,
 *   - a fixed offset given as a zone ('Etc/GMT+5', 'UTC-5', timeZone: '+05:00'),
 * unless the ALLOW table lists that file with the exact count and a reason.
 * `timeZone: 'UTC'` spelled outright is not a fallback and passes: it is how a
 * page shows an instant it has no firm zone for, with the name in the text.
 *
 * A row here is a decision, not a convenience: say why the zone is not the
 * firm's. Run: npx jest tests/publicZone.sweep.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const PUBLIC = path.join(__dirname, '..', 'public');

const ZONE = /(?:Africa|America|Antarctica|Arctic|Asia|Atlantic|Australia|Europe|Indian|Pacific|US|Canada|Etc)\/[A-Z][A-Za-z_]+/;
const POSIX = /\b(?:EST5EDT|CST6CDT|MST7MDT|PST8PDT)\b/;
const UTCISH = "['\"`](?:UTC|GMT|Z|Etc\\/[A-Za-z0-9+_-]+|(?:UTC|GMT)?[+-]\\d{1,2}(?::?\\d{2})?)['\"`]";
// `||` and `??` before a UTC-ish string; and a ternary's else-arm (`? … : 'UTC'` with no other colon between, so
// `timeZone: 'UTC'` inside an object literal is not one).
const FALLBACK = new RegExp('(?:\\|\\||\\?\\?)\\s*' + UTCISH + '|\\?(?!\\?)[^:;?\\n]*:\\s*' + UTCISH);
// a fixed offset handed over as the zone itself
const OFFSET = /['"`](?:UTC|GMT)[+-]\d{1,2}(?::?\d{2})?['"`]|\b(?:timeZone|zone)\s*:\s*['"`][+-]\d{1,2}(?::?\d{2})?['"`]/;
const BAD = (line) => ZONE.test(line) || POSIX.test(line) || FALLBACK.test(line) || OFFSET.test(line);

// file → { count, why }. The count is exact: one more literal in a listed file fails.
const ALLOW = {
  'book.html': { count: 1, why: 'the page\'s endpoint (GET /api/book/:slug/config) returns no zone yet — the next commit of this slice adds firm_tz and removes this row' },
  'manage.html': { count: 1, why: 'the page\'s endpoint (GET /api/m/:token) returns no zone yet — the next commit of this slice adds firm_tz and removes this row' },
  'js/yc-custom-fields.js': { count: 3, why: 'a comment recording a measurement (browser-local vs UTC date parsing); no zone is passed to anything' },
};

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { if (e.name !== 'vendor') walk(p, out); }
    else if (/\.(html|js)$/.test(e.name) && !/\.min\.js$/.test(e.name)) out.push(p);
  }
  return out;
}

function hits() {
  const found = {};
  for (const file of walk(PUBLIC)) {
    const rel = path.relative(PUBLIC, file).split(path.sep).join('/');
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      if (BAD(line)) (found[rel] = found[rel] || []).push(`${i + 1}: ${line.trim().slice(0, 140)}`);
    });
  }
  return found;
}

describe('public/ names no time zone of its own', () => {
  const found = hits();

  test('the sweep reads the pages (it is not vacuous)', () => {
    const files = walk(PUBLIC).map((f) => path.relative(PUBLIC, f).split(path.sep).join('/'));
    expect(files.length).toBeGreaterThan(120);
    for (const f of ['index.html', 'scripts.js', 'comms.html', 'tasks.html', 'forms/contact-form.html', 'forms/liveHost.html', 'book.html']) expect(files).toContain(f);
  });

  test('the patterns catch what they are for', () => {
    for (const bad of [
      `const tz = fd.firmTimezone || 'America/Detroit';`,
      `var FIRM_TZ = "America/New_York";`,
      'timeZone: `Europe/London`',
      `zone: 'US/Eastern'`,
      `TZ = 'EST5EDT'`,
      `timeZone: tz || 'UTC'`,
      `timeZone: tz||"UTC"`,
      `zone || 'Etc/UTC'`,
      `zone || 'GMT'`,
      `const tz = (P.firmData && P.firmData.firmTimezone) ?? 'UTC';`,
      `tz??"UTC"`,
      `timeZone: z ? z : 'UTC'`,
      `const zone = firmTz() ? firmTz() : "Etc/UTC";`,
      `new Date().toLocaleString("en-US", { timeZone: "Etc/GMT+5" })`,
      `timeZone: 'UTC-5'`,
      `zone: 'GMT+2'`,
      `timeZone: '-05:00'`,
      `zone: "+0200"`,
      `tz || '-05:00'`,
    ]) expect([bad, BAD(bad)]).toEqual([bad, true]);
    for (const fine of [
      `{ ...o, timeZone: 'UTC', timeZoneName: 'short' }`,
      `const tz = (P.firmData && P.firmData.firmTimezone) || null;`,
      `href="/api/America"`,
      `// shown in UTC`,
      `return z ? { ...o, timeZone: z } : { ...o, timeZone: 'UTC', timeZoneName: 'short' };`,
      `const s = ok ? 'yes' : 'no'; const o = { timeZone: 'UTC' };`,
      `label: '+1'`,
      `const sign = n < 0 ? '-' : '+';`,
    ]) expect([fine, BAD(fine)]).toEqual([fine, false]);
  });

  test('no zone literal and no UTC fallback outside the allow list', () => {
    const unlisted = Object.fromEntries(Object.entries(found).filter(([f]) => !ALLOW[f]));
    expect(unlisted).toEqual({});
  });

  test('each allowed file holds exactly the count its row gives, and says why', () => {
    for (const [file, row] of Object.entries(ALLOW)) {
      expect([file, (found[file] || []).length]).toEqual([file, row.count]);
      expect(row.why.length).toBeGreaterThan(30);
    }
  });

  test('the shell starts with no zone and takes the server\'s answer or null — and every pane reads null, not a default', () => {
    const read = (f) => fs.readFileSync(path.join(PUBLIC, f), 'utf8');
    const shell = read('index.html');
    expect(shell).toContain('settings: {}, firmTimezone: null, denied: []');
    expect(shell).toContain('window.firmData.firmTimezone = data.firmTimezone || null;');
    // every reader of the field: followed by `|| null` / `?? null`, a plain test, or nothing
    for (const f of walk(PUBLIC)) {
      const src = fs.readFileSync(f, 'utf8');
      for (const m of src.matchAll(/firmTimezone\)?\s*(?:\|\||\?\?)\s*([^;,\n]{1,30})/g)) {
        expect([path.relative(PUBLIC, f), m[1].trim().replace(/[\s;].*$/, '')]).toEqual([path.relative(PUBLIC, f), 'null']);
      }
    }
  });
});
