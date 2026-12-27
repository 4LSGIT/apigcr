// lib/internal_functions/index.js
//
// Assembles the internal-function registry from the category modules in this
// directory. Adding a new category file requires no edit here — files are
// auto-scanned. Files starting with "_" and non-.js files are skipped.
// See README.md for the module convention.
const fs = require('fs');
const path = require('path');
const ms = require('ms');
const { parseUserDateTime } = require('../../services/timezoneService');
const { functionLookupKey } = require('../functionLookupKey');

const internalFunctions = {};
for (const f of fs.readdirSync(__dirname).sort()) {
  if (f === 'index.js' || f.startsWith('_') || !f.endsWith('.js')) continue;
  const mod = require(path.join(__dirname, f));
  for (const [name, fn] of Object.entries(mod)) {
    if (internalFunctions[name]) {
      throw new Error(`internal_functions: duplicate function "${name}" in ${f}`);
    }
    internalFunctions[name] = fn;
  }
}

// ─────────────────────────────────────────────────────────────
// Validator helper — driven off the metadata above.
//
// Returns null on success or { error: '...' } on failure. Used by
// routes/workflows.js (and, in a future slice, routes/sequences.js) for
// save-time validation of internal_function step configs.
//
// This helper covers shape, types, enums, exclusiveOneOf, and requiredWith.
// Specialized parse-checks (parseUserDateTime, ms()) live in
// validateInternalFunctionParams further down (relocated here from
// routes/workflows.js in scheduled-jobs Slice 5).
// ─────────────────────────────────────────────────────────────

const PLACEHOLDER_RE = /\{\{[^}]+\}\}/;

function _isNullishParam(v) {
  return v === undefined || v === null || v === '';
}

function _isProvided(params, name) {
  if (!(name in params)) return false;
  return !_isNullishParam(params[name]);
}

// `nullishSkipsBlock` marks a param where explicit-null is a MEANINGFUL VALUE
// with its own runtime semantics — not an absent param. Presence checks on such
// params therefore use key-presence rather than value-presence, so the
// precompute-and-gate pattern (apptService.createAppt et al.) saves cleanly.
//
// Current carriers:
//   wait_for.at / schedule_resume.resumeAt — null = "skip this block, jump to
//     skipToStep" (the flag's original, narrower meaning — hence the name).
//   set_next.value — null = "end the workflow normally" (control.js). Its own
//     description has always documented null as a legal value, but the param is
//     required:true, so {value:null} — the documented idiom, live on wf28 s6 —
//     hit "value is required" and 400'd at save. required stays ON: omitting
//     `value` entirely is NOT the same thing (the engine's
//     `next_step !== undefined` guard makes a valueless set_next a silent
//     fall-through to the next step), so the step must still declare an intent.
function _isPresentForGroup(params, spec, name) {
  if (spec && spec.nullishSkipsBlock) return name in params;
  return _isProvided(params, name);
}

