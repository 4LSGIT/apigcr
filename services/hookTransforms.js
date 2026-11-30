// services/hookTransforms.js
//
/**
 * Hook Transforms — Pure Transform Function Library
 * services/hookTransforms.js
 *
 * Each transform is a pure function: (value, ...args) => newValue
 * Used by the mapper engine (hookMapper.js) in both rule-level
 * transforms arrays and inline {{path|transform}} pipes.
 *
 * Usage:
 *   const { applyTransform, applyChain } = require('./hookTransforms');
 *   const result = applyTransform('uppercase', 'hello');        // → 'HELLO'
 *   const result = applyChain('hello world', ['trim', 'uppercase']); // → 'HELLO WORLD'
 */

const { DateTime } = require('luxon');

// ─────────────────────────────────────────────────────────────
// TRANSFORM REGISTRY
// ─────────────────────────────────────────────────────────────

const transforms = {};

// ── Text ──

transforms.lowercase = (v) => (typeof v === 'string' ? v.toLowerCase() : v);

transforms.uppercase = (v) => (typeof v === 'string' ? v.toUpperCase() : v);

transforms.capitalize = (v) => {
  if (typeof v !== 'string') return v;
  return v.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
};

transforms.cap_first = (v) => {
  if (typeof v !== 'string' || !v.length) return v;
  return v.charAt(0).toUpperCase() + v.slice(1);
};

transforms.trim = (v) => (typeof v === 'string' ? v.trim() : v);

transforms.slug = (v) => {
  if (typeof v !== 'string') return v;
  return v.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
};

// ── Extraction ──

transforms.between = (v, start, end) => {
  if (typeof v !== 'string') return v;
  const s = v.indexOf(start);
  if (s === -1) return '';
  const after = s + start.length;
  const e = v.indexOf(end, after);
  if (e === -1) return v.slice(after);
  return v.slice(after, e);
};

transforms.before = (v, delimiter) => {
  if (typeof v !== 'string') return v;
  const i = v.indexOf(delimiter);
  return i === -1 ? v : v.slice(0, i);
};

transforms.after = (v, delimiter) => {
  if (typeof v !== 'string') return v;
  const i = v.indexOf(delimiter);
  return i === -1 ? v : v.slice(i + delimiter.length);
};

transforms.regex = (v, pattern) => {
  if (typeof v !== 'string') return v;
  try {
    const match = v.match(new RegExp(pattern));
    // Return first capture group if present, else full match
    return match ? (match[1] !== undefined ? match[1] : match[0]) : '';
  } catch {
    return '';
  }
};

// ── Manipulation ──

transforms.split = (v, delimiter, index) => {
  if (typeof v !== 'string') return v;
  const parts = v.split(delimiter);
  const i = parseInt(index, 10);
  return isNaN(i) ? parts : (parts[i] ?? '');
};

transforms.replace = (v, find, replacement) => {
  if (typeof v !== 'string') return v;
  // Replace all occurrences
  return v.split(find).join(replacement ?? '');
};

transforms.prefix = (v, str) => {
  if (v == null || v === '') return v;
  return String(str ?? '') + String(v);
};

transforms.suffix = (v, str) => {
  if (v == null || v === '') return v;
  return String(v) + String(str ?? '');
};

transforms.join = (v, delimiter) => {
  if (!Array.isArray(v)) return v;
  return v.join(delimiter ?? ', ');
};

transforms.at = (v, index) => {
  const i = parseInt(index, 10);
  if (Array.isArray(v)) return v[i] ?? null;
  if (v && typeof v === 'object') return v[index] ?? null;
  return v;
};

// ── Formatting ──

transforms.digits_only = (v) => {
  if (typeof v !== 'string' && typeof v !== 'number') return v;
  return String(v).replace(/\D/g, '');
};

transforms.phone = (v) => {
  const d = String(v ?? '').replace(/\D/g, '');
  if (d.length === 10) return `(${d.slice(0, 3)}) ${d.slice(3, 6)}-${d.slice(6)}`;
  if (d.length === 11 && d[0] === '1') return `(${d.slice(1, 4)}) ${d.slice(4, 7)}-${d.slice(7)}`;
  return v;
};

