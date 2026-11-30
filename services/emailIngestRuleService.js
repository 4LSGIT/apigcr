// services/emailIngestRuleService.js
//
/**
 * Email Ingest — Layer 3 Automation Rule Service
 * services/emailIngestRuleService.js
 *
 * Phase 2 Slice 2.3.
 *
 * Evaluates active rows in `email_ingest_rules` against the canonical
 * envelope. Each matching rule may carry an ordered list of actions in
 * `email_ingest_rule_actions`; those actions fire through the SAME action
 * dispatch path the YisraHook system uses (`lib/actionDispatchers.js`),
 * plus a fifth `hook` action type that re-enters the hook pipeline via
 * `hookService.executeHook`.
 *
 * LAYER INDEPENDENCE (core architectural principle — do not change)
 *   Layer 2 (suppression, services/emailIngestSuppressionService) decides
 *   whether the DEFAULT structured log row gets written.
 *   Layer 3 (this file) decides which ACTIONS fire.
 *   BOTH layers always run against the same envelope. A rule's actions fire
 *   whether or not the default log was suppressed. Suppression does NOT gate
 *   automation. The caller (emailIngestService.ingestEmail) runs both and
 *   records each layer's outcome independently in executions.metadata.
 *
 * Pipeline position (set by emailIngestService.ingestEmail):
 *   ...dedup → email_log → direction
 *      → evaluateRules(db, envelope)  ← THIS MODULE (step 6b, always runs)
 *      → firm-to-firm check → Layer 2 suppression eval → conditional default log
 *      → write executions row (status = logging-layer outcome) + metadata
 *
 * Duplicates short-circuit BEFORE either layer runs. Firm-to-firm does NOT
 * gate this layer: it is checked after evaluateRules and skips only the
 * logging side (Layer 2 + the default log), so automation fires on internal
 * firm-to-firm mail too.
 *
 * Match grammar (mirrors Slice 2.1's suppression service exactly)
 *   - 'conditions' mode reuses services/hookFilter.evaluateConditions.
 *   - 'code' mode runs the rule's code body (a function body over `input`,
 *     using `return`) in the QuickJS guest engine in the sandbox child —
 *     lib/guestCode.js, 15 s limit (GUEST_CODE_TIMEOUT_MS). No Intl.
 *   - Throwing match rules log a warning and count as NON-match (fail-safe:
 *     a broken rule never fires actions).
 *   - NULL match_config on conditions mode is treated as NON-match, NOT
 *     match-all. (hookFilter.evaluateConditions(null, …) returns TRUE — for
 *     an automation rule that would silently fire every email's actions,
 *     almost certainly a mistake. Same defensive call as Slice 2.1.)
 *
 * Transform grammar (inlined here, NOT extracted to a shared module per
 * Slice 2.3 scope — mirrors how Slice 2.1 inlined match-eval)
 *   - 'passthrough' → envelope unchanged.
 *   - 'mapper'      → hookMapper.executeMapper(transform_config, envelope).output
 *   - 'code'        → the body in the guest engine (lib/guestCode.js)
 *   A throwing/failed transform → log warning, treat the rule as NON-firing
 *   (don't feed garbage to actions). The warning text is collected and
 *   surfaced to the caller so it can land in executions.metadata.
 *
 * Action dispatch
 *   workflow | sequence | internal_function | http
 *     → actionDispatchers.dispatch(db, action_type, config, transformedInput,
 *         { target: <synthesized>, source:'email_ingest_rule', rule_id, rule_action_id })
 *     The dispatchers read the full hook_targets row off context.target, so we
 *     synthesize a target-shaped object from the action's config (see
 *     _synthesizeTarget). target.id is set to the rule_action_id so the
 *     returned logData.target_id is a meaningful audit handle.
 *   hook
 *     → hookService.executeHook(db, config.slug, wrappedInput) — cross-service
 *       call. The hook re-runs its OWN filter/transform against the unified
 *       event shape { body, headers, query, method, meta }, so we WRAP the
 *       transformed envelope as `body` (Fred's ruling — keeps one convention
 *       across webhook- and ingest-invoked hooks). Result normalized to the
 *       actionDispatchers {status, error?, result?} shape.
 *
 *   Action failures are isolated: one action throwing/failing does NOT abort
 *   the remaining actions in the same rule. Each outcome is captured.
 *
 * No caching — every ingest hits the DB. ~100 emails/day forever = trivial.
 * Live SQL rule edits propagate immediately. (Slice 2.1 precedent.)
 *
 * CRUD (Phase 3) lives in this file's CRUD section below; routes in
 * routes/api.emailIngest.js (/api/email-ingest/rules…).
 */

const { evaluateConditions } = require('./hookFilter');
const hookMapper = require('./hookMapper');
// Code bodies run in the QuickJS guest engine in the sandbox child — never in
// this process (lib/guestCode.js; CLAUDE.md custom_code invariant).
const guestCode = require('../lib/guestCode');
const _consoleWarn = (...args) => console.warn(...args);
const actionDispatchers = require('../lib/actionDispatchers');
// hookService is required for the 'hook' action type (cross-service call).
// Circular-require check (Slice 2.3): hookService → lib/actionDispatchers →
// {hookMapper, credentialInjection, lazy: workflow_engine/sequenceEngine/
// internal_functions}. None of those require emailIngestService or this file.
// emailIngestService requires THIS file; hookService does not. No cycle.
const hookService = require('./hookService');


// ─────────────────────────────────────────────────────────────
// LOADER
// ─────────────────────────────────────────────────────────────

/**
 * Load active rules with their (active) actions joined in.
 *
 * Two queries (rules, then actions) rather than one JOIN, to avoid
 * row-fan-out duplication of the rule columns and to keep the in-memory
 * assembly trivial. Volume is tiny.
 *
 * Rules ordered by position ASC, id ASC. Actions ordered by position ASC,
 * id ASC within each rule.
 *
 * @param {object} db
 * @returns {Promise<Array<{
 *   id:number, name:string, match_mode:string, match_config:any,
 *   transform_mode:string, transform_config:any,
 *   actions: Array<{id:number, action_type:string, config:any, position:number}>
 * }>>}
 */
