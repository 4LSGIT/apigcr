// services/eventService.js
//
/**
 * Event Service
 * services/eventService.js
 *
 * All event business logic. Routes are thin wrappers that call these
 * functions. Internal functions, sequences, and workflows can also call
 * them directly.
 *
 * An "event" is a first-class dated case/contact obligation — a confirmation
 * hearing, a docs deadline, an internal milestone. It is DISTINCT from:
 *   - appts  = a meeting WITH a person (attendee, platform, attendance lifecycle)
 *   - tasks  = a single user's to-do (assignee, due date, digest)
 * An event is a fact on a timeline. It goes on Google Calendar, links to a
 * case OR a contact OR a DOCKET (case_number) OR nothing (internal), and may
 * optionally spawn ONE reminder task.
 *
 * event_link_type='case_number': event_link_id holds the docket string
 * VERBATIM (opaque free text — equality match only, never parsed/validated,
 * never trimmed beyond whitespace). Used when a court email carries a docket
 * before any internal case exists. Resolution to a case is QUERY-SIDE and
 * self-healing: the row is never rewritten to 'case'; instead reads resolve
 * the docket against cases.case_number / cases.case_number_full via a
 * correlated subquery (LIMIT 1 — case_number is NOT unique-constrained, so a
 * JOIN would fan out rows if two cases ever shared a docket).
 *
 * This service mirrors apptService's conventions:
 *   - Core writes happen synchronously; calendar work and reminder spawning
 *     are POST-COMMIT, NON-BLOCKING (fire-and-forget, never throw out).
 *   - GCal failures alert IT (throttled) and are swallowed — a calendar
 *     failure must never block or roll back an event write.
 *   - On a "reschedule" (date/time change) the calendar event is
 *     delete-then-recreated, matching the proven appt reschedule pattern and
 *     avoiding all-day<->timed PATCH edge cases.
 *
 * Invariants (enforced on every write):
 *   - event_all_day = 1  <=>  event_time IS NULL
 *   - event_length applies to timed events only (ignored for all-day)
 *
 * Usage:
 *   const eventService = require('../services/eventService');
 *   const { event_id, event } = await eventService.createEvent(db, { ... });
 */

const gcal         = require('./gcalService');
const taskService  = require('./taskService');
const logService   = require('./logService');
const emailService = require('./emailService');
const shellLinks   = require('../lib/shellLinks');
const { firmTz }   = require('../lib/firmTime');
const { cfg }      = require('../lib/firmConfig');
const { DateTime } = require('luxon');
// U2 — the item-type registry (calendar_item_types). Resolves event_type free
// text to (type_key, kind) at WRITE time. Fail-soft: a registry read failure
// yields nulls, never a failed create.
const calendarTypeService = require('./calendarTypeService');
// U4 (v0.5 §3.5, amendment A5) — this service emitted NOTHING before now.
const domainEvents = require('../lib/domainEvents');
// U4 — the state/resolution vocabulary of v0.5 §3.7, REUSED not re-implemented.
//
// The U2 comment above said "Do NOT import caseEventService here ... until U3".
// U3 has landed, and the qualifier was always about the TYPE VOCABULARY: keys
// come from calendarTypeService, never from the read layer's frozen word list.
// That still holds. _deriveState is a different thing — a pure
// (source, row, kind, isDead) → {state, resolution} function over columns this
// file already reads. Copying its table here would put v0.5 §3.7 in two
// places and they would disagree the day U6 starts writing event_resolution.
// No cycle: caseEventService requires only luxon, timezoneService and
// calendarTypeService, and never touches this file.
const { _deriveState } = require('./caseEventService');
const { escapeLike } = require('../lib/escapeLike');
const { NAME_COLS, goesBy } = require('../lib/staffName');

// ─────────────────────────────────────────────────────────────
// GOOGLE CALENDAR INTEGRATION
//
// Mirrors apptService: gcalService returns the event resource synchronously
// and THIS service owns the event_gcal write. All calendar work is
// fire-and-forget (post-commit) — a calendar failure emails IT (throttled)
// but never blocks or rolls back an event write.
// ─────────────────────────────────────────────────────────────

// In-memory throttle so a burst of calendar failures can't bury IT in email.
// 1 hour per failure-kind. Process-local — acceptable for a low-volume alert.
const GCAL_ALERT_THROTTLE_MS = 60 * 60 * 1000;
const _lastGcalAlertAt = new Map();

/**
 * Email IT about a calendar failure, throttled per `kind`. Never throws.
 * Mirrors apptService.alertGcalFailure.
 */
function alertGcalFailure(db, kind, detail) {
  const now = Date.now();
  // (tenant, kind): one tenant's failure never silences another's alert (T4).
  let slot;
  try { slot = `${require('../lib/tenantDb').tenantFor(db, 'eventService.alertGcalFailure').id}:${kind}`; }
  catch (err) { console.error(`[EVENT SERVICE] gcal alert (${kind}) skipped — ${err.message}`); return; }
  if ((now - (_lastGcalAlertAt.get(slot) || 0)) < GCAL_ALERT_THROTTLE_MS) return;
  _lastGcalAlertAt.set(slot, now);

  const to   = cfg('email_it');
  const from = cfg('email_automations');
  if (!to || !from) {
    console.warn('[EVENT SERVICE] email_it or email_automations not set; gcal alert skipped');
    return;
  }

  emailService.sendEmail(db, {
    from,
    to,
    subject: `[YisraCase] Google Calendar sync failed (event): ${kind}`,
    sent_by: 0,
    text:
      `A Google Calendar operation failed in eventService.\n\n` +
      `Operation:    ${kind}\n` +
      `Environment:  ${process.env.ENVIRONMENT || 'unknown'}\n` +
      `Time:         ${new Date().toISOString()}\n` +
      `Detail:       ${detail}\n\n` +
      `The event record itself is unaffected — only the calendar event did ` +
      `not sync. Check the connection (Connections → Google) and the ` +
      `credential's allowed_urls if this repeats.\n\n` +
      `Throttled to once per hour per operation type.`,
  }).catch(e => console.error('[EVENT SERVICE] gcal alert email failed:', e.message));
}

/**
 * Delete a calendar event by ID. Fire-and-forget — never throws. Treats
 * Google's 410 (already gone) as success. Mirrors apptService.
 */
async function deleteEventCalendarEvent(db, eventId, calendarId, contextLabel) {
  if (!eventId) return;
  try {
    await gcal.deleteEvent(db, {
      eventId,
      ...(calendarId && calendarId !== 'none' && { calendarId }),
    });
  } catch (err) {
    if (/→\s410:/.test(err.message)) {
      console.warn(`[EVENT SERVICE] GCal delete (${contextLabel}) — event ${eventId} already gone`);
      return;
    }
    console.error(`[EVENT SERVICE] GCal delete (${contextLabel}) failed:`, err.message);
    alertGcalFailure(db, 'delete', `${contextLabel} event=${eventId}: ${err.message}`);
  }
}


// ─────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────

/**
 * Format a DATE value (Date or string) as 'YYYY-MM-DD'.
 * mysql2 reads a DATE column as a Date labeled UTC; slicing the ISO form
 * preserves the calendar date exactly as stored.
 */
function _dateOnly(d) {
  if (!d) return '';
  if (d instanceof Date) return d.toISOString().slice(0, 10);
  return String(d).slice(0, 10);
}

/**
 * Format a TIME value (string 'HH:MM:SS' or Date) as 'HH:MM:SS'.
 */
function _timeOnly(t) {
  if (t == null || t === '') return null;
  const s = String(t);
  // mysql2 returns TIME as a string 'HH:MM:SS'. Accept 'HH:MM' too.
  const m = s.match(/(\d{2}:\d{2}(?::\d{2})?)/);
  if (!m) return null;
  return m[1].length === 5 ? `${m[1]}:00` : m[1];
}

// ─────────────────────────────────────────────────────────────
// UNIFIED EVENTS U4 — the calendar.* envelope (v0.5 §3.5, amendment A5)
//
// ONE payload shape for both calendar sources. apptService has a twin of this
// function over its own columns; they are deliberately NOT a shared module —
// the two services must not import each other (v0.5 §0.1 hold list), and what
// they must agree on is the SHAPE, which
// tests/calendarEvents.registry.test.js pins against the field catalog.
//
// PROJECTED, NEVER SPREAD: `data` is an explicit key list, so a column added to
// `events` tomorrow does not silently join a 90-day-retained, staff-readable
// envelope.
// ─────────────────────────────────────────────────────────────

/** events.event_all_day is tinyint(1); mysql2 hands it back as a number. */
function _calendarAllDay(row) {
  return row.event_all_day === 1 || row.event_all_day === '1' || row.event_all_day === true;
}

/**
 * Firm-local start in the U4 envelope shape: 'YYYY-MM-DD HH:mm' for a timed
 * row, bare 'YYYY-MM-DD' for an all-day one.
 *
 * NOTE the deliberate difference from caseEventService's `starts_at`, which is
 * always 'YYYY-MM-DD HH:MM:SS' with a synthesised 00:00:00 for all-day rows.
 * That layer feeds a SORT; this one feeds RULE FILTERS a human writes from a
 * sample, where ':00' seconds nobody stored are three characters of noise an
 * equality filter can trip over. The two are different contracts on purpose.
 */
function _calendarStartsAt(row) {
  const d = _dateOnly(row.event_date);
  if (!d) return null;
  const t = _calendarAllDay(row) ? null : _timeOnly(row.event_time);
  return t ? `${d} ${t.slice(0, 5)}` : d;
}

/**
 * Build the calendar.* payload for an event row.
 *
 * @param {object} row   a getEvent() row: events.* plus link_type / link_id /
 *                       resolved_case_id. POST-mutation at every call site.
 * @param {object} opts  { source, actingUserId, extra }
 */
function _calendarEnvelope(row, { source = null, actingUserId = 0, extra = null } = {}) {
  const allDay = _calendarAllDay(row);
  // Supersession is a POINTER, never a status (E0a rule) — it decides state
  // outright. supersedeEvent (U6a) is the writer.
  const isDead = row.superseded_by_event_id != null;
  const kind   = row.kind == null ? null : String(row.kind);
  const st     = _deriveState('event', row, kind, isDead);

  const linkType = row.event_link_type == null ? null : String(row.event_link_type);
  const linkId   = row.event_link_id   == null ? null : String(row.event_link_id);

  // 'case' → the id itself; 'case_number' → whatever the docket resolves to
  // RIGHT NOW (getEvent's correlated subquery, self-healing). A docket with no
  // case yet promotes null, and the same event emitted after intake creates the
  // case promotes the id — which is the intended behaviour, not a bug.
  let caseId = null;
  if (linkType === 'case') caseId = linkId;
  else if (linkType === 'case_number') {
    caseId = row.resolved_case_id == null ? null : String(row.resolved_case_id);
  }

  // Contact promotion (Fred, U4): for a contact-linked event event_link_id IS
  // the contact id — no join, no lookup. The digit guard is because the column
  // is varchar(20) and opaque by contract; a non-numeric value in a 'contact'
  // row would be corrupt data, and promoting it into the numeric
  // trigger_executions.contact_id column would turn that into an error at
  // dispatch time instead of a null.
  const contactId = (linkType === 'contact' && linkId != null && /^\d+$/.test(linkId))
    ? Number(linkId)
    : null;

  const label = row.event_type == null ? null : String(row.event_type);

  return {
    contact_id: contactId,
    case_id:    caseId,
    source,
    actor: { user_id: actingUserId },
    data: {
      source:       'event',
      source_id:    Number(row.event_id),
      type_key:     row.type_key == null ? null : String(row.type_key),
      kind,
      label,
      // The item's own human title (events.event_title), e.g. "Proofs of
      // Claims Due — Ariel Kramer (26-50408)". `label` is the raw type string,
      // which for court-created rows is the bare type_key — a rule composing
      // staff-facing text (a reminder task's title) wants this instead.
      title:        (row.event_title == null || row.event_title === '') ? null : String(row.event_title),
      // LEGACY dual-carry for one release (v0.5 §7.1 rule 4).
      event_type:   label,
      starts_at:    _calendarStartsAt(row),
      all_day:      allDay,
      length_min:   (row.event_length == null || row.event_length === '') ? null : Number(row.event_length),
      // RAW: null = firm-wide (blocks every provider), 0 = nobody in
      // particular. availabilityService already distinguishes them; collapsing
      // either into the other here would name the wrong fact (v0.5 §3.6).
      with_user_id: row.event_with == null ? null : Number(row.event_with),
      status:       row.event_status == null ? null : String(row.event_status),
      state:        st.state,
      resolution:   st.resolution,
      link_type:    linkType,
      link_id:      linkId,
      docket:       linkType === 'case_number' ? linkId : null,
      rescheduled_from_appt_id: null,
      superseded_by_event_id: row.superseded_by_event_id == null
        ? null : Number(row.superseded_by_event_id),
    },
    extra: extra || {},
  };
}

/** Fields whose change is a RESCHEDULE for calendar.* purposes (v0.5 §3.5). */
const CALENDAR_TIME_FIELDS = new Set(['event_date', 'event_time', 'event_all_day']);

// ─────────────────────────────────────────────────────────────
// UNIFIED EVENTS U6a — event_resolution writers (v0.5 §3.7, amendment A7)
//
// events.event_resolution shipped at U3 with NO writer; the read layer
// (caseEventService._deriveState) has been deriving the obvious answer from
// status + kind ever since. From U6a every terminal write STAMPS the column,
// so post-U6a rows carry a real value and the fallback becomes history.
//
// THE VOCABULARY IS §3.7's, PER KIND, AND IT LIVES HERE ONCE. _deriveState
// exports no allowed-set constant (it is a mapper, not a validator, and
// caseEventService is a hold-list file), so the sets below are the writer's
// statement of the same table. tests/unifiedEventsU6a.resolution.test.js pins
// the DEFAULTS this file writes against what _deriveState derives for the
// same (status, kind), so the two cannot disagree without a failing test.
//
//   kind        Completed may carry      Canceled may carry
//   hearing     held                     cancelled
//   conference  held                     cancelled
//   meeting     held  (interim 341 rows; appts own attended/no_show)
//   other       held                     cancelled
//   deadline    met | missed | moot      cancelled | moot
//   (null kind) held                     cancelled     — unmapped rows resolve as 'other'
//
// 'moot' is Canceled-only on deadlines ("the obligation stopped applying");
// completeEvent never writes it. 'cancelled' is written by cancel paths only.
// ─────────────────────────────────────────────────────────────

/** Resolutions completeEvent (and a PATCH to Completed) accepts, per kind. */
const EVENT_RESOLUTIONS_COMPLETED = Object.freeze({
  hearing:    Object.freeze(['held']),
  conference: Object.freeze(['held']),
  meeting:    Object.freeze(['held']),
  other:      Object.freeze(['held']),
  deadline:   Object.freeze(['met', 'missed', 'moot']),
});

/** Resolutions cancelEvent (and a PATCH to Canceled) accepts, per kind. */
const EVENT_RESOLUTIONS_CANCELED = Object.freeze({
  hearing:    Object.freeze(['cancelled']),
  conference: Object.freeze(['cancelled']),
  meeting:    Object.freeze(['cancelled']),
  other:      Object.freeze(['cancelled']),
  deadline:   Object.freeze(['cancelled', 'moot']),
});

/** kind → the key used in the two tables above (NULL kind reads as 'other'). */
function _resolutionKind(kind) {
  const k = kind == null ? '' : String(kind);
  return Object.prototype.hasOwnProperty.call(EVENT_RESOLUTIONS_COMPLETED, k) ? k : 'other';
}

/**
 * The §3.7 default a terminal write stamps when the caller gives none.
 * Completed: deadline → 'met', else 'held'. Canceled: 'cancelled'. These are
 * exactly _deriveState's fallbacks, written down.
 */
function _defaultResolution(status, kind) {
  if (status === 'Completed') return _resolutionKind(kind) === 'deadline' ? 'met' : 'held';
  if (status === 'Canceled')  return 'cancelled';
  return null;
}

/**
 * Validate a caller-supplied resolution against (target status, kind).
 * Returns the normalized value, or throws an Error with status 400.
 *
 *   value undefined / ''  → the default for (status, kind)
 *   value null            → null, allowed ONLY when status is 'Scheduled'
 *                           (a live row has nothing to resolve; clearing a
 *                           stale value on reopen is the one legitimate use)
 *   status 'Scheduled' + any non-null value → 400
 */
