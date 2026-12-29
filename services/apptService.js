// services/apptService.js
//
/**
 * Appointment Service
 * services/apptService.js
 *
 * All appointment business logic. Routes are thin wrappers that call
 * these functions. Internal functions, sequences, and workflows can
 * also call them directly.
 *
 * Usage:
 *   const apptService = require('../services/apptService');
 *   const result = await apptService.createAppt(db, { ... });
 */

const { getSettings } = require('./settingsService');
const smsService   = require('./phoneService');
const emailService = require('./emailService');
const gcal         = require('./gcalService');
const taskService  = require('./taskService');
const logService   = require('./logService');
const { resolve: resolveTemplate } = require('./resolverService');
const { parseUserDateTime } = require('./timezoneService');
const { firmTz } = require('../lib/firmTime');
const { DateTime } = require('luxon');
const { alert } = require('../lib/alerting');
const { generateToken } = require('../lib/token');
const domainEvents = require('../lib/domainEvents');
const bookingQuestions = require('../lib/bookingQuestions');
// Leads L3c: the claim of a visit by the booking made on it. The service
// loads only lib/ modules, so this is no cycle.
const { CLAIM_VISIT_SQL } = require('./pageVisitService');
const { workingName } = require('../lib/staffName');
// U2 — the item-type registry (calendar_item_types). Resolves appt_type free
// text to type_key at WRITE time; fail-soft (registry read failure → NULL
// key, never a failed create).
const calendarTypeService = require('./calendarTypeService');
// U4 — the state/resolution vocabulary of v0.5 §3.7, REUSED not re-implemented.
//
// The U2 comment above used to end "Do NOT import caseEventService here
// (v0.5 §0)"; eventService's twin said the same thing "until U3". That rule was
// about the TYPE VOCABULARY — resolve labels through the registry, not through the
// read layer's frozen word list — and it still holds: type_key comes from
// calendarTypeService above and from nowhere else.
//
// _deriveState is a different animal: a pure (source, row, kind, isDead) →
// {state, resolution} function over columns this file already has. Copying its
// table in here would put v0.5 §3.7 in two places, and the day U6 starts writing
// events.event_resolution the two would disagree. No cycle: caseEventService
// requires only luxon, timezoneService and calendarTypeService.
const { _deriveState } = require('./caseEventService');

// Lazy-require to avoid circular dependency (sequenceEngine → job_executor → internal_functions)
function getSequenceEngine() {
  return require('../lib/sequenceEngine');
}

// ─────────────────────────────────────────────────────────────
// GOOGLE CALENDAR INTEGRATION (native — replaces the Pabbly bridge)
//
// Previously appointment calendar sync went through Pabbly:
//   pabbly.send(db, 'gcal_create' | 'gcal_delete', {...})
// The Zap created/deleted the event and wrote appt_gcal back to the DB
// out-of-band. Going native inverts that: gcalService returns the event
// synchronously and THIS service owns the appt_gcal write. (appt_end is a
// STORED GENERATED column — MySQL computes it from appt_date + appt_length;
// it is never written by app code.)
//
// All calendar work stays fire-and-forget (post-response) — a calendar
// failure must never block or roll back an appointment write, matching the
// prior behavior. On failure we record an alert via lib/alerting; it rides
// the hourly digest with the DB-backed 6h per-group cooldown.
// ─────────────────────────────────────────────────────────────

/**
 * Record a calendar sync failure via lib/alerting. Never throws (alert()
 * swallows internally); fire-and-forget. Replaces the old in-memory 1h
 * email throttle — alert_state's DB-backed 6h per-group cooldown is
 * multi-instance safe, which the per-process Map never was. Behavior
 * change: notification rides the hourly digest instead of an instant
 * IT_EMAIL send.
 */
function alertGcalFailure(db, kind, detail) {
  alert(db, {
    source: 'app',
    kind: `gcal_${kind}_failed`,        // gcal_create_failed | gcal_delete_failed | gcal_create_user_failed | gcal_delete_user_failed
    group_key: `gcal_sync:${kind}`,
    severity: 'error',
    title: `Google Calendar sync failed: ${kind}`,
    message:
      `A Google Calendar operation failed in apptService.\n` +
      `Operation: ${kind}\n` +
      `Detail: ${detail}\n\n` +
      `The appointment record itself is unaffected — only the calendar event ` +
      `did not sync. Check the connection (Connections → Google) and the ` +
      `credential's allowed_urls if this repeats.`,
    context: { operation: kind, detail: String(detail).slice(0, 500) },
  });
}

/**
 * Normalize a naive firm-local appt datetime — a string ('YYYY-MM-DD HH:mm[:ss]'
 * or 'YYYY-MM-DDTHH:mm[:ss]', with or WITHOUT seconds) or a mysql2 fake-UTC
 * Date — to a full 'YYYY-MM-DDTHH:mm:ss' string. Routing through luxon
 * guarantees seconds are ALWAYS present. A bare datetime-local value like
 * '2026-04-12T13:13' (no seconds — what an HTML <input type="datetime-local">
 * emits, e.g. the 341 form's {{new_control_datetime}}) would otherwise reach
 * Google as start.dateTime verbatim and be rejected with 400 "Bad Request".
 * Returns null when the input can't be parsed.
 */
function apptDateToNaiveLocal(apptDateLocal) {
  // apptDateLocal may be a Date (read by mysql2 as fake-UTC) or a string.
  const naive = apptDateLocal instanceof Date
    ? apptDateLocal.toISOString().slice(0, 19)
    : String(apptDateLocal).replace(' ', 'T').slice(0, 19);
  const dt = DateTime.fromISO(naive, { zone: firmTz() });
  return dt.isValid ? dt.toFormat("yyyy-MM-dd'T'HH:mm:ss") : null;
}

/**
 * Compute the naive firm-local end-datetime string for an appointment, as
 * 'YYYY-MM-DDTHH:MM:SS' (RFC3339-shaped, no offset — gcalService attaches
 * timeZone: firmTz()). Used ONLY to set the calendar event's end time —
 * the appts.appt_end column is STORED GENERATED and must never be written.
 * appt_date is stored naive-local; we add the length in firmTz() so DST
 * boundaries are handled, then emit the naive local form.
 */
function computeApptEndLocal(apptDateLocal, lengthMinutes) {
  const len = Number(lengthMinutes) || 0;
  const startNaive = apptDateToNaiveLocal(apptDateLocal);
  if (startNaive === null) return null;
  return DateTime.fromISO(startNaive, { zone: firmTz() })
    .plus({ minutes: len })
    .toFormat("yyyy-MM-dd'T'HH:mm:ss");
}

/**
 * The true UTC instant of a naive firm-local appt_date — a string or a mysql2
 * fake-UTC Date — as the ISO string trigger_data.appt_time carries everywhere
 * (createAppt ships appt_date_utc.toISOString()). The raw row value must never
 * be used as an instant: it is the firm-local wall clock mislabeled UTC,
 * 4–5 h off depending on DST. Returns null when the input can't be parsed.
 */
function apptDateToUtcIso(apptDateLocal) {
  const naive = apptDateToNaiveLocal(apptDateLocal);
  if (naive === null) return null;
  return DateTime.fromISO(naive, { zone: firmTz() }).toJSDate().toISOString();
}

/**
 * Build the calendar event summary/description/location for an appointment.
 * Kept in one place so the event text is easy to tune. Title format:
 *   "<appt_type> — <contact_name>"   (falls back gracefully if either is blank)
 */
function buildApptEventResource({ appt_type, contact_name, appt_platform, case_id, note }) {
  const titleParts = [appt_type, contact_name].filter(Boolean);
  const summary = titleParts.join(' — ') || 'Appointment';

  const descLines = [];
  if (case_id) descLines.push(`Case: ${case_id}`);
  if (note)    descLines.push(note);

  return {
    summary,
    ...(descLines.length && { description: descLines.join('\n') }),
    ...(appt_platform && { location: appt_platform }),
  };
}

/**
 * Resolve a provider's secondary calendar ID from users.user_gcal_id.
 * Returns the trimmed calendar ID string, or null when the user has none
 * (or apptWith is invalid). Trimming matters: the column has been observed
 * to carry trailing newlines from copy-paste, which would 404 every API
 * call after encodeURIComponent.
 */
async function resolveProviderCalendarId(db, apptWith) {
  const n = Number(apptWith);
  if (!Number.isInteger(n) || n <= 0) return null;
  const [[row]] = await db.query(
    'SELECT user_gcal_id FROM users WHERE user = ?',
    [n]
  );
  const id = row && row.user_gcal_id ? String(row.user_gcal_id).trim() : '';
  return id || null;
}

/**
 * Create the calendar event(s) for a freshly-created appointment and write
 * the event ID(s) back to the appt row. Fire-and-forget — never throws.
 * Used post-commit in createAppt.
 *
 * Slice 5: double-write. Two independent targets, same oauth2 credential:
 *   1. FIRM calendar (existing binding via gcalService._resolveTarget) —
 *      behavior unchanged, attendee attached, event id → appt_gcal.
 *   2. PROVIDER calendar (users.user_gcal_id for appt_with) — written BARE,
 *      no attendees, so Google can never notify a client from it. Client
 *      confirmations are template/SMS/email driven, never Google invites.
 *      Event id → appt_gcal_user.
 * The provider write is skipped when user_gcal_id is NULL/blank or equals
 * the firm calendar id (duplicate guard). Each write has its own catch +
 * alert kind; one failing never blocks the other. sendUpdates is never
 * passed → gcalService default 'none' on both.
 */
async function syncApptToCalendar(db, { appt_id, appt_date, appt_length, appt_type,
                                        appt_platform, case_id, note, contact_name,
                                        contact_email, appt_with }) {
  // Shared event content (pure functions — but keep the guard anyway so a
  // malformed date can't kill both writes silently without an alert).
  let resource, startLocal, endLocal;
  try {
    // Normalize BOTH ends through luxon so start always carries seconds — a
    // no-seconds datetime-local value (e.g. the 341 form's new_control_datetime,
    // "2026-04-12T13:13") otherwise reaches Google as an invalid RFC3339
    // start.dateTime and 400s. See apptDateToNaiveLocal.
    startLocal = apptDateToNaiveLocal(appt_date);
    if (startLocal === null) throw new Error(`unparseable appt_date ${JSON.stringify(appt_date)}`);
    endLocal   = computeApptEndLocal(appt_date, appt_length);
    resource   = buildApptEventResource({ appt_type, contact_name, appt_platform, case_id, note });
  } catch (err) {
    console.error(`[APPT SERVICE] GCal create (appt ${appt_id}) — event build failed:`, err.message);
    alertGcalFailure(db, 'create', `appt_id=${appt_id}: event build failed: ${err.message}`);
    return;
  }

  // ── 1) Firm calendar (unchanged behavior, attendee attached) ──
  try {
    const event = await gcal.createEvent(db, {
      ...resource,
      start: startLocal,
      end: endLocal,
      ...(contact_email && { attendees: [contact_email] }),
    });

    // Write back ONLY the event ID. appt_end is a STORED GENERATED column
    // (appt_date + appt_length) — MySQL computes it; writing it throws 3105.
    await db.query(
      'UPDATE appts SET appt_gcal = ? WHERE appt_id = ?',
      [event.id, appt_id]
    );
  } catch (err) {
    console.error(`[APPT SERVICE] GCal create (appt ${appt_id}) failed:`, err.message);
    alertGcalFailure(db, 'create', `appt_id=${appt_id}: ${err.message}`);
  }

  // ── 2) Provider calendar (bare — NO attendees, internal-only) ──
  try {
    const providerCalId = await resolveProviderCalendarId(db, appt_with);
    if (!providerCalId) return;                       // user has no calendar — clean skip

    // Duplicate guard: if the provider's calendar IS the firm calendar,
    // skip — the firm write above already covered it.
    const { calendarId: firmCalId } = await gcal._resolveTarget(db, {});
    if (providerCalId === String(firmCalId).trim()) return;

    const event = await gcal.createEvent(db, {
      ...resource,
      start: startLocal,
      end: endLocal,
      calendarId: providerCalId,
      // deliberately NO attendees / sendUpdates / reminders
    });

    await db.query(
      'UPDATE appts SET appt_gcal_user = ? WHERE appt_id = ?',
      [event.id, appt_id]
    );
  } catch (err) {
    console.error(`[APPT SERVICE] GCal provider create (appt ${appt_id}, with=${appt_with}) failed:`, err.message);
    alertGcalFailure(db, 'create_user', `appt_id=${appt_id} appt_with=${appt_with}: ${err.message}`);
  }
}

/**
 * Delete a firm-calendar event by ID. Fire-and-forget — never throws.
 * Treats Google's 404/410 (already gone) as success.
 */
async function deleteApptCalendarEvent(db, eventId, contextLabel) {
  if (!eventId) return;
  try {
    await gcal.deleteEvent(db, { eventId });
  } catch (err) {
    if (/→\s(404|410):/.test(err.message)) {
      // Already deleted on Google's side — nothing to do.
      console.warn(`[APPT SERVICE] GCal delete (${contextLabel}) — event ${eventId} already gone`);
      return;
    }
    console.error(`[APPT SERVICE] GCal delete (${contextLabel}) failed:`, err.message);
    alertGcalFailure(db, 'delete', `${contextLabel} event=${eventId}: ${err.message}`);
  }
}

/**
 * Delete a provider-calendar event (appts.appt_gcal_user) by ID.
 * Fire-and-forget — never throws. The provider's calendar is re-resolved
 * from users.user_gcal_id at delete time; if the binding was removed since
 * the event was created, the delete can't locate the calendar and alerts
 * (kind gcal_delete_user_failed) so the orphan can be cleaned up manually.
 * Treats Google's 404/410 (already gone) as success.
 */
async function deleteApptProviderCalendarEvent(db, eventId, apptWith, contextLabel) {
  if (!eventId) return;
  try {
    const providerCalId = await resolveProviderCalendarId(db, apptWith);
    if (!providerCalId) {
      throw new Error(`no user_gcal_id for user ${apptWith} — cannot locate provider event`);
    }
    await gcal.deleteEvent(db, { eventId, calendarId: providerCalId });
  } catch (err) {
    if (/→\s(404|410):/.test(err.message)) {
      console.warn(`[APPT SERVICE] GCal provider delete (${contextLabel}) — event ${eventId} already gone`);
      return;
    }
    console.error(`[APPT SERVICE] GCal provider delete (${contextLabel}) failed:`, err.message);
    alertGcalFailure(db, 'delete_user', `${contextLabel} event=${eventId} appt_with=${apptWith}: ${err.message}`);
  }
}


// ─────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────

/**
 * Format a DATETIME value (Date or string) as 'YYYY-MM-DD HH:MM:SS'.
 * Matches the format MySQL produces when CONCAT-ing a DATETIME column.
 */
function formatApptDate(dt) {
  if (!dt) return '';
  if (dt instanceof Date) {
    // mysql2 returns DATETIME as Date interpreted as UTC; toISOString preserves
    // the YYYY-MM-DDTHH:MM:SS portion exactly as stored.
    return dt.toISOString().slice(0, 19).replace('T', ' ');
  }
  return String(dt);
}