async function listActiveRules(db) {
  const [rules] = await db.query(
    `SELECT id, name, match_mode, match_config, transform_mode, transform_config
       FROM email_ingest_rules
      WHERE active = 1
      ORDER BY position ASC, id ASC`
  );
  if (!rules.length) return [];

  const ruleIds = rules.map(r => r.id);
  const placeholders = ruleIds.map(() => '?').join(',');
  const [actions] = await db.query(
    `SELECT id, rule_id, action_type, config, position
       FROM email_ingest_rule_actions
      WHERE active = 1
        AND rule_id IN (${placeholders})
      ORDER BY rule_id ASC, position ASC, id ASC`,
    ruleIds
  );

  const actionsByRule = new Map();
  for (const a of actions) {
    if (!actionsByRule.has(a.rule_id)) actionsByRule.set(a.rule_id, []);
    actionsByRule.get(a.rule_id).push({
      id:          a.id,
      action_type: a.action_type,
      config:      a.config,
      position:    a.position,
    });
  }

  for (const r of rules) {
    r.actions = actionsByRule.get(r.id) || [];
  }
  return rules;
}


// ─────────────────────────────────────────────────────────────
// MATCH EVALUATION  (mirrors Slice 2.1 suppression service)
// ─────────────────────────────────────────────────────────────

/**
 * @returns {boolean} true if the rule matches the envelope.
 */
// ASYNC: code mode awaits the guest. Every caller awaits — an un-awaited
// promise is truthy, so a dropped await would make every rule match.
// `warn` / `runCode` are the preview seams (ingestRulePreviewService): a
// per-call warning sink (no caller passes one since Casey v2 S6d-1 — the
// console default runs), and guestCode.batchRunner (a whole corpus in one
// child) or guestCode.laneRunner — either pins the PREVIEW lane over the
// events lane named below. Production passes neither and runs in the events
// lane, which hooks and previews cannot starve (lib/guestCode.js LANES).
async function _evaluateMatch(rule, envelope, { warn = _consoleWarn, runCode = guestCode.runBody } = {}) {
  // Defensive JSON parse — mysql2 returns json columns as objects, but a
  // pre-stringified value can sneak in. Same guard as the suppression service.
  let config = rule.match_config;
  if (typeof config === 'string') {
    try {
      config = JSON.parse(config);
    } catch (e) {
      warn(
        `[emailIngestRule] rule ${rule.id} (${rule.name}): ` +
        `match_config is not parseable JSON — treating as non-match`
      );
      return false;
    }
  }

  if (rule.match_mode === 'conditions') {
    // NULL → non-match (NOT match-all). See module header + Slice 2.1.
    if (config == null) {
      warn(
        `[emailIngestRule] rule ${rule.id} (${rule.name}): ` +
        `NULL match_config on conditions mode — treating as non-match. ` +
        `For an explicit always-match, use {operator:'and', conditions:[]}.`
      );
      return false;
    }
    try {
      return !!evaluateConditions(config, envelope);
    } catch (err) {
      warn(
        `[emailIngestRule] rule ${rule.id} (${rule.name}) ` +
        `conditions error: ${err.message}`
      );
      return false;
    }
  }

  if (rule.match_mode === 'code') {
    const code = typeof config === 'string' ? config : config?.code;
    if (!code) {
      warn(
        `[emailIngestRule] rule ${rule.id} (${rule.name}): ` +
        `empty code on code mode — treating as non-match`
      );
      return false;
    }
    try {
      return (await runCode(code, envelope, {
        timeoutMs: guestCode.DEFAULT_TIMEOUT_MS, truthy: true, label: 'emailIngestRule code', lane: guestCode.LANES.events,
      })) === true;
    } catch (err) {
      warn(
        `[emailIngestRule] rule ${rule.id} (${rule.name}) ` +
        `code error: ${err.message}`
      );
      return false;
    }
  }

  warn(
    `[emailIngestRule] rule ${rule.id} (${rule.name}): ` +
    `unknown match_mode '${rule.match_mode}' — treating as non-match`
  );
  return false;
}


// ─────────────────────────────────────────────────────────────
// TRANSFORM EVALUATION  (inlined — not a shared module, per scope)
// ─────────────────────────────────────────────────────────────

/**
 * Run the rule's transform against the envelope.
 *
 * @returns {{ ok:true, output:object } | { ok:false, error:string }}
 *   ok:false means the transform threw / failed — the caller treats the rule
 *   as non-firing and records the warning. (passthrough always succeeds.)
 */
async function _runTransform(rule, envelope, { warn = _consoleWarn, runCode = guestCode.runBody } = {}) {
  const mode = rule.transform_mode || 'passthrough';

  if (mode === 'passthrough') {
    return { ok: true, output: envelope };
  }

  // Defensive parse of transform_config (json column; may arrive stringified).
  let config = rule.transform_config;
  if (typeof config === 'string') {
    try {
      config = JSON.parse(config);
    } catch (e) {
      return {
        ok: false,
        error: `transform_config is not parseable JSON: ${e.message}`,
      };
    }
  }

  if (mode === 'mapper') {
    // hookMapper.executeMapper(rules, input) → { output, errors }.
    // executeMapper expects an ARRAY of mapping rules. transform_config IS
    // that array. If it isn't an array, executeMapper returns {output:{},
    // errors:[]} (empty), which would silently produce {} — guard explicitly.
    if (!Array.isArray(config)) {
      return {
        ok: false,
        error: `mapper transform_config must be an array of mapping rules`,
      };
    }
    try {
      const { output, errors } = hookMapper.executeMapper(config, envelope);
      // Per-rule mapper errors are non-fatal in the hook system (it still
      // delivers the partial output). We mirror that: errors are surfaced as
      // a warning string but do NOT fail the transform — the actions get the
      // partial output, same as a hook target would.
      if (errors && errors.length) {
        warn(
          `[emailIngestRule] rule ${rule.id} (${rule.name}) mapper warnings: ` +
          errors.join('; ')
        );
      }
      return { ok: true, output };
    } catch (err) {
      return { ok: false, error: `mapper transform threw: ${err.message}` };
    }
  }

  if (mode === 'code') {
    const code = typeof config === 'string' ? config : config?.code;
    if (!code) {
      return { ok: false, error: `empty code on code transform mode` };
    }
    try {
      const output = await runCode(code, envelope, {
        timeoutMs: guestCode.DEFAULT_TIMEOUT_MS, label: 'emailIngestRule code', lane: guestCode.LANES.events,
      });
      if (output == null || typeof output !== 'object') {
        return {
          ok: false,
          error: `code transform must return an object (got ${typeof output})`,
        };
      }
      return { ok: true, output };
    } catch (err) {
      return { ok: false, error: `code transform threw: ${err.message}` };
    }
  }

  return { ok: false, error: `unknown transform_mode '${mode}'` };
}