function _validateResolution(value, status, kind, { prefix = 'event_resolution' } = {}) {
  if (value === undefined || value === '') return _defaultResolution(status, kind);
  if (value === null) {
    if (status === 'Scheduled') return null;
    const e = new Error(`${prefix}: cannot clear the resolution on a ${status} event`);
    e.status = 400;
    throw e;
  }
  const v = String(value).trim().toLowerCase();
  if (status === 'Scheduled') {
    const e = new Error(`${prefix}: a Scheduled event cannot carry a resolution (${JSON.stringify(v)})`);
    e.status = 400;
    throw e;
  }
  const table = status === 'Completed' ? EVENT_RESOLUTIONS_COMPLETED
              : status === 'Canceled'  ? EVENT_RESOLUTIONS_CANCELED
              : null;
  if (!table) {
    const e = new Error(`${prefix}: unknown event_status ${JSON.stringify(String(status))}`);
    e.status = 400;
    throw e;
  }
  const rk = _resolutionKind(kind);
  const allowed = table[rk];
  if (!allowed.includes(v)) {
    const e = new Error(
      `${prefix}: ${JSON.stringify(v)} is not a valid ${status} resolution for kind ` +
      `${JSON.stringify(rk)} (allowed: ${allowed.join(', ')})`
    );
    e.status = 400;
    throw e;
  }
  return v;
}

// ─────────────────────────────────────────────────────────────
// LINK TYPES
// ─────────────────────────────────────────────────────────────

/**
 * Valid event_link_type values (mirrors the events.event_link_type ENUM).
 * Enforced on write because the session sql_mode lacks STRICT_TRANS_TABLES —
 * an invalid enum value would otherwise be stored as '' silently.
 */
const EVENT_LINK_TYPES = new Set(['case', 'contact', 'case_number']);

/**
 * NOTE — listEvents additionally accepts the READ-ONLY pseudo-filter
 * `link_type: 'none'`, meaning "rows attached to nothing". It is deliberately
 * NOT in the set above: it is a query, never a value, and must never reach a
 * write. _normalizeLink would reject it, which is the correct behaviour.
 */

/**
 * Normalize an (event_link_type, event_link_id) pair for a write, or throw.
 *   - no/empty link_type        → { type:null, id:null }
 *   - unknown link_type         → throw (enum-safe)
 *   - link_type w/o non-empty id → throw
 * event_link_id is OPAQUE for every type: String(...).trim() only — never
 * shape-checked (dockets included).
 */
function _normalizeLink(event_link_type, event_link_id) {
  if (event_link_type == null || event_link_type === '') {
    return { type: null, id: null };
  }
  if (!EVENT_LINK_TYPES.has(event_link_type)) {
    throw new Error(`Invalid event_link_type "${event_link_type}" — use case, contact, or case_number`);
  }
  const id = event_link_id != null ? String(event_link_id).trim() : '';
  if (!id) throw new Error(`event_link_id is required when event_link_type is "${event_link_type}"`);
  return { type: event_link_type, id };
}

/**
 * SQL fragment: resolve a 'case_number' row's docket to a case_id.
 * Correlated subquery with LIMIT 1 — deliberately NOT a JOIN, because
 * case_number is not unique-constrained and a JOIN would fan out rows if two
 * cases ever shared a docket. Matches BOTH docket columns (both indexed:
 * idx_cases_case_number, idx_cases_case_number_full). Requires the events
 * table to be aliased `e`. NULL for non-case_number rows and unresolved dockets.
 */
const RESOLVED_CASE_SUBQUERY =
  `(SELECT c.case_id FROM cases c
     WHERE e.event_link_type = 'case_number'
       AND (c.case_number = e.event_link_id OR c.case_number_full = e.event_link_id)
     LIMIT 1) AS resolved_case_id`;


// ─────────────────────────────────────────────────────────────
// TITLE MATCHING  (Slice 4 Phase B — moved here from courtExecutor)
//
// SINGLE SOURCE OF TRUTH. courtExecutor imports these; there is no second
// copy. The rules below are unchanged from courtExecutor's originals EXCEPT
// for one addition: an optional `identityTokens` set that is stripped from the
// title cores before comparison (see IDENTITY TOKENS below). Called WITHOUT
// identityTokens, every function here behaves byte-identically to the version
// that shipped in courtExecutor — courtExecutor's update_event title
// disambiguator relies on that.
//
// Two FUTURE hearings on one case can share the generic event_type "Hearing"
// (live: case 21-50019 has a Plan-Modification hearing AND a Trustee Motion-to-
// Dismiss hearing, both type "Hearing"). titlesMatch decides whether two event
// titles name the SAME hearing, AFTER stripping the generic scaffolding
// ("hearing on the ... chapter 13 ...") down to a distinguishing core.
//
// CHOSEN RULE — biased toward FALSE. A false "no match" creates a new event and
// FLAGS for a human (safe; the operator reconciles); a false "match" silently
// merges/reschedules the WRONG hearing (the bug we are killing). So:
//   - normalize: lowercase, non-alphanumerics → spaces, collapse, tokenize.
//   - drop generic filler tokens (incl. the tokens of "post-confirmation", and
//     "&" which normalization erases), any length-1 token (possessive "s"), and
//     any identity token supplied by the caller.
//   - both cores EMPTY     → TRUE  (both fully generic, e.g. "Hearing" vs
//                                   "Confirmation Hearing").
//   - exactly ONE empty    → FALSE (one side carries a distinguishing core the
//                                   other lacks — cannot confirm same hearing).
//   - both non-empty       → TRUE iff the smaller core ⊆ the larger, OR
//                                   Jaccard(cores) ≥ 0.5.
// "confirmation" is filler because the spec's filler list carries
// "post-confirmation"; "Confirmation Hearing" therefore reduces to an empty core
// and is matched via the both-empty rule, not by a shared significant token.
// ─────────────────────────────────────────────────────────────

const TITLE_FILLER = new Set([
  'hearing', 'on', 'the', 'of', 'a', 'to', 'in', 'at', 'for', 'and',
  'case', 'with', 're', 'notice', 'court', 'courtroom', 'ch', 'chapter',
  'post', 'confirmation', '7', '13',
]);

/**
 * Split any string into lowercase alphanumeric tokens of length > 1.
 * The one tokenizer used by _titleCore AND buildIdentityTokens, so a docket
 * ("26-46639-mar") and a title ("… (26-46639)") tokenize identically and
 * therefore cancel.
 */
function _tokenize(s) {
  return String(s == null ? '' : s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 1);
}

/**
 * IDENTITY TOKENS — the LOCKED fix that makes title similarity usable once
 * event_type is dropped from the duplicate key.
 *
 * wf24/wf25 embed the debtor name AND the docket in every title
 * ("Proofs of Claims Due — Marquita Renea Smith (26-47542)"). Those tokens are
 * IDENTICAL across every event on the case, so they inflate the shared-token
 * count and drive Jaccard over the 0.5 threshold for events that are NOT the
 * same obligation. Worked counter-example (Phase A):
 *
 *   poc_due     core = {proofs, claims, due, marquita, renea, smith, 26, 47542}
 *   poc_gov_due core = {government, poc, due, marquita, renea, smith, 26, 47542}
 *   inter = 6, union = 10  →  Jaccard 0.6  →  FALSE MATCH.
 *
 * Strip the case's identity tokens first and the same pair becomes
 * {proofs, claims, due} vs {government, poc, due} → Jaccard 0.2 → correctly
 * rejected, while "Confirmation Hearing — X (26-47542)" vs
 * "Confirmation Hearing - X" both collapse to the empty core → correctly
 * matched by the both-empty rule.
 *
 * @param {Array<string|null|undefined>} parts  case_number, case_number_full,
 *        primary contact name (any nullish/blank entries are ignored)
 * @returns {Set<string>}
 */
function buildIdentityTokens(parts = []) {
  const out = new Set();
  for (const p of (Array.isArray(parts) ? parts : [parts])) {
    if (p == null || p === '') continue;
    for (const t of _tokenize(p)) out.add(t);
  }
  return out;
}

/**
 * title → Set of significant (non-filler, non-identity, len>1) lowercase tokens.
 * @param {string} title
 * @param {Set<string>} [identityTokens]  case identity tokens to strip (see above)
 */
function _titleCore(title, identityTokens) {
  const strip = identityTokens instanceof Set ? identityTokens : null;
  return new Set(
    _tokenize(title).filter(
      (t) => !TITLE_FILLER.has(t) && !(strip && strip.has(t))
    )
  );
}

/**
 * True iff existingTitle and newTitle name the same hearing (see rule above).
 * @param {string} existingTitle
 * @param {string} newTitle
 * @param {Set<string>} [identityTokens]
 */
function titlesMatch(existingTitle, newTitle, identityTokens) {
  const a = _titleCore(existingTitle, identityTokens);
  const b = _titleCore(newTitle, identityTokens);
  if (a.size === 0 && b.size === 0) return true;   // both generic
  if (a.size === 0 || b.size === 0) return false;  // one distinguishing, one not
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let inter = 0;
  for (const t of small) if (large.has(t)) inter++;
  if (inter === small.size) return true;           // smaller ⊆ larger
  const union = a.size + b.size - inter;
  return union > 0 && inter / union >= 0.5;        // Jaccard ≥ 0.5
}

/** normalize a title for loose comparison: lowercase, non-alnum→space, collapse. */
function _titleNorm(t) {
  return String(t == null ? '' : t).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/**
 * LOOSE title similarity, used ONLY behind a same-DATE+TIME slot gate (every
 * caller confirms date+time are already equal before consulting this).
 * Deliberately more lenient than titlesMatch — which stays the strict
 * disambiguator for the no-slot case: true iff one normalized title contains
 * the other, OR titlesMatch holds.
 *
 * Empty-after-normalize never matches (an empty string is a substring of
 * anything, which would collapse unrelated events). Because a slot match
 * requires date+time to be identical, this can only ever fold a re-notice the
 * model (or a second pipeline) re-titled — two genuinely different same-slot
 * deadlines carry different words and are NOT similar, so they both survive.
 *
 * @param {string} a
 * @param {string} b
 * @param {Set<string>} [identityTokens]  passed through to titlesMatch
 */
function titlesSimilarLoose(a, b, identityTokens) {
  const na = _titleNorm(a), nb = _titleNorm(b);
  if (!na || !nb) return false;
  if (na === nb || na.includes(nb) || nb.includes(na)) return true;
  return titlesMatch(a, b, identityTokens);
}


// ─────────────────────────────────────────────────────────────
// INPUT NORMALIZATION (dates & times)
//
// The session sql_mode lacks STRICT_TRANS_TABLES, so malformed input reaching
// MySQL is stored as silent garbage instead of erroring:
//   '9/9/2024'  → DATE 0000-00-00   (Y/M/D parse → invalid)
//   '4:00 PM'   → TIME 04:00:00     (suffix truncated: 12h early!)
//   '2024-09-09 10:00:00' in event_date → time dropped → all-day event
// These helpers normalize accepted formats and THROW on anything else, so bad
// input fails the request (or the batch item) loudly.
// Accepted:  date 'YYYY-MM-DD' | 'M/D/YYYY' (MIEB court format)
//            time 'H:MM[:SS]' 24h | 'h:MM[:SS] AM/PM'
//            combined (in event_date): '<date> <time>' or '<date>T<time>'
// Timezone suffixes (Z, +HH:MM) are rejected — times are firm-local.
//
// FOLLOW-UP: apptService writes dates/times the same way and has the identical
// silent-garbage exposure (sql_mode lacks STRICT_TRANS_TABLES). Consider
// hoisting these helpers into a shared util and reusing them there.
// ─────────────────────────────────────────────────────────────

/** Validate calendar reality (rejects 2/30, 13/5, etc.). */
function _isRealDate(y, m, d) {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** Normalize a date-only input to 'YYYY-MM-DD', or throw. */
function _normalizeEventDate(input, label = 'event_date') {
  if (input instanceof Date && !isNaN(input)) return input.toISOString().slice(0, 10);
  const s = String(input ?? '').trim();

  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    if (_isRealDate(Number(m[1]), Number(m[2]), Number(m[3]))) return s;
    throw new Error(`Invalid ${label} "${input}" — not a real calendar date`);
  }
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);          // M/D/YYYY (MIEB)
  if (m) {
    const mo = Number(m[1]), d = Number(m[2]), y = Number(m[3]);
    if (_isRealDate(y, mo, d))
      return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    throw new Error(`Invalid ${label} "${input}" — not a real calendar date`);
  }
  throw new Error(`Invalid ${label} "${input}" — use YYYY-MM-DD or M/D/YYYY`);
}

