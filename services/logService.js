// services/logService.js
//
/**
 * Log Service
 * services/logService.js
 *
 * Read and create log entries. All log writes from routes and services
 * should go through this module (except the DB trigger on contacts,
 * which writes directly).
 *
 * Track A.1 Phase A (logging foundation for pre-contact comms):
 *   - createLogEntry now normalizes log_link_id when link_type is 'phone'
 *     or 'email' (10-digit phone, trim+lowercase email). Invalid values
 *     throw an Error with code 'INVALID_LOG_LINK_ID'.
 *   - For phone/email-typed entries, the legacy log_link column is set
 *     to '' (the value lives in log_link_id; log_link only makes sense
 *     for entity-ID references).
 *   - listLog's LEFT JOINs on contacts and cases are now gated on
 *     log_link_type to prevent the H-bug (a non-contact/non-case row
 *     whose log_link_id happened to numerically match a contact_id or
 *     case_id was being incorrectly hydrated with that entity's name).
 *
 * Phase 2 (unified log_data shape):
 *   - createLogEntry now folds typed display params (from / to / subject /
 *     message) into the log_data JSON before insert. Result: every log row
 *     has a self-describing JSON blob the renderer can iterate generically,
 *     and new write paths inherit the convention without remembering to
 *     stuff content into log_data themselves.
 *   - Typed cols (log_from, log_to, log_subject, log_message) are still
 *     written for back-compat / indexing — the JSON is now the source of
 *     truth for display content; the cols are vestigial and slated for
 *     removal in a later slice.
 *   - log_direction is intentionally NOT folded into log_data — direction
 *     is rendered as a separate UI affordance (icon/arrow), not as a
 *     key/value line. It stays in the typed col.
 *   - Direction normalization (Slice 4-C, lifted from internal_functions
 *     create_log) now lives here so REST callers also benefit.
 *
 * Phase 3 Slice 1 (log_extra column split):
 *   - New optional `extra` param accepted by createLogEntry. Value (an
 *     object or JSON-string-of-object) is written to the new `log_extra`
 *     JSON column. Null/empty/non-object inputs write SQL NULL.
 *   - log_extra carries IT-facing fields (provider, timestamps, provider
 *     IDs, etc.); log_data is reduced to user-facing content. Old rows
 *     stay legacy — no backfill.
 *   - Empty attachments are stripped from log_data (Q4 ii-strict): null,
 *     '', and [] are removed. The "[object Object],..." string produced
 *     by the deferred Phase-2 fix #1 placeholder coercion stays visible
 *     — intentional; hiding it would delay prioritizing the MMS fix.
 *
 * Log reader semantic unification (Slice 1):
 *   - Two private-but-exported helpers, _buildContactLogWhere and
 *     _buildCaseLogWhere, produce the WHERE fragments (+ params) used by
 *     listLog when link_type is 'contact' or 'case'. They are also called
 *     directly by contactService.getContact and caseService.getCase so
 *     all four log readers (global feed, contact view, case view, future
 *     legacy-file conversions) produce consistent results.
 *   - Underscore-prefixed but exported: "internal but cross-service usable."
 *   - Contact view = contact-typed + NULL-typed legacy + phone/email logs
 *     attributed to this contact via contact_phones/contact_emails date
 *     windows.
 *   - Case view = case-typed + NULL-typed legacy (matched against case_id,
 *     case_number, and case_number_full until Slice 2 normalization lands)
 *     + each related contact's contact-view fragment, gated by
 *     case_relate_filter ('default' = Primary/Secondary/Other; 'all' = no
 *     type filter; 'none' = case-only, no related-contact merge).
 *
 * About-link (S1 — read path):
 *   - New columns log_about_type / log_about_id carry an optional SECONDARY
 *     "what it's about" attribution, independent of the primary identity
 *     link (log_link_type / log_link_id). Motivating case: an email with
 *     outside counsel about a client's case — identity stays with the
 *     counsel's address (thread continuity, future contact adoption),
 *     while the about-link surfaces it on the case view.
 *   - Reader arms: _buildContactLogWhere gains about=contact;
 *     _buildCaseLogWhere gains about=case (blank-filtered IN-list) plus
 *     about=contact per related contact; listLog's generic branch gains a
 *     literal about arm for the remaining types. Storage stays one about
 *     link per row — 1-many VISIBILITY comes from read-time fan-out, not
 *     from 1-many storage.
 *   - Write path (setLogAbout, createLogEntry about params) lands in S2.
 *
 * About-link (S2 — write path):
 *   - setLogAbout(db, { log_id, about_type, about_id }) sets or clears the
 *     about-link on an existing row. Unlike updateLogLink, an unlink path
 *     exists (about_type null/''/'none' clears both columns) — the
 *     about-link is a secondary annotation, safe to clear.
 *   - createLogEntry accepts optional about_type / about_id.
 *   - Both paths validate/normalize via the shared _normalizeAbout helper
 *     (phone → 10 digits, email → trim+lowercase, same helpers as the
 *     primary-link paths; target existence deliberately not validated).
 *   - ABOUT_TYPES is the FULL log_link_type enum (incl. task/event) —
 *     see the constant's comment for why it is wider than RELINKABLE_TYPES.
 *
 * Re-linking (params-mapping Slice):
 *   - updateLogLink(db, { log_id, link_type, link_id }) re-points an existing
 *     row at a different entity. RE-LINK ONLY: it writes the three link
 *     columns and nothing else — no unlink path (both link_type and link_id
 *     are required), no content edits, no create-on-missing.
 *   - It reuses createLogEntry's _normalizePhone / _normalizeEmail helpers and
 *     its log_link mirror rule, so a value written by one path and re-linked by
 *     the other lands in exactly the same stored form.
 *   - Backs the update_log internal function (lib/internal_functions/log.js).
 *
 * Communication date (log-comm-date):
 *   - log_date is when the communication HAPPENED, not when the row was
 *     written: ingest passes the message time, and POST /api/log now passes a
 *     staff-chosen date for a call or a log-without-sending made after the
 *     fact. So every ORDER BY on log_date carries a log_id tiebreak — backdated
 *     entries share instants (a date-only value is firm midnight), and offset
 *     paging over a tied sort repeats and skips rows. idx_log_date serves both
 *     directions with no filesort (InnoDB appends the PK to the key).
 *   - listLog accepts sort 'asc' | 'desc' (default 'desc'), whitelisted here
 *     as well as in the route — it is interpolated into the SQL.
 *
 * Usage:
 *   const logService = require('../services/logService');
 *   const entries = await logService.listLog(db, { link_type: 'contact', link_id: 123 });
 *   const entry  = await logService.createLogEntry(db, { type: 'note', ... });
 *   await logService.updateLogLink(db, { log_id: 58197, link_type: 'contact', link_id: '412' });
 */

const { escapeLike } = require('../lib/escapeLike');
const { firmTz } = require('../lib/firmTime');

// ─────────────────────────────────────────────────────────────
// Local normalization helpers (mirror contactService.{normalizePhone,
// normalizeEmail}; kept inline to avoid require-cycle risk and to be
// self-contained for this service). If contactService's semantics
// change, update here too.
// ─────────────────────────────────────────────────────────────

/**
 * Normalize a phone string to 10 digits.
 * Strips all non-digits; if 11 digits and leading '1', drops the '1'.
 * Returns '' for falsy input. Does NOT validate length here — caller
 * must check.
 */
function _normalizePhone(phone) {
  if (!phone) return '';
  const digits = String(phone).replace(/\D/g, '');
  return digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
}

