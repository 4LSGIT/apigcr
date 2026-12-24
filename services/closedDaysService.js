// services/closedDaysService.js
//
/**
 * The firm's closed and quiet days as something a person edits (Availability
 * Manager → The firm) and a monthly job keeps up. Everything comes out of one
 * list, app_settings `firm_closed_days` (lib/closedDays.js):
 *
 *   firm_closed_days                    the rules
 *   firm_calendars                      the holiday calendars turned on
 *   firm_hours                          when the firm opens and closes
 *   firm_night                          when automated messages to clients wait
 *                                       for the morning
 *   shabbos_lead_min, shabbos_end_min   minutes before / after sunset, for
 *                                       every rule that follows the sun
 *   firm_calendar_data                  WRITTEN HERE: holiday dates and sunset
 *                                       times, about two years ahead, so that
 *                                       no send and no schedule waits on the
 *                                       outside source (read by closedHours)
 *   firm_blocks, source 'rule'          WRITTEN HERE: the closed stretches the
 *                                       booking engine keeps free
 *
 * view()    what the page shows, for the stored list or for a draft of it
 * save()    a draft → all of the above, in one transaction
 * refresh() the monthly job (`generate_firm_blocks`): newer dates, further ahead
 *
 * The outside source is Hebcal: holiday dates, and sunset for the ZIP code in
 * the firm's address. It is asked BEFORE anything is written, and an answer
 * with a hole in it is an error: a missing sunset would leave the calendar
 * open on an evening the firm is closed.
 *
 * Writing the closures replaces every generated one that is not over yet,
 * inside a transaction that holds the settings rows: a save and the job cannot
 * leave the closures of an older list behind. Rows of source 'manual' are
 * never touched, and closures already over stay as they were.
 */
'use strict';

const crypto = require('crypto');
const { DateTime } = require('luxon');
const closedDays = require('../lib/closedDays');
const closedHours = require('./closedHours');
const firmConfig = require('../lib/firmConfig');
const { withTransaction, retryOnDeadlock } = require('../lib/withTransaction');

const FIRM_TZ = process.env.FIRM_TIMEZONE || 'America/Detroit';
const KEYS = Object.freeze(['firm_calendars', 'firm_closed_days', 'firm_hours', 'firm_night', 'shabbos_end_min', 'shabbos_lead_min']);
const DATA_KEY = 'firm_calendar_data';
const MONTHS = 24, LEAST_MONTHS = 14;      // the least must outlast ENOUGH_DAYS
const TIMEOUT_MS = 10000;
const CHUNK_DAYS = 180;       // the most sunsets one request answers
const BACK_DAYS = 31;         // a stretch that began before today, a date just gone
const ENOUGH_DAYS = 400;      // what the page shows and the engines ask for
const YEAR_DAYS = 365;
const MAX_BYTES = 60000;      // app_settings.value is TEXT, and a longer value is cut without an error
const MAX_GAP_DAYS = 400;     // a Jewish year is at most 385
const JOB_CRON = '45 7 1 * *';

class RefusedError extends Error {
  constructor(status, message, code) { super(message); this.httpStatus = status; this.code = code; }
}

const today = () => DateTime.now().setZone(FIRM_TZ).startOf('day');
const str = (d) => d.toFormat('yyyy-LL-dd');
const json = (text, fallback) => { try { const v = JSON.parse(text); return v == null ? fallback : v; } catch (_) { return fallback; } };
const usedBy = (rules) => Object.keys(closedDays.CALENDARS).filter((c) => closedDays.usesCalendar(rules, c));

// ─────────────────────────────────────────────────────────────
// The outside source
// ─────────────────────────────────────────────────────────────

async function ask(url) {
  const ctl = new AbortController();
  const tid = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetch(url, { signal: ctl.signal });
    if (!r.ok) throw new Error(`it answered ${r.status}`);
    return await r.json();
  } catch (err) {
    throw new RefusedError(502, `The holiday and sunset times could not be looked up (hebcal.com: ${err.message}). Try again in a few minutes.`, 'SOURCE_DOWN');
  } finally { clearTimeout(tid); }
}