function _validateType(spec, v) {
  switch (spec.type) {
    case 'string':
    case 'placeholder_string':
      if (typeof v === 'string') return null;

      // strictString: a string is the ONLY acceptable form — skip every
      // widening below. Carried by the ten params whose RUNTIME hard-rejects
      // a non-string, so a number fails HERE at save time (400) with a precise
      // message rather than deferring to a runtime throw on first execution:
      //   parse_pdf.pages          — services/pdfService.js (parsePageRangeSyntax)
      //   query_db.from            — db.js  _qdbValidateId
      //   update_db.table          — db.js  _wdbValidateTable
      //   insert_db.table          — db.js  _wdbValidateTable
      //   update_db.set_column     — db.js
      //   update_db.where_column   — db.js
      //   set_setting.key          — system.js
      //   get_setting.key          — system.js
      //   get_settings.keys        — system.js (csv; runtime also accepts an
      //                              ARRAY, but only via placeholder resolution
      //                              — a hardcoded array literal in config is
      //                              still rejected here at save time)
      //   query_ai.prompt          — ai.js
      // plus three where a number is simply meaningless (users.js — see the
      // note above list_users.ids):
      //   lookup_user.fields / list_users.role / list_users.fields
      // (placeholderAllowed still wins where set — the {{token}} bypass runs in
      // validateParamsAgainstMeta BEFORE _validateType, so a placeholder on one
      // of these never reaches this line.)
      if (spec.strictString) return 'must be a string';

      // FINITE NUMBERS pass a string param — globally, for every non-strict
      // spec.
      //
      // The `number`/`integer` cases below already coerce the other direction
      // (a numeric STRING passes a numeric param), and the string case
      // rejecting a number made that asymmetry an edit-lock: `set_next.value`
      // is typed string but its own example is `5`, and 8 live steps store a
      // bare step number there (wf1/2/15/16 s*), as does evaluate_condition's
      // comparison operand (`value: 1`) and run_task_digest's `user: 6`.
      // Booleans, objects, and arrays are still rejected here unless a per-spec
      // flag below opts them in.
      if (typeof v === 'number' && Number.isFinite(v)) return null;

      // OPT-IN WIDENINGS — per-spec, never global.
      //
      // objectAllowed: a plain object literal passes. For params whose runtime
      //   dual-accepts object-or-string (create_log.data / phone_log.data →
      //   logService.createLogEntry stringifies an object; 7 live steps pass
      //   nested {to,from,status,direction,…} blobs).
      // booleanAllowed: a boolean passes. For comparison OPERANDS, whose JSDoc
      //   type is genuinely `{any}` (evaluate_condition.value — wf15 s1 / wf16
      //   s1 compare against literal `true`, and coercing that to the string
      //   "true" would silently INVERT the branch: `true == true` is true but
      //   `true == "true"` is false).
      if (spec.objectAllowed && v !== null && typeof v === 'object' && !Array.isArray(v)) return null;
      if (spec.booleanAllowed && typeof v === 'boolean') return null;

      return 'must be a string';
    case 'number': {
      let n = v;
      if (typeof n === 'string' && n.trim() !== '') n = Number(n);
      if (typeof n !== 'number' || !Number.isFinite(n)) return 'must be a number';
      if (spec.min !== undefined && n < spec.min) return `must be >= ${spec.min}`;
      if (spec.max !== undefined && n > spec.max) return `must be <= ${spec.max}`;
      return null;
    }
    case 'integer': {
      let n = v;
      if (typeof n === 'string' && n.trim() !== '') n = Number(n);
      if (typeof n !== 'number' || !Number.isInteger(n)) return 'must be an integer';
      if (spec.min !== undefined && n < spec.min) return `must be >= ${spec.min}`;
      if (spec.max !== undefined && n > spec.max) return `must be <= ${spec.max}`;
      return null;
    }
    case 'boolean':
      if (typeof v !== 'boolean') return 'must be a boolean';
      return null;
    case 'enum':
      if (!Array.isArray(spec.enum) || !spec.enum.includes(v)) {
        return `must be one of: ${(spec.enum || []).join(', ')}`;
      }
      return null;
    case 'iso_datetime':
      // Shape only — specialized parsing happens in phase 2 of
      // validateInternalFunctionParams below (parseUserDateTime + ms()
      // dispatch). resumeAt accepts numbers (ms).
      if (typeof v !== 'string' && typeof v !== 'number') {
        return 'must be a string or number';
      }
      return null;
    case 'duration':
      // Shape only — specialized ms() check happens in phase 2 of
      // validateInternalFunctionParams below.
      if (typeof v !== 'string' && typeof v !== 'number') {
        return 'must be a duration string or number';
      }
      return null;
    case 'object':
      if (typeof v !== 'object' || Array.isArray(v) || v === null) {
        return 'must be a JSON object';
      }
      return null;
    case 'array':
      if (!Array.isArray(v)) return 'must be a JSON array';
      return null;
    default:
      return null;
  }
}