/**
 * Normalize an email: trim + lowercase. Returns '' for falsy.
 */
function _normalizeEmail(email) {
  if (!email && email !== 0) return '';
  return String(email).trim().toLowerCase();
}

/**
 * The about-link target types (About-link S2). Deliberately the FULL
 * log_link_type enum — unlike RELINKABLE_TYPES, which excludes
 * 'task'/'event' because primary re-linking is a user action and those
 * rows are machine-written. The about-link is a topical annotation;
 * about=task/event are legitimate ("this email is about task 42") and
 * cost nothing to accept (they surface via listLog's generic arm).
 */
const ABOUT_TYPES = ['contact', 'case', 'appt', 'bill', 'phone', 'email', 'task', 'event'];

/**
 * Validate + normalize an about-link pair (About-link S2).
 *
 * Shared by setLogAbout and createLogEntry so the two write paths can
 * never drift. Normalization for phone/email is IDENTICAL to the
 * primary-link paths (createLogEntry / updateLogLink), via the same
 * _normalizePhone / _normalizeEmail helpers:
 *   phone → exactly 10 digits (leading +1 stripped)
 *   email → trimmed + lowercased, must contain '@'
 *   everything else → String(about_id)
 *
 * Existence of the target is deliberately NOT validated — consistent
 * with updateLogLink; entity IDs are opaque.
 *
 * Throws with err.code:
 *   INVALID_LOG_ABOUT_TYPE - about_type outside ABOUT_TYPES
 *   INVALID_LOG_ABOUT_ID   - about_id blank, or unusable phone/email
 *
 * The unlink decision (null/''/'none' about_type → clear) is the
 * CALLER's job — this helper only handles the set path.
 *
 * @param {string} about_type - one of ABOUT_TYPES
 * @param {string|number} about_id
 * @returns {string} the normalized about_id to store
 */
function _normalizeAbout(about_type, about_id) {
  if (!ABOUT_TYPES.includes(about_type)) {
    const err = new Error(
      `Invalid about_type: ${JSON.stringify(about_type)}. ` +
      `Must be one of: ${ABOUT_TYPES.join(', ')}.`
    );
    err.code = 'INVALID_LOG_ABOUT_TYPE';
    throw err;
  }

  if (about_id === null || about_id === undefined || String(about_id).trim() === '') {
    const err = new Error(
      `about_id is required and must be non-blank when about_type is set ` +
      `(got ${JSON.stringify(about_id)}).`
    );
    err.code = 'INVALID_LOG_ABOUT_ID';
    throw err;
  }

  let normalized = String(about_id);

  if (about_type === 'phone') {
    const norm = _normalizePhone(normalized);
    if (!norm || norm.length !== 10) {
      const err = new Error(
        `Invalid phone for log_about_id: ${JSON.stringify(about_id)}. ` +
        `Must normalize to exactly 10 digits.`
      );
      err.code = 'INVALID_LOG_ABOUT_ID';
      throw err;
    }
    normalized = norm;
  } else if (about_type === 'email') {
    const norm = _normalizeEmail(normalized);
    if (!norm || !norm.includes('@')) {
      const err = new Error(
        `Invalid email for log_about_id: ${JSON.stringify(about_id)}. ` +
        `Must be non-empty and contain '@'.`
      );
      err.code = 'INVALID_LOG_ABOUT_ID';
      throw err;
    }
    normalized = norm;
  }

  return normalized;
}

/**
 * Case-insensitive own-key presence check on a plain object.
 * Returns true if `obj` has any own key whose lowercase form equals
 * `key.toLowerCase()`. Used by the createLogEntry typed-param fold so a
 * caller-supplied {From} blocks the fold from adding a lowercase {from}
 * twin (which the log renderer would print as a duplicate row).
 */
function _hasKeyCI(obj, key) {
  if (!obj || typeof obj !== 'object') return false;
  const want = String(key).toLowerCase();
  for (const k of Object.keys(obj)) {
    if (k.toLowerCase() === want) return true;
  }
  return false;
}

/**
 * Normalize direction strings from external providers to the
 * log_direction ENUM('incoming','outgoing') values.
 *
 * External providers use varied labels ("Inbound"/"Outbound" from
 * RingCentral, "incoming"/"outgoing" from internal callers). The DB
 * enum rejects mismatched values — that's the bug this fixes.
 *
 * Unknown values pass through unchanged for forward compatibility:
 * a future provider supplying a third direction label will be rejected
 * loudly by the enum rather than silently dropped here. Originally
 * shipped in lib/internal_functions.js create_log (Slice 4-C); lifted
 * here so REST callers via /api/log also normalize.
 */
const _DIRECTION_NORMALIZATION = {
  'inbound':  'incoming',
  'incoming': 'incoming',
  'outbound': 'outgoing',
  'outgoing': 'outgoing',
};
function _normalizeDirection(d) {
  if (d == null || d === '') return d;
  const lower = String(d).toLowerCase();
  return _DIRECTION_NORMALIZATION[lower] ?? d;
}


// ─────────────────────────────────────────────────────────────
// Log-WHERE builders (semantic-unification helpers)
//
// Both helpers return { whereFragment, params } where whereFragment is
// a parenthesized boolean expression suitable to drop into a WHERE
// clause (or AND-joined with other predicates). They do NOT execute
// queries themselves (except _buildCaseLogWhere, which needs two
// lookups to resolve the case row and its related contacts).
//
// These helpers are exposed on the module exports as
// _buildContactLogWhere / _buildCaseLogWhere so contactService.getContact
// and caseService.getCase can share the exact same logic that
// /api/log?link_type=contact|case uses.
// ─────────────────────────────────────────────────────────────

/**
 * Build a WHERE fragment matching all log rows attributable to a
 * single contact. Five sources:
 *   1. log_link_type = 'contact' AND log_link_id = contactId
 *   2. Legacy NULL-typed rows where log_link = contactId
 *   3. log_link_type = 'phone' rows whose log_link_id (a 10-digit
 *      phone) was owned by this contact at the time the log was
 *      written (per contact_phones date window).
 *   4. log_link_type = 'email' rows, same pattern via contact_emails.
 *   5. About-link (S1): log_about_type = 'contact' AND
 *      log_about_id = contactId. The about-link is the SECONDARY
 *      "what it's about" attribution — independent of the primary
 *      identity link. Deliberately NOT resolved here:
 *      about_type='email'/'phone' values via the contact_emails /
 *      contact_phones date windows. Anyone intending a contact sets
 *      about_type='contact' directly; window resolution is an
 *      identity-attribution mechanism, not a topical one.
 *
 * Date-window math: cp.start_date <= DATE(log_date)
 *   AND (cp.end_date IS NULL OR cp.end_date >= DATE(log_date)).
 *   Per the contact_phones/contact_emails "end day before transfer"
 *   rule this yields single attribution — no log surfaces under two
 *   contacts on the transfer day.
 *
 * Param-typing matches the existing contactService.getContact log
 * block: first two params are stringified (log_link_id / log_link are
 * varchar), latter two are raw (cp.contact_id / ce.contact_id are INT).
 * Don't change this without verifying the column types haven't moved.
 *
 * @param {number|string} contactId
 * @returns {{ whereFragment: string, params: (string|number)[] }}
 */