/**
 * Insert a log entry tied to an appointment row.
 *
 * Delegates to logService.createLogEntry for proper JSON.stringify of log_data
 * (avoids escape bugs when notes contain backslashes, newlines, or quotes) and
 * for correct population of log_link_type / log_link_id columns.
 *
 * @param {object} db            - pool or connection (both have .query)
 * @param {number} apptId
 * @param {number} actingUserId
 * @param {object} [extraFields] - additional key/value pairs to merge into log_data.
 *                                 All values are coerced to strings for backward
 *                                 compatibility with existing log_data consumers.
 *                                 Keys with null/undefined values are dropped.
 * @param {string} [source]      - origin of the action ('client'|'staff'|'court'|
 *                                 'internal'|'system'). Persisted to log_extra.source
 *                                 (structured IT metadata — NOT folded into the
 *                                 user-facing log_data render). Omitted/null → no
 *                                 source key written.
 */
async function insertApptLog(db, apptId, actingUserId, extraFields = {}, source = null) {
  // Fetch the appt row — we need type/date/link info for the log payload.
  const [[appt]] = await db.query(
    'SELECT appt_client_id, appt_case_id, appt_type, appt_date, appt_link_type, appt_link_id FROM appts WHERE appt_id = ?',
    [apptId]
  );
  if (!appt) {
    // Appt was deleted between action and log — nothing sensible to write.
    console.warn(`[APPT SERVICE] insertApptLog: appt ${apptId} not found, skipping log`);
    return;
  }

  // Build base fields (all stringified for backward compat with existing consumers)
  const data = {
    'Appt ID':   String(apptId),
    'Appt Type': appt.appt_type || '',
    'Appt Time': formatApptDate(appt.appt_date),
  };

  // Merge extras, dropping null/undefined and coercing everything else to string
  for (const [key, value] of Object.entries(extraFields)) {
    if (value === null || value === undefined) continue;
    data[key] = String(value);
  }

  // Determine link columns — appt_link_type-driven since U6b (A3a).
  //
  //   'case'        → ('case', case_id)         — unchanged behaviour
  //   'case_number' → ('case', <docket>)        — the court-orphan convention:
  //                   logService._buildCaseLogWhere matches log_link_id against
  //                   the case's IN-list (case_id, case_number,
  //                   case_number_full), so a docket-keyed row surfaces on the
  //                   case feed the moment the case exists. Same self-healing
  //                   shape court-email orphan rows use.
  //   'contact'     → ('contact', contact_id)   — unchanged behaviour
  //   NULL          → the pre-U6b derivation, verbatim (pre-backfill rows and
  //                   the 12 unlinked held-slot rows: 'contact' with '' id)
  const lt = appt.appt_link_type ? String(appt.appt_link_type) : null;
  let linkType, linkId;
  if (lt === 'case' || lt === 'case_number') {
    linkType = 'case';
    linkId   = appt.appt_link_id ?? (appt.appt_case_id || '');
  } else if (lt === 'contact') {
    linkType = 'contact';
    linkId   = appt.appt_link_id ?? (appt.appt_client_id ?? '');
  } else {
    const hasCase = appt.appt_case_id && appt.appt_case_id !== '';
    linkType = hasCase ? 'case' : 'contact';
    linkId   = hasCase ? appt.appt_case_id : (appt.appt_client_id ?? '');
  }

  await logService.createLogEntry(db, {
    type:      'appt',
    link_type: linkType,
    link_id:   linkId,
    by:        actingUserId,
    data,  // createLogEntry handles JSON.stringify internally
    // Persist full-fidelity action origin to log_extra (structured IT data).
    // Skipped when null so legacy/un-sourced callers leave log_extra NULL.
    extra:     source ? { source } : null,
  });
}

/**
 * Cancel all reminder automation tied to an appointment — currently just
 * sequence enrollments scoped to this appt_id (pre_appt, iss_intake, or
 * any future appt-scoped type). Kept as a thin wrapper around
 * cancelByApptId so additional appt-scoped teardown (tasks, scheduled
 * jobs, etc.) can be added here later without re-touching every caller.
 *
 * Non-blocking — automation teardown should never block the status-change
 * that triggered it. Caller passes a reason string that lands in
 * sequence_enrollments.cancel_reason for audit.
 */
async function cancelApptAutomation(db, apptId, reason = 'manual') {
  try {
    const seq = getSequenceEngine();
    seq.cancelByApptId(db, apptId, reason)
      .catch(err => console.error('[APPT SERVICE] Cancel sequences failed:', err.message));
  } catch (err) {
    console.error('[APPT SERVICE] Sequence engine error in cancelApptAutomation:', err.message);
  }
}

/**
 * Fetch an appointment with contact info.
 */
async function fetchApptWithContact(db, apptId) {
  const [[appt]] = await db.query(
    `SELECT appts.*,
            contacts.contact_phone,
            contacts.contact_email AS client_email,
            contacts.contact_name,
            contacts.contact_id
     FROM appts
     LEFT JOIN contacts ON appts.appt_client_id = contacts.contact_id
     WHERE appts.appt_id = ?`,
    [apptId]
  );
  return appt || null;
}

// ─────────────────────────────────────────────────────────────
// VIEW LIFECYCLE HOOKS (Scheduler Slice 9b)
//
// Appts carry appts.appt_view_id — the booking_views row they were booked
// (or rebooked) through; NULL for internal/legacy/court-created appts.
// When that view has a hook_id, lifecycle events fire the SAME hook the
// original booking fired, tagged with an `event` field so one external
// endpoint sees the full slot lifecycle:
//
//   created           — new appt (public booking, or any createAppt caller
//                       that passes appt_view_id)
//   rescheduled       — rescheduleAppt successor; payload carries
//                       rescheduled_from = old appt_id. The old appt gets
//                       no separate event — one event describes the move.
//   rebooked          — new appt created from a Canceled one (client manage
//                       page); rescheduled_from = the canceled appt_id.
//                       Distinct from `rescheduled` because the consumer
//                       already received that appt's `canceled` event.
//                       A booking whose view asks questions carries them as
//                       `answers`: [{ id, label, type, answer }] (leads L2a;
//                       lib/bookingQuestions.js hookAnswers). Only this event
//                       has the key, and only when something was asked.
//                       A booking made on a visit the page named carries it as
//                       `attribution`: { v, visit_id, visited_at, host, src,
//                       utm_source, utm_medium, utm_campaign, ref_host, ad }
//                       (leads L3c; what appts.appt_attribution holds). Only
//                       `created` has the key, and only when a visit was
//                       claimed. `source` (appt_source) is unchanged by it.
//   canceled          — cancelAppt on a view-originated appt
//   rescheduled_later — rescheduleLater teardown (slot freed, no successor)
//
// markAttended / markNoShow deliberately do NOT fire — these hooks describe
// slot lifecycle for the booking-page owner, not outcome tracking.
//
// E0a: the `rescheduled_from` value on the two successor events is ALSO
// persisted on the successor row as appts.rescheduled_from_appt_id (written
// by createAppt's INSERT). The hook payload is unchanged — this note exists so
// nobody assumes the payload is still the only place that id lands.
//
// Centralized HERE (not in routes/booking.js, which previously fired the
// create event itself) so staff-initiated reschedules/cancels and the
// future portal all notify identically. Fire-and-forget; failures alert.
// Payload keys are a superset of the old booking.js payload
// ({appt_id, contact_id, provider, start, view_slug, source}) + event
// [+ rescheduled_from], so any hook filter written against the old shape
// keeps working.
// ─────────────────────────────────────────────────────────────

// Lazy-require to avoid circular dependency
// (hookService → internal_functions → apptService)
function getHookService() {
  return require('./hookService');
}

/** 'YYYY-MM-DD HH:mm' wall string from a naive-local string or fake-UTC Date. */
function wallClockStr(dt) {
  if (!dt) return null;
  if (dt instanceof Date) return dt.toISOString().slice(0, 16).replace('T', ' ');
  return String(dt).replace('T', ' ').slice(0, 16);
}

// ─────────────────────────────────────────────────────────────
// UNIFIED EVENTS U4 — the calendar.* envelope (v0.5 §3.5, amendment A5)
//
// ONE payload shape for both calendar sources. eventService has a twin of this
// function over its own columns; they are deliberately NOT a shared module —
// the two services must not import each other (v0.5 §0.1 hold list), and the
// thing they must agree on is the SHAPE, which
// tests/calendarEvents.registry.test.js pins against the field catalog.
//
// PROJECTED, NEVER SPREAD. `data` is an explicit key list, not {...appt}. The
// appt.created site re-reads with SELECT *, which carries appt_manage_token —
// a bearer credential for /m/<token>. domainEvents' suffix denylist already
// strips it, but a denylist is a backstop; a projection means the token can
// never be in the object in the first place, and the next column somebody adds
// to `appts` does not silently join the envelope either.
//
// kind is 'meeting' BY TABLE, not from the registry (v0.5 §3.3.2's storage
// rule: kind='meeting' → appts). Same derivation caseEventService._deriveKeys
// makes, and for the same reason — a registry lookup here could only agree or
// contradict the table it just read.
//
// @param {object} appt   appt row, POST-mutation (callers pass
//                        { ...row, appt_status: '<new>' } exactly as the
//                        appt.* emits beside them already do)
// @param {object} opts   { source, actingUserId, extra }
// ─────────────────────────────────────────────────────────────
function _calendarEnvelope(appt, { source = null, actingUserId = 0, extra = null } = {}) {
  const status = appt.appt_status == null ? null : String(appt.appt_status);
  // A 'Rescheduled' appt is a TOMBSTONE, not a status (v0.5 §3.4): it decides
  // state outright. Mirrors caseEventService._mapAppt's isTombstone.
  const isDead = status === 'Rescheduled';
  const st     = _deriveState('appt', appt, 'meeting', isDead);

  // appts.appt_case_id is varchar(8) NOT NULL and defaults to '' — blank is the
  // case-less shape (46 live pre-case consultations), not a missing column.
  const caseId    = appt.appt_case_id ? String(appt.appt_case_id) : null;
  const contactId = appt.appt_client_id == null ? null : Number(appt.appt_client_id);
  const label     = appt.appt_type == null ? null : String(appt.appt_type);

  // U6b (A3a): the row's OWN anchor columns win when the caller's SELECT
  // carried them — that is how a docket-anchored, client-less appt reports
  // link_type 'case_number' + its docket. Rows read through narrower SELECTs
  // (markAttended / markNoShow widened theirs; older callers may not have)
  // fall back to the pre-U6b derivation, which agrees with the columns on
  // every 'case'/'contact'/NULL row by construction of the backfill.
  const rawLinkType = appt.appt_link_type == null ? null : String(appt.appt_link_type);
  let linkType, linkId;
  if (rawLinkType) {
    linkType = rawLinkType;
    linkId   = appt.appt_link_id == null ? null : String(appt.appt_link_id);
  } else {
    linkType = caseId ? 'case' : (contactId != null ? 'contact' : null);
    linkId   = caseId ? caseId : (contactId != null ? String(contactId) : null);
  }
  const docket = linkType === 'case_number' ? linkId : null;

  return {
    contact_id: contactId,
    case_id:    caseId,
    source,
    actor: { user_id: actingUserId },
    data: {
      source:       'appt',
      source_id:    Number(appt.appt_id),
      type_key:     appt.type_key == null ? null : String(appt.type_key),
      kind:         'meeting',
      label,
      // Appts carry no title column; the key exists so both sources share one
      // data shape (events: events.event_title).
      title:        null,
      // LEGACY dual-carry for one release (v0.5 §7.1 rule 4).
      appt_type:    label,
      starts_at:    wallClockStr(appt.appt_date),
      all_day:      false,
      length_min:   (appt.appt_length == null || appt.appt_length === '') ? null : Number(appt.appt_length),
      with_user_id: appt.appt_with == null ? null : Number(appt.appt_with),
      status,
      state:        st.state,
      resolution:   st.resolution,
      link_type:    linkType,
      link_id:      linkId,
      docket,
      rescheduled_from_appt_id:
        appt.rescheduled_from_appt_id == null ? null : Number(appt.rescheduled_from_appt_id),
      superseded_by_event_id: null,
    },
    extra: extra || {},
  };
}

/**
 * Fire the appt's originating view hook for a lifecycle event.
 * No-op when appt_view_id is NULL, the view is gone, or it has no hook_id.
 * The view's `active` flag is deliberately NOT checked — an appt booked
 * while the view was live should still report its cancel/reschedule after
 * the view is retired. The hook row itself must be active (same rule as
 * the old booking.js firing).
 */
function fireViewHook(db, { appt_view_id, event, appt_id, contact_id,
                            provider, start, rescheduled_from = null,
                            // The row's appt_source, when the caller has it: a
                            // booking embed's ?src= tag lands there as
                            // "<view-tag>:<tag>" (2026-11-25). NULL (a reschedule
                            // successor carries none) → the view's own source_tag,
                            // the payload's value before tags existed.
                            appt_source = null,
                            // Leads L2a: what a booking's view asked and was
                            // answered. NULL → the payload has no `answers` key.
                            answers = null,
                            // Leads L3c: the visit the booking was made on, as
                            // stored in appts.appt_attribution. NULL → the
                            // payload has no `attribution` key.
                            attribution = null }) {
  const viewId = Number(appt_view_id);
  if (!Number.isInteger(viewId) || viewId <= 0) return;
  (async () => {
    const [[view]] = await db.query(
      'SELECT slug, source_tag, hook_id FROM booking_views WHERE id = ? LIMIT 1',
      [viewId]
    );
    if (!view || !view.hook_id) return;
    const [[hook]] = await db.query(
      'SELECT slug FROM hooks WHERE id = ? AND active = 1 LIMIT 1',
      [view.hook_id]
    );
    if (!hook) {
      console.warn(`[APPT SERVICE] view hook_id=${view.hook_id} (view=${view.slug}) not found/inactive — '${event}' event discarded`);
      return;
    }
    const payload = {
      event,
      appt_id,
      contact_id: contact_id ?? null,
      provider:   provider ?? null,
      start:      start || null,
      view_slug:  view.slug,
      source:     (appt_source ?? view.source_tag) || null,
    };
    if (rescheduled_from) payload.rescheduled_from = rescheduled_from;
    if (Array.isArray(answers) && answers.length) payload.answers = answers;
    if (attribution && typeof attribution === 'object' && !Array.isArray(attribution)) payload.attribution = attribution;
    await getHookService().executeHook(db, hook.slug, payload);
  })().catch(err => alert(db, {
    source: 'app', kind: 'appt_view_hook_failed', severity: 'error',
    group_key: `appt_view_hook:${viewId}`,
    title: 'Appointment lifecycle hook failed',
    message: `view_id=${viewId} appt=${appt_id} event=${event}: ${err.message}`,
  }));
}