/** Normalize a time input to 'HH:MM:SS', or throw. null/'' → null. */
function _normalizeEventTime(input, label = 'event_time') {
  if (input == null || input === '') return null;
  const s = String(input).trim();

  if (/[Zz]$|[+-]\d{2}:?\d{2}$/.test(s))
    throw new Error(`Invalid ${label} "${input}" — timezone suffixes not supported; provide firm-local time`);

  let m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([AaPp])\.?\s*[Mm]\.?$/);   // 12h
  if (m) {
    let h = Number(m[1]);
    const mm = Number(m[2]), ss = Number(m[3] || 0), pm = /p/i.test(m[4]);
    if (h < 1 || h > 12 || mm > 59 || ss > 59) throw new Error(`Invalid ${label} "${input}"`);
    if (h === 12) h = pm ? 12 : 0;            // 12 PM = noon, 12 AM = midnight
    else if (pm) h += 12;
    return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  }
  m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);                               // 24h
  if (m) {
    const h = Number(m[1]), mm = Number(m[2]), ss = Number(m[3] || 0);
    if (h > 23 || mm > 59 || ss > 59) throw new Error(`Invalid ${label} "${input}"`);
    return `${String(h).padStart(2, '0')}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
  }
  throw new Error(`Invalid ${label} "${input}" — use HH:MM[:SS] (24h) or h:mm AM/PM`);
}

/**
 * Normalize the (event_date, event_time) input pair, or throw.
 * event_date may carry a combined datetime ('<date> <time>' or '<date>T<time>');
 * its time part populates event_time. Supplying a time BOTH ways is an error.
 */
function _normalizeEventDateTime({ event_date, event_time }) {
  const timeProvided = event_time != null && event_time !== '';
  let date = event_date;
  let time = timeProvided ? _normalizeEventTime(event_time)
                          : (event_time === '' ? null : event_time);

  if (date != null && !(date instanceof Date)) {
    const parts = String(date).trim().split(/[T\s]+/);
    if (parts.length > 1) {                              // combined datetime
      if (timeProvided)
        throw new Error(`event_date "${event_date}" contains a time and event_time was also provided — supply the time once`);
      return {
        event_date: _normalizeEventDate(parts[0]),
        event_time: _normalizeEventTime(parts.slice(1).join(' ')),  // rejoins '10:00 AM'
      };
    }
  }
  if (date != null) date = _normalizeEventDate(date);
  return { event_date: date, event_time: time };
}

/**
 * Apply the all_day/time consistency invariant to a normalized field set.
 * Rules:
 *   - all_day explicitly 1  → time forced null, all_day = 1
 *   - all_day explicitly 0  → all_day = 0 (time kept as given; may be null)
 *   - all_day not given:
 *       time present        → all_day = 0
 *       time absent          → all_day = 1
 * Returns { event_all_day, event_time }.
 */
function _normalizeAllDay({ event_all_day, event_time }) {
  let allDay;
  let time = (event_time === '' ? null : event_time);

  const allDayGiven = event_all_day !== undefined && event_all_day !== null;

  if (allDayGiven) {
    allDay = (event_all_day === 1 || event_all_day === '1' || event_all_day === true) ? 1 : 0;
  } else {
    allDay = (time == null) ? 1 : 0;
  }

  if (allDay === 1) time = null;
  return { event_all_day: allDay, event_time: time };
}

/**
 * Normalize/validate event_with for a write, or throw.
 *
 * event_with scopes which provider's booking availability a timed event
 * blocks: NULL = blocks ALL providers (firm-wide, the historic default);
 * a provider id = blocks ONLY that provider; 0 = blocks NOBODY (a timed
 * event that should not carve any calendar — 0 is the automation user,
 * which can never be a bookable provider, and the availability engine's
 * filters `event_with IS NULL OR event_with IN (providerIds)` /
 * `event_with !== pid` naturally exclude it with no engine change).
 * Consumed by availabilityService's normalizeBusyForProvider — semantics
 * defined there, not here.
 *
 *   - null / '' / undefined → null (firm-wide)
 *   - 0                     → 0 (blocks nobody)
 *   - positive integer      → must be a users.user with does_appts = 1
 *                             (a non-provider id would be a silent no-op
 *                             for every provider — reject loudly instead)
 *   - anything else         → throw
 *
 * @param {object} db
 * @param {*} v
 * @returns {Promise<number|null>}
 */
async function _normalizeEventWith(db, v) {
  if (v === undefined || v === null || v === '') return null;
  const id = Number(v);
  if (!Number.isInteger(id) || id < 0) {
    throw new Error('event_with must be a provider user id, 0 (blocks nobody), or null (blocks everyone)');
  }
  if (id === 0) return 0; // sentinel: blocks NOBODY
  const [[row]] = await db.query(
    'SELECT user FROM users WHERE user = ? AND does_appts = 1 LIMIT 1', [id]
  );
  if (!row) {
    throw new Error(`event_with ${id} is not an appointment provider (users.does_appts = 1)`);
  }
  return id;
}

/**
 * Compose the calendar start/end objects for an event row.
 * Exported for testing.
 *
 *   all-day:  start = { date: 'YYYY-MM-DD' }
 *             end   = { date: 'YYYY-MM-DD' + 1 day }   // GCal end.date is EXCLUSIVE
 *   timed:    start = 'YYYY-MM-DDTHH:MM:SS'            // gcalService applies firmTz()
 *             end   = start + (event_length || 60) minutes, same naive-local form
 *
 * @param {object} event - an events row (post-normalization, or DB row)
 * @returns {{ start: any, end: any }}
 */
function _gcalTimes(event) {
  const dateStr = _dateOnly(event.event_date);
  const isAllDay =
    event.event_all_day === 1 || event.event_all_day === '1' || event.event_all_day === true ||
    (event.event_all_day == null && (event.event_time == null || event.event_time === ''));

  if (isAllDay) {
    const startDt = DateTime.fromISO(dateStr, { zone: firmTz() });
    const endDt   = startDt.plus({ days: 1 });
    return {
      start: { date: startDt.toFormat('yyyy-MM-dd') },
      end:   { date: endDt.toFormat('yyyy-MM-dd') },
    };
  }

  const timeStr = _timeOnly(event.event_time) || '00:00:00';
  const local   = `${dateStr}T${timeStr}`;
  const lenMin  = Number(event.event_length) > 0 ? Number(event.event_length) : 60;
  const startDt = DateTime.fromISO(local, { zone: firmTz() });
  const endStr  = startDt.isValid
    ? startDt.plus({ minutes: lenMin }).toFormat("yyyy-MM-dd'T'HH:mm:ss")
    : local;

  return { start: local, end: endStr };
}

/**
 * Build the calendar event resource (summary/description/location) for an event.
 * Kept in one place so the event text is easy to tune.
 */
function _buildEventResource(event) {
  const summary = event.event_title || 'Event';

  const descLines = [];
  if (event.event_type)  descLines.push(`Type: ${event.event_type}`);
  if (event.event_note)  descLines.push(event.event_note);
  if (event.event_link)  descLines.push(event.event_link);

  return {
    summary,
    ...(descLines.length && { description: descLines.join('\n') }),
    ...(event.event_location && { location: event.event_location }),
  };
}

/**
 * Decide whether an event should sync to the calendar at all.
 * v1: every event goes on the calendar UNLESS event_calendar_id is the
 * literal 'none', or skip_gcal is explicitly set.
 */
function _shouldSyncGcal(event, { skip_gcal = false } = {}) {
  if (skip_gcal) return false;
  if (event.event_calendar_id === 'none') return false;
  return true;
}

/**
 * Create the calendar event for an event row and write event_gcal back.
 * Fire-and-forget — never throws.
 */
async function syncEventToCalendar(db, event, { skip_gcal = false } = {}) {
  if (!_shouldSyncGcal(event, { skip_gcal })) return;
  try {
    const { start, end } = _gcalTimes(event);
    const resource = _buildEventResource(event);

    const created = await gcal.createEvent(db, {
      ...resource,
      start,
      end,
      // event_calendar_id 'none' is handled by _shouldSyncGcal above; any other
      // truthy value is a real override. NULL/empty → undefined → service default.
      ...(event.event_calendar_id && { calendarId: event.event_calendar_id }),
    });

    await db.query(
      'UPDATE events SET event_gcal = ? WHERE event_id = ?',
      [created.id, event.event_id]
    );
  } catch (err) {
    console.error(`[EVENT SERVICE] GCal create (event ${event.event_id}) failed:`, err.message);
    alertGcalFailure(db, 'create', `event_id=${event.event_id}: ${err.message}`);
  }
}

/**
 * Insert a log entry tied to an event row.
 *
 * Mirrors apptService.insertApptLog: delegates to logService.createLogEntry
 * for proper JSON.stringify of log_data and correct population of
 * log_link_type / log_link_id.
 *
 * Link mapping:
 *   event_link_type 'case'        → log link_type 'case',    link_id = event_link_id
 *   event_link_type 'contact'     → log link_type 'contact', link_id = event_link_id
 *   event_link_type 'case_number' → log link_type 'case',    link_id = the DOCKET
 *       (the log enum has NO 'case_number' value, on purpose — this is the
 *        log system's existing court-email convention: log_link_type='case'
 *        with the docket string in log_link_id. The log reader's case-scope
 *        expansion already matches docket strings, so these rows surface on
 *        the case exactly like court emails do.)
 *   unlinked (both NULL)          → log_link_type/id NULL (allowed)
 *
 * @param {object} db
 * @param {object} event       - an events row (must include id/type/date/link cols)
 * @param {number} actingUserId
 * @param {string} action      - 'created' | 'updated' | 'completed' | 'canceled'
 * @param {object} [extra]     - additional key/value pairs merged into log_data
 */
async function insertEventLog(db, event, actingUserId, action, extra = {}) {
  const data = {
    action,
    event_id:    event.event_id,
    event_title: event.event_title || '',
    ...(event.event_type ? { event_type: event.event_type } : {}),
    ...(event.event_date ? { event_date: _dateOnly(event.event_date) } : {}),
    ...extra,
  };

  let linkType = null;
  let linkId   = null;
  if (event.event_link_type && event.event_link_id != null && event.event_link_id !== '') {
    if (event.event_link_type === 'case_number') {
      linkType = 'case';                  // court-email convention (see JSDoc)
      linkId   = event.event_link_id;     // the docket, verbatim
    } else {
      linkType = event.event_link_type;   // 'case' | 'contact'
      linkId   = event.event_link_id;
    }
  }

  await logService.createLogEntry(db, {
    type:      'event',
    link_type: linkType,
    link_id:   linkId,
    by:        actingUserId || 0,
    data,   // createLogEntry handles JSON.stringify internally
  });
}


// ─────────────────────────────────────────────────────────────
// REMINDER TASKS
//
// A reminder is a normal task with task_link_type='event' and
// task_link_id=String(event_id). Created via taskService.createTask (which
// also schedules the 8 AM due-date reminder job when `due` is set). On
// complete/cancel we find active reminder tasks for the event and delete
// each via taskService.deleteTask — chosen over a bare status flip because
// deleteTask ALSO calls cancelDueReminder, which kills the scheduled job.
// ─────────────────────────────────────────────────────────────

/**
 * Spawn a single reminder task for an event. Non-blocking semantics are the
 * caller's responsibility (this awaits, but callers wrap it). Returns the new
 * task_id or null.
 *
 * @param {object} db
 * @param {object} event   - the event row (for default title)
 * @param {object} reminder - { to, date, title? }
 * @param {number} actingUserId - who the task is from (0 = the automations user)
 * @param {number} [actor=null] - the signed-in person, and only that: a staff
 *   route sets it from its own token. `actingUserId` is NOT it — a step config
 *   or an API key's body can name any id there. taskService.createTask reads
 *   it for one thing: a hidden AI user may be the sender of its own task.
 */
async function spawnReminderTask(db, event, reminder, actingUserId = 0, actor = null) {
  if (!reminder || !reminder.to) {
    console.warn(`[EVENT SERVICE] spawnReminderTask: missing reminder.to for event ${event.event_id}`);
    // A reminder WAS asked for (the caller passed one) but names nobody — e.g.
    // a court workflow's {{setting.deadline_tasks_to.id}} with the setting blank
    // or its user deactivated. The event stands (it is the primary record);
    // the missing reminder must not be silent. Fire-and-forget, never throws.
    if (reminder) {
      try {
        require('../lib/alerting').alert(db, {
          source: 'app', kind: 'event_reminder_no_assignee', severity: 'error',
          group_key: 'event_reminder_no_assignee',
          title: 'Deadline reminder not created — no assignee',
          message: `Event ${event.event_id} (${event.event_title || 'untitled'}) was created WITHOUT its reminder task: ` +
                   'the reminder named no user. Check app_setting deadline_tasks_to (Config → Firm → Deadline reminders to).',
          ref_table: 'events', ref_id: event.event_id,
        }).catch(() => {});
      } catch (_) { /* alerting must never break event creation */ }
    }
    return null;
  }
  // tasks.task_title is varchar(100) and createTask now THROWS on overlong
  // titles (it used to truncate silently — sql_mode is not strict).
  //
  // This title is MACHINE-derived from event_title (varchar(200)) — up to 210
  // chars before clamping — and there is no author to see the error: BOTH call
  // sites swallow throws (createEvent:900 `.catch()`, updateEvent:1094
  // try/catch). An overlong title would therefore produce NO reminder task at
  // all, only a console.error. For a bankruptcy deadline that is unacceptable.
  //
  // Clamp where nobody is watching; throw where there IS an author to see it
  // (create_task fails a visible workflow step; POST /api/tasks 500s to a human).
  // Covers BOTH branches: reminder.title is free-text from automation/UI config
  // and is equally unbounded.
  const rawTitle = (reminder.title && String(reminder.title).trim())
    || `Reminder: ${event.event_title}`;
  const title = rawTitle.length > 100 ? rawTitle.slice(0, 99) + '…' : rawTitle;

  // ── PAST-DUE GUARD (Slice 4 Phase B) ────────────────────────────────────
  // A reminder whose due date has already passed is not a reminder — it is an
  // Overdue task the moment it is born. Live proof: task 1047 ("Reminder: Docs
  // due to trustee - 24-46274-mlo …") was created with due 2024-07-22 and has
  // sat Overdue in someone's queue ever since — 722 days at the time of
  // writing. It came from an automation replaying an old event.
  //
  // Throwing is NOT an option: BOTH call sites swallow (createEvent's
  // `.catch()`, updateEvent's try/catch), so a throw would be invisible. The
  // failure mode we are killing is a *silently created* dead task, so the fix
  // is to refuse quietly-but-loudly: warn with the event id + date, return
  // null, create nothing. The event itself is unaffected.
  //
  // Date-only comparison in firmTz() (same convention as sendEventDigest).
  // 'YYYY-MM-DD' strings compare lexicographically == chronologically.
  if (reminder.date != null && reminder.date !== '') {
    let dueStr;
    try {
      dueStr = _normalizeEventDate(reminder.date, 'reminder.date');
    } catch (_) {
      dueStr = _dateOnly(reminder.date) || null;   // best effort; guard, don't throw
    }
    const todayStr = DateTime.now().setZone(firmTz()).toFormat('yyyy-MM-dd');
    if (dueStr && dueStr < todayStr) {
      console.warn(
        `[EVENT SERVICE] spawnReminderTask: REFUSING past-due reminder for event ` +
        `${event.event_id} — due ${dueStr} is before today (${todayStr}, ${firmTz()}). ` +
        `No task created.`
      );
      return null;
    }
  }

  const result = await taskService.createTask(db, {
    from:      actingUserId || 0,   // automation (no acting user) → automations user (0)
    actor,
    to:        reminder.to,
    title,
    desc:      '',
    due:       reminder.date || null,
    link_type: 'event',
    link_id:   String(event.event_id),
  }, { eventReminder: true });   // says so itself: a refused reminder is alerted (taskService alertHiddenAiRefusal)
  return result.task_id;
}

/**
 * Find active (not Completed/Deleted) reminder tasks for an event.
 */
async function _activeReminderTaskIds(db, eventId) {
  const [rows] = await db.query(
    `SELECT task_id FROM tasks
      WHERE task_link_type = 'event' AND task_link_id = ?
        AND task_status NOT IN ('Completed', 'Deleted')`,
    [String(eventId)]
  );
  return rows.map(r => r.task_id);
}

/**
 * Cancel (soft-delete) all active reminder tasks for an event. Each
 * deleteTask call also cancels that task's scheduled due-reminder job.
 * Non-blocking — failures are logged, never thrown.
 */
async function cancelReminderTasks(db, eventId, actingUserId = 0) {
  try {
    const ids = await _activeReminderTaskIds(db, eventId);
    for (const id of ids) {
      await taskService.deleteTask(db, id, actingUserId)
        .catch(err => console.error(`[EVENT SERVICE] Cancel reminder task ${id} failed:`, err.message));
    }
  } catch (err) {
    console.error(`[EVENT SERVICE] cancelReminderTasks (event ${eventId}) failed:`, err.message);
  }
}


// ─────────────────────────────────────────────────────────────
// getEvent
// ─────────────────────────────────────────────────────────────

/**
 * Fetch a single event with its resolved link label.
 *
 * 'case_number' rows additionally carry `resolved_case_id` — the case the
 * docket resolves to right now (query-side, self-healing), or NULL when no
 * case matches yet. Their link_label is the docket string verbatim.
 *
 * @param {object} db
 * @param {number} eventId
 * @returns {Promise<object|null>} the event row plus link_label / link_id /
 *          link_type / resolved_case_id fields, or null if not found.
 */
async function getEvent(db, eventId) {
  const [[row]] = await db.query(
    `SELECT
       e.*,
       co.contact_name,
       ca.case_id AS joined_case_id,
       COALESCE(ca.case_number_full, ca.case_number) AS case_number_display,
       ${RESOLVED_CASE_SUBQUERY}
     FROM events e
     LEFT JOIN contacts co ON (e.event_link_type = 'contact' AND e.event_link_id = co.contact_id)
     LEFT JOIN cases    ca ON (e.event_link_type = 'case'    AND e.event_link_id = ca.case_id)
     WHERE e.event_id = ?`,
    [eventId]
  );
  if (!row) return null;

  let link_label = null;
  if (row.event_link_type === 'contact') {
    link_label = row.contact_name || (row.event_link_id != null ? `Contact #${row.event_link_id}` : null);
  } else if (row.event_link_type === 'case') {
    link_label = row.case_number_display || row.event_link_id || null;
  } else if (row.event_link_type === 'case_number') {
    link_label = row.event_link_id || null;   // the docket, verbatim (opaque)
  }

  return {
    ...row,
    link_type:  row.event_link_type,
    link_id:    row.event_link_id,
    link_label,
  };
}


// ─────────────────────────────────────────────────────────────
// listEvents
// ─────────────────────────────────────────────────────────────

/**
 * List events with filters.
 *
 * Case-scope expansion (self-healing docket linking): when called with
 * link_type='case' AND link_id, the result ALSO includes 'case_number'
 * events whose docket equals that case's case_number or case_number_full —
 * so case's Events tab shows docket-linked events with zero frontend
 * change. Direct filtering with link_type='case_number' & link_id=<docket>
 * is plain equality. No expansion for link_type='contact'.
 *
 * 'case_number' rows carry `resolved_case_id` (see getEvent) and
 * link_label = the docket string verbatim.
 *
 * @param {object} db
 * @param {object} opts
 *   link_type {string?}  'case' | 'contact' | 'case_number'
 *   link_id   {string?}
 *   status    {string?}  default 'Scheduled'; 'all' => no status filter
 *   type      {string?}  event_type
 *   from      {string?}  event_date >= (YYYY-MM-DD)
 *   to        {string?}  event_date <= (YYYY-MM-DD)
 *   q         {string?}  LIKE on event_title
 *   sort      {string?}  'asc' (oldest date first, default) | 'desc' (newest
 *                        first) | 'upcoming' (the agenda: today and later
 *                        soonest first, then the past newest first; "today"
 *                        is the firm-local day)
 *   sort_by   {string?}  'date' (default) | 'type' | 'title' | 'status' — a
 *                        column sort in `sort`'s direction (blanks last, then
 *                        by date); ignored for 'upcoming'
 *   limit     {number?}  default 100
 *   offset    {number?}  default 0
 *   includeSuperseded {boolean?} default false — see below
 * @returns {Promise<{ data: object[], total: number }>}
 *
 * SUPERSEDED ROWS (U6a, amended by U6c). A row whose superseded_by_event_id
 * is set is dead whatever its status says. Since U6c a RESCHEDULED
 * predecessor also carries event_status='Rescheduled', so the default
 * status:'Scheduled' filter already hides it and the predicate below is
 * belt-and-braces for that case. It still does real work on a hand-edited row
 * (pointer set, status left Scheduled) — which is the phantom live twin this
 * list must never show.
 *
 * It does NOT hide superseded rows whose status is already terminal (the 31
 * E0a dedup tombstones are Canceled + 'duplicate'): case.html and
 * contact.html call this with status:'all', and those rows were visible under
 * "All" / "Canceled" before this slice. Hiding them would have been an
 * observable change to pre-U6a behaviour, which the U6a acceptance bar
 * forbade (Fred, 2026-09-01: option B). caseEventService — the §3.1 read layer — hides
 * ALL superseded rows; that stricter contract is U9's to converge on when it
 * owns the tab. `includeSuperseded: true` disables the predicate entirely.
 */