/** [[date, title]] of every holiday from `from` to `to`. */
const SOURCES = Object.freeze({
  jewish: async (from, to) => {
    const d = await ask(`https://www.hebcal.com/hebcal?cfg=json&v=1&maj=on&min=on&mod=on&mf=on&start=${from}&end=${to}`);
    const items = ((d && d.items) || []).filter((i) => i.category === 'holiday').map((i) => [String(i.date).slice(0, 10), i.title]);
    const cal = closedDays.CALENDARS.jewish;
    for (const day of cal.groups['Yom Tov']) {
      const at = [from, ...items.filter(([, title]) => cal.matches(title, day)).map(([date]) => date), to];
      if (at.some((d, i) => i && (Date.parse(d) - Date.parse(at[i - 1])) / 86400000 > MAX_GAP_DAYS)) {
        throw new RefusedError(502, `The holiday dates came back incomplete (hebcal.com: ${day}). Try again in a few minutes.`, 'SOURCE_DOWN');
      }
    }
    return items;
  },
});

/** Sunset for every date from `from` to `to`, 'HH:MM' on the firm's clock, one per day with none missing. */
async function sunsets(zip, from, to) {
  const chunks = [];
  for (let a = from; a <= to; a = a.plus({ days: CHUNK_DAYS })) chunks.push([a, DateTime.min(a.plus({ days: CHUNK_DAYS - 1 }), to)]);
  const parts = await Promise.all(chunks.map(([a, b]) => ask(`https://www.hebcal.com/zmanim?cfg=json&zip=${zip}&start=${str(a)}&end=${str(b)}`)));
  const by = Object.assign({}, ...parts.map((p, i) => {
    const s = p && p.times && p.times.sunset;
    return typeof s === 'string' ? { [str(chunks[i][0])]: s } : s;     // one day alone is not a map
  }));
  const out = [];
  for (let d = from; d <= to; d = d.plus({ days: 1 })) {
    const t = by[str(d)] ? DateTime.fromISO(by[str(d)], { zone: FIRM_TZ }) : null;
    if (!t || !t.isValid) throw new RefusedError(502, `No sunset time came back for ${str(d)} (hebcal.com). Try again in a few minutes.`, 'SOURCE_DOWN');
    out.push(t.toFormat('HH:mm'));
  }
  return out;
}

const { zipOf } = closedHours;
const firmZip = () => zipOf(firmConfig.cfgJson('firm_address'));

// The last answer: a draft is previewed several times and then saved.
let asked = { key: null, data: null };

/**
 * The dates and sunsets this list needs: `have` when it reaches far enough,
 * else asked for. → { from, to, zip, sunsets: ['HH:MM'…] | null, holidays: { name: [[date, title]…] } }
 */
async function gather({ rules, calendars, have, fresh = false, months = MONTHS, zip = firmZip() }) {
  const names = [...new Set([...calendars, ...usedBy(rules)])].sort();
  const sun = rules.some(closedDays.followsSun);
  if (sun && !zip) throw new RefusedError(400, 'Sunset times need a ZIP code at the end of the firm\'s address (YisraCase Config → Firm).');
  const t = today();
  const enough = (d) => !!d && d.from <= str(t.minus({ days: 10 })) && d.to >= str(t.plus({ days: ENOUGH_DAYS }))
    && names.every((n) => Array.isArray(d.holidays && d.holidays[n])) && (!sun || (Array.isArray(d.sunsets) && d.zip === zip));
  if (!fresh && enough(have)) return have;
  const from = t.minus({ days: BACK_DAYS }), to = t.plus({ months });
  const key = JSON.stringify([str(from), str(to), zip, names]);
  if (!fresh && asked.key === key && enough(asked.data)) return asked.data;
  const [suns, ...lists] = await Promise.all([sun ? sunsets(zip, from, to) : null, ...names.map((n) => SOURCES[n](str(from), str(to)))]);
  const data = { from: str(from), to: str(to), zip: sun ? zip : null, sunsets: suns, holidays: Object.fromEntries(names.map((n, i) => [n, lists[i]])) };
  asked = { key, data };
  return data;
}