function validateParamsAgainstMeta(meta, params) {
  if (!meta || !Array.isArray(meta.params)) return null;
  if (params == null) params = {};
  if (typeof params !== 'object' || Array.isArray(params)) {
    return { error: 'params must be a JSON object' };
  }

  const exGroups = meta.exclusiveOneOf || [];
  const rwGroups = meta.requiredWith   || [];

  // Resolve specs by name once for the group-presence checks
  const specByName = new Map(meta.params.map(p => [p.name, p]));

  // exclusiveOneOf — exactly one must be set (key-present for nullishSkipsBlock params)
  for (const group of exGroups) {
    const present = group.filter(name => _isPresentForGroup(params, specByName.get(name), name));
    if (present.length === 0) {
      return { error: `must include exactly one of: ${group.join(', ')}` };
    }
    if (present.length > 1) {
      return { error: `must include only one of: ${group.join(', ')} (got: ${present.join(', ')})` };
    }
  }

  // requiredUnless — [param, waiver]: the param must be set unless the waiver
  // param is LITERALLY true (C7: send_email's `from` unless `promotional`).
  // The waiver is a boolean checkbox the editors materialize explicitly, so
  // this is decidable at save; a string 'true' or a {{placeholder}} does NOT
  // waive — stricter at save than the runtime truthiness, never looser.
  for (const [name, waiver] of meta.requiredUnless || []) {
    if (params[waiver] === true) continue;
    if (!_isPresentForGroup(params, specByName.get(name), name)) {
      return { error: `${name} is required (unless ${waiver} is on)` };
    }
  }

  // requiredWith — at least one must be set
  for (const group of rwGroups) {
    const present = group.filter(name => _isPresentForGroup(params, specByName.get(name), name));
    if (present.length === 0) {
      return { error: `must include at least one of: ${group.join(', ')}` };
    }
  }

  // Per-param type and required checks
  const inAnyGroup = new Set([
    ...exGroups.flat(),
    ...rwGroups.flat(),
  ]);

  for (const spec of meta.params) {
    const provided = _isProvided(params, spec.name);
    const keyPresent = spec.name in params;

    if (spec.required && !provided && !inAnyGroup.has(spec.name)) {
      // Honor nullishSkipsBlock for required-but-can-skip params (resumeAt)
      if (spec.nullishSkipsBlock && keyPresent) {
        // present-but-null is valid for skip-block; skip type check below
        continue;
      }
      return { error: `${spec.name} is required` };
    }
    if (!provided) {
      // For nullishSkipsBlock params that are part of a group and key-present-but-null,
      // we've already counted them present in the group check. Skip type validation.
      continue;
    }

    const v = params[spec.name];

    // Placeholder bypass for string-typed fields that allow it
    if (spec.placeholderAllowed && typeof v === 'string' && PLACEHOLDER_RE.test(v)) {
      continue;
    }

    const typeErr = _validateType(spec, v);
    if (typeErr) return { error: `${spec.name}: ${typeErr}` };
  }

  return null;
}


// ─────────────────────────────────────────────────────────────
// Full param validator — phase 1 (meta shape, via
// validateParamsAgainstMeta above) + phase 2 (specialized parse-checks for
// iso_datetime / duration string forms via parseUserDateTime + ms()).
//
// Relocated from routes/workflows.js (scheduled-jobs Slice 5) so the
// workflow routes and the scheduled-jobs routes validate internal_function
// params identically. Helper names keep their historical _wf prefix from
// the workflows.js era so the move is auditable against git history.
//
// Functions without __meta are passed through (engine validates at run
// time — legacy permissive behavior).
//
// Returns null on success, or { status, error } on failure.
// ─────────────────────────────────────────────────────────────

function _wfHasPlaceholder(s) {
  return typeof s === 'string' && PLACEHOLDER_RE.test(s);
}

// iso_datetime fields accept three string shapes at runtime: date-leading
// strings (parseUserDateTime), duration strings (ms()), and plain numbers
// (ms-from-now). Validate accordingly when not a placeholder.
function _wfValidateIsoDatetimeString(label, v) {
  if (typeof v === 'number') return null;
  if (typeof v !== 'string') return { error: `${label} must be a string or number` };
  if (_wfHasPlaceholder(v)) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(v)) {
    try {
      const parsed = parseUserDateTime(v);
      if (!parsed) return { error: `${label} is empty after trim: "${v}"` };
    } catch (err) {
      return { error: `${label}: ${err.message}` };
    }
    return null;
  }
  if (ms(v) === undefined) {
    return { error: `${label}: "${v}" is not a valid duration or datetime (use "30s","10m","2h","1d", or an ISO datetime like "2026-05-01T14:30:00")` };
  }
  return null;
}

