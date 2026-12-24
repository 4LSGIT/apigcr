// tests/helpers/firmTimeCapture2b.js
//
// One call per KIND of firm-zone use in lane 2b's files (tenancy T8d-2b), at
// fixed instants around the two 2026 US clock changes. The same code ran on
// the commit BEFORE the lane (module-scope FIRM_TZ) to produce
// tests/fixtures/firmTime2b.golden.json, and runs on the lane in
// tests/firmTime.lane2b.test.js — so "tenant 1 unchanged" is a comparison of
// outputs, not a claim. It calls only functions both commits export.
//
// `setNow(iso)` must move the process clock (Date.now and `new Date()`).
'use strict';

// instants: just before / after 2026-03-08 07:00Z (02:00 EST → 03:00 EDT),
// just before / after 2026-11-01 06:00Z (02:00 EDT → 01:00 EST), and the
// late-evening hours where the firm's date is still the day before UTC's.
const INSTANTS = [
  '2026-03-08T04:30:00.000Z', '2026-03-08T06:59:00.000Z', '2026-03-08T07:00:00.000Z', '2026-03-09T03:30:00.000Z',
  '2026-11-01T03:30:00.000Z', '2026-11-01T05:59:00.000Z', '2026-11-01T06:00:00.000Z', '2026-11-02T04:30:00.000Z',
  '2026-07-01T12:00:00.000Z',
];
const WALLS = ['2026-03-07 23:30:00', '2026-03-08 02:30:00', '2026-03-08 03:00:00', '2026-11-01 01:30:00', '2026-11-01 02:00:00', '2026-07-01 09:00:00'];

async function capture(setNow) {
  const tz = require('../../services/timezoneService');
  const task = require('../../services/taskService');
  const gcal = require('../../services/gcalService');
  const avail = require('../../services/availabilityService');
  const lists = require('../../services/esignPrefillLists');
  const contacts = require('../../services/contactService');
  const issues = require('../../services/issueReportService');
  const out = {};
  // Luxon settles an AMBIGUOUS wall time (the repeated autumn hour) by the
  // offset in force at the process's current time, so the clock is pinned
  // before the first conversion — a capture must not depend on the one before it.
  setNow('2026-01-01T00:00:00.000Z');

  // ── the core conversions (timezoneService: 37 requirers go through these)
  out.localToUTC = WALLS.map((w) => tz.localToUTC(new Date(w.replace(' ', 'T') + 'Z')).toISOString());
  out.utcToLocal = INSTANTS.map((i) => tz.utcToLocal(new Date(i)).toISO());
  out.parseUserDateTime = [...WALLS, '2026-03-08', '2026-11-01', '2026-03-08T02:30', '2026-11-01T01:30:00-04:00', '2026-03-08T07:00:00Z']
    .map((s) => tz.parseUserDateTime(s).toISOString());
  out.nowLocal = INSTANTS.map((i) => { setNow(i); return tz.nowLocal().toISO(); });

  // ── an appointment time on its way to the calendar, and the slot grid
  out.gcalTime = WALLS.map((w) => gcal._normalizeTime(w.replace(' ', 'T')));
  out.gcalDate = gcal._normalizeTime('2026-03-08');
  out.slotMs = WALLS.map((w) => avail.localStrToMs(w));
  out.slots = [
    avail.walkSlots([{ start: Date.parse('2026-03-08T05:00:00Z'), end: Date.parse('2026-03-08T09:00:00Z') }], { lengthMin: 30, granularityMin: 30 }),
    avail.walkSlots([{ start: Date.parse('2026-11-01T04:00:00Z'), end: Date.parse('2026-11-01T08:00:00Z') }], { lengthMin: 30, granularityMin: 30 }),
  ];

  // ── a reminder's schedule: 08:00 firm time on the due / start date
  const jobs = [];
  const db = { query: async (sql, params) => { if (/INSERT INTO scheduled_jobs/.test(sql)) jobs.push(params[0].toISOString()); return [{ insertId: 7, affectedRows: 1 }]; } };
  setNow('2026-01-01T00:00:00.000Z');
  for (const d of ['2026-03-07', '2026-03-08', '2026-03-09', '2026-10-31', '2026-11-01', '2026-11-02', '2026-07-01']) {
    await task.scheduleDueReminder(db, 1, d);
    await task.scheduleStartReminder(db, 1, d);
  }
  out.reminders = jobs;

  // ── "today" and dates rendered in the firm's zone
  out.firmToday = INSTANTS.map((i) => lists.firmToday(new Date(i)).toISODate());
  out.stampDate = INSTANTS.map((i) => task.fmtStampDate(new Date(i)));
  out.birthdays = INSTANTS.map((i) => { setNow(i); return contacts.birthdayDays('next7').slice(0, 2); });
  out.birthdaysAt = contacts.birthdayDays('this_month', '2026-03-08').length;
  out.issueFiled = INSTANTS.map((i) => /from ([A-Z][a-z]{2} \d+, \d{4})/.exec(issues.buildReplyEmail({ id: 1, kind: 'bug', note: 'n', createdAt: i, outcome: { label: 'Fixed', text: 't' }, message: 'm', firstName: 'A' }).text)?.[1] ?? null);
  return out;
}

module.exports = { capture, INSTANTS, WALLS };
