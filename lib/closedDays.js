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
 *           { type: 'dates', from, to? }          'YYYY-MM-DD', once; `eve` is the
 *                                                 first day's, `end` the last's
 *   eve     'HH:MM' — begins the day BEFORE. Absent = midnight.
 *   end     'HH:MM' — when it reopens. Absent = the end of the day. The day
 *           itself is still off for scheduling in full; `end` is when a
 *           message that waited may go (nextOpenTime) and when isWorkday
 *           turns true again.
 *   fixed   true = `eve` and `end` are the hours. Otherwise they follow the
 *           sun (minutes before / after sunset, the firm's own), and the
 *           written hours serve only where no sunset is known.
 *
 * A date two rules name is closed if either closes it.
 * Who reads the setting, and when: services/calendarService.js loadRules.
 */
'use strict';

const { DateTime } = require('luxon');

const EFFECTS = Object.freeze(['closed', 'quiet']);
const MAX_RULES = 200;
const WHEN = Object.freeze({ weekly: ['weekday'], yearly: ['month', 'day'], nth: ['month', 'weekday', 'nth'], calendar: ['calendar', 'days'], dates: ['from', 'to'] });
const TIME_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ID_RE = /^[a-z0-9_]{1,40}$/;
const DAYS_IN = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

// Holiday calendars whose dates come from outside, each an add-on a firm turns
// on (app_settings `firm_calendars`). `groups` is what a rule may pick from; a
// day is a title of the source, or a pattern over them where one name covers
// several (Hebcal's item titles, with straight apostrophes).
const HEBCAL = Object.freeze({
  // The title carries the year ("Rosh Hashana 5787", "Rosh Hashana II").
  // "Rosh Hashana LaBehemot" is another day, and an ordinary one.
  'Rosh Hashana': /^Rosh Hashana(?: (?:\d|II$)|$)/,
  'Chol Hamoed Pesach': /^Pesach (?:III|IV|V|VI)\b/,
  'Chol Hamoed Sukkot': /^Sukkot (?:III|IV|V|VI|VII)\b/,
  // "1 Candle" is the evening before the first day.
  'Chanukah': /^Chanukah: (?:[2-8] Candles|8th Day)$/,
  'Fast of Gedaliah': /^Tzom Gedaliah$/,
  'Tenth of Teves': /^Asara B'Tevet$/,
  'Fast of Esther': /^Ta'anit Esther$/,
  '17th of Tammuz': /^Tzom Tammuz$/,
  "Tisha B'Av": /^Tish'a B'Av(?: \(observed\))?$/,
});
const straight = (s) => String(s).replace(/[\u2018\u2019]/g, "'");
const calendar = (title, groups, matches, name) => Object.freeze({
  title, matches, name,
  groups: Object.freeze(Object.fromEntries(Object.entries(groups).map(([g, l]) => [g, Object.freeze(l)]))),
  days: Object.freeze(Object.values(groups).flat()),
});
const CALENDARS = Object.freeze({
  jewish: calendar('Jewish calendar', {
    'Yom Tov': ['Rosh Hashana', 'Yom Kippur', 'Sukkot I', 'Sukkot II', 'Shmini Atzeret', 'Simchat Torah',
      'Pesach I', 'Pesach II', 'Pesach VII', 'Pesach VIII', 'Shavuot I', 'Shavuot II'],
    'Chol Hamoed': ['Chol Hamoed Pesach', 'Chol Hamoed Sukkot'],
    'Minor holidays': ['Purim', 'Chanukah'],
    'Fast days': ['Fast of Gedaliah', 'Tenth of Teves', 'Fast of Esther', '17th of Tammuz', "Tisha B'Av"],
    'Eves': ['Erev Pesach', 'Erev Rosh Hashana', 'Erev Yom Kippur'],
  }, (title, day) => (HEBCAL[day] ? HEBCAL[day].test(straight(title)) : straight(title) === day),
  (title, day) => (day === 'Rosh Hashana' ? title : day)),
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
    if (r.fixed !== undefined && typeof r.fixed !== 'boolean') return `${who}: fixed must be true or false`;
    const w = whenProblem(r.when);
    if (w) return `${who}: ${w}`;
  }
  return null;
}

/** A rule that `problem` passed, without anything it does not know. */
const clean = (r) => {
  const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
  return { ...pick(r, ['id', 'name', 'effect']), when: pick(r.when, ['type', ...WHEN[r.when.type]]), ...pick(r, ['eve', 'end', 'fixed']) };
};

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

/** What the day is called: "Pesach I", not the rule's "Yom Tov". */
function holidayName({ calendar: c, days }, titles) {
  const cal = CALENDARS[c];
  for (const t of titles) { const day = days.find((d) => cal.matches(t, d)); if (day) return cal.name(t, day); }
  return null;
}

const byDay = (events) => {
  const m = new Map();
  for (const e of events) {
    if (e.category !== 'holiday') continue;
    const k = e.date.slice(0, 10);
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(e.title);
  }
  return m;
};

/** The first `n` dates a rule names in the `days` days from `startStr`. */
function nextDates(rule, startStr, days, events, n) {
  const titles = byDay(events), out = [];
  let d = DateTime.fromISO(startStr, { zone: 'utc' });
  for (let i = 0; i < days && out.length < n; i++, d = d.plus({ days: 1 })) {
    const k = d.toISODate();
    if (hits(rule, d, titles.get(k) || [])) out.push(k);
  }
  return out;
}

/** Does a rule follow the sun? */
const followsSun = (r) => r.effect === 'closed' && !r.fixed && !!(r.eve || r.end);

/** 'HH:MM' moved by n minutes, kept inside its own day. */
function shift(hhmm, n) {
  const [h, m] = hhmm.split(':').map(Number);
  const t = Math.min(23 * 60 + 59, Math.max(0, h * 60 + m + n));
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}

/**
 * The days off from startStr to endStr (both 'YYYY-MM-DD', inclusive):
 * Map 'YYYY-MM-DD' → { effect, name, id, weekly, eve, end }.
 * `events` are Hebcal items ({ date, title, category }).
 * `sun` = { at: (date) → 'HH:MM' | null, before, after }: sunset, and the
 * firm's minutes before and after it.
 */
function expand(rules, startStr, endStr, events = [], sun = null) {
  // A run of dates is one stretch: it does not reopen in between.
  const inside = (r, d, edge) => r.when.type === 'dates' && !!r.when.to && d.toISODate() !== r.when[edge];
  const eveOf = (r, d) => {
    if (!r.eve || inside(r, d, 'from')) return null;
    const s = sun && followsSun(r) ? sun.at(d.minus({ days: 1 }).toISODate()) : null;
    return s ? shift(s, -sun.before) : r.eve;
  };
  const endOf = (r, d) => {
    if (!r.end || inside(r, d, 'to')) return null;
    const s = sun && followsSun(r) ? sun.at(d.toISODate()) : null;
    return s ? shift(s, sun.after) : r.end;
  };
  const byDate = byDay(events);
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
      id: lead.id,
      name: lead.when.type === 'calendar' ? holidayName(lead.when, titles) : lead.name,
      weekly: lead.when.type === 'weekly',
      // Two rules on one day: the earliest start, the latest end.
      eve: use.map((r) => eveOf(r, d)).filter(Boolean).sort()[0] || null,
      end: ((ends) => (ends.includes(null) ? null : ends.sort().pop()))(use.map((r) => endOf(r, d))),
      // Also a quiet day: what is left of it once the closed one ends.
      ...(closed.length && closed.length < mine.length ? { quietName: mine.find((r) => r.effect === 'quiet').name } : {}),
    });
  }
  return out;
}