async function listEvents(db, {
  link_type = null,
  link_id   = null,
  status    = 'Scheduled',
  type      = null,
  from      = null,
  to        = null,
  q         = '',
  sort      = 'asc',
  sort_by   = 'date',
  limit     = 100,
  offset    = 0,
  includeSuperseded = false,
} = {}) {
  const where  = [];
  const params = [];

  // Written as NOT(dead AND live-looking) rather than the equivalent
  // (pointer IS NULL OR status <> 'Scheduled') on purpose: tests pin that a
  // positive-link query contains no "IS NULL", and this phrasing also says
  // what it means — hide the rows that would LOOK live and are not.
  if (!includeSuperseded) {
    where.push(`NOT (e.superseded_by_event_id IS NOT NULL AND e.event_status = 'Scheduled')`);
  }

  if (link_type === 'case' && link_id != null && link_id !== '') {
    // Case-scope expansion: include docket-linked ('case_number') events whose
    // docket equals this case's case_number / case_number_full. Equality only —
    // dockets are opaque. Skip the OR entirely when the case has no docket.
    const [[caseRow]] = await db.query(
      'SELECT case_number, case_number_full FROM cases WHERE case_id = ?',
      [String(link_id)]
    );
    const dockets = [];
    if (caseRow) {
      for (const v of [caseRow.case_number, caseRow.case_number_full]) {
        const s = v != null ? String(v).trim() : '';
        if (s && !dockets.includes(s)) dockets.push(s);
      }
    }
    if (dockets.length) {
      where.push(
        `( (e.event_link_type = 'case' AND e.event_link_id = ?)
           OR (e.event_link_type = 'case_number' AND e.event_link_id IN (${dockets.map(() => '?').join(',')})) )`
      );
      params.push(String(link_id), ...dockets);
    } else {
      where.push("e.event_link_type = 'case' AND e.event_link_id = ?");
      params.push(String(link_id));
    }
  } else if (link_type && link_id != null && link_id !== '') {
    // 'contact' and 'case_number' (direct docket filter): plain equality.
    where.push('e.event_link_type = ? AND e.event_link_id = ?');
    params.push(link_type, String(link_id));
  } else if (link_type === 'none') {
    // UNLINKED: attached to nothing. Not a broken row — the columns are
    // nullable, _normalizeLink returns { type:null, id:null } for an absent
    // link (it throws only on a HALF link), and eventform/calendar both render
    // these. A firm-wide event — office closed, a CLE seminar — is this shape.
    // 'none' rather than a bare null because null already means "no link
    // filter at all"; the two are different questions and the caller must be
    // able to ask the second one.
    where.push(`(e.event_link_type IS NULL
                 OR e.event_link_id IS NULL
                 OR TRIM(e.event_link_id) = '')`);
  } else if (link_type) {
    where.push('e.event_link_type = ?');
    params.push(link_type);
  }

  if (status && status !== 'all' && status !== 'All') {
    where.push('e.event_status = ?');
    params.push(status);
  }

  if (type) { where.push('e.event_type = ?'); params.push(type); }
  if (from) { where.push('e.event_date >= ?'); params.push(String(from).slice(0, 10)); }
  if (to)   { where.push('e.event_date <= ?'); params.push(String(to).slice(0, 10)); }
  if (q)    { where.push('e.event_title LIKE ?'); params.push(`%${escapeLike(q)}%`); }

  const whereSQL = where.length ? `WHERE ${where.join(' AND ')}` : '';

  // Whitelisted sort (no interpolation of user input). 'asc' = oldest date
  // first (default, preserves prior behavior); 'desc' = newest first. Within a
  // day, untimed (all-day) rows lead in either direction's own sense. Every
  // order ends on event_id, so a page boundary never repeats or skips a row.
  const sortKey = String(sort).toLowerCase();
  const BY_DATE_ASC  = 'e.event_date ASC, e.event_time IS NULL DESC, e.event_time ASC, e.event_id ASC';
  const BY_DATE_DESC = 'e.event_date DESC, e.event_time IS NULL ASC, e.event_time DESC, e.event_id DESC';
  const EVENT_SORTS = { type: 'e.event_type', title: 'e.event_title', status: 'e.event_status' };
  const orderParams = [];
  let orderSQL;
  if (sortKey === 'upcoming') {
    const today = DateTime.now().setZone(firmTz()).toISODate();
    orderSQL = `ORDER BY e.event_date < ?,
      CASE WHEN e.event_date >= ? THEN e.event_date END ASC,
      CASE WHEN e.event_date >= ? THEN e.event_time IS NULL END DESC,
      CASE WHEN e.event_date >= ? THEN e.event_time END ASC,
      ${BY_DATE_DESC}`;
    orderParams.push(today, today, today, today);
  } else if (EVENT_SORTS[sort_by]) {
    const col = EVENT_SORTS[sort_by];
    orderSQL = `ORDER BY ${col} IS NULL OR ${col} = '', ${col} ${sortKey === 'desc' ? 'DESC' : 'ASC'}, ${BY_DATE_ASC}`;
  } else {
    orderSQL = `ORDER BY ${sortKey === 'desc' ? BY_DATE_DESC : BY_DATE_ASC}`;
  }

  const [[{ total }]] = await db.query(
    `SELECT COUNT(*) AS total FROM events e ${whereSQL}`,
    params
  );

  const [rows] = await db.query(
    `SELECT
       e.*,
       co.contact_name,
       COALESCE(ca.case_number_full, ca.case_number) AS case_number_display,
       ${RESOLVED_CASE_SUBQUERY}
     FROM events e
     LEFT JOIN contacts co ON (e.event_link_type = 'contact' AND e.event_link_id = co.contact_id)
     LEFT JOIN cases    ca ON (e.event_link_type = 'case'    AND e.event_link_id = ca.case_id)
     ${whereSQL}
     ${orderSQL}
     LIMIT ? OFFSET ?`,
    [...params, ...orderParams, Number(limit), Number(offset)]
  );

  const data = rows.map(r => {
    let link_label = null;
    if (r.event_link_type === 'contact') {
      link_label = r.contact_name || (r.event_link_id != null ? `Contact #${r.event_link_id}` : null);
    } else if (r.event_link_type === 'case') {
      link_label = r.case_number_display || r.event_link_id || null;
    } else if (r.event_link_type === 'case_number') {
      link_label = r.event_link_id || null;   // the docket, verbatim (opaque)
    }
    return { ...r, link_type: r.event_link_type, link_id: r.event_link_id, link_label };
  });

  return { data, total };
}


// ─────────────────────────────────────────────────────────────
// findDuplicateEvent  (Slice 4 Phase B — THE shared natural-key guard)
//
// Until this shipped, the ONLY event dedupe in the system lived inside
// courtExecutor.doCreateEvent. eventService.createEvent (and therefore the
// create_event internal function, and therefore every workflow) inserted
// blind. Phase A diagnosis: 25 duplicate Scheduled events across three
// creators, plus THREE 3-way cross-pipeline clusters that no per-pipeline
// guard could ever have seen.
//
// WHY THE OLD KEY MISSED THE CROSS-PIPELINE CASE
// The three creators disagree on BOTH halves of the old key:
//
//   creator            link_type/link_id             confirmation-hearing type
//   external autom.    'case' / SUTCdsPn (case_id)   'Confirmation Hearing'
//   wf24               'case_number' / 26-46639      'confirmation_hearing'   ← underscore
//   courtExecutor      'case_number' / 26-46639      'Confirmation Hearing'
//
//   SELECT ('Confirmation Hearing' <=> 'confirmation_hearing')  →  0
//
// So the key must normalize case identity ACROSS link forms and must not
// require raw event_type equality.
//
// THE KEY — fires if ANY of three rules hits:
//   1. NATURAL KEY  (link_type, link_id, event_type<=>, event_date, event_title)
//      Exact. The original courtExecutor guard, ported verbatim and generalized
//      off the hard-coded 'case_number'. Reported as rule 'natural_key'.
//   2. SLOT + NORMALIZED TYPE
//      Same case identity, same event_date, NULL-safe-same event_time, and
//      event_type equal after lowercase + [^a-z0-9]+→' ' + trim.
//      ('confirmation_hearing' ≡ 'Confirmation Hearing'.) Rule 'slot_type'.
//   3. SLOT + LOOSE TITLE
//      Same case identity + same slot + titlesSimilarLoose with the case's
//      IDENTITY TOKENS stripped. Catches a re-notice the model re-typed as well
//      as re-titled. Rule 'slot_title'.
//
// Rules 2 and 3 are BOTH slot-gated (event_date = ? AND event_time <=> ?). That
// gate is what keeps them safe. Verified against the live false positives that
// must NOT collapse:
//   - 26-44274 @ 2026-09-02 14:00 : 'Confirmation Hearing' + 'Show Cause'
//     → normalized types differ; cores {} vs {order,show,cause,…} → one-empty
//       → rejected by BOTH rules. Correct: an OSC set at the hearing's slot.
//   - 26-46899 @ 2026-09-01 (all-day) : 'Confirmation Certificate Deadline'
//     + 'Filing Fee Installment Deadline' → types differ; cores
//     {certificate,deadline} vs {final,installment,payment,due}, inter 0
//     → rejected. Correct: two different deadlines on one day.
//
// CASE IDENTITY. 'case' rows carry a case_id; 'case_number' rows carry a
// docket. Both resolve to one case_id (cases.case_id | case_number |
// case_number_full — the same expansion listEvents already does for the case
// Events tab). A candidate whose link does NOT resolve to a case (a 'contact'
// link, or a docket with no case yet) falls back to RAW link equality for
// rules 2-3 — still correct, just narrower. An UNLINKED candidate gets rule 1
// only: with no entity, "same slot" is not a meaningful claim.
//
// SUPERSEDED ROWS (U6a). Both candidate queries carry
// `superseded_by_event_id IS NULL`: a rescheduled predecessor keeps
// event_status='Rescheduled' since U6c (the pointer AND the status), and it
// must never be "the existing match" — deduping a re-notice onto a dead row
// would report success and schedule nothing. Adds no query; excludes no live
// row today (0 Scheduled rows carry a pointer, verified 2026-09-01).
//
// NO UNIQUE INDEX. Cancellation is soft (event_status='Canceled'), so a DB
// UNIQUE key would block legitimately re-creating a previously-cancelled
// event; and the key needs cross-link-form normalization a plain index cannot
// express. The guard lives in code. The table is ~110 rows; the two SELECTs
// below are free.
// ─────────────────────────────────────────────────────────────

/** event_type → comparable form: lowercase, non-alnum → single space, trimmed. */
function _normType(t) {
  if (t == null) return null;
  const s = String(t).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  return s === '' ? null : s;
}

/**
 * Resolve an (event_link_type, event_link_id) pair to a case row.
 * Mirrors RESOLVED_CASE_SUBQUERY / courtResolve's shape (match either docket
 * column; LIMIT 1 because case_number is not unique-constrained).
 * @returns {Promise<{case_id, case_number, case_number_full}|null>}
 */
async function _resolveLinkedCase(db, linkType, linkId) {
  if (!linkId) return null;
  if (linkType === 'case') {
    const [[row]] = await db.query(
      'SELECT case_id, case_number, case_number_full FROM cases WHERE case_id = ? LIMIT 1',
      [String(linkId)]
    );
    return row || null;
  }
  if (linkType === 'case_number') {
    const [[row]] = await db.query(
      `SELECT case_id, case_number, case_number_full FROM cases
        WHERE case_number = ? OR case_number_full = ? LIMIT 1`,
      [String(linkId), String(linkId)]
    );
    return row || null;
  }
  return null;   // 'contact' (or unlinked) — no case identity
}

/**
 * Identity tokens for a resolved case: docket (both forms) + PRIMARY client
 * name. Primary is selected exactly as courtResolve/caseService do
 * (Primary-first ordering, first row wins).
 */
async function _caseIdentityTokens(db, caseRow) {
  if (!caseRow) return new Set();
  const [contacts] = await db.query(
    `SELECT co.contact_name
       FROM case_relate cr
       JOIN contacts co ON co.contact_id = cr.case_relate_client_id
      WHERE cr.case_relate_case_id = ?
      ORDER BY FIELD(cr.case_relate_type, 'Primary','Secondary','Other','Bystander'),
               co.contact_name
      LIMIT 1`,
    [caseRow.case_id]
  );
  return buildIdentityTokens([
    caseRow.case_number,
    caseRow.case_number_full,
    contacts.length ? contacts[0].contact_name : null,
  ]);
}

/**
 * Find an existing Scheduled event that is the same real-world obligation as
 * `candidate`. Read-only. Returns the events row (plus a `_dedupe_rule` tag)
 * or null.
 *
 * The caller is expected to pass ALREADY-NORMALIZED values (createEvent does):
 * event_date 'YYYY-MM-DD', event_time 'HH:MM:SS'|null, event_title trimmed.
 * Passing raw input still works for the SQL comparisons MySQL can coerce, but
 * '7/24/2026' will not equal '2026-07-24' — normalize first.
 *
 * @param {object} db
 * @param {object} candidate
 * @param {string|null} candidate.event_link_type   'case' | 'contact' | 'case_number' | null
 * @param {string|null} candidate.event_link_id
 * @param {string|null} candidate.event_type
 * @param {string}      candidate.event_title
 * @param {string}      candidate.event_date        'YYYY-MM-DD' (required)
 * @param {string|null} candidate.event_time        'HH:MM:SS' | null (NULL = all-day)
 * @param {number|null} [candidate.exclude_event_id]  ignore this row (update-side callers)
 * @param {Set<string>} [candidate.identity_tokens]   precomputed (skips the case/contact lookups)
 * @returns {Promise<object|null>} events row with `_dedupe_rule`:
 *          'natural_key' | 'slot_type' | 'slot_title'
 */
async function findDuplicateEvent(db, {
  event_link_type  = null,
  event_link_id    = null,
  event_type       = null,
  event_title      = null,
  event_date       = null,
  event_time       = null,
  exclude_event_id = null,
  identity_tokens  = null,
} = {}) {
  const date = _dateOnly(event_date);
  if (!date) return null;                       // no date → nothing to key on
  const time  = _timeOnly(event_time);          // null for all-day
  const title = event_title == null ? '' : String(event_title).trim();
  const excl  = exclude_event_id != null ? Number(exclude_event_id) : null;

  const exclSQL    = excl != null ? ' AND e.event_id <> ?' : '';
  const exclParams = excl != null ? [excl] : [];

  // ── RULE 1 — exact natural key. Applies to EVERY candidate, linked or not.
  const [natural] = await db.query(
    `SELECT e.* FROM events e
      WHERE e.event_link_type <=> ? AND e.event_link_id <=> ?
        AND e.event_type <=> ? AND e.event_date = ? AND e.event_title = ?
        AND e.event_status = 'Scheduled' AND e.superseded_by_event_id IS NULL${exclSQL}
      ORDER BY e.event_id ASC
      LIMIT 1`,
    [event_link_type, event_link_id, event_type, date, title, ...exclParams]
  );
  if (natural.length) return { ...natural[0], _dedupe_rule: 'natural_key' };

  // Rules 2-3 need an entity. An unlinked event has no slot to share.
  if (!event_link_type || event_link_id == null || event_link_id === '') return null;

  // ── Case identity: fold 'case'/case_id and 'case_number'/docket into one.
  const caseRow = await _resolveLinkedCase(db, event_link_type, event_link_id);

  let linkSQL, linkParams;
  if (caseRow) {
    // Same expansion listEvents uses for the case Events tab: the case row PLUS
    // any docket-linked row whose docket is either of this case's docket forms.
    const dockets = [];
    for (const v of [caseRow.case_number, caseRow.case_number_full]) {
      const s = v != null ? String(v).trim() : '';
      if (s && !dockets.includes(s)) dockets.push(s);
    }
    if (dockets.length) {
      linkSQL = `( (e.event_link_type = 'case' AND e.event_link_id = ?)
                   OR (e.event_link_type = 'case_number'
                       AND e.event_link_id IN (${dockets.map(() => '?').join(',')})) )`;
      linkParams = [caseRow.case_id, ...dockets];
    } else {
      linkSQL    = `(e.event_link_type = 'case' AND e.event_link_id = ?)`;
      linkParams = [caseRow.case_id];
    }
  } else {
    // Unresolved link ('contact', or a docket with no case yet) → raw equality.
    linkSQL    = '(e.event_link_type = ? AND e.event_link_id = ?)';
    linkParams = [event_link_type, String(event_link_id)];
  }

  // ── The SLOT SET: every Scheduled event on this entity at this exact
  // date+time (event_time <=> ? is NULL-safe, so all-day matches all-day only).
  // Small by construction — at most a handful of rows.
  const [slot] = await db.query(
    `SELECT e.* FROM events e
      WHERE ${linkSQL}
        AND e.event_date = ? AND e.event_time <=> ?
        AND e.event_status = 'Scheduled' AND e.superseded_by_event_id IS NULL${exclSQL}
      ORDER BY e.event_id ASC`,
    [...linkParams, date, time, ...exclParams]
  );
  if (!slot.length) return null;

  // ── RULE 2 — normalized type.
  const wantType = _normType(event_type);
  if (wantType != null) {
    const hit = slot.find((r) => _normType(r.event_type) === wantType);
    if (hit) return { ...hit, _dedupe_rule: 'slot_type' };
  }

  // ── RULE 3 — loose title, with the case's identity tokens stripped.
  const tokens = identity_tokens instanceof Set
    ? identity_tokens
    : await _caseIdentityTokens(db, caseRow);
  const titleHit = slot.find((r) => titlesSimilarLoose(r.event_title, title, tokens));
  if (titleHit) return { ...titleHit, _dedupe_rule: 'slot_title' };

  return null;
}


