// lib/sequenceEngine.js
//
// Sequence Engine — enrollment, step execution, cancellation.
//
// Public API:
//   enrollContact(db, contactId, templateType, triggerData)
//     → { enrollmentId, templateName, totalSteps, firstJobScheduledAt }
//
//   validateTemplateFilters(db, type, filters)
//     → { valid: true } | { valid: false, error }
//
//   executeStep(db, enrollmentId, stepId)
//     → { status: 'sent'|'skipped'|'failed', reason? }
//       reason TEMPLATE_CONDITION_ERROR / STEP_CONDITION_ERROR = the
//       enrollment is HELD (active, no live job) pending operator repair
//
//   cancelSequences(db, contactId, templateType, reason)
//     → { cancelled: number }
//
// Internal helpers (exported for testing):
//   checkCondition(db, condition, triggerData)
//   checkFireGuard(fireGuard, triggerData)
//   calculateStepTime(timing, triggerData, fromDate)
//   buildRefsForStep(triggerData, contactId)

const { resolve }          = require('../services/resolverService');
const { executeJob }       = require('./job_executor');
const calendar             = require('../services/calendarService');
const { parseUserDateTime } = require('../services/timezoneService');
const { isOptOutRefusal }  = require('../services/optoutService');
const sendGate             = require('../services/sendGate');
const CLOSED_DAYS_UNKNOWN  = calendar.UNKNOWN;
const CLOSED_DAYS_RETRY_MS = 10 * 60 * 1000;
const dbLock               = require('./dbLock');

// Slop on the floor comparison for appt-anchored steps: absorbs the
// second-precision truncation of the stored prior-step time (and ~1-min job
// poll jitter) so a twin whose computed time equals the floor isn't dropped.
const SCHEDULE_PAST_SLOP_MS = 90 * 1000; // 90s

// ─────────────────────────────────────────────────────────────
// Condition checker
// Used for both template-level (cancel enrollment) and
// step-level (skip step) conditions.
//
// Tri-state (2026-10-12, post-incident 2026-09-08): a condition evaluation
// has THREE outcomes, not two. 'pass' and 'fail' are the author-intended
// verdicts; 'error' means the verdict could not be computed at all — a
// broken query (template 30 v1 compared DATE column case_close_date to ''
// → ER_WRONG_VALUE), a config mistake (non-SELECT, unknown placeholder,
// assert field the query doesn't select), or any other throw. Before this,
// every error collapsed into 'fail', so a broken template condition
// silently CANCELLED the enrollment at first fire (enrollment 172) and a
// broken step condition silently SKIPPED the step. executeStep now treats
// 'error' as HOLD + ALERT (see Guards 2/4 below); checkCondition keeps the
// old boolean fail-closed contract for consumers that want it
// (portalCardEngine card visibility).
// ─────────────────────────────────────────────────────────────

// skip_reason discriminators written on condition-error log rows. Shared
// with routes/sequences.js: /recover re-targets the SAME step when the last
// log row carries one of CONDITION_ERROR_REASONS (every other 'failed' row
// still resumes at step+1), and {"skip_held_step":true} writes a
// 'skipped'/HELD_STEP_SKIPPED row to move past a held step deliberately.
const TEMPLATE_CONDITION_ERROR = 'template_condition_error';
const STEP_CONDITION_ERROR     = 'step_condition_error';
const HELD_STEP_SKIPPED        = 'held_step_skipped';
// A send step whose recipient opted out (services/optoutService.js).
const RECIPIENT_OPTED_OUT      = 'recipient_opted_out';
const CONDITION_ERROR_REASONS  = [TEMPLATE_CONDITION_ERROR, STEP_CONDITION_ERROR];

/**
 * Evaluate a condition object against the DB — tri-state.
 *
 * Condition shape:
 * {
 *   query:       "SELECT appt_status FROM appts WHERE appt_id = :appt_id",
 *   params:      { "appt_id": "trigger_data.appt_id" },
 *   assert:      { "appt_status": { "in": ["no_show","cancelled"] } },
 *   assert_mode: "all" | "any"   (default "all")
 * }
 *
 * Assert operators per field:
 *   scalar         → loose equality
 *   { in: [...] }  → value in array (must be an array — anything else errors)
 *   { is_null: true/false } → null / not-null check
 *
 * Outcomes:
 *   pass  — condition holds (proceed)
 *   fail  — condition cleanly evaluated false: assertions didn't hold, or
 *           the query returned no rows (deliberate semantics — "is there an
 *           appt?" relies on it). A param that resolves null binds NULL and
 *           usually lands here via a non-match — unchanged, also deliberate.
 *   error — the verdict could not be computed: missing/non-SELECT query,
 *           unknown placeholder, the query THREW, an assert field the query
 *           doesn't select, a non-array `in`, or anything else that throws.
 *           The whole body is wrapped so no throw can escape as a bogus
 *           verdict.
 *
 * @returns {Promise<{outcome: 'pass'|'fail'|'error', error?: string}>}
 */
async function checkConditionDetailed(db, condition, triggerData) {
  try {
    return await _checkConditionInner(db, condition, triggerData);
  } catch (err) {
    console.error('[sequenceEngine] condition evaluation threw — outcome error:', err.message);
    return { outcome: 'error', error: `condition evaluation threw: ${err.message}` };
  }
}

async function _checkConditionInner(db, condition, triggerData) {
  if (!condition) return { outcome: 'pass' }; // no condition = always passes

  const { query, params: paramMap = {}, assert = {}, assert_mode = 'all' } = condition;

  if (!query || typeof query !== 'string') {
    console.error('[sequenceEngine] Invalid condition: missing query');
    return { outcome: 'error', error: 'condition has no query (expected a SELECT statement)' };
  }

  // Only SELECT allowed
  if (!query.trim().toUpperCase().startsWith('SELECT')) {
    console.error('[sequenceEngine] Condition query must be a SELECT');
    return { outcome: 'error', error: 'condition query must be a SELECT' };
  }

  // Resolve :param placeholders from trigger_data using dot-path.
  //
  // Single-pass tokenization: scan the query for :name tokens in order of
  // appearance and push positional params in the SAME order. This fixes three
  // bugs in the previous per-key loop (which called .replace(':name', '?')):
  //   (1) .replace with a string pattern only replaces the FIRST occurrence,
  //       so queries using the same placeholder twice (e.g.
  //         "... WHERE appt_id = :appt_id OR ref_appt_id = :appt_id")
  //       left the second token unreplaced → MySQL parse error → silent false.
  //   (2) Params were pushed in paramMap iteration order, but MySQL ? params
  //       bind by position in the query. If the JSON author wrote the paramMap
  //       keys in a different order than placeholders appear in the query,
  //       values were silently misaligned.
  //   (3) .replace(':foo', '?') also matches the prefix of :foo_bar. Greedy
  //       \w+ here treats each :name as a whole token, so :foo and :foo_bar
  //       don't collide.
  const resolvedParams      = [];
  const unknownPlaceholders = [];

  let resolvedQuery = query.replace(/:(\w+)/g, (_match, name) => {
    if (!Object.prototype.hasOwnProperty.call(paramMap, name)) {
      unknownPlaceholders.push(name);
      return `:${name}`; // leave as-is; surface below
    }
    const sourcePath = paramMap[name];
    const value = getNestedValue(triggerData, sourcePath.replace('trigger_data.', ''));
    if (value === undefined || value === null) {
      console.warn(`[sequenceEngine] Condition param :${name} resolved to null (path: ${sourcePath})`);
    }
    resolvedParams.push(value ?? null);
    return '?';
  });

  if (unknownPlaceholders.length) {
    const msg = `condition query has unknown placeholders: ${unknownPlaceholders.map(n => ':' + n).join(', ')} — paramMap keys: ${Object.keys(paramMap).join(', ') || '(none)'}`;
    console.error(`[sequenceEngine] ${msg}`);
    return { outcome: 'error', error: msg };
  }

  // Add LIMIT 1 if not already present
  if (!/LIMIT\s+\d+/i.test(resolvedQuery)) {
    resolvedQuery += ' LIMIT 1';
  }

  let row;
  try {
    const [rows] = await db.query(resolvedQuery, resolvedParams);
    row = rows[0] || null;
  } catch (err) {
    console.error('[sequenceEngine] Condition query failed:', err.message, resolvedQuery);
    return { outcome: 'error', error: `condition query failed: ${err.message}` };
  }

  if (!row) {
    // Deliberate 'fail', not 'error' — "WHERE matches nothing" is how
    // existence-style conditions say no.
    console.warn('[sequenceEngine] Condition query returned no rows — condition fails');
    return { outcome: 'fail' };
  }

  // Evaluate assertions. An assert field the query never selected is a
  // config error, not a mismatch: row[field] === undefined used to slip
  // through evaluateAssertion with nonsense verdicts (a scalar-null assert
  // even PASSED on a missing column).
  const results = [];
  for (const [field, expected] of Object.entries(assert)) {
    if (!(field in row)) {
      const msg = `assert field "${field}" is not a column of the condition query's result (columns: ${Object.keys(row).join(', ') || '(none)'})`;
      console.error(`[sequenceEngine] ${msg}`);
      return { outcome: 'error', error: msg };
    }
    if (expected && typeof expected === 'object' && 'in' in expected && !Array.isArray(expected.in)) {
      const msg = `assert "${field}".in must be an array (got ${typeof expected.in})`;
      console.error(`[sequenceEngine] ${msg}`);
      return { outcome: 'error', error: msg };
    }
    results.push(evaluateAssertion(row[field], expected));
  }

  const passed = assert_mode === 'any' ? results.some(Boolean) : results.every(Boolean);
  return { outcome: passed ? 'pass' : 'fail' };
}

/**
 * Boolean fail-closed wrapper over checkConditionDetailed: pass → true,
 * fail OR error → false. This is the pre-tri-state contract, kept for
 * consumers where fail-closed is the right collapse (portalCardEngine hides
 * the card either way). The sequence engine itself uses the detailed form —
 * do NOT route executeStep guards back through this wrapper, or errors
 * silently cancel/skip again (the 2026-09-08 incident).
 *
 * @returns {Promise<boolean>}
 */
async function checkCondition(db, condition, triggerData) {
  return (await checkConditionDetailed(db, condition, triggerData)).outcome === 'pass';
}

// The error_message written on a condition-error log row. The alert body
// (_scanSequences streams error_message verbatim) and all three operator
// surfaces (enrollment drill-down, contact Automations, Sequences →
// Enrollments) show error_message — never skip_reason — so the message must
// carry the whole operator story on its own: what state the enrollment is
// in, what Recover does, and why "just fix the condition" is not a move
// (conditions are versioned; a condition edit is a STRUCTURAL change —
// lib/versionDiff.js — so publish + migrate_in_flight 409s, and migration
// only repoints CURRENT-version enrollments anyway: a held enrollment's
// pinned broken condition can never be fixed in place).
function conditionErrorMessage(level, rawError) {
  return (level === 'template' ? 'Template condition' : 'Step condition')
    + ' errored — enrollment HELD at this step: not cancelled, not skipped, nothing was sent. '
    + 'Recover re-runs this step placed by its own timing from now (fire guard and conditions apply again at execution; use fire-next after Recover to send sooner). '
    + 'A broken condition on a published version cannot be edited in place — cancel the enrollment, or POST /recover with {"skip_held_step":true} to skip past this step. '
    + 'Error: ' + rawError;
}

function evaluateAssertion(actual, expected) {
  if (expected === null || expected === undefined) {
    return actual == null;
  }
  if (typeof expected === 'object') {
    if ('in' in expected) {
      return expected.in.includes(actual);
    }
    if ('is_null' in expected) {
      const isEmpty = actual === null || actual === undefined || actual === '';
      return expected.is_null ? isEmpty : !isEmpty;
    }
  }
  // Scalar: loose equality (handles "1" == 1 etc.)
  // eslint-disable-next-line eqeqeq
  return actual == expected;
}

// ─────────────────────────────────────────────────────────────
// Fire guard checker
// Lightweight time-based check — no DB query.
// ─────────────────────────────────────────────────────────────

/**
 * Check time-based guards against trigger_data.
 * Returns true = ok to fire, false = skip this step.
 */
function checkFireGuard(fireGuard, triggerData, now = new Date()) {
  if (!fireGuard) return true;

  const { min_hours_before_appt } = fireGuard;

  if (min_hours_before_appt != null) {
    const apptTime = triggerData?.appt_time;
    if (!apptTime) {
      console.warn('[sequenceEngine] fire_guard.min_hours_before_appt set but trigger_data.appt_time missing');
      return true; // fail open — don't block if we can't check
    }
    const hoursUntilAppt = (new Date(apptTime) - now) / (1000 * 60 * 60);
    if (hoursUntilAppt < min_hours_before_appt) {
      console.log(`[sequenceEngine] Fire guard: ${hoursUntilAppt.toFixed(1)}h until appt < ${min_hours_before_appt}h minimum — skipping`);
      return false;
    }
  }

  return true;
}

// ─────────────────────────────────────────────────────────────
// Timing calculator
// ─────────────────────────────────────────────────────────────

/**
 * Calculate the datetime a step should fire.
 *
 * @param {object} timing     — the step's timing JSON
 * @param {object} triggerData — enrollment trigger_data
 * @param {Date}   fromDate   — reference point (enrollment time for step 1, prev execution for step 2+)
 * @returns {Date}
 */
