// lib/internal_functions/intake.js
//
// Intake functions (website-lead routing arc, 2026-09). New file →
// auto-registered by index.js's directory scan.
//
// intake_contact and intake_case expose services/intakeService.js — the same
// contact-upsert / case find-or-create logic behind POST /api/intake/contact
// and /api/intake/case — as workflow steps. Business outcomes that the HTTP
// route surfaces as 4xx (a 409 divergence, a missing name) are OUTPUT VALUES
// here, not thrown errors: workflows branch on {{this.output.action}} via
// evaluate_condition, and error_policy has no on-fail routing, so throwing
// would make divergence indistinguishable from a network fault. Only
// infrastructure failures throw.
//
// __meta.category is 'contacts' / 'cases' so these group with their peers in
// the pickers (README: category follows UI grouping, file placement follows
// cohesion — both functions cohere around the intake service, hence one file).

const fns = {};

/** Blank-tolerant positive-int parse for workflow-supplied ids.
 *  '' / null / undefined → null; anything else must parse cleanly. */
function intOrNull(v, name) {
  if (v === undefined || v === null || String(v).trim() === '') return null;
  const n = parseInt(v, 10);
  if (!Number.isInteger(n) || n <= 0 || String(n) !== String(v).trim()) {
    throw new Error(`${name} must be a positive integer (got "${v}")`);
  }
  return n;
}