// One date parser for date / tz / date_add. ISO, SQL, RFC 2822 and HTTP as
// before, plus the US calendar shape the court notices carry ("12/15/2026",
// "3/1/26") — the ONE widening (AUTO_UI T1, 2026-11-30): before it, a court
// date fed to `date:` passed through unformatted. No live mapper rule used a
// date transform when it landed (checked: the five mapper hooks and the seven
// mapper email rules run regex / trim only). `opts` are luxon's (zone).
const DATE_ONLY_RE = /^\s*(\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}\/\d{2,4})\s*$/;
function _parseDateTime(v, opts) {
  const s = String(v).trim();
  let dt = DateTime.fromISO(s, opts);
  if (!dt.isValid) dt = DateTime.fromSQL(s, opts);
  if (!dt.isValid) dt = DateTime.fromRFC2822(s, opts);
  if (!dt.isValid) dt = DateTime.fromHTTP(s, opts);
  if (!dt.isValid) dt = DateTime.fromFormat(s, 'M/d/yyyy', opts);
  if (!dt.isValid) dt = DateTime.fromFormat(s, 'M/d/yy', opts);
  return dt;
}

transforms.date = (v, format) => {
  if (!v || !format) return v;
  try {
    const dt = _parseDateTime(v);
    if (!dt.isValid) return v;
    return dt.toFormat(format);
  } catch {
    return v;
  }
};

transforms.tz = (v, zone) => {
  if (!v || !zone) return v;
  try {
    const dt = _parseDateTime(v, { zone: 'utc' });
    if (!dt.isValid) return v;
    return dt.setZone(zone).toISO();
  } catch {
    return v;
  }
};

// ── Date arithmetic (AUTO_UI T1) ──
//
// date_add:N[:unit] — shift a date by N units (negative to go back). unit:
// days (default) | weeks | months | years | hours | minutes, singular accepted.
// A DATE-ONLY input ("2026-12-15", "12/15/2026") is shifted as a calendar day
// in UTC and comes back date-only, "yyyy-LL-dd" — never a datetime, and never
// a day off across a DST change (the live court workflows shift filed / 341
// dates this way). A datetime input comes back as an ISO datetime in the zone
// it carried. Anything unparseable, or a non-numeric N, passes through
// unchanged like the other date transforms — and so does a bare number or
// year ("12", "2026"), which luxon's lenient ISO parser would otherwise read
// as today at noon or Jan 1: only a date-only shape or a datetime (a 4-digit
// year AND a clock time) is shifted.
const DATE_UNITS = Object.freeze({
  minute: 'minutes', minutes: 'minutes', hour: 'hours', hours: 'hours',
  day: 'days', days: 'days', week: 'weeks', weeks: 'weeks',
  month: 'months', months: 'months', year: 'years', years: 'years',
});
transforms.date_add = (v, n, unit) => {
  if (v == null || v === '') return v;
  const amount = Number(n);
  if (!Number.isFinite(amount)) return v;
  const u = DATE_UNITS[String(unit ?? 'days').toLowerCase()];
  if (!u) return v;
  try {
    // setZone: a datetime keeps the offset it carried ("…Z", "…-05:00") rather
    // than being moved into the server's zone; one without an offset is read
    // in the server's zone (UTC in production).
    const str = String(v);
    const dateOnly = DATE_ONLY_RE.test(str);
    if (!dateOnly && !(/\d{4}/.test(str) && /\d{1,2}:\d{2}/.test(str))) return v;
    const dt = _parseDateTime(v, dateOnly ? { zone: 'utc' } : { setZone: true });
    if (!dt.isValid) return v;
    const shifted = dt.plus({ [u]: amount });
    return dateOnly ? shifted.toFormat('yyyy-LL-dd') : shifted.toISO();
  } catch {
    return v;
  }
};