async function calculateStepTime(timing, triggerData, fromDate, floorDate) {
  const from  = fromDate  ? new Date(fromDate)  : new Date();
  // The "floor" is the timeline position we've already reached: the previous
  // scheduled step's time (or enrollment time for step 1). Appt-anchored steps
  // (before_appt / before_appt_fixed) are SKIPPED only when they fall before
  // this floor — i.e. their checkpoint is genuinely behind us — NOT merely
  // before `now`. This is what lets two conditional twins share the same
  // before_appt offset: when the first fires, the second's computed time
  // equals the floor (not < it), so it schedules and fires right after,
  // instead of being dropped as "past". And it's what makes past pairs skip
  // together (both < floor) with no burst. Defaults to `from` when unset.
  const floor = floorDate ? new Date(floorDate) : from;

  if (!timing || timing.type === 'immediate') {
    return new Date(from.getTime() + 5000); // 5 seconds from now
  }

  if (timing.type === 'delay') {
    // Two modes, distinguished by field presence:
    //
    //   Relative: { value, unit, randomizeMinutes? }
    //   Absolute: { at, randomizeMinutes? }
    //
    // `at` accepts ISO-with-Z, ISO-with-offset, naive ISO (FIRM_TIMEZONE),
    // SQL-style "YYYY-MM-DD HH:MM:SS" (FIRM_TIMEZONE), or date-only "YYYY-MM-DD"
    // (FIRM_TIMEZONE midnight). Past times are returned as-is — the next
    // /process-jobs tick will fire them. {{trigger_data.X}} placeholders
    // are resolved before parsing.
    let scheduled;
    if (typeof timing.at === 'string') {
      const resolvedAt = resolveTriggerDataPlaceholders(timing.at, triggerData);
      const parsed = parseUserDateTime(resolvedAt);
      if (!parsed) {
        // Distinguishing case: original was a placeholder that resolved to
        // empty. Throw so the step's error_policy decides what to do; we
        // intentionally do not silently no-op here (sequences have no
        // skipToStep equivalent).
        throw new Error(
          `delay.at resolved to empty after placeholder resolution: ` +
          `original="${timing.at}", resolved="${resolvedAt}"`
        );
      }
      scheduled = parsed;
    } else {
      const ms = durationToMs(timing.value, timing.unit);
      scheduled = new Date(from.getTime() + ms);
    }
    return applyRandomJitter(scheduled, timing.randomizeMinutes);
  }

  if (timing.type === 'next_business_day') {
    return calendar.nextBusinessDay(from, {
      timeOfDay:        timing.timeOfDay        || '09:00',
      randomizeMinutes: timing.randomizeMinutes || 0,
      maxDaysAhead:     timing.maxDaysAhead     || 30,
      timezone:         timing.timezone,  // undefined = calendarService uses the firm's zone (firmTz())
      noSunday:         timing.noSunday     || false,
      minDaysAhead:     timing.minDaysAhead || 0,
    });
  }

  if (timing.type === 'business_days') {
    // N business days from now — walk forward N times
    let current = from;
    for (let i = 0; i < (timing.value || 1); i++) {
      current = await calendar.nextBusinessDay(current, {
        timeOfDay:        timing.timeOfDay        || '09:00',
        randomizeMinutes: timing.randomizeMinutes || 0,
        timezone:         timing.timezone,
        noSunday:         timing.noSunday     || false,
        minDaysAhead:     timing.minDaysAhead || 0,
      });
    }
    return current;
  }

  if (timing.type === 'open_delay') {
    // Enrollment-anchored "soon, but not during Shabbos/YT" delay. Uses `from`
    // (the scheduling moment), NOT the floor — this isn't an appt-relative
    // step. delay may be 0. See calendarService.nextOpenTime for roll rules.
    const delayMs = timing.delay
      ? durationToMs(timing.delay.value, timing.delay.unit)
      : 0;
    return await calendar.nextOpenTime(from, {
      delayMs,
      jitterMin: timing.jitter    || 0,
      rollTime:  timing.rollTime  || null,
      dayWindow: timing.dayWindow || null,
      noSunday:  timing.noSunday  || false,
      timezone:  timing.timezone,
    });
  }

  if (timing.type === 'before_appt_fixed') {
    const apptTime = triggerData?.appt_time;
    if (!apptTime) throw new Error('before_appt_fixed requires trigger_data.appt_time');
    const hoursMs = durationToMs(timing.hoursBack, 'hours');
    const scheduled = new Date(new Date(apptTime).getTime() - hoursMs);
    // Skip only if the computed time is before the floor (the prior scheduled
    // step's time / enrollment time) — meaning this checkpoint is behind us.
    // A small slop absorbs second-precision truncation of the stored floor.
    // When the time is between floor and now, we still schedule it (at the
    // computed past instant); process_jobs fires it on the next tick.
    if (scheduled.getTime() < floor.getTime() - SCHEDULE_PAST_SLOP_MS) return null;
    return scheduled;
  }

  if (timing.type === 'before_appt') {
    const apptTime = triggerData?.appt_time;
    if (!apptTime) throw new Error('before_appt requires trigger_data.appt_time');

    const attempts = [{
      hoursBack:        timing.hoursBack,
      sameTimeAsAnchor: timing.sameTimeAsAnchor || false,
      timeOfDay:        timing.timeOfDay,
      randomizeMinutes: timing.randomizeMinutes || 0,
      minHoursBefore:   timing.minHoursBefore   || 1,
    }];

    // NOTE: `minHoursBefore` lives on the attempt rule above — not in the
    // outer defaults. `prevBusinessDay` resolves per-attempt first
    // (attemptMin ?? defaults.minHoursBefore), and since we always set the
    // attempt value here, passing it as a default too would be dead config.
    const result = await calendar.prevBusinessDay(new Date(apptTime), attempts, {
      maxDaysBack:    timing.maxDaysBack     || 14,
      timezone:       timing.timezone,
      // Floor: reject slots before the timeline position we've reached, rather
      // than before "now" — so a same-offset conditional twin (computed == the
      // sibling's slot == floor) is NOT rejected as past, and short-notice
      // bookings still skip out-of-runway offsets.
      notBefore:      floor,
    });

    // No placeable business-day slot at/before this offset (e.g. a 7-day
    // reminder on an appt booked 2 days out). Return null to signal "skip"
    // — the scheduler advances to the next still-placeable step instead of
    // wedging the enrollment. (Previously threw, which left an active
    // enrollment with no scheduled job — see the short-notice-booking wedge.)
    if (!result) return null;
    return result.scheduledAt;
  }

  throw new Error(`Unknown timing type: "${timing.type}"`);
}

// ─────────────────────────────────────────────────────────────
// Helpers for absolute-time / randomized timing
// ─────────────────────────────────────────────────────────────

/**
 * Lightweight placeholder resolver scoped to {{trigger_data.X.Y}}. Only
 * used by `delay.at` (absolute mode) — we deliberately do not pull in the
 * full resolverService here because (a) timing must run before the action's
 * config is resolved, (b) we don't want to hit the DB for a timing decision,
 * and (c) the only use case is "let workflows pre-compute an ISO into
 * trigger_data".
 *
 * Unknown paths resolve to "" (same soft-fail behavior as the universal
 * resolver). Modifiers (|date:, |default:, etc.) are NOT supported here —
 * pass a fully-formed ISO string in.
 */
function resolveTriggerDataPlaceholders(str, triggerData) {
  if (typeof str !== 'string') return str;
  return str.replace(/\{\{\s*trigger_data\.([\w.]+)\s*\}\}/g, (_match, path) => {
    const val = path.split('.').reduce((cur, key) => cur?.[key], triggerData);
    return val == null ? '' : String(val);
  });
}

/**
 * Symmetric ±N minute jitter on a Date. Mirrors the implementation in
 * services/calendarService.js so behavior is consistent across timing types.
 *
 * randomizeMinutes <= 0 (or non-numeric) → no jitter.
 * Distribution: uniform integer minutes in [-N, +N] inclusive.
 */
function applyRandomJitter(date, randomizeMinutes) {
  const n = Number(randomizeMinutes) || 0;
  if (n <= 0) return date;
  const jitter = Math.floor(Math.random() * (n * 2 + 1)) - n;
  return new Date(date.getTime() + jitter * 60 * 1000);
}

function durationToMs(value, unit) {
  const v = Number(value) || 0;
  switch (unit) {
    case 'seconds': return v * 1000;
    case 'minutes': return v * 60 * 1000;
    case 'hours':   return v * 60 * 60 * 1000;
    case 'days':    return v * 24 * 60 * 60 * 1000;
    default:        return v * 60 * 1000; // default: minutes
  }
}

// ─────────────────────────────────────────────────────────────
// Refs builder for resolver
// ─────────────────────────────────────────────────────────────

/**
 * Build the refs object for resolverService.resolve()
 * based on what IDs are available in trigger_data.
 *
 * `trigger_data` itself is also passed through as a pseudo-table, so that
 * action_config placeholders like {{trigger_data.amount}} or
 * {{trigger_data.missed_date|date:dddd}} resolve directly from the enrollment
 * payload without needing a column on a real table.
 */
function buildRefsForStep(triggerData, contactId) {
  const refs = {
    contacts:     { contact_id: contactId },
    trigger_data: triggerData || {},
  };

  if (triggerData?.appt_id)  refs.appts = { appt_id: triggerData.appt_id };
  if (triggerData?.case_id)  refs.cases = { case_id: triggerData.case_id };
  if (triggerData?.task_id)  refs.tasks = { task_id: triggerData.task_id };

  // users — fallback order: explicit `user` → `user_id` → `appt_with`. The
  // users PK column is `user` (not `user_id`). Using `appt_with` as last
  // fallback gives appt-triggered sequences a sensible default user (the
  // staffer the appt is with) without the enrollment site having to copy
  // appt_with into trigger_data.user explicitly.
  //
  // Common reachable columns: users.default_email, users.default_phone,
  // users.user_name. Useful for staff-facing messages that reference the
  // assigned attorney/persona without snapshotting their info into
  // trigger_data at enrollment time.
  const userVal = triggerData?.user ?? triggerData?.user_id ?? triggerData?.appt_with;
  if (userVal) refs.users = { user: userVal };

  return refs;
}

// ─────────────────────────────────────────────────────────────
// enrollContact — generalized cascading template match (Slice E Phase 2)
//
// Replaces the prior hardcoded appt_type / appt_with cascade with a config-
// driven scoring algorithm:
//
//   1. Load the type's row from sequence_template_types (priority_fields,
//      active flag).
//   2. Load every active template of this type.
//   3. Score each template against triggerData per priority_fields:
//        • For priority_fields[i] of length N, a match contributes
//          weight 2^(N-1-i). Earlier fields dominate later ones; the
//          binary weighting guarantees a more-specific template (matches
//          on field K) always outranks any combination of less-specific
//          fields (K+1..N-1), regardless of how many of the latter match.
//        • A template's filter is "wildcard" when its filters JSON has
//          the field absent or null — contributes 0, never disqualifies.
//        • A template's filter is "specific" when filters[field] is set
//          to a value — must equal triggerData[field] or the template is
//          disqualified. If trigger has no value for that field, the
//          specific-filter template is disqualified.
//   4. Sort qualified templates by (score DESC, id ASC). Throw if none.
//
// Cascade fields now flow via triggerData, not a separate filters arg.
// Callers that need cascade specificity flatten the relevant fields into
// triggerData at the call site (see services/apptService.js markNoShow).
//
// Edge cases:
//   • priority_fields = []   → all templates score 0; lowest id wins.
//   • template.filters NULL  → treated as {} (generic fallback).
// ─────────────────────────────────────────────────────────────

/**
 * Enroll a contact in a sequence using cascade template matching.
 *
 * @param {object} db
 * @param {number} contactId
 * @param {string} templateType   — e.g. 'no_show', 'lead_drip'
 * @param {object} triggerData    — context + cascade fields:
 *                                  { appt_id, appt_time, case_id, enrolled_by, ... }.
 *                                  Any field named in the type's
 *                                  priority_fields acts as a cascade key.
 * @returns {{ enrollmentId, templateName, totalSteps, firstJobScheduledAt }}
 * @throws if type missing/inactive, no templates, or no qualified candidates.
 */
async function enrollContact(db, contactId, templateType, triggerData = {}) {
  // Belt-and-suspenders guard matching the route-level check in POST /sequences/enroll.
  // Without this, a null/empty templateType silently produces zero cascade matches
  // (MySQL `WHERE type = NULL` is always false), then throws "No active template
  // found for type: null" which is confusing. Reject early with a clearer message
  // that tells the caller which function to use for ID-based enrollment.
  if (!templateType || !String(templateType).trim()) {
    throw new Error(
      'enrollContact requires a non-empty templateType; use enrollContactByTemplateId for ID-based enrollment'
    );
  }

  // ── 1. Load type config ──
  const [typeRows] = await db.query(
    `SELECT type, priority_fields, active FROM sequence_template_types WHERE type = ?`,
    [templateType]
  );
  if (!typeRows.length) {
    throw new Error(`Unknown sequence type: "${templateType}" — no row in sequence_template_types`);
  }
  const typeRow = typeRows[0];
  if (!typeRow.active) {
    throw new Error(`Sequence type "${templateType}" is inactive`);
  }
  const priorityFields = Array.isArray(typeRow.priority_fields)
    ? typeRow.priority_fields
    : (typeof typeRow.priority_fields === 'string'
        ? JSON.parse(typeRow.priority_fields)
        : []);

  if (!Array.isArray(priorityFields)) {
    throw new Error(`sequence_template_types["${templateType}"].priority_fields is not a JSON array`);
  }

  // ── 2. Load all active templates of this type ──
  // Versioning (S4): current_version > 0 keeps never-published templates out
  // of cascade contention entirely — a published sibling can still win.
  // (Explicit ID-based enrollment on a v0 template throws loudly in the
  // funnel instead; there the caller named the template and deserves the
  // error, not a silent skip.)
  const [templates] = await db.query(
    `SELECT * FROM sequence_templates WHERE type = ? AND active = 1 AND current_version > 0`,
    [templateType]
  );
  if (!templates.length) {
    throw new Error(`No active sequence template found for type: ${templateType}`);
  }

  // ── 3. Score each template ──
  // Filter values from triggerData treat null/undefined uniformly as
  // "field not provided" — same way priorityFields with no triggerData
  // entry collapse to "filter wants value, none provided → disqualify".
  const N = priorityFields.length;
  const scored = [];
  for (const t of templates) {
    let templateFilters;
    if (t.filters == null) {
      templateFilters = {};
    } else if (typeof t.filters === 'string') {
      try { templateFilters = JSON.parse(t.filters); }
      catch { templateFilters = {}; }
    } else {
      templateFilters = t.filters;
    }

    let score = 0;
    let qualified = true;
    for (let i = 0; i < N; i++) {
      const field = priorityFields[i];
      const filterVal = templateFilters[field];
      // Wildcard: filter absent or explicitly null in JSON.
      if (filterVal === undefined || filterVal === null) continue;

      const triggerVal = triggerData[field];
      if (triggerVal === undefined || triggerVal === null) {
        qualified = false;
        break;
      }
      // Multi-value filters: a filter field may hold a single value, a JSON
      // array, or a delimiter-separated string (bar `|` preferred; comma also
      // accepted). The trigger qualifies if it matches ANY listed value.
      // Loose equality throughout ("2" == 2), matching the prior behavior.
      // A list match scores the same as a single exact match — a match is a
      // match; it does not earn extra cascade weight.
      let matched;
      if (Array.isArray(filterVal)) {
        // eslint-disable-next-line eqeqeq
        matched = filterVal.some(v => v == triggerVal);
      } else if (typeof filterVal === 'string' && /[|,]/.test(filterVal)) {
        // eslint-disable-next-line eqeqeq
        matched = filterVal.split(/[|,]/).map(s => s.trim()).some(v => v == triggerVal);
      } else {
        // eslint-disable-next-line eqeqeq
        matched = filterVal == triggerVal;
      }
      if (matched) {
        score += Math.pow(2, N - 1 - i);
      } else {
        qualified = false;
        break;
      }
    }
    if (qualified) {
      scored.push({ template: t, score });
    }
  }

  if (!scored.length) {
    throw new Error(
      `No qualifying sequence template for type "${templateType}" — ` +
      `${templates.length} active template(s) considered, all disqualified by trigger_data`
    );
  }

  // ── 4. Sort: score DESC, id ASC ──
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return a.template.id - b.template.id;
  });
  const winner = scored[0];
  const template = winner.template;

  console.log(
    `[sequence] Cascade match for type="${templateType}" → "${template.name}" ` +
    `(id: ${template.id}, score: ${winner.score}, candidates: ${templates.length}, ` +
    `qualified: ${scored.length}, priority_fields: ${JSON.stringify(priorityFields)})`
  );

  return _enrollWithTemplate(db, contactId, template, triggerData);
}