// ─────────────────────────────────────────────────────────────
// STAFF OPS ALERT — client-initiated appt actions
//
// When a CLIENT (public booking widget or the /m/ manage page) creates,
// reschedules, rebooks, or cancels an appointment, fire an internal FYI SMS
// to the staff listed in app_setting `office_alerts_to` (comma-separated
// users.user ids). Staff / court / internal / system actions send nothing
// here. (A cancel with no acting user DOES text the provider — that is
// notifyProviderOfUnattendedCancel, below.)
//
// This is NOT a hook (hooks are view-gated and fire for ~0 appts in prod) and
// NOT a task (FYI only). Standalone, fire-and-forget, never blocks the write.
//
// Single-fire dedup: a client reschedule flows rescheduleAppt → createAppt
// (hook_event:'rescheduled'); rescheduleAppt does NOT call cancelAppt. So the
// createAppt fire point keyed on `event` already fires exactly once per move.
// We fire here at the SAME points the view hook fires:
//   - createAppt: event ∈ {created, rescheduled, rebooked}
//   - cancelAppt: event = canceled
// each guarded by source==='client'.
//
// Recipients = office_alerts_to roster ∪ this appt's provider (appt_with), so a
// provider is told of client changes to their OWN appt even when not on the
// roster. Deduped by user id ⇒ a roster-member provider gets exactly ONE text.
// appt_with = 0/null (court/system/provider-less) is skipped; the roster still
// sends. Recipients gate on a present phone only — NOT users.allow_sms.
// Membership in office_alerts_to is itself an explicit admin opt-in (an assigned
// ops duty), distinct from allow_sms which governs a user's own task-reminder
// spam. Empty/unset office_alerts_to ⇒ no roster recipients ⇒ feature OFF (the
// roster is the master switch; an empty roster suppresses the provider text too).
//
// Sender: sms_staff_from, falling back to sms_default_from — the staff-SMS rule
// every internal text follows (taskService.getSmsFrom, alerting, decisions,
// alert-IT). sms_default_from is the CLIENT-facing line, and in production it
// is the provider's own number (2485592400 = Stuart): until 2026-10-14 this
// alert read sms_default_from alone, so the provider copy went from Stuart's
// line to Stuart's line. The provider cancel notice below uses the same rule.
// ─────────────────────────────────────────────────────────────

const STAFF_SMS_FROM_KEYS = ['sms_staff_from', 'sms_default_from'];

/** Staff-SMS sender from a getSettings() result: sms_staff_from → sms_default_from. */
function staffSmsFrom(settings) {
  return (settings?.sms_staff_from || '').trim() || (settings?.sms_default_from || '').trim() || null;
}

/**
 * Friendly firm-local datetime for an ops SMS, e.g. "Mon Jun 15, 2:30 PM".
 * Input is the naive firm-local appt_date (string 'YYYY-MM-DD HH:mm[:ss]' or a
 * mysql2 fake-UTC Date). No timezone math — the stored value IS firm-local.
 */
function friendlyApptDateTime(dt) {
  if (!dt) return '';
  const naive = dt instanceof Date
    ? dt.toISOString().slice(0, 19)               // fake-UTC → naive wall string
    : String(dt).replace(' ', 'T').slice(0, 19);
  const d = DateTime.fromISO(naive);              // zone-agnostic; treat as wall time
  return d.isValid ? d.toFormat('ccc LLL d, h:mm a') : String(dt);
}

/**
 * Notify office staff of a client-initiated appt action via internal SMS.
 * Fire-and-forget — mirrors fireViewHook structurally (async IIFE, .catch→alert,
 * never blocks the response). No-op unless source==='client'.
 *
 * @param {object} db
 * @param {object} opts
 * @param {'created'|'rescheduled'|'rebooked'|'canceled'} opts.event
 * @param {string} opts.source     - acting source; only 'client' fires
 * @param {number} opts.apptId     - the appt the message describes (the NEW
 *                                   successor on reschedule/rebook; the canceled
 *                                   row on cancel)
 * @param {string} [opts.oldStart]   - prior wall-time string (reschedule only)
 * @param {number} [opts.oldApptId]  - prior appt id; if given and oldStart is
 *                                     not, the prior start is looked up from it
 */
function notifyStaffOfClientAction(db, { event, source, apptId, oldStart = null, oldApptId = null }) {
  if (source !== 'client') return;            // staff/court/internal/system → silent
  (async () => {
    const settings = await getSettings(db, ['office_alerts_to', ...STAFF_SMS_FROM_KEYS]);
    const rawList  = (settings.office_alerts_to || '').trim();
    if (!rawList) return;                       // empty recipients = feature OFF
    const smsFrom = staffSmsFrom(settings);
    if (!smsFrom) {
      console.warn('[APPT SERVICE] office alert skipped: sms_staff_from / sms_default_from unset');
      return;
    }

    // Parse recipient user ids (comma-separated, tolerate spaces/blanks/dupes).
    const userIds = [...new Set(
      rawList.split(',').map(s => parseInt(s.trim(), 10)).filter(n => Number.isInteger(n) && n > 0)
    )];
    if (!userIds.length) return;

    // Gather the appt + contact + provider facts in ONE query.
    const [[info]] = await db.query(
      `SELECT a.appt_type, a.appt_date, a.appt_with,
              c.contact_name,
              u.user_fname, u.user_lname, u.user_name
       FROM appts a
       LEFT JOIN contacts c ON a.appt_client_id = c.contact_id
       LEFT JOIN users    u ON a.appt_with      = u.user
       WHERE a.appt_id = ? LIMIT 1`,
      [apptId]
    );
    if (!info) {
      console.warn(`[APPT SERVICE] office alert: appt ${apptId} not found, skipping`);
      return;
    }

    // Resolve the prior start for a reschedule message, if not supplied.
    let resolvedOldStart = oldStart;
    if (!resolvedOldStart && oldApptId) {
      const [[old]] = await db.query(
        'SELECT appt_date FROM appts WHERE appt_id = ? LIMIT 1', [oldApptId]
      );
      if (old) resolvedOldStart = old.appt_date;
    }

    const client   = (info.contact_name || '').trim() || `contact for appt ${apptId}`;
    const provider = workingName(info) || `provider ${info.appt_with}`;   // lib/staffName: never user_real_name
    const type     = (info.appt_type || 'appointment').trim();
    const when     = friendlyApptDateTime(info.appt_date);
    const oldWhen  = resolvedOldStart ? friendlyApptDateTime(resolvedOldStart) : '';

    let body;
    switch (event) {
      case 'created':
        body = `New booking: ${client} booked ${type} with ${provider} for ${when}`;
        break;
      case 'rebooked':
        body = `Rebooking: ${client} rebooked ${type} with ${provider} for ${when} (after a prior cancellation)`;
        break;
      case 'rescheduled':
        body = `Client reschedule: ${client} moved ${type} with ${provider} to ${when}` +
               (oldWhen ? ` (was ${oldWhen})` : '');
        break;
      case 'canceled':
        body = `Client cancel: ${client} canceled ${type} with ${provider}, was ${when}`;
        break;
      default:
        console.warn(`[APPT SERVICE] office alert: unknown event '${event}' — not sending`);
        return;
    }

    // Recipient set = office_alerts_to roster ∪ { this appt's provider }.
    // The provider (appt_with) is notified of client-initiated changes to their
    // own appt even when NOT on the roster. Union deduped by user id, so a
    // provider already on the roster gets exactly ONE text. appt_with = 0/null
    // (court/system/provider-less) is skipped — the roster still sends.
    const providerUid  = Number(info.appt_with);
    const recipientIds = (Number.isInteger(providerUid) && providerUid > 0)
      ? [...new Set([...userIds, providerUid])]
      : userIds;

    // Resolve each user id → phone (NOT gated on allow_sms — see header note).
    const [rows] = await db.query(
      `SELECT user, phone FROM users WHERE user IN (?)`,
      [recipientIds]
    );
    const byId = new Map(rows.map(r => [Number(r.user), r.phone]));

    for (const uid of recipientIds) {
      const phone = byId.get(uid);
      if (!phone) {
        console.warn(`[APPT SERVICE] office alert: user ${uid} has no phone — skipped`);
        continue;
      }
      smsService.sendSms(db, smsFrom, phone, body, { sentBy: 0 })
        .catch(err => console.error(`[APPT SERVICE] office alert SMS to user ${uid} failed:`, err.message));
    }
  })().catch(err => alert(db, {
    source: 'app', kind: 'office_alert_failed', severity: 'warning',
    group_key: 'office_alert',
    title: 'Office staff appt alert failed',
    message: `event=${event} appt=${apptId}: ${err.message}`,
  }));
}


// ─────────────────────────────────────────────────────────────
// PROVIDER CANCEL NOTICE — cancels no person made
//
// When NO user did the cancel — an internal/API-key automation: the Calendly
// cancel workflow (wf50), cancel_case_appts' terminal-stage cascade, any
// future automation — text the appt's provider (appt_with) so they learn their
// slot opened up. Fred's ruling 2026-10-13 (option a):
//   - acting user > 0 → silent (a person did it on purpose; staff policy above)
//   - source 'client' → silent here; notifyStaffOfClientAction already texts
//     the provider (roster ∪ provider), so a client cancel never double-texts
//
// Delivery mirrors the office alert: staff sender (sms_staff_from →
// sms_default_from), users.phone, NOT gated on allow_sms (the provider owns the appt — an ops notice, not
// reminder spam). appt_with 0/null, no phone, or no sender → skip with a warn.
// Fire-and-forget; never blocks the cancel. A send failure → warning alert.
// ─────────────────────────────────────────────────────────────

const PROVIDER_NOTE_MAX = 200;    // keeps the text to a couple of segments

/**
 * @param {object} db
 * @param {object} opts
 * @param {object} opts.appt          - fetchApptWithContact row (pre-cancel)
 * @param {number} opts.actingUserId
 * @param {string} opts.source
 * @param {string} [opts.note]        - the cancel note (e.g. "Canceled via Calendly by invitee - reason: …")
 */
function notifyProviderOfUnattendedCancel(db, { appt, actingUserId, source, note = '' }) {
  const acting = Number(actingUserId);
  if (Number.isInteger(acting) && acting > 0) return;   // a person did it
  if (source === 'client') return;                       // notifyStaffOfClientAction covers it
  const providerUid = Number(appt.appt_with);
  if (!Number.isInteger(providerUid) || providerUid <= 0) return;

  (async () => {
    const smsFrom = staffSmsFrom(await getSettings(db, STAFF_SMS_FROM_KEYS));
    if (!smsFrom) {
      console.warn('[APPT SERVICE] provider cancel notice skipped: sms_staff_from / sms_default_from unset');
      return;
    }
    const [[user]] = await db.query('SELECT phone FROM users WHERE user = ? LIMIT 1', [providerUid]);
    if (!user || !user.phone) {
      console.warn(`[APPT SERVICE] provider cancel notice: user ${providerUid} has no phone — skipped`);
      return;
    }

    const client  = (appt.contact_name || '').trim() || `contact for appt ${appt.appt_id}`;
    const type    = (appt.appt_type || 'appointment').trim();
    const when    = friendlyApptDateTime(appt.appt_date);
    const cleaned = String(note || '').trim();
    const body    = `Appt canceled: ${client}, ${type}${when ? ` ${when}` : ''}.` +
                    (cleaned ? ` ${cleaned.slice(0, PROVIDER_NOTE_MAX)}` : '');

    await smsService.sendSms(db, smsFrom, user.phone, body, { sentBy: 0 });
  })().catch(err => alert(db, {
    source: 'app', kind: 'provider_cancel_notice_failed', severity: 'warning',
    group_key: 'provider_cancel_notice',
    title: 'Provider cancel notice failed',
    message: `appt=${appt.appt_id} provider=${appt.appt_with}: ${err.message}`,
  }));
}


/**
 * Send appointment confirmation SMS and/or email. Fire-and-forget — never
 * throws; each channel failure is logged and swallowed so a messaging problem
 * never affects the appointment write. Senders are the appointment's brand's
 * (appts.brand_id), else app_settings sms_default_from / email_default_from —
 * brandService.sendersFor; recipient phone/email are looked up from the
 * contact.
 *
 * Shared by createAppt and cancelAppt so the two paths can't drift. The
 * "message required when a channel is requested" check lives in the calling
 * mutation, which throws BEFORE any state change — so by the time we get here
 * the message is already present (the guard below is just defensive).
 *
 * @param {object}  db
 * @param {object}  opts
 * @param {number}  opts.contactId
 * @param {number}  opts.apptId    appt the message describes (resolve target).
 *                                 createAppt → the new row (successor on a
 *                                 reschedule, so its live token is embedded);
 *                                 cancelAppt → the cancelled row.
 * @param {boolean} opts.sms
 * @param {boolean} opts.email
 * @param {string}  opts.message
 * @param {string}  [opts.subject]  email subject (ignored for SMS)
 */
async function sendApptConfirmation(db, { contactId, apptId, sms, email, message, subject }) {
  if (!sms && !email) return;
  if (!message || !message.trim()) return;   // defensive — caller already validated
  try {
    // The appointment's brand (NULL = the firm): it names the senders AND what
    // {{firm.*}} / {{brand.*}} mean in the message. A failed lookup lands in
    // the catch below — nothing is sent, never a branded client's message
    // from the firm's line.
    const [[apptRow]] = await db.query('SELECT brand_id FROM appts WHERE appt_id = ? LIMIT 1', [apptId]);
    const brandId = apptRow?.brand_id ?? null;

    // Resolve ONCE — both channels send identical text.
    const resolvedMessage = await resolveConfirmationMessage(db, message, contactId, apptId, brandId);

    const senders = await require('./brandService').sendersFor(db, { brandId });
    const [[contact]] = await db.query(
      'SELECT contact_phone, contact_email FROM contacts WHERE contact_id = ?',
      [contactId]
    );

    // An automated confirmation never texts an opted-out number (ruling
    // 2026-10-27, D19): that channel is skipped, logged, not alerted — expected
    // behaviour, not a fault. An email opt-out is marketing-only (YisraMail
    // D18), so the email check never skips today; it stays for C7.
    const optout = require('./optoutService');
    const smsOptedOut = !!(sms && contact?.contact_phone
      && (await optout.findOptedOut(db, 'sms', contact.contact_phone)).length);
    const emailOptedOut = !!(email && contact?.contact_email
      && (await optout.findOptedOut(db, 'email', contact.contact_email)).length);
    if (smsOptedOut)   console.log(`[APPT SERVICE] Confirmation SMS skipped — contact ${contactId}'s number opted out (appt ${apptId})`);
    if (emailOptedOut) console.log(`[APPT SERVICE] Confirmation email skipped — contact ${contactId}'s address opted out (appt ${apptId})`);

    if (sms && !smsOptedOut && contact?.contact_phone && senders.sms_from) {
      smsService.sendSms(db, senders.sms_from, contact.contact_phone, resolvedMessage, { sentBy: 0, purpose: 'reply' })
        .catch(err => console.error('[APPT SERVICE] Confirmation SMS failed:', err.message));
    }

    if (email && !emailOptedOut && contact?.contact_email && senders.email_from) {
      emailService.sendEmail(db, {
        from:    senders.email_from,
        to:      contact.contact_email,
        subject: subject || 'Appointment Confirmation',
        text:    resolvedMessage,
        sent_by: 0,
        purpose: 'reply',
      }).catch(err => console.error('[APPT SERVICE] Confirmation email failed:', err.message));
    }
  } catch (err) {
    // Nothing was sent and nothing retries it: the client is missing a
    // confirmation staff asked for, so this pages (error) rather than waits.
    console.error('[APPT SERVICE] Confirmation settings/contact lookup failed:', err.message);
    alert(db, {
      source: 'app', kind: 'appt_confirm_failed', severity: 'error',
      group_key: 'appt_confirm_failed',
      title: 'Appointment confirmation was not sent',
      message: `appt=${apptId} contact=${contactId}: ${err.message}\nNo text or email went out. Send the confirmation by hand.`,
    });
  }
}

