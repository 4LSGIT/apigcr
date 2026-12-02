// services/esignPrefillLists.js
//
// ─────────────────────────────────────────────────────────────────────────────
// LIST SOURCES for `options`-type prefill rows (2026-12-02).
//
// An options row is LIST-valued: it feeds a dropdown on the document through
// the placement's options_key. Until now the list could only be typed at send
// time, and the one auto-computed list in the product (the post-filing fee
// agreement's first-payment dates) was hard-coded in sendingform-bk.html — so
// it existed on exactly one of the four ways a template gets sent, and when
// its window had passed it left the box empty (Dawn Sims, DZ8G0HYT).
//
// A row may now carry `list`, a small declarative spec resolved HERE, on the
// server, so every sender — the BK sending form, the generic Send for
// Signature page, the generate form, Casey / the API — gets the same list:
//
//   { source: 'dates',  from, count, step, weekdays_only, if_past, format }
//   { source: 'setting', key }          an app_settings value
//   { source: 'static',  options: [] }  a default list stored on the template
//
// Nothing here knows about bankruptcy. `from` is 'today' or ONE plain
// {{table.column}} placeholder in resolverService's language — any date
// column the expression resolvers can already reach, which is where a v3
// custom date field lands too. "First payment within 14 days of filing" is
//   { source:'dates', from:'{{cases.case_file_date}}', count:14, if_past:'today' }
//
// THE LIST IS A DEFAULT, NEVER A LOCK. resolvePrefills hands it to the form
// as the row's value; staff edit it like any other prefill and whatever the
// caller sends back wins (templateRenderService.resolveTemplateValues).
//
// ── dates semantics ──────────────────────────────────────────────────────────
//   anchor  = the `from` date, or today when from is 'today'
//   items   = anchor + i·step for i = 0..count (INCLUSIVE: "14 days" is the
//             anchor and the fourteen days after it), minus anything before
//             today, minus Sat/Sun when weekdays_only
//   if every item is already past, or `from` has no date on this record:
//             if_past 'today' → the same window re-anchored on today
//             if_past 'empty' → []  (staff type the list)
//   "today" is the FIRM's calendar date (FIRM_TZ), not the server's.
//   format  = resolverService's |date: token language (MM/DD/YYYY,
//             ddd, MMM D, YYYY, MMMM YYYY …) — one date language app-wide.
//
// ── setting semantics ────────────────────────────────────────────────────────
//   key is 'KEY' or 'KEY.field' (.name/.email/… on user settings), read
//   through lib/settingRefs — get_setting's gate: exact key, never a secret.
//   The value becomes a list by the first rule that applies:
//     1. a JSON array            → its items
//     2. more than one line      → one item per line
//     3. a single line           → comma-separated
//   (Items that contain commas need form 1 or 2.)
//   A missing/secret setting resolves to [] with the reason in the hint —
//   send-time softness matching expression resolvers; SAVE refuses it loudly
//   (esignTemplateService.assertPrefillRefsExist).
//
// Every source also returns a one-line HINT for the sending forms ("where did
// this list come from"), so an empty or re-anchored list explains itself.
// ─────────────────────────────────────────────────────────────────────────────

'use strict';

const { DateTime } = require('luxon');
const { FIRM_TZ } = require('./timezoneService');

const LIST_SOURCES = Object.freeze(['dates', 'setting', 'static']);
const DATE_STEPS   = Object.freeze(['day', 'week', 'month']);
const IF_PAST      = Object.freeze(['today', 'empty']);

/** Mirrors services/esign/placements.js: a dropdown holds at most 50 options
    of at most 100 characters. Checked at SAVE so the author hears about it,
    not the person sending three weeks later. */
const MAX_OPTIONS     = 50;
const OPTION_TEXT_MAX = 100;

const DEFAULT_DATE_FORMAT = 'MM/DD/YYYY';
/** Offered by the template editor; any |date: token string is accepted. */
const DATE_FORMAT_PRESETS = Object.freeze([
  'MM/DD/YYYY',
  'MMM D, YYYY',
  'ddd, MMM D, YYYY',
  'dddd, MMMM D, YYYY',
  'MMMM YYYY',
  'YYYY-MM-DD',
]);
const FORMAT_MAX = 40;

