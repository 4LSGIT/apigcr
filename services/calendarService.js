// services/calendarService.js
//
// Business calendar service — schedules around the firm's closed and quiet days.
// Which days those are is the FIRM's list (app_settings `firm_closed_days`,
// lib/closedDays.js); this file knows no day of its own.
//   closed — nothing automated is placed there
//   quiet  — only nextBusinessDay steps over it (option `quiet`, default true):
//            the office works, appointment reminders go out, the rest waits
//
// Public API:
//   isWorkday(datetime)
//     → { workday, isShabbos, isHoliday, holidayName, workdayIn }
//
//   nextBusinessDay(fromDate, options)
//     → Date — next available business day at the target time
//     options: { timeOfDay, randomizeMinutes, maxDaysAhead }
//
//   prevBusinessDay(anchorDate, options)
//     → Date | null — latest business-day slot at or before anchorDate - hoursBack
//     options: { hoursBack, timeOfDay, sameTimeAsAnchor, randomizeMinutes, minHoursBefore, maxDaysBack }
//
// Internal helpers (exported for testing):
//   fetchHebcalEvents(startDate, endDate)
//   loadRules() — the firm's rules; throws when they cannot be known
//   buildRestrictedSet(startDate, endDate, events, rules)
//   isDayRestricted(dateStr, restrictedSet)
//
//   openStates(from, days)
//     → (moment) => { state: 'open'|'closed'|'quiet', name, until }
//       what services/sendGate.js asks before anything is sent
//
// When the days cannot be known — no readable list and no saved copy, or a
// holiday calendar nobody can answer for — everything here throws an error
// with code CLOSED_DAYS_UNKNOWN. It never means "open".

const moment = require('moment');
const { DateTime } = require('luxon');
const closedDays = require('../lib/closedDays');
const firmConfig = require('../lib/firmConfig');
const closedHours = require('./closedHours');
const { firmTz } = require('../lib/firmTime');
// ─────────────────────────────────────────────────────────────
// Configuration
// ─────────────────────────────────────────────────────────────

const HEBCAL_TIMEOUT_MS = 5000;

// ─────────────────────────────────────────────────────────────
// Hebcal API
// ─────────────────────────────────────────────────────────────

const UNKNOWN = 'CLOSED_DAYS_UNKNOWN';
const unknown = (msg) => Object.assign(new Error(`[calendar] ${msg}`), { code: UNKNOWN });

/** Fetch Jewish holiday events from Hebcal for a date range. Throws when it does not answer. */
async function fetchHebcalEvents(startDate, endDate) {
  const start = moment.isMoment(startDate) ? startDate : moment(startDate);
  const end   = moment.isMoment(endDate)   ? endDate   : moment(endDate);

  const url = `https://www.hebcal.com/hebcal?cfg=json&v=1&maj=on&min=on&mod=on&mf=on` +
              `&start=${start.format('YYYY-MM-DD')}&end=${end.format('YYYY-MM-DD')}`;

  const controller = new AbortController();
  const tid = setTimeout(() => controller.abort(), HEBCAL_TIMEOUT_MS);
  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) throw unknown(`Hebcal API returned ${response.status}`);
    const data = await response.json();
    if (!data || !Array.isArray(data.items)) throw unknown('Hebcal answered without a list');
    return data.items;
  } catch (err) {
    throw err.code === UNKNOWN ? err : unknown(`Hebcal API error: ${err.message}`);
  } finally {
    clearTimeout(tid);
  }
}

// The last answer, for a range nothing stored reaches: not one call per message.
const ASKED_TTL_MS = 6 * 60 * 60 * 1000;
let asked = { key: null, items: null, at: 0 };

/** The Jewish holidays in a range: the stored ones, else Hebcal's. Throws when neither can answer. */
async function jewishHolidays(startStr, endStr, data) {
  if (closedHours.covers(data, startStr, endStr) && data.holidays && data.holidays.jewish) return closedHours.itemsOf(data, 'jewish');
  const key = `${startStr}|${endStr}`;
  if (asked.key === key && Date.now() - asked.at < ASKED_TTL_MS) return asked.items;
  let items;
  try { items = await fetchHebcalEvents(startStr, endStr); } catch (err) { await closedHours.sayNoDates(err.message); throw err; }
  asked = { key, items, at: Date.now() };
  return items;
}

// ─────────────────────────────────────────────────────────────
// The firm's rules → its days off
// ─────────────────────────────────────────────────────────────

