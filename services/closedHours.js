// services/closedHours.js
//
/**
 * What lib/closedDays.js (pure) and services/calendarService.js need from the
 * database about the firm's closed days:
 *
 *   storedClosures()  the closures services/firmBlocksService.js wrote to
 *     firm_blocks, with their real start and end (sunset). They replace a
 *     rule's fixed `eve` / `end` (withStoredHours), and give a holiday
 *     calendar's dates when the outside source is down (storedHolidays).
 *   lastGood / keepGood  the last rule list that could be read, kept in
 *     app_settings `firm_closed_days_last_good`.
 *
 * A read failure here is never "open": the caller falls back to the rules'
 * own hours, or stops.
 */
'use strict';

const { DateTime } = require('luxon');
const firmConfig = require('../lib/firmConfig');

const TTL_MS = 10 * 60 * 1000;
const SQL = `SELECT DATE_FORMAT(block_start, '%Y-%m-%dT%H:%i') AS starts, DATE_FORMAT(block_end, '%Y-%m-%dT%H:%i') AS ends, label, source, active
               FROM firm_blocks WHERE source <> 'manual' ORDER BY block_start`;
const SAY_EVERY_MS = 60 * 60 * 1000;
// Per tenant, by its database handle: { at, rows } the closures, `kept` the list
// text known to be saved, `saidAt` when the broken list was last reported.
let known = new WeakMap();
const of = (db) => { if (!known.has(db)) known.set(db, { at: 0, rows: null, kept: null, saidAt: 0 }); return known.get(db); };

/** [{ starts, ends, label, source }], 'YYYY-MM-DDTHH:mm' in the firm's own time. */
async function storedClosures() {
  const db = firmConfig.dbHandle();
  if (!db) return [];
  const c = of(db);
  if (c.rows && Date.now() - c.at < TTL_MS) return c.rows;
  try {
    const [rows] = await db.query(SQL);
    c.rows = rows.filter((r) => r.starts && r.ends && r.starts < r.ends);
    c.at = Date.now();
    return c.rows;
  } catch (err) {
    console.error('[calendar] stored closures unreadable:', err.message);
    return c.rows || [];
  }
}

/**
 * Give each closed day its real hours: where a stored closure covers the day,
 * its start replaces the rule's evening-before start and its end the rule's
 * reopening. Only for a rule that begins the evening before: a rule for the
 * plain civil day is not a sunset closure. Changes and returns `map`.
 */
function withStoredHours(map, closures) {
  for (const [day, c] of map) {
    if (c.effect !== 'closed' || !c.eve) continue;
    const noon = `${day}T12:00`;
    const b = closures.find((x) => x.active !== 0 && x.starts < noon && x.ends > noon);
    if (!b) continue;
    const before = DateTime.fromISO(day, { zone: 'utc' }).minus({ days: 1 }).toISODate();
    if (b.starts.slice(0, 10) === before) c.eve = b.starts.slice(11);
    if (b.ends.slice(0, 10) === day) c.end = b.ends.slice(11);
  }
  return map;
}

/**
 * Holiday items in the outside source's shape, read back from the stored
 * closures ("Shabbos, Pesach I, Pesach II" over three days). null when they
 * do not reach over the whole range: the caller must not read that as "none".
 * A closure switched off in Availability Manager opens the calendar for
 * booking; the date is still the holiday, so `active` is not asked here.
 */
function storedHolidays(closures, startStr, endStr) {
  if (!closures.length || closures[0].starts.slice(0, 10) > startStr || closures[closures.length - 1].ends.slice(0, 10) < endStr) return null;
  const out = [];
  const near = closures.filter((x) => x.source === 'yom_tov' && x.ends.slice(0, 10) >= startStr && x.starts.slice(0, 10) <= endStr);
  // Ordered by start: one that begins inside another is a piece of it.
  for (const b of near.filter((x, i) => !near.slice(0, i).some((w) => w.ends > x.starts))) {
    const titles = String(b.label || '').split(', ').filter(Boolean);
    const withWeekly = titles[0] === 'Shabbos';
    if (withWeekly) titles.shift();
    let days = [];
    const last = DateTime.fromISO(b.ends.slice(0, 10), { zone: 'utc' });
    for (let d = DateTime.fromISO(b.starts.slice(0, 10), { zone: 'utc' }).plus({ days: 1 }); d <= last; d = d.plus({ days: 1 })) days.push(d);
    if (withWeekly) days = days.filter((d) => d.weekday !== 6);
    if (days.length !== titles.length) return null;   // a label nobody can place: not known
    days.forEach((d, i) => out.push({ date: d.toISODate(), title: titles[i], category: 'holiday' }));
  }
  return out;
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
      : 'There is no saved copy, so automated messages wait and are tried again every few minutes.'} Fix the setting "Closed & quiet days" (firm_closed_days).`,
  });
}

const _reset = () => { known = new WeakMap(); };

module.exports = { storedClosures, withStoredHours, storedHolidays, lastGood, keepGood, sayBroken, _reset };