// ─────────────────────────────────────────────────────────────
// TYPE KEY + KIND  (Unified Events U2 — v0.5 §3.3, §3.3.2)
//
// Every event write carries (type_key, kind) alongside the free-text
// event_type. WHAT IS WRITTEN TO event_type DOES NOT CHANGE in this slice —
// court labels like 'confirmation_hearing' keep landing verbatim, with
// type_key='confirmation_hearing' beside them. Label canonicalization is U5;
// the dedupe guard (_normType) is untouched.
//
//   given type_key exists in the registry → that row's (key, kind)
//   else event_type resolves (label / alias / key, ci) → that row's (key, kind)
//   else non-blank event_type   → type_key NULL, kind 'other'   (an unknown
//                                 TYPE is still an event of SOME kind, and
//                                 'other' is the honest one; NULL type_key
//                                 keeps the row findable by the U2 VERIFY /
//                                 later audits)
//   else blank event_type       → both NULL
// ─────────────────────────────────────────────────────────────

/**
 * @param {object} db
 * @param {string|null} givenKey   caller-supplied type_key (optional)
 * @param {string|null} label      event_type free text
 * @returns {Promise<{ type_key: string|null, kind: string|null }>}
 */
async function _eventTypeKeys(db, givenKey, label) {
  const r = await calendarTypeService.resolveForCreate(db, givenKey, label);
  if (r.type_key) return { type_key: r.type_key, kind: r.kind };
  const blank = label == null || String(label).trim() === '';
  return { type_key: null, kind: blank ? null : 'other' };
}

// ─────────────────────────────────────────────────────────────
// createEvent
// ─────────────────────────────────────────────────────────────

/**
 * Create a new event.
 *
 * Core write (synchronous):
 *   - INSERT into events
 *   - Log entry (log_type='event', action 'created')
 *
 * Post-commit (non-blocking):
 *   - GCal create → write event_gcal back
 *   - If opts.reminder present → spawn ONE reminder task
 *
 * DEDUPE (Slice 4 Phase B). `dedupe` defaults FALSE so manual/UI creates are
 * unchanged — a human who asks for a second same-slot event gets one. Every
 * AUTOMATION path opts IN (the create_event internal function defaults it to
 * true), because automation is where the duplicates came from: one court NEF
 * re-docketed by the clerk, or a GAS test replay, would otherwise fan out a
 * second full set of deadline events with nothing to stop it.
 *
 * On a dedupe hit NOTHING happens: no INSERT, no log row, no GCal sync, no
 * reminder task. The existing event is returned with deduped:true.
 *
 * @param {object} db
 * @param {object} opts
 * @param {boolean} [opts.dedupe=false]  consult findDuplicateEvent first
 * @returns {{ event_id, event, deduped }}
 */
async function createEvent(db, {
  event_type        = null,
  type_key          = null,   // U2: optional; must exist in the registry to be honoured
  event_link_type   = null,
  event_link_id     = null,
  event_title,
  event_date,
  event_time        = null,
  event_all_day,
  event_length      = null,
  event_location    = null,
  event_link        = null,
  event_note        = null,
  event_calendar_id = null,
  event_with        = null,
  acting_user_id,
  reminder          = null,
  // the signed-in person, set ONLY by a staff route from its token, after any
  // spread of a body (spawnReminderTask's `actor`); everyone else passes none
  reminder_actor    = null,
  skip_gcal         = false,
  dedupe            = false,
  // U4 — optional caller provenance for the calendar.scheduled envelope
  // (envelope.source + extra.created_by_source). No caller passes one today:
  // courtExecutor, routes/api.events.js and lib/internal_functions/events.js
  // all predate it, and wiring them is U5/U6's (routes are off-limits here).
  // Accepted now so the envelope field is real rather than structurally null,
  // and so filling it later does not reopen a hold-list file.
  source            = null,
} = {}) {
  if (!event_title || !String(event_title).trim()) throw new Error('createEvent requires event_title');
  if (!event_date) throw new Error('createEvent requires event_date');

  // Normalize/validate the link pair (enum-safe: 'case'|'contact'|'case_number';
  // id trimmed, required when a type is given; opaque otherwise). Throws on
  // garbage so a bad link_type fails the request loudly instead of being
  // stored as '' under the non-strict sql_mode.
  const normLink = _normalizeLink(event_link_type, event_link_id);
  event_link_type = normLink.type;
  event_link_id   = normLink.id;

  // Normalize/validate date & time (ISO, M/D/YYYY, h:mm AM/PM, or a combined
  // "date time" in event_date). Throws on garbage so bad input fails loudly
  // instead of storing 0000-00-00 / a silently 12h-shifted time.
  ({ event_date, event_time } = _normalizeEventDateTime({ event_date, event_time }));
  if (reminder && reminder.date) {
    reminder = { ...reminder, date: _normalizeEventDate(reminder.date, 'reminder.date') };
  }

  // Normalize all-day/time consistency
  const { event_all_day: allDay, event_time: time } =
    _normalizeAllDay({ event_all_day, event_time });

  // event_length applies to timed events only
  // No usable length (absent, '', 0, not a number) is NULL: readers already
  // took 0 as "no length", and a workflow placeholder that resolved to ''
  // used to bind NaN.
  let lengthVal = allDay !== 1 && Number(event_length) > 0 ? Number(event_length) : null;

  // event_with: null = blocks all providers' availability (firm-wide);
  // an id = blocks only that provider. Validated against does_appts users.
  const withVal = await _normalizeEventWith(db, event_with);

  const createdBy = (acting_user_id != null && acting_user_id !== '' && Number(acting_user_id) !== 0)
    ? Number(acting_user_id)
    : null;

  // ── DEDUPE GUARD (opt-in; automation opts in) ────────────────────────────
  // Placed AFTER all validation/normalization so the comparison sees the same
  // canonical values the INSERT would write ('7/24/2026' must dedupe against a
  // stored '2026-07-24'), and BEFORE the INSERT so a hit produces NO write and
  // NO side effect at all.
  if (dedupe) {
    const existing = await findDuplicateEvent(db, {
      event_link_type,
      event_link_id,
      event_type,
      event_title: String(event_title).trim(),
      event_date:  _dateOnly(event_date),
      event_time:  time,
    });
    if (existing) {
      console.log(
        `[EVENT SERVICE] createEvent DEDUPED → existing event ${existing.event_id} ` +
        `(rule=${existing._dedupe_rule}) for "${String(event_title).trim()}" ` +
        `${event_link_type || 'internal'}:${event_link_id || '-'} ${_dateOnly(event_date)}${time ? ' ' + time : ''}`
      );
      // Re-read through getEvent so the returned shape matches the normal
      // create path (link_label / resolved_case_id present). Pure read.
      const event = (await getEvent(db, existing.event_id)) || existing;
      return { event_id: existing.event_id, event, deduped: true };
    }
  }

  // U2 — (type_key, kind) from the registry. Resolved on the pool `db` before
  // the INSERT; this service holds no transaction, and the registry read is
  // cached (60s) and fail-soft. Appended as the LAST two bound columns so the
  // positional bind order 0..13 that tests and callers rely on is unchanged.
  const { type_key: typeKeyVal, kind: kindVal } = await _eventTypeKeys(db, type_key, event_type);

  // A timed event created with no length takes its type's default_length
  // (calendar_item_types). Stored on the row, so the two readers that would
  // otherwise assume 60 minutes agree with the type: the Google Calendar copy
  // (_gcalTimes) and availabilityService's busy interval. Both matter: a
  // provider's own calendar is usually one of their free/busy calendars, so
  // the Google copy blocks booking slots as well. A caller's own length wins;
  // a type with no default, or an unknown type, leaves NULL (60 to readers).
  if (allDay !== 1 && lengthVal == null && typeKeyVal) {
    const typeRow = await calendarTypeService.getType(db, typeKeyVal);
    if (typeRow && Number(typeRow.default_length) > 0) lengthVal = Number(typeRow.default_length);
  }

  const [result] = await db.query(
    `INSERT INTO events
       (event_type, event_link_type, event_link_id, event_title, event_date,
        event_time, event_all_day, event_length, event_location, event_link,
        event_note, event_status, event_calendar_id, event_with, event_create_date, event_created_by,
        kind, type_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Scheduled', ?, ?, NOW(), ?, ?, ?)`,
    [
      event_type,
      event_link_type,
      event_link_id,   // normalized above: trimmed string or null
      String(event_title).trim(),
      _dateOnly(event_date),
      time,
      allDay,
      lengthVal,
      event_location,
      event_link,
      event_note,
      event_calendar_id,
      withVal,
      createdBy,
      kindVal,         // U2 (bind 14)
      typeKeyVal,      // U2 (bind 15)
    ]
  );
  const eventId = result.insertId;

  // Build a lightweight row for logging / gcal (avoids an extra round-trip
  // before the post-commit work).
  const eventRow = {
    event_id:          eventId,
    event_type,
    kind:              kindVal,       // U2
    type_key:          typeKeyVal,    // U2
    event_link_type,
    event_link_id,     // normalized above: trimmed string or null
    event_title:       String(event_title).trim(),
    event_date:        _dateOnly(event_date),
    event_time:        time,
    event_all_day:     allDay,
    event_length:      lengthVal,
    event_location,
    event_link,
    event_note,
    event_calendar_id,
    event_with:        withVal,
  };

  // Log entry
  const logExtras = {};
  if (event_note) logExtras.note = event_note;
  await insertEventLog(db, eventRow, createdBy, 'created', logExtras);

  // ---- Post-commit non-blocking side effects ----

  // a) GCal create
  syncEventToCalendar(db, eventRow, { skip_gcal })
    .catch(err => console.error('[EVENT SERVICE] syncEventToCalendar wrapper failed:', err.message));

  // b) Reminder task
  if (reminder) {
    spawnReminderTask(db, eventRow, reminder, createdBy || 0, reminder_actor)
      .then(taskId => {
        if (taskId) console.log(`[EVENT SERVICE] Event ${eventId} reminder task #${taskId} created`);
      })
      .catch(err => console.error('[EVENT SERVICE] spawnReminderTask failed:', err.message));
  }

  const event = await getEvent(db, eventId);

  // U4 — calendar.scheduled (v0.5 §3.5). Post-commit: this service holds no
  // transaction, so the row is committed and domainEvents' queue INSERT can
  // never race an invisible parent. NOT reached on the dedupe early-return
  // above — no row was written, so nothing was scheduled.
  //
  // Emitted off the getEvent re-read the return value already needed, so the
  // envelope gets resolved_case_id / link_type / link_id for free.
  if (event) {
    domainEvents.emit(db, 'calendar.scheduled', _calendarEnvelope(event, {
      source,
      actingUserId: createdBy || 0,
      extra: { deduped: false, created_by_source: source },
    }));
  }

  // U6a — singleton supersession (v0.5 §3.4.2). Always on: its rollout flag
  // (unified_singleton_enabled) retired at its final value '1' in the
  // settings arc (2026-10). Runs AFTER the calendar.scheduled emit so a rule
  // sees "new row exists" before "old row superseded" — the successor is
  // real before the chain points at it. Never throws: the row is already
  // committed.
  if (event) {
    try {
      await _applySingleton(db, event, { actingUserId: createdBy || 0, source });
    } catch (err) {
      console.error(`[EVENT SERVICE] singleton policy for event ${eventId} failed:`, err.message);
    }
  }

  return { event_id: eventId, event, deduped: false };
}


// ─────────────────────────────────────────────────────────────
// updateEvent
// ─────────────────────────────────────────────────────────────

// IDENTITY IS CREATION-TIME (Slice 4 Phase B).
//
// event_link_type and event_link_id were in this allowlist, and
// PATCH /api/events/:id forwards the raw request body — so
// `PATCH /api/events/93 {"event_link_type":"case","event_link_id":"T19Z4P7z"}`
// silently relinked an event to a different entity. Nothing had ever used it
// (Phase A: 12 event 'updated' log rows, zero touching either column), but a
// relink invalidates the natural key findDuplicateEvent is built on — the
// duplicate it prevented on Monday becomes reachable again on Tuesday.
//
// An event's entity is decided when it is created. To move one: cancel it and
// create it on the right entity. Both columns are now REJECTED here with the
// standard "blocked fields: …" 400.
//
// U2: `type_key` is allowed (callers may set it directly; it is validated
// against the registry and rejected with status 400 when unknown). `kind` is
// NOT in the list — it is DERIVED from type_key / event_type inside
// updateEvent and never accepted raw, so it can never disagree with the key.
//
// U6a: `event_resolution` is allowed (v0.5 §3.7). It is validated against the
// row's kind AND the status the row will have AFTER this patch: a resolution
// on a Scheduled row is a 400, and `null` is accepted only when the
// post-update status is Scheduled. A patch that moves event_status to
// Completed/Canceled WITHOUT a resolution gets the §3.7 default written in
// the same UPDATE (deadline → met, else held; cancel → cancelled), and a
// patch that moves it back to Scheduled clears the column — a reopened
// event has not resolved. Both are decided here so the U4 transition block
// below emits off a row that already carries the value.
const UPDATE_ALLOWED = new Set([
  'event_type', 'type_key', 'event_title',
  'event_date', 'event_time', 'event_all_day', 'event_length',
  'event_location', 'event_link', 'event_note', 'event_status',
  'event_resolution',
  'event_calendar_id', 'event_with',
]);

// Fields whose change requires a calendar re-sync (delete + recreate).
const GCAL_AFFECTING = new Set([
  'event_title', 'event_date', 'event_time', 'event_all_day',
  'event_length', 'event_location', 'event_link', 'event_calendar_id',
]);

/**
 * Update one or more fields on an event, and/or swap its reminder task.
 *
 * Whitelisted columns only (others rejected with "blocked fields: ..."). The
 * all_day/time consistency rule is re-applied. If any gcal-affecting field
 * changed (and the event should have a calendar entry) the calendar event is
 * delete-then-recreated, mirroring the appt reschedule pattern.
 *
 * Reminder handling (option 2 — explicit, no delta-inference):
 *   - opts.reminder OMITTED (undefined)       → reminders untouched.
 *   - opts.reminder = { to, date, title? }    → cancel existing active reminder
 *                                               task(s) for this event, spawn
 *                                               the new one.
 *   - opts.reminder = null                    → cancel existing active reminder
 *                                               task(s), spawn none (remove).
 * A reminder-only update (no `fields`) is allowed.
 *
 * Type key handling (Unified Events U2 — v0.5 §3.3):
 *   - `type_key` given, non-blank  → must exist in the registry, else an
 *                                    Error with status 400 ("unknown type_key");
 *                                    `kind` is written from that row.
 *   - `event_type` given, no key   → (type_key, kind) re-resolved from the
 *                                    new label; NULL / 'other' when unmapped
 *                                    (same rule as createEvent).
 *   - `type_key` given but blank   → treated as "re-derive": resolved from
 *                                    the patched event_type if present, else
 *                                    from the row's existing label.
 *   A PATCH that sets ONLY `type_key` leaves `event_type` alone, so the label
 *   and the key may then disagree. That is allowed by design: the label is
 *   DISPLAY, the key is TRUTH; consumers bind to the key (v0.5 §3.3 "labels").
 *   `kind` cannot be patched directly — it is always derived here.
 *
 * @param {object} db
 * @param {number} eventId
 * @param {object} fields
 * @param {number} actingUserId
 * @param {object} [opts]
 * @param {object|null} [opts.reminder] - see above. `undefined` = leave reminders alone.
 * @param {number} [opts.reminderActor=null] - the signed-in person, set only by a staff route from its token (spawnReminderTask's `actor`).
 * @returns {{ event }}
 */
