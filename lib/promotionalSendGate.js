'use strict';
// The promotional-send capability gate (C7, review B1), shared by every
// surface that accepts an authored internal-function step: the workflow step
// writers and test-step (routes/workflows.js), sequence steps (routes/sequences.js),
// scheduled jobs (routes/scheduled_jobs.js), trigger-rule actions
// (routes/api.triggers.js) and hook targets (routes/api.hooks.js). The
// codeStepGate pattern.
//
// WHY: a send_email step with `promotional` truthy is a MARKETING send — it
// goes out from the bulk/SES transport with the compliance footer, outside
// the campaign engine. D13 ruled who may send marketing: the campaigns.bulk
// capability (admin role). Without this gate any staff JWT (or any scoped
// API key) could author (or test-run) such a step and send marketing mail
// with no capability and no audit (found in C7's review, 2026-11-05). A
// NULL-scope machine key passes can() for EVERY capability by design
// (lib/capabilities machine trust) — this gate neither widens nor narrows
// that.
//
// FAIL CLOSED on indirection: only a LITERALLY-falsy `promotional` (absent,
// null, '', false, 'false', '0', 0) passes ungated. Anything else — true in
// any spelling, or a {{placeholder}} that would resolve later, out of this
// gate's sight — needs the capability. send_sms is not gated here: its
// promotional is refused at run time whoever asks (D1).
//
// The NAME is judged the same way, because the engines look a function up as an
// object key (internalFunctions[name]), which turns any value into text:
// ['send_email'] runs send_email. So a function_name that is not a plain
// string, or that holds a {{placeholder}} (the workflow and sequence engines
// resolve one there too), counts AS send_email. A plain string is seen through:
// the lookup is exact, so another case or a stray space runs nothing.
// tests/promotionalSendGate.test.js holds this to the executor's own lookup.
//
// A LIVE test (POST /workflows/test-step) is judged on the RESOLVED config, the
// object that runs: refusePromotionalStep on it, after
// refusePromotionalAsWritten on what the caller typed.
//
// Returns null when allowed, or { status, error, message }.

const { can } = require('./capabilities');

const LITERAL_FALSY = new Set([undefined, null, '', false, 'false', '0', 0]);

/** Could the engine run send_email for this function_name? True for every value the gate cannot see through. */
function mayRunSendEmail(functionName) {
  return typeof functionName !== 'string' || functionName === 'send_email' || functionName.includes('{{');
}

/** The core question, however the writer stores its config. */
function refusePromotionalWithoutCapability(auth, functionName, params) {
  if (!mayRunSendEmail(functionName)) return null;
  // params that are themselves a placeholder may resolve to an object that carries promotional.
  const hidden = typeof params === 'string' && params.includes('{{');
  const v = params == null ? undefined : params.promotional;
  if (!hidden && LITERAL_FALSY.has(v)) return null;
  if (can(auth, 'campaigns.bulk')) return null;
  return {
    status: 403,
    error: 'promotional send_email steps require the campaigns.bulk capability',
    message: 'A promotional step sends MARKETING email from the firm\'s bulk transport (D13: campaigns.bulk, admin role). '
      + 'Leave promotional off for an operational send — or ask an administrator to author this step. '
      + 'A {{placeholder}} in promotional is refused the same way: the gate cannot see what it resolves to. '
      + 'So is a function_name that is not a plain function name.',
  };
}

/**
 * Workflow / sequence step shape: config { function_name, params }. Workflows
 * use type 'internal_function'; SEQUENCES also run their 'sms' / 'email' /
 * 'task' action types through executeJob as internal functions with the same
 * config (lib/internal_functions/index.js SEQUENCE_FUNCTION_ACTION_TYPES) —
 * 'email' is the NORMAL type of a sequence email step, so gating only
 * 'internal_function' left it open (re-review B1a, 2026-11-05).
 */
const FUNCTION_STEP_TYPES = new Set(['internal_function', 'sms', 'email', 'task']);