// ─────────────────────────────────────────────────────────────
// TARGET SYNTHESIS for actionDispatchers
//
// The dispatchers read a full hook_targets row off context.target:
//   - all four stamp logData.target_id = target.id
//   - http reads url / method / headers / body_mode / body_template /
//     credential_id directly off the row (config is unused for http)
//   - workflow/sequence/internal_function read their settings off the parsed
//     `config` arg, NOT the target row.
//
// So we synthesize a target whose id is the rule_action_id (meaningful audit
// handle) and, for http, whose delivery fields come from the action config.
// ─────────────────────────────────────────────────────────────

function _synthesizeTarget(action) {
  const cfg = (action.config && typeof action.config === 'object') ? action.config : {};
  // For http, the dispatcher reads these off the target row. For the other
  // types they're ignored. Setting them unconditionally is harmless.
  return {
    id:            action.id,
    url:           cfg.url || null,
    method:        cfg.method || 'POST',
    headers:       cfg.headers || {},
    body_mode:     cfg.body_mode || null,
    body_template: cfg.body_template || null,
    credential_id: cfg.credential_id || null,
  };
}


// ─────────────────────────────────────────────────────────────
// HOOK ACTION — input wrapping
//
// hookService.executeHook treats `input` as the unified event shape
// { body, headers, query, method, meta }. Hook authors write filter/transform
// paths against that shape (body.from.email, etc.). Wrap the transformed
// envelope as `body` so ingest-invoked hooks use the identical convention as
// webhook-invoked hooks. (Fred's ruling, Slice 2.3.)
// ─────────────────────────────────────────────────────────────

function _wrapForHook(transformedInput, rule, action) {
  return {
    body:    transformedInput,
    headers: {},
    query:   {},
    method:  'POST',
    meta: {
      source:         'email_ingest',
      rule_id:        rule.id,
      rule_action_id: action.id,
      received_at:    new Date().toISOString(),
    },
  };
}

/**
 * Normalize hookService.executeHook's return into the action-outcome shape.
 *
 * executeHook returns one of:
 *   { status:'not_found', error }                         (no active hook)
 *   { status:'filtered', executionId, filter }            (filter rejected)
 *   { status:'captured', execution_id, truncated }        (capture mode)
 *   { status:'delivered'|'partial'|'failed'|'dry_run', executionId, ... }
 *
 * We map:
 *   - 'delivered' → success
 *   - 'filtered'  → success (the hook ran; filtering is a normal outcome, not
 *                    an error — the hook author chose to gate it)
 *   - 'captured'  → success (capture is a deliberate mode)
 *   - 'partial'   → failed (at least one target failed)
 *   - 'failed'    → failed
 *   - 'not_found' → failed
 *   - anything else → failed (defensive)
 *
 * result carries hook_execution_id for audit-join to hook_executions.id.
 */
function _normalizeHookResult(hookRet) {
  const status = hookRet && hookRet.status;
  const execId = (hookRet && (hookRet.executionId ?? hookRet.execution_id)) ?? null;

  const SUCCESS = new Set(['delivered', 'filtered', 'captured']);
  const isSuccess = SUCCESS.has(status);

  const out = {
    status: isSuccess ? 'success' : 'failed',
    result: { hook_execution_id: execId, hook_status: status || null },
  };
  if (!isSuccess) {
    out.error =
      (hookRet && hookRet.error) ||
      `hook returned status '${status || 'unknown'}'`;
  }
  return out;
}


// ─────────────────────────────────────────────────────────────
// METRICS BUMP (fire-and-forget)  — mirrors Slice 2.1
// ─────────────────────────────────────────────────────────────

async function _bumpMetrics(db, ruleIds) {
  if (!Array.isArray(ruleIds) || !ruleIds.length) return;
  const placeholders = ruleIds.map(() => '?').join(',');
  await db.query(
    `UPDATE email_ingest_rules
        SET match_count     = match_count + 1,
            last_matched_at = NOW()
      WHERE id IN (${placeholders})`,
    ruleIds
  );
}


// ─────────────────────────────────────────────────────────────
// ACTION DISPATCH
// ─────────────────────────────────────────────────────────────

/**
 * Dispatch one action. Never throws — failures are captured into the returned
 * outcome. (actionDispatchers never throws for dispatch failures; the hook
 * cross-call and any programming error are wrapped in try/catch.)
 *
 * @returns {{rule_id:number, rule_action_id:number, action_type:string,
 *            status:'success'|'failed', error?:string, result?:object}}
 */
