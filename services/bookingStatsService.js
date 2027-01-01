// services/bookingStatsService.js
//
// The counts of a public booking page, per booking view (leads L3b): how many
// times it was opened, how many bookings were made on it, and where the
// visitors came from. Read by GET /api/booking-views/stats
// (routes/api.bookingViews.js). And the counts of a landing page, per page
// (leads L3d): pageStats(), read by GET /api/pages/stats (routes/api.pages.js).
// Nothing else reads either. It reads only; nothing here writes.
//
// ONE SET OF STATEMENTS FOR BOTH. The window, the visits and the value lists
// are the same statements with the kind of visit bound (booking → the row is a
// booking_views.id, page → a pages.id, lib/pageVisit.js KINDS), folded by the
// same functions. A page has no bookings: its answer has none, and its src is
// one more value list. A visit is never read under the other kind, so a page
// and a booking view that share an id never share a count.
//
// WHAT IS COUNTED, EXACTLY
//   visits        rows of page_visits (kind booking) for the view, visited_at
//                 inside the window. One row = one load of the page that ran
//                 its script (services/pageVisitService.js).
//   visitor_days  the distinct visitor_day_hash values among those rows, plus
//                 ONE for every row that has none. The hash is the same for a
//                 visitor only within one UTC day (a new key every day), so
//                 this is "a visitor on a day", counted once per day they came
//                 — never people. A row without a hash had no client address
//                 to tell it apart by, so it is its own visitor-day.
//   bookings      rows of appts made on the view (appt_view_id), created
//                 inside the window (appt_create_date), that are not the
//                 successor of a reschedule (rescheduled_from_appt_id IS
//                 NULL: moving an appointment is not a new booking). Every
//                 status counts, canceled and no-show included: the booking
//                 happened. The original of a rescheduled appointment is the
//                 one that counts, by the day it was first made.
//   Visits and bookings are NOT linked row to row (page_visits.appt_id is
//   leads L3c). They are two counts over the same window, so bookings ÷ visits
//   is a comparison, not a funnel: a booking whose visit was never counted
//   (made before visits were counted, on a page whose report was blocked) or
//   was counted before the window began still counts, and the quotient can
//   pass 1.
//
// THE WINDOW is the firm's last N days, today included: it begins at the
// firm's midnight N-1 days ago. Both clocks it is compared with are UTC —
// page_visits.visited_at is UTC_TIMESTAMP(), appts.appt_create_date is NOW()
// on a pool whose session zone is UTC (services/timezoneService.js lists it
// so) — so the boundary is worked out ONCE, by the database, from its own
// clock and its named zones, and handed to the other statements as a UTC
// instant. The zone is a bound value (lib/firmTime.js firmTz(), the caller's).
// A server without the named zones answers NULL there; that is refused
// (BOOKING_STATS_NO_WINDOW), never read as "no rows".
//
// BY SOURCE: a visit's src is the page's attribution tag; a booking's tag is
// read back out of appts.appt_source by lib/bookingSrc.js apptSourceTag, the
// inverse of the function that wrote it — never by string functions in SQL.
//
// EVERY RESULT IS BOUNDED. src, the utm values and the referring host come
// from the visitor's own address bar (ad is one of two words, lib/pageVisit.js; the served host is a
// header any client can set while front_door_mode is off), so one visitor can make as many
// distinct values as the limiter lets through. Per view: at most SOURCE_FETCH
// tags are read and SOURCE_ROWS listed, TOP_VALUES of each other value, the
// remainder in one "other" number. The bookings by source are read up to
// BOOKING_SOURCE_ROWS groups; whatever that leaves out is in "other" too, so
// a view's total never depends on a cap.
'use strict';

const { apptSourceTag } = require('../lib/bookingSrc');