// ── Tests → booleans / counts (AUTO_UI T1) ──
//
// For a decision flag a later evaluate_condition branches on: the live code
// steps compute "needEmailLookup = !matches && email" and the like.
// eq / ne compare as strings (a number param arrives as a string descriptor
// arg); null and undefined compare as ''.
transforms.eq = (v, other) => String(v == null ? '' : v) === String(other == null ? '' : other);
transforms.ne = (v, other) => String(v == null ? '' : v) !== String(other == null ? '' : other);
transforms.empty = (v) => v == null || v === '' || (Array.isArray(v) && v.length === 0)
  || (typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0);
transforms.not_empty = (v) => !transforms.empty(v);
transforms.length = (v) => {
  if (typeof v === 'string' || Array.isArray(v)) return v.length;
  if (v && typeof v === 'object') return Object.keys(v).length;
  return 0;   // numbers, booleans, null: nothing with a length
};

// ── Arithmetic, membership, lines, lookup (AUTO_UI T3, 2026-11-30) ──
//
// What the last code steps a transform step can replace needed: a counter
// (wf 27: rounds + 1), a validator against a fixed list (wf 38: the Clio
// command), a newline-separated TEXT column split into a list (wf 39:
// docs_missing), and a small lookup table (wf 42: template id → chapter).
//
// add:N        — v + N for a number or a numeric string; anything else — '',
//                blanks, null, booleans, arrays, text — passes through (chain
//                `number:0` first to coerce an unset counter to a start).
// in:A:B:C     — v itself when String(v) is one of the args, else '' (so a
//                following `required` fails the step on a value outside the
//                list — the validator pattern). Args carry spaces as written;
//                a literal ':' is '\:' (the descriptor parser's escape).
// lines        — a string → the array of its non-empty trimmed lines
//                (CRLF or LF). An array passes through; anything else → [].
// lookup:K=V:K2=V2 — the V whose K equals String(v), else ''. Pairs split at
//                the FIRST '=' (a value may contain '='); a key or value with
//                a ':' writes it '\:'. No default: chain `default:X` after.
transforms.add = (v, n) => {
  const numeric = typeof v === 'number' ? Number.isFinite(v)
    : (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)));
  const b = Number(n);
  if (!numeric || typeof n !== 'string' && typeof n !== 'number' || String(n).trim() === '' || !Number.isFinite(b)) return v;
  return Number(v) + b;
};

transforms.in = (v, ...list) => (list.some((x) => String(x) === String(v == null ? '' : v)) ? v : '');

transforms.lines = (v) => {
  if (Array.isArray(v)) return v;
  if (typeof v !== 'string') return [];
  return v.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
};

transforms.lookup = (v, ...pairs) => {
  const key = String(v == null ? '' : v);
  for (const p of pairs) {
    const i = String(p).indexOf('=');
    if (i < 0) continue;
    if (String(p).slice(0, i) === key) return String(p).slice(i + 1);
  }
  return '';
};

// number[:FALLBACK] — a number, or the input untouched when it is not numeric;
// with FALLBACK (AUTO_UI T3), that fallback instead for anything that is not a
// number or a numeric string — '', blanks, null, undefined, text, booleans,
// arrays — so "number:0" makes a counter start at 0 from an unset variable. No
// arg, or an EMPTY arg ("number:"), is the behaviour every live rule had
// (Number(v) when it is not NaN — Number('') and Number(null) are 0 there).
transforms.number = (v, fallback) => {
  const hasFallback = fallback !== undefined && fallback !== '';
  if (!hasFallback) {
    const n = Number(v);
    return isNaN(n) ? v : n;
  }
  const numeric = typeof v === 'number' ? Number.isFinite(v)
    : (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)));
  if (numeric) return Number(v);
  const f = Number(fallback);
  return isNaN(f) ? v : f;
};

transforms.boolean = (v) => {
  if (typeof v === 'boolean') return v;
  const s = String(v).toLowerCase().trim();
  if (s === 'true' || s === '1' || s === 'yes') return true;
  if (s === 'false' || s === '0' || s === 'no' || s === '') return false;
  return v;
};