function _wfValidateDurationString(label, v) {
  if (typeof v === 'number') return null;
  if (typeof v !== 'string') return { error: `${label} must be a duration string or number` };
  if (_wfHasPlaceholder(v)) return null;
  if (ms(v) === undefined) {
    return { error: `${label}: "${v}" is not a valid duration (use "30s","10m","2h","1d", or a millisecond number)` };
  }
  return null;
}

function validateInternalFunctionParams(functionName, params) {
  if (functionName === undefined || functionName === null || functionName === '') return null; // none given; 0 and false are refused below

  // P11 closure (A17.4): an unknown function_name used to pass save (no
  // __meta found meant permissive) and fail only at run time. All 44 function
  // names on live workflow steps resolve and all 104 registry functions carry
  // __meta (measured 2026-10-24), so nothing is grandfathered. Registered but
  // meta-less stays permissive — the legacy branch below — in case a function
  // is ever added without meta.
  // Own-property, non-`__` names only (A18.2): `toString`, `constructor` and
  // `hasOwnProperty` resolve through Object.prototype, and the `__` helpers
  // (`__getAllMeta`, `__validateFunctionParams`, …) are own functions of the
  // registry object — all callable, none an internal function, and all used
  // to fall into the meta-less permissive branch. The same check
  // validateSequenceFunctionStep below has carried since the P11 sequence
  // half. Zero live rows refused: the 44 workflow-step and 8 sequence-step
  // names all pass, and the 5 scheduled-job names that fail (four alert-test
  // fixtures and one OAuth one-off, all completed/failed one-time rows) were
  // already unknown before this check (measured 2026-10-26).
  const own = typeof functionName === 'string' && !functionName.startsWith('__') &&
    Object.prototype.hasOwnProperty.call(internalFunctions, functionName);
  const fn = own ? internalFunctions[functionName] : undefined;
  if (typeof fn !== 'function') {
    return { status: 400, error: `Unknown function_name "${functionLookupKey(functionName)}" — not a registered internal function` };
  }
  const meta = fn.__meta ? fn.__meta : null;
  if (!meta) {
    // No metadata — preserve legacy permissive behavior (engine validates at run time)
    if (params == null) return null;
    if (typeof params !== 'object' || Array.isArray(params)) {
      return { status: 400, error: 'params must be a JSON object' };
    }
    return null;
  }

  // P11 closure: params null/absent used to skip validation entirely, so a
  // function with required params saved clean and failed at run time.
  // validateParamsAgainstMeta treats null as {} — let it run the required
  // checks. (Live base: one params-less step, wf1 noop — validates clean.)
  if (params == null) params = {};

  // Phase 1 — generic shape/type/group validation
  const metaErr = validateParamsAgainstMeta(meta, params);
  if (metaErr) return { status: 400, error: metaErr.error };

  // P11 closure: a param key the function never declared used to pass save
  // silently; the engine then ignores it (or, for `_`-prefixed keys,
  // overwrites it), so a typo'd param name reads as "ran but did nothing".
  // Zero live steps and zero editable scheduled jobs carry an undeclared key
  // (measured 2026-10-24; job 2514's inert `to` is a completed one-time row).
  if (Array.isArray(meta.params) && typeof params === 'object' && !Array.isArray(params)) {
    const declared = new Set(meta.params.map((spec) => spec.name));
    const undeclared = Object.keys(params).filter((key) => !declared.has(key));
    if (undeclared.length) {
      return {
        status: 400,
        error: `${functionName} params contains undeclared key${undeclared.length > 1 ? 's' : ''}: ` +
               `${undeclared.join(', ')} — this function takes ${[...declared].join(', ') || 'no params'}`,
      };
    }
  }

  // Phase 2 — specialized parse-checks for iso_datetime / duration string forms
  if (typeof params !== 'object' || params === null) return null; // already validated above
  if (!Array.isArray(meta.params)) return null; // meta without params array — nothing to phase-2 check
  for (const spec of meta.params) {
    if (!(spec.name in params)) continue;
    const v = params[spec.name];
    if (v === null || v === '' || v === 'null') continue; // nullishSkipsBlock handled by phase 1

    if (spec.type === 'iso_datetime') {
      const err = _wfValidateIsoDatetimeString(`${functionName} params.${spec.name}`, v);
      if (err) return { status: 400, error: err.error };
    } else if (spec.type === 'duration') {
      const err = _wfValidateDurationString(`${functionName} params.${spec.name}`, v);
      if (err) return { status: 400, error: err.error };
    }

    // csvList — see the CSV LIST PARAMS block below. Direct-value form
    // (workflow steps, scheduled jobs): the value IS the list, so check it
    // as-is. Placeholders are unknowable at save time and get skipped —
    // the function's own runtime guard owns those.
    if (spec.csvList && typeof v === 'string' && !_wfHasPlaceholder(v)) {
      const err = _validateCsvListValue(`${functionName} params.${spec.name}`, v, v);
      if (err) return { status: 400, error: err.error };
    }
  }

  return null;
}


