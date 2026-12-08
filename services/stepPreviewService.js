'use strict';
// A17.2 — validate and preview an authored workflow step WITHOUT saving or
// executing anything: POST /workflows/test-step's dry_run branch
// (routes/workflows.js). (Casey v1's automation.preview_step read kind was
// the second consumer until Casey v2 S6d, 2026-11-30 — deleted with v1.)
//
// Dry run resolves placeholders and validates params; it calls executeJob
// never. Unresolved tokens are detected on the ORIGINAL config, because
// resolution blanks them to '' and they cannot be seen afterwards — and an
// unset variable (null → flagged) is distinguished from one explicitly set to
// the empty string ('' → not flagged).
//
// {{setting.…}} references (lib/settingRefs.js) need a DB read, and this core
// is synchronous: the caller loads them first (settingRefs.prefetch) and passes
// the map as `settings`, or the load error as `settingsError` — surfaced as
// preview.setting_ref_error, the same message a real run would fail the step on.

const { resolvePlaceholders, resolveSingle } = require('../lib/workflow_engine');
const internalFunctions = require('../lib/internal_functions');
// The shared core. `config` must already be the parsed object form. Returns
// { context, resolvedConfig, preview } — the route's live path keeps using
// context/resolvedConfig; preview carries the dry-run fields.
function buildStepPreview({ step, config, variables = {}, env = {}, settings = null, users = null, brandRefs = null, settingsError = null }) {
  const context = {
    variables,
    this: {},
    env: {
      executionId: env.executionId ?? 'test',
      stepNumber: env.stepNumber ?? 1,
      now: new Date().toISOString(),
      ...env,
    },
    settings,
    users,      // {{user(PATH).FIELD}} values (lib/userRefs.js), loaded by the caller too
    brandRefs,  // {{firm.X}} / {{brand.X}} / {{staff.X}} values (lib/workflowBrandRefs.js), likewise
  };
  const resolvedConfig = resolvePlaceholders(config, context);
  const preview = {
    resolved_config: resolvedConfig,
    unresolved_placeholders: [...new Set(
      [...JSON.stringify(config).matchAll(/\{\{([^{}]+)\}\}/g)].map((m) => m[1].trim())
    )].filter((k) => resolveSingle(k, context) == null).map((k) => `{{${k}}}`),
  };
  if (settingsError) preview.setting_ref_error = settingsError.message || String(settingsError);
  if (step.type === 'internal_function') {
    const vErr = internalFunctions.__validateFunctionParams(config.function_name, resolvedConfig.params);
    if (vErr) preview.validation_error = vErr.error;
  }
  // NEVER resolve or echo credential headers — that would leak secrets into
  // the preview. Just note that injection happens at send.
  if (step.type === 'webhook' && (config.credential_id || resolvedConfig.credential_id)) {
    preview.credential_note = 'Credential headers are injected at send time and are not shown in preview.';
  }
  return { context, resolvedConfig, preview };
}

module.exports = { buildStepPreview };