async function updateEvent(db, eventId, fields, actingUserId = 0, { reminder, source = null, reminderActor = null } = {}) {
  const hasFields        = !!(fields && Object.keys(fields).length);
  const reminderProvided = reminder !== undefined;

  if (!hasFields && !reminderProvided) {
    throw new Error('updateEvent requires at least one field or a reminder');
  }

  if (hasFields) {
    const blocked = Object.keys(fields).filter(k => !UPDATE_ALLOWED.has(k));
    if (blocked.length) throw new Error(`updateEvent: blocked fields: ${blocked.join(', ')}`);
  }

  // Normalize/validate date & time inputs (same rules as createEvent). A
  // combined "date time" in event_date populates event_time as if supplied,
  // which then drives the all_day/time invariant below.
  if (hasFields && ('event_date' in fields || 'event_time' in fields)) {
    if ('event_date' in fields && (fields.event_date == null || fields.event_date === '')) {
      throw new Error('event_date cannot be empty');
    }
    const norm = _normalizeEventDateTime({
      event_date: 'event_date' in fields ? fields.event_date : undefined,
      event_time: 'event_time' in fields ? fields.event_time : undefined,
    });
    if ('event_date' in fields) fields.event_date = norm.event_date;
    if (norm.event_time !== undefined && (norm.event_time != null || 'event_time' in fields)) {
      fields.event_time = norm.event_time;   // combined-datetime path adds it
    }
  }
  if (reminder && reminder.date) {
    reminder = { ...reminder, date: _normalizeEventDate(reminder.date, 'reminder.date') };
  }

  const existing = await getEvent(db, eventId);
  if (!existing) throw new Error(`Event ${eventId} not found`);

  // ── U6c — 'Rescheduled' is supersedeEvent's to write, nobody else's ───────
  //
  // The status and the pointer are two halves of ONE fact and are written in
  // one guarded UPDATE inside supersedeEvent. A raw PATCH could produce either
  // half alone:
  //
  //   · status without pointer — a row that says it was replaced but cannot
  //     say by what; the chain queries (adjournment count, court-v2 S1) then
  //     silently under-count.
  //   · pointer cleared by a status flip back to Scheduled — a live-looking
  //     row still pointing at its own successor, i.e. exactly the phantom twin
  //     this slice exists to prevent.
  //
  // So both directions are refused here rather than half-handled. Undoing a
  // supersession is a real operation and needs a real writer (none exists yet;
  // it belongs with U7's court reconcile, which is the only thing that will
  // ever need it).
  if ('event_status' in fields) {
    const target = fields.event_status == null ? '' : String(fields.event_status);
    if (target === 'Rescheduled') {
      const e = new Error(
        'updateEvent: event_status cannot be set to Rescheduled directly — ' +
        'supersession is written by supersedeEvent, which sets the status and the ' +
        'superseded_by_event_id pointer together'
      );
      e.status = 400;
      throw e;
    }
    if (existing.superseded_by_event_id != null &&
        target !== String(existing.event_status == null ? '' : existing.event_status)) {
      const e = new Error(
        `updateEvent: event ${eventId} is superseded by ${existing.superseded_by_event_id} — ` +
        'its status is owned by that supersession and cannot be patched'
      );
      e.status = 409;
      throw e;
    }
  }

  let changedKeys = [];

  if (hasFields) {
    // Work on a merged copy so we can re-apply the all_day/time invariant even
    // when only one of the pair was supplied.
    const merged = { ...fields };

    // Re-apply the all_day/time invariant when EITHER half of the pair was
    // supplied. Precedence (matches _normalizeAllDay):
    //   - user sent event_all_day  → it wins (all_day=1 forces time null).
    //   - user sent only event_time → all_day is INFERRED from the time
    //     (non-null time → timed; null time → all-day). The existing all_day
    //     flag must NOT be fed in here, or it would override the user's intent
    //     (e.g. PATCH {event_time:"14:30"} on an all-day event would snap back
    //     to all-day and drop the time).
    if ('event_all_day' in fields || 'event_time' in fields) {
      const allDayArg = 'event_all_day' in fields ? fields.event_all_day : undefined;
      const timeArg   = 'event_time'    in fields ? fields.event_time     : existing.event_time;

      const { event_all_day: allDay, event_time: time } = _normalizeAllDay({
        event_all_day: allDayArg,   // undefined when not user-supplied → infer from time
        event_time:    timeArg,
      });
      merged.event_all_day = allDay;
      merged.event_time     = time;
      // If we became all-day, null the length too.
      if (allDay === 1) merged.event_length = null;
    }

    // Normalize event_date if present
    if ('event_date' in merged && merged.event_date) {
      merged.event_date = _dateOnly(merged.event_date);
    }
    // (The event_link_type / event_link_id normalization that used to live here
    // is gone: both columns were removed from UPDATE_ALLOWED above, so the
    // blocked-fields check rejects them before we ever get here. _normalizeLink
    // still owns them on the CREATE path, which is the only path that sets an
    // event's entity.)

    // event_with: presence in the patch means "set it" (null = back to
    // firm-wide); absence leaves it untouched. Same validation as create.
    if ('event_with' in merged) {
      merged.event_with = await _normalizeEventWith(db, merged.event_with);
    }

    // U2 — type_key / kind (see the function comment). `kind` is never in
    // `fields` (not in UPDATE_ALLOWED); it enters `merged` only here.
    const hasKey   = 'type_key'   in fields;
    const hasLabel = 'event_type' in fields;
    if (hasKey && fields.type_key != null && String(fields.type_key).trim() !== '') {
      const row = await calendarTypeService.getType(db, fields.type_key);
      if (!row) {
        const e = new Error(`updateEvent: unknown type_key ${JSON.stringify(String(fields.type_key))}`);
        e.status = 400;
        throw e;
      }
      merged.type_key = row.type_key;
      merged.kind     = row.kind;
    } else if (hasKey || hasLabel) {
      const label = hasLabel ? fields.event_type : existing.event_type;
      const r = await _eventTypeKeys(db, null, label);
      merged.type_key = r.type_key;
      merged.kind     = r.kind;
    }

    // An all-day event that this patch gives a TIME (a hearing first docketed
    // without one) takes its type's default_length, as createEvent does, unless
    // the patch states a length. Only on that transition: an event that was
    // already timed keeps what it has, so an unrelated edit never resizes it.
    if (merged.event_all_day === 0 && Number(existing.event_all_day) === 1 && !('event_length' in fields)) {
      const key = 'type_key' in merged ? merged.type_key : existing.type_key;
      const typeRow = key ? await calendarTypeService.getType(db, key) : null;
      if (typeRow && Number(typeRow.default_length) > 0) merged.event_length = Number(typeRow.default_length);
    }

    // U6a — event_resolution (see UPDATE_ALLOWED). Decided against the
    // POST-update status and kind, so `{event_status:'Completed',
    // event_resolution:'missed'}` on a deadline validates as Completed/deadline
    // and a bare `{event_status:'Canceled'}` gets 'cancelled' stamped.
    {
      const priorStatus = existing.event_status == null ? null : String(existing.event_status);
      const nextStatus  = 'event_status' in merged ? String(merged.event_status) : priorStatus;
      const nextKind    = 'kind' in merged ? merged.kind : existing.kind;
      const statusMoves = 'event_status' in merged && nextStatus !== priorStatus;
      if ('event_resolution' in fields) {
        merged.event_resolution = _validateResolution(fields.event_resolution, nextStatus, nextKind, { prefix: 'updateEvent' });
      } else if (statusMoves) {
        // Terminal → the §3.7 default; back to Scheduled → clear.
        merged.event_resolution = _defaultResolution(nextStatus, nextKind);
      }
    }

    const keys = Object.keys(merged);
    const setClauses = keys.map(k => `\`${k}\` = ?`).join(', ');
    const values = [...keys.map(k => merged[k]), eventId];

    const [res] = await db.query(
      `UPDATE events SET ${setClauses} WHERE event_id = ?`,
      values
    );
    if (res.affectedRows === 0) throw new Error(`Event ${eventId} not found`);
    changedKeys = keys;
  }

  // Re-log (covers field change and/or reminder change)
  const logExtra = {};
  if (changedKeys.length) logExtra.changed = changedKeys;
  if (reminderProvided) {
    logExtra.reminder = (reminder && typeof reminder === 'object') ? 'rescheduled' : 'cleared';
  }
  await insertEventLog(db, existing, actingUserId, 'updated', logExtra);

  // ---- GCal sync (non-blocking) — only when a gcal-affecting field changed ----
  const gcalChanged = changedKeys.some(k => GCAL_AFFECTING.has(k));
  if (gcalChanged) {
    (async () => {
      const fresh = await getEvent(db, eventId);
      if (!fresh) return;
      // Determine whether this event should have a calendar entry now.
      if (!_shouldSyncGcal(fresh)) {
        // Calendar opt-out (event_calendar_id 'none'): tear down any prior event.
        if (existing.event_gcal) {
          await deleteEventCalendarEvent(db, existing.event_gcal, existing.event_calendar_id, 'update_optout');
          await db.query('UPDATE events SET event_gcal = NULL WHERE event_id = ?', [eventId]);
        }
        return;
      }
      // Delete-then-recreate (mirrors appt reschedule).
      if (existing.event_gcal) {
        await deleteEventCalendarEvent(db, existing.event_gcal, existing.event_calendar_id, 'update');
        await db.query('UPDATE events SET event_gcal = NULL WHERE event_id = ?', [eventId]);
      }
      await syncEventToCalendar(db, { ...fresh });
    })().catch(err => console.error('[EVENT SERVICE] update gcal sync failed:', err.message));
  }

  // ---- Reminder swap (option 2) ----
  // Awaited (so callers/tests see the new task immediately) but wrapped so a
  // task-system failure never propagates out of an otherwise-successful event
  // update. cancelReminderTasks never throws; spawnReminderTask might.
  if (reminderProvided) {
    try {
      await cancelReminderTasks(db, eventId, actingUserId);
      if (reminder && typeof reminder === 'object') {
        // Re-fetch so the default reminder title reflects any title change in
        // this same update.
        const fresh = await getEvent(db, eventId) || existing;
        const taskId = await spawnReminderTask(db, fresh, reminder, actingUserId, reminderActor);
        if (taskId) console.log(`[EVENT SERVICE] Event ${eventId} reminder task #${taskId} created (update)`);
      }
    } catch (err) {
      console.error('[EVENT SERVICE] updateEvent reminder swap failed:', err.message);
    }
  }

  const event = await getEvent(db, eventId);

  // ── U4 — calendar.* (v0.5 §3.5) ──────────────────────────────────────────────
  //
  // Post-commit, off the row AFTER the write. One PATCH can satisfy several of
  // these at once (a date move and a status change arrive in the same body), so
  // each is decided independently and they fire in the order below — which is
  // the order of the table in the U4 prompt and in the EVENT_TYPES catalog.
  //
  // The transition test is a BEFORE/AFTER ROW COMPARISON, not an inspection of
  // `fields`. That matters: `changedKeys` is the list of columns WRITTEN, not
  // the list that actually changed value, so PATCHing event_status to the value
  // it already had is in changedKeys but is not a transition. It also makes a
  // reminder-only call (no UPDATE at all) emit nothing, for free.
  //
  // Supersession is written by supersedeEvent (U6a), which emits its own
  // calendar.rescheduled with extra.via='supersede' / extra.superseded_by.
  // This block never sees a pointer change: superseded_by_event_id is not in
  // UPDATE_ALLOWED, and a superseded row derives 'superseded' (never 'live'),
  // so a date move on one is not a reschedule.
  if (event) {
    const priorStatus = existing.event_status == null ? null : String(existing.event_status);
    const nextStatus  = event.event_status    == null ? null : String(event.event_status);
    const statusMoved = nextStatus !== priorStatus;
    const timeMoved   = changedKeys.some((k) => CALENDAR_TIME_FIELDS.has(k));
    const afterState  = _deriveState(
      'event', event, event.kind == null ? null : String(event.kind),
      event.superseded_by_event_id != null
    ).state;
    const base = { source, actingUserId };

    // A move is only a RESCHEDULE if there is still something scheduled. A
    // PATCH that changes the date and cancels in the same body cancelled the
    // event; saying it was also moved to a date it will never be held on
    // would be two contradictory claims about one write.
    if (timeMoved && afterState === 'live') {
      domainEvents.emit(db, 'calendar.rescheduled', _calendarEnvelope(event, {
        ...base,
        extra: {
          via:             'update',
          prior_starts_at: _calendarStartsAt(existing),
          prior_all_day:   _calendarAllDay(existing),
        },
      }));
    }
    if (statusMoved && nextStatus === 'Canceled') {
      domainEvents.emit(db, 'calendar.cancelled', _calendarEnvelope(event, {
        ...base, extra: { via: 'update', prior_status: priorStatus },
      }));
    }
    if (statusMoved && nextStatus === 'Completed') {
      domainEvents.emit(db, 'calendar.resolved', _calendarEnvelope(event, {
        ...base, extra: { via: 'update', prior_status: priorStatus },
      }));
    }
    // Reopen: Canceled/Completed → Scheduled. The same name a fresh create
    // fires, because that is what it is to a consumer — something is on the
    // calendar that was not — with extra.reopened for anyone who cares.
    if (statusMoved && nextStatus === 'Scheduled') {
      domainEvents.emit(db, 'calendar.scheduled', _calendarEnvelope(event, {
        ...base, extra: { via: 'update', reopened: true, prior_status: priorStatus },
      }));
    }
  }

  return { event };
}


// ─────────────────────────────────────────────────────────────
// completeEvent
// ─────────────────────────────────────────────────────────────

/**
 * Mark an event Completed.
 *   - status → 'Completed'
 *   - cancel reminder task(s) (non-blocking)
 *   - do NOT delete the gcal event (it's a real past calendar entry)
 *   - log action 'completed'
 */
async function completeEvent(db, eventId, actingUserId = 0, { source = null, resolution } = {}) {
  const existing = await getEvent(db, eventId);
  if (!existing) throw new Error(`Event ${eventId} not found`);
  if (existing.event_status === 'Completed') throw new Error('Event is already Completed');

  // U6a — event_resolution (v0.5 §3.7). Validated against the row's KIND
  // (deadline → met|missed|moot; everything else → held); unknown/invalid →
  // Error with status 400 before any write. Omitted → the §3.7 default,
  // WRITTEN EXPLICITLY so post-U6a rows carry a value instead of relying on
  // the read layer's fallback. Same UPDATE as the status: a row can never be
  // observed Completed-without-resolution between two statements.
  const resolutionVal = _validateResolution(resolution, 'Completed', existing.kind, { prefix: 'completeEvent' });

  await db.query(
    `UPDATE events SET event_status = 'Completed', event_resolution = ? WHERE event_id = ?`,
    [resolutionVal, eventId]
  );

  await insertEventLog(db, existing, actingUserId, 'completed', {
    resolution: resolutionVal,
    ...(existing.event_status !== 'Scheduled' ? { from: existing.event_status } : {}),
  });

  cancelReminderTasks(db, eventId, actingUserId)
    .catch(err => console.error('[EVENT SERVICE] completeEvent cancelReminderTasks failed:', err.message));

  const event = await getEvent(db, eventId);

  // U4 — calendar.resolved (v0.5 §3.5). data.resolution comes from
  // events.event_resolution — which this function now always writes (U6a),
  // so the envelope carries the stamped value; _deriveState's fallback only
  // matters for rows Completed before U6a (none exist: 0 live Completed rows).
  if (event) {
    domainEvents.emit(db, 'calendar.resolved', _calendarEnvelope(event, {
      source, actingUserId,
      extra: { via: 'complete', prior_status: existing.event_status == null ? null : String(existing.event_status) },
    }));
  }

  return { event };
}


// ─────────────────────────────────────────────────────────────
// cancelEvent
// ─────────────────────────────────────────────────────────────

/**
 * Mark an event Canceled.
 *   - status → 'Canceled'
 *   - if delete_gcal and event_gcal: delete the calendar event (non-blocking)
 *   - cancel reminder task(s) (non-blocking)
 *   - log action 'canceled'
 */