function _buildContactLogWhere(contactId) {
  const whereFragment = `(
       (l.log_link_type = 'contact' AND l.log_link_id = ?)
    OR (l.log_link_type IS NULL    AND l.log_link    = ?)
    OR (l.log_link_type = 'phone'  AND EXISTS (
          SELECT 1 FROM contact_phones cp
           WHERE cp.contact_id = ?
             AND cp.phone      = l.log_link_id
             AND (cp.start_date IS NULL OR cp.start_date <= DATE(l.log_date))
             AND (cp.end_date   IS NULL OR cp.end_date   >= DATE(l.log_date))
       ))
    OR (l.log_link_type = 'email'  AND EXISTS (
          SELECT 1 FROM contact_emails ce
           WHERE ce.contact_id = ?
             AND ce.email      = l.log_link_id
             AND (ce.start_date IS NULL OR ce.start_date <= DATE(l.log_date))
             AND (ce.end_date   IS NULL OR ce.end_date   >= DATE(l.log_date))
       ))
    OR (l.log_about_type = 'contact' AND l.log_about_id = ?)
  )`;
  return {
    whereFragment,
    params: [String(contactId), String(contactId), contactId, contactId, String(contactId)]
  };
}

/**
 * Build a WHERE fragment matching all log rows attributable to a case.
 *
 * Case-scope:
 *   - log_link_type = 'case' AND log_link_id IN (<non-blank case identifiers>)
 *   - log_link_type IS NULL  AND log_link    IN (<same list>)
 *   where the list is case_id, case_number and case_number_full with
 *   nulls/blanks dropped (see "Blank identifiers" below). Matching all
 *   three identifiers is the "Slice 2 hasn't normalized
 *   log_link/log_link_id yet" workaround: court-email logs write the
 *   docket-style case number, manual notes may write either, and we
 *   want all of them surfacing on the case view.
 *
 * Related-contact merge:
 *   - For each related contact (resolved via case_relate, filtered by
 *     `relateFilter`), OR in the contact-source fragment so the
 *     case view also surfaces those contacts' logs (including
 *     phone/email-typed rows attributed by date window).
 *
 * About-link (S1):
 *   - Case-scope gains a third clause: log_about_type = 'case' AND
 *     log_about_id IN (<same non-blank identifier list>). The
 *     about-link is the SECONDARY "what it's about" attribution,
 *     independent of the primary identity link — e.g. an email with
 *     outside counsel (log_link_type='email') about-linked to this
 *     case surfaces here without losing its identity attribution.
 *   - The per-related-contact merge gains a fifth clause:
 *     log_about_type = 'contact' AND log_about_id = <cid>, so a row
 *     about-linked to a related contact surfaces on the case too
 *     (same read-time fan-out philosophy as the existing merge).
 *   - Deliberately NOT resolved: about_type='email'/'phone' values
 *     via contact_emails/contact_phones date windows (see
 *     _buildContactLogWhere's docstring).
 *
 * Blank identifiers are FILTERED OUT of the IN-list, never substituted.
 * An earlier version of this helper substituted '' for NULL
 * case_number / case_number_full to keep the SQL flat (a fixed three-
 * placeholder IN-list), on the theory that '' could never spuriously
 * match. That theory was wrong and the bug was live:
 *
 *   createLogEntry writes log_link = '' for ANY row created without a
 *   link (log_link is varchar(30) NOT NULL — see the `logLink = link_id
 *   != null ? String(link_id) : ''` branch). Those rows carry
 *   log_link_type IS NULL, so they land squarely in the second
 *   case-scope clause. 46 such rows existed in production (tasks,
 *   events, forms, appts, status), and 856 of 1027 cases have a blank
 *   case_number and/or case_number_full — so every one of those case
 *   views was showing all 46 phantom rows, none of which belonged to
 *   the case.
 *
 * The contract now: build the IN-list from case_id, case_number and
 * case_number_full, dropping null and empty-string values, and emit
 * placeholders to match. case_id is the PK and is never blank, so the
 * list always has at least one member — there is no `IN ()` syntax-
 * error case. Empty-string case_number (3 rows in prod) is treated
 * identically to NULL.
 *
 * If the case is not found, falls back to a minimal fragment matching
 * the raw caseId — don't throw; the caller may pass a non-existent ID.
 * A blank caseId in that fallback returns an always-false fragment:
 * matching nothing is correct, matching every unlinked row is not.
 *
 * @param {object} db                       - mysql2 pool/conn
 * @param {string} caseId
 * @param {object} [opts]
 * @param {string} [opts.relateFilter='default']
 *   'default' → case_relate_type IN ('Primary','Secondary','Other')
 *   'all'     → all related contacts (includes 'Bystander')
 *   'none'    → no related-contact merge; case-scope only
 * @returns {Promise<{ whereFragment: string, params: (string|number)[] }>}
 */
async function _buildCaseLogWhere(db, caseId, { relateFilter = 'default' } = {}) {
  // 1) Resolve case row for the three-ID IN-list scope.
  const [[caseRow]] = await db.query(
    'SELECT case_id, case_number, case_number_full FROM cases WHERE case_id = ?',
    [caseId]
  );

  if (!caseRow) {
    // Blank ID must match nothing. Without this guard the fallback below
    // becomes `log_link = ''`, which matches every unlinked log row —
    // the same phantom-match bug the IN-list filter fixes.
    if (caseId == null || String(caseId) === '') {
      return { whereFragment: '(1 = 0)', params: [] };
    }

    // Case not found: minimal fragment against the raw caseId.
    const whereFragment = `(
         (l.log_link_type = 'case' AND l.log_link_id = ?)
      OR (l.log_link_type IS NULL  AND l.log_link    = ?)
      OR (l.log_about_type = 'case' AND l.log_about_id = ?)
    )`;
    return {
      whereFragment,
      params: [String(caseId), String(caseId), String(caseId)]
    };
  }

  // Filter blanks out of the IN-list — do NOT substitute '' (see docstring:
  // '' matches every unlinked createLogEntry row). case_id is the PK and is
  // never blank, so this list always has >= 1 member: no `IN ()` case.
  const caseIdsForIn = [caseRow.case_id, caseRow.case_number, caseRow.case_number_full]
    .filter(v => v != null && String(v) !== '')
    .map(String);
  const ph = caseIdsForIn.map(() => '?').join(', ');

  // 2) Resolve related contacts per filter.
  let relatedContactIds = [];
  if (relateFilter !== 'none') {
    let relateSQL;
    const relateParams = [caseId];
    if (relateFilter === 'all') {
      relateSQL = `SELECT case_relate_client_id
                     FROM case_relate
                    WHERE case_relate_case_id = ?`;
    } else {
      // 'default'
      relateSQL = `SELECT case_relate_client_id
                     FROM case_relate
                    WHERE case_relate_case_id = ?
                      AND case_relate_type IN ('Primary','Secondary','Other')`;
    }
    const [relRows] = await db.query(relateSQL, relateParams);
    relatedContactIds = relRows.map(r => r.case_relate_client_id);
  }

  // 3) Build the OR-list fragment dynamically.
  const orParts = [];
  const params = [];

  // 3a. Case-scope: three clauses, one param per non-blank case identifier
  //     each. The about-clause reuses the same blank-filtered IN-list —
  //     never substitute '' here either (same phantom-match hazard).
  orParts.push(`(l.log_link_type = 'case' AND l.log_link_id IN (${ph}))`);
  params.push(...caseIdsForIn);
  orParts.push(`(l.log_link_type IS NULL  AND l.log_link    IN (${ph}))`);
  params.push(...caseIdsForIn);
  orParts.push(`(l.log_about_type = 'case' AND l.log_about_id IN (${ph}))`);
  params.push(...caseIdsForIn);

  // 3b. Per-related-contact: five clauses, five params each (mirrors
  //     _buildContactLogWhere). Inlined rather than calling the helper
  //     so the OR-list is flat — one parens-deep, easier to read in
  //     EXPLAIN.
  for (const cid of relatedContactIds) {
    orParts.push(`(l.log_link_type = 'contact' AND l.log_link_id = ?)`);
    params.push(String(cid));

    orParts.push(`(l.log_link_type IS NULL    AND l.log_link    = ?)`);
    params.push(String(cid));

    orParts.push(`(l.log_link_type = 'phone'  AND EXISTS (
        SELECT 1 FROM contact_phones cp
         WHERE cp.contact_id = ?
           AND cp.phone      = l.log_link_id
           AND (cp.start_date IS NULL OR cp.start_date <= DATE(l.log_date))
           AND (cp.end_date   IS NULL OR cp.end_date   >= DATE(l.log_date))
      ))`);
    params.push(cid);

    orParts.push(`(l.log_link_type = 'email'  AND EXISTS (
        SELECT 1 FROM contact_emails ce
         WHERE ce.contact_id = ?
           AND ce.email      = l.log_link_id
           AND (ce.start_date IS NULL OR ce.start_date <= DATE(l.log_date))
           AND (ce.end_date   IS NULL OR ce.end_date   >= DATE(l.log_date))
      ))`);
    params.push(cid);

    orParts.push(`(l.log_about_type = 'contact' AND l.log_about_id = ?)`);
    params.push(String(cid));
  }

  const whereFragment = `(\n    ${orParts.join('\n    OR ')}\n  )`;
  return { whereFragment, params };
}