// ─────────────────────────────────────────────────────────────
// validateTemplateFilters — used by routes/sequences.js on template
// save (POST/PUT) to ensure the filters JSON only contains keys
// declared in the type's priority_fields. Returns a structured result
// rather than throwing so the route can map directly to a 400.
// ─────────────────────────────────────────────────────────────

/**
 * Validate a template's filters JSON against its type's priority_fields.
 *
 * @param {object} db
 * @param {string} type      — sequence_template_types.type
 * @param {object|null} filters — filters JSON to validate (or null/undefined)
 * @returns {Promise<{valid: true} | {valid: false, error: string}>}
 */
async function validateTemplateFilters(db, type, filters) {
  // Empty filters always valid — generic-fallback templates.
  if (filters === null || filters === undefined) return { valid: true };
  if (typeof filters !== 'object' || Array.isArray(filters)) {
    return { valid: false, error: 'filters must be a JSON object or null' };
  }
  const keys = Object.keys(filters);
  if (keys.length === 0) return { valid: true };

  // Type-less templates (ID-only) can't have filters — there's no
  // priority_fields list to validate against.
  if (!type) {
    return {
      valid: false,
      error: 'filters cannot be set on a template without a type (ID-only templates have no cascade)',
    };
  }

  const [rows] = await db.query(
    `SELECT priority_fields FROM sequence_template_types WHERE type = ?`,
    [type]
  );
  if (!rows.length) {
    return { valid: false, error: `Unknown sequence type: ${type}` };
  }
  const pf = rows[0].priority_fields;
  const priorityFields = Array.isArray(pf)
    ? pf
    : (typeof pf === 'string' ? JSON.parse(pf) : []);

  const allowed = new Set(priorityFields);
  const unknown = keys.filter(k => !allowed.has(k));
  if (unknown.length) {
    return {
      valid: false,
      error:
        `filters contain key(s) not in priority_fields for type "${type}": ` +
        `${unknown.join(', ')}. Allowed: ${priorityFields.join(', ') || '(none)'}`,
    };
  }
  return { valid: true };
}

// ─────────────────────────────────────────────────────────────
// scheduleStepJob — insert into scheduled_jobs
// ─────────────────────────────────────────────────────────────

async function scheduleStepJob(db, enrollmentId, step, scheduledAt, placeFrom = null) {
  // placeFrom: not the step itself but another try at choosing its time (placeStep).
  const idempotencyKey = `seq-${enrollmentId}-step-${step.step_number}${placeFrom ? '-place' : ''}`;

  // Prevent duplicate jobs for same enrollment+step
  const [existing] = await db.query(
    `SELECT id FROM scheduled_jobs
     WHERE idempotency_key = ? AND status IN ('pending','running') LIMIT 1`,
    [idempotencyKey]
  );

  if (existing.length) {
    console.log(`[sequence] Skipping duplicate job for ${idempotencyKey}`);
    return;
  }

  const [insertResult] = await db.query(
    `INSERT INTO scheduled_jobs
     (type, scheduled_time, status, name, data, sequence_enrollment_id, idempotency_key)
     VALUES ('sequence_step', ?, 'pending', ?, ?, ?, ?)`,
    [
      scheduledAt,
      `Seq enrollment ${enrollmentId} step ${step.step_number}`,
      JSON.stringify({ enrollmentId, stepId: step.id, stepNumber: step.step_number, ...(placeFrom ? { place_from: placeFrom.toISOString() } : {}) }),
      enrollmentId,
      idempotencyKey,
    ]
  );

  console.log(`[sequence] Scheduled step ${step.step_number} for enrollment ${enrollmentId} at ${scheduledAt.toISOString()}`);

  // Cloud Tasks accelerator (P1, 2026-08) — mirrors scheduleResume in
  // lib/workflow_engine.js. Most sequence steps carry drip delays and stay
  // cron-owned; a zero-delay step (typically an enrollment's first) gets a
  // push dispatch instead of waiting up to 60s for the tick. Awaited —
  // never rejects (test-enforced), bounded ≤15s by the RPC deadline; see
  // the fuller rationale at scheduleResume in lib/workflow_engine.js. Any
  // failure degrades to today's cron latency.
  const { enqueueJobDispatch, ACCEL_WINDOW_MS } = require('./taskQueue');
  const dueMs = new Date(scheduledAt).getTime();
  if (Number.isFinite(dueMs) && dueMs <= Date.now() + ACCEL_WINDOW_MS) {
    await enqueueJobDispatch(insertResult.insertId, dueMs);
  }
}

// ─────────────────────────────────────────────────────────────
// Webhook action (sequence step type 'webhook')  — Slice 3.3
//
// NOT retry-idempotent — duplicate delivery on retry is acceptable; the
// receiver must tolerate duplicates (same caveat as internal-function hook
// targets, Cookbook §5.18). Shares credential injection with YisraHook HTTP
// targets via lib/credentialInjection.
//
// Webhook credential injection slice — body lifted into lib/webhookExecutor
// so workflow + scheduled-job webhook flavors share the same auth/timeout
// path. This wrapper preserves sequence-specific behavior:
//   - default body is '{}' when caller supplies null/undefined (pre-refactor
//     behavior — workflow/scheduled-job paths instead omit the body entirely
//     to match their old axios `data: undefined` semantics)
//   - return shape is { status_code, response_body_truncated } (the helper
//     returns a fuller envelope; we project down to what the sequence
//     execution log expects)
// ─────────────────────────────────────────────────────────────

/**
 * Execute a 'webhook' sequence step.
 *
 * @param {object} db
 * @param {object} resolvedConfig — action_config with placeholders already resolved.
 *                                  Expected shape: { method, url, credential_id,
 *                                  headers, body, timeout_ms }
 * @param {object} writtenConfig  — the same action_config as stored (its url is
 *                                  the template the resolved url is compared with)
 * @returns {Promise<object>} { status_code, response_body_truncated }
 * @throws on HTTP non-2xx or fetch error — caller's retry policy handles it.
 */
async function executeWebhookAction(db, resolvedConfig, writtenConfig) {
  const { executeWebhook } = require('./webhookExecutor');

  // Preserve sequence's pre-refactor behavior: when body is missing / not an
  // object, send '{}' instead of omitting the body. The shared helper will
  // serialize an object to JSON, so passing `{}` here gets `body: '{}'` on
  // the wire — matching what the old in-line implementation did.
  const b = resolvedConfig.body;
  const bodyForHelper = (b && typeof b === 'object') ? b : {};

  const result = await executeWebhook(db, {
    method:        resolvedConfig.method,        // helper defaults to POST
    url:           resolvedConfig.url,           // helper throws if missing
    // The address as written: with a credential the helper refuses a url that
    // lost its shape, and a missing template (lib/credentialUrlTemplate.js).
    url_template:  (writtenConfig && typeof writtenConfig === 'object') ? writtenConfig.url : undefined,
    credential_id: resolvedConfig.credential_id,
    headers:       resolvedConfig.headers,
    body:          bodyForHelper,
    timeout_ms:    resolvedConfig.timeout_ms,    // helper defaults to 30s, caps at 120s
  });

  return {
    status_code:             result.status_code,
    response_body_truncated: result.response_body_truncated,
  };
}

// ─────────────────────────────────────────────────────────────
// Start-workflow action (sequence step type 'start_workflow')  — Slice 3.3
//
// One of four INSERT sites for workflow_executions (Cookbook §5.21). The
// other three are:
//   - routes/workflows.js                    POST /workflows/:id/start
//   - lib/actionDispatchers.js               deliverWorkflow (hook → workflow target)
//   - lib/internal_functions/composition.js  start_workflow (workflow step)
// A future slice should consolidate all four into a shared
// createWorkflowExecution() helper.
// ─────────────────────────────────────────────────────────────

/**
 * Execute a 'start_workflow' sequence step. Retry-safe via a check on
 * sequence_step_log.output_data — if this (enrollment, step_number) already
 * produced a workflow_execution_id and that execution still exists, reuse it
 * instead of creating a duplicate.
 *
 * @param {object} db
 * @param {number} enrollmentId
 * @param {object} step            — sequence_steps row (parsed)
 * @param {object} enrollment      — sequence_enrollments row (parsed)
 * @param {object} resolvedConfig  — { workflow_id, init_data, tie_to_contact,
 *                                     contact_id_override } with placeholders resolved
 * @returns {Promise<object>} { workflow_execution_id, contact_id, reused? }
 */
async function executeStartWorkflowAction(db, enrollmentId, step, enrollment, resolvedConfig) {
  const { resolveExecutionContactId, resolveExecutionLinks, scheduleResume, captureWorkflowInput, captureRefusedStart } = require('./workflow_engine');

  const workflowIdNum = Number(resolvedConfig.workflow_id);
  if (!Number.isInteger(workflowIdNum) || workflowIdNum <= 0) {
    throw new Error(`start_workflow step: workflow_id is required and must be a positive integer (got ${JSON.stringify(resolvedConfig.workflow_id)})`);
  }

  // Retry-safety short-circuit (see D5 comment at findPriorStartWorkflowResult).
  const prior = await findPriorStartWorkflowResult(db, enrollmentId, step.step_number);
  if (prior) {
    // Confirm the execution row still exists. If retention or manual cleanup
    // removed it, log a warning and fire a new one rather than blocking.
    const [[exists]] = await db.query(
      `SELECT id FROM workflow_executions WHERE id = ? LIMIT 1`,
      [prior.workflow_execution_id]
    );
    if (exists) {
      console.log(`[sequence] start_workflow enrollment ${enrollmentId} step ${step.step_number}: reusing prior execution ${prior.workflow_execution_id} (retry-safe skip)`);
      return {
        workflow_execution_id: prior.workflow_execution_id,
        contact_id: prior.contact_id ?? null,
        reused: true,
      };
    }
    console.warn(`[sequence] start_workflow enrollment ${enrollmentId} step ${step.step_number}: prior execution ${prior.workflow_execution_id} no longer exists — creating a new one`);
  }

  // Contact-id precedence:
  //   1. tie_to_contact: true (default)   → enrollment.contact_id (explicit override)
  //   2. tie_to_contact: false + non-empty contact_id_override → resolve override
  //   3. tie_to_contact: false + empty override                → rely on template default
  const tieToContact = resolvedConfig.tie_to_contact !== false; // default true
  let explicitContactId;

  if (tieToContact) {
    explicitContactId = enrollment.contact_id;
  } else {
    const override = resolvedConfig.contact_id_override;
    if (override !== undefined && override !== null && String(override).trim() !== '') {
      // Override may be a literal int (or numeric string); the resolver already
      // substituted any {{ }} placeholders before we got here.
      const n = Number(override);
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`start_workflow step: contact_id_override must resolve to a positive integer (got ${JSON.stringify(override)})`);
      }
      explicitContactId = n;
    } else {
      explicitContactId = undefined; // fall through to template default
    }
  }

  // Load template default for fallback (+ active for the inactive-target
  // check below).
  const [[wfRow]] = await db.query(
    `SELECT id, active, default_contact_id_from, default_case_id_from, default_appt_id_from, capture_mode, current_version FROM workflows WHERE id = ?`,
    [workflowIdNum]
  );
  if (!wfRow) {
    throw new Error(`start_workflow step: workflow #${workflowIdNum} not found`);
  }
  // Refusals, thrown below once initData is resolved so an armed capture can
  // still bank the payload (capture-before-publish): a payload that will never
  // reach a step is exactly the sample the target workflow needs to become
  // publishable.
  //
  // Slice 6R alignment — the hook dispatcher (actionDispatchers.deliverWorkflow)
  // and the wf→wf internal function both refuse to start an inactive target;
  // this step historically didn't check. A sequence step pointing at an
  // inactive workflow is a misconfiguration → fail loudly per the step's
  // error handling rather than silently starting a turned-off workflow.
  // (Runs AFTER the retry-safety short-circuit above, so a retry of a step
  // that already started its child before the target was deactivated still
  // reuses the prior execution instead of throwing.)
  const refusal = !wfRow.active
    ? `start_workflow step: workflow #${workflowIdNum} is inactive`
    : !wfRow.current_version
      // Versioning (S3, review D4a): refuse never-published targets loudly —
      // pre-versioning this silently completed a zero-step child execution.
      ? `start_workflow step: workflow #${workflowIdNum} has never been published — publish it before targeting it`
      : null;

  const initData = (resolvedConfig.init_data && typeof resolvedConfig.init_data === 'object' && !Array.isArray(resolvedConfig.init_data))
    ? resolvedConfig.init_data
    : {};

  if (refusal) {
    const captured = await captureRefusedStart(db, workflowIdNum, initData);
    throw new Error(captured
      ? `${refusal} (the init_data was captured as that workflow's sample)`
      : refusal);
  }

  const contactId = resolveExecutionContactId({
    explicitContactId,
    initData,
    defaultKey: wfRow.default_contact_id_from,
  });
  // The run's case and appointment (Brands BR6d): the target's own
  // default_*_id_from keys over init_data; with no appointment named there,
  // the enrollment's own (sequence_enrollments.appt_id) — the sequence's
  // messages already speak for that appointment's brand and provider.
  const links = resolveExecutionLinks({
    initData, caseKey: wfRow.default_case_id_from, apptKey: wfRow.default_appt_id_from,
    fallbackApptId: enrollment.appt_id,
  });

  // Capture slice — one-shot init_data capture when armed. 'intercept' is left
  // armed for the step-0 hold in advanceWorkflow.
  if (wfRow.capture_mode === 'capturing') {
    await captureWorkflowInput(db, workflowIdNum, initData);
  }

  // INSERT — fourth workflow_executions creation site (Cookbook §5.21).
  const [result] = await db.query(
    `INSERT INTO workflow_executions
     (workflow_id, contact_id, case_id, appt_id, status, init_data, variables, current_step_number, workflow_version)
     VALUES (?, ?, ?, ?, 'active', ?, ?, 1, ?)`,
    [workflowIdNum, contactId, links.caseId, links.apptId, JSON.stringify(initData), JSON.stringify(initData),
     // Read-once-bind (review D3): stamped from the wfRow SELECT above.
     wfRow.current_version]
  );
  const executionId = result.insertId;

  // Queued start (background-CPU slice, 2026-08) — mirrors
  // actionDispatchers.deliverWorkflow. Previously a detached advanceWorkflow
  // that ran CPU-throttled after the /process-jobs response; now the child
  // execution is handed to the job queue and the next heartbeat (≤60s)
  // advances it request-bound at full CPU. The scheduled job doubles as the
  // crash-durability record. A scheduling failure here throws into this
  // sequence step's own error handling (the step fails loudly instead of
  // silently stranding the child at 'active').
  await scheduleResume(executionId, new Date(), 1, db);

  return {
    workflow_execution_id: executionId,
    contact_id: contactId,
  };
}