// ─────────────────────────────────────────────────────────────
// CSV LIST PARAMS + THE params_mapping CONVENTION
//
// A param spec carrying `csvList: true` takes a comma-separated list in ONE
// string (advance_stage.only_from / only_from_role are the current carriers).
// Two authoring surfaces reach these, and they disagree about quoting:
//
//   direct value    (workflow_steps.config.params, scheduled_jobs) —
//                   the stored string IS the value:            lead,none
//   params_mapping  (trigger_rule_actions, hook_targets, the ingest rule
//                   actions) — the stored string is a MAPPING EXPRESSION,
//                   and a single-quoted string means "literal":  'lead,none'
//
// resolveParamsMapping (lib/actionDispatchers, mirrored in services/hookService)
// strips exactly ONE surrounding quote pair. It does NOT parse a list of
// literals. So the plausible-looking
//
//     "only_from": "'lead','none'"
//
// resolves to the string  lead','none  → guard ["lead'", "'none"] — tokens that
// can never match a stage_key, and where "'none'" never reaches the lowercase
// 'none' sentinel test. The rule then skips 100% of the time while reporting
// status 'matched' / action 'success' / reason 'guard', i.e. indistinguishable
// from a legitimately-guarded miss (Aug 2026, trigger rule 12 postmortem).
//
// advance_stage rejects this at RUNTIME, but a rule that can only fail once a
// live event fires is the booby trap _validateActions already warns about —
// hence the save-time check here.
//
// Scope is deliberately narrow: only params DECLARED csvList are checked, and
// only when the mapping value is in literal form. A dot-path mapping
// ("only_from": "some.field") resolves to an unknowable value at save time and
// is left to the runtime guard. Quote rejection is NOT generic across all
// params — a note literal may legitimately contain an apostrophe
// ("'Client's intake received'"), and no stage_key or template role can.
// ─────────────────────────────────────────────────────────────