// ─────────────────────────────────────────────────────────────
// listLog
// ─────────────────────────────────────────────────────────────

/**
 * List log entries with filters.
 *
 * Reads from the new link columns (log_link_type / log_link_id) first,
 * falls back to legacy log_link for old rows that haven't been backfilled.
 *
 * Slice 1 semantic unification: when link_type is 'contact' or 'case',
 * the WHERE fragment is delegated to _buildContactLogWhere /
 * _buildCaseLogWhere so the global feed surfaces the same
 * date-windowed phone/email matches (contact) and related-contact
 * merge (case) that the entity views surface. Other link_types
 * ('appt','bill','phone','email','task') retain the original literal
 * match.
 *
 * The LEFT JOINs to contacts and cases are gated on log_link_type so
 * non-contact/non-case rows (phone, email, future task, etc.) don't
 * accidentally hydrate contact/case fields when their log_link value
 * coincidentally matches a contact_id or case_number. Legacy NULL-type
 * rows still hydrate (back-compat).
 *
 * @param {object} db
 * @param {object} opts
 * @param {string}  [opts.link_type]          - 'contact','case','appt','bill','phone','email'
 * @param {string}  [opts.link_id]            - the ID/value to filter by
 * @param {string}  [opts.type]               - log_type enum filter
 * @param {string[]}[opts.types]              - array of log_types (OR-matched)
 * @param {string}  [opts.q]                  - search across log_data/from/to/subject/link
 * @param {string}  [opts.direction]          - 'incoming' or 'outgoing'
 * @param {string}  [opts.from_date]          - ISO datetime lower bound
 * @param {string}  [opts.to_date]            - ISO datetime upper bound
 * @param {number}  [opts.by]                 - user ID filter
 * @param {string}  [opts.case_relate_filter='default']
 *   For link_type='case': 'default' = Primary/Secondary/Other,
 *   'all' = include Bystander, 'none' = no related-contact merge.
 *   Ignored for other link_types.
 * @param {number}  [opts.limit=50]
 * @param {number}  [opts.offset=0]
 * @returns {{ entries: object[], total: number }}
 */
async function listLog(db, {
  link_type = null, link_id = null, type = null, types = null,
  q = null, direction = null, from_date = null, to_date = null, by=null,
  case_relate_filter = 'default',
  sort = 'desc',
  limit = 50, offset = 0
} = {}) {
  const dir = sort === 'asc' ? 'ASC' : 'DESC';

  const where = [];
  const params = [];

  if (by) {
    where.push('l.log_by = ?');
    params.push(by);
  }
  if (link_type && link_id) {
    if (link_type === 'contact') {
      const { whereFragment, params: contactParams } = _buildContactLogWhere(link_id);
      where.push(whereFragment);
      params.push(...contactParams);
    } else if (link_type === 'case') {
      const { whereFragment, params: caseParams } =
        await _buildCaseLogWhere(db, link_id, { relateFilter: case_relate_filter });
      where.push(whereFragment);
      params.push(...caseParams);
    } else {
      // Literal match preserved for appt/bill/phone/email/task and any
      // future enum value. About-link (S1): rows about-linked to this
      // type/value surface here too — this is the ONLY reader arm for
      // about types other than contact/case.
      where.push(`(
        (l.log_link_type = ? AND l.log_link_id = ?)
        OR (l.log_link_type IS NULL AND l.log_link = ?)
        OR (l.log_about_type = ? AND l.log_about_id = ?)
      )`);
      params.push(link_type, String(link_id), String(link_id), link_type, String(link_id));
    }
  }

  if (types && types.length) {
    where.push(`l.log_type IN (${types.map(() => '?').join(',')})`);
    params.push(...types);
  } else if (type) {
    where.push('l.log_type = ?');
    params.push(type);
  }

  if (direction) {
    where.push('l.log_direction = ?');
    params.push(direction);
  }

  if (from_date) {
    where.push('l.log_date >= ?');
    params.push(from_date);
  }

  if (to_date) {
    where.push('l.log_date < DATE_ADD(?, INTERVAL 1 DAY)');
    params.push(to_date);
  }

  if (q) {
    const like = `%${escapeLike(q)}%`;
    where.push(`(l.log_data LIKE ? OR l.log_from LIKE ? OR l.log_to LIKE ?
                 OR l.log_subject LIKE ? OR CAST(l.log_link AS CHAR) LIKE ?)`);
    params.push(like, like, like, like, like);
  }

  const whereSQL = where.length ? `WHERE ${where.join(' AND ')}` : '';

  // H-bug fix (Track A.1 Phase A):
  //   The contacts and cases LEFT JOINs are now gated on log_link_type.
  //   Without the gate, a row whose log_link_id (or legacy log_link)
  //   happens to coincide with a contact_id / case_id / case_number
  //   from an unrelated entity type would get hydrated with the wrong
  //   contact/case name. Legacy NULL-type rows preserved by the
  //   `OR log_link_type IS NULL` branch.
  //
  // Slice 4 (entity hydration):
  //   Added LEFT JOINs to contact_phones / contact_emails (date-windowed
  //   on log_date) so phone- and email-typed rows arrive at the renderer
  //   with contact_id/contact_name populated when resolvable. The gate
  //   on l.log_link_type='phone'/'email' inside the JOIN ON clause is
  //   load-bearing — without it, any row whose log_link_id happened to
  //   be phone-shaped or email-shaped would spuriously hydrate (a phone/
  //   email H-bug analogue).
  //
  //   Slice 3.5's single-attribution invariant (donor end_date set to
  //   yesterday on cross-contact transfer) guarantees no row duplication
  //   from the phone/email joins — verified at deploy time as 50,126
  //   baseline preserved through both joins independently.
  //
  //   The contact_id / contact_name COALESCE resolves in priority order:
  //   contact-typed direct match first (c), then phone-window (c_phone),
  //   then email-window (c_email). Only one of these can be non-null per
  //   row (mutually exclusive on log_link_type).
  //
  //   NOTE on pre-existing cases-JOIN inflation: the triple-OR in the
  //   cases JOIN can multiply rows when two cases share case_number or
  //   case_number_full (data-quality issue, not a JOIN-logic issue).
  //   Slice 4 does NOT worsen this — verified pre/post COUNT(*) both
  //   yield the same inflated total. Tracking separately.
  const [entries] = await db.query(
    `SELECT
     l.log_id, l.log_type, l.log_date, l.log_link, l.log_extra,
     l.log_link_type, l.log_link_id, l.log_about_type, l.log_about_id,
     l.log_by, l.log_data,
     l.log_from, l.log_to, l.log_subject, l.log_direction,
     u.user_name AS by_name,
     DATE_FORMAT(l.log_date, '%M %e, %Y at %h:%i %p') AS formatted_date,
     COALESCE(c.contact_name, c_phone.contact_name, c_email.contact_name) AS contact_name,
     COALESCE(c.contact_id,   c_phone.contact_id,   c_email.contact_id)   AS contact_id,
     ca.case_id,
     COALESCE(ca.case_number_full, ca.case_number) AS case_number,
     ab_ca.case_id AS about_case_id,
     COALESCE(ab_ca.case_number_full, ab_ca.case_number) AS about_case_number,
     ab_ct.contact_id AS about_contact_id,
     ab_ct.contact_name AS about_contact_name
   FROM log l
   LEFT JOIN users    u  ON l.log_by = u.user
   LEFT JOIN contacts c  ON l.log_link = c.contact_id
                        AND (l.log_link_type = 'contact' OR l.log_link_type IS NULL)
   LEFT JOIN cases    ca ON (l.log_link = ca.case_id
                             OR l.log_link = ca.case_number
                             OR l.log_link = ca.case_number_full)
                         AND l.log_link != ''
                         AND (l.log_link_type = 'case' OR l.log_link_type IS NULL)
   LEFT JOIN contact_phones cp ON l.log_link_type = 'phone'
                              AND cp.phone        = l.log_link_id
                              AND (cp.start_date IS NULL OR cp.start_date <= DATE(l.log_date))
                              AND (cp.end_date   IS NULL OR cp.end_date   >= DATE(l.log_date))
   LEFT JOIN contacts c_phone  ON c_phone.contact_id = cp.contact_id
   LEFT JOIN contact_emails ce ON l.log_link_type = 'email'
                              AND ce.email        = l.log_link_id
                              AND (ce.start_date IS NULL OR ce.start_date <= DATE(l.log_date))
                              AND (ce.end_date   IS NULL OR ce.end_date   >= DATE(l.log_date))
   LEFT JOIN contacts c_email  ON c_email.contact_id = ce.contact_id
   /* About-link S3: hydrate the about target for display. Both joins are
      gated on log_about_type in the ON clause (H-bug discipline — without
      the gate a coincidentally id-shaped about_id would spuriously hydrate)
      and probe by PRIMARY KEY ONLY, so neither can inflate rows. The cases
      join is deliberately case_id-only — NOT the triple-OR docket match the
      primary ca join uses — so a docket-form about value simply renders
      raw instead of importing that join's duplicate-docket inflation hazard
      onto a second column. */
   LEFT JOIN cases    ab_ca ON l.log_about_type = 'case'
                           AND ab_ca.case_id    = l.log_about_id
   LEFT JOIN contacts ab_ct ON l.log_about_type = 'contact'
                           AND ab_ct.contact_id = l.log_about_id
   ${whereSQL}
   ORDER BY l.log_date ${dir}, l.log_id ${dir}
   LIMIT ? OFFSET ?`,
    [...params, parseInt(limit), parseInt(offset)],
  );

  const [[{ total }]] = await db.query(
    `SELECT COUNT(*) AS total FROM log l ${whereSQL}`,
    params
  );

  return { entries, total };
}