function refusePromotionalStep(auth, stepType, config) {
  if (!FUNCTION_STEP_TYPES.has(stepType) || config == null || typeof config !== 'object') return null;
  return refusePromotionalWithoutCapability(auth, config.function_name, config.params);
}

/**
 * test-step's first look, at the config AS WRITTEN — all a dry run gets, since
 * it sends nothing: a plainly spelled promotional send_email. What this cannot
 * see (a name or params hidden in another shape or a placeholder) is judged for
 * a live run on the resolved config, by refusePromotionalStep.
 */
function refusePromotionalAsWritten(auth, stepType, config) {
  if (config == null || config.function_name !== 'send_email' || typeof config.params === 'string') return null;
  return refusePromotionalStep(auth, stepType, config);
}

/**
 * Trigger-action / hook-target shape: config { function_name, params_mapping }.
 * A mapping's VALUES are dot-paths resolved from the event at dispatch — a
 * save-time gate cannot see what they resolve to, so the PRESENCE of the
 * `promotional` KEY is what needs the capability. An absent key can never
 * become promotional at run time (resolveParamsMapping maps declared keys
 * only). An own `__proto__` key counts as one too: assigned to an object it
 * lends it every param of its value.
 */
const PROMOTIONAL_KEYS = ['promotional', '__proto__'];

function refusePromotionalMapping(auth, functionName, paramsMapping) {
  if (!mayRunSendEmail(functionName)) return null;
  if (paramsMapping == null || typeof paramsMapping !== 'object') return null;
  if (!PROMOTIONAL_KEYS.some((k) => Object.prototype.hasOwnProperty.call(paramsMapping, k))) return null;
  if (can(auth, 'campaigns.bulk')) return null;
  return {
    status: 403,
    error: 'a promotional send_email mapping requires the campaigns.bulk capability',
    message: 'This action maps the promotional param of send_email, which sends MARKETING email from the firm\'s bulk '
      + 'transport (D13: campaigns.bulk, admin role). Drop the promotional key for an operational send — or ask an administrator. '
      + 'A function_name that is not a plain function name is refused the same way.',
  };
}

/**
 * Ingest-rule action shape (email + phone ingest, re-review B1b): one action
 * { action_type, config: { function_name, params_mapping } }, or a rule
 * payload carrying an inline `actions` list of them.
 */
function refusePromotionalIngestAction(auth, action) {
  if (!action || action.action_type !== 'internal_function' || !action.config || typeof action.config !== 'object') return null;
  return refusePromotionalMapping(auth, action.config.function_name, action.config.params_mapping);
}
/**
 * An UPDATE gates the EFFECTIVE action — the stored row merged with the body
 * (the ingestCodeGate precedent). Gating the body alone allowed a two-request
 * bypass: smuggle the promotional mapping in under a workflow-type action
 * (extra config keys are stored), then flip action_type with no config
 * (round-3 review, 2026-11-05).
 */
function refusePromotionalIngestActionUpdate(auth, before, body) {
  const b = body || {};
  const prev = before || {};
  const parseStored = (v) => (typeof v === 'string' ? JSON.parse(v) : v);   // stored rows may carry JSON text
  return refusePromotionalIngestAction(auth, {
    action_type: b.action_type !== undefined ? b.action_type : prev.action_type,
    config: b.config !== undefined ? b.config : parseStored(prev.config),
  });
}

function refusePromotionalIngestRule(auth, payload) {
  for (const a of Array.isArray(payload && payload.actions) ? payload.actions : []) {
    const r = refusePromotionalIngestAction(auth, a);
    if (r) return r;
  }
  return null;
}

module.exports = {
  refusePromotionalWithoutCapability, refusePromotionalStep, refusePromotionalAsWritten, refusePromotionalMapping,
  refusePromotionalIngestAction, refusePromotionalIngestActionUpdate, refusePromotionalIngestRule, FUNCTION_STEP_TYPES,
};
