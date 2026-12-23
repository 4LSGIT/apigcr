// lib/closedDays.js
//
/**
 * The firm's closed and quiet days: a list of RULES the firm owns
 * (app_settings `firm_closed_days`), and the pure code that turns them into
 * dates. Nothing here names a day any firm keeps — a firm with an empty list
 * is open every day of the year.
 *
 * A rule: { id, name, effect, when, eve?, end? }
 *   effect  'closed' — the firm is shut: nothing automated is scheduled
 *           'quiet'  — the office works and appointment reminders go out, but
 *                      other automated messages wait for the next allowed day
 *   when    { type: 'weekly', weekday }           0 = Sunday … 6 = Saturday
 *           { type: 'yearly', month, day }        the same date every year
 *           { type: 'nth', month, weekday, nth }  nth 1–5, or -1 = the last
 *           { type: 'calendar', calendar, days }  names out of CALENDARS
 *           { type: 'dates', from, to? }          'YYYY-MM-DD', once
 *   eve     'HH:MM' — begins at this hour the day BEFORE. Absent = midnight.
 *   end     'HH:MM' — reopens at this hour. Absent = the end of the day. The
 *           day itself is still off for scheduling in full; `end` is when a
 *           message that waited may go (nextOpenTime) and when isWorkday
 *           turns true again.
 *
 * A date two rules name is closed if either closes it.
 * Who reads the setting, and when: services/calendarService.js loadRules.
 */
'use strict';

const { DateTime } = require('luxon');

const EFFECTS = Object.freeze(['closed', 'quiet']);
const MAX_RULES = 200;
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[a-z0-9_]{1,40}$/;
const DAYS_IN = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

// Holiday calendars whose dates come from outside. `days` is what a rule may
// pick from, spelled as the source spells it (Hebcal's item titles).
const CALENDARS = Object.freeze({
  jewish: Object.freeze({
    days: Object.freeze([
      'Rosh Hashana', 'Yom Kippur', 'Sukkot I', 'Sukkot II', 'Shmini Atzeret', 'Simchat Torah',
      'Pesach I', 'Pesach II', 'Pesach VII', 'Pesach VIII', 'Shavuot I', 'Shavuot II',
    ]),
    // Rosh Hashana's title carries the year ("Rosh Hashana 5787", "Rosh Hashana
    // II"). "Rosh Hashana LaBehemot" is another day, and an ordinary one.
    matches: (title, day) => (day === 'Rosh Hashana' ? /^Rosh Hashana(?: (?:\d|II$)|$)/.test(title) : title === day),
  }),
});

const int = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const realDate = (s) => typeof s === 'string' && DATE_RE.test(s) && DateTime.fromISO(s).isValid;

function whenProblem(w) {
  if (!w || typeof w !== 'object' || Array.isArray(w)) return 'needs a "when"';
  switch (w.type) {
    case 'weekly': return int(w.weekday, 0, 6) ? null : 'weekday must be 0 (Sunday) to 6 (Saturday)';
    case 'yearly': return int(w.month, 1, 12) && int(w.day, 1, DAYS_IN[w.month - 1]) ? null : 'needs a real month and day';
    case 'nth':
      return int(w.month, 1, 12) && int(w.weekday, 0, 6) && (w.nth === -1 || int(w.nth, 1, 5))
        ? null : 'needs month, weekday and nth (1 to 5, or -1 for the last)';
    case 'calendar': {
      if (!Object.prototype.hasOwnProperty.call(CALENDARS, w.calendar)) return 'names no known holiday calendar';
      const known = CALENDARS[w.calendar].days;
      return Array.isArray(w.days) && w.days.length > 0 && w.days.every((d) => known.includes(d))
        ? null : 'days must be holidays of that calendar';
    }
    case 'dates':
      if (!realDate(w.from) || (w.to !== undefined && !realDate(w.to))) return 'needs real dates (YYYY-MM-DD)';
      return w.to === undefined || w.to >= w.from ? null : 'ends before it begins';
    default: return 'has an unknown kind of "when"';
  }
}