// ── Fallbacks ──

transforms.default = (v, fallback) => {
  if (v == null || v === '') return fallback ?? '';
  return v;
};

transforms.required = (v) => {
  if (v == null || v === '') {
    throw new Error('Required field is missing or empty');
  }
  return v;
};


// ─────────────────────────────────────────────────────────────
// PARSER — parse "transformName:arg1:arg2" strings
// ─────────────────────────────────────────────────────────────

/**
 * Parse a transform descriptor string into { name, args }.
 * Format: "name" or "name:arg1:arg2:..."
 *
 * ESCAPING — the backslash escapes EXACTLY TWO characters, and nothing else:
 *
 *   \:   → a literal colon inside an arg   ("between:Name\::;"  → args ["Name:", ";"])
 *   \\   → a literal backslash             ("replace:\\:/"      → args ["\", "/"])
 *
 * Every OTHER backslash sequence is passed through with BOTH characters intact,
 * so regex escapes survive: "regex:(\d+)" yields the pattern (\d+), not (d+).
 *
 * This is deliberate and load-bearing. The previous implementation treated the
 * backslash as a universal escape and discarded it, which silently compiled
 * `regex:(\d+)` as `(d+)` — a valid regex that matches the letter "d". No throw,
 * no warning, just a plausible wrong answer. \d \w \s \b \. were all unusable,
 * which is why every regex in the live court-email pipeline is written with
 * character classes ([0-9], [^0-9]) instead. Do not "simplify" this back.
 *
 * A trailing lone backslash is emitted literally ("regex:\" → args ["\"]).
 *
 * @param {string} descriptor
 * @returns {{ name: string, args: string[] }}
 */
function parseTransformDescriptor(descriptor) {
  if (!descriptor || typeof descriptor !== 'string') {
    return { name: '', args: [] };
  }

  // Split on unescaped colons
  const parts = [];
  let current = '';
  for (let i = 0; i < descriptor.length; i++) {
    const ch = descriptor[i];

    if (ch === '\\' && i + 1 < descriptor.length) {
      const next = descriptor[i + 1];
      if (next === ':' || next === '\\') {
        // Real escape sequence — emit the escaped char, drop the backslash.
        current += next;
        i++;
      } else {
        // NOT an escape sequence. Keep the backslash; `next` is handled on the
        // following iteration, so "\d" stays "\d".
        current += ch;
      }
    } else if (ch === ':') {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);

  return {
    name: parts[0],
    args: parts.slice(1),
  };
}


// ─────────────────────────────────────────────────────────────
// PUBLIC API
// ─────────────────────────────────────────────────────────────

/**
 * Apply a single transform by descriptor string.
 * @param {string} descriptor  - e.g. "uppercase" or "date:yyyy-MM-dd"
 * @param {*} value
 * @returns {*}
 */
function applyTransform(descriptor, value) {
  const { name, args } = parseTransformDescriptor(descriptor);
  // Own names only: `transforms` is a plain object, so "constructor" or
  // "toString" would otherwise resolve through Object.prototype and RUN
  // (review of AUTO_UI T3, 2026-11-30 — latent since the kernel shipped).
  const fn = Object.prototype.hasOwnProperty.call(transforms, name) ? transforms[name] : null;
  if (typeof fn !== 'function') throw new Error(`Unknown transform: "${name}"`);
  return fn(value, ...args);
}

/**
 * Apply a chain of transforms in order.
 * @param {*} value
 * @param {string[]} chain  - array of descriptor strings
 * @returns {*}
 */
function applyChain(value, chain) {
  if (!Array.isArray(chain) || !chain.length) return value;
  let result = value;
  for (const descriptor of chain) {
    result = applyTransform(descriptor, result);
  }
  return result;
}

/**
 * List all available transform names (for UI/docs).
 * @returns {string[]}
 */
function listTransforms() {
  return Object.keys(transforms).sort();
}


module.exports = {
  applyTransform,
  applyChain,
  parseTransformDescriptor,
  listTransforms,
  // Expose registry for testing individual transforms
  transforms,
};