/**
 * The firm's closed-day rules. When the row is missing or nobody can read it,
 * the last list that could be read is used and an alert says so; with no such
 * copy it THROWS. An empty list is a firm open every day; a MISSING one is a
 * broken setup, and scheduling as if open would send on a day the firm must
 * not. (Under jest with no settings injected: no rules.)
 */
async function loadRules() {
  try {
    if (!await firmConfig.ensureLoaded()) return [];
  } catch (err) { throw unknown(err.message); }
  const raw = firmConfig.cfg('firm_closed_days');
  let why;
  if (raw == null || String(raw).trim() === '') {
    why = `firm_closed_days is not set — nothing can be scheduled until the firm's closed days are known ([] = open every day)`;
  } else {
    try {
      const rules = closedDays.parse(raw);
      await closedHours.keepGood(String(raw));
      return rules;
    } catch (err) { why = err.message; }
  }
  let copy = null;
  try { copy = closedDays.parse(closedHours.lastGood()); } catch (_) { /* no usable copy */ }
  await closedHours.sayBroken(why, !!copy);
  if (copy) return copy;
  throw unknown(why);
}

const dayStr = (v) => (moment.isMoment(v) ? v : moment(v)).format('YYYY-MM-DD');

/**
 * The days off in a date range: Map 'YYYY-MM-DD' → { effect, name, weekly,
 * eve, end } (lib/closedDays.js expand). The dates are read off the moments
 * as they are written, so pass moments made from firm-local dates.
 */
function buildRestrictedSet(startDate, endDate, events, rules, sun) {
  return closedDays.expand(rules, dayStr(startDate), dayStr(endDate), events, sun);
}

/** buildRestrictedSet over the firm's own rules, holiday dates and sunsets. */
async function daysOff(startDate, endDate) {
  const rules  = await loadRules();
  const data   = closedHours.stored();
  const events = closedDays.usesCalendar(rules, 'jewish') ? await jewishHolidays(dayStr(startDate), dayStr(endDate), data) : [];
  const sun    = closedHours.sunOf(data);
  if (rules.some(closedDays.followsSun)) {
    if (closedHours.sunRunsOut(data)) await closedHours.sayNoSun();
    else await closedHours.sayMoved(data);
  }
  return buildRestrictedSet(startDate, endDate, events, rules, sun);
}

/** When the firm opens on a day (Luxon DateTime), 'HH:MM', or null: no hours that weekday, or none stored. */
function opensAt(d) {
  const week = firmConfig.cfgJson('firm_hours');
  const h = Array.isArray(week) ? week[d.weekday % 7] : null;
  return Array.isArray(h) && /^([01]\d|2[0-3]):[0-5]\d$/.test(h[0]) ? h[0] : null;
}

/**
 * The hours in which nothing automated goes to a client: ['HH:MM' evening,
 * 'HH:MM' morning], or null for a firm that keeps none. Not set, or not
 * readable: the usual ones. (Under jest with no settings injected: none.)
 */
function nightHours() {
  if (!firmConfig.dbHandle()) return null;
  const v = firmConfig.cfgJson('firm_night');
  if (closedDays.nightProblem(v)) return closedDays.DEFAULT_NIGHT;
  return v.length ? v : null;
}

/**
 * The firm's state at any moment from `from` for `days` days: one read, then a
 * plain function. A closed stretch runs from its evening-before start to its
 * reopening; a quiet one likewise, or its whole civil day. `until` is when
 * that stretch ends (null when open); another may follow at once.
 */
async function openStates(from, days = 45) {
  const base = DateTime.fromJSDate(new Date(from), { zone: firmTz() }).startOf('day');
  const str = (d) => d.toFormat('yyyy-LL-dd');
  const off = await daysOff(moment(str(base.minus({ days: 1 }))), moment(str(base.plus({ days: days + 1 }))));
  const at = (d, hhmm) => { const [hour, minute] = hhmm.split(':').map(Number); return d.set({ hour, minute }); };
  return (when) => {
    const t = DateTime.fromJSDate(new Date(when), { zone: firmTz() });
    if (t < base || t >= base.plus({ days: days + 1 })) throw new RangeError('openStates: outside the days it was asked for');
    let quiet = null;
    for (const d of [t.startOf('day'), t.startOf('day').plus({ days: 1 })]) {
      const c = off.get(str(d));
      if (!c) continue;
      const starts = c.eve ? at(d.minus({ days: 1 }), c.eve) : d;
      const ends   = c.end ? at(d, c.end) : d.plus({ days: 1 });
      if (c.quietName && t >= ends && t < d.plus({ days: 1 })) quiet = { state: 'quiet', name: c.quietName, until: d.plus({ days: 1 }).toJSDate() };
      if (t < starts || t >= ends) continue;
      const hit = { state: c.effect, name: c.name, until: ends.toJSDate() };
      if (c.effect === 'closed') return hit;
      quiet = quiet || hit;
    }
    return quiet || { state: 'open', name: null, until: null };
  };
}