// ─────────────────────────────────────────────────────────────
// getLogEntry
// ─────────────────────────────────────────────────────────────

/**
 * Fetch a single log entry by ID.
 * @param {object} db
 * @param {number} logId
 * @returns {object|null}
 */
async function getLogEntry(db, logId) {
  // About-link S3 (review fix S3-2): hydrate the about target so consumers
  // (LogAboutDialog's "currently linked" line, the extras inspector) show the
  // same label the feed badge shows. Joins copied verbatim from listLog —
  // gated on log_about_type in the ON clause, PK-only probes, proven eq_ref.
  const [[entry]] = await db.query(
    `SELECT
       l.*,
       u.user_name AS by_name,
       ab_ca.case_id AS about_case_id,
       COALESCE(ab_ca.case_number_full, ab_ca.case_number) AS about_case_number,
       ab_ct.contact_id AS about_contact_id,
       ab_ct.contact_name AS about_contact_name
     FROM log l
     LEFT JOIN users u ON l.log_by = u.user
     LEFT JOIN cases    ab_ca ON l.log_about_type = 'case'
                             AND ab_ca.case_id    = l.log_about_id
     LEFT JOIN contacts ab_ct ON l.log_about_type = 'contact'
                             AND ab_ct.contact_id = l.log_about_id
     WHERE l.log_id = ?`,
    [logId]
  );
  return entry || null;
}


// ─────────────────────────────────────────────────────────────
// createLogEntry
// ─────────────────────────────────────────────────────────────

/**
 * Insert a log entry.
 *
 * Writes all three link columns (legacy log_link + new log_link_type/log_link_id).
 * The contacts table has a DB trigger that writes 'update' logs automatically
 * on contact changes — don't call this for contact field updates.
 *
 * Track A.1 Phase A: when link_type is 'phone', link_id is normalized to
 * 10 digits and validated (must be 10 digits after stripping non-digits;
 * +1 country code is stripped). When link_type is 'email', link_id is
 * trimmed and lowercased and validated (must contain '@' and be non-empty
 * after trim). Invalid values throw `Error` with `err.code =
 * 'INVALID_LOG_LINK_ID'` so routes can map to a 400.
 *
 * For phone/email types, the legacy log_link column is set to '' — the
 * value lives in log_link_id; log_link is reserved for entity-ID
 * references (contact/case/appt/bill).
 *
 * Phase 2 — unified log_data shape:
 *   The typed display params from/to/subject/message are folded into
 *   the log_data JSON before insert. The renderer reads log_data
 *   generically (one row per key); putting the message text into the
 *   JSON makes new rows self-describing without changing the
 *   renderer. The typed cols (log_from etc.) are still written for
 *   back-compat / indexing. Caller-supplied keys in `data` win over
 *   the typed-param folds (explicit data wins). Direction stays
 *   column-only since the renderer surfaces it as a separate icon.
 *
 *   Plain-string `data` (a non-empty string that isn't JSON-parsable)
 *   is left untouched — we can't safely splice typed params into an
 *   opaque string. Such callers get the old behaviour and miss the
 *   enrichment; in practice, all current callers pass an object or a
 *   JSON-stringified object.
 *
 * Phase 3 Slice 1 — log_extra split:
 *   The new `extra` param (object or JSON-string-of-object) is written
 *   to the log_extra JSON column. Use for IT-facing fields that should
 *   not clutter the user-facing log_data render. Empty attachments are
 *   stripped from log_data; see top-file docstring for the strip rules.
 *
 * @param {object} db
 * @param {object} opts
 * @param {string}  opts.type        - log_type enum (required)
 * @param {string}  [opts.link_type] - 'contact','case','appt','bill','phone','email'
 * @param {string}  [opts.link_id]   - the linked entity ID, or phone/email value
 * @param {number}  [opts.by=0]      - user ID (0 = system/automation)
 * @param {string|object} [opts.data=''] - log_data (JSON string or object, auto-stringified)
 * @param {string} [opts.about_type]     - About-link S2: optional SECONDARY
 *   "what it's about" attribution. One of ABOUT_TYPES (the full
 *   log_link_type enum). null/''/'none' → both about columns written NULL.
 * @param {string|number} [opts.about_id] - required non-blank when about_type
 *   is set; normalized via _normalizeAbout (phone→10 digits,
 *   email→trim+lowercase, others→String).
 * @param {object|string} [opts.extra]   - log_extra (JSON object or JSON-string-of-object).
 *                                         Null/empty/non-object → SQL NULL.
 * @param {string}  [opts.from]      - log_from + folded into log_data.from
 * @param {string}  [opts.to]        - log_to + folded into log_data.to
 * @param {string}  [opts.subject]   - log_subject + folded into log_data.subject
 * @param {string}  [opts.message]   - log_message + folded into log_data.message
 * @param {string}  [opts.direction] - 'incoming' or 'outgoing' (normalized from
 *                                     'Inbound'/'Outbound'/etc.) — column only
 * @param {Date|string} [opts.date]  - mailbox S2: when the logged event HAPPENED,
 *   as a UTC instant (Date, or an ISO / 'YYYY-MM-DD HH:MM:SS' UTC string).
 *   Stored like every log_date — firm-local naive (the firm's zone). Omitted, null or
 *   unparseable → NOW(), the historical behavior. For rows written after the
 *   fact (a stored email linked to a case days later) so the case log shows
 *   the email where it happened, not where it was linked.
 * @returns {{ log_id: number }}
 */