/**
 * Look up a prior 'sent' sequence_step_log row for this (enrollment, step_number)
 * carrying a workflow_execution_id in output_data. Used by start_workflow
 * retry-safety.
 *
 * D5 (known gap, intentionally accepted): this check covers process_jobs-level
 * retries — the log row exists by the time a later job claim re-invokes
 * executeStep. It does NOT cover in-loop retries within a single executeStep
 * invocation, because the retry loop runs BEFORE logStep writes. In practice
 * the only work in executeStartWorkflowAction is INSERT + fire-and-forget
 * advance, so a successful INSERT breaks the loop and no in-loop retry can
 * happen; a failed INSERT means no execution row was created, so a retry is
 * safe.
 *
 * @returns {Promise<{workflow_execution_id: number, contact_id: number|null}|null>}
 */
async function findPriorStartWorkflowResult(db, enrollmentId, stepNumber) {
  const [rows] = await db.query(
    `SELECT output_data FROM sequence_step_log
     WHERE enrollment_id = ? AND step_number = ? AND status = 'sent'
     ORDER BY id DESC LIMIT 1`,
    [enrollmentId, stepNumber]
  );
  if (!rows.length) return null;

  let out = rows[0].output_data;
  if (typeof out === 'string') {
    try { out = JSON.parse(out); } catch { return null; }
  }
  if (!out || typeof out !== 'object') return null;
  if (!out.workflow_execution_id) return null;

  return {
    workflow_execution_id: Number(out.workflow_execution_id),
    contact_id: out.contact_id ?? null,
  };
}

// ─────────────────────────────────────────────────────────────
// safeAdvanceToNextStep — wrap advanceToNextStep with wedge-tolerant catch
//
// Why this exists: advanceToNextStep does two things — UPDATE current_step
// on the enrollment, then calculateStepTime + scheduleStepJob for the next
// step. If anything in that second stage throws (Hebcal timeout chain →
// Invalid Date → NOT NULL violation, transient DB blip, etc.) AFTER the
// current step's action has already succeeded and been logged, the
// detached executor in routes/process_jobs.js will catch the exception
// and mark this step's scheduled_jobs row 'failed' — even though the
// action ran cleanly. Worse, the enrollment is left in an "active with
// no future scheduled_jobs row" state with no operator-visible signal
// beyond a failed job buried in history. See enrollment 61 / step 3
// post-mortem (May 2026).
//
// Containing the throw here means:
//   - executeStep returns its real status ('sent'/'skipped'/'failed'-ignored)
//   - process_jobs marks the job 'completed' (action did succeed)
//   - the enrollment's "active + no pending scheduled_jobs row" state
//     is the durable wedge signal the recovery UI keys off of (the
//     "Recover stuck enrollment" buttons in contact.html and the
//     sequences manager)
//   - the wedge is loud in container logs so operators can spot it
//   - and it pages: lib/alerting.js _scanStuckEnrollments opens an
//     'enrollment_stuck' alert for any enrollment left in that state for
//     15 minutes (this path writes no 'failed' log row, so the step-failure
//     scan cannot see it)
//
// Returns the scheduledAt Date on success, null on failure or terminal.
// ─────────────────────────────────────────────────────────────
async function safeAdvanceToNextStep(db, enrollment, completedStep, triggerData, floorDate) {
  try {
    return await advanceToNextStep(db, enrollment, completedStep, triggerData, floorDate);
  } catch (err) {
    console.error(
      `[sequence] WEDGE — advanceToNextStep failed for enrollment=${enrollment.id} ` +
      `after step=${completedStep.step_number}: ${err.message}\n` +
      `Enrollment is still 'active' but no next-step job exists. ` +
      `Use the Recover button in the enrollment detail view to re-schedule. ` +
      `Underlying error stack: ${err.stack}`
    );
    return null;
  }
}

// ─────────────────────────────────────────────────────────────
// executeStep — called by process_jobs when a sequence_step fires
// ─────────────────────────────────────────────────────────────

/**
 * Execute one sequence step.
 * Handles: enrollment check, template condition, fire guard, step condition,
 *          placeholder resolution, action execution, logging, scheduling next step.
 *
 * @param {object} db
 * @param {number} enrollmentId
 * @param {number} stepId
 * @returns {{ status: 'sent'|'skipped'|'failed'|'deferred', reason?, nextScheduledAt?, retryAt? }}
 *          'deferred': the firm is closed. Nothing ran; the caller puts the same
 *          job back at retryAt (routes/process_jobs.js) and every guard runs again.
 *          reason TEMPLATE_CONDITION_ERROR / STEP_CONDITION_ERROR means the
 *          condition could not be evaluated: the enrollment is HELD — still
 *          'active', nothing executed, nothing advanced, no cancel — and the
 *          stuck-enrollment + step-failed alert scans page the operator.
 */
// Resolve the placeholders of a step's action_config — in its string VALUES
// only, never in its keys or its JSON structure.
//
// This used to stringify the whole config, resolve over the JSON text and parse
// the result. A placeholder in a KEY was then resolved too
// ("{{x|default:credential_id}}": 1 became credential_id: 1), a duplicate key
// made that way overrode the real one (last wins), and a "{{" opened in one
// string could close on the "}}" of nested objects and swallow the structure
// between. So what ran was not what the step writers had judged: the
// credential-use gate (lib/credentialUseGate.js) and the promotional-send
// gate read the STORED config. Found in review, 2026-12-25; no live step had
// a placeholder in a key.
//
// Each string leaf is resolved exactly as the whole text was — serialized,
// escape:'json' (so a value carrying a quote cannot break the parse, and a
// |default: literal is decoded once), parsed back — and must come back a
// string; otherwise the reason is reported — and any reported error leaves
// the whole config as written (below).
// A string with no "{{" is not sent to the resolver at all.
async function resolveConfigValues(realDb, config, refs) {
  const unresolved = [];
  const errors = [];
  // One read per row for the whole config, as when it was resolved in one
  // pass: identical SELECTs from different leaves share one result, so a
  // config costs the queries it always did and every leaf sees the same row.
  const reads = new Map();
  const db = Object.create(realDb || null);
  db.query = (sql, params) => {
    if (typeof sql !== 'string' || !/^\s*SELECT\b/i.test(sql)) return realDb.query(sql, params);
    const key = `${sql}\u0000${JSON.stringify(params === undefined ? null : params)}`;
    if (!reads.has(key)) reads.set(key, Promise.resolve(realDb.query(sql, params)));
    return reads.get(key);
  };
  const walk = async (node) => {
    if (typeof node === 'string') {
      if (!node.includes('{{')) return node;
      const r = await resolve({ db, text: JSON.stringify(node), refs, strict: false, escape: 'json' });
      if (r.unresolved && r.unresolved.length) unresolved.push(...r.unresolved);
      if (r.errors && r.errors.length) errors.push(...r.errors);
      let out;
      try { out = JSON.parse(r.text); } catch (err) {
        errors.push(`a value could not be resolved (${err.message})`);
        return node;
      }
      if (typeof out !== 'string') {
        errors.push('a value did not resolve to text');
        return node;
      }
      return out;
    }
    if (Array.isArray(node)) {
      const out = [];
      for (const v of node) out.push(await walk(v));
      return out;
    }
    if (node !== null && typeof node === 'object') {
      const out = {};
      for (const k of Object.keys(node)) {
        // defineProperty: a stored own "__proto__" key stays a plain key.
        Object.defineProperty(out, k, { value: await walk(node[k]), enumerable: true, writable: true, configurable: true });
      }
      return out;
    }
    return node;
  };
  const resolved = await walk(config);
  // A refused placeholder (a secret setting, a blocked column) leaves the WHOLE
  // config as written, as it always did: the step then fails at its function's
  // own boundary instead of sending a message with one raw {{…}} in it.
  return { config: errors.length ? config : resolved, unresolved, errors };
}