async function cancelEvent(db, eventId, actingUserId = 0, { delete_gcal = true, source = null, resolution } = {}) {
  const existing = await getEvent(db, eventId);
  if (!existing) throw new Error(`Event ${eventId} not found`);
  if (existing.event_status === 'Canceled') throw new Error('Event is already Canceled');

  // U6a — event_resolution: 'cancelled' (default, every kind) or 'moot'
  // (deadlines only — "the obligation stopped applying"; 400 elsewhere).
  // Written in the same UPDATE as the status. See completeEvent.
  const resolutionVal = _validateResolution(resolution, 'Canceled', existing.kind, { prefix: 'cancelEvent' });

  await db.query(
    `UPDATE events SET event_status = 'Canceled', event_resolution = ? WHERE event_id = ?`,
    [resolutionVal, eventId]
  );

  await insertEventLog(db, existing, actingUserId, 'canceled', {
    resolution: resolutionVal,
    ...(existing.event_status !== 'Scheduled' ? { from: existing.event_status } : {}),
  });

  if (delete_gcal && existing.event_gcal) {
    deleteEventCalendarEvent(db, existing.event_gcal, existing.event_calendar_id, 'cancel');
    db.query('UPDATE events SET event_gcal = NULL WHERE event_id = ?', [eventId])
      .catch(err => console.error('[EVENT SERVICE] cancelEvent clear gcal id failed:', err.message));
  }

  cancelReminderTasks(db, eventId, actingUserId)
    .catch(err => console.error('[EVENT SERVICE] cancelEvent cancelReminderTasks failed:', err.message));

  const event = await getEvent(db, eventId);

  // U4 — calendar.cancelled (v0.5 §3.5). Fires whether or not the calendar
  // entry teardown above ran: the ROW is the truth, GCal is a projection of it.
  if (event) {
    domainEvents.emit(db, 'calendar.cancelled', _calendarEnvelope(event, {
      source, actingUserId,
      extra: {
        via:          'cancel',
        prior_status: existing.event_status == null ? null : String(existing.event_status),
        delete_gcal:  !!delete_gcal,
      },
    }));
  }

  return { event };
}


// ─────────────────────────────────────────────────────────────
// supersedeEvent  (Unified Events U6a — v0.5 §3.4, the first forward writer)
//
// Reschedule = create the successor + stamp the predecessor with a POINTER
// AND the status 'Rescheduled' (U6c — Fred, 2026-09-03).
//
// U6a shipped the pointer alone, on E0a's "supersession is the pointer, never
// a status" rule. That rule was wrong, and `appts` is the proof: it carries
// `appt_status='Rescheduled'` (85 live rows) AND `rescheduled_from_appt_id`.
// The status answers "is this row dead"; the pointer answers "which row
// replaced it". Two questions, two columns.
//
// Events having only the pointer meant every liveness query in the tree —
// availability, the digest, the ICS feed, both dedupe scans, and
// courtExecutor's reschedule/cancel candidate queries — had to be taught a
// second predicate it had never needed. courtExecutor's two never were, and
// with singleton supersession live that would have handed the court robot a
// dead row as a live candidate. Setting the status makes all of them correct
// without touching one of them.
//
// The pointer is UNCHANGED and still authoritative for identity: chain
// queries (adjournment count, first-of-chain, court-v2 S1) read
// `supersede_reason='rescheduled'`, and `_deriveState` still derives
// 'superseded' off the pointer, so a row is dead if EITHER says so.
//
// reason='duplicate' does NOT touch the status: the 31 E0a cleanup artifacts
// are 'Canceled' because a script cancelled them, and a dedupe tool
// reclassifying a row is not the same act as a court moving a hearing.
// 'Canceled' therefore still means court-cancelled only, exactly as before.
//
// `reason` is the column that keeps the two meanings apart: 'rescheduled'
// builds an adjournment chain (court-v2's S1 identity question filters on
// it); 'duplicate' is what E0a stamped on the 31 July-cleanup rows and is
// accepted here so a future dedupe tool has a writer, but nothing in this
// slice writes it.
//
// NO TRANSACTION. Step 1 (the guarded UPDATE) is the atomic authority: its
// `AND superseded_by_event_id IS NULL` makes a concurrent double-supersede
// lose with affectedRows 0 → 409 instead of silently overwriting the pointer.
// Steps 2–3 are post-write side effects — GCal teardown, reminder cancel,
// log, emit — each idempotent and each already fire-and-forget or
// never-throwing in the cancel path they mirror.
//
// event_updated_at is SELF-ASSIGNED on both UPDATEs here (v0.5 §7.1 rule 9):
// the column is ON UPDATE CURRENT_TIMESTAMP, and the pointer is a fact about
// the successor's creation, not an edit of the predecessor. Keeping the
// predecessor's timestamp untouched is what lets "last edited" on a dead row
// keep meaning what it says.
// ─────────────────────────────────────────────────────────────

const SUPERSEDE_REASONS = new Set(['rescheduled', 'duplicate']);

function _conflict(msg) {
  const e = new Error(msg);
  e.status = 409;
  return e;
}

/**
 * Stamp `predecessorId` as superseded by `successorId`.
 *
 * Preconditions (each an Error with status 409, naming the ids):
 *   - both rows exist
 *   - predecessor ≠ successor
 *   - neither row already carries a pointer
 *   - reason ∈ {'rescheduled','duplicate'}
 *
 * Side effects on the predecessor, mirroring cancelEvent's MINUS the status:
 *   - GCal entry deleted (if any) and event_gcal cleared
 *   - active reminder task(s) soft-deleted
 *   - log row action 'superseded' { successor_id, reason }
 *   - calendar.rescheduled emitted with the PREDECESSOR as `data`
 *     (state derives 'superseded' off the pointer) and
 *     extra { via:'supersede', superseded_by, reason, prior_starts_at, new_starts_at }
 *
 * @returns {{ predecessor, successor }} both rows re-read after the write
 */
async function supersedeEvent(db, {
  predecessorId,
  successorId,
  reason        = 'rescheduled',
  actingUserId  = 0,
  source        = null,
} = {}) {
  const predId = Number(predecessorId);
  const succId = Number(successorId);
  if (!Number.isInteger(predId) || predId <= 0) throw _conflict(`supersedeEvent: invalid predecessorId ${JSON.stringify(predecessorId)}`);
  if (!Number.isInteger(succId) || succId <= 0) throw _conflict(`supersedeEvent: invalid successorId ${JSON.stringify(successorId)}`);
  if (predId === succId) throw _conflict(`supersedeEvent: event ${predId} cannot supersede itself`);
  if (!SUPERSEDE_REASONS.has(reason)) {
    throw _conflict(`supersedeEvent: reason must be 'rescheduled' or 'duplicate', got ${JSON.stringify(reason)}`);
  }

  const pred = await getEvent(db, predId);
  if (!pred) throw _conflict(`supersedeEvent: predecessor event ${predId} not found`);
  const succ = await getEvent(db, succId);
  if (!succ) throw _conflict(`supersedeEvent: successor event ${succId} not found`);
  if (pred.superseded_by_event_id != null) {
    throw _conflict(`supersedeEvent: event ${predId} is already superseded by ${pred.superseded_by_event_id}`);
  }
  if (succ.superseded_by_event_id != null) {
    throw _conflict(`supersedeEvent: successor event ${succId} is itself superseded by ${succ.superseded_by_event_id}`);
  }

  // 1. The pointer AND (for a reschedule) the status, in ONE guarded UPDATE —
  //    so the two can never disagree. Guarded, so a lost race is a 409 rather
  //    than an overwrite. `reason='duplicate'` leaves the status alone (see the
  //    section comment: the 31 E0a artifacts are 'Canceled' on purpose).
  const [res] = await db.query(
    `UPDATE events
        SET superseded_by_event_id = ?, supersede_reason = ?,
            ${reason === 'rescheduled' ? `event_status = 'Rescheduled',` : ''}
            event_updated_at = event_updated_at
      WHERE event_id = ? AND superseded_by_event_id IS NULL`,
    [succId, reason, predId]
  );
  if (!res || res.affectedRows === 0) {
    throw _conflict(`supersedeEvent: event ${predId} was superseded concurrently (lost the race)`);
  }

  // 2. Predecessor side effects — cancelEvent's, minus the status flip.
  if (pred.event_gcal) {
    deleteEventCalendarEvent(db, pred.event_gcal, pred.event_calendar_id, 'supersede');
    db.query(
      `UPDATE events SET event_gcal = NULL, event_updated_at = event_updated_at WHERE event_id = ?`,
      [predId]
    ).catch(err => console.error('[EVENT SERVICE] supersedeEvent clear gcal id failed:', err.message));
  }
  cancelReminderTasks(db, predId, actingUserId)
    .catch(err => console.error('[EVENT SERVICE] supersedeEvent cancelReminderTasks failed:', err.message));
  await insertEventLog(db, pred, actingUserId, 'superseded', { successor_id: succId, reason });

  // 3. calendar.rescheduled off the re-read (pointer now set → state 'superseded').
  const predecessor = await getEvent(db, predId);
  const successor   = succ;
  if (predecessor) {
    domainEvents.emit(db, 'calendar.rescheduled', _calendarEnvelope(predecessor, {
      source, actingUserId,
      extra: {
        via:             'supersede',
        superseded_by:   succId,
        reason,
        prior_starts_at: _calendarStartsAt(pred),
        new_starts_at:   _calendarStartsAt(successor),
      },
    }));
  }

  return { predecessor, successor };
}


// ─────────────────────────────────────────────────────────────
// SINGLETON  (Unified Events U6a — v0.5 §3.4.2, amendment A4)
//
// "One live row per (anchor, type_key)" is REGISTRY policy: when the resolved
// type carries singleton=1, a freshly created row supersedes every prior live
// row with the same identity. Always on (its rollout flag
// `unified_singleton_enabled` retired at '1' in the settings arc, 2026-10).
//
// IDENTITY. Resolved CASE + type_key when the row's link resolves to a case —
// a 'case' link, or a 'case_number' docket that matches either docket column
// — so the two link FORMS collapse into one identity. That is the whole point:
// PIPE verified the live duplicates are exactly cross-form pairs
// (event 94 'case'/ayx7GJ7j vs 152 'case_number'/26-47542, same
// confirmation_hearing), date-divergent, and findDuplicateEvent's slot key
// cannot see them. Otherwise (contact link, or a docket no case has yet) the
// identity is the raw (link_type, link_id, type_key). An UNLINKED row has no
// anchor and gets no check — a firm-wide "office closed" is not per-anchor.
//
// ORDER. The dedupe guard (same natural key / same slot) runs first and
// RETURNS before the INSERT, exactly as before; singleton only ever sees a
// row whose date differs from its predecessor. Emits: calendar.scheduled for
// the new row (the U4 site, unchanged), then one calendar.rescheduled per
// predecessor (from supersedeEvent).
// ─────────────────────────────────────────────────────────────

/**
 * Prior LIVE rows sharing the singleton identity of `row` (a getEvent row
 * of the just-inserted event). Read-only. `[]` when the row has no anchor.
 */
async function _singletonPriors(db, row) {
  const linkType = row.event_link_type == null ? null : String(row.event_link_type);
  const linkId   = row.event_link_id   == null ? '' : String(row.event_link_id).trim();
  if (!linkType || !linkId) return [];                       // no anchor → no identity

  let linkSQL, linkParams;
  const caseRow = await _resolveLinkedCase(db, linkType, linkId);
  if (caseRow) {
    // Same expansion listEvents / findDuplicateEvent use: the case row PLUS
    // any docket-linked row whose docket is either of this case's forms.
    const dockets = [];
    for (const v of [caseRow.case_number, caseRow.case_number_full]) {
      const s = v != null ? String(v).trim() : '';
      if (s && !dockets.includes(s)) dockets.push(s);
    }
    if (dockets.length) {
      linkSQL = `( (e.event_link_type = 'case' AND e.event_link_id = ?)
                   OR (e.event_link_type = 'case_number'
                       AND e.event_link_id IN (${dockets.map(() => '?').join(',')})) )`;
      linkParams = [caseRow.case_id, ...dockets];
    } else {
      linkSQL    = `(e.event_link_type = 'case' AND e.event_link_id = ?)`;
      linkParams = [caseRow.case_id];
    }
  } else {
    linkSQL    = '(e.event_link_type = ? AND e.event_link_id = ?)';
    linkParams = [linkType, linkId];
  }

  const [rows] = await db.query(
    `SELECT e.event_id, e.event_date, e.event_time, e.event_all_day, e.type_key
       FROM events e
      WHERE ${linkSQL}
        AND e.type_key = ?
        AND e.event_id <> ?
        AND e.event_status = 'Scheduled'
        AND e.superseded_by_event_id IS NULL
      ORDER BY e.event_id ASC`,
    [...linkParams, String(row.type_key), Number(row.event_id)]
  );
  return rows;
}

/**
 * Apply singleton policy for a just-created row. Called by createEvent for
 * every created (non-deduped) row; never throws out (a supersede failure must
 * not fail a create that already committed). Returns the superseded ids.
 */
async function _applySingleton(db, row, { actingUserId = 0, source = null } = {}) {
  if (!row || row.type_key == null) return [];
  let type = null;
  try { type = await calendarTypeService.getType(db, row.type_key); } catch (_) { type = null; }
  if (!type || Number(type.singleton) !== 1) return [];

  const priors = await _singletonPriors(db, row);
  if (!priors.length) return [];
  if (priors.length > 1) {
    console.warn(
      `[EVENT SERVICE] singleton: event ${row.event_id} (${row.type_key}) found ${priors.length} prior live rows ` +
      `[${priors.map(p => p.event_id).join(', ')}] — superseding all of them`
    );
  }
  const done = [];
  for (const p of priors) {
    try {
      await supersedeEvent(db, {
        predecessorId: p.event_id, successorId: row.event_id,
        reason: 'rescheduled', actingUserId, source,
      });
      done.push(p.event_id);
    } catch (err) {
      console.error(`[EVENT SERVICE] singleton: supersede ${p.event_id} ← ${row.event_id} failed:`, err.message);
    }
  }
  return done;
}


// ─────────────────────────────────────────────────────────────
// DIGEST SUPPORT (for the 'event_daily_digest' scheduled job)
//
// Pure read/format helpers — no writes, no GCal, no side effects.
// getEventsForDigest mirrors the getEvent/listEvents join shape;
// buildEventDigestEmail mirrors taskService.buildDigestEmail's
// inline-styled email aesthetic (teal accent to distinguish it from
// the indigo task digest). The job block in lib/job_executor.js owns
// the date-window math, grouping, recipients, and dispatch.
// ─────────────────────────────────────────────────────────────

/**
 * Fetch Scheduled events whose event_date falls within [from..to]
 * (inclusive, firm-local 'YYYY-MM-DD'), with resolved entity labels.
 *
 * @param {object} db
 * @param {object} opts
 * @param {string} opts.from  'YYYY-MM-DD'
 * @param {string} opts.to    'YYYY-MM-DD'
 * @returns {Promise<object[]>} raw rows (job block groups/formats)
 */
async function getEventsForDigest(db, { from, to } = {}) {
  if (!from || !to) {
    throw new Error('getEventsForDigest requires { from, to } as YYYY-MM-DD');
  }
  const fromStr = String(from).slice(0, 10);
  const toStr   = String(to).slice(0, 10);

  // Joins mirror getEvent() verbatim:
  //   - case join: varchar event_link_id = varchar cases.case_id (both
  //     utf8mb4_general_ci) → collation-safe.
  //   - contact join: varchar event_link_id = int contacts.contact_id →
  //     implicit numeric cast (same as getEvent, proven in production).
  //   - case_number rows: resolved_case_id via correlated subquery (LIMIT 1,
  //     not a JOIN — see RESOLVED_CASE_SUBQUERY). Label = the docket itself.
  //   - superseded rows excluded (U6a): a rescheduled predecessor keeps
  //     event_status='Scheduled' (v0.5 §3.4) and must not appear in the
  //     digest beside its successor. Excludes nothing today (0 Scheduled
  //     rows carry a pointer).
  const [rows] = await db.query(
    `SELECT
       e.event_id, e.event_type, e.kind, e.type_key,
       e.event_title, e.event_date, e.event_time,
       e.event_all_day, e.event_location, e.event_link,
       e.event_link_type, e.event_link_id,
       co.contact_name,
       ca.case_number_full, ca.case_number, ca.case_id,
       ${RESOLVED_CASE_SUBQUERY}
     FROM events e
     LEFT JOIN contacts co ON (e.event_link_type = 'contact' AND e.event_link_id = co.contact_id)
     LEFT JOIN cases    ca ON (e.event_link_type = 'case'    AND e.event_link_id = ca.case_id)
     WHERE e.event_status = 'Scheduled'
       AND e.superseded_by_event_id IS NULL
       AND e.event_date BETWEEN ? AND ?
     ORDER BY e.event_date ASC, e.event_all_day DESC, e.event_time ASC`,
    [fromStr, toStr]
  );
  return rows;
}