/** What is wrong with a rule list, in words a person can act on; null = nothing. */
function problem(rules) {
  if (!Array.isArray(rules)) return 'must be a list of rules';
  if (rules.length > MAX_RULES) return `must be at most ${MAX_RULES} rules`;
  const ids = new Set();
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    if (!r || typeof r !== 'object' || Array.isArray(r)) return `rule ${i + 1} is not a rule`;
    const who = `rule ${i + 1}`;
    if (typeof r.id !== 'string' || !ID_RE.test(r.id)) return `${who}: id must be lower-case letters, digits or _`;
    if (ids.has(r.id)) return `${who}: the id "${r.id}" is used twice`;
    ids.add(r.id);
    if (typeof r.name !== 'string' || !r.name.trim() || r.name.length > 120) return `${who}: needs a name (at most 120 characters)`;
    if (!EFFECTS.includes(r.effect)) return `${who}: effect must be closed or quiet`;
    for (const k of ['eve', 'end']) {
      if (r[k] !== undefined && !(typeof r[k] === 'string' && TIME_RE.test(r[k]))) return `${who}: ${k} must be a time HH:MM`;
    }
    const w = whenProblem(r.when);
    if (w) return `${who}: ${w}`;
  }
  return null;
}

/** The stored text → rules. Throws on anything unusable: a guess would send on a day the firm is shut. */
function parse(text) {
  let rules;
  try { rules = JSON.parse(text); } catch (e) { throw new Error(`firm_closed_days is not valid JSON — ${e.message}`); }
  const bad = problem(rules);
  if (bad) throw new Error(`firm_closed_days: ${bad}`);
  return rules;
}

/** Does any rule take its dates from this outside calendar? (No → nobody asks for them.) */
const usesCalendar = (rules, name) => rules.some((r) => r.when.type === 'calendar' && r.when.calendar === name);

function hits(rule, d, titles) {
  const w = rule.when;
  switch (w.type) {
    case 'weekly': return d.weekday % 7 === w.weekday;
    case 'yearly': return d.month === w.month && d.day === w.day;
    case 'nth':
      if (d.month !== w.month || d.weekday % 7 !== w.weekday) return false;
      return w.nth === -1 ? d.plus({ days: 7 }).month !== d.month : Math.ceil(d.day / 7) === w.nth;
    case 'dates': { const s = d.toISODate(); return s >= w.from && s <= (w.to || w.from); }
    case 'calendar': return titles.some((t) => w.days.some((day) => CALENDARS[w.calendar].matches(t, day)));
    default: return false;
  }
}

/**
 * The days off from startStr to endStr (both 'YYYY-MM-DD', inclusive):
 * Map 'YYYY-MM-DD' → { effect, name, weekly, eve, end }.
 * `events` are Hebcal items ({ date, title, category }).
 */
function expand(rules, startStr, endStr, events = []) {
  const byDate = new Map();
  for (const e of events) {
    if (e.category !== 'holiday' || e.title.startsWith('Erev')) continue;
    const k = e.date.slice(0, 10);
    if (!byDate.has(k)) byDate.set(k, []);
    byDate.get(k).push(e.title);
  }
  const out = new Map();
  // Civil dates only: UTC, so no clock change can repeat or skip a day.
  const last = DateTime.fromISO(endStr, { zone: 'utc' });
  for (let d = DateTime.fromISO(startStr, { zone: 'utc' }); d <= last; d = d.plus({ days: 1 })) {
    const key = d.toISODate();
    const titles = byDate.get(key) || [];
    const mine = rules.filter((r) => hits(r, d, titles));
    if (!mine.length) continue;
    const closed = mine.filter((r) => r.effect === 'closed');
    const use = closed.length ? closed : mine;
    const lead = use[0];
    out.set(key, {
      effect: lead.effect,
      name: lead.when.type === 'calendar'
        ? titles.find((t) => lead.when.days.some((day) => CALENDARS[lead.when.calendar].matches(t, day))) : lead.name,
      weekly: lead.when.type === 'weekly',
      // Two rules on one day: the earliest start, the latest end.
      eve: use.map((r) => r.eve).filter(Boolean).sort()[0] || null,
      end: use.some((r) => !r.end) ? null : use.map((r) => r.end).sort().pop(),
      // Also a quiet day: what is left of it once the closed one ends.
      ...(closed.length && closed.length < mine.length ? { quietName: mine.find((r) => r.effect === 'quiet').name } : {}),
    });
  }
  return out;
}

module.exports = { CALENDARS, EFFECTS, problem, parse, usesCalendar, expand };