const CSV_LIST_QUOTE_RE = /['"]/;

// ─────────────────────────────────────────────────────────────
// BARE-SCALAR MAPPING STRINGS
//
// A params_mapping string is a dot-path unless single-quoted, so "22", "0",
// "true", "null" are lookups of keys literally NAMED 22 / 0 / true / null on
// the transform output — undefined in every real config. Nobody authors that
// on purpose: it is what a stored JSON number became after a lossy UI round
// trip (public/automation/paramsMapping.js before _parseValue). Live
// 2026-09-22: trigger rule 19's create_task had been saved with
// assigned_to 22 / assigned_by 0; a UI re-save to add two email actions
// rewrote them as "22" / "0", and every later fire failed with
// "create_task requires assigned_to" while the rule's emails still went out.
//
// Rejected at save time on every surface that calls validateParamsMapping
// (trigger actions, email-ingest actions, hook targets). Leading-zero digit
// strings ("007") are rejected too — equally meaningless as a path; quote
// them if the literal is intended.
// ─────────────────────────────────────────────────────────────
const PM_BARE_SCALAR_RE = /^\s*(?:-?\d+(?:\.\d+)?|true|false|null)\s*$/;

/**
 * Mirrors resolveParamsMapping's literal rule EXACTLY: a string of length ≥ 2
 * that both starts and ends with a single quote is a literal, and one outer
 * pair is stripped. Returns the resolved literal, or null for anything that is
 * not literal-form (dot-path, '$', non-string) — those are unknowable here.
 */
function _pmResolveLiteral(source) {
  if (typeof source !== 'string' || source.length < 2) return null;
  if (!(source.startsWith("'") && source.endsWith("'"))) return null;
  return source.slice(1, -1);
}

/**
 * Shared csvList body check. `resolved` is the value the function will actually
 * receive; `authored` is what the user typed (quoted for params_mapping, bare
 * for direct values) and appears in the error so the fix is obvious.
 * Returns null or { error }.
 */
function _validateCsvListValue(label, resolved, authored) {
  if (resolved == null || String(resolved).trim() === '') return null; // blank → unguarded, legal

  if (CSV_LIST_QUOTE_RE.test(resolved)) {
    const extra = resolved === authored
      ? ''
      : ` ${JSON.stringify(authored)} resolves to ${JSON.stringify(resolved)}.`;
    return {
      error: `${label}: pass ONE comma-separated list — 'lead,none' — not a list of `
           + `quoted literals — 'lead','none'. Only the outer quote pair is stripped, so `
           + `the second form builds a list that can never match.${extra}`,
    };
  }

  const tokens = String(resolved).split(',').map(s => s.trim()).filter(s => s !== '');
  if (!tokens.length) {
    return { error: `${label}: must contain at least one entry when provided` };
  }
  return null;
}

/**
 * Save-time validation for the params_mapping convention.
 *
 * Only checks what is knowable before dispatch: (1) any mapping string that is
 * a bare JSON scalar ("22", "true" — see BARE-SCALAR MAPPING STRINGS), and
 * (2) params declared csvList whose mapping value is in literal form.
 * Everything else passes through to the runtime guard. Returns null on success, or { status, error, param } on
 * failure — { status, error } matches validateInternalFunctionParams so callers
 * handle both alike; `param` is the offending param NAME, for callers that
 * report errors as {field, message} pairs (the ingest validators) rather than
 * as a thrown 400 (triggerService).
 */
function validateParamsMapping(functionName, paramsMapping) {
  if (!functionName) return null;
  if (paramsMapping == null) return null;
  if (typeof paramsMapping !== 'object' || Array.isArray(paramsMapping)) {
    return { status: 400, error: 'params_mapping must be a JSON object' };
  }

  // Bare-scalar STRINGS — generic across every param and every function,
  // meta-less ones included, so it runs before the meta gate below.
  for (const [param, source] of Object.entries(paramsMapping)) {
    if (typeof source === 'string' && PM_BARE_SCALAR_RE.test(source)) {
      const v = source.trim();
      return {
        status: 400,
        param,
        error: `${functionName} params_mapping.${param}: "${v}" is a dot-path lookup of a `
             + `key named ${v} (always undefined), not the value ${v}. Store it as a JSON `
             + `value (${v} unquoted in the JSON) or as a literal string ('${v}').`,
      };
    }
  }

  const fn = internalFunctions[functionName];
  const meta = (fn && fn.__meta) ? fn.__meta : null;
  if (!meta || !Array.isArray(meta.params)) return null; // unregistered / meta-less — runtime owns it

  for (const spec of meta.params) {
    if (!spec.csvList) continue;
    if (!(spec.name in paramsMapping)) continue;

    const authored = paramsMapping[spec.name];
    const resolved = _pmResolveLiteral(authored);
    if (resolved === null) continue; // dot-path / '$' / non-string — unknowable at save time

    const err = _validateCsvListValue(
      `${functionName} params_mapping.${spec.name}`, resolved, authored
    );
    if (err) return { status: 400, param: spec.name, error: err.error };
  }

  return null;
}

// ─────────────────────────────────────────────────────────────
// Sequence function-step validator — P11 sequence half (A18.2 prerequisite)
//
// sequence_steps of action_type sms / email / task / internal_function all
// dispatch the SAME way at run time: lib/sequenceEngine executeStep builds
// `{ ...resolvedConfig, type: 'internal_function' }` and hands it to
// lib/job_executor executeJob, which calls
// internalFunctions[action_config.function_name](action_config.params, db).
// The action_type label does not select the function — function_name does,
// and executeJob throws "Unknown internal function" when it is absent. So the
// contract for all four types is the internal-function contract:
//   - function_name present, a registered OWN, non-`__` registry function (an
//     Object.prototype member or a `__` helper is a callable property of the
//     registry object but not an internal function);
//   - not __meta.workflowOnly: those need the workflow engine's context (step
//     results, pause/resume, variables) that a sequence step does not have —
//     the native sequence picker (GET /workflows/functions `sequence`) already
//     excludes them;
//   - params validated by validateInternalFunctionParams above: undeclared
//     keys refused by name, params null/absent validated as {}, required
//     params fail here rather than at run time.
// Top-level action_config keys other than function_name/params (set_vars,
// `_comment`) are not consumed by executeJob and are left alone; the `type`
// key is refused separately by routes/sequences.js validateStepConfig.
//
// Zero grandfathering: all 155 live sms/email/task/internal_function steps
// (current + historical versions; no drafts existed) pass every check here
// (measured 2026-10-26).
//
// Other action types return null (webhook / start_workflow have their own
// validators). Returns null on success, or { status, error } on failure.
// ─────────────────────────────────────────────────────────────
const SEQUENCE_FUNCTION_ACTION_TYPES = ['sms', 'email', 'task', 'internal_function'];

function validateSequenceFunctionStep(actionType, actionConfig) {
  if (!SEQUENCE_FUNCTION_ACTION_TYPES.includes(actionType)) return null;
  if (actionConfig == null || typeof actionConfig !== 'object' || Array.isArray(actionConfig)) {
    return { status: 400, error: 'action_config must be a JSON object' };
  }
  const fnName = actionConfig.function_name;
  if (typeof fnName !== 'string' || !fnName.trim()) {
    return { status: 400, error: `action_config.function_name is required — a ${actionType} step runs an internal function` };
  }
  if (fnName.startsWith('__') || !Object.prototype.hasOwnProperty.call(internalFunctions, fnName) ||
      typeof internalFunctions[fnName] !== 'function') {
    return { status: 400, error: `Unknown function_name "${fnName}" — not a registered internal function` };
  }
  const meta = internalFunctions[fnName].__meta;
  if (meta && meta.workflowOnly) {
    return { status: 400, error: `"${fnName}" is workflow-only — a sequence step runs it without the workflow engine's context; use a start_workflow step to run it from a sequence` };
  }
  return validateInternalFunctionParams(fnName, actionConfig.params);
}

// Expose validator and a helper to fetch meta on the registry.
internalFunctions.__validateParamsAgainstMeta = validateParamsAgainstMeta;
internalFunctions.__validateFunctionParams = validateInternalFunctionParams;
internalFunctions.__validateSequenceFunctionStep = validateSequenceFunctionStep;
// params_mapping surfaces (trigger rules, hook targets, ingest rule actions).
// Distinct from __validateFunctionParams: that one sees FINAL values, this one
// sees MAPPING EXPRESSIONS. See the CSV LIST PARAMS block above.
internalFunctions.__validateParamsMapping = validateParamsMapping;
internalFunctions.__getMeta = (name) => {
  const fn = internalFunctions[name];
  return fn && fn.__meta ? fn.__meta : null;
};
internalFunctions.__getAllMeta = () => {
  const out = {};
  for (const [name, fn] of Object.entries(internalFunctions)) {
    if (typeof fn === 'function' && fn.__meta) out[name] = fn.__meta;
  }
  return out;
};

// Preserved public handle for the firm-number cache reset (the cache itself
// moved to services/phoneIngestService.js with the phone_log pipeline). Any
// external caller of internalFunctions.__resetFirmNumberCache keeps working.
internalFunctions.__resetFirmNumberCache = require('../../services/phoneIngestService').resetFirmNumberCache;

module.exports = internalFunctions;