async function executeStep(db, enrollmentId, stepId, stepNumber = null) {
  const startTime = Date.now();

  // ── Load enrollment ──
  const [enrollments] = await db.query(
    `SELECT e.*, tv.template_condition AS template_condition, tv.version AS _tv_version,
            t.name AS template_name, t.type AS template_type
     FROM sequence_enrollments e
     JOIN sequence_templates t ON t.id = e.template_id
     LEFT JOIN sequence_template_versions tv
            ON tv.template_id = e.template_id AND tv.version = e.template_version
     WHERE e.id = ?`,
    [enrollmentId]
  );

  if (!enrollments.length) {
    return { status: 'skipped', reason: 'enrollment_not_found' };
  }

  const enrollment = enrollments[0];

  // Versioning (S4): the template condition now comes from the enrollment's
  // PINNED version row — a condition edited on the draft cannot retro-gate
  // runs pinned to the published version. LEFT JOIN + explicit check rather
  // than INNER: a missing metadata row is an invariant breach (migration
  // backfilled v1; ensureDraft/publish maintain it), and it should fail with
  // an accurate reason — not masquerade as 'enrollment_not_found', and not
  // silently run ungated.
  if (enrollment._tv_version == null) {
    // Diagnostics contract (reviews F8 + II.1 + II.2):
    //   step_number — the REAL step number from the job payload when we have
    //     it, 0 only as the "genuinely unknown" sentinel. /recover derives
    //     its resume target as last-logged step_number + 1, so a literal 0
    //     here made recovery RESTART FROM STEP 1 — re-sending already-sent
    //     client messages. (step_number is NOT NULL with no default, and a
    //     single-row explicit-NULL insert errors under ANY sql_mode, which
    //     logStep's catch would swallow — hence non-null always.)
    //   message — in the errorMessage slot (last arg), matching the house
    //     failure pattern; the alert scanner reads l.error_message for the
    //     alert body. skip_reason is for SKIPS — with one sanctioned
    //     exception (2026-10-12): condition-error rows are 'failed' AND
    //     carry a machine-readable skip_reason (TEMPLATE_CONDITION_ERROR /
    //     STEP_CONDITION_ERROR), because /recover keys its target-step
    //     choice on it (condition-error → re-run the SAME step; every other
    //     'failed' row → resume at step+1). The human-facing story still
    //     lives in error_message; skip_reason is never shown.
    await logStep(db, enrollmentId, stepId, Number(stepNumber) || 0, 'failed', null, null, null, null, Date.now() - startTime,
      `template_version_row_missing (template ${enrollment.template_id} v${enrollment.template_version})`);
    return { status: 'failed', reason: 'template_version_row_missing' };
  }

  // Parse JSON fields
  const triggerData = typeof enrollment.trigger_data === 'string'
    ? JSON.parse(enrollment.trigger_data)
    : (enrollment.trigger_data || {});

  const templateCondition = typeof enrollment.template_condition === 'string'
    ? JSON.parse(enrollment.template_condition)
    : enrollment.template_condition;

  // ── Guard 1: enrollment must be active ──
  if (enrollment.status !== 'active') {
    // 0, not null: a single-row explicit-NULL insert into the NOT NULL
    // step_number column errors under ANY sql_mode (review II.4 — this audit
    // row had never actually been written), and logStep swallows the error.
    await logStep(db, enrollmentId, stepId, 0, 'skipped', 'enrollment_not_active', null, null, null, Date.now() - startTime);
    return { status: 'skipped', reason: 'enrollment_not_active' };
  }

  // ── Load step ──
  // Versioning (S4.1): resolve by (template, PINNED version, step_number) —
  // step_number is a queued step's IDENTITY (scheduleStepJob's idempotency
  // key already says so), and published versions are immutable, so the pair
  // is stable for the enrollment's whole life. This is what lets a
  // content-only publish repoint enrollments WITHOUT rewriting queued jobs:
  // the number resolves to the NEW version's row at fire time, closing the
  // claimed-'running' race the old JSON_SET stepId remap could never cover
  // (the remap only saw status='pending'; a job claimed mid-publish executed
  // with a dead stepId and wedged the enrollment silently).
  //
  // stepId remains the fallback for legacy payloads without stepNumber,
  // still scoped to the pinned (template, version) so a stale pointer
  // degrades to the LOGGED failure below — never another version's step.
  const stepNum = Number(stepNumber);
  let steps;
  if (Number.isInteger(stepNum) && stepNum > 0) {
    [steps] = await db.query(
      `SELECT * FROM sequence_steps WHERE template_id = ? AND version = ? AND step_number = ?`,
      [enrollment.template_id, enrollment.template_version, stepNum]
    );
  } else {
    [steps] = await db.query(
      `SELECT * FROM sequence_steps WHERE id = ? AND template_id = ? AND version = ?`,
      [stepId, enrollment.template_id, enrollment.template_version]
    );
  }

  if (!steps.length) {
    // Log it — a wedged enrollment whose only trace is a console line is not
    // diagnosable. This row is what makes the recover route findable.
    // Same diagnostics contract as template_version_row_missing above:
    // non-null step_number (stepNum || 0), message in the errorMessage slot.
    await logStep(db, enrollmentId, stepId, stepNum || 0, 'failed', null, null, null, null, Date.now() - startTime,
      `step_not_found (template ${enrollment.template_id} v${enrollment.template_version}, step_number ${stepNum || 'n/a'}, stepId ${stepId})`);
    return { status: 'failed', reason: 'step_not_found' };
  }

  const step = steps[0];

  // Parse step JSON fields
  if (typeof step.timing        === 'string') step.timing        = JSON.parse(step.timing);
  if (typeof step.action_config === 'string') step.action_config = JSON.parse(step.action_config);
  if (typeof step.condition     === 'string') step.condition     = JSON.parse(step.condition);
  if (typeof step.fire_guard    === 'string') step.fire_guard    = JSON.parse(step.fire_guard);
  if (typeof step.error_policy  === 'string') step.error_policy  = JSON.parse(step.error_policy);

  const scheduledAt = await getJobScheduledAt(db, enrollmentId, step.step_number);

  // ── Guard 2: template-level condition (tri-state) ──
  // pass → proceed. fail → cancel the enrollment, exactly as always.
  // error → HOLD: log a 'failed' row (skip_reason = TEMPLATE_CONDITION_ERROR,
  // operator story + raw error in error_message), execute nothing, advance
  // nothing, cancel nothing, and return. The caller (process_jobs) marks the
  // job completed, so the enrollment sits 'active' with no live step job —
  // the exact shape lib/alerting.js pages on twice: _scanSequences streams
  // the 'failed' log row into an error alert on the next 15-min sweep, and
  // _scanStuckEnrollments opens the enrollment_stuck alert once the wedge is
  // 15 min idle. Repair is /recover (condition-error rows re-target this
  // SAME step, so the condition re-evaluates), cancel, or /recover with
  // skip_held_step. No automatic retry on purpose: the incident class
  // (broken SQL, config mistakes) is deterministic, and a transient DB blip
  // at exactly this point is already covered by the throw-out-of-executeStep
  // → job 'failed' → stuck-enrollment path.
  if (templateCondition) {
    const cond = await checkConditionDetailed(db, templateCondition, triggerData);
    if (cond.outcome === 'error') {
      console.error(`[sequence] Template condition ERRORED for enrollment ${enrollmentId} — holding (no cancel): ${cond.error}`);
      await logStep(db, enrollmentId, stepId, step.step_number, 'failed', TEMPLATE_CONDITION_ERROR, null, null, scheduledAt, Date.now() - startTime,
        conditionErrorMessage('template', cond.error));
      return { status: 'failed', reason: TEMPLATE_CONDITION_ERROR };
    }
    if (cond.outcome === 'fail') {
      console.log(`[sequence] Template condition failed for enrollment ${enrollmentId} — cancelling`);
      await cancelEnrollment(db, enrollmentId, 'condition_failed');
      await logStep(db, enrollmentId, stepId, step.step_number, 'skipped', 'condition_failed', null, null, scheduledAt, Date.now() - startTime);
      return { status: 'skipped', reason: 'condition_failed' };
    }
  }

  // ── Guard 3: fire guard (time-based, skip only) ──
  if (!checkFireGuard(step.fire_guard, triggerData)) {
    await logStep(db, enrollmentId, stepId, step.step_number, 'skipped', 'fire_guard_failed', null, null, scheduledAt, Date.now() - startTime);
    await safeAdvanceToNextStep(db, enrollment, step, triggerData, scheduledAt);
    return { status: 'skipped', reason: 'fire_guard_failed' };
  }

  // ── Guard 4: step-level condition (tri-state) ──
  // pass → proceed. fail → skip this step and advance, exactly as always.
  // error → HOLD, same as Guard 2 (no skip, no advance, no action): an
  // unevaluated skip-gate is as dangerous as an unevaluated cancel-gate — a
  // silently-skipped step could be a legal deadline reminder. Same alerting
  // and repair story as Guard 2 above.
  if (step.condition) {
    const cond = await checkConditionDetailed(db, step.condition, triggerData);
    if (cond.outcome === 'error') {
      console.error(`[sequence] Step condition ERRORED for step ${step.step_number} — holding (no skip): ${cond.error}`);
      await logStep(db, enrollmentId, stepId, step.step_number, 'failed', STEP_CONDITION_ERROR, null, null, scheduledAt, Date.now() - startTime,
        conditionErrorMessage('step', cond.error));
      return { status: 'failed', reason: STEP_CONDITION_ERROR };
    }
    if (cond.outcome === 'fail') {
      console.log(`[sequence] Step condition failed for step ${step.step_number} — skipping`);
      await logStep(db, enrollmentId, stepId, step.step_number, 'skipped', 'step_condition_failed', null, null, scheduledAt, Date.now() - startTime);
      await safeAdvanceToNextStep(db, enrollment, step, triggerData, scheduledAt);
      return { status: 'skipped', reason: 'step_condition_failed' };
    }
  }

  // ── Resolve placeholders in action_config ──
  const refs            = buildRefsForStep(triggerData, enrollment.contact_id);
  let   resolvedConfig  = step.action_config;
  let   unresolved      = [];     // placeholders that stay literal in what runs
  let   resolutionError = null;   // the whole config ran unresolved

  try {
    const resolveResult = await resolveConfigValues(db, step.action_config, refs);
    resolvedConfig     = resolveResult.config;

    if (resolveResult.unresolved.length) {
      console.warn(`[sequence] Step ${step.step_number}: unresolved placeholders:`, resolveResult.unresolved);
      unresolved = resolveResult.unresolved;
    }
    if (resolveResult.errors && resolveResult.errors.length) {
      // e.g. a {{setting.X}} naming a secret — the config runs unresolved and
      // fails at the function's own boundary; this line says why.
      console.error(`[sequence] Step ${step.step_number}: placeholder errors:`, resolveResult.errors);
      resolutionError = resolveResult.errors.join('; ');
    }
  } catch (err) {
    console.error(`[sequence] Placeholder resolution failed for step ${step.step_number}:`, err.message);
    resolutionError = err.message;
    // Continue with unresolved config rather than failing the step
  }

  // ── The firm is closed, or keeps a quiet day, or it is night ──
  // A step about a coming appointment goes on a quiet day and, when it must
  // wait, goes as soon as the firm reopens — unless the appointment is by then
  // over. Any other step waits for the next allowed day at the same hour. At
  // night only a step whose hour is counted from the appointment's own goes.
  const byAppt = String(step.timing?.type || '').startsWith('before_appt');
  const reminder = enrollment.template_type === 'pre_appt' || byAppt;
  const held = await sendGate.beforeStep(db, {
    fn: resolvedConfig?.function_name, params: resolvedConfig?.params, reminder, nightToo: reminder && !byAppt,
    before: reminder ? triggerData.appt_time || null : null, how: reminder ? 'reopen' : 'next_day',
  });
  if (held && !held.skip && held.state !== 'unknown'
    && await sendsBefore(db, enrollment, step.step_number, triggerData, scheduledAt, held.until).catch((err) => {
      console.error(`[sequence] Enrollment ${enrollmentId}: could not look past step ${step.step_number} (it waits): ${err.message}`);
      return false;
    })) held.skip = true;
  if (held && !held.skip) {
    console.log(`[sequence] Step ${step.step_number} of enrollment ${enrollmentId} put off until ${held.until.toISOString()} — ${sendGate.why(held)}`);
    return { status: 'deferred', reason: 'firm_closed', retryAt: held.until };
  }
  if (held) {
    await logStep(db, enrollmentId, stepId, step.step_number, 'skipped', 'firm_closed', resolvedConfig, null, scheduledAt, Date.now() - startTime);
    await safeAdvanceToNextStep(db, enrollment, step, triggerData, scheduledAt);
    return { status: 'skipped', reason: 'firm_closed' };
  }

  // The send function asks again for itself: tell it this is a reminder.
  const runConfig = reminder && sendGate.STEP_SENDS.includes(resolvedConfig?.function_name)
    ? { ...resolvedConfig, params: { ...resolvedConfig.params, _send_purpose: 'reminder' } }
    : resolvedConfig;

  // ── Execute action ──
  const policy     = step.error_policy || { strategy: 'ignore' };
  const strategy   = policy.strategy   || 'ignore';
  const maxRetries = Number(policy.max_retries)    || 0;
  const backoffSec = Number(policy.backoff_seconds) || 5;

  let   rawResult;
  let   actionError;
  let   optOutRefusal = null;
  let   attempt = 1;

  while (true) {
    try {
      if (step.action_type === 'webhook') {
        // Slice 3.3 — first-class webhook, via lib/webhookExecutor's shared
        // credential injection. executeJob's webhook path now calls the SAME
        // helper, so it injects credentials too and honours timeout_ms (30s
        // default, 120s cap); this comment used to claim otherwise, and that
        // stale claim is what led one planner to exclude webhook steps from
        // Casey authoring on a false premise. The remaining reason this branch
        // exists is the config SHAPE: sequences carry it flat in action_config.
        rawResult = await executeWebhookAction(db, resolvedConfig, step.action_config);
      } else if (step.action_type === 'start_workflow') {
        // Slice 3.3 — first-class workflow start. Retry-safe via
        // findPriorStartWorkflowResult.
        rawResult = await executeStartWorkflowAction(db, enrollmentId, step, enrollment, resolvedConfig);
      } else {
        // sms / email / task / internal_function — all routed through
        // executeJob as internal_function. (The old fossil 'webhook' and
        // 'custom_code' dispatch branches here were unreachable: the
        // sequence_steps.action_type enum did not include those values.
        // Removed in Slice 3.3 — 'webhook' is now handled above with the
        // credential-injecting path, and 'custom_code' was never wired in
        // at any layer.)
        // `type` goes LAST: it is the executor's dispatch selector, and with
        // the spread last an action_config carrying its own `type` key won the
        // override — a step whose action_type says `sms` could run
        // `custom_code` in the vm or take the webhook path. The save-time guard
        // in routes/sequences.js rejects such a key; this ordering means even a
        // row written around the route cannot redirect the dispatch.
        const jobData = {
          ...runConfig,
          type: 'internal_function'
        };
        rawResult = await executeJob({ data: jobData }, db);
      }
      break;
    } catch (err) {
      // Opt-out refusal (ruling 2026-10-27): deterministic — no retry.
      if (isOptOutRefusal(err)) { optOutRefusal = err; break; }
      actionError = err.message;
      if (attempt > maxRetries) break;
      await new Promise(r => setTimeout(r, backoffSec * 1000 * attempt));
      attempt++;
    }
  }

  const duration = Date.now() - startTime;

  // ── Recipient opted out → SKIP and advance, whatever the error policy ──
  // Not 'failed': it is expected behaviour, so the error sweep (which reads
  // only 'failed' rows) must not page, and abort must not cancel the rest of
  // the enrollment (an SMS opt-out leaves the email and task steps standing).
  // The refusal text rides in error_message so the history shows who and why.
  if (optOutRefusal) {
    console.log(`[sequence] Step ${step.step_number} skipped — recipient opted out`);
    await logStep(db, enrollmentId, stepId, step.step_number, 'skipped', RECIPIENT_OPTED_OUT, resolvedConfig, null, scheduledAt, duration, optOutRefusal.message);
    await safeAdvanceToNextStep(db, enrollment, step, triggerData, scheduledAt);
    return { status: 'skipped', reason: RECIPIENT_OPTED_OUT };
  }

  if (actionError && attempt > maxRetries) {
    const shouldAbort = strategy === 'abort' || strategy === 'retry_then_abort';

    await logStep(db, enrollmentId, stepId, step.step_number, 'failed', null, resolvedConfig, null, scheduledAt, duration, actionError);

    if (shouldAbort) {
      await cancelEnrollment(db, enrollmentId, `step_${step.step_number}_failed`);
      return { status: 'failed', reason: 'action_failed_abort' };
    }

    // ignore / retry_then_ignore → log and continue
    console.log(`[sequence] Step ${step.step_number} failed (ignored), advancing`);
    await safeAdvanceToNextStep(db, enrollment, step, triggerData, scheduledAt);
    return { status: 'failed', reason: 'action_failed_ignored' };
  }

  // ── Success ──
  await logStep(db, enrollmentId, stepId, step.step_number, 'sent', null, resolvedConfig, rawResult, scheduledAt, duration);

  const nextScheduledAt = await safeAdvanceToNextStep(db, enrollment, step, triggerData, scheduledAt);

  if (unresolved.length || resolutionError) {
    await _alertUnresolvedPlaceholders(db, { enrollment, step, unresolved, resolutionError });
  }

  return {
    status:         'sent',
    nextScheduledAt: nextScheduledAt?.toISOString() || null,
  };
}

/**
 * A step RAN with a literal {{...}} still in its config. Alert, never block
 * (Fred's ruling 2026-12-22): the message may be a deadline reminder, and one
 * with a hole in it beats none. Only the 'sent' path calls this — a failed
 * step already pages through lib/alerting.js _scanSequences.
 * Placeholder names only, never the resolved text (client data).
 */
async function _alertUnresolvedPlaceholders(db, { enrollment, step, unresolved, resolutionError }) {
  const names = [...new Set(unresolved)];
  const what = names.length
    ? `Not filled in: ${names.join(', ')}.`
    : 'None of its placeholders were filled in.';
  const alerting = require('./alerting');  // lazy — alert() never throws
  await alerting.alert(db, {
    source:    'sequence',
    kind:      'unresolved_placeholder',
    group_key: `seq_unresolved:${enrollment.template_id}:${step.step_number}`,
    severity:  'error',
    title:     `Sequence ${enrollment.template_id} (${enrollment.template_name}) step ${step.step_number} ran with an unfilled placeholder`,
    message:   `Enrollment ${enrollment.id}, contact #${enrollment.contact_id}. ${what}` +
               `${resolutionError ? ` Error: ${resolutionError}.` : ''} The step was NOT held back, so the ` +
               `recipient may have seen the raw {{...}} text. Fill the missing data or add |default: to the step.`,
    context:   {
      enrollment_id: enrollment.id, template_id: enrollment.template_id,
      template_version: enrollment.template_version, step_number: step.step_number,
      contact_id: enrollment.contact_id, unresolved: names,
    },
    ref_table: 'sequence_enrollments',
    ref_id:    enrollment.id,
  });
}