// ─────────────────────────────────────────────────────────────
// intake_contact — create or update a contact by phone/email match.
// ─────────────────────────────────────────────────────────────
fns.intake_contact = async (params, db) => {
  const intakeService = require('../../services/intakeService'); // lazy (convention)

  const forceContactId = intOrNull(params.force_contact_id, 'intake_contact: force_contact_id');

  // Pass through exactly the body keys the service (and the HTTP route)
  // accept. Absent params stay absent — the service's partial-update fix
  // depends on undefined meaning "not supplied", so no || '' defaults here.
  const body = {};
  const PASSTHROUGH = [
    'name', 'fname', 'mname', 'lname', 'phone', 'email', 'duplicate',
    'contact_address', 'contact_city', 'contact_state', 'contact_zip',
    'contact_dob', 'contact_notes', 'contact_tags', 'contact_type',
    'contact_pname', 'contact_kind', 'contact_org_name',
  ];
  for (const k of PASSTHROUGH) {
    if (params[k] !== undefined && params[k] !== null && params[k] !== '') {
      body[k] = params[k];
    }
  }

  const result = await intakeService.intakeContact(db, body, { forceContactId });

  switch (result.outcome) {
    case 'created':
    case 'updated':
      return {
        success: true,
        output: {
          action:       result.outcome,
          contact_id:   result.contact_id,
          contact_name: result.name,
          message:      `contact ${result.contact_id} ${result.outcome}`,
          conflicts:    [],
          conflict_ids: '',
          name_conflict:  false,
          submitted_name: '',
          review_task_id: '',
        },
      };

    // NAME REVIEW (services/intakeService.js): matched, nothing written, a
    // review task opened. action stays "updated" so an existing
    // created|updated branch carries the lead on (workflow 27's "contact ok?").
    case 'name_conflict':
      return {
        success: true,
        output: {
          action:         'updated',
          contact_id:     result.contact_id,
          contact_name:   result.name,
          message:        `contact ${result.contact_id} matched under a different name — not changed` +
                          (result.review_task_id ? `; review task ${result.review_task_id}` : '; review task NOT created'),
          conflicts:      [],
          conflict_ids:   '',
          name_conflict:  true,
          submitted_name: result.submitted_name,
          review_task_id: result.review_task_id || '',
        },
      };

    case 'diverged': {
      const ids = (result.conflicts || []).map(c => c.contact_id);
      return {
        success: true,
        output: {
          action:       'diverged',
          contact_id:   null,
          contact_name: null,
          message:      `Multiple contacts match (${ids.join(', ')}) — needs a human`,
          conflicts:    result.conflicts || [],
          conflict_ids: ids.join(','),
        },
      };
    }

    case 'invalid':
    case 'force_mismatch':
      return {
        success: true,
        output: {
          action:       'invalid',
          contact_id:   null,
          contact_name: null,
          message:      result.outcome === 'force_mismatch'
            ? `force_contact_id ${result.forceContactId} is not among matches`
            : result.message,
          conflicts:    result.conflicts || [],
          conflict_ids: (result.conflicts || []).map(c => c.contact_id).join(','),
        },
      };

    default:
      throw new Error(`intake_contact: unknown service outcome "${result.outcome}"`);
  }
};
fns.intake_contact.__meta = {
  category: 'contacts',
  description: 'Create or update a contact by phone/email value match — the same upsert POST /api/intake/contact performs (resolveContactsByValue over child tables + legacy columns, ended rows included). 0 matches → CREATE (needs a name); 1 match → fills BLANK fields + adds the phone/email (a name, DOB, SSN or address on file is never overwritten; empty values never clear) — unless the name differs (first/last, case/accents/punctuation ignored): then NOTHING is written, a review task goes to app_setting intake_review_assignee (else default_task_assignee), and output.action is still "updated" with name_conflict=true; 2+ matches → NOTHING WRITTEN and output.action="diverged" with the candidate list — branch on it and hand the resolution to a human (this function never guesses). Bad input (missing name on create, invalid phone) → action="invalid", also without throwing. Output: action (created|updated|diverged|invalid), contact_id, contact_name, message, name_conflict (true|false), submitted_name, review_task_id, conflicts (array of {contact_id, contact_name, contact_phone, contact_email, matched_by_phone, matched_by_email}), conflict_ids (comma-joined, for templating). Branch on {{this.output.action}} via evaluate_condition; only infrastructure errors throw.',
  params: [
    { name: 'name', type: 'string', required: false, placeholderAllowed: true,
      description: 'Full name, parsed into first/middle/last. Ignored per-slot when fname/mname/lname are supplied.',
      example: '{{contact.name}}' },
    { name: 'fname', type: 'string', required: false, placeholderAllowed: true,
      description: 'First name (db-style slot; wins over `name` for its slot). CREATE requires fname AND lname (or `name`).' },
    { name: 'mname', type: 'string', required: false, placeholderAllowed: true },
    { name: 'lname', type: 'string', required: false, placeholderAllowed: true },
    { name: 'phone', type: 'string', required: false, placeholderAllowed: true,
      description: 'Match/write value; normalized to 10 digits (leading 1 stripped). Wrong digit count → action="invalid".',
      example: '{{contact.phone}}' },
    { name: 'email', type: 'string', required: false, placeholderAllowed: true,
      example: '{{contact.email}}' },
    { name: 'duplicate', type: 'string', required: false, placeholderAllowed: true,
      description: '"duplicate" skips matching and forces CREATE. Anything else (default) = upsert.' },
    { name: 'force_contact_id', type: 'string', required: false, placeholderAllowed: true,
      description: 'Disambiguates a 2+ match: must be one of the candidate ids or the result is action="invalid". Cannot combine with duplicate="duplicate".' },
    { name: 'contact_address', type: 'string', required: false, placeholderAllowed: true },
    { name: 'contact_city',    type: 'string', required: false, placeholderAllowed: true },
    { name: 'contact_state',   type: 'string', required: false, placeholderAllowed: true },
    { name: 'contact_zip',     type: 'string', required: false, placeholderAllowed: true },
    { name: 'contact_dob',     type: 'string', required: false, placeholderAllowed: true },
    { name: 'contact_notes',   type: 'string', required: false, placeholderAllowed: true },
    { name: 'contact_tags',    type: 'string', required: false, placeholderAllowed: true },
    { name: 'contact_type',    type: 'string', required: false, placeholderAllowed: true,
      description: 'contacts.contact_type role label on CREATE (default "Client").' },
    { name: 'contact_pname',   type: 'string', required: false, placeholderAllowed: true },
    { name: 'contact_kind', type: 'enum', required: false, enum: ['person', 'org'],
      description: '"org" skips value-matching entirely and always CREATEs (orgs share phones/emails with their officers). Requires contact_org_name.' },
    { name: 'contact_org_name', type: 'string', required: false, placeholderAllowed: true },
  ],
  example: {
    name:  '{{contact.name}}',
    phone: '{{contact.phone}}',
    email: '{{contact.email}}',
  },
};

// ─────────────────────────────────────────────────────────────
// intake_case — find, reuse, or create a case for a contact.
// ─────────────────────────────────────────────────────────────
/**
 * intake_case's `stamp`: fields FILLED on the resolved case, never
 * overwritten — update_case with every key in only_if_empty, so a returning
 * lead keeps what the first contact (or staff) recorded. How a lead workflow
 * records where the lead came from (a custom field such as an intake-channel
 * select) in the step that already resolves the case.
 *
 * NEVER FAILS THE STEP: the case exists by now and the lead flow behind this
 * step matters more than a label. An unknown or retired cf_ key, a value its
 * def refuses, a blocked column — the error is returned as `stamp_error`
 * (and warned), `stamped` is [] and the workflow carries on.
 * → { stamped: [field names written], stamp_error: string | null } — both
 * absent when no stamp was asked for, so existing outputs are unchanged.
 */
async function applyStamp(db, caseId, stamp) {
  if (stamp == null) return {};
  try {
    const { update_case: updateCase } = require('./cases');   // lazy (convention)
    const res = await updateCase({ case_id: caseId, fields: stamp, only_if_empty: Object.keys(stamp) }, db);
    return { stamped: (res && res.output && res.output.updated_fields) || [], stamp_error: null };
  } catch (err) {
    console.warn(`[intake_case] stamp on case ${caseId} failed: ${err.message}`);
    return { stamped: [], stamp_error: err.message };
  }
}