/** `from`: exactly one {{table.column}} — no modifiers, no surrounding text,
    so what comes back is the column's own value (see parseDateText). */
const FROM_EXPR_RE = /^\{\{\s*([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)\s*\}\}$/i;
/** 'KEY' or 'KEY.field' — lib/settingRefs PATH_RE's shape. */
const SETTING_PATH_RE = /^[A-Za-z0-9_-]+(?:\.[A-Za-z_]+)?$/;

function _err(message) {
  const err = new Error(message);
  err.code = 'ESIGN_BAD_PREFILL_SCHEMA';
  return err;
}

// ─────────────────────────────────────────────────────────────────────────────
// VALIDATION (pure)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Validate + normalize a row's `list` spec. Pure; throws
 * ESIGN_BAD_PREFILL_SCHEMA. null/undefined → null (a plain typed-at-send row).
 *
 * Called at template SAVE (esignTemplateService) and again at RESOLVE, because
 * POST /api/esign/resolve-prefills takes a caller-supplied schema that never
 * passed a save.
 *
 * @param {*} spec
 * @param {string} [where]  message prefix, e.g. 'prefill_schema[2] ("dates")'
 */
function normalizeListSpec(spec, where = 'list') {
  if (spec == null) return null;
  if (typeof spec !== 'object' || Array.isArray(spec)) {
    throw _err(`${where}.list must be an object.`);
  }
  if (!LIST_SOURCES.includes(spec.source)) {
    throw _err(`${where}.list.source "${spec.source}" is invalid (expected one of: ${LIST_SOURCES.join(', ')}).`);
  }

  if (spec.source === 'static') {
    if (!Array.isArray(spec.options)) throw _err(`${where}.list.options must be an array.`);
    const out = [];
    const seen = new Set();
    for (const o of spec.options) {
      const t = String(o == null ? '' : o).trim();
      if (!t || seen.has(t)) continue;
      if (t.length > OPTION_TEXT_MAX) {
        throw _err(`${where}.list.options: "${t.slice(0, 30)}…" is longer than ${OPTION_TEXT_MAX} characters.`);
      }
      seen.add(t);
      out.push(t);
    }
    if (!out.length) throw _err(`${where}.list.options needs at least one entry.`);
    if (out.length > MAX_OPTIONS) throw _err(`${where}.list.options has ${out.length} entries (max ${MAX_OPTIONS}).`);
    return { source: 'static', options: out };
  }

  if (spec.source === 'setting') {
    const key = String(spec.key == null ? '' : spec.key).trim();
    if (!SETTING_PATH_RE.test(key)) {
      throw _err(`${where}.list.key "${key}" is not a setting key (use KEY, or KEY.name / KEY.email on a user setting).`);
    }
    return { source: 'setting', key };
  }

  // ── dates ──
  const from = String(spec.from == null ? 'today' : spec.from).trim();
  if (from !== 'today' && !FROM_EXPR_RE.test(from)) {
    throw _err(
      `${where}.list.from must be "today" or one date field written {{table.column}} ` +
      `(for example {{cases.case_file_date}}), with no modifiers.`);
  }
  const step = spec.step == null ? 'day' : spec.step;
  if (!DATE_STEPS.includes(step)) {
    throw _err(`${where}.list.step "${step}" is invalid (expected one of: ${DATE_STEPS.join(', ')}).`);
  }
  const count = Number(spec.count);
  // count steps after the anchor, INCLUSIVE of the anchor → count + 1 items.
  if (!Number.isInteger(count) || count < 1 || count > MAX_OPTIONS - 1) {
    throw _err(`${where}.list.count must be a whole number from 1 to ${MAX_OPTIONS - 1} (a dropdown holds ${MAX_OPTIONS} options).`);
  }
  const ifPast = spec.if_past == null ? 'today' : spec.if_past;
  if (!IF_PAST.includes(ifPast)) {
    throw _err(`${where}.list.if_past "${ifPast}" is invalid (expected one of: ${IF_PAST.join(', ')}).`);
  }
  const format = String(spec.format == null || spec.format === '' ? DEFAULT_DATE_FORMAT : spec.format).trim();
  if (format.length > FORMAT_MAX || !/(D|MM|ddd)/.test(format)) {
    throw _err(
      `${where}.list.format "${format}" is not a date format — use tokens like ` +
      `MM/DD/YYYY, MMM D, YYYY or MMMM YYYY (at most ${FORMAT_MAX} characters).`);
  }
  const weekdaysOnly = Boolean(spec.weekdays_only);
  if (weekdaysOnly && step !== 'day') {
    throw _err(`${where}.list.weekdays_only only applies to step "day".`);
  }
  return { source: 'dates', from, count, step, weekdays_only: weekdaysOnly, if_past: ifPast, format };
}

/** {table, column} for a dates spec's `from` expression, or null for 'today'. */
function fromRef(spec) {
  if (!spec || spec.source !== 'dates' || spec.from === 'today') return null;
  const m = FROM_EXPR_RE.exec(spec.from);
  return m ? { table: m[1], column: m[2] } : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// DATES (pure)
// ─────────────────────────────────────────────────────────────────────────────

/** The firm's calendar date as a UTC-midnight DateTime (pure date arithmetic:
    no DST, no zone drift). `now` is injectable for tests. */
function firmToday(now = null) {
  const n = (now ? DateTime.fromJSDate(now instanceof Date ? now : new Date(now)) : DateTime.now()).setZone(FIRM_TZ);
  return DateTime.utc(n.year, n.month, n.day);
}

/** 'YYYY-MM-DD…' → UTC-midnight DateTime, or null. */
function parseYmd(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s == null ? '' : s).trim());
  if (!m) return null;
  const dt = DateTime.utc(+m[1], +m[2], +m[3]);
  return dt.isValid ? dt : null;
}