// ─────────────────────────────────────────────────────────────
// scheduleFromStep — find the next placeable step and schedule it
//
// Walks forward from `startStepNumber`, skipping any step whose timing can't
// be placed right now (calculateStepTime returns null — see before_appt /
// before_appt_fixed). Each skipped step is logged 'skipped'/'unschedulable'
// and current_step is advanced past it. The first step that DOES place gets a
// scheduled_jobs row and current_step points at it. If no step places, the
// enrollment is completed.
//
// This is the single scheduling entry point shared by enrollment (first step),
// advanceToNextStep (subsequent steps) and the operator recover route
// (POST /sequences/enrollments/:id/recover), so the "drop the steps whose
// runway is gone, keep the ones that still fit" behavior is identical in all
// three.
//
// NOTE on errors vs skips: only a null return from calculateStepTime is a
// "skip" signal. A THROW (e.g. malformed timing, missing appt_time on an
// appt-scoped step) still propagates — that's a real config error, and the
// caller handles it loudly: safeAdvanceToNextStep keeps the recoverable wedge,
// and the enroll site (_enrollWithTemplate) cancels the row it just inserted
// and throws SCHEDULING_FAILED. We do not
// swallow throws as skips, or genuine misconfigurations would vanish silently.
//
// @returns {Date|null} scheduledAt of the placed step, or null if none placed
//                      (enrollment completed).
// ─────────────────────────────────────────────────────────────
async function scheduleFromStep(db, enrollment, startStepNumber, triggerData, floorDate, { retryUnknown = true } = {}) {
  // Versioning (2026-08): the walk reads the enrollment's PINNED template
  // version. `enrollment` here is sometimes a real sequence_enrollments row
  // (executeStep's e.* join) and sometimes a hand-built context object
  // (_enrollWithTemplate's enrollmentCtx) — audit class CONTEXT-CONSTRUCTION.
  // Fail-loud on purpose (review D6): a context object missing
  // template_version would otherwise bind undefined, match zero rows, and
  // silently complete the enrollment at step 1. Guard chosen over a
  // signature change: identical runtime loudness, five fewer churned call
  // sites (deliberate divergence from the review's prescription).
  const version = enrollment.template_version;
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`scheduleFromStep: enrollment.template_version must be a positive integer (got ${JSON.stringify(version)}) — every enrollment/context object must carry the pinned version`);
  }
  // Floor = the timeline position already reached (prior scheduled step's
  // time, or enrollment time for step 1). Passed to calculateStepTime so
  // appt-anchored steps skip only when behind this floor, not behind "now".
  const floor = floorDate ? new Date(floorDate) : new Date();
  // Cap the walk at total_steps+1 so a pathological all-null template can't
  // loop unbounded.
  const cap = (Number(enrollment.total_steps) || 0) + 2;
  let stepNumber = startStepNumber;

  for (let guard = 0; guard < cap; guard++) {
    const [rows] = await db.query(
      `SELECT * FROM sequence_steps WHERE template_id = ? AND version = ? AND step_number = ?`,
      [enrollment.template_id, version, stepNumber]
    );

    if (!rows.length) {
      // No step at this number — sequence is exhausted. Complete it, leaving
      // current_step on the last real step (stepNumber - 1).
      await db.query(
        `UPDATE sequence_enrollments
         SET status = 'completed', current_step = ?, completed_at = NOW(), updated_at = NOW()
         WHERE id = ?`,
        [Math.max(stepNumber - 1, 1), enrollment.id]
      );
      console.log(`[sequence] Enrollment ${enrollment.id} completed (no further placeable steps)`);
      return null;
    }

    const step = rows[0];
    if (typeof step.timing === 'string') step.timing = JSON.parse(step.timing);

    let scheduledAt;
    try {
      scheduledAt = await calculateStepTime(step.timing, triggerData, new Date(), floor);
    } catch (err) {
      // Nobody can say which days the firm works: not a fault of this sequence.
      // Keep the enrollment and ask again shortly.
      if (err.code !== CLOSED_DAYS_UNKNOWN || !retryUnknown) throw err;
      const again = new Date(Date.now() + CLOSED_DAYS_RETRY_MS);
      await db.query(`UPDATE sequence_enrollments SET current_step = ?, updated_at = NOW() WHERE id = ?`, [stepNumber, enrollment.id]);
      await scheduleStepJob(db, enrollment.id, step, again, floor);
      console.warn(`[sequence] Enrollment ${enrollment.id} step ${stepNumber}: ${err.message} — its time is chosen again at ${again.toISOString()}`);
      return again;
    }

    if (scheduledAt === null) {
      // Window gone / no valid slot — skip this step and advance.
      await db.query(
        `UPDATE sequence_enrollments SET current_step = ?, updated_at = NOW() WHERE id = ?`,
        [stepNumber, enrollment.id]
      );
      await logStep(db, enrollment.id, step.id, stepNumber, 'skipped', 'unschedulable', null, null, null, 0);
      console.log(`[sequence] Enrollment ${enrollment.id} step ${stepNumber} unschedulable (window passed) — skipping`);
      stepNumber += 1;
      continue;
    }

    // Placeable — point current_step here and schedule the job.
    await db.query(
      `UPDATE sequence_enrollments SET current_step = ?, updated_at = NOW() WHERE id = ?`,
      [stepNumber, enrollment.id]
    );
    await scheduleStepJob(db, enrollment.id, step, scheduledAt);
    return scheduledAt;
  }

  // Cap hit (all-null template) — complete defensively.
  await db.query(
    `UPDATE sequence_enrollments
     SET status = 'completed', current_step = ?, completed_at = NOW(), updated_at = NOW()
     WHERE id = ?`,
    [Math.max(stepNumber - 1, 1), enrollment.id]
  );
  console.warn(`[sequence] Enrollment ${enrollment.id} completed after skip-cap — no step placed`);
  return null;
}

// ─────────────────────────────────────────────────────────────
// advanceToNextStep — schedule the next placeable step after a completed one
// (thin wrapper over scheduleFromStep, preserved as the call site used by
//  safeAdvanceToNextStep / executeStep).
// ─────────────────────────────────────────────────────────────

/**
 * A step is about to wait until `until`. Is there a later message to the
 * client, timed by the appointment, that would go before then? Waiting would push it out: a step
 * goes only after the one before it, and a time that has passed is skipped. A
 * client who books at 10 PM for 10 AM would get the welcome text at 9 and never
 * the reminder due at 8. So the waiting step is the one passed over.
 */
async function sendsBefore(db, enrollment, stepNumber, triggerData, floor, until) {
  if (!triggerData.appt_time) return false;
  const [steps] = await db.query(
    'SELECT * FROM sequence_steps WHERE template_id = ? AND version = ? AND step_number > ? ORDER BY step_number',
    [enrollment.template_id, enrollment.template_version, stepNumber]);
  const obj = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
  let reached = new Date();   // the time the steps in between take us to
  for (const s of steps) {
    const timing = obj(s.timing);
    if (!String(timing?.type || '').startsWith('before_appt')) {
      reached = await calculateStepTime(timing, triggerData, reached, floor);
      continue;
    }
    const due = await calculateStepTime(timing, triggerData, new Date(), floor);
    if (!due || due >= until || due < reached) continue;
    const at = new Date(Math.max(due, Date.now()));
    const config = obj(s.action_config), params = config?.params;
    if (!sendGate.STEP_SENDS.includes(config?.function_name) || await sendGate.isStaff(db, params?.to)) continue;
    if (!checkFireGuard(obj(s.fire_guard), triggerData, at)) continue;
    if (s.condition && (await checkConditionDetailed(db, obj(s.condition), triggerData)).outcome !== 'pass') continue;
    // One that would wait as well is no reason to drop this one.
    if (!await sendGate.beforeStep(db, { fn: config.function_name, params, reminder: true, before: triggerData.appt_time, now: at })) return true;
  }
  return false;
}

/**
 * A job left by scheduleFromStep while the firm's working days were unknown:
 * choose the step's time now. Still unknown → { status: 'deferred', retryAt },
 * the same job again (routes/process_jobs.js).
 */
async function placeStep(db, enrollmentId, stepNumber, placeFrom) {
  const [[e]] = await db.query('SELECT * FROM sequence_enrollments WHERE id = ?', [enrollmentId]);
  if (!e || e.status !== 'active') return { status: 'skipped', reason: 'enrollment_not_active' };
  // This job run a second time after a crash: the step was placed, and has gone.
  const [[done]] = await db.query('SELECT 1 AS x FROM sequence_step_log WHERE enrollment_id = ? AND step_number = ? LIMIT 1', [enrollmentId, stepNumber]);
  if (done || Number(e.current_step) > Number(stepNumber)) return { status: 'skipped', reason: 'already_placed' };
  const triggerData = typeof e.trigger_data === 'string' ? JSON.parse(e.trigger_data) : (e.trigger_data || {});
  try {
    const at = await scheduleFromStep(db, e, stepNumber, triggerData, new Date(placeFrom), { retryUnknown: false });
    return { status: 'placed', nextScheduledAt: at };
  } catch (err) {
    if (err.code !== CLOSED_DAYS_UNKNOWN) throw err;
    return { status: 'deferred', reason: 'closed_days_unknown', retryAt: new Date(Date.now() + CLOSED_DAYS_RETRY_MS) };
  }
}

async function advanceToNextStep(db, enrollment, completedStep, triggerData, floorDate) {
  return scheduleFromStep(db, enrollment, completedStep.step_number + 1, triggerData, floorDate);
}

// ─────────────────────────────────────────────────────────────
// cancelSequences
// ─────────────────────────────────────────────────────────────

/**
 * Cancel all active enrollments of a given type for a contact.
 * Also deletes any pending scheduled_jobs for those enrollments.
 *
 * Call this from: new appointment booked, appointment attended,
 *                 incoming SMS/email, manual override.
 *
 * @param {object} db
 * @param {number} contactId
 * @param {string} templateType   — e.g. 'no_show'. Pass null to cancel ALL types.
 * @param {string} reason         — logged in cancel_reason column
 * @returns {{ cancelled: number }}
 */
async function cancelSequences(db, contactId, templateType, reason = 'manual') {
  // Find active enrollments
  let query  = `SELECT e.id FROM sequence_enrollments e
                JOIN sequence_templates t ON t.id = e.template_id
                WHERE e.contact_id = ? AND e.status = 'active'`;
  const params = [contactId];

  if (templateType) {
    query += ` AND t.type = ?`;
    params.push(templateType);
  }

  const [enrollments] = await db.query(query, params);
  if (!enrollments.length) return { cancelled: 0 };

  const ids = enrollments.map(e => e.id);

  // Cancel enrollments
  await db.query(
    `UPDATE sequence_enrollments
     SET status = 'cancelled', cancel_reason = ?, updated_at = NOW()
     WHERE id IN (?)`,
    [reason, ids]
  );

  // TODO: remove ~1 week after cutover once old-system no-shows are cleared
  if (templateType === 'no_show') {
    await db.query(
      `UPDATE appts SET appt_status = 'Canceled'
       WHERE appt_client_id = ? AND appt_status = 'No Show'`,
      [contactId]
    );
  }
  
  // Cancel pending/running scheduled jobs for these enrollments.
  // Mark as 'cancelled' rather than deleting — preserves audit trail.
  // Running jobs are mid-execution; they will check enrollment.status on completion
  // and exit cleanly since status is now 'cancelled'.
  const [cancelResult] = await db.query(
    `UPDATE scheduled_jobs
     SET status = 'cancelled', updated_at = NOW()
     WHERE sequence_enrollment_id IN (?)
       AND status IN ('pending', 'running')`,
    [ids]
  );

  console.log(`[sequence] Cancelled ${ids.length} enrollment(s) for contact ${contactId} (type: ${templateType || 'all'}, reason: ${reason}). Cancelled ${cancelResult.affectedRows} pending jobs.`);

  return { cancelled: ids.length };
}

// ─────────────────────────────────────────────────────────────
// cancelEnrollment — cancel a single enrollment
// ─────────────────────────────────────────────────────────────

async function cancelEnrollment(db, enrollmentId, reason) {
  await db.query(
    `UPDATE sequence_enrollments
     SET status = 'cancelled', cancel_reason = ?, updated_at = NOW()
     WHERE id = ?`,
    [reason, enrollmentId]
  );

  await db.query(
    `UPDATE scheduled_jobs
     SET status = 'cancelled', updated_at = NOW()
     WHERE sequence_enrollment_id = ? AND status IN ('pending', 'running')`,
    [enrollmentId]
  );

  console.log(`[sequence] Enrollment ${enrollmentId} cancelled: ${reason}`);
}

// ─────────────────────────────────────────────────────────────
// cancelByApptId — cancel every active enrollment tied to an appt
//
// Called by apptService.cancelApptAutomation. Called from appt
// status-change paths (markAttended, markNoShow, cancelAppt, rescheduleAppt)
// to tear down sequences whose continued execution no longer makes sense.
//
// Looks up enrollments via the indexed appt_id column (NOT JSON_EXTRACT),
// then delegates each cancellation to cancelEnrollment to preserve the
// existing job-cancellation + log behavior.
// ─────────────────────────────────────────────────────────────

/**
 * Cancel all active sequence enrollments associated with a given appointment.
 *
 * @param {object} db
 * @param {number} apptId
 * @param {string} reason   — written to sequence_enrollments.cancel_reason
 * @returns {{ cancelled: number, enrollmentIds: number[] }}
 */
async function cancelByApptId(db, apptId, reason = 'manual') {
  if (!apptId) return { cancelled: 0, enrollmentIds: [] };

  const [rows] = await db.query(
    `SELECT id FROM sequence_enrollments
     WHERE appt_id = ? AND status = 'active'`,
    [apptId]
  );

  if (!rows.length) return { cancelled: 0, enrollmentIds: [] };

  const ids = [];
  for (const r of rows) {
    try {
      await cancelEnrollment(db, r.id, reason);
      ids.push(r.id);
    } catch (err) {
      console.error(`[sequence] cancelByApptId(${apptId}): cancelEnrollment ${r.id} threw:`, err.message);
    }
  }

  console.log(
    `[sequence] cancelByApptId(${apptId}): cancelled ${ids.length}/${rows.length} enrollment(s), reason: ${reason}`
  );
  return { cancelled: ids.length, enrollmentIds: ids };
}

// ─────────────────────────────────────────────────────────────
// logStep
// ─────────────────────────────────────────────────────────────