fns.intake_case = async (params, db) => {
  const intakeService = require('../../services/intakeService'); // lazy (convention)

  const contactId = intOrNull(params.contact_id, 'intake_case: contact_id');
  if (contactId == null) throw new Error('intake_case requires contact_id');

  const reuse = String(params.reuse ?? 'intake').trim().toLowerCase();
  if (!['intake', 'same_type', 'never'].includes(reuse)) {
    throw new Error(`intake_case: reuse must be intake | same_type | never (got "${params.reuse}")`);
  }

  const caseType    = (params.case_type    == null) ? '' : String(params.case_type).trim();
  const caseSubtype = (params.case_subtype == null) ? '' : String(params.case_subtype).trim();

  // stamp — validated up front so a malformed one fails the step before any
  // case exists; APPLIED after the case is resolved (applyStamp below).
  const stamp = params.stamp;
  if (stamp != null && (typeof stamp !== 'object' || Array.isArray(stamp) || !Object.keys(stamp).length)) {
    throw new Error('intake_case: stamp must be a non-empty object of case fields');
  }

  // ── Reuse an open intake-pipeline case (cross-type, deliberately) ──
  // A second submission from a different site (MDBL typed Bankruptcy, LSG
  // blank) lands on the SAME lead case instead of spawning a sibling for
  // the merge tool. Only cases whose latest case_stage_log row sits on a
  // non-terminal role='intake' stage qualify — legacy 'Open' rows with no
  // pipeline history never match, and neither do retained matters.
  if (reuse === 'intake') {
    const hit = await intakeService.findIntakeCase(db, contactId);
    if (hit) {
      const otherOpen = await intakeService.countOpenCases(db, contactId, { excludeCaseId: hit.case_id });
      return {
        success: true,
        output: {
          action:           'reused',
          case_id:          hit.case_id,
          case_relate_id:   null,
          stage_key:        hit.stage_key,
          other_open_cases: otherOpen,
          message:          `reusing intake case ${hit.case_id} (stage ${hit.stage_key})`,
          ...(await applyStamp(db, hit.case_id, stamp)),
        },
      };
    }
  }

  // ── Find-or-create through the shared service ──
  // reuse='intake' MISS forces a fresh case (duplicate path): the same-type
  // find would otherwise glom a new lead onto one of the ~700 legacy
  // case_stage='Open' rows, which is exactly what the intake-scoped reuse
  // above exists to avoid. reuse='same_type' keeps the route's classic
  // behavior; reuse='never' always creates.
  const duplicate = (reuse === 'same_type') ? 'return' : 'duplicate';

  const result = await intakeService.intakeCase(
    db,
    { contact_id: contactId, case_type: caseType, case_subtype: caseSubtype, duplicate },
    { allowBlankType: true }
  );

  switch (result.outcome) {
    case 'found':
    case 'created': {
      const otherOpen = await intakeService.countOpenCases(db, contactId, { excludeCaseId: result.case_id });
      return {
        success: true,
        output: {
          action:           result.outcome,
          case_id:          result.case_id,
          case_relate_id:   result.outcome === 'created' ? result.case_relate_id : null,
          stage_key:        null,
          other_open_cases: otherOpen,
          message:          `case ${result.case_id} ${result.outcome}`,
          ...(await applyStamp(db, result.case_id, stamp)),
        },
      };
    }

    case 'invalid':
      return {
        success: true,
        output: {
          action:           'invalid',
          case_id:          null,
          case_relate_id:   null,
          stage_key:        null,
          other_open_cases: null,
          message:          result.message,
        },
      };

    default:
      // 'collision' is unreachable — this function exposes no docket params —
      // but a future service outcome must fail loudly, not map to a guess.
      throw new Error(`intake_case: unexpected service outcome "${result.outcome}"`);
  }
};
fns.intake_case.__meta = {
  category: 'cases',
  description: 'Find, reuse, or create a case for a contact (the case half of the intake service behind POST /api/intake/case). reuse="intake" (default): reuse the contact\'s open intake-pipeline case — latest case_stage_log row on a NON-TERMINAL role=intake stage, cross-case-type by design so repeat website submissions land on one lead case — else create a NEW case (never gloms onto legacy case_stage=Open rows, which have no pipeline history). reuse="same_type": the classic route behavior — return the newest Open/Pending/Filed case of the same case_type, else create. reuse="never": always create. case_type MAY be blank here (unlike the HTTP route) for leads whose matter type is not yet known — staff or ai_match fill it later. Creation writes cases + case_relate (Primary) + a log row, emits case.created, and fires the Dropbox folder ensure — but does NOT stage the case: follow with advance_stage (e.g. stage "lead", only_from "none") to put it on the intake board. Output: action (reused|found|created|invalid), case_id, case_relate_id (created only), stage_key (reused only), other_open_cases (count of the contact\'s OTHER live cases — surface it to staff; most are legacy imports, so it informs rather than automates), message. Bad input → action="invalid" without throwing; branch on {{this.output.action}}. No docket params — dockets go through the HTTP route or case updates.',
  params: [
    { name: 'contact_id', type: 'string', required: true, placeholderAllowed: true,
      example: '{{contactId}}' },
    { name: 'case_type', type: 'string', required: false, placeholderAllowed: true,
      description: 'Matter type ("Bankruptcy", "Civil Litigation", "Other", …). Blank allowed — creates an untyped lead case. Keep to the existing vocabulary; free text here is how "potato hunting" happened.',
      example: 'Bankruptcy' },
    { name: 'case_subtype', type: 'string', required: false, placeholderAllowed: true,
      description: 'Category refinement (e.g. "Chapter 7"). ≤40 chars.' },
    { name: 'reuse', type: 'enum', required: false, enum: ['intake', 'same_type', 'never'],
      description: 'Reuse strategy — see the function description. Default "intake".' },
    { name: 'stamp', type: 'object', required: false,
      description: 'Case fields to FILL on the resolved case (created, found or reused) — update_case\'s whitelist and the case\'s active custom fields (cf_…). Fill-only: a field the case already holds is left alone, so a returning lead keeps its first value. Never fails the step: a refused stamp is returned as output.stamp_error (output.stamped lists what was written).',
      example: { cf_intake_channel: 'web_form' } },
  ],
  example: { contact_id: '{{contactId}}', case_type: '{{lead_case_type}}', reuse: 'intake' },
};