/**
 * Resolve a staff-authored confirmation message through resolverService,
 * NON-STRICT, against the contact + the appt the confirmation describes.
 *
 * Non-strict is mandatory here: a staff typo in a placeholder must degrade to
 * literal text, never silently drop a cancellation/reschedule SMS. Two layers
 * of safety:
 *   1. resolverService non-strict leaves any single unresolvable placeholder
 *      as its literal {{...}} and resolves the rest (status 'partial_success').
 *   2. resolverService CAN throw — notably a typo in a COLUMN name of a valid
 *      table builds a SELECT that MySQL rejects (Unknown column), and the
 *      resolver deliberately re-throws DB errors rather than masking them. On
 *      ANY throw we fall back to sending the raw caller text (placeholders
 *      literal) + alert, so the SMS/email is NEVER dropped.
 *
 * Mirrors routes/manage.js fireManageSms (the client manage path) so the two
 * confirmation paths can't drift: same resolver, same refs shape, same
 * non-strict semantics, same {{appts.appt_date|date:…}} / {{…appt_manage_token
 * |default:}} conventions used by the manage_*_template settings.
 *
 * @param {object} db
 * @param {string} message  staff-authored text (may contain {{placeholders}})
 * @param {number} contactId
 * @param {number} apptId    the appt the message describes — cancel: the
 *                           cancelled appt (keeps its token); reschedule/rebook:
 *                           the NEW successor appt (its token is the live one).
 * @param {number|null} [brandId]  that appt's brand_id (null = the firm): what
 *                           {{firm.*}} / {{brand.*}} resolve against.
 * @returns {Promise<string>} text to send (resolved, or raw on resolver throw)
 */
async function resolveConfirmationMessage(db, message, contactId, apptId, brandId = null) {
  try {
    const r = await resolveTemplate({
      db,
      text:   message,
      refs:   { contacts: { contact_id: contactId }, appts: { appt_id: apptId }, brand_id: brandId ?? null },
      strict: false,
    });
    if (r.unresolved?.length) {
      console.warn(`[APPT SERVICE] Confirmation (appt ${apptId}) left unresolved placeholders:`, r.unresolved);
    }
    const out = (r.text ?? '').trim();
    // r.text equals the input when there are no placeholders, and is never
    // empty for a non-empty input — but guard so a pathological empty resolve
    // still sends the original rather than nothing.
    return out || message;
  } catch (err) {
    // DB blip / column typo / deadlock mid-resolve — never drop the message.
    // Send raw text (placeholders literal) and alert so it doesn't pass silently.
    console.error(`[APPT SERVICE] Confirmation resolve failed (appt ${apptId}) — sending raw text:`, err.message);
    alert(db, {
      source: 'app', kind: 'appt_confirm_resolve_failed', severity: 'warning',
      group_key: 'appt_confirm_resolve',
      title: 'Appointment confirmation placeholder resolution failed',
      message: `appt=${apptId} contact=${contactId}: ${err.message}\nSent the raw (unresolved) message instead.`,
    });
    return message;
  }
}

/**
 * Enroll the appropriate appt-reminder sequences for a new appointment.
 *
 * Enrolls the appt in the pre_appt sequence. The cascade matches the right
 * template by type_key × appt_with (341 → T19, ISS → ISS template, else the
 * generic fallback). No per-type pre-computation: templates own all timing
 * (341 day-before via before_appt; ISS welcome via open_delay, nags via
 * before_appt). trigger_data carries only IDs + appt_time.
 *
 * Non-blocking — any failure is logged and swallowed.
 */
async function enrollApptReminderSequences(db, {
  appt_id,
  contact_id,
  case_id,
  appt_type,
  type_key,
  appt_with,
  appt_date,
  appt_date_utc,
}) {
  // ── Build trigger_data (frozen at enrollment) ──
  // Generic for every appt type. No per-type pre-computation: the templates
  // own all timing now (341 via before_appt; ISS welcome via open_delay, nags
  // via before_appt). The cascade picks the right pre_appt template by
  // type_key × appt_with.
  //
  // U5: type_key is the cascade key; appt_type stays for one release as the
  // wildcard it became when the templates' filters moved off it (v0.5 §7.1
  // rule 4). It is FLATTENED, not nested — sequenceEngine reads cascade
  // fields off the top level of trigger_data, and a template with a specific
  // filter and no trigger value for it is DISQUALIFIED, not skipped. Without
  // this line every pre_appt template in the U5 migration loses.
  // case_chapter (Ch11 cascade, 2026-09-09): flattened so pre_appt templates
  // can cascade BY CHAPTER — a Ch11 341 must not get the consumer-case
  // reminder flow (SS: different rules; and the Zoom-link SMS is wrong for a
  // telephonic UST meeting). Template 19 stays chapter-wildcard (unchanged
  // for 7/13); a chapter-specific template outscores it only where its
  // filter matches. Same DISQUALIFIED-not-skipped rule as type_key below:
  // without this flatten, any template with a chapter filter always loses.
  // Null-safe: no case, or a case without a chapter, flattens null — chapter-
  // filtered templates disqualify, wildcards (T19, generic) still qualify.
  let case_chapter = null;
  if (case_id) {
    try {
      const [chRows] = await db.query(
        'SELECT case_chapter FROM cases WHERE case_id = ? LIMIT 1', [case_id]
      );
      const raw = chRows && chRows[0] ? chRows[0].case_chapter : null;
      case_chapter = (raw === undefined || raw === null || raw === '') ? null : raw;
    } catch (err) {
      // Same non-blocking posture as the enrollment itself: a chapter lookup
      // failure must not block appt creation OR enrollment — it just means
      // chapter-specific templates can't win this one.
      console.error(`[APPT SERVICE] case_chapter lookup failed for appt ${appt_id}:`, err.message);
    }
  }

  const triggerData = {
    appt_id,
    appt_time:   appt_date_utc.toISOString(),
    appt_type,
    type_key:    type_key || null,
    appt_with:   Number(appt_with),
    case_id:     case_id || null,
    case_chapter,
    // entity_ref: the most-specific entity this appt is about, as a ready-made
    // shell query-param fragment ("case=ABC" when a case exists, else
    // "contact=123"). Templates link with {{trigger_data.entity_ref}} so a
    // staff reminder opens the case when there is one and the contact otherwise.
    // Resolved here (not in the template) because the resolver can't switch the
    // query-param KEY conditionally, and {{cases.case_id}} hard-fails when an
    // appt has no case (e.g. consults/leads). trigger_data always resolves.
    entity_ref:  case_id ? `case=${case_id}` : `contact=${contact_id}`,
    enrolled_by: 'createAppt',
  };

  const seq = getSequenceEngine();

  try {
    await seq.enrollContact(db, contact_id, 'pre_appt', triggerData);
    console.log(`[APPT SERVICE] Enrolled appt ${appt_id} in pre_appt sequence`);
  } catch (err) {
    console.error(`[APPT SERVICE] pre_appt enrollment failed for appt ${appt_id}:`, err.message);
  }
}


// ─────────────────────────────────────────────────────────────
// UNIFIED EVENTS U6b — singleton identity + PATCH link derivation (A3a)
// ─────────────────────────────────────────────────────────────

/**
 * Prior LIVE appts sharing a singleton identity: (resolved case, type_key),
 * across BOTH anchor forms — case-linked rows AND docket-linked rows whose
 * docket is one of the case's forms. BY QUERY, never through the
 * cases.341_appt_id pointer (a §4 projection, possibly stale). Returns FULL
 * rows (`a.*`): the caller's calendar.rescheduled envelope publishes the
 * predecessor, and the envelope PROJECTS, so the manage token in the row can
 * never leak.
 *
 * Shared by createAppt's singleton block (on the txn conn) and
 * calendarWriteService.findLive (on the pool). Appts have no contact-anchored
 * singleton identity (v0.5 §3.4.2 as applied at U6b: no case → no check) —
 * callers with only a contact should not call this.
 *
 * @param {object} db      pool or connection
 * @param {object} opts
 * @param {string} opts.caseId          resolved cases.case_id
 * @param {string[]} [opts.dockets]     the case's docket forms (may be [])
 * @param {string} opts.typeKey         registry key
 * @param {number} [opts.excludeApptId] the just-created successor, if any
 * @returns {Promise<object[]>} full appt rows, appt_id ASC
 */
async function _singletonPriorAppts(db, { caseId, dockets = [], typeKey, excludeApptId = 0 }) {
  if (!caseId || !typeKey) return [];
  const linkParts  = [`a.appt_case_id = ?`];
  const linkParams = [String(caseId)];
  if (dockets.length) {
    linkParts.push(
      `(a.appt_link_type = 'case_number' AND a.appt_link_id IN (${dockets.map(() => '?').join(',')}))`
    );
    linkParams.push(...dockets);
  }
  const [rows] = await db.query(
    `SELECT a.*
       FROM appts a
      WHERE a.type_key = ?
        AND a.appt_status = 'Scheduled'
        AND a.appt_id <> ?
        AND (${linkParts.join(' OR ')})
      ORDER BY a.appt_id ASC`,
    [String(typeKey), Number(excludeApptId) || 0, ...linkParams]
  );
  return rows;
}

/**
 * Merge derived appt_link_type / appt_link_id into a PATCH field set (U6b —
 * the pair is DERIVED, never patched directly; both PATCH surfaces reject the
 * raw columns via their allowlists).
 *
 * Rules (v0.5 A3a, §2.3 of the U6b slice):
 *   appt_case_id patched non-blank → ('case', that id)
 *   appt_case_id patched to ''     → ('contact', client) when a client exists
 *                                    (the patched value if appt_client_id is
 *                                    in the same PATCH, else the row's), else
 *                                    (NULL, NULL)
 *   appt_client_id patched, row is 'contact'-linked → link follows the client
 *                                    (new id, or (NULL, NULL) when cleared)
 *   appt_client_id patched, row is case/case_number-linked → link untouched
 *                                    (the client is the attendee, not the
 *                                    anchor — §3.6)
 *
 * Reads the current row only when it must (blank-case fallback without a
 * client in the PATCH, or a client patch that needs the row's link form).
 * Both surfaces call this AFTER calendarTypeService.applyApptTypePatch.
 *
 * @returns {Promise<object>} a NEW fields object (input not mutated)
 */
async function applyApptLinkPatch(db, apptId, fields) {
  const out = { ...fields };
  const hasCase   = Object.prototype.hasOwnProperty.call(out, 'appt_case_id');
  const hasClient = Object.prototype.hasOwnProperty.call(out, 'appt_client_id');
  if (!hasCase && !hasClient) return out;

  const caseVal   = hasCase ? (out.appt_case_id == null ? '' : String(out.appt_case_id).trim()) : null;
  const clientVal = hasClient
    ? ((out.appt_client_id == null || out.appt_client_id === '') ? null : Number(out.appt_client_id))
    : undefined;   // undefined = not in this PATCH

  if (hasCase && caseVal !== '') {
    out.appt_link_type = 'case';
    out.appt_link_id   = caseVal;
    return out;
  }

  // From here on we may need the current row.
  let row = null;
  const loadRow = async () => {
    if (row) return row;
    const [[r]] = await db.query(
      'SELECT appt_client_id, appt_case_id, appt_link_type, appt_link_id FROM appts WHERE appt_id = ?',
      [apptId]
    );
    row = r || {};
    return row;
  };

  if (hasCase) {
    // appt_case_id → '' : fall back to the client (patched or current).
    const client = clientVal !== undefined ? clientVal : ((await loadRow()).appt_client_id ?? null);
    if (client != null) {
      out.appt_link_type = 'contact';
      out.appt_link_id   = String(client);
    } else {
      out.appt_link_type = null;
      out.appt_link_id   = null;
    }
    return out;
  }

  // Only appt_client_id in the PATCH: the link follows it ONLY on a
  // contact-linked row.
  const r = await loadRow();
  if (String(r.appt_link_type || '') === 'contact') {
    if (clientVal != null) {
      out.appt_link_type = 'contact';
      out.appt_link_id   = String(clientVal);
    } else {
      out.appt_link_type = null;
      out.appt_link_id   = null;
    }
  }
  return out;
}


// ─────────────────────────────────────────────────────────────
// createAppt
// ─────────────────────────────────────────────────────────────

/**
 * Create a new appointment.
 *
 * Immediate side effects (transaction):
 *   - INSERT into appts (with appt_date_utc computed from local appt_date,
 *     rescheduled_from_appt_id when hook_rescheduled_from names a predecessor,
 *     and the A3a anchor pair appt_link_type/appt_link_id — U6b)
 *   - Log entry
 *   - Registry singleton policy (v0.5 §3.4.2) — prior live rows for
 *     (resolved case, type_key) found BY QUERY across both anchor forms,
 *     tombstoned + lineage-stamped; cases.case_341_current / 341_appt_id
 *     written as a §4 projection for meeting_341 (this function is their
 *     SINGLE WRITER). Always on: the `unified_singleton_enabled` rollout flag
 *     and the legacy '341 Meeting' string block it switched to retired in the
 *     settings arc (2026-10).
 *
 * Post-commit (non-blocking):
 *   - 341 supersession: cancel old appt's automation + GCal-delete + log
 *   - Cancel active no_show sequences for this contact
 *   - Send confirmation SMS / email if provided
 *   - GCal create (native gcalService — no longer Pabbly)
 *   - Enroll in pre_appt + (if ISS) iss_intake sequences
 *
 * @param {object} db
 * @param {object} opts
 * @returns {{ appt_id, appt, appt_date_utc }}
 */