/** Is this date off? A quiet day counts only when asked for. */
function isDayRestricted(dateStr, restricted, { quiet = false } = {}) {
  const c = restricted.get(dateStr);
  return !!c && (quiet || c.effect === 'closed');
}

/**
 * Time-aware restriction check for a scheduling candidate.
 *
 * A slot is restricted when EITHER its firm-tz civil date is off, OR it falls
 * in the evening before a day off that begins the evening before (the rule's
 * `eve`). The day itself is off in full, whatever its `end`: we deliberately
 * do not carve out a late-evening send window after a closure ends.
 *
 * @param {DateTime} dt          luxon DateTime already anchored in firm tz
 * @param {Map}      restricted  from buildRestrictedSet
 * @param {object}   [opts]      { quiet } — count quiet days too
 * @returns {boolean}
 */
function isSlotRestricted(dt, restricted, opts) {
  if (isDayRestricted(dt.toFormat('yyyy-LL-dd'), restricted, opts)) return true;
  const nextStr = dt.plus({ days: 1 }).toFormat('yyyy-LL-dd');
  if (!isDayRestricted(nextStr, restricted, opts)) return false;
  const { eve } = restricted.get(nextStr);
  return !!eve && dt.toFormat('HH:mm') >= eve;
}

// ─────────────────────────────────────────────────────────────
// isWorkday — check a specific datetime
// ─────────────────────────────────────────────────────────────

/**
 * Is the firm open at this moment? Closed days only: on a quiet day it is.
 *
 * @param {string|Date|moment} datetime
 * @returns {{ workday, isShabbos, isHoliday, holidayName, closedName, workdayIn, date }}
 *   closedName: the rule (or holiday) that closes it, else null
 *   isShabbos / isHoliday: closed by a weekly rule / by any other kind. The
 *     names are the public GET /isWorkday's and stay.
 *   workdayIn: minutes until next workday opens (0 if already workday)
 */
async function isWorkday(datetime) {
  const input = moment.isMoment(datetime)
    ? datetime.clone()
    // parseZone: the wall clock as it is written. A time with an offset must
    // not be read on the server's clock (UTC), five hours past the firm's.
    : moment.parseZone(String(datetime).replace(' ', 'T'), moment.ISO_8601, true);

  if (!input.isValid()) {
    throw new Error(`Invalid datetime: "${datetime}"`);
  }

  const rangeStart = input.clone().subtract(1, 'day').startOf('day');
  const rangeEnd   = input.clone().add(3,  'day').endOf('day');
  const restricted = await daysOff(rangeStart, rangeEnd);

  const at = (day, hhmm) => {
    const [hour, minute] = hhmm.split(':').map(Number);
    return day.clone().set({ hour, minute, second: 0, millisecond: 0 });
  };
  const opensAfter = (day, c) => (c.end ? at(day, c.end) : day.clone().add(1, 'day').startOf('day'));

  // Every closure whose window holds this moment: today's and tomorrow's eve.
  const covering = [];
  for (const day of [input.clone().startOf('day'), input.clone().add(1, 'day').startOf('day')]) {
    const c = restricted.get(day.format('YYYY-MM-DD'));
    if (!c || c.effect !== 'closed') continue;
    const from = c.eve ? at(day.clone().subtract(1, 'day'), c.eve) : day;
    if (input.isSameOrAfter(from) && input.isBefore(opensAfter(day, c))) covering.push({ day, c });
  }
  const why = covering.find((x) => x.c.weekly) || covering[0] || null;
  const workday   = !why;
  const isShabbos = !!why && why.c.weekly;
  const isHoliday = !!why && !why.c.weekly;
  const holidayName = isHoliday ? why.c.name : null;

  // Minutes until next open: past any closed days that follow without a gap.
  let workdayIn = 0;
  if (why) {
    let last = covering[covering.length - 1].day.clone();
    const closedOn = (d) => isDayRestricted(d.format('YYYY-MM-DD'), restricted);
    while (closedOn(last.clone().add(1, 'day'))) last.add(1, 'day');
    workdayIn = opensAfter(last, restricted.get(last.format('YYYY-MM-DD'))).diff(input, 'minutes');
  }
  // Calculate nextDay (minimal add-on)
  let nextDay = input.format('YYYY-MM-DDTHH:mm:ss');
  if (workdayIn !== 0) {
    let temp = input.clone().add(workdayIn, 'minutes');
    if (temp.hour() >= 9) {
      temp.add(1, 'day');
    }
    nextDay = temp.set({ hour: 9, minute: 0, second: 0, millisecond: 0 })
      .format('YYYY-MM-DDTHH:mm:ss');
  }

  return {
    date:        input.format('YYYY-MM-DDTHH:mm:ss'),
    isShabbos,
    isHoliday,
    holidayName,
    closedName: why ? why.c.name : null,
    workday,
    workdayIn,
    nextDay
  };
}