async function _dispatchAction(db, rule, action, transformedInput, envelope) {
  const base = {
    rule_id:        rule.id,
    rule_action_id: action.id,
    action_type:    action.action_type,
  };

  // ── TEST-ENVELOPE GATE (Slice 4 Phase B) ─────────────────────────────────
  // emailIngestService sets envelope.is_test on any message_id carrying the GAS
  // "-test-" replay marker. That marker exists precisely BECAUSE the replay is
  // meant to bypass the (source, message_id) dedup and make Layer 3 fire — so
  // by the time we get here, a test envelope means "we have already processed
  // this exact email once, for real."
  //
  // Re-running a `workflow` on it is never right: workflows fan out into live
  // create_event / create_task / send_email steps. On 2026-06-10 a single
  // forwardTestTrigger() run replayed three already-processed 341 notices,
  // re-fired wf24/wf25, and created 10 duplicate deadline events.
  //
  // internal_function actions STILL dispatch. court_extract — the only one
  // wired to an ingest rule today — self-protects (courtExecutor.js:245 forces
  // dry-run on /-test-/ ids), which is exactly why the executor came through
  // 2026-06-10 clean while the workflows did not. That belt is now redundant by
  // design; keep it. hook / sequence / http still dispatch too: none of them
  // creates events, and the whole point of a test replay is to exercise them.
  //
  // Read the flag off the ENVELOPE, never off transformedInput — a mapper-mode
  // rule builds a brand-new object and the flag would not survive.
  //
  // DELIBERATE DIVERGENCE: phoneIngestRuleService._dispatchAction is
  // line-identical to this function (see lib/alerting.js:492) and does NOT get
  // this gate. Phone events have no -test- replay path. Revisit if one appears.
  if (envelope && envelope.is_test === true && action.action_type === 'workflow') {
    console.warn(
      `[emailIngestRule] rule ${rule.id} action ${action.id}: workflow ` +
      `${(action.config && action.config.workflow_id) || '?'} NOT dispatched — test envelope`
    );
    return { ...base, status: 'skipped_test_envelope' };
  }

  // Parse action.config defensively (json column).
  let config = action.config;
  if (typeof config === 'string') {
    try {
      config = JSON.parse(config);
    } catch (e) {
      return { ...base, status: 'failed', error: `config not parseable JSON: ${e.message}` };
    }
  }
  if (config == null || typeof config !== 'object') config = {};

  try {
    if (action.action_type === 'hook') {
      const slug = config.slug;
      if (!slug) {
        return { ...base, status: 'failed', error: `hook action missing config.slug` };
      }
      const wrapped = _wrapForHook(transformedInput, rule, action);
      const hookRet = await hookService.executeHook(db, slug, wrapped);
      const norm = _normalizeHookResult(hookRet);
      return { ...base, status: norm.status, ...(norm.error ? { error: norm.error } : {}), result: norm.result };
    }

    // workflow | sequence | internal_function | http (+ unknown → dispatcher's
    // own failed-logData branch).
    const target = _synthesizeTarget({ ...action, config });
    const ret = await actionDispatchers.dispatch(
      db,
      action.action_type,
      config,
      transformedInput,
      {
        target,
        source:         'email_ingest_rule',
        rule_id:        rule.id,
        rule_action_id: action.id,
      }
    );
    // ret = { status, result(logData), error }
    return {
      ...base,
      status: ret.status === 'success' ? 'success' : 'failed',
      ...(ret.error ? { error: ret.error } : {}),
      result: _extractActionResult(action.action_type, ret.result),
    };
  } catch (err) {
    // Programming error (e.g. dispatch threw on missing target — shouldn't
    // happen, we always synthesize one) or the hook cross-call threw.
    return { ...base, status: 'failed', error: err.message };
  }
}

/**
 * Pull a compact, type-appropriate identifier out of the dispatcher's logData
 * for the audit trail. The shape is intentionally NOT uniform across types —
 * downstream audit unpacks whatever's present.
 */
function _extractActionResult(actionType, logData) {
  if (!logData || typeof logData !== 'object') return null;

  // logData.response_body is a JSON string for the internal types; parse it
  // best-effort to lift the identifier.
  let body = null;
  if (typeof logData.response_body === 'string' && logData.response_body) {
    try { body = JSON.parse(logData.response_body); } catch { body = null; }
  }

  switch (actionType) {
    case 'workflow':
      return {
        workflow_execution_id: body?.executionId ?? null,
        workflow_id:           body?.workflowId ?? null,
      };
    case 'sequence':
      return {
        // enrollContact* return shapes vary; surface whatever id-ish field exists.
        enrollment_id: body?.enrollmentId ?? body?.enrollment_id ?? null,
      };
    case 'internal_function':
      return { response_status: logData.response_status ?? null };
    case 'http':
      return { response_status: logData.response_status ?? null };
    default:
      return { response_status: logData.response_status ?? null };
  }
}


// ─────────────────────────────────────────────────────────────
// ORCHESTRATOR
// ─────────────────────────────────────────────────────────────

/**
 * Evaluate all active Layer 3 rules against the envelope and fire the actions
 * of every matching rule.
 *
 * @param {object} db
 * @param {object} envelope  - canonical envelope (top level). `is_test` (set by
 *   emailIngestService for GAS "-test-" replay message_ids) suppresses
 *   `workflow` actions — see the TEST-ENVELOPE GATE in _dispatchAction.
 * @returns {Promise<{
 *   matchedRuleIds: number[],
 *   actionOutcomes: Array<{rule_id, rule_action_id, action_type,
 *                          status: 'success'|'failed'|'skipped_test_envelope',
 *                          error?, result?}>,
 *   parseWarnings:  string[]   // transform failures / non-firing diagnostics
 * }>}
 *
 * actionOutcomes entries are one-per-dispatched-action, PLUS (T6/F-3) one
 * synthetic entry per matched rule whose transform failed:
 *   { rule_id, rule_action_id:null, action_type:'transform',
 *     status:'failed', error }
 * — so `action_failure_count` / the alerting sweep / Activity's degraded
 * marker all see transform failures, not just action failures.
 */