/**
 * What resolverService hands back for a date column, unmodified → the
 * calendar date. Three shapes reach here: 'YYYY-MM-DD…' (string columns,
 * dateStrings drivers), 'MM/DD/YYYY', and String(Date) — "Mon Nov 16 2026
 * 00:00:00 GMT+0000 (…)" — when mysql2 returned a Date. A DATE column is
 * midnight labeled UTC, so the calendar date lives in the UTC components;
 * reading local ones would shift it a day in any zone west of Greenwich
 * (the reason this does NOT go through the |date: modifier).
 */
function parseDateText(text) {
  const s = String(text == null ? '' : text).trim();
  if (!s) return null;
  const ymd = parseYmd(s);
  if (ymd) return ymd;
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (m) { const d = DateTime.utc(+m[3], +m[1], +m[2]); return d.isValid ? d : null; }
  const js = new Date(s);
  if (isNaN(js)) return null;
  return DateTime.utc(js.getUTCFullYear(), js.getUTCMonth() + 1, js.getUTCDate());
}

function fmt(dt, format) {
  // resolverService.formatDate reads LOCAL getters off `new Date(value)`; a
  // zone-less 'YYYY-MM-DDT12:00:00' parses as local noon, so the calendar date
  // survives whatever TZ the process runs in.
  const { formatDate } = require('./resolverService');
  return formatDate(`${dt.toFormat('yyyy-MM-dd')}T12:00:00`, format);
}

function windowFrom(anchor, spec, today) {
  const out = [];
  for (let i = 0; i <= spec.count; i++) {
    const d = anchor.plus({ [`${spec.step}s`]: i });
    if (d < today) continue;
    if (spec.weekdays_only && d.weekday > 5) continue;
    out.push(d);
  }
  return out;
}

/**
 * Pure date-list computation.
 * @param {object} spec        a NORMALIZED dates spec
 * @param {DateTime|null} from the resolved `from` date (null: none on record)
 * @param {DateTime} today
 * @returns {{options: string[], hint: string}}
 */