const DAYS = [7, 30, 90];
const DEFAULT_DAYS = 30;
const KIND = 'booking';
const PAGE_KIND = 'page';
const SOURCE_FETCH = 50;            // tags read per view, by visits
const SOURCE_ROWS = 10;             // tags listed per view
const TOP_VALUES = 10;              // of each utm value, of the referring host, of the ad click and of the served host, per view
const BOOKING_SOURCE_ROWS = 2000;   // (view, appt_source) groups read
// `host` is the host name the page was SERVED on (page_visits.host): the firm's
// own names and a client's own domain attached as a hostname. NULL ("none") =
// the request named no host that reads as one.
const VALUE_DIMS = ['utm_source', 'utm_medium', 'utm_campaign', 'ref_host', 'ad', 'host'];
// A landing page's lists: its tag is a value like the others (no bookings beside it).
const PAGE_DIMS = ['src', ...VALUE_DIMS];

// The one definition of ?days=. A request value is TEXT before it is anything
// else: an array, an object or a number is not a string of digits.
//   undefined → the default;  '7' | '30' | '90' → that number;  else null.
function parseDays(v) {
  if (v === undefined) return DEFAULT_DAYS;
  if (typeof v !== 'string' || !/^[0-9]{1,3}$/.test(v)) return null;
  const n = Number(v);
  return DAYS.includes(n) && String(n) === v ? n : null;
}

// since      the UTC instant of the firm's midnight (days - 1) days ago
// first_day  that day as the firm writes it
// counting_since  the firm's day of the first visit of this KIND ever recorded,
//                 or NULL. By kind: landing pages were counted later than
//                 booking pages, and each screen says since when ITS visits are.
// Binds, in the order the statement reads them: zone, days-1, zone, zone,
// days-1, kind, zone, now (NULL = the server's clock).
const WINDOW_SQL = `
  SELECT CONVERT_TZ(TIMESTAMP(DATE(CONVERT_TZ(n.now_utc, '+00:00', ?)) - INTERVAL ? DAY), ?, '+00:00') AS since,
         DATE_FORMAT(DATE(CONVERT_TZ(n.now_utc, '+00:00', ?)) - INTERVAL ? DAY, '%Y-%m-%d') AS first_day,
         DATE_FORMAT(CONVERT_TZ((SELECT MIN(visited_at) FROM page_visits WHERE kind = ?), '+00:00', ?), '%Y-%m-%d') AS counting_since
    FROM (SELECT COALESCE(?, UTC_TIMESTAMP()) AS now_utc) n`;

const VIEWS_SQL = 'SELECT id, slug, source_tag FROM booking_views ORDER BY id';
// The firm's own rows, drafts too: a page that was live last week has visits.
const PAGES_SQL = 'SELECT id, slug FROM pages ORDER BY id';

const VISITS_SQL = `
  SELECT target_id AS view_id, COUNT(*) AS visits,
         COUNT(DISTINCT visitor_day_hash) + SUM(visitor_day_hash IS NULL) AS visitor_days
    FROM page_visits
   WHERE kind = ? AND visited_at >= ?
   GROUP BY target_id`;

// One value of the visit, counted per view and cut to its top rows by the
// engine. The NULL group ("none") is always kept, first; then the biggest.
// Binds per block: kind, since, cap.
const dimSql = (col) => `
  SELECT '${col}' AS dim, view_id, val, n FROM (
    SELECT target_id AS view_id, ${col} AS val, COUNT(*) AS n,
           ROW_NUMBER() OVER (PARTITION BY target_id ORDER BY (${col} IS NULL) DESC, COUNT(*) DESC, ${col}) AS rn
      FROM page_visits
     WHERE kind = ? AND visited_at >= ?
     GROUP BY target_id, ${col}
  ) t WHERE rn <= ?`;
const BREAKDOWN_SQL = ['src', ...VALUE_DIMS].map(dimSql).join('\n  UNION ALL');

const BOOKED = 'appt_view_id IS NOT NULL AND rescheduled_from_appt_id IS NULL AND appt_create_date >= ?';
const BOOKINGS_SQL = `
  SELECT appt_view_id AS view_id, COUNT(*) AS bookings
    FROM appts
   WHERE ${BOOKED}
   GROUP BY appt_view_id`;
const BOOKING_SOURCES_SQL = `
  SELECT appt_view_id AS view_id, appt_source, COUNT(*) AS n
    FROM appts
   WHERE ${BOOKED}
   GROUP BY appt_view_id, appt_source
   ORDER BY n DESC, appt_view_id, appt_source
   LIMIT ?`;