async function logStep(db, enrollmentId, stepId, stepNumber, status, skipReason, resolvedConfig, outputData, scheduledAt, durationMs, errorMessage) {
  try {
    await db.query(
      `INSERT INTO sequence_step_log
       (enrollment_id, step_id, step_number, status, skip_reason,
        action_config_resolved, output_data, error_message,
        duration_ms, scheduled_at, executed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [
        enrollmentId,
        stepId,
        stepNumber,
        status,
        skipReason || null,
        resolvedConfig ? JSON.stringify(resolvedConfig) : null,
        outputData    ? JSON.stringify(outputData)      : null,
        errorMessage  || null,
        durationMs    || 0,
        scheduledAt   || null,
      ]
    );
  } catch (err) {
    // Log failure should never crash the step — just warn
    console.error(`[sequence] Failed to write step log for enrollment ${enrollmentId}:`, err.message);
  }
}

// ─────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────

// ── Enrollment duplicate fence (A18.4a) ──
//
// MySQL GET_LOCK is SESSION-scoped, so the lock, the duplicate check, the
// INSERT and the release must all run on ONE connection. pool.query hops
// connections per statement — a lock taken through it fences nothing. A pool
// (anything with getConnection) is asked for a pinned connection; a caller
// that already hands in a single connection is locked on that one.
//
// Caveat for that second shape: if the connection is inside an open
// transaction, the INSERT is not visible to other sessions until COMMIT, which
// happens AFTER the lock is released — the fence then narrows the race rather
// than closing it. No caller does this today (every enroll caller passes the
// pool: req.db, the job executor's db, apptService / esign post-commit).
//
// Wait: ENROLL_LOCK_WAIT_SECONDS. The span it guards is two indexed
// statements, so a healthy holder releases in milliseconds; a wait this long
// means the holder is stuck, and failing closed (ENROLL_BUSY, nothing
// inserted) beats queueing the request. GET_LOCK returning 0 (timed out) or
// NULL (error / killed) are both refusals — never a fall-through to an
// unfenced check.
const ENROLL_LOCK_WAIT_SECONDS = 5;

/**
 * Deterministic per-identity lock BASE — the same identity the duplicate
 * check uses: (template, contact, appt_id, signing_request_id), with an
 * absent id written 0. It keeps its own 64-character rule (the base string
 * is unchanged since before T5): an over-long one (only a malformed contact
 * id could produce it) is hashed rather than truncated, so two identities
 * can never alias into one lock.
 * The lock taken is lib/dbLock's '<base>:<DATABASE()>' (hashed there in turn
 * when that passes 64).
 */
function enrollLockName(templateId, contactId, apptId, signingRequestId) {
  const name = `seq_enroll_${templateId}_${contactId}_${apptId || 0}_${signingRequestId || 0}`;
  if (name.length <= 64) return name;
  return 'seq_enroll_h_' + require('crypto').createHash('sha1').update(name).digest('hex');
}

async function _withEnrollLock(db, lockName, fn) {
  const pooled = typeof db.getConnection === 'function';
  const conn = pooled ? await db.getConnection() : db;
  let lock = null;
  let releaseFailed = false;
  try {
    // Per database (lib/dbLock, Tenancy T5): '<lockName>:<DATABASE()>' — a
    // duplicate enrollment sends twice.
    try {
      lock = await dbLock.acquire(conn, lockName, ENROLL_LOCK_WAIT_SECONDS,
        { alias: 'got' });
    } catch (err) {
      if (err && err.dbLockMayBeHeld) releaseFailed = true;
      throw err;
    }
    if (!lock.granted) {
      const busy = new Error(
        `Another enrollment for the same contact and sequence is in progress ` +
        `(lock ${lockName} not granted within ${ENROLL_LOCK_WAIT_SECONDS}s) — nothing was enrolled; try again shortly`
      );
      busy.code = 'ENROLL_BUSY';
      throw busy;
    }
    return await fn(conn);
  } finally {
    if (lock && lock.held.length) {
      try {
        await dbLock.release(conn, lock);
      } catch (err) {
        releaseFailed = true;
        console.error(`[sequence] RELEASE_LOCK(${lockName}) failed — discarding the connection:`, err.message);
      }
    }
    // A pooled session that may still hold the lock is destroyed, never
    // returned: closing the session is what releases a user lock, and a
    // pooled holder would turn every later enroll for this identity into
    // ENROLL_BUSY.
    if (pooled) {
      if (releaseFailed) conn.destroy(); else conn.release();
    }
  }
}

/**
 * The first step of a just-inserted enrollment could not be scheduled.
 * Cancel THIS row (status 'cancelled', cancel_reason 'scheduling failed: …'
 * bounded to the varchar(200) column), record an error alert, and return the
 * SCHEDULING_FAILED error for the caller to throw.
 *
 * Why cancel rather than leave it 'active': the caller has already been told
 * the enroll failed, and an active row with no job blocks every re-enrollment
 * for this identity through the duplicate guard (enroll_sequence with
 * skip_if_enrolled even reports that wedge as success). A cancelled row is a
 * queryable record; a retry, once the cause is fixed, enrolls cleanly.
 *
 * Why an alert: the 'active + no job' shape used to page through
 * _scanStuckEnrollments, and some callers only log the throw
 * (apptService's reminder enrollments). Cancelling removes the row from that
 * scan, so the page is kept here. Severity 'error': nothing about it
 * self-heals — the row is cancelled and nobody retries it.
 *
 * If the cancel write itself fails the original failure is still reported
 * (cancelled:false) and the row stays active with no job — the old wedge,
 * which the stuck-enrollment scan still pages and Recover still repairs.
 */
async function _cancelUnscheduledEnrollment(db, { enrollmentId, template, contactId, schedErr }) {
  const cause = schedErr && schedErr.message ? schedErr.message : String(schedErr);
  const reason = Array.from(`scheduling failed: ${cause}`).slice(0, 200).join('');
  // Guarded on 'active': a row someone else already cancelled (or the walk
  // completed) keeps its own status and reason.
  let cancelled = false;
  let writeFailed = false;
  try {
    const [res] = await db.query(
      `UPDATE sequence_enrollments
          SET status = 'cancelled', cancel_reason = ?, updated_at = NOW()
        WHERE id = ? AND status = 'active'`,
      [reason, enrollmentId]
    );
    cancelled = !!(res && res.affectedRows > 0);
  } catch (cancelErr) {
    writeFailed = true;
    console.error(`[sequence] enrollment ${enrollmentId}: cancelling after a scheduling failure ALSO failed — it stays active with no job:`, cancelErr.message);
  }
  console.error(`[sequence] enrollment ${enrollmentId} in "${template.name}": first step could not be scheduled (${cause})${cancelled ? ' — cancelled' : ''}`);

  if (cancelled) {
    const alerting = require('./alerting');  // lazy — alert() never throws
    await alerting.alert(db, {
      source:    'sequence',
      kind:      'enrollment_schedule_failed',
      group_key: `seq_enroll_sched:${template.id}`,
      severity:  'error',
      title:     `Sequence ${template.id} (${template.name}) enrollment ${enrollmentId} cancelled — its first step could not be scheduled`,
      message:   `Contact #${contactId} was not enrolled: ${cause}. The enrollment row was cancelled ` +
                 `(cancel_reason "scheduling failed: …"), so nothing will send. Fix the step's timing or the ` +
                 `trigger data, then enroll again.`,
      context:   { enrollment_id: enrollmentId, template_id: template.id, contact_id: contactId },
      ref_table: 'sequence_enrollments',
      ref_id:    enrollmentId,
    });
  }

  const err = new Error(
    `Enrollment #${enrollmentId} in "${template.name}" was created but its first step could not be scheduled: ${cause} — ` +
    (cancelled
      ? 'the enrollment was cancelled; fix the cause and enroll again'
      : writeFailed
        ? 'the enrollment could not be cancelled and is still active with no scheduled step; recover or cancel it'
        : 'the enrollment was no longer active (cancelled or completed elsewhere)')
  );
  err.code = 'SCHEDULING_FAILED';
  err.enrollment_id = enrollmentId;
  err.cancelled = cancelled;
  err.cause = schedErr;
  return err;
}

/**
 * Shared helper: given a loaded template row, load steps, guard against
 * duplicates, create the enrollment row, and schedule the first step.
 *
 * Used by both enrollContact (type-cascade) and enrollContactByTemplateId
 * (direct-by-id). Template lookup and active-check are the callers' job —
 * this helper assumes `template` is the one we intend to enroll in.
 *
 * @private
 */
async function _enrollWithTemplate(db, contactId, template, triggerData) {
  // Capture slice — one-shot capture of trigger_data, mirroring the
  // workflows/hooks pattern. `template` rows arrive via SELECT * from both
  // callers, so capture_mode is always present. Captured at ingress (before
  // the duplicate-enrollment guard): a dup-rejected enrollment still shows
  // the author what real trigger_data looks like, which is the point.
  // Guarded UPDATE = race-free one-shot; failures never break enrollment.
  if (template.capture_mode === 'capturing') {
    try {
      await db.query(
        `UPDATE sequence_templates
            SET captured_input = ?,
                captured_at    = NOW(),
                capture_mode   = 'off'
          WHERE id = ? AND capture_mode = 'capturing'`,
        [JSON.stringify(triggerData ?? {}), template.id]
      );
    } catch (err) {
      console.warn(`[SEQ CAPTURE] capture failed for template ${template.id}:`, err.message);
    }
  }

  // ── Load steps ──
  // Versioning: read the version ONCE and bind it as a literal to BOTH the
  // step load and the enrollment INSERT below (review D3). This function runs
  // with no transaction (the duplicate check + INSERT hold a session lock on
  // one pinned connection — the fence below — but still autocommit; the
  // version read and step load stay on the pool), so a publish landing between the two
  // statements must not be able to split them across versions: total_steps,
  // the stamped template_version, and the first scheduled stepId all derive
  // from this one value. (The benign residue: enrolling on the version that
  // was current a moment before a publish — coherent, since published
  // versions are immutable.)
  //
  // FAIL-LOUD (S4): this is the single funnel both enroll paths pass through,
  // so it is also the never-published refusal (review D4a for sequences). The
  // old `|| 1` fallback would have silently enrolled a v0 template onto v1 —
  // which post-S4 is the DRAFT.
  const templateVersion = Number(template.current_version);
  if (!Number.isInteger(templateVersion) || templateVersion < 1) {
    // err.code (A18.4a): POST /sequences/enroll answers it 409 by code.
    const neverErr = new Error(`enroll: sequence template #${template.id} has never been published — publish it before enrolling`);
    neverErr.code = 'NEVER_PUBLISHED';
    throw neverErr;
  }
  const [steps] = await db.query(
    `SELECT * FROM sequence_steps WHERE template_id = ? AND version = ?
     ORDER BY step_number ASC`,
    [template.id, templateVersion]
  );

  if (!steps.length) {
    const emptyErr = new Error(`Sequence template "${template.name}" has no steps`);
    emptyErr.code = 'EMPTY_SEQUENCE';
    throw emptyErr;
  }

  // Parse JSON columns
  steps.forEach(s => {
    if (typeof s.timing       === 'string') s.timing       = JSON.parse(s.timing);
    if (typeof s.action_config=== 'string') s.action_config= JSON.parse(s.action_config);
    if (typeof s.condition    === 'string') s.condition    = JSON.parse(s.condition);
    if (typeof s.fire_guard   === 'string') s.fire_guard   = JSON.parse(s.fire_guard);
    if (typeof s.error_policy === 'string') s.error_policy = JSON.parse(s.error_policy);
  });

    // ── Guard: prevent duplicate active enrollments ──
  // For appt-scoped sequences (trigger_data.appt_id present), "duplicate"
  // means same contact + template + same appt. Two different appts for the
  // same contact in the same template are independent enrollments and must
  // both be allowed (e.g., a client has two ISS sessions back to back).
  // Phase 3 extends the same rule to esign reminder sequences via
  // trigger_data.signing_request_id: one client with two live signing
  // requests holds two independent enrollments. For contact-scoped sequences
  // (neither id present), "duplicate" stays contact-level. MySQL's <=>
  // operator handles all cases: NULL <=> NULL = 1, any non-equal pair = 0.
  //
  // The check and the INSERT are fenced (A18.4a): with no unique index (the
  // status column is part of "duplicate", and MySQL has no partial index),
  // two concurrent enrolls for one identity both passed a bare SELECT and
  // both inserted. _withEnrollLock serializes them per identity under
  // GET_LOCK on ONE pinned connection, so the second caller's SELECT runs
  // after the first one's autocommitted INSERT and sees it. A lock not
  // granted is ENROLL_BUSY — fail closed, nothing inserted.
  const apptIdForDupCheck = triggerData?.appt_id ? Number(triggerData.appt_id) : null;
  const signingRequestIdForDupCheck =
    triggerData?.signing_request_id ? Number(triggerData.signing_request_id) : null;
  const lockName = enrollLockName(template.id, contactId, apptIdForDupCheck, signingRequestIdForDupCheck);
  const enrollmentId = await _withEnrollLock(db, lockName, async (conn) => {
  const [existing] = await conn.query(
    `SELECT id FROM sequence_enrollments
     WHERE contact_id = ?
       AND template_id = ?
       AND (appt_id <=> ?)
       AND (signing_request_id <=> ?)
       AND status = 'active'
     LIMIT 1`,
    [contactId, template.id, apptIdForDupCheck, signingRequestIdForDupCheck]
  );
  if (existing.length) {
    const ctx = apptIdForDupCheck ? ` for appt ${apptIdForDupCheck}`
      : signingRequestIdForDupCheck ? ` for signing request ${signingRequestIdForDupCheck}` : '';
    console.log(`[sequence] Contact ${contactId} already has active enrollment in "${template.name}"${ctx} (id: ${existing[0].id}) — skipping duplicate`);
    // Machine-readable marker (2026-10-05): callers that treat an existing
    // active enrollment as a CONVERGED state (enroll_sequence's
    // skip_if_enrolled — wf25 re-runs on duplicate BNC copies of the same
    // notice) key on err.code, never on the message text. Default behavior
    // is unchanged: this still throws, and hookService still captures it
    // as a bounded failure.
    const dupErr = new Error(`Contact ${contactId} is already enrolled in sequence "${template.name}"${ctx}`);
    dupErr.code = 'ALREADY_ENROLLED';
    dupErr.enrollment_id = existing[0].id;
    throw dupErr;
  }

  // ── Create enrollment ──
  // appt_id column (added in the appt-scoped-cancellation migration) is
  // populated from trigger_data.appt_id so cancelByApptId can do an indexed
  // lookup instead of JSON_EXTRACT. signing_request_id (Phase 3 migration)
  // follows the identical pattern for esign reminder enrollments. Coerce
  // 0/'' to NULL via the truthiness checks — those are not meaningful IDs.
  const apptIdCol = triggerData?.appt_id ? Number(triggerData.appt_id) : null;

  const [result] = await conn.query(
    `INSERT INTO sequence_enrollments
     (template_id, template_version, contact_id, appt_id, signing_request_id, trigger_data, status, current_step, total_steps)
     VALUES (?, ?, ?, ?, ?, ?, 'active', 1, ?)`,
    [template.id, templateVersion, contactId, apptIdCol, signingRequestIdForDupCheck, JSON.stringify(triggerData), steps.length]
  );
  return result.insertId;
  });

  console.log(`[sequence] Enrolled contact ${contactId} in "${template.name}" (enrollment #${enrollmentId})`);

  // ── Schedule the first placeable step ──
  // scheduleFromStep walks from step 1, skipping any leading steps whose
  // window has already passed (e.g. a 7-day reminder on a short-notice
  // booking) and points current_step / the scheduled job at the first step
  // that places. If none place, the enrollment is completed immediately.
  // Runs on the pool, after the lock is released: the row is committed, so
  // the fence has done its job.
  const enrollmentCtx = {
    id:               enrollmentId,
    template_id:      template.id,
    template_version: templateVersion,   // CONTEXT-CONSTRUCTION: scheduleFromStep throws without it
    total_steps:      steps.length,
  };
  // A THROW here (malformed timing, an absolute delay.at placeholder that
  // resolves empty, appt-anchored timing with no appt_time, a DB blip) used
  // to leave the row 'active' with no job — a wedge that blocked every
  // re-enrollment for the identity until someone recovered or cancelled it,
  // while the caller had already been told the enroll failed. Now
  // (A18.4a) the row this call just inserted is cancelled and the caller gets
  // SCHEDULING_FAILED naming it; see _cancelUnscheduledEnrollment.
  let scheduledAt;
  try {
    scheduledAt = await scheduleFromStep(db, enrollmentCtx, 1, triggerData, new Date());
  } catch (schedErr) {
    throw await _cancelUnscheduledEnrollment(db, { enrollmentId, template, contactId, schedErr });
  }

  return {
    enrollmentId,
    templateName:        template.name,
    totalSteps:          steps.length,
    firstJobScheduledAt: scheduledAt ? scheduledAt.toISOString() : null,
  };
}

/**
 * Enroll a contact in a sequence by explicit template ID.
 *
 * Unlike enrollContact, this bypasses type-cascade matching entirely —
 * the caller names the exact template. Useful for hook targets that
 * reference a specific ad-hoc template without needing a unique type.
 *
 * @param {object} db
 * @param {number} contactId
 * @param {number} templateId
 * @param {object} triggerData   — context: { appt_id, appt_time, case_id, enrolled_by, ... }
 * @returns {{ enrollmentId, templateName, totalSteps, firstJobScheduledAt }}
 * @throws if template doesn't exist, is inactive, or has no steps
 */
async function enrollContactByTemplateId(db, contactId, templateId, triggerData = {}) {
  const [templates] = await db.query(
    `SELECT * FROM sequence_templates WHERE id = ? LIMIT 1`,
    [templateId]
  );

  if (!templates.length) {
    throw new Error(`Sequence template #${templateId} not found`);
  }

  const template = templates[0];

  if (!template.active) {
    throw new Error(`Sequence template #${templateId} is inactive`);
  }

  console.log(`[sequence] Enrolling by template ID → "${template.name}" (id: ${template.id})`);

  return _enrollWithTemplate(db, contactId, template, triggerData);
}