function computeDates(spec, from, today) {
  const span = `${spec.count} ${spec.step}${spec.count === 1 ? '' : 's'}`;
  const show = (d) => fmt(d, DEFAULT_DATE_FORMAT);
  const label = spec.from === 'today' ? 'today' : spec.from.replace(/[{}\s]/g, '');

  let anchor = spec.from === 'today' ? today : from;
  let hint;
  let dates = anchor ? windowFrom(anchor, spec, today) : [];

  if (spec.from === 'today') {
    hint = `The next ${span} from today.`;
  } else if (anchor && dates.length) {
    hint = `Through ${show(anchor.plus({ [`${spec.step}s`]: spec.count }))} — ${span} from ${label} (${show(anchor)}).`;
  } else {
    const why = anchor
      ? `The ${span} from ${label} (${show(anchor)}) have passed`
      : `No date on record for ${label}`;
    if (spec.if_past === 'today') {
      dates = windowFrom(today, spec, today);
      hint = `${why} — listing the next ${span} from today instead.`;
    } else {
      dates = [];
      hint = `${why} — enter the allowed dates.`;
    }
  }

  const options = [];
  const seen = new Set();
  for (const d of dates) {
    const t = fmt(d, spec.format);
    if (t == null || seen.has(t)) continue;   // e.g. 'MMMM YYYY' on a day step
    seen.add(t);
    options.push(t);
  }
  return { options, hint };
}

// ─────────────────────────────────────────────────────────────────────────────
// SETTING VALUE → LIST (pure)
// ─────────────────────────────────────────────────────────────────────────────

function splitSettingValue(value) {
  const s = String(value == null ? '' : value).trim();
  if (!s) return [];
  let parts;
  if (s.startsWith('[')) {
    try {
      const arr = JSON.parse(s);
      if (Array.isArray(arr)) parts = arr.filter((x) => x == null || typeof x !== 'object');
    } catch { /* not JSON — fall through to the text rules */ }
  }
  if (!parts) parts = /\r?\n/.test(s) ? s.split(/\r?\n/) : s.split(',');
  const out = [];
  const seen = new Set();
  for (const p of parts) {
    const t = String(p == null ? '' : p).trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

// ─────────────────────────────────────────────────────────────────────────────
// RESOLUTION
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Resolve one row's list.
 *
 * @param {object} db
 * @param {object} specRaw           the row's `list` (validated here again)
 * @param {object} [o]
 * @param {object|null} [o.exprRefs] esignPrefillService.buildExpressionRefs
 *                                   output; null at authoring time (no record)
 * @param {Date}   [o.now]           test seam
 * @param {string} [o.where]
 * @returns {Promise<{options: string[], hint: string}>}
 */
async function resolveList(db, specRaw, { exprRefs = null, now = null, where = 'list' } = {}) {
  const spec = normalizeListSpec(specRaw, where);
  if (!spec) return { options: [], hint: '' };

  if (spec.source === 'static') {
    return { options: spec.options.slice(), hint: 'The template\'s default list.' };
  }

  if (spec.source === 'setting') {
    const settingRefs = require('../lib/settingRefs');
    const map = await settingRefs.load(db, new Set([spec.key]));
    const r = settingRefs.valueFor(map, spec.key);
    if (r.error) return { options: [], hint: `Setting "${spec.key}" could not be read: ${r.error}.` };
    const options = splitSettingValue(r.value);
    return {
      options,
      hint: options.length
        ? `From the setting "${spec.key}".`
        : `The setting "${spec.key}" is empty — enter the choices.`,
    };
  }

  // dates
  let from = null;
  if (spec.from !== 'today' && exprRefs) {
    const resolverService = require('./resolverService');
    try {
      const r = await resolverService.resolve({ db, text: spec.from, refs: exprRefs, strict: false });
      if (r && r.status === 'success' && !(r.unresolved && r.unresolved.length)) from = parseDateText(r.text);
    } catch { from = null; }   // soft, like every expression resolver: '' on the page, hint says why
  }
  return computeDates(spec, from, firmToday(now));
}

module.exports = {
  normalizeListSpec,
  resolveList,
  fromRef,
  // pure pieces — exported for tests and for the template editor's meta
  computeDates,
  splitSettingValue,
  firmToday,
  parseYmd,
  parseDateText,
  LIST_SOURCES,
  DATE_STEPS,
  IF_PAST,
  DATE_FORMAT_PRESETS,
  DEFAULT_DATE_FORMAT,
  MAX_OPTIONS,
};