// ─────────────────────────────────────────────────────────────
// nextBusinessDay — forward scheduling
// ─────────────────────────────────────────────────────────────

/**
 * Find the next available business day at a target time of day,
 * optionally with a random jitter window.
 *
 * timeOfDay is interpreted in the given timezone (default: the firm's zone, lib/firmTime).
 * The returned Date is real UTC — ready for scheduled_jobs.
 *
 * @param {Date|string|moment} fromDate — start searching from this point
 * @param {object} options
 *   timeOfDay        {string}  "HH:MM" in 24h — in the specified timezone (default "09:00")
 *   randomizeMinutes {number}  ± minutes of random jitter around timeOfDay (default 0)
 *   maxDaysAhead     {number}  give up after this many days (default 30)
 *   timezone         {string}  IANA timezone for timeOfDay (default: the firm's zone, lib/firmTime firmTz())
 *
 * @returns {Date} — the scheduled datetime in UTC
 * @throws  if no business day found within maxDaysAhead
 */
async function nextBusinessDay(fromDate, options = {}) {
  const {
    timeOfDay        = '09:00',
    randomizeMinutes = 0,
    maxDaysAhead     = 30,
    timezone         = firmTz(),
    //   quiet        — step over the firm's quiet days as well as its closed
    //                  ones. On by default; off for a date a PERSON works to.
    // The rest are opt-in and default to the historical behaviour.
    //   noSunday     — the firm DOES work Sundays (see isWorkday). Not a
    //                  closure; for steps that assign a person work that day.
    //   minDaysAhead — floor on how far forward to start looking. Without it,
    //                  "next workday at 09:20" called from 09:18 the SAME
    //                  morning returns 09:20 that same day, because today's
    //                  target is still in the future. In a drip that collapses
    //                  several days of messages into one morning.
    //   orNow        — return fromDate itself when it is an open moment (not
    //                  a day off or its eve, nor Sunday under noSunday),
    //                  whatever timeOfDay says.
    noSunday         = false,
    minDaysAhead     = 0,
    orNow            = false,
    quiet            = true,
  } = options;

  // Anchor everything in the firm timezone. "Have we passed today's target
  // time?", "what calendar day are we on?", and "is this day restricted?"
  // are all firm-local questions, not server-local. The previous moment-
  // based path mixed moment's local TZ (UTC on Cloud Run) with firm-TZ
  // target times, which (a) compared UTC hour to firm-TZ hour — wrong by
  // tzOffset hours — and (b) used a UTC-frame startOf('day') for the
  // restricted-day lookup, which worked by accident under Detroit's
  // negative offset but would silently misfire under other configurations.
  // See post-mortem (May 2026).
  let fromDt;
  if (DateTime.isDateTime(fromDate)) {
    fromDt = fromDate.setZone(timezone);
  } else if (moment.isMoment(fromDate)) {
    fromDt = DateTime.fromJSDate(fromDate.toDate(), { zone: timezone });
  } else if (fromDate instanceof Date) {
    fromDt = DateTime.fromJSDate(fromDate, { zone: timezone });
  } else {
    fromDt = DateTime.fromISO(String(fromDate), { zone: timezone });
  }

  // Build the moment-anchored range that fetchHebcalEvents and
  // buildRestrictedSet still consume. We feed them moments derived from
  // firm-tz YYYY-MM-DD strings so the dateStr keys they generate match
  // firm-local civil dates — which is the frame Hebcal returns events in
  // and the frame our candidate loop iterates in below.
  const rangeStartStr = fromDt.minus({ days: 1 }).toFormat('yyyy-LL-dd');
  const rangeEndStr   = fromDt.plus({ days: maxDaysAhead + 7 }).toFormat('yyyy-LL-dd');
  const restricted = await daysOff(moment(rangeStartStr), moment(rangeEndStr));

  if (orNow && !(noSunday && fromDt.weekday === 7) && !isSlotRestricted(fromDt, restricted, { quiet })) {
    return fromDt.toUTC().toJSDate();
  }

  const [targetHour, targetMin] = timeOfDay.split(':').map(Number);

  // "today at target time" in firm tz. Compare to fromDt as instants.
  const todayTargetDt = fromDt.set({
    hour: targetHour, minute: targetMin, second: 0, millisecond: 0,
  });

  // Start the candidate at today's calendar day in firm tz. Advance to
  // tomorrow only if we're already past today's target moment. Comparing
  // DateTime objects (Luxon) compares instants regardless of zone — no
  // hour/minute field arithmetic.
  let candidateDt = fromDt.startOf('day').plus({
    days: Math.max(minDaysAhead, fromDt >= todayTargetDt ? 1 : 0),
  });

  for (let i = 0; i < maxDaysAhead; i++) {
    // Opt-in Sunday skip. Luxon weekday: Mon=1 … Sun=7. Checked on the
    // candidate DAY rather than the jittered slot so jitter cannot smuggle a
    // Sunday back in across a midnight boundary.
    if (noSunday && candidateDt.weekday === 7) {
      candidateDt = candidateDt.plus({ days: 1 });
      continue;
    }

    // Build the candidate AT its target time first, so the restriction check
    // is time-aware: a slot in the evening before a day off is rejected even
    // though its own civil date is not off.
    //
    // Jitter is applied via `.plus({ minutes: jitter })` (NOT by passing
    // `minute: targetMin + jitter` to fromObject). Luxon rejects out-of-range
    // field values — a negative or >59 minute makes the DateTime invalid,
    // which silently becomes `Invalid Date` downstream and explodes when
    // mysql2 tries to insert it as NULL into a NOT NULL
    // scheduled_jobs.scheduled_time column. See enrollment 61 / step 3
    // post-mortem (May 2026). The `.plus` path normalizes hour/day rollover
    // correctly. Near day boundaries this can push across a day; non-issue
    // for business-hours targets.
    const jitter = randomizeMinutes > 0
      ? Math.floor(Math.random() * (randomizeMinutes * 2 + 1)) - randomizeMinutes
      : 0;

    const localDt = candidateDt
      .set({ hour: targetHour, minute: targetMin, second: 0, millisecond: 0 })
      .plus({ minutes: jitter });

    if (!isSlotRestricted(localDt, restricted, { quiet })) {
      return localDt.toUTC().toJSDate();
    }

    candidateDt = candidateDt.plus({ days: 1 });
  }

  throw new Error(`No business day found within ${maxDaysAhead} days of ${fromDt.toFormat('yyyy-LL-dd')}`);
}