async function createLogEntry(db, {
  type,
  link_type  = null,
  link_id    = null,
  about_type = null,
  about_id   = null,
  by         = 0,
  data       = '',
  extra      = null,
  from       = null,
  to         = null,
  subject    = null,
  message    = null,
  direction  = null,
  date       = null
}) {
  if (!type) throw new Error('createLogEntry requires type');

  // Track A.1 Phase A: normalize/validate phone & email link_ids and
  // suppress the legacy log_link mirror for those types.
  let normalizedLinkId = link_id != null ? String(link_id) : null;
  let logLink;

  if (link_type === 'phone') {
    const norm = _normalizePhone(normalizedLinkId);
    if (!norm || norm.length !== 10) {
      const err = new Error(
        `Invalid phone for log_link_id: ${JSON.stringify(link_id)}. ` +
        `Must normalize to exactly 10 digits.`
      );
      err.code = 'INVALID_LOG_LINK_ID';
      throw err;
    }
    normalizedLinkId = norm;
    logLink = '';
  } else if (link_type === 'email') {
    const norm = _normalizeEmail(normalizedLinkId);
    if (!norm || !norm.includes('@')) {
      const err = new Error(
        `Invalid email for log_link_id: ${JSON.stringify(link_id)}. ` +
        `Must be non-empty and contain '@'.`
      );
      err.code = 'INVALID_LOG_LINK_ID';
      throw err;
    }
    normalizedLinkId = norm;
    logLink = '';
  } else {
    // Unchanged behavior for contact/case/appt/bill/null link_types
    logLink = link_id != null ? String(link_id) : '';
  }

  // Slice 2-C cleanup: the per-caller phone canonicalization slap-on that
  // used to live here (TEMP FIX FOR RC OUT) is gone. All callers now emit
  // 10-digit phones at the source:
  //   - 5 hook transforms (rc-message-in/out, rc-call, quo-message, quo-call)
  //     all run norm10/stripPlusOne in JS before set_vars.
  //   - wf 19 step 3 custom_code explicitly strips +1 before set_vars.
  //   - wf 20 step 3 reads RC call-log records which are already 10-digit.
  //   - communicate.html POSTs 10-digit (phone_lines.phone_number is char(10);
  //     manual to-field uses .replace(/\D/g,'') + 10-digit validation).
  // The column-level _normalizeDirection() below stays — cheap defense at the
  // ENUM write boundary against any future caller that supplies "Inbound" etc.

  // Slice 4-C: normalize direction at the write boundary. The caller's
  // workflow variable / API input retains its raw upstream value (useful
  // for evaluate_condition branches in wf 15); only the DB write conforms
  // to the log_direction ENUM.
  const normalizedDirection = _normalizeDirection(direction);

  // Phase 2: build the unified log_data shape.
  //   - data is null/empty            → start with {}
  //   - data is an object             → shallow-copy
  //   - data is JSON-string-of-object → parse, shallow-copy
  //   - data is plain string          → leave alone (can't enrich safely)
  let dataObj = null;
  if (data == null || data === '') {
    dataObj = {};
  } else if (typeof data === 'object' && !Array.isArray(data)) {
    dataObj = { ...data };
  } else if (typeof data === 'string') {
    try {
      const parsed = JSON.parse(data);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        dataObj = { ...parsed };
      }
    } catch { /* not JSON — leave data as-is */ }
  }

  let logData;
  if (dataObj !== null) {
    // Fold typed display params into log_data without overwriting
    // caller-supplied keys. Direction intentionally omitted — rendered
    // separately by the UI.
    //
    // CASE-INSENSITIVE: a caller may already carry the content under a
    // differently-cased key (e.g. email ingest builds {From,To,Subject,
    // Message}). The fold must not add a lowercase twin of an existing
    // cased key, or the renderer prints both — the email log double-render
    // bug. `_hasKeyCI` treats {From} as already satisfying `from`, so the
    // fold no-ops and the existing cased key wins.
    if (from    != null && !_hasKeyCI(dataObj, 'from'))    dataObj.from    = from;
    if (to      != null && !_hasKeyCI(dataObj, 'to'))      dataObj.to      = to;
    if (subject != null && !_hasKeyCI(dataObj, 'subject')) dataObj.subject = subject;
    if (message != null && message !== '' && !_hasKeyCI(dataObj, 'message')) {
      dataObj.message = message;
    }

    // Slice 2-C cleanup: dropped the dataObj.direction normalization slap-on
    // that was added in Phase 3 Slice 1 follow-up. The per-provider workflows
    // (wf 17–21) now emit canonical 'incoming'/'outgoing' in data.direction
    // (wf 19 step 8 hardcodes 'outgoing'; wf 20 step 8 forwards the variable
    // set from rc-call transform which is already canonical; quo hooks
    // emit canonical from the transform). The column-level direction
    // normalization below remains as defense-in-depth.

    // Phase 3 Slice 1 (Q4 ii-strict): strip empty attachments from log_data.
    // Empty includes null, '', and []. The "[object Object],[object Object]..."
    // string produced by the deferred Phase-2 fix #1 placeholder coercion is
    // intentionally NOT stripped — hiding it would delay prioritizing the MMS
    // engine fix.
    if ('attachments' in dataObj) {
      const a = dataObj.attachments;
      if (a == null || a === '' || (Array.isArray(a) && a.length === 0)) {
        delete dataObj.attachments;
      }
    }

    logData = JSON.stringify(dataObj);
  } else {
    // Plain-string fallback path.
    logData = data;
  }

  // Phase 3 Slice 1: coerce `extra` to a JSON string for the log_extra column.
  // Mirrors the `data` handling: accept object or JSON-string-of-object,
  // write SQL NULL for anything else (null, '', arrays, plain non-JSON strings,
  // numbers). This is intentional — log_extra is for structured IT data only.
  let logExtra = null;
  if (extra != null && extra !== '') {
    if (typeof extra === 'object' && !Array.isArray(extra)) {
      logExtra = JSON.stringify(extra);
    } else if (typeof extra === 'string') {
      try {
        const parsed = JSON.parse(extra);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          logExtra = JSON.stringify(parsed);
        }
      } catch { /* not JSON — leave null */ }
    }
  }

  // About-link S2: optional secondary attribution. null/''/'none' → both
  // columns NULL (no about-link). Validation/normalization shared with
  // setLogAbout via _normalizeAbout so the two write paths cannot drift.
  let aboutType = null;
  let aboutId   = null;
  if (about_type != null && about_type !== '' && about_type !== 'none') {
    aboutId   = _normalizeAbout(about_type, about_id);
    aboutType = about_type;
  }

  // Mailbox S2: optional event time (UTC instant → the firm's zone, like NOW() below).
  // log_date's wall clock is the firm's zone (lib/firmTime.js firmTz(), bound
  // as a parameter — T8d-2e). The after_contact_update DB trigger still
  // spells 'America/New_York': the same offset as the first firm's zone
  // today, and wrong for a tenant elsewhere until the trigger is per-tenant.
  // CONVERT_TZ with a named zone returns NULL on a MySQL without tz tables
  // loaded (log_date is NOT NULL) — a real-engine clone needs
  // mysql_tzinfo_to_sql first.
  let logDateExpr = `CONVERT_TZ(NOW(), @@session.time_zone, ?)`;
  const logDateParams = [firmTz()];
  if (date != null && date !== '') {
    const d = date instanceof Date ? date : new Date(
      typeof date === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(date) ? `${date.replace(' ', 'T')}Z` : date
    );
    if (!Number.isNaN(d.getTime())) {
      logDateExpr = `CONVERT_TZ(?, '+00:00', ?)`;
      logDateParams.unshift(d.toISOString().slice(0, 19).replace('T', ' '));
    }
  }

  console.log(
    `[CREATE_LOG] type=${type} link=${link_type}:${link_id} by=${by} ` +
    `direction=${direction}\u2192${normalizedDirection} extra=${logExtra ? 'set' : 'null'}` +
    (aboutType ? ` about=${aboutType}:${aboutId}` : '')
  );

  const [result] = await db.query(
    `INSERT INTO log
       (log_type, log_date, log_link, log_link_type, log_link_id,
        log_about_type, log_about_id,
        log_by, log_data, log_extra, log_from, log_to, log_subject, log_message, log_direction)
     VALUES (?, ${logDateExpr}, ?, ?, ?,
             ?, ?,
             ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      type,
      ...logDateParams,
      logLink,
      link_type,
      normalizedLinkId,
      aboutType,
      aboutId,
      by,
      logData,
      logExtra,
      from,
      to,
      subject,
      message || '',
      normalizedDirection
    ]
  );

  return { log_id: result.insertId };
}


// ─────────────────────────────────────────────────────────────
// getOrphanEarliestDate
// ─────────────────────────────────────────────────────────────

/**
 * Find the earliest log_date for an orphan phone/email value — i.e. a
 * log row whose log_link_type is 'phone' or 'email' and whose log_link_id
 * holds the normalized value. Backs GET /api/log/orphan-earliest, which the
 * OrphanAdoptDialog uses to default the "start date on contact" field to the
 * first date the value was ever seen in the log.
 *
 * Normalization mirrors createLogEntry's link_id handling so the lookup form
 * matches the stored form: phone → 10 digits via _normalizePhone, email →
 * trim+lowercase via _normalizeEmail. An invalid/short value yields a null
 * result rather than throwing (the route validates type; value shape is
 * fail-soft here — a stale UI could pass a malformed value).
 *
 * @param {object} db
 * @param {'phone'|'email'} type
 * @param {string} value
 * @returns {Promise<{ earliest_log_date: string|null }>}  date as 'YYYY-MM-DD'
 */
async function getOrphanEarliestDate(db, type, value) {
  let normalized;
  if (type === 'phone') {
    normalized = _normalizePhone(value);
    if (!normalized || normalized.length !== 10) return { earliest_log_date: null };
  } else if (type === 'email') {
    normalized = _normalizeEmail(value);
    if (!normalized || !normalized.includes('@')) return { earliest_log_date: null };
  } else {
    return { earliest_log_date: null };
  }

  const [[row]] = await db.query(
    `SELECT DATE_FORMAT(MIN(log_date), '%Y-%m-%d') AS earliest
       FROM log
      WHERE log_link_type = ? AND log_link_id = ?`,
    [type, normalized]
  );

  return { earliest_log_date: (row && row.earliest) || null };
}


// ─────────────────────────────────────────────────────────────
// updateLogLink
// ─────────────────────────────────────────────────────────────

/**
 * The link types a log row can be RE-LINKED to.
 *
 * The DB column is wider — log.log_link_type is
 * enum('contact','case','appt','bill','phone','email','task','event') — but
 * 'task' and 'event' rows are machine-written (0 and 11 rows respectively at
 * the time of writing) and are not user re-link targets. Excluding them is
 * deliberate, not an oversight; widening this list later is purely additive.
 *
 * Mirrors create_log/update_log's __meta enum in lib/internal_functions/log.js.
 */
const RELINKABLE_TYPES = ['contact', 'case', 'appt', 'bill', 'phone', 'email'];

/**
 * Re-link an existing log entry.
 *
 * RE-LINK ONLY. This writes log_link_type / log_link_id / log_link and nothing
 * else. Deliberately absent:
 *   - no unlink path — link_type and link_id are both REQUIRED. Clearing a
 *     link is not something an automation should do by accident; a row that
 *     needs to become an orphan can be handled explicitly elsewhere.
 *   - no content edits — type/data/extra/from/to/subject/message/direction are
 *     not accepted. A log row's content is a historical record.
 *   - no create-on-missing — a log_id with no row throws LOG_NOT_FOUND.
 *
 * link_id normalization is IDENTICAL to createLogEntry's, sharing the same
 * _normalizePhone / _normalizeEmail helpers, so a value written by one path and
 * re-linked by the other lands in exactly the same stored form:
 *   phone → 10 digits (leading +1 stripped); legacy log_link mirror forced ''
 *   email → trimmed + lowercased;            legacy log_link mirror forced ''
 *   contact/case/appt/bill → String(link_id); mirrored into log_link
 *
 * Error codes (set on `err.code` so routes can map them):
 *   LOG_ID_REQUIRED        - log_id missing / not a positive integer
 *   INVALID_LOG_LINK_TYPE  - link_type missing or outside RELINKABLE_TYPES
 *   INVALID_LOG_LINK_ID    - link_id blank, or an unusable phone/email value
 *   LOG_NOT_FOUND          - no log row with that id
 *
 * @param {object} db
 * @param {object} opts
 * @param {number|string} opts.log_id    - the log row to re-link (required)
 * @param {string}        opts.link_type - one of RELINKABLE_TYPES (required)
 * @param {string|number} opts.link_id   - entity ID, or the phone/email VALUE (required)
 * @returns {Promise<{ log_id: number, link_type: string, link_id: string }>}
 *          link_id is the NORMALIZED value that was actually stored.
 */
async function updateLogLink(db, { log_id, link_type, link_id } = {}) {
  // ── log_id ──
  // Coerced rather than type-checked: the canonical caller is a workflow step
  // resolving {{logId}}, which arrives as the string "58197".
  const logId = Number(log_id);
  if (log_id === null || log_id === undefined || log_id === ''
      || !Number.isInteger(logId) || logId <= 0) {
    const err = new Error(
      `updateLogLink requires a positive integer log_id (got ${JSON.stringify(log_id)}).`
    );
    err.code = 'LOG_ID_REQUIRED';
    throw err;
  }

  // ── link_type ──
  if (!RELINKABLE_TYPES.includes(link_type)) {
    const err = new Error(
      `Invalid link_type for updateLogLink: ${JSON.stringify(link_type)}. ` +
      `Must be one of: ${RELINKABLE_TYPES.join(', ')}.`
    );
    err.code = 'INVALID_LOG_LINK_TYPE';
    throw err;
  }

  // ── link_id ── required, non-blank. No unlink path.
  if (link_id === null || link_id === undefined || String(link_id).trim() === '') {
    const err = new Error(
      `updateLogLink requires a non-blank link_id (got ${JSON.stringify(link_id)}). ` +
      `There is no unlink path.`
    );
    err.code = 'INVALID_LOG_LINK_ID';
    throw err;
  }

  // ── row must exist ──
  // Checked BEFORE normalization so a bad log_id reports as LOG_NOT_FOUND
  // rather than being masked by an unrelated link_id complaint.
  const existing = await getLogEntry(db, logId);
  if (!existing) {
    const err = new Error(`Log entry ${logId} not found.`);
    err.code = 'LOG_NOT_FOUND';
    throw err;
  }

  // ── normalize + mirror — same rules as createLogEntry ──
  let normalizedLinkId = String(link_id);
  let logLink;

  if (link_type === 'phone') {
    const norm = _normalizePhone(normalizedLinkId);
    if (!norm || norm.length !== 10) {
      const err = new Error(
        `Invalid phone for log_link_id: ${JSON.stringify(link_id)}. ` +
        `Must normalize to exactly 10 digits.`
      );
      err.code = 'INVALID_LOG_LINK_ID';
      throw err;
    }
    normalizedLinkId = norm;
    logLink = '';
  } else if (link_type === 'email') {
    const norm = _normalizeEmail(normalizedLinkId);
    if (!norm || !norm.includes('@')) {
      const err = new Error(
        `Invalid email for log_link_id: ${JSON.stringify(link_id)}. ` +
        `Must be non-empty and contain '@'.`
      );
      err.code = 'INVALID_LOG_LINK_ID';
      throw err;
    }
    normalizedLinkId = norm;
    logLink = '';
  } else {
    // contact / case / appt / bill — legacy log_link mirrors the entity ID.
    logLink = normalizedLinkId;
  }

  console.log(
    `[UPDATE_LOG] log_id=${logId} link=${existing.log_link_type}:${existing.log_link_id} ` +
    `\u2192 ${link_type}:${normalizedLinkId}`
  );

  await db.query(
    `UPDATE log
        SET log_link_type = ?, log_link_id = ?, log_link = ?
      WHERE log_id = ?`,
    [link_type, normalizedLinkId, logLink, logId]
  );

  return { log_id: logId, link_type, link_id: normalizedLinkId };
}


// ─────────────────────────────────────────────────────────────
// setLogAbout (About-link S2)
// ─────────────────────────────────────────────────────────────

/**
 * Set or clear the about-link on an existing log entry.
 *
 * The about-link (log_about_type / log_about_id) is the SECONDARY "what
 * it's about" attribution — independent of the primary identity link.
 * This writes those two columns and NOTHING else. Deliberately absent:
 *   - no primary-link edits — log_link_type / log_link_id / log_link are
 *     untouched (updateLogLink owns those);
 *   - no content edits — a log row's content is a historical record;
 *   - no create-on-missing — a log_id with no row throws LOG_NOT_FOUND.
 *
 * Unlike updateLogLink, an UNLINK PATH EXISTS: about_type of null,
 * undefined, '' or the string 'none' clears both columns (about_id is
 * ignored). This asymmetry is intentional — the about-link is a
 * secondary annotation, safe to clear; the primary link is not.
 *
 * Validation/normalization is shared with createLogEntry's about params
 * via _normalizeAbout (phone → 10 digits, email → trim+lowercase,
 * others → String; target existence NOT validated).
 *
 * Error codes (set on `err.code` so routes can map them):
 *   LOG_ID_REQUIRED         - log_id missing / not a positive integer
 *   LOG_NOT_FOUND           - no log row with that id
 *   INVALID_LOG_ABOUT_TYPE  - about_type outside ABOUT_TYPES (set path)
 *   INVALID_LOG_ABOUT_ID    - about_id blank, or unusable phone/email
 *
 * @param {object} db
 * @param {object} opts
 * @param {number|string} opts.log_id     - the log row (required)
 * @param {string|null}   opts.about_type - one of ABOUT_TYPES, or
 *                                          null/''/'none' to clear
 * @param {string|number} [opts.about_id] - required non-blank when setting
 * @returns {Promise<{ log_id: number, about_type: string|null, about_id: string|null }>}
 *          about_id is the NORMALIZED value that was actually stored
 *          (null on unlink).
 */
async function setLogAbout(db, { log_id, about_type, about_id } = {}) {
  // ── log_id ──
  // Coerced rather than type-checked: callers include workflow steps
  // resolving {{logId}}, which arrives as the string "58197".
  const logId = Number(log_id);
  if (log_id === null || log_id === undefined || log_id === ''
      || !Number.isInteger(logId) || logId <= 0) {
    const err = new Error(
      `setLogAbout requires a positive integer log_id (got ${JSON.stringify(log_id)}).`
    );
    err.code = 'LOG_ID_REQUIRED';
    throw err;
  }

  // ── row must exist ──
  // Checked BEFORE about validation so a bad log_id reports as
  // LOG_NOT_FOUND rather than being masked by an about_type complaint
  // (same ordering rationale as updateLogLink).
  const existing = await getLogEntry(db, logId);
  if (!existing) {
    const err = new Error(`Log entry ${logId} not found.`);
    err.code = 'LOG_NOT_FOUND';
    throw err;
  }

  // ── unlink path ──
  const isUnlink = about_type === null || about_type === undefined
      || about_type === '' || about_type === 'none';

  if (isUnlink) {
    console.log(
      `[LOG_ABOUT] log_id=${logId} about=${existing.log_about_type}:${existing.log_about_id} ` +
      `\u2192 none`
    );
    await db.query(
      `UPDATE log
          SET log_about_type = NULL, log_about_id = NULL
        WHERE log_id = ?`,
      [logId]
    );
    return { log_id: logId, about_type: null, about_id: null };
  }

  // ── set path ──
  const normalizedAboutId = _normalizeAbout(about_type, about_id);

  console.log(
    `[LOG_ABOUT] log_id=${logId} about=${existing.log_about_type}:${existing.log_about_id} ` +
    `\u2192 ${about_type}:${normalizedAboutId}`
  );

  await db.query(
    `UPDATE log
        SET log_about_type = ?, log_about_id = ?
      WHERE log_id = ?`,
    [about_type, normalizedAboutId, logId]
  );

  return { log_id: logId, about_type, about_id: normalizedAboutId };
}


module.exports = {
  listLog,
  getLogEntry,
  createLogEntry,
  updateLogLink,
  setLogAbout,
  getOrphanEarliestDate,
  RELINKABLE_TYPES,
  ABOUT_TYPES,
  // Slice 1 semantic unification: exposed for contactService.getContact
  // and caseService.getCase. Underscore-prefixed = "internal but
  // cross-service usable" — please don't call from frontend or routes.
  _buildContactLogWhere,
  _buildCaseLogWhere,
  // About-link S2: exposed for tests; shared by setLogAbout and
  // createLogEntry so the two write paths cannot drift.
  _normalizeAbout
};