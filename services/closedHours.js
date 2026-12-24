// services/closedHours.js
//
/**
 * What lib/closedDays.js (pure) and services/calendarService.js need from the
 * database about the firm's closed days:
 *
 *   stored()         app_settings `firm_calendar_data`, which
 *     services/closedDaysService.js writes: holiday dates and sunset times
 *     about two years ahead. itemsOf / sunOf put it in the shape
 *     lib/closedDays.js expand() takes.
 *   lastGood / keepGood  the last rule list that could be read, kept in
 *     app_settings `firm_closed_days_last_good`.
 *
 * A read failure here is never "open": the caller asks the outside source,
 * falls back to the rules' own hours, or stops.
 */
'use strict';

const firmConfig = require('../lib/firmConfig');

const SAY_EVERY_MS = 60 * 60 * 1000;
// Per tenant, by its database handle: `kept` the list text known to be saved,
// `saidAt` when the broken list was last reported, `sunAt` when missing sunset
// times were, `datesAt` / `movedAt` the two others; `text` / `data` the calendar data last parsed.
let known = new WeakMap();
const of = (db) => { if (!known.has(db)) known.set(db, { kept: null, saidAt: 0, sunAt: 0, datesAt: 0, movedAt: 0, text: null, data: null }); return known.get(db); };

/** The stored calendar data, or null: { from, to, zip, sunsets, holidays }. */
function stored() {
  const text = firmConfig.cfg('firm_calendar_data');
  const db = firmConfig.dbHandle();
  if (!text || !db) return null;
  const c = of(db);
  if (c.text !== text) {
    c.text = text; c.data = null;
    try { c.data = JSON.parse(text); } catch (err) { console.error('[calendar] firm_calendar_data unreadable:', err.message); }
  }
  return c.data;
}

const covers = (data, from, to) => !!data && data.from <= from && data.to >= to;

/** The stored holidays as the outside source's items: every calendar's, or one's. */
const itemsOf = (data, only) => Object.entries((data && data.holidays) || {}).filter(([name]) => !only || name === only)
  .flatMap(([, list]) => list.map(([date, title]) => ({ date, title, category: 'holiday' })));

const DEFAULTS = Object.freeze({ before: 40, after: 72 });
/** A stored number of minutes, or the default where there is none. */
const minutes = (v, which) => (v != null && /^\d{1,3}$/.test(String(v).trim()) ? Number(v) : DEFAULTS[which]);

/** expand()'s `sun`, or null where no sunset is stored. */
function sunOf(data, { before = minutes(firmConfig.cfg('shabbos_lead_min'), 'before'), after = minutes(firmConfig.cfg('shabbos_end_min'), 'after') } = {}) {
  if (!data || !Array.isArray(data.sunsets)) return null;
  const zero = Date.parse(`${data.from}T00:00:00Z`);
  return { before, after, at: (day) => data.sunsets[Math.round((Date.parse(`${day}T00:00:00Z`) - zero) / 86400000)] || null };
}

/**
 * Is any of the next `days` days without a usable sunset? (The monthly job
 * keeps two years.) Asked of the times themselves, not of `to`: a list shorter
 * than it says would put the firm on its fixed hours with nobody told.
 */
function sunRunsOut(data, days = 45) {
  if (!data || !Array.isArray(data.sunsets) || !(Date.parse(data.to) >= Date.now() + days * 86400000)) return true;
  const first = Math.floor((Date.now() - Date.parse(`${data.from}T00:00:00Z`)) / 86400000);
  if (!(first >= 0)) return true;
  for (let i = first; i <= first + days; i++) if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(data.sunsets[i] || '')) return true;
  return false;
}

/** The ZIP code at the end of an address (a list of lines), or null. */
function zipOf(a) {
  const m = /\b(\d{5})(?:-\d{4})?\s*$/.exec(Array.isArray(a) && a.length ? String(a[a.length - 1]) : '');
  return m ? m[1] : null;
}