/**
 * The closed days of an expand() map as unbroken stretches, in order:
 * [{ starts, ends, name, first }], moments as 'YYYY-MM-DDTHH:MM'; `first` is
 * the first closed date. A day that opens and closes again (its `end` before
 * the next one's start) breaks the stretch.
 */
function stretches(map) {
  const out = [];
  for (const [day, c] of [...map].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (c.effect !== 'closed') continue;
    const d = DateTime.fromISO(day, { zone: 'utc' });
    const starts = c.eve ? `${d.minus({ days: 1 }).toISODate()}T${c.eve}` : `${day}T00:00`;
    const ends = c.end ? `${day}T${c.end}` : `${d.plus({ days: 1 }).toISODate()}T00:00`;
    if (ends <= starts) continue;
    const last = out[out.length - 1];
    if (last && starts <= last.ends) {
      if (ends > last.ends) last.ends = ends;
      if (!last.names.includes(c.name)) last.names.push(c.name);
    } else out.push({ starts, ends, first: day, names: [c.name] });
  }
  return out.map(({ names, ...s }) => ({ ...s, name: names.join(', ') }));
}

/** What is wrong with a week of opening hours: seven entries from Sunday, each null or ['HH:MM', 'HH:MM']; null = nothing. */
function hoursProblem(week) {
  if (!Array.isArray(week) || week.length !== 7) return 'must be seven days, Sunday first';
  for (let i = 0; i < 7; i++) {
    const h = week[i];
    if (h === null) continue;
    if (!Array.isArray(h) || h.length !== 2 || !h.every((t) => typeof t === 'string' && TIME_RE.test(t))) return `day ${i + 1}: needs an opening and a closing time HH:MM`;
    if (h[1] <= h[0]) return `day ${i + 1}: closes before it opens`;
  }
  return null;
}
/**
 * What is wrong with the night: [] = none, or ['HH:MM', 'HH:MM'], an evening
 * and the morning after; null = nothing. It crosses midnight by rule, so a
 * morning is always ahead of it.
 */
function nightProblem(night) {
  if (!Array.isArray(night) || (night.length !== 0 && night.length !== 2)) return 'must be an evening time and a morning time, or neither';
  if (!night.length) return null;
  if (!night.every((t) => typeof t === 'string' && TIME_RE.test(t))) return 'needs both times, HH:MM';
  if (night[0] < '12:00') return 'must begin in the afternoon or evening';
  if (night[1] > '12:00') return 'must end in the morning';
  if (night[1] >= night[0]) return 'must begin and end at different times';
  return null;
}
const DEFAULT_NIGHT = Object.freeze(['21:00', '08:00']);
const DEFAULT_HOURS = Object.freeze([null, ...Array.from({ length: 5 }, () => Object.freeze(['09:00', '18:00'])), null]);

module.exports = { CALENDARS, EFFECTS, DEFAULT_HOURS, DEFAULT_NIGHT, problem, hoursProblem, nightProblem, clean, parse, usesCalendar, followsSun, expand, stretches, nextDates };