/**
 * Escape a value for interpolation into HTML email markup.
 *
 * Self-contained by convention — taskService.js and routes/taskActions.js each
 * carry their own byte-identical copy rather than sharing an import. Keep all
 * three in sync.
 *
 * Covers text nodes AND double-quoted attribute values (both quote forms are
 * escaped), which is what the digest needs: event_link lands inside an href.
 * A hostile scheme (javascript:) is NOT filtered here — it is inert in mail
 * clients, and filtering schemes would break the legitimate non-http links
 * staff paste (tel:, zoommtg:, msteams:).
 *
 * MIME subject headers must NOT be escaped — only the HTML <title>.
 */
function htmlEscape(str) {
  if (str == null) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Build the upcoming-events digest email HTML.
 *
 * @param {string} recipientFName  first name for the greeting ('' = generic)
 * @param {object[]} eventsByDate  [{ dateName, events: [row, ...] }, ...]
 *                                 (pre-grouped & date-ascending by the job)
 * @param {object} [opts]
 * @param {string} [opts.windowLabel]  e.g. "Fri" / "Fri–Sun"
 * @returns {string} full HTML document
 */
function buildEventDigestEmail(recipientFName, eventsByDate, opts = {}) {
  const { windowLabel = '' } = opts;
  const APP_URL = cfg('app_url') || require('../lib/tenantDefaults').implicitOrThrow('https://app.4lsg.com', 'app_url');
  const HEADER  = '#0f766e'; // teal-700 — visually distinct from indigo task digest
  const groups  = Array.isArray(eventsByDate) ? eventsByDate : [];
  const total   = groups.reduce((n, g) => n + (g.events ? g.events.length : 0), 0);

  // Every interpolated event field goes through htmlEscape(). This builder was
  // the last unescaped one in the family — taskService's buildDigestEmail was
  // escaped earlier and the note here claiming parity with it went stale.
  // Escaped: titles, types, locations, entity names, dockets, links (each
  // whole href, lib/shellLinks — the ?files= form carries '&'), the window
  // label, the greeting name, and the <title>. NOT escaped: HEADER (a
  // literal), and the MIME subject returned by the caller.

  function timeLabel(row) {
    const allDay = row.event_all_day === 1 || row.event_all_day === '1' || row.event_all_day === true;
    if (allDay) return 'All day';
    const t = _timeOnly(row.event_time);
    if (!t) return 'All day';
    const dt = DateTime.fromFormat(t, 'HH:mm:ss');
    return dt.isValid ? dt.toFormat('h:mm a') : t.slice(0, 5);
  }

  function entityLink(row) {
    // Emptiness is decided on the RAW value; escaping happens at interpolation
    // so a name that is only markup characters still counts as present.
    if (row.event_link_type === 'contact') {
      const name = row.contact_name
        || (row.event_link_id != null ? `Contact #${row.event_link_id}` : '');
      if (!name) return '';
      return `<a href="${htmlEscape(shellLinks.contactLink(APP_URL, row.event_link_id))}" `
           + `style="color:${HEADER};text-decoration:none">${htmlEscape(name)}</a>`;
    }
    if (row.event_link_type === 'case') {
      const name = row.case_number_full || row.case_number
        || (row.event_link_id != null ? `Case ${row.event_link_id}` : '');
      if (!name) return '';
      return `<a href="${htmlEscape(shellLinks.caseLink(APP_URL, row.case_id || row.event_link_id))}" `
           + `style="color:${HEADER};text-decoration:none">${htmlEscape(name)}</a>`;
    }
    if (row.event_link_type === 'case_number') {
      // Label = the docket verbatim. Linked only when the docket currently
      // resolves to a case (query-side, self-healing); otherwise plain text.
      const name = row.event_link_id || '';
      if (!name) return '';
      if (row.resolved_case_id) {
        return `<a href="${htmlEscape(shellLinks.caseLink(APP_URL, row.resolved_case_id))}" `
             + `style="color:${HEADER};text-decoration:none">${htmlEscape(name)}</a>`;
      }
      return htmlEscape(name);
    }
    return '';
  }

  function eventRow(row) {
    const time = timeLabel(row);
    // entityLink() returns finished markup (already escaped inside); the other
    // two are raw fields and are escaped as they go into the list.
    const meta = [];
    if (row.event_type) meta.push(htmlEscape(row.event_type));
    const ent = entityLink(row);
    if (ent) meta.push(ent);
    if (row.event_location) meta.push(htmlEscape(row.event_location));

    const sep = '<span style="color:#d1d5db;padding:0 6px">·</span>';
    const metaLine = meta.length
      ? `<div style="margin-top:2px;font-size:12px;color:#6b7280">${meta.join(sep)}</div>`
      : '';
    const linkLine = row.event_link
      ? `<div style="margin-top:3px;font-size:12px">`
        + `<a href="${htmlEscape(row.event_link)}" style="color:${HEADER};text-decoration:none">Open link ↗</a></div>`
      : '';

    return `<tr style="border-bottom:1px solid #f3f4f6">
      <td style="padding:10px 10px 10px 0;font-size:12px;color:#111827;font-weight:600;
                 white-space:nowrap;vertical-align:top;width:80px">${time}</td>
      <td style="padding:10px 0;vertical-align:top">
        <div style="font-size:14px;color:#111827;font-weight:600">${htmlEscape(row.event_title || 'Event')}</div>
        ${metaLine}
        ${linkLine}
      </td>
    </tr>`;
  }

  function dayBlock(group) {
    return `<div style="margin-bottom:22px">
      <p style="margin:0 0 6px;font-size:12px;font-weight:700;color:${HEADER};
                letter-spacing:1px;text-transform:uppercase;
                border-bottom:2px solid ${HEADER};padding-bottom:6px">${htmlEscape(group.dateName)}</p>
      <table width="100%" cellpadding="0" cellspacing="0"><tbody>
        ${(group.events || []).map(eventRow).join('')}
      </tbody></table>
    </div>`;
  }

  const greeting = recipientFName ? `Hi ${htmlEscape(recipientFName)},` : 'Hello,';
  // `subject` is display text for the <title> and the header band only — this
  // builder returns HTML, and the caller composes its own MIME subject header
  // (which must stay unescaped). Escaped at each interpolation point below.
  const subject  = `Upcoming Events${windowLabel ? ` — ${windowLabel}` : ''}`;

  const body = `
    <h2 style="margin:0 0 2px;font-size:22px;color:#111827">Upcoming Events</h2>
    <p style="margin:0 0 18px;font-size:14px;color:#6b7280">
      ${greeting} here ${total === 1 ? 'is' : 'are'} ${total}
      scheduled event${total === 1 ? '' : 's'}${windowLabel ? ` for ${htmlEscape(windowLabel)}` : ''}.
    </p>
    ${groups.map(dayBlock).join('')}
    <p style="margin:18px 0 0;font-size:13px;color:#9ca3af">
      Log in to YisraCase to view or manage these events.
    </p>
  `;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${htmlEscape(subject)}</title>
</head>
<body style="margin:0;padding:0;background:#f0fdfa;font-family:'Segoe UI',Arial,sans-serif">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f0fdfa;padding:32px 0">
  <tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0"
           style="max-width:600px;width:100%;border-radius:10px;overflow:hidden;
                  box-shadow:0 2px 12px rgba(0,0,0,.1)">
      <tr>
        <td style="background:${HEADER};padding:22px 32px 18px">
          <span style="color:#ccfbf1;font-size:11px;font-weight:600;
                       letter-spacing:2px;text-transform:uppercase">${htmlEscape(subject)}</span>
        </td>
      </tr>
      <tr>
        <td style="background:#ffffff;padding:28px 32px 24px">${body}</td>
      </tr>
      <tr>
        <td style="background:#f0fdfa;padding:14px 32px;border-top:1px solid #e0e0e0">
          <p style="margin:0;font-size:11px;color:#9ca3af">
            This message was sent automatically by YisraCase.
            If you have questions, reach out to your supervisor.
          </p>
        </td>
      </tr>
    </table>
  </td></tr>
</table>
</body>
</html>`;
}

/**
 * Send the upcoming-events digest. Owns ALL orchestration (window math,
 * grouping, recipient resolution, dispatch) so the recurring scheduled job
 * (via internalFunctions.run_event_digest) and any on-demand caller share
 * one implementation — no copy-paste twin like task digest has today.
 *
 * Window: tomorrow → the next workday (inclusive), extended across any
 * Shabbos/Yom Tov closure so the last open day before a closure still warns.
 * Override with explicit { from, to } ('YYYY-MM-DD'); when overridden the
 * window is used verbatim (no workday extension).
 *
 * Send-gate: skipped entirely on Shabbos / Yom Tov unless force=true. (The
 * gate keys off TODAY, not the window.)
 *
 * Recipients: app_settings 'event_digest_recipients' (CSV of users.user
 * ids); falls back to the firm catch-all inbox (app_settings
 * 'email_default_to', then firm_email setting/FIRM_EMAIL env). Aborts (sends nothing)
 * if none resolve. One bad recipient never aborts the rest.
 *
 * @param {object} db
 * @param {object} [opts]
 * @param {boolean} [opts.force=false]  skip the Shabbos/Yom Tov send-gate
 * @param {string}  [opts.from]         'YYYY-MM-DD' window start override
 * @param {string}  [opts.to]           'YYYY-MM-DD' window end override
 * @returns {Promise<object>} summary ({ sent, window, event_count } or
 *          { skipped_reason } or { sent:0, reason })
 */
async function sendEventDigest(db, { force = false, from = null, to = null } = {}) {
  // Lazy requires — cycle-safety + matches the run_task_digest convention.
  const calendarSvc = require('./calendarService');
  const phoneSvc    = require('./phoneService');

  const nowFirm = DateTime.now().setZone(firmTz());

  // ── 1. Shabbos / Yom Tov send-gate (unless forced) ───────────────────
  if (!force) {
    const { workday, closedName } = await calendarSvc.isWorkday(nowFirm.toISO());
    if (!workday) {
      const reason = `closed (${closedName})`;
      console.log(`[EVENT DIGEST] Skipping notifications — ${reason}`);
      return { skipped_reason: reason };
    }
  }

  // ── 2. Coverage window ───────────────────────────────────────────────
  let fromStr, toStr, windowLabel;
  if (from && to) {
    fromStr = String(from).slice(0, 10);
    toStr   = String(to).slice(0, 10);
    const a = DateTime.fromISO(fromStr, { zone: firmTz() });
    const b = DateTime.fromISO(toStr,   { zone: firmTz() });
    windowLabel = (fromStr === toStr) ? a.toFormat('cccc') : `${a.toFormat('ccc')}–${b.toFormat('ccc')}`;
  } else {
    // tomorrow → next workday (inclusive). Extend across closed days so the
    // last open day before a closure still warns. (startOf('day') firm-local
    // ISO keeps the same calendar weekday after UTC conversion, so
    // isWorkday's restricted-day detection stays correct.)
    const start = nowFirm.plus({ days: 1 }).startOf('day');
    let end = start, guard = 0;
    while (!(await calendarSvc.isWorkday(end.toISO())).workday && guard < 10) {
      end = end.plus({ days: 1 });
      guard++;
    }
    fromStr = start.toFormat('yyyy-MM-dd');
    toStr   = end.toFormat('yyyy-MM-dd');
    windowLabel = (fromStr === toStr) ? start.toFormat('cccc') : `${start.toFormat('ccc')}–${end.toFormat('ccc')}`;
  }

  // ── 3. Fetch Scheduled events in the window ──────────────────────────
  const rows = await getEventsForDigest(db, { from: fromStr, to: toStr });
  if (rows.length === 0) {
    console.log(`[EVENT DIGEST] No events in window ${fromStr}..${toStr} — nothing to send`);
    return { sent: 0, reason: 'no events in window', window: [fromStr, toStr] };
  }

  // ── 4. Group by event_date (rows already date-ascending) ─────────────
  const eventsByDate = [];
  const groupIndex   = new Map();
  for (const r of rows) {
    const key = _dateOnly(r.event_date);
    let grp = groupIndex.get(key);
    if (!grp) {
      grp = { dateName: DateTime.fromISO(key, { zone: firmTz() }).toFormat('cccc, MMMM d'), events: [] };
      groupIndex.set(key, grp);
      eventsByDate.push(grp);
    }
    grp.events.push(r);
  }

  // ── 5. Resolve recipients ────────────────────────────────────────────
  let recipients = [];
  const [[recipRow]] = await db.query(
    "SELECT value FROM app_settings WHERE `key` = 'event_digest_recipients'"
  );
  const csv = ((recipRow && recipRow.value) || '').trim();
  if (csv) {
    const ids = csv.split(',').map(s => s.trim()).filter(Boolean);
    if (ids.length) {
      const placeholders = ids.map(() => '?').join(',');
      const [urows] = await db.query(
        `SELECT user_fname, user_lname, user_name, ${NAME_COLS}, email, phone, allow_sms FROM users WHERE user IN (${placeholders})`,
        ids
      );
      recipients = urows.map(u => ({
        fname: goesBy(u), email: u.email, phone: u.phone, allow_sms: u.allow_sms,
      }));
    }
  }
  if (!recipients.length) {
    // No targeted recipients — fall back to the firm catch-all inbox:
    // app_settings 'email_default_to', then firm_email (setting → FIRM_EMAIL env).
    const [[toRow]] = await db.query(
      "SELECT value FROM app_settings WHERE `key` = 'email_default_to'"
    );
    const fallbackTo = ((toRow && toRow.value) || '').trim() || cfg('firm_email') || null;
    if (fallbackTo) recipients = [{ fname: '', email: fallbackTo, phone: null, allow_sms: 0 }];
  }
  if (!recipients.length) {
    console.warn('[EVENT DIGEST] No recipients (event_digest_recipients / email_default_to / firm_email all unset) — aborting send');
    return { sent: 0, reason: 'no recipients', window: [fromStr, toStr], event_count: rows.length };
  }

  // ── 6. From-addresses ────────────────────────────────────────────────
  const fromEmail = await taskService.getFromEmail(db);
  const smsFrom   = await taskService.getSmsFrom(db);

  // ── 7. Dispatch (one bad recipient must not abort the rest) ──────────
  let sent = 0;
  for (const rcpt of recipients) {
    if (!rcpt.email) continue;
    try {
      const html = buildEventDigestEmail(rcpt.fname || '', eventsByDate, { windowLabel });
      await emailService.sendEmail(db, {
        from:    fromEmail,
        to:      rcpt.email,
        subject: `Upcoming Events — ${windowLabel}`,
        sent_by: 0,
        html,
      });
      sent++;
    } catch (emailErr) {
      console.error(`[EVENT DIGEST] Email failed for ${rcpt.email}:`, emailErr.message);
    }

    if (rcpt.allow_sms && rcpt.phone && smsFrom) {
      try {
        await phoneSvc.sendSms(db, smsFrom, rcpt.phone,
          `${rows.length} upcoming event(s) ${windowLabel}. Log in to YisraCase.`,
          { sentBy: 0 }
        );
      } catch (smsErr) {
        console.error(`[EVENT DIGEST] SMS failed for ${rcpt.phone}:`, smsErr.message);
      }
    }
  }

  console.log(`[EVENT DIGEST] Done. Sent: ${sent}, window ${fromStr}..${toStr}, events: ${rows.length}`);
  return { sent, window: [fromStr, toStr], event_count: rows.length };
}


module.exports = {
  // U4 test helper (repo `_`-prefix convention, as caseEventService does).
  // tests/calendarEvents.registry.test.js builds one envelope per source and
  // diffs the data.* path set against triggerService.CALENDAR_DATA_FIELDS.
  _calendarEnvelope,
  createEvent,
  updateEvent,
  completeEvent,
  cancelEvent,
  // U6a — supersession writer (v0.5 §3.4) and the resolution vocabulary
  // (§3.7). Both `_`-exports are for tests / U6b / U7; the vocabulary tables
  // are frozen.
  supersedeEvent,
  _singletonPriors,
  _applySingleton,
  _defaultResolution,
  _validateResolution,
  _EVENT_RESOLUTIONS_COMPLETED: EVENT_RESOLUTIONS_COMPLETED,
  _EVENT_RESOLUTIONS_CANCELED:  EVENT_RESOLUTIONS_CANCELED,
  getEvent,
  listEvents,
  spawnReminderTask,
  cancelReminderTasks,
  // dedupe (Slice 4 Phase B) — THE shared guard. courtExecutor imports these;
  // there is no second copy of the title logic anywhere in the tree.
  findDuplicateEvent,
  buildIdentityTokens,
  titlesMatch,
  titlesSimilarLoose,
  // digest support
  getEventsForDigest,
  buildEventDigestEmail,
  sendEventDigest,
  // exported for testing / reuse
  _gcalTimes,
  _normalizeAllDay,
  _normalizeEventWith,
  _titleCore,
  _titleNorm,
  _normType,
  _tokenize,
};