/** Say that rules which follow the sun are, or soon will be, on their fixed hours: at most once an hour. Never throws. */
async function sayNoSun() {
  const db = firmConfig.dbHandle();
  if (!db || Date.now() - of(db).sunAt < SAY_EVERY_MS) return;
  of(db).sunAt = Date.now();
  await require('../lib/alerting').alert(db, {   // lazy, as below
    source: 'app', kind: 'closed_days_no_sunset', group_key: 'app:closed_days_no_sunset', severity: 'critical',
    title: 'Sunset times are missing or about to run out; closed days then use their fixed hours',
    message: 'The firm may be treated as open after sunset. Open Availability Manager → The firm and save, or run the job that calls generate_firm_blocks.',
  });
}

/** Say that the stored sunsets are another ZIP code's: at most once an hour. Never throws. */
async function sayMoved(data) {
  const db = firmConfig.dbHandle(), zip = zipOf(firmConfig.cfgJson('firm_address'));
  if (!db || !zip || !data.zip || data.zip === zip || Date.now() - of(db).movedAt < SAY_EVERY_MS) return;
  of(db).movedAt = Date.now();
  await require('../lib/alerting').alert(db, {   // lazy, as below
    source: 'app', kind: 'closed_days_zip', group_key: 'app:closed_days_zip', severity: 'error',
    title: `Sunset times are for ZIP ${data.zip}; the firm's address is now in ${zip}`,
    message: 'Closed days that follow the sun still use the old place. Open Availability Manager → The firm, change anything there and save: the times are then looked up again.',
  });
}

/** Say that holiday dates could not be had, so automated messages wait: at most once an hour. Never throws. */
async function sayNoDates(why) {
  const db = firmConfig.dbHandle();
  if (!db || Date.now() - of(db).datesAt < SAY_EVERY_MS) return;
  of(db).datesAt = Date.now();
  await require('../lib/alerting').alert(db, {   // lazy, as below
    source: 'app', kind: 'closed_days_no_dates', group_key: 'app:closed_days_no_dates', severity: 'critical',
    title: 'Holiday dates are missing; automated messages are on hold',
    message: `None are stored for these days, and they could not be looked up (${why}). Messages wait and are tried again every few minutes. Open Availability Manager → The firm and save, or run the job that calls generate_firm_blocks.`,
  });
}

const lastGood = () => firmConfig.cfg('firm_closed_days_last_good');

/** Save the list that was just read, when it is not the one already saved. Never throws. */
async function keepGood(text) {
  const db = firmConfig.dbHandle();
  if (!db || of(db).kept === text) return;
  if (lastGood() === text) { of(db).kept = text; return; }
  try {
    await db.query(
      `INSERT INTO app_settings (\`key\`, \`value\`, is_secret, is_editable) VALUES ('firm_closed_days_last_good', ?, 0, 0)
       ON DUPLICATE KEY UPDATE \`value\` = VALUES(\`value\`)`, [text]);
    of(db).kept = text;
  } catch (err) { console.error('[calendar] could not save the last good closed-day list:', err.message); }
}

/**
 * Report a list nobody can read: at most once an hour per process, because this
 * is reached at every send. Never throws.
 */
async function sayBroken(why, usingCopy) {
  const db = firmConfig.dbHandle();
  if (!db || Date.now() - of(db).saidAt < SAY_EVERY_MS) return;
  of(db).saidAt = Date.now();
  // lazy: alerting reaches the senders, and they ask calendarService
  await require('../lib/alerting').alert(db, {
    source: 'app', kind: 'closed_days_unreadable', group_key: 'app:closed_days_unreadable', severity: 'critical',
    title: usingCopy ? 'The closed-days list cannot be read; using the last good copy' : 'The closed-days list cannot be read; automated messages are on hold',
    message: `${why}. ${usingCopy
      ? 'Nothing is held up, but a change made since that copy is not in force.'
      : 'There is no saved copy, so automated messages wait and are tried again every few minutes.'} Fix it in Availability Manager → The firm.`,
  });
}

const _reset = () => { known = new WeakMap(); };

module.exports = { stored, covers, itemsOf, sunOf, sunRunsOut, zipOf, minutes, sayNoSun, sayMoved, sayNoDates, lastGood, keepGood, sayBroken, _reset };