async function evaluateRules(db, envelope) {
  const rules = await listActiveRules(db);

  // Catalog parity: MATCH_FIELDS offers `body`, but the canonical envelope
  // carries text/html only — body is derived at ingest for the email_log row
  // (emailIngestService: envelope.text || envelope.html || '') and was never
  // put on the envelope, so body conditions could never match. Derive it here
  // with the identical expression. Non-mutating spread — callers' envelope
  // object is untouched.
  envelope = { ...envelope, body: (envelope.text || envelope.html || '') };

  const matchedRuleIds = [];
  const actionOutcomes = [];
  const parseWarnings  = [];
  const bumpIds        = [];

  for (const rule of rules) {
    // 1. Match.
    if (!(await _evaluateMatch(rule, envelope))) continue;

    // Rule matched (regardless of whether it has actions or its transform
    // succeeds). matched_rules reflects MATCH, so record it now and bump.
    matchedRuleIds.push(rule.id);
    bumpIds.push(rule.id);

    // 2. Transform. A failed transform means the rule does NOT fire its
    //    actions (they'd get garbage input) — but the rule still counts as
    //    matched. Record a diagnostic AND a synthetic failed outcome.
    //
    //    T6/F-3: the synthetic outcome is what makes a transform failure
    //    VISIBLE. Before it, a broken transform recorded only
    //    metadata._parse_warnings — no action outcome, status stayed green,
    //    action_failure_count stayed 0, and lib/alerting.js (which watches
    //    only action_outcomes) never fired: the same silent-failure class as
    //    phone execution #4529, with no detector at all. One entry here and
    //    everything downstream inherits it for free — the generated column
    //    counts it, the alerting sweep alerts on it, Activity's failures
    //    union catches it, the degraded marker renders. rule_action_id is
    //    null (no single action failed — the whole action set was skipped);
    //    action_type 'transform' is outside the dispatchable set, which is
    //    deliberate: it can never collide with a real action's outcome.
    //    parseWarnings still carries the human-readable diagnostic.
    const tr = await _runTransform(rule, envelope);
    if (!tr.ok) {
      const w = `rule ${rule.id} (${rule.name}) transform failed: ${tr.error} — actions skipped`;
      console.warn(`[emailIngestRule] ${w}`);
      parseWarnings.push(w);
      actionOutcomes.push({
        rule_id:        rule.id,
        rule_action_id: null,
        action_type:    'transform',
        status:         'failed',
        error:          tr.error,
      });
      continue;
    }
    const transformedInput = tr.output;

    // 3. Actions, in position order. Each isolated; one failure does not
    //    abort the rest. `envelope` is passed so _dispatchAction can see
    //    is_test — transformedInput cannot carry it (mapper mode builds a
    //    brand-new object).
    for (const action of rule.actions) {
      const outcome = await _dispatchAction(db, rule, action, transformedInput, envelope);
      actionOutcomes.push(outcome);
    }
  }

  // Fire-and-forget metrics bump for all matched rules.
  if (bumpIds.length) {
    _bumpMetrics(db, bumpIds).catch(err =>
      console.warn(
        `[emailIngestRule] match-count bump failed for [${bumpIds.join(',')}]: ${err.message}`
      )
    );
  }

  return { matchedRuleIds, actionOutcomes, parseWarnings };
}


// ─────────────────────────────────────────────────────────────
// CRUD (Phase 3 Slice 3.1 — management API)
//
// Rule listing uses the same two-query (rules + actions IN (...)) join shape
// as listActiveRules to avoid JOIN fan-out, but returns ALL rows (active +
// inactive) with the full column set, and ALL actions (active + inactive).
//
// json columns (match_config / transform_config / action.config) are
// stringified on write. match_count / last_matched_at are pipeline-owned and
// never accepted from the client. Actions are managed via their own
// endpoints — updateRule never touches them; createRule inserts only the
// optional inline `actions` of a create (A20.2).
// ─────────────────────────────────────────────────────────────

// CIRCULAR-DEPENDENCY NOTE: emailIngestValidator requires
// ../lib/internal_functions, and the phone-log pipeline lives inside
// internal_functions and pulls in the phone ingest services. Today nothing in
// that load graph requires this service back, so a top-level
// `const validator = require('./emailIngestValidator')` happens to work — but
// any future edge from the internal_functions graph into the email ingest
// services would turn it into a partial-exports capture (the default empty {}
// mid-load), with validator.* coming back undefined at runtime. Resolve it
// lazily, matching phoneIngestMetaService / phoneIngestRuleService /
// phoneIngestSuppressionService, so the email and phone sides carry the same
// convention and the landmine class is closed.
function _validator() {
  // Lazy require — see CIRCULAR-DEPENDENCY NOTE above. Node caches the module,
  // so this is a cheap registry lookup after first load, not a re-parse.
  return require('./emailIngestValidator');
}

class ValidationError extends Error {
  constructor(errors) {
    super('validation_failed');
    this.name = 'ValidationError';
    this.validationErrors = errors;
  }
}

function _toJsonColumn(v) {
  if (v == null) return null;
  return typeof v === 'string' ? v : JSON.stringify(v);
}

const _RULE_COLS =
  `id, name, description, active, position, match_mode, match_config,
   transform_mode, transform_config, match_count, last_matched_at,
   last_modified_by, created_at, updated_at, definition_updated_at`;

const _ACTION_COLS = `id, rule_id, name, position, active, action_type, config`;

// The edit stamp, the change log and the stale-edit precondition
// (services/ingestRuleChangeLog.js). Every writer below runs in ONE
// transaction: lock the rule row FOR UPDATE → check opts.expectedBase → write
// → when the definition really changed, move definition_updated_at and append
// a email_ingest_rule_changes row. A stale base throws StaleDefinitionError
// (the route's 409) before anything is written. `opts` is optional: native
// callers that pass nothing behave as before (plus the stamp and the log).
//   opts.actor        changeLog.actorFromAuth(req.auth) — who, for the log
//   opts.expectedBase { definition_updated_at } as the caller read it
const changeLog = require('./ingestRuleChangeLog');
const _T = changeLog.CHANNELS.email;

/**
 * All rules (active + inactive), each with an `actions` array (all actions
 * for the rule, active + inactive), ordered by position.
 */