// ─────────────────────────────────────────────────────────────
// prevBusinessDay — backward scheduling (pre-appointment reminders)
// ─────────────────────────────────────────────────────────────

/**
 * Find the latest valid business-day slot that is at least `hoursBack`
 * hours before anchorDate (the appointment time).
 *
 * timeOfDay in attempts is interpreted in the given timezone.
 * The returned scheduledAt Date is real UTC.
 *
 * @param {Date|string|moment} anchorDate — the appointment datetime
 * @param {object[]} attempts — ordered list of fallback rules
 * @param {object} defaults
 *   { minHoursBefore, maxDaysBack, timezone }
 *
 * @returns {{ scheduledAt: Date, attemptIndex: number } | null}
 */
async function prevBusinessDay(anchorDate, attempts = [], defaults = {}) {
  const {
    minHoursBefore = 2,
    maxDaysBack    = 14,
    timezone       = firmTz(),
    notBefore      = null,   // floor: reject slots before this instant (default = now)
  } = defaults;

  if (!attempts.length) {
    throw new Error('prevBusinessDay requires at least one attempt rule');
  }

  // Anchor everything in firm tz via Luxon. Day-of-week, dateStr, and
  // target hour/minute are firm-local concerns; "is it in the past?"
  // and "is the gap to anchor large enough?" are instant comparisons
  // that work regardless of representation zone. Mirrors the
  // nextBusinessDay rewrite (same family of bugs — UTC-frame
  // .day()/.format() on moment when server TZ is UTC misidentified
  // restricted days when the candidate's UTC date and firm-TZ date
  // diverge late evening). Also fixes a latent DST bug in the walk-
  // back time-preserve branch, which previously preserved UTC hour
  // (causing the reminder to shift 1h across spring-forward / fall-
  // back boundaries) instead of firm-TZ hour.
  let anchorDt;
  if (DateTime.isDateTime(anchorDate)) {
    anchorDt = anchorDate.setZone(timezone);
  } else if (moment.isMoment(anchorDate)) {
    anchorDt = DateTime.fromJSDate(anchorDate.toDate(), { zone: timezone });
  } else if (anchorDate instanceof Date) {
    anchorDt = DateTime.fromJSDate(anchorDate, { zone: timezone });
  } else {
    anchorDt = DateTime.fromISO(String(anchorDate), { zone: timezone });
  }
  const nowDt = DateTime.now().setZone(timezone);
  // Past-rejection floor: a candidate before this instant is "behind us" and
  // rejected. Defaults to now. The sequence engine passes the prior scheduled
  // step's time (always <= now), so a same-offset conditional twin lands on
  // the same slot instead of being rejected as "past" the moment its sibling
  // fired. Short-notice bookings still skip out-of-runway offsets (the natural
  // slot is < the enrollment-time floor).
  const floorDt = notBefore
    ? DateTime.fromJSDate(notBefore instanceof Date ? notBefore : new Date(notBefore), { zone: timezone })
    : nowDt;

  // Feed buildRestrictedSet firm-tz YYYY-MM-DD strings so its keys live
  // in the same frame as our candidate iteration below.
  const rangeStartStr = anchorDt.minus({ days: maxDaysBack + 7 }).toFormat('yyyy-LL-dd');
  const rangeEndStr   = anchorDt.plus({ days: 1 }).toFormat('yyyy-LL-dd');
  const restricted = await daysOff(moment(rangeStartStr), moment(rangeEndStr));

  for (let ai = 0; ai < attempts.length; ai++) {
    const attempt = attempts[ai];
    const {
      hoursBack,
      sameTimeAsAnchor = false,
      timeOfDay,
      randomizeMinutes = 0,
      minHoursBefore:  attemptMin,
    } = attempt;

    const effectiveMin = attemptMin ?? minHoursBefore;
    if (hoursBack == null) continue;

    // ── Build raw candidate ──
    let candidateDt;
    if (sameTimeAsAnchor) {
      const daysBack = Math.ceil(hoursBack / 24);
      candidateDt = anchorDt.minus({ days: daysBack });
    } else {
      candidateDt = anchorDt.minus({ hours: hoursBack });
      if (timeOfDay) {
        const [h, m] = timeOfDay.split(':').map(Number);
        candidateDt = candidateDt.set({
          hour: h, minute: m, second: 0, millisecond: 0,
        });
      }
    }

    // ── Apply jitter via .plus (never field arithmetic — see jitter
    //    comment in nextBusinessDay for the Luxon-rejects-out-of-range
    //    rationale that crashed enrollment 61). ──
    if (randomizeMinutes > 0) {
      const jitter = Math.floor(Math.random() * (randomizeMinutes * 2 + 1)) - randomizeMinutes;
      candidateDt = candidateDt.plus({ minutes: jitter });
    }

    // ── Too close to anchor? ──
    // Checked on the raw candidate. Walking back over restricted days only
    // moves earlier (gap grows), so this never newly trips post-walk.
    const hoursUntilAnchor = anchorDt.diff(candidateDt, 'hours').hours;
    if (hoursUntilAnchor < effectiveMin) {
      console.log(`[calendar] Attempt ${ai + 1}: too close (${hoursUntilAnchor.toFixed(1)}h < ${effectiveMin}h min) — trying next`);
      continue;
    }

    // ── Walk back over restricted slots (closed days and their eves) ──
    // Closed only: a reminder keeps its time on a quiet day — moved earlier it
    // would still be a message, and moved later it could miss the appointment.
    // Time-aware via isSlotRestricted: candidateDt carries its target
    // time-of-day, so a slot in the evening before is rejected too
    // — this is the fix for reminders landing Friday night during Shabbos.
    // Each walked-back day re-applies the intended firm-tz wall-clock time so
    // the reminder lands at the same local time (DST-stable), via `.plus`
    // (NOT minute field-arithmetic, which crashes Luxon on out-of-range mins).
    let placed = !isSlotRestricted(candidateDt, restricted);

    if (!placed) {
      let walkBackDt = candidateDt;
      for (let d = 0; d < maxDaysBack; d++) {
        walkBackDt = walkBackDt.minus({ days: 1 });

        if (timeOfDay && !sameTimeAsAnchor) {
          const [h, m] = timeOfDay.split(':').map(Number);
          const jitter = randomizeMinutes > 0
            ? Math.floor(Math.random() * (randomizeMinutes * 2 + 1)) - randomizeMinutes
            : 0;
          walkBackDt = walkBackDt
            .set({ hour: h, minute: m, second: 0, millisecond: 0 })
            .plus({ minutes: jitter });
        } else {
          walkBackDt = walkBackDt.set({
            hour:        candidateDt.hour,
            minute:      candidateDt.minute,
            second:      0,
            millisecond: 0,
          });
        }

        if (isSlotRestricted(walkBackDt, restricted)) continue;

        // Valid slot — enforce gap + not-in-past on the walked-back slot.
        const hoursCheck = anchorDt.diff(walkBackDt, 'hours').hours;
        if (hoursCheck < effectiveMin) {
          console.log(`[calendar] Attempt ${ai + 1} walked back: still too close — trying next attempt`);
          break;
        }
        if (walkBackDt < floorDt) {
          console.log(`[calendar] Attempt ${ai + 1} walked back: in the past — trying next attempt`);
          break;
        }

        candidateDt = walkBackDt;
        placed = true;
        break;
      }
    } else {
      // Raw candidate is a valid slot. Too-close already passed above; still
      // enforce not-in-past (possible when the anchor itself is near-now).
      if (candidateDt < floorDt) {
        console.log(`[calendar] Attempt ${ai + 1}: already in the past — trying next`);
        continue;
      }
    }

    if (!placed) continue;   // restricted run exhausted maxDaysBack — next attempt

    console.log(`[calendar] Attempt ${ai + 1}: scheduled at ${candidateDt.toUTC().toISO()}`);
    return { scheduledAt: candidateDt.toUTC().toJSDate(), attemptIndex: ai };
  }

  console.log('[calendar] All reminder attempts blocked or in the past — returning null');
  return null;
}