// ─────────────────────────────────────────────────────────────
// intake_petition — a court "Voluntary Petition" notice → the client's case.
// ─────────────────────────────────────────────────────────────
fns.intake_petition = async (params, db) => {
  const { processPetition } = require('../../services/petitionIntakeService'); // lazy (convention)

  const str = (v) => (v === undefined || v === null ? '' : String(v));
  const { body } = await processPetition(db, {
    case_name:   str(params.case_name),
    case_number: str(params.case_number),
    chapter:     str(params.chapter),
    file_date:   str(params.file_date),
    subject:     str(params.subject),
  });

  // Never the contact rows: this output lands in execution variables and logs.
  return {
    success: true,
    output: {
      action:           body.action,
      case_id:          body.case_id || null,
      contact_id:       body.contact_id || null,
      primary_status:   (body.primary && body.primary.status) || null,
      secondary_status: (body.secondary && body.secondary.status) || null,
      needs_review:     body.review.length ? 'yes' : 'no',
      review_reason:    body.review.join(' '),
      message:          body.message,
    },
  };
};
fns.intake_petition.__meta = {
  category: 'cases',
  description: 'Record a filed bankruptcy petition: finds the client by the debtor\'s name, puts the docket number, chapter and filing date on their waiting case (or creates a filed case), links a joint debtor as Secondary, and advances the case to "filed" — which is what sends the client\'s and staff\'s case-filed messages. Same service as POST /api/intake/petition; safe to repeat for one docket. When two contacts share the name it uses the one already on this docket, else the only one with a bankruptcy case opened in the last year, else nobody. Output: action (stamped|created|already_filed|ambiguous_primary|docket_collision|invalid), case_id, contact_id, primary_status, secondary_status, needs_review ("yes"|"no"), review_reason (sentences for a person), message. A refusal is an output value, never a throw — branch on {{this.output.needs_review}}.',
  params: [
    { name: 'case_name', type: 'string', required: true, placeholderAllowed: true,
      description: 'The debtor as the court writes it: "Jane Doe", "Jane Doe and John Doe", or a company name.', example: '{{case_name}}' },
    { name: 'case_number', type: 'string', required: false, placeholderAllowed: true,
      description: 'Short docket number. May be left out when subject carries it.', example: '{{case_number}}' },
    { name: 'chapter', type: 'string', required: false, placeholderAllowed: true,
      description: '"7", "11" or "13". May be left out when subject carries it.', example: '{{chapter}}' },
    { name: 'file_date', type: 'string', required: false, placeholderAllowed: true,
      description: 'YYYY-MM-DD or M/D/YYYY. Blank = today (firm time).', example: '{{file_date}}' },
    { name: 'subject', type: 'string', required: false, placeholderAllowed: true,
      description: 'The court email\'s subject; fills a missing docket number or chapter.' },
  ],
  example: { case_name: '{{case_name}}', case_number: '{{case_number}}', chapter: '{{chapter}}', file_date: '{{file_date}}' },
};

module.exports = fns;