async function listAll(db) {
  const [rules] = await db.query(
    `SELECT ${_RULE_COLS} FROM email_ingest_rules ORDER BY position ASC, id ASC`
  );
  if (!rules.length) return [];

  const ruleIds = rules.map(r => r.id);
  const placeholders = ruleIds.map(() => '?').join(',');
  const [actions] = await db.query(
    `SELECT ${_ACTION_COLS}
       FROM email_ingest_rule_actions
      WHERE rule_id IN (${placeholders})
      ORDER BY rule_id ASC, position ASC, id ASC`,
    ruleIds
  );

  const byRule = new Map();
  for (const a of actions) {
    if (!byRule.has(a.rule_id)) byRule.set(a.rule_id, []);
    byRule.get(a.rule_id).push(a);
  }
  for (const r of rules) r.actions = byRule.get(r.id) || [];
  return rules;
}

/**
 * One rule + its actions, or null if absent.
 */
async function getById(db, id) {
  const [[rule]] = await db.query(
    `SELECT ${_RULE_COLS} FROM email_ingest_rules WHERE id = ?`,
    [id]
  );
  if (!rule) return null;
  const [actions] = await db.query(
    `SELECT ${_ACTION_COLS}
       FROM email_ingest_rule_actions
      WHERE rule_id = ?
      ORDER BY position ASC, id ASC`,
    [id]
  );
  rule.actions = actions;
  return rule;
}

/**
 * Validate + INSERT a rule, with its optional inline `actions` (A20.2; absent
 * = none, the native editor's create). Returns the row with its actions.
 * The INSERT's column default is the first edit stamp; logged as 'create'.
 * @throws {ValidationError}
 */
async function createRule(db, payload, userId, opts = {}) {
  const { errors } = _validator().validateRule(payload, true);
  if (errors.length) throw new ValidationError(errors);
  const inlineActions = _inlineActions(payload);

  const actor = changeLog.resolveActor(opts, userId);
  const transformMode = payload.transform_mode ?? 'passthrough';
  return changeLog.tx(db, async (conn) => {
    const [r] = await conn.query(
      `INSERT INTO email_ingest_rules
         (name, description, active, position, match_mode, match_config,
          transform_mode, transform_config, last_modified_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        payload.name,
        payload.description ?? null,
        payload.active !== undefined ? (payload.active ? 1 : 0) : 1,
        payload.position ?? 0,
        payload.match_mode,
        _toJsonColumn(payload.match_config),
        transformMode,
        transformMode === 'passthrough' ? null : _toJsonColumn(payload.transform_config),
        userId ?? null,
      ]
    );
    const ruleId = r.insertId;
    // Inline actions (A20.2): references checked on the transaction's
    // connection, rows inserted BEFORE the change row is recorded, so the
    // 'create' log row carries the whole birth. A refused reference rolls the
    // rule back with it — nothing half-created.
    for (let i = 0; i < inlineActions.length; i++) {
      const a = inlineActions[i];
      const ref = await _validator().validateActionReferences(conn, a.action_type, a.config);
      if (ref.errors.length) {
        throw new ValidationError(ref.errors.map((e) => ({ field: `actions[${i}].${e.field}`, message: e.message })));
      }
      await conn.query(
        `INSERT INTO email_ingest_rule_actions
           (rule_id, name, position, active, action_type, config)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          ruleId,
          (typeof a.name === 'string' && a.name.trim()) ? a.name.trim().slice(0, 100) : null,
          a.position ?? i,
          a.active !== undefined ? (a.active ? 1 : 0) : 1,
          a.action_type,
          _toJsonColumn(a.config),
        ]
      );
    }
    const created = await getById(conn, ruleId);
    return changeLog.recordChange(conn, _T, {
      ruleId, kind: 'create', actor, beforeRow: null, afterRow: created,
      getRule: (c) => getById(c, ruleId), stampAlready: true,
    });
  });
}

// The optional inline `actions` of a create (A20.2 — Ask Casey's rule card
// births a rule WITH its actions in one transaction, so one idempotent
// request is the whole create). Absent = none (every native caller: the
// editor adds actions one by one after the save). Shape-checked here with the
// action route's own validator, BEFORE the transaction; references inside it.
const MAX_INLINE_ACTIONS = 10;
function _inlineActions(payload) {
  const list = payload.actions === undefined ? [] : payload.actions;
  if (!Array.isArray(list) || list.length > MAX_INLINE_ACTIONS) {
    throw new ValidationError([{ field: 'actions', message: `must be an array of at most ${MAX_INLINE_ACTIONS} actions` }]);
  }
  list.forEach((a, i) => {
    const { errors } = _validator().validateAction(a, true);
    if (errors.length) {
      throw new ValidationError(errors.map((e) => ({ field: `actions[${i}].${e.field}`, message: e.message })));
    }
  });
  return list;
}

/**
 * Partial rule update. Validates the merged record. Does NOT touch actions.
 * Returns the updated row, or null if absent. A save that changes nothing
 * moves no stamp and logs nothing.
 * @throws {ValidationError}
 * @throws {changeLog.StaleDefinitionError} opts.expectedBase is stale
 */