// ─────────────────────────────────────────────────────────────
// nextFriendlyTime — daytime-safe offset
//
// Used by sequence enrollers that want to schedule a "soon-but-not-rude"
// fire time: now + N minutes, *unless* that lands Friday evening or the
// weekend, in which case roll forward to the next Monday at fallbackTime.
//
// Deliberately narrow scope — covers the welcome / intake-request slots
// of iss_intake. Other "schedule politely" rules (mid-week-late, cap-at-hour,
// skip-Saturdays-only) belong in sibling helpers if and when they're needed;
// trying to make one helper handle every variant proved to be a fool's
// errand in the design pass.
// ─────────────────────────────────────────────────────────────

/**
 * Compute a "friendly" send time = from + offsetMs, rolled forward to the
 * next Monday at `fallbackTime` (firm-local) if the raw result lands in
 * Friday-after-`friCutoffHour` or any weekend day.
 *
 * @param {Date|string} from
 * @param {number}      offsetMs
 * @param {object}      [opts]
 * @param {string}      [opts.timezone=firmTz()]  — IANA tz (default: the firm's zone)
 * @param {number}      [opts.friCutoffHour=19]            — Friday >= this hour rolls
 * @param {string}      [opts.fallbackTime='09:00']        — H:MM, applied on the rolled day
 * @returns {Date}  JS Date in UTC; call .toISOString() for trigger_data
 */