// ─────────────────────────────────────────────────────────────
// The list as stored, and as sent
// ─────────────────────────────────────────────────────────────

const stamp = (raw) => crypto.createHash('sha256').update(JSON.stringify(KEYS.map((k) => (raw[k] == null ? null : raw[k])))).digest('hex').slice(0, 16);

async function readRaw(db, lock = false) {
  const [rows] = await db.query(`SELECT \`key\`, \`value\` FROM app_settings WHERE \`key\` IN (?) ORDER BY \`key\`${lock ? ' FOR UPDATE' : ''}`, [[...KEYS, DATA_KEY]]);
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

/** The stored rows → a list in the page's shape. `broken` says why the rules could not be read (then the last good copy, or none). */
function stored(raw) {
  let rules, broken = null;
  try { rules = closedDays.parse(raw.firm_closed_days == null ? '' : raw.firm_closed_days); } catch (err) {
    broken = err.message;
    try { rules = closedDays.parse(closedHours.lastGood()); } catch (_) { rules = []; }
  }
  const hours = json(raw.firm_hours, null);
  const on = json(raw.firm_calendars, null);
  const night = json(raw.firm_night, null);
  return {
    broken, rules,
    hours: hours && !closedDays.hoursProblem(hours) ? hours : closedDays.DEFAULT_HOURS,
    night: closedDays.nightProblem(night) ? closedDays.DEFAULT_NIGHT : night,
    before: closedHours.minutes(raw.shabbos_lead_min, 'before'), after: closedHours.minutes(raw.shabbos_end_min, 'after'),
    calendars: Array.isArray(on) ? on.filter((c) => closedDays.CALENDARS[c]) : usedBy(rules),
  };
}

/** A list somebody sent → the same shape, or throws a 400 that says what is wrong. */
function sent(b) {
  const no = (m) => { throw new RefusedError(400, m); };
  if (!b || typeof b !== 'object') no('Nothing was sent.');
  const bad = closedDays.problem(b.rules);
  if (bad) no(`The list of days ${bad}.`);
  const h = closedDays.hoursProblem(b.hours);
  if (h) no(`Firm hours: ${h}.`);
  if (b.night === undefined) no('This page is older than the app: it does not know the night hours. Nothing was saved. Load the page again and make your change there.');
  const n = closedDays.nightProblem(b.night);
  if (n) no(`Night hours: ${n}.`);
  for (const k of ['before', 'after']) if (!Number.isInteger(b[k]) || b[k] < 0 || b[k] > 180) no('Minutes around sunset must be a whole number from 0 to 180.');
  if (!Array.isArray(b.calendars) || !b.calendars.every((c) => typeof c === 'string' && Object.prototype.hasOwnProperty.call(closedDays.CALENDARS, c))) no('That is not a holiday calendar.');
  const off = usedBy(b.rules).find((c) => !b.calendars.includes(c));
  if (off) no(`Turn on the ${closedDays.CALENDARS[off].title} first: a day in the list uses it.`);
  const rules = b.rules.map(closedDays.clean);
  if (Buffer.byteLength(JSON.stringify(rules)) > MAX_BYTES) no('The list of days is too long to store.');
  return { rules, hours: b.hours, night: b.night, before: b.before, after: b.after, calendars: [...new Set(b.calendars)].sort() };
}

const expandOver = (list, data, from, to) =>
  closedDays.expand(list.rules, from, to, closedHours.itemsOf(data), closedHours.sunOf(data, list));

// ─────────────────────────────────────────────────────────────
// Read
// ─────────────────────────────────────────────────────────────

/** `draft`: a list to show instead of the stored one; `rule`: one more rule to give the next dates of. */
async function view(db, { draft = null, rule = null } = {}) {
  const raw = await readRaw(db);
  const have = json(raw[DATA_KEY], null);
  const list = draft ? sent(draft) : stored(raw);
  let probe = null;
  if (rule) {
    const bad = closedDays.problem([rule]);
    if (bad) throw new RefusedError(400, bad);
    probe = rule;
  }
  let data, warning = null;
  try { data = await gather({ rules: probe ? [...list.rules, probe] : list.rules, calendars: list.calendars, have }); } catch (err) {
    if (draft || !(err instanceof RefusedError)) throw err;
    data = have; warning = err.message;    // the stored list still opens, so it can be put right
  }
  const t = today(), from = str(t), items = closedHours.itemsOf(data);
  const days = expandOver(list, data, from, str(t.plus({ days: YEAR_DAYS })));
  return {
    broken: null, ...list, warning, stamp: stamp(raw), today: from,
    zip: firmZip(),
    days: Object.fromEntries(days),
    next: Object.fromEntries(list.rules.map((r) => [r.id, closedDays.nextDates(r, from, YEAR_DAYS, items, 1)[0] || null])),
    ...(probe ? { rule_next: closedDays.nextDates(probe, from, YEAR_DAYS, items, 3) } : {}),
    catalog: Object.fromEntries(Object.entries(closedDays.CALENDARS).map(([k, c]) => [k, { title: c.title, groups: c.groups }])),
  };
}

// ─────────────────────────────────────────────────────────────
// Write
// ─────────────────────────────────────────────────────────────

/** firm_blocks for this list: every generated closure that is not over is replaced. */
async function writeBlocks(conn, list, data) {
  const t = today(), now = DateTime.now().setZone(FIRM_TZ).toFormat("yyyy-LL-dd'T'HH:mm");
  const rows = closedDays.stretches(expandOver(list, data, str(t.minus({ days: 10 })), data.to)).filter((s) => s.ends > now);
  await conn.query("DELETE FROM firm_blocks WHERE source <> 'manual' AND block_end > ?", [now.replace('T', ' ')]);
  if (rows.length) {
    await conn.query(
      `INSERT INTO firm_blocks (block_start, block_end, label, source, generated_for) VALUES ?
       ON DUPLICATE KEY UPDATE block_start = VALUES(block_start), block_end = VALUES(block_end), label = VALUES(label), active = 1`,
      [rows.map((s) => [s.starts.replace('T', ' '), s.ends.replace('T', ' '), s.name.length > 120 ? `${s.name.slice(0, 119)}…` : s.name, 'rule', s.first])]);
  }
  return rows.length;
}

async function writeData(conn, data) {
  await conn.query(
    'INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) VALUES (?, ?, 0, 0) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)',
    [DATA_KEY, JSON.stringify(data)]);
}

/** The job that keeps the dates and closures reaching ahead. */
async function ensureJob(conn) {
  const [have] = await conn.query(
    `SELECT id FROM scheduled_jobs WHERE type = 'recurring' AND active = 1 AND status IN ('pending', 'running')
        AND JSON_UNQUOTE(JSON_EXTRACT(data, '$.function_name')) = 'generate_firm_blocks' LIMIT 1`);
  if (have.length) return;
  const first = DateTime.utc().startOf('month').plus({ months: 1 }).set({ hour: 7, minute: 45 }).toJSDate();
  await conn.query(
    "INSERT INTO scheduled_jobs (type, scheduled_time, status, name, data, recurrence_rule) VALUES ('recurring', ?, 'pending', ?, ?, ?)",
    [first, 'Closed days: holiday dates, sunset times and booking closures',
      JSON.stringify({ type: 'internal_function', function_name: 'generate_firm_blocks', params: { horizon_months: MONTHS } }), JOB_CRON]);
}

/** Tell IT which closed days are closed no more. Never throws: the list is saved. */
async function sayReopened(db, old, now, by) {
  const gone = old.filter((r) => r.effect === 'closed' && !now.some((x) => x.id === r.id && x.effect === 'closed'));
  if (!gone.length) return;
  const names = gone.map((r) => r.name).join(', ');
  try {
    const [[who]] = await db.query('SELECT user_name FROM users WHERE user = ?', [by]);
    await require('../lib/alerting').alert(db, {   // lazy: alerting reaches the senders, and they ask calendarService
      source: 'app', kind: 'closed_day_removed', group_key: 'app:closed_day_removed', severity: 'error',
      title: `No longer a closed day: ${names}`,
      message: `${(who && who.user_name) || 'Somebody'} changed the firm's list of closed days. On ${names} the firm can now be booked and automated messages go out. If that is a mistake, put it back in Availability Manager → The firm.`,
    });
  } catch (err) { console.error('[closedDays] could not report a removed closed day:', err.message); }
}

/** Store a draft. `was` = the stamp of the list it was made from. `by` = users.user. */
async function save(db, draft, { was, by }) {
  const list = sent(draft);
  const data = await gather({ rules: list.rules, calendars: list.calendars, have: json((await readRaw(db))[DATA_KEY], null) });
  const want = {
    firm_closed_days: JSON.stringify(list.rules), firm_hours: JSON.stringify(list.hours), firm_night: JSON.stringify(list.night), firm_calendars: JSON.stringify(list.calendars),
    shabbos_lead_min: String(list.before), shabbos_end_min: String(list.after),
  };
  let old;
  await retryOnDeadlock(() => withTransaction(db, async (conn) => {
    const raw = await readRaw(conn, true);
    old = stored(raw).rules;
    if (!list.rules.length && stored(raw).broken) throw new RefusedError(400, 'The stored list cannot be read, and saving this one would leave the firm open every day of the year. Add the firm\'s closed days first.', 'EMPTY_OVER_BROKEN');
    if (stamp(raw) !== was) throw new RefusedError(409, 'Somebody else changed this list since you opened it. Nothing was saved. Press Undo changes to see the list as it is now, and make your change again.', 'LIST_CHANGED');
    for (const k of KEYS) {
      // Not set means the usual night, so storing that would only be noise in the history.
      if (raw[k] === want[k] || (raw[k] == null && k === 'firm_night' && want[k] === JSON.stringify(closedDays.DEFAULT_NIGHT))) continue;
      await conn.query('INSERT INTO app_settings (`key`, `value`, is_secret, is_editable) VALUES (?, ?, 0, 1) ON DUPLICATE KEY UPDATE `value` = VALUES(`value`)', [k, want[k]]);
      await conn.query('INSERT INTO app_settings_versions (setting_key, old_value, new_value, changed_by, changed_via) VALUES (?, ?, ?, ?, ?)',
        [k, raw[k] == null ? null : raw[k], want[k], by, 'ui']);
    }
    await writeData(conn, data);
    await writeBlocks(conn, list, data);
    await ensureJob(conn);
  }, { retries: 1 }));
  firmConfig.invalidate();
  await sayReopened(db, old, list.rules, by);
  return view(db);
}

/** The monthly job. Throws when the source is down or the list cannot be read: the job runner tries again and reports it. */
async function refresh(db, { horizonMonths = MONTHS } = {}) {
  const months = Math.max(LEAST_MONTHS, Number(horizonMonths) || MONTHS);
  for (let turn = 1; ; turn++) {
    const raw = await readRaw(db);
    const list = stored(raw);
    if (list.broken) throw new Error(list.broken);
    const data = await gather({ ...list, have: null, fresh: true, months });
    const closures = await retryOnDeadlock(() => withTransaction(db, async (conn) => {
      if (stamp(await readRaw(conn, true)) !== stamp(raw)) return null;   // changed meanwhile: start over
      await writeData(conn, data);
      return writeBlocks(conn, list, data);
    }, { retries: 1 }));
    if (closures === null && turn < 3) continue;
    if (closures === null) throw new Error('the closed-days list kept changing');
    firmConfig.invalidate();
    return { closures, from: data.from, to: data.to };
  }
}

const _reset = () => { asked = { key: null, data: null }; };

module.exports = { view, save, refresh, gather, zipOf, usedBy, RefusedError, KEYS, DATA_KEY, _reset };