async function createAppt(db, {
  contact_id,
  case_id         = '',
  appt_length,
  appt_type,
  // U2 — optional registry key. A given key that EXISTS in calendar_item_types
  // is used as-is; otherwise the key is resolved from appt_type (label /
  // ingest alias / key, ci). Unmapped → NULL (raw passthrough, v0.5 §8.1).
  type_key        = null,
  appt_platform,
  appt_date,
  // The provider (users.user). NOT defaulted here: who an appointment is with
  // when nobody said is a firm's own answer — see the validation below.
  appt_with,
  note            = '',
  appt_source     = null,
  // Optional external-system reference (varchar(100) NOT NULL, no DB default).
  // Omitted by every internal caller → stored as '' exactly as before.
  appt_ref_id     = '',
  confirm_sms     = false,
  confirm_email   = false,
  confirm_message = '',
  actingUserId    = 0,
  // Origin of this action — threaded for log_extra persistence + the office
  // staff alert. 'client' (public booking / manage-page rebook/reschedule) is
  // the only value that triggers notifyStaffOfClientAction. Reschedule forwards
  // its own source through here so the successor carries it.
  source          = 'system',
  // Scheduler Slice 9b — view linkage + lifecycle hook context.
  // appt_view_id: booking_views.id this appt was booked through (NULL for
  // internal callers). hook_event/hook_rescheduled_from let rescheduleAppt
  // and the manage-page rebook tag the view hook correctly; defaults give
  // plain bookings a 'created' event.
  //
  // E0a: hook_rescheduled_from is no longer hook-only — it is ALSO persisted
  // to the successor row's appts.rescheduled_from_appt_id (see the INSERT).
  // The name is kept for caller compatibility; both existing callers already
  // pass the true predecessor id.
  appt_view_id    = null,
  // Brands BR1 — brands.id this appointment belongs to; NULL = the firm
  // (ref/BRANDS_DESIGN.md). STAMPED from what the caller hands over and never
  // derived here: the booking widget passes its view's brand_id, a reschedule
  // or rebook passes the predecessor's, so a view edited afterwards cannot
  // re-brand an existing booking. Coerced like appt_view_id.
  brand_id        = null,
  hook_event      = 'created',
  hook_rescheduled_from = null,
  // U6b (A3a) — optional docket anchor. Only consulted when no case_id is
  // given: resolves to a case (either docket column) → treated exactly as
  // case_id; unresolved → the appt is written docket-anchored
  // (appt_link_type='case_number') and client-less-capable, resolving
  // query-side forever, same rule as events. No caller passes this until U7.
  docket          = null,
  // Leads L2a — the snapshot of what a booking view asked and was answered
  // (lib/bookingQuestions.js snapshot; routes/booking.js is the one caller
  // that passes it; since leads L2b it may also carry `consent`, the view's
  // text-message consent as shown). An object → stored in appts.appt_intake inside the
  // transaction below, its lines added to the creation log entry as text, its
  // answers handed to the view hook. NULL (a booking with nothing to record,
  // and every other caller, a reschedule successor included) → none of the
  // three, and no statement names the column.
  intake          = null,
  // Leads L3c — the visit this booking was made on, as
  // pageVisitService.findBookingVisit built it from the STORED page_visits
  // row: { v, visit_id, visited_at, host, src, utm_*, ref_host, ad }.
  // routes/booking.js is the one caller that passes it. An object with a
  // visit_id → inside the transaction below the visit is CLAIMED
  // (page_visits.appt_id, only while it is still NULL) and, when the claim
  // took a row, the object is stored in appts.appt_attribution and handed to
  // the view hook. A visit another booking claimed first leaves this
  // appointment without one. NULL (every other caller, a reschedule successor
  // and a rebook included — the first appointment keeps the visit) → nothing
  // of this, and no statement names either column. The staff route pins it
  // to null after spreading its body (routes/api.appts.js).
  attribution     = null
}) {
  // ── Validation (U6b: contact_id is optional when a case/docket anchor
  //    exists — v0.5 A3a). No anchor at all keeps the historical error. ──
  const docketVal = docket == null ? '' : String(docket).trim();
  if (!contact_id && !case_id && !docketVal) throw new Error('Missing contact_id');
  if (!appt_date)  throw new Error('Missing appt_date');
  if (!appt_length || isNaN(appt_length) || appt_length <= 0) throw new Error('Invalid appt_length');
  if (!appt_type)     throw new Error('Missing appt_type');
  if (!appt_platform) throw new Error('Missing appt_platform');
  // No provider given (undefined, as the parameter default this replaces read
  // it). The implicit tenant keeps the user id every caller there relied on;
  // any other tenant has no such person — its user 1 is the platform operator
  // — so the appointment is refused before any write (tenancy T8d-4).
  if (appt_with === undefined) {
    appt_with = require('../lib/tenantDefaults').implicitOnly(1, 'appt_with');   // lazy require (convention)
    if (appt_with === null) {
      const e = new Error('Missing appt_with — name the user this appointment is with');
      e.status = 400;
      throw e;
    }
  }
  if ((confirm_sms || confirm_email) && (!confirm_message || !confirm_message.trim())) {
    throw new Error('Confirmation message required when sending SMS or email');
  }
  if ((confirm_sms || confirm_email) && !contact_id) {
    // Before any write: a confirmation has nobody to go to.
    const e = new Error('Confirmation requested but the appointment has no client contact');
    e.status = 400;
    throw e;
  }

  // Canonicalize appt_date at the boundary (fixes two latent bugs at once):
  //  1) HOST-TZ DEPENDENCE — the old localToUTC(new Date(appt_date)) parsed
  //     the naive string via the MACHINE's timezone. Correct on Cloud Run
  //     (TZ=UTC), but silently skewed appt_date_utc whenever createAppt ran
  //     on a non-UTC host (local dev at UTC+2/+3 produced the twelve
  //     +60/+120-minute rows, appts 3790–3940). parseUserDateTime interprets
  //     naive input in firmTz() deterministically — host-independent — and
  //     still honors explicit Z/offset strings.
  //  2) SECONDS — appt_date is re-derived from the parsed instant, so the
  //     stored value and everything downstream (INSERT, supersession UPDATE,
  //     syncApptToCalendar, view hooks) always sees a canonical
  //     'YYYY-MM-DD HH:mm:ss' regardless of caller shape (an HTML
  //     datetime-local sends 'YYYY-MM-DDTHH:mm', no seconds).
  // Date inputs (mysql2 fake-UTC convention) keep their historical wall-clock
  // semantics: strip the fake Z, parse the naive wall time as firmTz().
  const apptDateUTC = parseUserDateTime(
    appt_date instanceof Date ? appt_date.toISOString().slice(0, 19) : String(appt_date)
  );
  if (!apptDateUTC) throw new Error(`Invalid appt_date: ${JSON.stringify(appt_date)}`);
  appt_date = DateTime.fromJSDate(apptDateUTC, { zone: 'utc' })
    .setZone(firmTz())
    .toFormat('yyyy-MM-dd HH:mm:ss');

  // ────────────────────────────────────────────────────────────
  // E0a — RESCHEDULE LINEAGE (unified events design §3.4)
  //
  // Until now the predecessor id existed only in transient places: the
  // fire-and-forget view-hook payload (step 7b) and the appt.created trigger
  // envelope's `extra` (step 9). Neither survives on the row, so "which appt
  // replaced which" was unreconstructable from the DB.
  //
  // Persisted HERE rather than as a post-insert UPDATE in rescheduleAppt
  // because BOTH successor-creation sites already funnel through this
  // function with hook_rescheduled_from set:
  //
  //   rescheduleAppt (below)      → hook_event 'rescheduled'
  //   routes/manage.js rebook     → hook_event 'rebooked'
  //
  // One write covers both, lands inside the existing transaction (no window
  // where a successor exists without its lineage), and costs no extra
  // round-trip. rescheduleLater tears a slot down with no successor and so
  // never reaches this code.
  //
  // Coerced exactly like appt_view_id below: a non-integer / non-positive
  // caller value stores NULL, never 0. (appts.rescheduled_from_appt_id is INT
  // signed, matching appts.appt_id — NOT unsigned like events.event_id.)
  const rescheduledFromApptId =
    Number.isInteger(Number(hook_rescheduled_from)) && Number(hook_rescheduled_from) > 0
      ? Number(hook_rescheduled_from)
      : null;

  // ────────────────────────────────────────────────────────────
  // U2 — TYPE KEY (unified events design §3.3)
  //
  // Resolved HERE, on the pool `db`, BEFORE the transaction opens (Fred, U2
  // R1.1): the registry read never rides the transaction connection, so it
  // cannot widen the write window or hold the conn across a cache miss. The
  // read is cached (60s) and fail-soft — a registry failure yields NULL, never
  // a failed booking; the post-deploy `type_key IS NULL` gate finds stragglers.
  //
  // appt_type is written UNCHANGED (label canonicalization is U5). The
  // singleton block below keys on the resolved type_key and the registry's
  // `singleton` bit (U6b), never on the label string.
  // ────────────────────────────────────────────────────────────
  const typeKeyVal = (await calendarTypeService.resolveForCreate(db, type_key, appt_type)).type_key;

  // Leads L2a — only a plain object is a snapshot; anything else stores none.
  const intakeSnap = (intake !== null && typeof intake === 'object' && !Array.isArray(intake)) ? intake : null;

  // Leads L3c — only a plain object naming a visit row is an attribution.
  const attributionSnap = (attribution !== null && typeof attribution === 'object' && !Array.isArray(attribution)
    && Number.isSafeInteger(attribution.visit_id) && attribution.visit_id > 0) ? attribution : null;

  // ────────────────────────────────────────────────────────────
  // U6b — ANCHOR (A3a). Evaluated ONCE, on the pool, before the transaction.
  //
  //   case_id given         → link ('case', case_id)      (unchanged behaviour)
  //   else docket given     → resolve against BOTH docket columns (same
  //                           equality the read layer / eventService use; the
  //                           two services must not import each other — v0.5
  //                           §0.1 — so the 3-line query lives here too):
  //                             resolved   → treated as case_id
  //                             unresolved → link ('case_number', docket),
  //                                          appt_case_id stays ''
  //   else contact given    → link ('contact', contact_id)
  //
  // contact_id stays "the client attendee" (§3.6) whatever the link says —
  // a docket-anchored appt WITH a contact keeps appt_client_id. Legacy
  // callers (no docket) add ZERO queries here.
  // ────────────────────────────────────────────────────────────
  let apptLinkType = null;
  let apptLinkId   = null;
  let resolvedCaseRow = null;   // { case_id, case_number, case_number_full } when the anchor names a real case
  if (case_id) {
    apptLinkType = 'case';
    apptLinkId   = String(case_id);
  } else if (docketVal) {
    const [[row]] = await db.query(
      `SELECT case_id, case_number, case_number_full FROM cases
        WHERE case_number = ? OR case_number_full = ? LIMIT 1`,
      [docketVal, docketVal]
    );
    if (row) {
      case_id = String(row.case_id);        // from here on, identical to a case_id caller
      apptLinkType = 'case';
      apptLinkId   = case_id;
      resolvedCaseRow = row;
    } else {
      apptLinkType = 'case_number';
      apptLinkId   = docketVal;
    }
  } else if (contact_id) {
    apptLinkType = 'contact';
    apptLinkId   = String(contact_id);
  }

  // ────────────────────────────────────────────────────────────
  // U6b — SINGLETON PRE-RESOLUTION (v0.5 §3.4.2, A4). Registry read on the
  // POOL before the transaction (same rule as resolveForCreate, U2 R1.1).
  // Fail-soft: registry unreadable → singletonType stays null and nothing
  // supersedes (a registry blip — the 60s cache makes this a sliver).
  // ────────────────────────────────────────────────────────────
  let singletonType = null;
  if (typeKeyVal) {
    try {
      const t = await calendarTypeService.getType(db, typeKeyVal);
      if (t && Number(t.singleton) === 1) singletonType = t;
    } catch (_) { singletonType = null; }
  }

  // ────────────────────────────────────────────────────────────
  // Atomic core writes (transaction): INSERT appt + log + 341 supersession + pointer.
  // If any of these fail, we don't want the appt to exist.
  // Post-commit side effects (sequences, GCal, etc.) are fire-and-forget.
  // ────────────────────────────────────────────────────────────
  const { apptId, supersededAppts, attributed, attributionError } = await db.withTransaction(async (conn) => {
    let apptId;
    // Leads L3c: the attribution this appointment really got (step 1c), and
    // the error of a step 1c that was undone. Declared here so a re-run of
    // this callback (lib/withTransaction's one retry) starts from neither.
    let attributed = null;
    let attributionError = null;
    // Superseded priors: 0..n FULL rows (the calendar.rescheduled envelope
    // needs the whole predecessor).
    const supersededAppts = [];

    // 1) INSERT appointment — includes both local and UTC times.
    //    appt_manage_token: minted on EVERY insert (char(32) UNIQUE utf8mb4_bin;
    //    22-char base62 via lib/token since 2026-10-05, legacy rows 32-hex).
    //    Unused until the slice-9 client manage page; resolver-visible as a
    //    plain column so templates can later embed /m/{{appts.appt_manage_token}}.
    const manageToken = generateToken();
    const [result] = await conn.query(
      `INSERT INTO appts
         (appt_client_id, appt_case_id, appt_type, appt_length,
          appt_platform, appt_date, appt_date_utc, appt_status, appt_with,
          appt_note, appt_source, appt_ref_id, appt_manage_token, appt_view_id,
          rescheduled_from_appt_id, type_key, appt_link_type, appt_link_id, brand_id, appt_create_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'Scheduled', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [contact_id || null, case_id, appt_type, appt_length,
       appt_platform, appt_date, apptDateUTC, appt_with, note,
       appt_source,
       // Clamp to the column width so a long caller value can never error
       // under strict SQL mode (non-strict would silently truncate).
       String(appt_ref_id ?? '').slice(0, 100),
       manageToken,
       Number.isInteger(Number(appt_view_id)) && Number(appt_view_id) > 0
         ? Number(appt_view_id) : null,
       // E0a — predecessor id, or NULL for an original booking. See the
       // coercion block above.
       rescheduledFromApptId,
       // U2 — registry key (bind 14). Binds 0..13 are read positionally by
       // tests and must not shift.
       typeKeyVal,
       // U6b (A3a) — the anchor pair, appended as the LAST two bound columns
       // (binds 15, 16) so 0..14 stay put.
       apptLinkType,
       apptLinkId,
       // Brands BR1 — appended LAST (bind 17) so 0..16 stay put.
       Number.isInteger(Number(brand_id)) && Number(brand_id) > 0
         ? Number(brand_id) : null]
    );
    apptId = result.insertId;

    // 1b) Leads L2a — the booking's intake snapshot, in its OWN statement so
    //     the INSERT above (whose binds tests read by position) is untouched
    //     and a caller without a snapshot never names the column. Same
    //     transaction: an appointment never exists without the answers it was
    //     booked with. mysql2 binds JSON as text.
    if (intakeSnap) {
      await conn.query('UPDATE appts SET appt_intake = ? WHERE appt_id = ?', [JSON.stringify(intakeSnap), apptId]);
    }

    // 1c) Leads L3c — the visit this booking was made on. Its OWN statements,
    //     like 1b, and for the same reasons. Two writes that are one fact:
    //       page_visits.appt_id   the CLAIM — only while it is still NULL, so
    //                             of two bookings presenting one token exactly
    //                             one changes a row (the other waits on the
    //                             row lock until the first commits, then
    //                             changes none);
    //       appts.appt_attribution  written only when the claim took the row.
    //     Same transaction as the INSERT: the claim and the copy commit or
    //     roll back WITH the appointment, never apart.
    //     UNDER A SAVEPOINT, and this is the one step here that may fail
    //     without failing the appointment: a booking is made the same with
    //     or without its visit. A statement that throws (the column absent on
    //     a schema the migration has not reached) is undone to the savepoint
    //     — the claim with it — and the appointment goes on without an
    //     attribution; one warning alert a day says so, after the commit.
    //     When the transaction itself is gone (a deadlock rolls all of it
    //     back, the savepoint included) the ROLLBACK TO fails too and the
    //     first error is thrown as it always was.
    if (attributionSnap) {
      await conn.query('SAVEPOINT appt_attribution');
      try {
        const [claim] = await conn.query(CLAIM_VISIT_SQL, [apptId, attributionSnap.visit_id]);
        if (claim && claim.affectedRows === 1) {
          await conn.query('UPDATE appts SET appt_attribution = ? WHERE appt_id = ?', [JSON.stringify(attributionSnap), apptId]);
          attributed = attributionSnap;
        }
        await conn.query('RELEASE SAVEPOINT appt_attribution');
      } catch (err) {
        try {
          await conn.query('ROLLBACK TO SAVEPOINT appt_attribution');
        } catch (_) {
          throw err;
        }
        attributed = null;
        attributionError = err;
      }
    }

    // 2) Log entry
    const logExtras = { Status: 'Created' };
    if (note) logExtras.Note = note;
    // The snapshot's lines ("Intake 1: <question>" → the answer), plain text:
    // the log table writes every key and value escaped (public/scripts.js
    // buildLogDataCell).
    if (intakeSnap) Object.assign(logExtras, bookingQuestions.logFields(intakeSnap));
    // Client-less (U6b): mark it on the creation entry — confirmations and
    // reminder sequences will be skipped post-commit, and the log should say
    // why an appointment made no noise.
    if (!contact_id) logExtras.Clientless = 'true';
    await insertApptLog(conn, apptId, actingUserId, logExtras, source);

    // 3) One live row per (anchor, type_key) — registry policy (v0.5 §3.4.2
    //    / A4). The prior live row is found BY QUERY (never through the
    //    cases.341_appt_id pointer — the pointer is a §4 projection and can
    //    be stale), across BOTH anchor forms: case-linked priors AND
    //    docket-linked priors whose docket belongs to the same case. Identity
    //    is (resolved case, type_key); a contact-only appt or an unresolved
    //    docket has no case and gets NO check. (The legacy '341 Meeting'
    //    string block this replaced was the flag-off path of
    //    `unified_singleton_enabled`; both retired in the settings arc.)
    if (singletonType && case_id) {
      // 3a) Docket expansion for the identity query — this case's docket
      //     forms, from the anchor resolution above or one PK read here.
      let caseRow = resolvedCaseRow;
      if (!caseRow) {
        [[caseRow]] = await conn.query(
          'SELECT case_id, case_number, case_number_full FROM cases WHERE case_id = ? LIMIT 1',
          [case_id]
        );
      }
      const dockets = [];
      for (const v of [caseRow && caseRow.case_number, caseRow && caseRow.case_number_full]) {
        const s = v != null ? String(v).trim() : '';
        if (s && !dockets.includes(s)) dockets.push(s);
      }

      // 3b) Prior live rows, by query. Full rows: the post-commit
      //     calendar.rescheduled envelope publishes the predecessor.
      //     rescheduleAppt's predecessor is already 'Rescheduled' by the
      //     time this runs and so is naturally absent — same outcome as the
      //     string block's appt_status === 'Scheduled' guard.
      const priors = await _singletonPriorAppts(conn, {
        caseId:        String(case_id),
        dockets,
        typeKey:       typeKeyVal,
        excludeApptId: apptId,
      });
      if (priors.length > 1) {
        console.warn(
          `[APPT SERVICE] singleton: appt ${apptId} (${typeKeyVal}) found ${priors.length} prior live rows ` +
          `[${priors.map(p => p.appt_id).join(', ')}] — superseding all of them`
        );
      }
      for (const prior of priors) {
        // Guarded, so a concurrent resolve/cancel between the SELECT and
        // here loses cleanly rather than being overwritten.
        const [res] = await conn.query(
          `UPDATE appts SET appt_status = 'Rescheduled' WHERE appt_id = ? AND appt_status = 'Scheduled'`,
          [prior.appt_id]
        );
        if (res && res.affectedRows === 1) supersededAppts.push(prior);
      }

      // 3c) Lineage (v0.5 §3.4): stamp the successor with its predecessor
      //     unless the caller already named one (rescheduleAppt / rebook
      //     pass hook_rescheduled_from, persisted in the INSERT). With >1
      //     priors (shouldn't happen; warned above) the latest row wins.
      if (supersededAppts.length && rescheduledFromApptId == null) {
        const predecessorId = Math.max(...supersededAppts.map(p => Number(p.appt_id)));
        await conn.query(
          `UPDATE appts SET rescheduled_from_appt_id = ? WHERE appt_id = ? AND rescheduled_from_appt_id IS NULL`,
          [predecessorId, apptId]
        );
      }
    }

    // 3d) §4 PROJECTION — cases.case_341_current / 341_appt_id.
    //
    //     THIS FUNCTION IS THE SINGLE WRITER of those two columns (v0.5 §4;
    //     courtExecutor explicitly forbids them; U10 decides their fate).
    //     The retired string block's statement, conditioned on the
    //     registry KEY rather than the label string, and independent of
    //     whether a prior existed — the columns mirror the live 341, full
    //     stop. Requires a resolved case (a docket-anchored 341 with no
    //     case yet has nowhere to project; the mirror catches up when the
    //     341 is rewritten against the real case).
    if (typeKeyVal === 'meeting_341' && case_id) {
      await conn.query(
        'UPDATE cases SET case_341_current = ?, `341_appt_id` = ? WHERE case_id = ?',
        [appt_date, apptId, case_id]
      );
    }

    return { apptId, supersededAppts, attributed, attributionError };
  }).catch(err => {
    console.error('[APPT SERVICE] createAppt core writes failed:', err.message);
    throw err;
  });

  // Leads L3c — the appointment exists, its attribution could not be written
  // (step 1c). A warning, one row a day however many bookings it happens to:
  // nothing was lost but the "Came from" of those bookings.
  if (attributionError) {
    console.error(`[APPT SERVICE] appt ${apptId}: attribution not stored:`, attributionError.code || attributionError.message);
    const day = new Date().toISOString().slice(0, 10);
    Promise.resolve(alert(db, {
      source: 'app', kind: 'booking_attribution_failed', severity: 'warning',
      group_key: 'booking_attribution_failed',
      dedup_key: `booking_attribution_failed:${day}`,
      title: 'Bookings are not being linked to their page visits',
      message:
        `Appointment ${apptId} was booked, but the visit it was booked on could not be stored with it ` +
        `(${attributionError.code || ''} ${String(attributionError.message).slice(0, 200)}). ` +
        'Bookings are made as before; their "Came from" line stays empty until this is fixed. ' +
        'If the column appts.appt_attribution does not exist: node scripts/leadsL3cMigrate.js. ' +
        'One alert a day, however many bookings it happens to.',
    })).catch(() => {});
  }

  // 3c) Post-commit supersession side effects (non-blocking), once per
  //     superseded prior, with the type-neutral reason 'singleton_superseded'
  //     (the retired string block's '341_superseded' is history only).
  const supersedeReason = 'singleton_superseded';
  for (const supersededAppt of supersededAppts) {
    cancelApptAutomation(db, supersededAppt.appt_id, supersedeReason)
      .catch(err => console.error('[APPT SERVICE] cancelApptAutomation (supersession) failed:', err.message));

    if (supersededAppt.appt_gcal) {
      deleteApptCalendarEvent(db, supersededAppt.appt_gcal, supersedeReason);
    }
    if (supersededAppt.appt_gcal_user) {
      deleteApptProviderCalendarEvent(db, supersededAppt.appt_gcal_user, supersededAppt.appt_with, supersedeReason);
    }

    insertApptLog(db, supersededAppt.appt_id, actingUserId, {
      Status:     'Rescheduled',
      'New Appt': apptId,
      Reason:     supersedeReason,
    }).catch(err => console.error('[APPT SERVICE] Supersession log failed:', err.message));
  }

  // 4) Cancel active no_show sequences for this contact (contact-level).
  //    Client-less (U6b): skipped — there is no contact scope to cancel.
  if (contact_id) {
    try {
      const seq = getSequenceEngine();
      await seq.cancelSequences(db, contact_id, 'no_show', 'new_appointment_booked');
    } catch (err) {
      console.error('[APPT SERVICE] Cancel no_show sequences failed:', err.message);
    }
  }

  // 5) Confirmation SMS / email (fire-and-forget via shared helper)
  if (confirm_sms || confirm_email) {
    sendApptConfirmation(db, {
      contactId: contact_id,
      apptId:    apptId,           // the row just created — successor on a
                                   // reschedule-now, so its live manage token
                                   // is what gets embedded (NOT the old appt's).
      sms:       confirm_sms,
      email:     confirm_email,
      message:   confirm_message,
      subject:   'Appointment Confirmation',
    }).catch(err => console.error('[APPT SERVICE] Confirmation wrapper failed:', err.message));
  }

  // 6) GCal create (native) — fire-and-forget. Fetches contact, creates the
  //    event, writes appt_gcal + appt_end back. Never blocks the response.
  (async () => {
    // Client-less (U6b): the contact lookup is skipped and blank name/email
    // ride through — the provider's calendar is still blocked (the event is
    // the provider's, not an invite; confirmations are template-driven, never
    // Google invites, so nothing is lost).
    let contactForGcal = null;
    if (contact_id) {
      [[contactForGcal]] = await db.query(
        'SELECT contact_name, contact_email FROM contacts WHERE contact_id = ?',
        [contact_id]
      );
    }
    await syncApptToCalendar(db, {
      appt_id: apptId, appt_date, appt_length, appt_type, appt_platform,
      case_id, note, appt_with,
      contact_name:  contactForGcal?.contact_name || '',
      contact_email: contactForGcal?.contact_email || '',
    });
  })().catch(err => console.error('[APPT SERVICE] GCal create wrapper failed:', err.message));

  // 7) Reminder automation — enroll in pre_appt + (if ISS) iss_intake sequences.
  //    Client-less (U6b): sequences enroll a CONTACT; with none there is
  //    nothing to enroll. One warn (the creation log already carries
  //    Clientless=true) and on we go.
  if (!contact_id) {
    console.warn(`[APPT SERVICE] appt ${apptId} is client-less — pre_appt enrollment skipped`);
  } else try {
    await enrollApptReminderSequences(db, {
      appt_id:       apptId,
      contact_id,
      case_id,
      appt_type,
      // U5 — the key createAppt already resolved above (typeKeyVal), NOT a
      // re-resolution: re-reading the registry here could disagree with the
      // key the row was actually written with.
      type_key:      typeKeyVal,
      appt_with,
      appt_date,
      appt_date_utc: apptDateUTC,
    });
  } catch (err) {
    console.error('[APPT SERVICE] Reminder automation failed:', err.message);
  }

  // 7b) View lifecycle hook (fire-and-forget; no-op without appt_view_id)
  fireViewHook(db, {
    appt_view_id,
    event:            hook_event,
    appt_id:          apptId,
    contact_id,
    provider:         Number(appt_with),
    start:            wallClockStr(appt_date),
    rescheduled_from: hook_rescheduled_from,
    appt_source,
    answers:          intakeSnap ? bookingQuestions.hookAnswers(intakeSnap) : null,
    attribution:      attributed,
  });

  // 7c) Office staff ops alert — client-initiated only (no-op otherwise).
  //     hook_event is the single discriminator: created | rescheduled | rebooked.
  //     For a reschedule, oldApptId = the superseded row so the SMS can show
  //     "was <old time>". Fire-and-forget.
  notifyStaffOfClientAction(db, {
    event:     hook_event,
    source,
    apptId:    apptId,
    oldApptId: hook_rescheduled_from,
  });

  // 8) Re-fetch the created appointment
  const [[appt]] = await db.query('SELECT * FROM appts WHERE appt_id = ?', [apptId]);

  // 9) Trigger: appt.created (fire-and-forget; never blocks or throws)
  domainEvents.emit(db, 'appt.created', {
    contact_id: contact_id || null,
    case_id: case_id || null,
    source,
    actor: { user_id: actingUserId },
    data:  appt,
    extra: { hook_event, rescheduled_from: hook_rescheduled_from || null },
  });

  // 9b) U4 — calendar.scheduled, the source-neutral twin (v0.5 §3.5). An
  //     ALIAS: appt.created above is untouched and keeps firing for every rule
  //     bound to it until U5 migrates them.
  domainEvents.emit(db, 'calendar.scheduled', _calendarEnvelope(appt, {
    source,
    actingUserId,
    extra: {
      legacy_event:     'appt.created',
      hook_event,
      rescheduled_from: hook_rescheduled_from || null,
    },
  }));

  // 9c) U6b — calendar.rescheduled, once per singleton predecessor, AFTER
  //     calendar.scheduled: a rule sees "new row exists" before "old row
  //     superseded" (same ordering U6a fixed on the events side). The
  //     appt.rescheduled twin is deliberately NOT emitted: that name means
  //     "successor created by rescheduleAppt", and a singleton supersession
  //     is a different cause.
  for (const p of supersededAppts) {
    domainEvents.emit(db, 'calendar.rescheduled',
      _calendarEnvelope({ ...p, appt_status: 'Rescheduled' }, {
        source, actingUserId,
        extra: { via: 'singleton', superseded_by: apptId, reason: 'rescheduled' },
      }));
  }

  return {
    appt_id: apptId,
    appt,
    appt_date_utc: apptDateUTC,
    // U6b (additive) — priors this create superseded (the singleton block).
    // The calendarWriteService facade returns these.
    superseded: supersededAppts.map(p => Number(p.appt_id)),
  };
}


// ─────────────────────────────────────────────────────────────
// markAttended
// ─────────────────────────────────────────────────────────────

/**
 * Mark an appointment as Attended.
 *
 * Side effects:
 *   - Cancel appt-scoped automation (workflow + pre_appt/iss_intake)
 *   - Cancel contact-level no_show sequences
 *   - Log entry
 */
async function markAttended(db, { appt_id, note = '', actingUserId = 0, source = 'system' }) {
  if (!appt_id) throw new Error('markAttended requires appt_id');

  // SELECT widened (Trigger T1): the appt.attended envelope carries the row
  // + joined case_type/case_subtype (same rationale as markNoShow's widened
  // SELECT — type-filtered consumers disqualify on undefined fields).
  //
  // U4 widened it again, by the same rule: the calendar.resolved twin publishes
  // data.length_min and data.rescheduled_from_appt_id, and a column that is not
  // SELECTed would arrive as null-by-absence — indistinguishable, to a rule
  // author reading a sample, from null-in-fact.
  const [[appt]] = await db.query(
    `SELECT a.appt_id, a.appt_client_id, a.appt_case_id, a.appt_date,
            a.appt_type, a.type_key, a.appt_with, a.appt_status,
            a.appt_length, a.rescheduled_from_appt_id,
            a.appt_link_type, a.appt_link_id,
            c.contact_phone,
            cs.case_type,
            cs.case_subtype
     FROM appts a
     LEFT JOIN contacts c ON c.contact_id = a.appt_client_id
     LEFT JOIN cases    cs ON cs.case_id  = a.appt_case_id
     WHERE a.appt_id = ?`,
    [appt_id]
  );
  if (!appt) throw new Error('Appointment not found');
  if (appt.appt_status === 'Attended') {
    throw new Error('Appointment is already marked Attended');
  }

  // Update status
  await db.query(
    `UPDATE appts
     SET appt_status = 'Attended',
         appt_note   = CONCAT(IFNULL(appt_note,''), ?)
     WHERE appt_id = ?`,
    [note ? ` ${note}` : '', appt_id]
  );

  // Log (include From when this is a correction from a non-Scheduled state)
  const logExtras = { Status: 'Attended' };
  if (appt.appt_status !== 'Scheduled') logExtras.From = appt.appt_status;
  if (note) logExtras.Note = note;
  await insertApptLog(db, appt_id, actingUserId, logExtras, source);

  // Cancel appt-scoped automation (workflow + pre_appt/iss_intake sequences)
  cancelApptAutomation(db, appt_id, 'appointment_attended')
    .catch(err => console.error('[APPT SERVICE] cancelApptAutomation failed:', err.message));

  // Cancel contact-level no_show sequences (separate scope from cancelByApptId)
  try {
    const seq = getSequenceEngine();
    seq.cancelSequences(db, appt.appt_client_id, 'no_show', 'appointment_attended')
      .catch(err => console.error('[APPT SERVICE] Cancel no_show sequences failed:', err.message));
  } catch (err) {
    console.error('[APPT SERVICE] Sequence engine error:', err.message);
  }

  // Trigger: appt.attended (fire-and-forget)
  domainEvents.emit(db, 'appt.attended', {
    contact_id: appt.appt_client_id,
    case_id:    appt.appt_case_id || null,
    source,
    actor: { user_id: actingUserId },
    data:  { ...appt, appt_status: 'Attended' },
    extra: { prior_status: appt.appt_status },
  });

  // U4 — calendar.resolved (alias). attended and no_show are ONE calendar
  // event distinguished by data.resolution, per v0.5 §3.7.
  domainEvents.emit(db, 'calendar.resolved',
    _calendarEnvelope({ ...appt, appt_status: 'Attended' }, {
      source, actingUserId, extra: { legacy_event: 'appt.attended' },
    }));

  return { appt_id };
}


// ─────────────────────────────────────────────────────────────
// markNoShow
// ─────────────────────────────────────────────────────────────

/**
 * Mark an appointment as No Show.
 *
 * Side effects:
 *   - Cancel appt-scoped automation (workflow + pre_appt/iss_intake)
 *   - If enroll=true and first no-show for contact: enroll in no_show sequence
 *   - Log entry
 */
async function markNoShow(db, { appt_id, note = '', enroll = false, actingUserId = 0, source = 'system' }) {
  if (!appt_id) throw new Error('markNoShow requires appt_id');

  // SELECT extended: pull contact_phone for pre-check, JOIN cases for case_type.
  // Without case_type in trigger_data, future case_type-filtered no_show
  // templates would never qualify (sequenceEngine disqualifies specific filters
  // when the trigger field is undefined).
  // (U4 added appt_length + rescheduled_from_appt_id — see markAttended.)
  const [[appt]] = await db.query(
    `SELECT a.appt_id, a.appt_client_id, a.appt_case_id, a.appt_date,
            a.appt_type, a.type_key, a.appt_with, a.appt_status,
            a.appt_length, a.rescheduled_from_appt_id,
            a.appt_link_type, a.appt_link_id,
            c.contact_phone,
            cs.case_type,
            cs.case_subtype
     FROM appts a
     LEFT JOIN contacts c ON c.contact_id = a.appt_client_id
     LEFT JOIN cases    cs ON cs.case_id  = a.appt_case_id
     WHERE a.appt_id = ?`,
    [appt_id]
  );
  if (!appt) throw new Error('Appointment not found');
  if (appt.appt_status === 'No Show') {
    throw new Error('Appointment is already marked No Show');
  }

  const priorStatus = appt.appt_status;

  await db.query(
    `UPDATE appts
     SET appt_status = 'No Show',
         appt_note   = CONCAT(IFNULL(appt_note,''), ?)
     WHERE appt_id = ?`,
    [note ? ` ${note}` : '', appt_id]
  );

  // Cancel appt-scoped automation (workflow + pre_appt/iss_intake sequences).
  // The new no_show enrollment below is a separate, contact-level concern.
  cancelApptAutomation(db, appt_id, 'appointment_no_show')
    .catch(err => console.error('[APPT SERVICE] cancelApptAutomation failed:', err.message));

  // ── Pipeline Slice E1 follow-on: intake no-show → no_show stage ───────────
  // Fire-and-forget, never blocks or fails the no-show itself. Service-level
  // (not the route) so every present and future caller advances identically —
  // the same placement rationale as the esign contract_sent hook.
  //
  // appt_type is FREE TEXT ("341 Meeting", "Pre-Filing Meeting", "Pizza
  // Party"…) so the gate is the pipeline STATE, not the appointment type:
  // onlyFrom pins this to the pre-consult intake stages — lead,
  // consult_booked, intake_complete, or no pipeline history at all (null;
  // legacy mid-pipeline cases with no log rows are still safe because a
  // subtyped case resolves to t2/t3, where 'no_show' doesn't exist → soft
  // skip). A 341 or schedules-meeting no-show on a mid-pipeline case skips
  // silently; deliberately NOT consult_held (they already attended once) or
  // contract_sent (the contract is out — no_show would misrepresent where
  // the deal stands). Case-less appointments have no pipeline: skip up front.
  if (appt.appt_case_id) {
    const pipelineService = require('./pipelineService'); // lazy (convention)
    pipelineService.advanceStage(db, String(appt.appt_case_id), 'no_show', {
      onlyFrom: ['lead', 'consult_booked', 'intake_complete', null],
      source: 'system',
      note: `Appointment no-show${appt.appt_type ? ` - ${appt.appt_type}` : ''}`,
    }).catch((err) => {
      const { alert } = require('../lib/alerting'); // lazy — see esignSendService precedent
      alert(db, {
        source: 'pipeline',
        kind: 'no_show_advance_failed',
        group_key: 'pipeline:no_show_advance',
        severity: 'warning',
        title: `no_show advance failed for case ${appt.appt_case_id}`,
        message: err.message,
        // cases.case_id is an alphanumeric varchar — doesn't fit ref_id
        // (bigint); it rides in context instead.
        context: {
          case_id: String(appt.appt_case_id),
          appt_id,
          appt_type: appt.appt_type || null,
          status: err.status || null,
        },
      }).catch(() => {});
    });
  }

  // Sequence enrollment
  let enrolled = false;
  let skipReason = null;
  if (enroll) {
    // Pre-check: contact must have a phone number. The no_show sequences are
    // SMS-only; without a phone, the sequence would either silent-fail every
    // step or close the case after zero outreach. Fail loud at enrollment.
    if (!appt.contact_phone || !String(appt.contact_phone).trim()) {
      skipReason = 'no_phone';
    } else {
      const [[{ activeEnrollments }]] = await db.query(
        `SELECT COUNT(*) AS activeEnrollments
        FROM sequence_enrollments se
        JOIN sequence_templates st ON se.template_id = st.id
        WHERE se.contact_id = ?
        AND se.status = 'active'
        AND st.type = 'no_show'`,
        [appt.appt_client_id]
      );
      if (activeEnrollments === 0) {
        try {
          const seq = getSequenceEngine();
          await seq.enrollContact(db, appt.appt_client_id, 'no_show', {
            appt_id:     appt_id,
            appt_time:   apptDateToUtcIso(appt.appt_date),
            case_id:     appt.appt_case_id,
            appt_type:   appt.appt_type,
            // U5 — the no_show cascade key. The SELECT above already returns
            // a.type_key (U2/U4). appt_type rides along for one release; the
            // templates' filters moved to type_key in the U5 migration, and a
            // specific filter with no trigger value disqualifies the template
            // outright, so this line is what keeps 23/24 reachable.
            type_key:    appt.type_key || null,
            appt_with:   appt.appt_with,
            case_type:    appt.case_type,
            case_subtype: appt.case_subtype,
            // entity_ref: ready-made shell query-param fragment for staff links
            // — "case=ABC" if the no-showed appt had a case, else "contact=123".
            // Same rationale as the pre_appt path: the resolver can't switch the
            // param key, and {{cases.case_id}} hard-fails on a case-less no-show.
            entity_ref:  appt.appt_case_id ? `case=${appt.appt_case_id}` : `contact=${appt.appt_client_id}`,
            enrolled_by: 'no_show_handler'
          });
          enrolled = true;
        } catch (err) {
          console.error('[APPT SERVICE] Sequence enroll failed:', err.message);
        }
      } else {
        skipReason = 'active_enrollment';
      }
    }
  }

  // Log
  const logExtras = { Status: 'No Show', Enrolled: String(enrolled) };
  if (priorStatus !== 'Scheduled') logExtras.From = priorStatus;
  if (note) logExtras.Note = note;
  if (skipReason) logExtras.SkipReason = skipReason;
  await insertApptLog(db, appt_id, actingUserId, logExtras, source);

  // Trigger: appt.no_show (fire-and-forget). NOTE: the no_show pipeline
  // advance stays hardcoded above (Pipeline Slice E1, pre-dates the trigger
  // system) — do not also add it as a rule.
  domainEvents.emit(db, 'appt.no_show', {
    contact_id: appt.appt_client_id,
    case_id:    appt.appt_case_id || null,
    source,
    actor: { user_id: actingUserId },
    data:  { ...appt, appt_status: 'No Show' },
    extra: { prior_status: priorStatus, enrolled },
  });

  // U4 — calendar.resolved (alias), data.resolution 'no_show'. The hardcoded
  // pipeline advance above stays where it is; do not re-add it as a rule on
  // this name either.
  domainEvents.emit(db, 'calendar.resolved',
    _calendarEnvelope({ ...appt, appt_status: 'No Show' }, {
      source, actingUserId, extra: { legacy_event: 'appt.no_show' },
    }));

  return { appt_id, enrolled, skipReason };
}


// ─────────────────────────────────────────────────────────────
// FOLLOW-UP TASK (cancelAppt / rescheduleLater)
//
// Assignee: the acting user when there is one (a staff click — unchanged).
// A caller with NO user — an internal/API-key automation such as the Calendly
// cancel workflow (wf50), whose req.auth carries no userId — falls back to
// app_setting `default_task_assignee` (a users.user id). Before this, those
// callers passed to:0, createTask threw "requires to", and the catch swallowed
// it into a console line: the task silently never existed (found 2026-10-13).
// task_from stays the acting user, so automation tasks keep task_from 0 (the
// automations-user convention every other machine task uses).
//
// Never throws — the follow-up is an add-on to a status write that has already
// happened. A missing/invalid setting raises an error-severity alert (config
// fault, non-transient); any other createTask failure raises a warning.
// ─────────────────────────────────────────────────────────────

const FOLLOW_UP_NOTE_MAX = 500;   // keeps desc well under createTask's 1000 cap

/**
 * Resolve the follow-up task assignee: acting user if > 0, else the
 * `default_task_assignee` app setting, else null.
 * @returns {Promise<number|null>}
 */
async function resolveFollowUpAssignee(db, actingUserId) {
  const acting = Number(actingUserId);
  if (Number.isInteger(acting) && acting > 0) return acting;
  const { default_task_assignee: raw } = await getSettings(db, ['default_task_assignee']);
  const id = parseInt(String(raw ?? '').trim(), 10);
  return (Number.isInteger(id) && id > 0) ? id : null;
}

/**
 * Create the optional follow-up task for a cancel / reschedule-later.
 * @returns {Promise<number|null>} task id, or null when none was created
 */
async function createFollowUpTask(db, { appt, actingUserId, title, outcome, note }) {
  let assignee = null;
  try {
    assignee = await resolveFollowUpAssignee(db, actingUserId);
    if (!assignee) {
      alert(db, {
        source: 'app', kind: 'appt_followup_no_assignee', severity: 'error',
        group_key: 'appt_followup_no_assignee',
        title: 'Appointment follow-up task not created — no assignee',
        message: `appt=${appt.appt_id}: "${title}" was requested by a caller with no user, ` +
                 `and app_setting default_task_assignee is unset or not a user id.`,
        ref_table: 'appts', ref_id: appt.appt_id,
      });
      return null;
    }

    const when    = friendlyApptDateTime(appt.appt_date);
    const what    = (appt.appt_type || 'Appointment').trim();
    const cleaned = String(note || '').trim();
    const desc    = `${what}${when ? ` on ${when}` : ''} was ${outcome}.` +
                    (cleaned ? `\nNote: ${cleaned.slice(0, FOLLOW_UP_NOTE_MAX)}` : '');

    const result = await taskService.createTask(db, {
      from:      actingUserId,
      to:        assignee,
      title,
      desc,
      link_type: 'contact',
      link_id:   appt.appt_client_id
    });
    return result.task_id;
  } catch (err) {
    console.error('[APPT SERVICE] Create task failed:', err.message);
    alert(db, {
      source: 'app', kind: 'appt_followup_task_failed', severity: 'warning',
      group_key: 'appt_followup_task_failed',
      title: 'Appointment follow-up task failed',
      message: `appt=${appt.appt_id} assignee=${assignee}: ${err.message}`,
      ref_table: 'appts', ref_id: appt.appt_id,
    });
    return null;
  }
}


// ─────────────────────────────────────────────────────────────
// cancelAppt
// ─────────────────────────────────────────────────────────────

/**
 * Cancel an appointment.
 *
 * Side effects:
 *   - Cancel appt-scoped automation (workflow + pre_appt/iss_intake)
 *   - Cancel contact-level no_show sequences
 *   - Optional: follow-up task, SMS/email confirmation, GCal delete
 */
// ── Status guards for the transition services ─────────────────────────────
// A repeated call against an appointment that already made the transition
// (a stale review card, a second tab, a double-submitted form, a replayed
// request) must not run the side effects again — a second cancel would
// re-send the client cancellation and re-run teardown; a second reschedule of
// the same row would create a SECOND successor. The pre-read refuses the
// obvious case; the UPDATE is conditional on the same predicate so two racing
// callers cannot both pass (affectedRows 0 = someone else got there first).
// Corrections the native UI offers stay allowed: cancel from Attended / No
// Show / Rescheduled, reschedule from Canceled / Attended / No Show.
function apptStatusConflict(message) {
  const e = new Error(message);
  e.status = 409;
  e.code = 'appt_status_conflict';
  return e;
}

function assertTransitionApplied(result, message) {
  if (!result || Number(result.affectedRows) < 1) throw apptStatusConflict(message);
}

async function cancelAppt(db, {
  appt_id,
  note            = '',
  sms             = false,
  email           = false,
  confirm_message = '',
  cancel_gcal     = true,
  create_task     = false,
  actingUserId    = 0,
  source          = 'system'
}) {
  if (!appt_id) throw new Error('cancelAppt requires appt_id');
  if ((sms || email) && !confirm_message.trim()) {
    throw new Error('Confirmation message required when sending SMS or email');
  }

  const appt = await fetchApptWithContact(db, appt_id);
  if (!appt) throw new Error('Appointment not found');
  if (appt.appt_status === 'Canceled') {
    throw apptStatusConflict('Appointment is already Canceled');
  }

  // Capture prior status for the log's From field
  const priorStatus = appt.appt_status;

  // 1) Update status — conditional, so a racing second cancel changes nothing
  const [canceled] = await db.query(
    `UPDATE appts
     SET appt_status = 'Canceled',
         appt_note   = CONCAT(IFNULL(appt_note,''), ?)
     WHERE appt_id = ? AND appt_status <> 'Canceled'`,
    [note ? ` ${note}` : '', appt_id]
  );
  assertTransitionApplied(canceled, 'Appointment is already Canceled');

  // 2) Cancel appt-scoped automation (workflow + pre_appt/iss_intake)
  cancelApptAutomation(db, appt_id, 'appointment_cancelled')
    .catch(err => console.error('[APPT SERVICE] cancelApptAutomation failed:', err.message));

  // 3) Cancel contact-level no_show sequences
  try {
    const seq = getSequenceEngine();
    seq.cancelSequences(db, appt.appt_client_id, 'no_show', 'appointment_cancelled')
      .catch(err => console.error('[APPT SERVICE] Cancel no_show sequences failed:', err.message));
  } catch (err) {
    console.error('[APPT SERVICE] Sequence engine error:', err.message);
  }

  // 4) Optional: follow-up task (assignee rules: createFollowUpTask header)
  let taskId = null;
  if (create_task) {
    taskId = await createFollowUpTask(db, {
      appt, actingUserId,
      title:   'Appointment Cancellation Follow-up',
      outcome: 'canceled',
      note,
    });
  }

  // 5) Log entry
  const logExtras = { Status: 'Canceled' };
  if (priorStatus !== 'Scheduled') logExtras.From = priorStatus;
  if (taskId) logExtras.Task = taskId;
  if (note)   logExtras.Note = note;
  await insertApptLog(db, appt_id, actingUserId, logExtras, source);

  // 6) Return result (before non-blocking side effects)
  const result = { appt_id, taskId };

  // ---- Non-blocking side effects below ----

  // 7) Confirmation SMS / email (fire-and-forget via shared helper)
  if (sms || email) {
    sendApptConfirmation(db, {
      contactId: appt.appt_client_id,
      apptId:    appt_id,          // cancelled row keeps its manage token —
                                   // client can rebook from /m/<that token>.
      sms,
      email,
      message:   confirm_message,
      subject:   'Appointment Cancellation Confirmation',
    }).catch(err => console.error('[APPT SERVICE] Confirmation wrapper failed:', err.message));
  }

  // 7b) View lifecycle hook (appt came from fetchApptWithContact —
  //     appts.* includes appt_view_id; NULL → no-op)
  fireViewHook(db, {
    appt_view_id: appt.appt_view_id,
    event:        'canceled',
    appt_id,
    contact_id:   appt.appt_client_id,
    provider:     Number(appt.appt_with),
    start:        wallClockStr(appt.appt_date),
    appt_source:  appt.appt_source,
  });

  // 7c) Office staff ops alert — client cancels only. A client reschedule does
  //     NOT pass through cancelAppt (rescheduleAppt UPDATEs status directly),
  //     so this only fires on a true client cancel — no double-send.
  notifyStaffOfClientAction(db, {
    event:  'canceled',
    source,
    apptId: appt_id,
  });

  // 7d) Provider notice — cancels no person made (automations). Silent for
  //     staff clicks and for 'client' (7c already texts the provider).
  notifyProviderOfUnattendedCancel(db, { appt, actingUserId, source, note });

  // 8) GCal delete
  if (cancel_gcal && appt.appt_gcal) {
    deleteApptCalendarEvent(db, appt.appt_gcal, 'cancel');
  }
  if (cancel_gcal && appt.appt_gcal_user) {
    deleteApptProviderCalendarEvent(db, appt.appt_gcal_user, appt.appt_with, 'cancel');
  }

  // TODO: Cancel sequence enrollment — not yet designed.
  // When a 'cancel' sequence template exists, wire it here:
  //   if (enroll_sequence) { seq.enrollContact(db, appt.appt_client_id, 'cancel', { ... }) }

  // Trigger: appt.cancelled (fire-and-forget). `appt` came from
  // fetchApptWithContact (appts.* + contact_phone/client_email/contact_name);
  // domainEvents strips nothing here — no SSN in this row shape.
  domainEvents.emit(db, 'appt.cancelled', {
    contact_id: appt.appt_client_id,
    case_id:    appt.appt_case_id || null,
    source,
    actor: { user_id: actingUserId },
    data:  { ...appt, appt_status: 'Canceled' },
    extra: { prior_status: priorStatus },
  });

  // U4 — calendar.cancelled (alias). `appt` here is fetchApptWithContact's
  // appts.* + contact columns; the projection in _calendarEnvelope takes the
  // appt columns and leaves the joined contact fields (and the manage token)
  // out of the envelope entirely.
  domainEvents.emit(db, 'calendar.cancelled',
    _calendarEnvelope({ ...appt, appt_status: 'Canceled' }, {
      source, actingUserId,
      extra: { legacy_event: 'appt.cancelled', prior_status: priorStatus },
    }));

  return result;
}


// ─────────────────────────────────────────────────────────────
// rescheduleAppt
// ─────────────────────────────────────────────────────────────

/**
 * Reschedule an appointment (now — with a new date).
 *
 * Side effects:
 *   - Mark old appt as 'Rescheduled'
 *   - Cancel old appt's automation (workflow + pre_appt/iss_intake)
 *   - Create new appt (calls createAppt, which enrolls fresh sequences)
 *   - Log on old appt
 */
async function rescheduleAppt(db, {
  appt_id,
  newDate,
  note            = '',
  sms             = false,
  email           = false,
  confirm_message = '',
  actingUserId    = 0,
  source          = 'system'
}) {
  if (!appt_id) throw new Error('rescheduleAppt requires appt_id');
  if (!newDate)  throw new Error('rescheduleAppt requires newDate');
  if ((sms || email) && (!confirm_message || !confirm_message.trim())) {
    throw new Error('Confirmation message required when sending SMS or email');
  }

  // 1) Fetch old appointment
  const [[oldAppt]] = await db.query('SELECT * FROM appts WHERE appt_id = ?', [appt_id]);
  if (!oldAppt) throw new Error('Original appointment not found');
  // A Rescheduled row is a tombstone (or a reschedule-later intent flag): moving
  // it again would mint a second successor for one booking.
  if (oldAppt.appt_status === 'Rescheduled') {
    throw apptStatusConflict('Appointment is already Rescheduled');
  }

  // 2) Mark old as Rescheduled — conditional, so a racing second reschedule
  //    stops here before creating another successor
  const [retired] = await db.query(
    `UPDATE appts
     SET appt_status = 'Rescheduled',
         appt_note   = CONCAT(IFNULL(appt_note,''), ?)
     WHERE appt_id = ? AND appt_status <> 'Rescheduled'`,
    [note ? ` ${note}` : '', appt_id]
  );
  assertTransitionApplied(retired, 'Appointment is already Rescheduled');

  // 3) Cancel old appt's automation (workflow + pre_appt/iss_intake sequences).
  //    Non-blocking — createAppt below proceeds regardless.
  cancelApptAutomation(db, appt_id, 'appointment_rescheduled')
    .catch(err => console.error('[APPT SERVICE] cancelApptAutomation (reschedule) failed:', err.message));

  // 3b) GCal delete for old appt (non-blocking)
  if (oldAppt.appt_gcal) {
    deleteApptCalendarEvent(db, oldAppt.appt_gcal, 'reschedule');
  }
  if (oldAppt.appt_gcal_user) {
    deleteApptProviderCalendarEvent(db, oldAppt.appt_gcal_user, oldAppt.appt_with, 'reschedule');
  }

  // 4) Create new appointment (handles enrollments, GCal, etc.)
  const newAppt = await createAppt(db, {
    contact_id:      oldAppt.appt_client_id,
    case_id:         oldAppt.appt_case_id,
    appt_length:     oldAppt.appt_length,
    appt_type:       oldAppt.appt_type,
    // U2 — carry the predecessor's registry key (Fred, R2). createAppt uses a
    // given key only when it exists in the registry; a NULL / stale key falls
    // through to resolution from appt_type, so a pre-U2 predecessor still
    // yields a keyed successor.
    type_key:        oldAppt.type_key,
    // U6b — a docket-anchored predecessor keeps its anchor across the move.
    // If the case has appeared since, createAppt's resolution upgrades the
    // successor to a real case link (self-healing, same rule as events).
    // 'case'/'contact'/NULL-linked rows pass null and behave exactly as
    // before.
    docket:          oldAppt.appt_link_type === 'case_number' ? oldAppt.appt_link_id : null,
    appt_platform:   oldAppt.appt_platform,
    appt_date:       newDate,
    appt_with:       oldAppt.appt_with,
    note,
    confirm_sms:     sms,
    confirm_email:   email,
    confirm_message: (sms || email) ? confirm_message : '',
    actingUserId,
    // Carry the action source onto the successor so its createAppt fires the
    // office alert (event 'rescheduled') and persists source on the new log.
    source,
    // Slice 9b: branding/hook linkage survives the move; the successor
    // fires ONE 'rescheduled' event referencing the old appt.
    appt_view_id:          oldAppt.appt_view_id,
    // The booking channel moves with the booking (Fred, 2026-11-25): a
    // successor of a `calendly` or `bk-consult:ditchurdebt` row counts for
    // the same channel, and sequence template 20's Clio Grow step reads it
    // as from_source. Successors created before this carry NULL.
    appt_source:           oldAppt.appt_source,
    // Brands BR1 — the brand moves with the booking too: the predecessor's
    // stamp, not the view's current brand.
    brand_id:              oldAppt.brand_id ?? null,
    hook_event:            'rescheduled',
    hook_rescheduled_from: appt_id
  });

  // 5) Log on old appointment
  const logExtras = {
    Status:     'Rescheduled',
    'New Appt': newAppt.appt_id,
    'New Time': newDate,
  };
  if (note) logExtras.Note = note;
  await insertApptLog(db, appt_id, actingUserId, logExtras, source);

  // Trigger: appt.rescheduled for the OLD appt (fire-and-forget). The
  // successor already fired appt.created (extra.hook_event='rescheduled').
  domainEvents.emit(db, 'appt.rescheduled', {
    contact_id: oldAppt.appt_client_id,
    case_id:    oldAppt.appt_case_id || null,
    source,
    actor: { user_id: actingUserId },
    data:  { ...oldAppt, appt_status: 'Rescheduled' },
    extra: { new_appt_id: newAppt.appt_id, new_appt_date: newDate },
  });

  // U4 — calendar.rescheduled (alias), on the PREDECESSOR. Its data.state is
  // 'superseded' (the row is a tombstone), and the successor has already fired
  // its own calendar.scheduled from inside createAppt. new_starts_at reads the
  // successor's STORED appt_date rather than the caller's `newDate` string:
  // createAppt canonicalizes seconds and firm-tz at its boundary, so the two
  // can differ in shape for the same instant.
  domainEvents.emit(db, 'calendar.rescheduled',
    _calendarEnvelope({ ...oldAppt, appt_status: 'Rescheduled' }, {
      source, actingUserId,
      extra: {
        legacy_event:    'appt.rescheduled',
        new_source_id:   newAppt.appt_id,
        new_starts_at:   wallClockStr(newAppt.appt ? newAppt.appt.appt_date : newDate),
        prior_starts_at: wallClockStr(oldAppt.appt_date),
      },
    }));

  return { old_appt_id: appt_id, new_appt_id: newAppt.appt_id };
}


// ─────────────────────────────────────────────────────────────
// rescheduleLater
// ─────────────────────────────────────────────────────────────

/**
 * Mark as Rescheduled without creating a new appointment.
 * Optionally creates a follow-up task.
 *
 * Side effects:
 *   - Cancel appt-scoped automation (workflow + pre_appt/iss_intake)
 *   - Optional follow-up task
 *   - Log entry
 *
 * TODO: May also enroll in a reschedule follow-up workflow or sequence
 *       once that template is designed.
 */
async function rescheduleLater(db, {
  appt_id,
  note         = '',
  create_task  = false,
  actingUserId = 0,
  source       = 'system'
}) {
  if (!appt_id) throw new Error('rescheduleLater requires appt_id');

  const [[appt]] = await db.query(
    'SELECT appt_id, appt_client_id, appt_case_id, appt_type, type_key, appt_gcal, appt_gcal_user, appt_with, appt_view_id, appt_source, appt_date, appt_status FROM appts WHERE appt_id = ?',
    [appt_id]
  );
  if (!appt) throw new Error('Appointment not found');
  if (appt.appt_status === 'Rescheduled') {
    throw apptStatusConflict('Appointment is already Rescheduled');
  }

  // 1) Update status — conditional (see the status-guard note above cancelAppt)
  const [flagged] = await db.query(
    `UPDATE appts
     SET appt_status = 'Rescheduled',
         appt_note   = CONCAT(IFNULL(appt_note,''), ?)
     WHERE appt_id = ? AND appt_status <> 'Rescheduled'`,
    [note ? ` ${note}` : '', appt_id]
  );
  assertTransitionApplied(flagged, 'Appointment is already Rescheduled');

  // 2) Cancel appt-scoped automation
  cancelApptAutomation(db, appt_id, 'appointment_rescheduled_later')
    .catch(err => console.error('[APPT SERVICE] cancelApptAutomation (rescheduleLater) failed:', err.message));

  // 2c) View lifecycle hook — slot freed with no successor
  fireViewHook(db, {
    appt_view_id: appt.appt_view_id,
    event:        'rescheduled_later',
    appt_id,
    contact_id:   appt.appt_client_id,
    provider:     Number(appt.appt_with),
    start:        wallClockStr(appt.appt_date),
    appt_source:  appt.appt_source,
  });

  // 2b) GCal delete (non-blocking)
  if (appt.appt_gcal) {
    deleteApptCalendarEvent(db, appt.appt_gcal, 'rescheduleLater');
  }
  if (appt.appt_gcal_user) {
    deleteApptProviderCalendarEvent(db, appt.appt_gcal_user, appt.appt_with, 'rescheduleLater');
  }

  // 3) Optional task (assignee rules: createFollowUpTask header)
  let taskId = null;
  if (create_task) {
    taskId = await createFollowUpTask(db, {
      appt, actingUserId,
      title:   'Appointment Reschedule Follow-up',
      outcome: 'marked rescheduled without a new appointment',
      note,
    });
  }

  // 4) Log
  const logExtras = { Status: 'Rescheduled' };
  if (taskId) logExtras.Task = taskId;
  if (note)   logExtras.Note = note;
  await insertApptLog(db, appt_id, actingUserId, logExtras, source);

  // Trigger: appt.reschedule_later (fire-and-forget; slot freed, no successor)
  //
  // U4: NO calendar.* twin here, deliberately. This is not a calendar
  // transition — nothing moved, nothing resolved, nothing was cancelled. The
  // row's status becomes 'Rescheduled' as an INTENT FLAG ("call them back"),
  // with no successor to point at; emitting calendar.rescheduled would promise
  // a new_source_id that does not exist. If a rule ever needs this, it is its
  // own name (calendar.unscheduled), not a lie under an existing one.
  domainEvents.emit(db, 'appt.reschedule_later', {
    contact_id: appt.appt_client_id,
    case_id:    appt.appt_case_id || null,
    source,
    actor: { user_id: actingUserId },
    data:  { ...appt, appt_status: 'Rescheduled' },
    extra: {},
  });

  return { appt_id, taskId };
}


module.exports = {
  createAppt,
  markAttended,
  markNoShow,
  cancelAppt,
  rescheduleAppt,
  rescheduleLater,
  resolveFollowUpAssignee,
  cancelApptAutomation,
  insertApptLog,
  fetchApptWithContact,
  // U6b — PATCH-surface link derivation (routes/api.appts.js +
  // update_appointment call this after applyApptTypePatch) and the singleton
  // identity lookup shared with calendarWriteService.findLive.
  applyApptLinkPatch,
  _singletonPriorAppts,
  notifyStaffOfClientAction,
  notifyProviderOfUnattendedCancel,
  friendlyApptDateTime,
  // U4 test helper (repo `_`-prefix convention, as caseEventService does).
  // tests/calendarEvents.registry.test.js builds one envelope per source and
  // diffs the data.* path set against triggerService.CALENDAR_DATA_FIELDS.
  _calendarEnvelope,
  // Opt-out test hook (tests/optout.mysql.test.js): the confirmation sender.
  _sendApptConfirmation: sendApptConfirmation,
};