/**
 * nextOpenTime — next "open" send time for an ENROLLMENT-anchored step
 * (e.g. the ISS welcome). Walks FORWARD from `from + delay` (contrast
 * prevBusinessDay, which walks backward from an appointment).
 *
 * Behavior:
 *   - base = from + delayMs, with ± jitterMin applied.
 *   - If base lands in a closed block (incl. its eve), roll FORWARD to just
 *     after the block ends — the last contiguous closed date at its rule's
 *     `end` (no `end`: the next day at `rollTime`, else 09:00) — plus a small
 *     FORWARD jitter, so it reads like an organic "saw this Saturday night"
 *     message rather than a havdalah-sharp blast. A quiet day does not hold
 *     it: this answers something the client just did (booked).
 *   - Optional `dayWindow {start,end}` (hours): a result outside the window
 *     rolls to `rollTime` (else `start`:00); before-window → same day,
 *     at/after → next day. OFF by default (sends any hour that isn't blocked).
 *   - Optional `noSunday`: roll a Sunday result to Monday. OFF by default.
 *
 * Async because it reads the firm's days off, like prevBusinessDay.
 *
 * @param {Date|string|number} from
 * @param {object} opts {delayMs, jitterMin, rollTime, dayWindow, noSunday, timezone}
 * @returns {Promise<Date>}
 */
