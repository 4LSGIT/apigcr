// tests/helpers/firmTimeCapture2d.js
//
// One call per KIND of firm-zone use in lane 2d's files (tenancy T8d-2d: the
// functions that read env FIRM_TIMEZONE at call time), at fixed instants
// around the two 2026 US clock changes. The same code ran on the commit
// BEFORE the lane (a2e4e62) to produce tests/fixtures/firmTime2d.golden.json,
// and runs on the lane in tests/firmTime.lane2d.test.js — so "tenant 1
// unchanged" is a comparison of outputs, not a claim. It calls only functions
// both commits export. (The `waitUntil` row has since been re-derived: that
// test's header says why.)
//
// `setNow(iso)` must move the process clock (Date.now and `new Date()`).
'use strict';

// just before / after 2026-03-08 07:00Z (02:00 EST → 03:00 EDT), just before /
// after 2026-11-01 06:00Z (02:00 EDT → 01:00 EST), and the late-evening hours
// where the firm's date is still the day before UTC's.
const INSTANTS = [
  '2026-03-08T04:30:00.000Z', '2026-03-08T06:59:00.000Z', '2026-03-08T07:00:00.000Z', '2026-03-09T03:30:00.000Z',
  '2026-11-01T03:30:00.000Z', '2026-11-01T05:59:00.000Z', '2026-11-01T06:00:00.000Z', '2026-11-02T04:30:00.000Z',
  '2026-07-01T12:00:00.000Z',
];
const ALL_DAYS = 'Sunday,Monday,Tuesday,Wednesday,Thursday,Friday,Saturday';

async function capture(setNow) {
  const cta = require('../../lib/ctaLinks');
  const revoke = require('../../routes/api.keySelfRevoke');
  const digest = require('../../services/followupDigestService');
  const expiry = require('../../services/followupExpiryService');
  const leads = require('../../services/leadsService');
  const timing = require('../../lib/internal_functions/timing');
  const court = require('../../lib/internal_functions/court');
  const leadSummary = require('../../lib/internal_functions/leadSummary');
  const out = {};
  // Luxon settles an AMBIGUOUS wall time (the repeated autumn hour) by the
  // offset in force at the process's current time, so the clock is pinned
  // before any conversion that can meet one.
  setNow('2026-01-01T00:00:00.000Z');

  // ── an instant rendered for a person, in the firm's zone
  out.ctaExpires = INSTANTS.map((i) => cta.fmtFirmTime(new Date(i)));
  out.ctaExpiresIso = INSTANTS.map((i) => cta.fmtFirmTime(i));
  out.keyRevoked = INSTANTS.map((i) => /When:\s+(.*)/.exec(revoke.buildEmail({
    kind: 'session_key', key: { id: 1, label: 'l', key_prefix: 'p' }, reason: 'r', ip: null, userAgent: null, at: new Date(i),
  }).text)[1]);
  out.leadSummary = INSTANTS.map((i) => {
    const r = leadSummary.__buildLeadSummary({ items: [{ kind: 'lead', at: new Date(i), name: 'A' }], days: 7, now: new Date(i) });
    return [r.subject, (/&middot; ([^<]*)<\/span>/.exec(r.html) || [])[1] || null];
  });
  out.courtSummary = INSTANTS.map((i) => {
    setNow(i);
    const { html } = court.__buildCourtSummaryHtml([], { days: 7 });
    return [(/[A-Z][a-z]{2} \d+ – [A-Z][a-z]{2} \d+, \d{4}/.exec(html) || [])[0] || null, (/\d{4}-\d\d-\d\d \d\d:\d\d [A-Z]{3}(?:[+-]\d+)?/.exec(html) || [])[0] || null];
  });

  // ── a person's digest slot on the firm's date of `now` (and a wall time
  //    that does not exist / exists twice on the two change days)
  setNow('2026-01-01T00:00:00.000Z');
  const cfg = { defaultDays: ALL_DAYS, defaultTime: '08:30' };
  const slot = (i, time) => {
    const s = digest.slotFor({ followup_digest_days: null, followup_digest_time: time }, new Date(i), cfg);
    return s ? s.toUTC().toISO() : null;
  };
  out.digestSlot = INSTANTS.map((i) => slot(i, null));
  out.digestSlotEdge = [slot('2026-03-08T12:00:00.000Z', '02:30'), slot('2026-11-01T12:00:00.000Z', '01:30')];
  out.digestDay = INSTANTS.map((i) => digest.slotFor({ followup_digest_days: 'Sunday', followup_digest_time: null }, new Date(i), cfg) != null);

  // ── "today" and the start of today, handed to SQL
  out.crashDay = [];
  out.crashStart = [];
  for (const i of INSTANTS) {
    const seen = [];
    const db = { query: async (sql, params) => { seen.push(params[1].toISOString()); return [[]]; } };
    const err = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const g = await expiry.crashGrade(db, err, new Date(i));
    out.crashDay.push(g.day);
    out.crashStart.push(seen[0] || null);
  }
  // ── the zone named in a payload the page reads
  out.leadsZone = (await leads.getLeads({ query: async () => [[]] }, { days: 7, now: new Date(INSTANTS[0]) })).firm_tz;

  // ── a workflow step's default zone: the next 09:00 there, as an instant
  //    (the one row that is NOT what a2e4e62 produced — see the header of
  //    tests/firmTime.lane2d.test.js)
  out.waitUntil = [];
  for (const i of INSTANTS) {
    setNow(i);
    out.waitUntil.push((await timing.wait_until_time({ time: '09:00', nextStep: 2 })).delayed_until);
  }
  return out;
}

module.exports = { capture, INSTANTS };