async function updateRule(db, id, payload, userId, opts = {}) {
  const actor = changeLog.resolveActor(opts, userId);
  return changeLog.tx(db, async (conn) => {
    const locked = await changeLog.lockRule(conn, _T, id);
    if (!locked) return null;
    changeLog.assertExpectedBase(locked, opts.expectedBase);
    const existing = await getById(conn, id);
    if (!existing) return null;

    const merged = {
      name:             payload.name             !== undefined ? payload.name             : existing.name,
      description:      payload.description      !== undefined ? payload.description      : existing.description,
      active:           payload.active           !== undefined ? payload.active           : existing.active,
      position:         payload.position         !== undefined ? payload.position         : existing.position,
      match_mode:       payload.match_mode       !== undefined ? payload.match_mode       : existing.match_mode,
      match_config:     payload.match_config     !== undefined ? payload.match_config     : existing.match_config,
      transform_mode:   payload.transform_mode   !== undefined ? payload.transform_mode   : existing.transform_mode,
      transform_config: payload.transform_config !== undefined ? payload.transform_config : existing.transform_config,
    };
    const { errors } = _validator().validateRule(merged, true);
    if (errors.length) throw new ValidationError(errors);

    const sets = [];
    const vals = [];
    if (payload.name             !== undefined) { sets.push('name = ?');             vals.push(payload.name); }
    if (payload.description      !== undefined) { sets.push('description = ?');      vals.push(payload.description ?? null); }
    if (payload.active           !== undefined) { sets.push('active = ?');           vals.push(payload.active ? 1 : 0); }
    if (payload.position         !== undefined) { sets.push('position = ?');         vals.push(payload.position); }
    if (payload.match_mode       !== undefined) { sets.push('match_mode = ?');       vals.push(payload.match_mode); }
    if (payload.match_config     !== undefined) { sets.push('match_config = ?');     vals.push(_toJsonColumn(payload.match_config)); }
    if (payload.transform_mode   !== undefined) { sets.push('transform_mode = ?');   vals.push(payload.transform_mode); }
    if (payload.transform_config !== undefined) {
      // passthrough forces NULL regardless of supplied value (validator already
      // rejects a non-null config on passthrough, but be defensive).
      const tmode = merged.transform_mode;
      sets.push('transform_config = ?');
      vals.push(tmode === 'passthrough' ? null : _toJsonColumn(payload.transform_config));
    }
    sets.push('last_modified_by = ?'); vals.push(userId ?? null);

    vals.push(id);
    await conn.query(
      `UPDATE email_ingest_rules SET ${sets.join(', ')} WHERE id = ?`,
      vals
    );
    const after = await getById(conn, id);
    return changeLog.recordChange(conn, _T, {
      ruleId: id, kind: 'update', actor, beforeRow: existing, afterRow: after,
      getRule: (c) => getById(c, id),
    });
  });
}

/**
 * Hard delete a rule. Actions cascade via FK. Returns true if removed. The
 * log row (kind 'delete') keeps the rule and its actions as they were.
 * @throws {changeLog.StaleDefinitionError} opts.expectedBase is stale
 */
async function deleteRule(db, id, opts = {}) {
  const actor = changeLog.resolveActor(opts, null);
  return changeLog.tx(db, async (conn) => {
    const locked = await changeLog.lockRule(conn, _T, id);
    if (!locked) return false;
    changeLog.assertExpectedBase(locked, opts.expectedBase);
    const before = await getById(conn, id);
    const [r] = await conn.query(`DELETE FROM email_ingest_rules WHERE id = ?`, [id]);
    if (r.affectedRows > 0) {
      await changeLog.recordChange(conn, _T, {
        ruleId: id, kind: 'delete', actor, beforeRow: before, afterRow: null, getRule: null,
      });
    }
    return r.affectedRows > 0;
  });
}

/**
 * Deep-copy a rule AND its actions in one transaction. The copy is created
 * INACTIVE (active=0) with name "<source name> (copy)" so a half-configured
 * clone can never fire on live mail — the caller (UI) edits then activates.
 *
 * Deliberately does NOT re-run the validator: the source rows already passed
 * validation on their own writes, and the copy is byte-identical config. A
 * source action whose target has since gone inactive copies verbatim — the
 * clone behaves exactly like its source until edited.
 *
 * Pipeline-owned columns (match_count, last_matched_at) start fresh via
 * column defaults — they are never copied.
 *
 * Logged on the COPY as 'duplicate' (duplicated_from_rule_id = the source);
 * the source is read under its lock, so opts.expectedBase guards it.
 *
 * Returns the new rule (getById shape, actions included), or null if the
 * source rule is absent.
 */