function getNestedValue(obj, path) {
  if (!obj || !path) return undefined;
  return path.split('.').reduce((current, key) => current?.[key], obj);
}

async function getJobScheduledAt(db, enrollmentId, stepNumber) {
  try {
    const [rows] = await db.query(
      `SELECT scheduled_time FROM scheduled_jobs
       WHERE sequence_enrollment_id = ?
         AND JSON_UNQUOTE(JSON_EXTRACT(data, '$.stepNumber')) = ?
       ORDER BY id DESC LIMIT 1`,
      [enrollmentId, String(stepNumber)]
    );
    return rows[0]?.scheduled_time || null;
  } catch {
    return null;
  }
}

// ─────────────────────────────────────────────────────────────
// previewEnrollmentSteps — zero-side-effect dry run (Slice 8A)
//
// Computes, for every step of a template, what WOULD happen if a contact were
// enrolled right now: the fire time, the skip verdicts, and the fully resolved
// action_config (i.e. the exact message text the contact would receive).
// Reuses the SAME in-module primitives executeStep uses — checkCondition /
// checkFireGuard / calculateStepTime / buildRefsForStep — plus
// resolverService.resolve, so the preview tracks production behavior instead of
// reimplementing it.
//
// ── ABSOLUTELY NO SIDE EFFECTS ──
// This function performs ONLY reads (SELECTs via db.query). It never calls
// executeJob / executeWebhookAction / executeStartWorkflowAction, never writes
// scheduled_jobs / sequence_enrollments / sequence_step_log, never calls
// logStep, and never dispatches sms / email / webhook / start_workflow. The
// harness proves this by wiring a db that throws on any INSERT/UPDATE/DELETE.
//
// opts — exactly ONE shape:
//   { template_id, contact_id, trigger_data? }   hypothetical enrollment
//   { enrollment_id }                             seed template_id / contact_id
//                                                 / trigger_data from an existing
//                                                 enrollment. Its status is
//                                                 irrelevant — preview always
//                                                 re-derives a fresh "from now"
//                                                 timeline; it does NOT reflect
//                                                 where that enrollment
//                                                 currently sits.
//
// Timing chain (matches production advancement — see scheduleFromStep /
// safeAdvanceToNextStep / _enrollWithTemplate):
//   • calculateStepTime is called with fromDate = the timeline position already
//     reached and floorDate = the same. In production, step 1 is scheduled with
//     from = now / floor = now; each later step is scheduled at advancement with
//     from = new Date() (≈ the prior step's fire time) and floor = the prior
//     *placed* step's scheduled time. In a forward-only preview those collapse
//     to "the previous placed step's computed time" (now for step 1).
//   • A step that PLACES (calculateStepTime → Date) advances the floor for the
//     next step. A step that is unschedulable (calculateStepTime → null) leaves
//     the floor where it was — exactly as production's skip-walk keeps the floor
//     constant while stepping past null steps. Guard-skipped steps still PLACE
//     (guards don't affect timing), so they advance the floor, matching
//     executeStep passing the guard-skipped step's own scheduled time to
//     safeAdvanceToNextStep.
//   • Fidelity notes: production's `from` carries ~1 min job-poll jitter over the
//     floor, which the preview omits — so relative-delay chains read a hair
//     earlier than they fire in practice. Randomized timing (randomizeMinutes /
//     jitter) is a fresh random draw on each preview call.
//   • A timing THROW (e.g. before_appt with no trigger_data.appt_time) would
//     WEDGE the enrollment in production; here it is captured per-step as
//     timing_error with computed_time = null and the preview continues.
//
// opts.version (A18.4b) — hypothetical shape only, additive: 'published'
// previews the template's current_version — exactly what an enroll RUNS —
// instead of the editor's draft (Casey's enroll card). Omitted = the editor
// behaviour above, unchanged (POST /sequences/preview never passes it). Fail
// closed: any other value throws, a never-published template throws, and it
// never combines with the enrollment shape (that already previews the pinned
// version). The return's `version` says which version was previewed.
//
// @param {object} db
// @param {object} opts   — one of the two shapes above
// @returns {Promise<{ template, version, contact_id, trigger_data, enrollment_verdict, steps[] }>}
// @throws if the enrollment (enrollment_id path) or the template is not found —
//         the route maps these to 404.
// ─────────────────────────────────────────────────────────────
async function previewEnrollmentSteps(db, opts = {}) {
  let templateId, contactId, triggerData;

  if (opts.version !== undefined) {
    if (opts.version !== 'published') {
      throw new Error(`previewEnrollmentSteps: unknown version option ${JSON.stringify(opts.version)} — the only option is 'published'`);
    }
    if (opts.enrollment_id != null) {
      throw new Error('previewEnrollmentSteps: version applies to the hypothetical shape only — an enrollment previews its pinned version');
    }
  }

  let pinnedVersion = null; // set in enrollment mode: preview what WILL run
  if (opts.enrollment_id != null) {
    const [[enr]] = await db.query(
      `SELECT template_id, template_version, contact_id, trigger_data FROM sequence_enrollments WHERE id = ?`,
      [opts.enrollment_id]
    );
    if (!enr) throw new Error(`Enrollment #${opts.enrollment_id} not found`);
    templateId  = enr.template_id;
    pinnedVersion = enr.template_version;
    contactId   = enr.contact_id;
    triggerData = typeof enr.trigger_data === 'string'
      ? JSON.parse(enr.trigger_data)
      : (enr.trigger_data || {});
  } else {
    templateId  = opts.template_id;
    contactId   = opts.contact_id;
    triggerData = (opts.trigger_data && typeof opts.trigger_data === 'object' && !Array.isArray(opts.trigger_data))
      ? opts.trigger_data
      : {};
  }

  // ── Load template (name, type) + resolve preview version ──
  const [[template]] = await db.query(
    `SELECT id, name, type, current_version, draft_version FROM sequence_templates WHERE id = ?`,
    [templateId]
  );
  if (!template) throw new Error(`Sequence template #${templateId} not found`);

  // ── Load steps ──
  // Reuses the exact loader _enrollWithTemplate uses. NOTE: sequence_steps has
  // NO `active` column — there is no per-step active flag in the schema, so
  // "active steps" == all steps for the template, ordered by step_number.
  // Versioning (S4): enrollment mode previews the enrollment's PINNED version
  // (what will actually fire); template mode previews the DRAFT when one
  // exists, else the published version — authors preview what they're
  // editing. The template condition comes from the SAME version row, so the
  // gate previewed matches the steps previewed.
  if (opts.version === 'published') {
    const published = Number(template.current_version);
    if (!Number.isInteger(published) || published < 1) {
      throw new Error(`Sequence template #${templateId} has never been published — there is no published version to preview`);
    }
    pinnedVersion = published;
  }
  const previewVersion = pinnedVersion ?? (template.draft_version ?? template.current_version);
  const [[condRow]] = await db.query(
    `SELECT template_condition FROM sequence_template_versions WHERE template_id = ? AND version = ?`,
    [templateId, previewVersion]
  );
  const templateCondition = condRow && typeof condRow.template_condition === 'string'
    ? JSON.parse(condRow.template_condition)
    : (condRow ? condRow.template_condition : null);
  const [steps] = await db.query(
    `SELECT * FROM sequence_steps WHERE template_id = ? AND version = ? ORDER BY step_number ASC`,
    [templateId, previewVersion]
  );

  // Parse JSON columns — mirrors _enrollWithTemplate / executeStep.
  steps.forEach(s => {
    if (typeof s.timing        === 'string') s.timing        = JSON.parse(s.timing);
    if (typeof s.action_config === 'string') s.action_config = JSON.parse(s.action_config);
    if (typeof s.condition     === 'string') s.condition     = JSON.parse(s.condition);
    if (typeof s.fire_guard    === 'string') s.fire_guard    = JSON.parse(s.fire_guard);
    if (typeof s.error_policy  === 'string') s.error_policy  = JSON.parse(s.error_policy);
  });

  // ── Template-level condition (production: cancels the whole enrollment) ──
  // Evaluated once, tri-state. On clean failure the verdict records the
  // cancel; on ERROR the verdict is the stable token
  // 'would_hold_at_first_step' with the message in its own
  // template_condition_error field (production would HOLD, not cancel — see
  // executeStep Guard 2). Either way every step is still previewed for
  // information. This preview is the authoring feedback loop that would
  // have caught the 2026-09-08 broken condition before it fired.
  let enrollmentVerdict = 'would_proceed';
  let templateConditionError = null;
  if (templateCondition) {
    const cond = await checkConditionDetailed(db, templateCondition, triggerData);
    if (cond.outcome === 'error') {
      enrollmentVerdict = 'would_hold_at_first_step';
      templateConditionError = cond.error;
    } else if (cond.outcome === 'fail') {
      enrollmentVerdict = 'would_cancel_at_first_step (template condition failed)';
    }
  }

  // ── Per-step preview ──
  // refs are constant across steps (same triggerData + contactId), so build
  // once. executeStep builds per-step because it runs a single step per call;
  // hoisting here is equivalent and cheaper.
  const refs = buildRefsForStep(triggerData, contactId);

  // Timeline anchor: `now` for step 1; advances to each placed step's computed
  // time (see header). A null / timing_error step does not advance it.
  let prevPlacedTime = new Date();

  const previewSteps = [];
  for (const step of steps) {
    const entry = {
      step_id:     step.id,
      step_number: step.step_number,
      action_type: step.action_type,
    };

    // ── Timing ──
    try {
      const t = await calculateStepTime(step.timing, triggerData, prevPlacedTime, prevPlacedTime);
      entry.computed_time = t ? t.toISOString() : null;
      if (t) prevPlacedTime = t; // placed → advances floor; null → floor unchanged
    } catch (err) {
      entry.computed_time = null;
      entry.timing_error  = err.message;
    }

    // ── Guards (production order: fire_guard first, then step condition) ──
    // Computed independently of the template verdict — informational per
    // step. A step-condition ERROR is surfaced in its own condition_error
    // field with would_skip left null: production would HOLD here, not skip
    // (executeStep Guard 4), and a skip badge would misread as "fine,
    // intentional".
    if (!checkFireGuard(step.fire_guard, triggerData)) {
      entry.would_skip = 'fire_guard_failed';
    } else if (step.condition) {
      const cond = await checkConditionDetailed(db, step.condition, triggerData);
      if (cond.outcome === 'error') {
        entry.would_skip = null;
        entry.condition_error = cond.error;
      } else {
        entry.would_skip = cond.outcome === 'fail' ? 'step_condition_failed' : null;
      }
    } else {
      entry.would_skip = null;
    }

    // ── Resolution — mirrors executeStep's resolve block exactly ──
    // (resolveConfigValues — the same function). Resolution runs for
    // every step, even ones that would skip, so the preview shows what the
    // message WOULD have been.
    try {
      const r = await resolveConfigValues(db, step.action_config, refs);
      entry.resolved_config = r.config;
      entry.unresolved      = r.unresolved || [];
    } catch (err) {
      entry.resolved_config  = step.action_config; // raw fallback
      entry.unresolved       = [];
      entry.resolution_error = err.message;
    }

    entry.action_summary = summarizeAction(step.action_type, entry.resolved_config);

    previewSteps.push(entry);
  }

  return {
    template:           { id: template.id, name: template.name, type: template.type },
    version:            previewVersion,
    contact_id:         contactId,
    trigger_data:       triggerData,
    enrollment_verdict: enrollmentVerdict,
    // Set only when enrollment_verdict === 'would_hold_at_first_step':
    // the template condition's error text, message separate from the
    // stable verdict token so renderers branch on the token.
    template_condition_error: templateConditionError,
    steps:              previewSteps,
  };
}

// Human-readable digest of a (resolved) action_config. Surfaces the fields an
// operator scans first; the full resolved config always travels alongside in
// resolved_config. Built from the RESOLVED config so it shows real values
// ("Hi John") rather than raw {{placeholders}}. Branches on the real
// action_config shapes: sms/email/task/internal_function carry
// {function_name, params}; webhook is flat {method,url,credential_id,...};
// start_workflow carries {workflow_id, tie_to_contact?, ...}.
function summarizeAction(actionType, cfg) {
  const c = cfg || {};
  if (c.function_name) {
    const fn = c.function_name;
    const p  = c.params || {};
    if (fn === 'send_sms') {
      return { function_name: fn, to: p.to ?? null, from: p.from ?? null, message: p.message ?? null };
    }
    if (fn === 'send_email') {
      return {
        function_name: fn,
        to:           p.to ?? null,
        from:         p.from ?? null,
        subject:      p.subject ?? null,
        body_preview: _truncate(p.text ?? p.html ?? null, 200),
      };
    }
    // task / noop / other internal functions
    return { function_name: fn, params: p };
  }
  if (actionType === 'webhook') {
    return { action_type: 'webhook', method: c.method ?? null, url: c.url ?? null, credential_id: c.credential_id ?? null };
  }
  if (actionType === 'start_workflow') {
    return { action_type: 'start_workflow', workflow_id: c.workflow_id ?? null, tie_to_contact: c.tie_to_contact !== false };
  }
  return { action_type: actionType };
}

function _truncate(v, n) {
  if (v == null) return null;
  const s = String(v);
  return s.length > n ? s.slice(0, n) + '…' : s;
}

// ─────────────────────────────────────────────────────────────
// Exports
// ─────────────────────────────────────────────────────────────

module.exports = {
  enrollContact,
  enrollContactByTemplateId,
  executeStep,
  placeStep,
  previewEnrollmentSteps,  // Slice 8A — zero-side-effect dry run
  resolveConfigValues,     // what a step's config becomes at run time (tests/credentialUseGate.routes.test.js)
  cancelSequences,
  cancelEnrollment,        // NEW — was internal-only; now used by cancelByApptId callers and apptService
  cancelByApptId,          // Appt-scoped cancellation — see apptService.cancelApptAutomation
  validateTemplateFilters,
  scheduleFromStep,        // Used by routes/sequences.js POST /enrollments/:id/recover — recovery re-runs the engine's own walk
  scheduleStepJob,         // Was the /recover insert site until 2026-10; kept exported for direct use/tests
  logStep,                 // Used by routes/sequences.js /recover skip_held_step — the held step's 'skipped' row goes through the same writer as every other log row
  // Condition tri-state (2026-10) — detailed checker + the skip_reason
  // discriminators /recover keys on.
  checkConditionDetailed,
  TEMPLATE_CONDITION_ERROR,
  STEP_CONDITION_ERROR,
  HELD_STEP_SKIPPED,
  RECIPIENT_OPTED_OUT,
  CONDITION_ERROR_REASONS,
  // Exported for testing
  checkCondition,
  checkFireGuard,
  calculateStepTime,
  buildRefsForStep,
  resolveTriggerDataPlaceholders,
  applyRandomJitter,
};