const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function coded(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// The window of one request, from the database's own clock and zones.
// → { w, since } or throws (days and zone are judged first: nothing is read).
async function readWindow(db, kind, { days, zone, now }) {
  if (!DAYS.includes(days)) throw coded('BOOKING_STATS_DAYS', 'days must be 7, 30 or 90');
  if (typeof zone !== 'string' || zone === '') throw coded('BOOKING_STATS_ZONE', 'no time zone given');
  const back = days - 1;
  const [[w]] = await db.query(WINDOW_SQL, [zone, back, zone, zone, back, kind, zone, now]);
  const since = w && w.since;
  if (!(since instanceof Date) || Number.isNaN(since.getTime())) {
    throw coded('BOOKING_STATS_NO_WINDOW', 'The database could not work out where the firm\'s day begins (its time zone tables)');
  }
  return { w, since };
}

// The two reads of the visits of one kind since the boundary, not awaited:
// [ visits and visitor-days per target, every value list per target ].
function visitReads(db, kind, since) {
  const dimBinds = [];
  for (const dim of ['src', ...VALUE_DIMS]) dimBinds.push(kind, since, (dim === 'src' ? SOURCE_FETCH : TOP_VALUES) + 1);
  return [db.query(VISITS_SQL, [kind, since]), db.query(BREAKDOWN_SQL, dimBinds)];
}

// Map(target id → { row, visits, visitor_days, dims }) over the firm's own
// rows (`targets`). A visit to a row that is gone is nowhere.
function fold(targets, visitRows, dimRows) {
  const out = new Map();
  for (const t of targets) out.set(Number(t.id), { row: t, visits: 0, visitor_days: 0, dims: {} });
  for (const r of visitRows) {
    const e = out.get(Number(r.view_id));
    if (e) { e.visits = num(r.visits); e.visitor_days = num(r.visitor_days); }
  }
  for (const r of dimRows) {
    const e = out.get(Number(r.view_id));
    if (!e) continue;
    const d = e.dims[r.dim] || (e.dims[r.dim] = { none: 0, rows: [] });
    if (r.val == null) d.none = num(r.n);
    else d.rows.push({ value: String(r.val), n: num(r.n) });
  }
  // a UNION hands its rows back in no promised order: biggest first, then by name
  for (const e of out.values()) {
    for (const d of Object.values(e.dims)) d.rows.sort((a, b) => (b.n - a.n) || byName(a.value, b.value));
  }
  return out;
}

// One value of a target's visits: { none, top: at most TOP_VALUES, other },
// so none + top + other is always the target's visits.
function valueList(e, dim) {
  const d = e.dims[dim] || { none: 0, rows: [] };
  const top = d.rows.slice(0, TOP_VALUES).map((r) => ({ value: r.value, visits: r.n }));
  return { none: d.none, top, other: Math.max(0, e.visits - d.none - top.reduce((s, r) => s + r.visits, 0)) };
}

// → { days, zone, since, first_day, counting_since, views: [ … ] }
//   db    anything with query(sql, params) → [rows]
//   days  7, 30 or 90 (anything else throws: the route validates first)
//   zone  the firm's zone, from the caller (firmTz())
//   now   a Date to stand in for the server's clock — tests only
async function stats(db, { days, zone, now = null }) {
  const { w, since } = await readWindow(db, KIND, { days, zone, now });

  const [[views], [visitRows], [dimRows], [bookRows], [bookSrcRows]] = await Promise.all([
    db.query(VIEWS_SQL),
    ...visitReads(db, KIND, since),
    db.query(BOOKINGS_SQL, [since]),
    db.query(BOOKING_SOURCES_SQL, [since, BOOKING_SOURCE_ROWS]),
  ]);

  const out = fold(views, visitRows, dimRows);
  for (const e of out.values()) { e.view = e.row; e.bookings = 0; e.booked = new Map(); }
  for (const r of bookRows) {
    const e = out.get(Number(r.view_id));
    if (e) e.bookings = num(r.bookings);
  }
  for (const r of bookSrcRows) {
    const e = out.get(Number(r.view_id));
    if (!e) continue;
    const tag = apptSourceTag(r.appt_source == null ? null : String(r.appt_source), e.view);
    e.booked.set(tag, (e.booked.get(tag) || 0) + num(r.n));
  }

  return {
    days,
    zone,
    since: since.toISOString(),
    first_day: w.first_day || null,
    counting_since: w.counting_since || null,
    views: [...out.values()].map(shape),
  };
}

function shape(e) {
  const o = {
    id: Number(e.view.id),
    slug: String(e.view.slug),
    visits: e.visits,
    visitor_days: e.visitor_days,
    bookings: e.bookings,
    sources: sources(e),
  };
  for (const dim of VALUE_DIMS) o[dim] = valueList(e, dim);
  return o;
}

// The counts of the firm's landing pages (leads L3d): the arguments, the
// window and the refusals of stats().
// → { days, zone, since, first_day, counting_since, pages: [ … ] }
//   one entry per row of pages, a draft and a page nobody opened included:
//   { id, slug, visits, visitor_days, and one { none, top, other } for each
//     of PAGE_DIMS }. Every list is at most TOP_VALUES long.
async function pageStats(db, { days, zone, now = null }) {
  const { w, since } = await readWindow(db, PAGE_KIND, { days, zone, now });
  const [[pages], [visitRows], [dimRows]] = await Promise.all([
    db.query(PAGES_SQL),
    ...visitReads(db, PAGE_KIND, since),
  ]);
  const out = fold(pages, visitRows, dimRows);
  return {
    days,
    zone,
    since: since.toISOString(),
    first_day: w.first_day || null,
    counting_since: w.counting_since || null,
    pages: [...out.values()].map((e) => {
      const o = { id: Number(e.row.id), slug: String(e.row.slug), visits: e.visits, visitor_days: e.visitor_days };
      for (const dim of PAGE_DIMS) o[dim] = valueList(e, dim);
      return o;
    }),
  };
}

// The tags of a view, visits beside bookings.
//   none   no tag at all: { visits, bookings }
//   rows   at most SOURCE_ROWS tags: { src, visits, bookings }. Ordered by
//          bookings, then visits, then name — a booking cannot be made up by
//          the thousand, a tag on a visit can, so invented tags sort last.
//          visits is null for a tag with bookings that was not among the
//          SOURCE_FETCH tags read: its visits are not known apart, and are
//          in `other`.
//   other  everything not listed, so none + rows + other = the view's totals
function sources(e) {
  const d = e.dims.src || { none: 0, rows: [] };
  const cut = d.rows.length >= SOURCE_FETCH;
  const seen = new Map(d.rows.slice(0, SOURCE_FETCH).map((r) => [r.value, r.n]));
  const tags = new Set([...seen.keys(), ...[...e.booked.keys()].filter((k) => k !== null)]);
  const all = [...tags].map((src) => ({
    src,
    visits: seen.has(src) ? seen.get(src) : (cut ? null : 0),
    bookings: e.booked.get(src) || 0,
  }));
  all.sort((a, b) => (b.bookings - a.bookings) || ((b.visits || 0) - (a.visits || 0)) || byName(a.src, b.src));
  const rows = all.slice(0, SOURCE_ROWS);
  const none = { visits: d.none, bookings: e.booked.get(null) || 0 };
  return {
    none,
    rows,
    other: {
      visits: Math.max(0, e.visits - none.visits - rows.reduce((s, r) => s + (r.visits || 0), 0)),
      bookings: Math.max(0, e.bookings - none.bookings - rows.reduce((s, r) => s + r.bookings, 0)),
    },
  };
}

module.exports = {
  stats, pageStats, parseDays,
  DAYS, DEFAULT_DAYS, SOURCE_FETCH, SOURCE_ROWS, TOP_VALUES, BOOKING_SOURCE_ROWS, VALUE_DIMS, PAGE_DIMS,
  WINDOW_SQL, VIEWS_SQL, PAGES_SQL, VISITS_SQL, BREAKDOWN_SQL, BOOKINGS_SQL, BOOKING_SOURCES_SQL,
};