async function duplicateRule(db, id, userId, opts = {}) {
  const src0 = await getById(db, id);
  if (!src0) return null;

  const actor = changeLog.resolveActor(opts, userId);
  return changeLog.tx(db, async (conn) => {
    // Copy what is there UNDER the source's lock — the version the caller's
    // expected_base names, not one an edit slipped in after the read above.
    const locked = await changeLog.lockRule(conn, _T, id);
    if (!locked) return null;
    changeLog.assertExpectedBase(locked, opts.expectedBase);
    const src = await getById(conn, id);
    if (!src) return null;

    const copyName = `${src.name} (copy)`.slice(0, 255);
    const transformMode = src.transform_mode || 'passthrough';

    const [r] = await conn.query(
      `INSERT INTO email_ingest_rules
         (name, description, active, position, match_mode, match_config,
          transform_mode, transform_config, last_modified_by)
       VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?)`,
      [
        copyName,
        src.description ?? null,
        src.position ?? 0,
        src.match_mode,
        _toJsonColumn(src.match_config),
        transformMode,
        transformMode === 'passthrough' ? null : _toJsonColumn(src.transform_config),
        userId ?? null,
      ]
    );
    const ruleId = r.insertId;
    for (const a of (src.actions || [])) {
      await conn.query(
        `INSERT INTO email_ingest_rule_actions
           (rule_id, name, position, active, action_type, config)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [ruleId, a.name ?? null, a.position ?? 0, a.active ? 1 : 0, a.action_type, _toJsonColumn(a.config)]
      );
    }
    const copy = await getById(conn, ruleId);
    return changeLog.recordChange(conn, _T, {
      ruleId, kind: 'duplicate', duplicatedFrom: id, actor, beforeRow: null, afterRow: copy,
      getRule: (c) => getById(c, ruleId), stampAlready: true,
    });
  });
}

/**
 * Single action by id (+ rule_id), or null.
 */
async function getActionById(db, actionId) {
  const [[row]] = await db.query(
    `SELECT ${_ACTION_COLS} FROM email_ingest_rule_actions WHERE id = ?`,
    [actionId]
  );
  return row || null;
}

// The action row under its parent's lock (parent first — the lock order).
// null when the action is gone or no longer under `ruleId`.
async function _lockAction(conn, actionId, ruleId) {
  const [[row]] = await conn.query(
    `SELECT ${_ACTION_COLS} FROM email_ingest_rule_actions WHERE id = ? FOR UPDATE`,
    [actionId]
  );
  return row && Number(row.rule_id) === Number(ruleId) ? row : null;
}

/**
 * Add an action to a rule. Validates shape AND references (target exists +
 * active). Returns the created action, or null if the parent rule is absent.
 * Moves the PARENT rule's edit stamp; logged as 'action_add'.
 * @throws {ValidationError}
 * @throws {changeLog.StaleDefinitionError} opts.expectedBase is stale
 */
async function addAction(db, ruleId, payload, opts = {}) {
  const actor = changeLog.resolveActor(opts, null);
  return changeLog.tx(db, async (conn) => {
    const locked = await changeLog.lockRule(conn, _T, ruleId);
    if (!locked) return null;
    changeLog.assertExpectedBase(locked, opts.expectedBase);

    const { errors } = _validator().validateAction(payload, true);
    if (errors.length) throw new ValidationError(errors);
    const ref = await _validator().validateActionReferences(conn, payload.action_type, payload.config);
    if (ref.errors.length) throw new ValidationError(ref.errors);

    const before = await getById(conn, ruleId);
    const [r] = await conn.query(
      `INSERT INTO email_ingest_rule_actions
         (rule_id, name, position, active, action_type, config)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [
        ruleId,
        (typeof payload.name === 'string' && payload.name.trim()) ? payload.name.trim().slice(0, 100) : null,
        payload.position ?? 0,
        payload.active !== undefined ? (payload.active ? 1 : 0) : 1,
        payload.action_type,
        _toJsonColumn(payload.config),
      ]
    );
    const after = await getById(conn, ruleId);
    await changeLog.recordChange(conn, _T, {
      ruleId, kind: 'action_add', actionId: r.insertId, actor, beforeRow: before, afterRow: after,
      getRule: (c) => getById(c, ruleId),
    });
    return getActionById(conn, r.insertId);
  });
}

/**
 * Partial action update. Validates the merged record (shape + references).
 * Returns the updated action, or null if absent. A real change moves the
 * PARENT rule's edit stamp; logged as 'action_update'.
 * @throws {ValidationError}
 * @throws {changeLog.StaleDefinitionError} opts.expectedBase is stale
 */
async function updateAction(db, actionId, payload, opts = {}) {
  const pre = await getActionById(db, actionId);   // learn the parent to lock
  if (!pre) return null;

  const actor = changeLog.resolveActor(opts, null);
  return changeLog.tx(db, async (conn) => {
    const locked = await changeLog.lockRule(conn, _T, pre.rule_id);
    if (!locked) return null;
    const existing = await _lockAction(conn, actionId, pre.rule_id);
    if (!existing) return null;
    changeLog.assertExpectedBase(locked, opts.expectedBase);

    const merged = {
      action_type: payload.action_type !== undefined ? payload.action_type : existing.action_type,
      config:      payload.config      !== undefined ? payload.config      : existing.config,
      position:    payload.position    !== undefined ? payload.position    : existing.position,
      active:      payload.active      !== undefined ? payload.active      : existing.active,
      name:        payload.name        !== undefined ? payload.name        : existing.name,
    };
    const { errors } = _validator().validateAction(merged, true);
    if (errors.length) throw new ValidationError(errors);
    const ref = await _validator().validateActionReferences(conn, merged.action_type, merged.config);
    if (ref.errors.length) throw new ValidationError(ref.errors);

    const sets = [];
    const vals = [];
    if (payload.action_type !== undefined) { sets.push('action_type = ?'); vals.push(payload.action_type); }
    if (payload.name        !== undefined) { sets.push('name = ?');        vals.push((typeof payload.name === 'string' && payload.name.trim()) ? payload.name.trim().slice(0, 100) : null); }
    if (payload.config      !== undefined) { sets.push('config = ?');      vals.push(_toJsonColumn(payload.config)); }
    if (payload.position    !== undefined) { sets.push('position = ?');    vals.push(payload.position); }
    if (payload.active      !== undefined) { sets.push('active = ?');      vals.push(payload.active ? 1 : 0); }

    if (!sets.length) return existing; // nothing to change

    const before = await getById(conn, pre.rule_id);
    vals.push(actionId);
    await conn.query(
      `UPDATE email_ingest_rule_actions SET ${sets.join(', ')} WHERE id = ?`,
      vals
    );
    const after = await getById(conn, pre.rule_id);
    await changeLog.recordChange(conn, _T, {
      ruleId: pre.rule_id, kind: 'action_update', actionId, actor, beforeRow: before, afterRow: after,
      getRule: (c) => getById(c, pre.rule_id),
    });
    return getActionById(conn, actionId);
  });
}

/**
 * Hard delete an action. Returns true if removed. Moves the PARENT rule's
 * edit stamp; logged as 'action_delete'.
 * @throws {changeLog.StaleDefinitionError} opts.expectedBase is stale
 */
async function deleteAction(db, actionId, opts = {}) {
  const pre = await getActionById(db, actionId);   // learn the parent to lock
  if (!pre) return false;

  const actor = changeLog.resolveActor(opts, null);
  return changeLog.tx(db, async (conn) => {
    const locked = await changeLog.lockRule(conn, _T, pre.rule_id);
    if (!locked) return false;
    const existing = await _lockAction(conn, actionId, pre.rule_id);
    if (!existing) return false;
    changeLog.assertExpectedBase(locked, opts.expectedBase);

    const before = await getById(conn, pre.rule_id);
    const [r] = await conn.query(`DELETE FROM email_ingest_rule_actions WHERE id = ?`, [actionId]);
    if (r.affectedRows > 0) {
      const after = await getById(conn, pre.rule_id);
      await changeLog.recordChange(conn, _T, {
        ruleId: pre.rule_id, kind: 'action_delete', actionId, actor, beforeRow: before, afterRow: after,
        getRule: (c) => getById(c, pre.rule_id),
      });
    }
    return r.affectedRows > 0;
  });
}


module.exports = {
  listActiveRules,
  evaluateRules,
  // CRUD
  listAll,
  getById,
  createRule,
  updateRule,
  deleteRule,
  duplicateRule,
  addAction,
  updateAction,
  deleteAction,
  getActionById,
  ValidationError,
  // Exported for testing
  _evaluateMatch,
  _runTransform,
  _dispatchAction,
  _normalizeHookResult,
  _synthesizeTarget,
  _wrapForHook,
  _bumpMetrics,
};