async function nextOpenTime(from, opts = {}) {
  const {
    delayMs   = 0,
    jitterMin = 0,
    rollTime  = null,
    dayWindow = null,
    noSunday  = false,
    timezone  = firmTz(),
  } = opts;

  const fromMs = from instanceof Date ? from.getTime() : new Date(from).getTime();
  const jit = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo + 1));

  let base = DateTime.fromJSDate(new Date(fromMs + delayMs), { zone: timezone });
  if (jitterMin > 0) base = base.plus({ minutes: jit(-jitterMin, jitterMin) });

  // Days off over a forward window wide enough for any block + roll.
  const rangeStartStr = base.minus({ days: 1 }).toFormat('yyyy-LL-dd');
  const rangeEndStr   = base.plus({ days: 16 }).toFormat('yyyy-LL-dd');
  const restricted = await daysOff(moment(rangeStartStr), moment(rangeEndStr));

  // Roll out of a closed block to just after it ends.
  if (isSlotRestricted(base, restricted)) {
    let cursor = base.startOf('day');
    // erev evening: base's own date is open, the block starts the next day
    if (!isDayRestricted(cursor.toFormat('yyyy-LL-dd'), restricted)) {
      cursor = cursor.plus({ days: 1 });
    }
    // walk to the last contiguous restricted date
    let guard = 0;
    while (guard < 16 && isDayRestricted(cursor.plus({ days: 1 }).toFormat('yyyy-LL-dd'), restricted)) {
      cursor = cursor.plus({ days: 1 });
      guard++;
    }
    const { end } = restricted.get(cursor.toFormat('yyyy-LL-dd'));
    const [eh, em] = (end || rollTime || '09:00').split(':').map(Number);
    base = (end ? cursor : cursor.plus({ days: 1 })).set({ hour: eh, minute: em, second: 0, millisecond: 0 });
    if (jitterMin > 0) base = base.plus({ minutes: jit(0, jitterMin) }); // forward only — never back into the block
  }

  // Optional sending-hours window.
  if (dayWindow && (base.hour < dayWindow.start || base.hour >= dayWindow.end)) {
    const [rh, rm] = (rollTime || `${String(dayWindow.start).padStart(2, '0')}:00`).split(':').map(Number);
    let target = base.hour >= dayWindow.end ? base.plus({ days: 1 }) : base;
    base = target.set({ hour: rh, minute: rm, second: 0, millisecond: 0 });
    let guard = 0;
    while (guard < 16 && isSlotRestricted(base, restricted)) {
      base = base.plus({ days: 1 }).set({ hour: rh, minute: rm, second: 0, millisecond: 0 });
      guard++;
    }
  }

  // Optional Sunday skip.
  if (noSunday && base.weekday === 7) {
    const [rh, rm] = (rollTime || '09:00').split(':').map(Number);
    let guard = 0;
    do {
      base = base.plus({ days: 1 }).set({ hour: rh, minute: rm, second: 0, millisecond: 0 });
      guard++;
    } while (guard < 16 && (base.weekday === 7 || isSlotRestricted(base, restricted)));
  }

  return base.toUTC().toJSDate();
}

function nextFriendlyTime(from, offsetMs, opts = {}) {
  const {
    timezone      = firmTz(),
    friCutoffHour = 19,
    fallbackTime  = '09:00',
  } = opts;

  const startMs = (from instanceof Date ? from.getTime() : new Date(from).getTime()) + offsetMs;
  let target = DateTime.fromJSDate(new Date(startMs), { zone: timezone });

  // Luxon weekday: 1 = Mon ... 7 = Sun
  const isFriLate = target.weekday === 5 && target.hour >= friCutoffHour;
  const isWeekend = target.weekday === 6 || target.weekday === 7;

  if (isFriLate || isWeekend) {
    let next = target;
    do {
      next = next.plus({ days: 1 });
    } while (next.weekday !== 1); // roll to Monday

    const [h, m] = fallbackTime.split(':').map(Number);
    target = next.set({ hour: h, minute: m, second: 0, millisecond: 0 });
  }

  return target.toJSDate();
}

// ─────────────────────────────────────────────────────────────
// Exports
// ─────────────────────────────────────────────────────────────

module.exports = {
  isWorkday,
  nextBusinessDay,
  prevBusinessDay,
  nextOpenTime,
  fetchHebcalEvents,
  buildRestrictedSet,
  isDayRestricted,
  daysOff,
  openStates,
  UNKNOWN,
  isSlotRestricted,   // Follow-ups F3: the digest's firm-zone "office open at this slot" (isWorkday reads the server's zone)
  nextFriendlyTime,
  loadRules,
  opensAt,
  nightHours,
  _reset: () => { asked = { key: null, items: null, at: 0 }; },   // tests
};