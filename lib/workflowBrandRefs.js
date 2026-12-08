// lib/workflowBrandRefs.js
//
// {{firm.FIELD}}, {{brand.FIELD}} and {{staff.FIELD}} in workflow steps
// (Brands BR6d, ref/BRANDS_DESIGN.md "Workflow steps").
//
// A message template has had these three families since BR2 / BR6b: the
// resolver (services/resolverService.js) works out the send's brand and person
// from the appointment or case in its refs. A workflow step has no refs; its
// RUN has an appointment and a case (workflow_executions.appt_id / case_id,
// stamped when the run is created — lib/workflow_engine.resolveExecutionLinks).
// This module hands those two to the same resolver, one token at a time, so a
// token means in a workflow step exactly what it means in a sequence step:
//
//   • the appointment decides the brand alone; with no appointment, the case;
//     with neither, the firm itself ({{firm.X}} is the firm's own value and
//     {{brand.X}} is empty);
//   • {{staff.X}} follows lib/staffRef.js: the appointment's provider, the
//     case's staff, the brand's default person, the firm's default staff.
//
// WHAT IS DIFFERENT FROM A SEQUENCE STEP: the workflow engine has no modifiers
// (no |default:, no |phone — lib/workflow_engine.findModifierPlaceholders), so
// only the bare token is read here. A token the resolver cannot fill (an
// unknown field, {{brand.X}} without a brand, nobody to be {{staff.X}})
// resolves EMPTY, as an unknown variable does.
//
// PRECEDENCE: the engine reads these only after the run's variables
// (resolveSingle steps 1 and 2), and not at all for a run that has a variable
// named `firm`, `brand` or `staff`: its {{staff.phone}} stays its own
// variable's field — empty when the variable has none — whatever that
// variable holds.
'use strict';

const TOKEN_RE = /^(firm|brand|staff)\.[A-Za-z_][A-Za-z0-9_]*$/;
const WF_TOKEN_RE = /{{([^}]+)}}/g;              // workflow_engine.resolvePlaceholders' own

/** Is this token path one of the three families (bare: no modifier, one field)? */
// A field that every object has (constructor, toString, __proto__ …) is not a
// field of the firm: the resolver's dot-walk would hand back the function's text.
const isToken = (tokenPath) => {
  const key = String(tokenPath || '').trim();
  return TOKEN_RE.test(key) && !(key.slice(key.indexOf('.') + 1) in Object.prototype);
};

/** Every firm. / brand. / staff. token in a template (strings / arrays / objects). */
function collect(template, out = new Set()) {
  if (typeof template === 'string') {
    if (template.includes('{{')) {
      for (const m of template.matchAll(WF_TOKEN_RE)) {
        const key = m[1].trim();
        if (isToken(key)) out.add(key);
      }
    }
  } else if (Array.isArray(template)) {
    for (const item of template) collect(item, out);
  } else if (template && typeof template === 'object') {
    for (const v of Object.values(template)) collect(v, out);
  }
  return out;
}

/** The run's links as resolver refs. An appointment id is a positive integer, a case id a non-empty string. */
function refsOf(links) {
  const refs = {};
  const appt = links && links.appt_id;
  if (Number.isInteger(Number(appt)) && Number(appt) > 0) refs.appts = { appt_id: Number(appt) };
  const kase = links && links.case_id;
  if (kase != null && String(kase).trim() !== '') refs.cases = { case_id: String(kase).trim() };
  return refs;
}

/**
 * Resolve the tokens for one run.
 * @param {object} db
 * @param {Set<string>|string[]} tokens  from collect()
 * @param {{appt_id?: number|null, case_id?: string|null}} links  the run's own
 * @returns {Promise<Map<string, string|null>>} token → value, null when the resolver could not fill it
 * @throws on a DB error (the caller fails the step, as for a setting it cannot read)
 */
async function load(db, tokens, links) {
  const out = new Map();
  const list = [...tokens].filter(isToken);
  if (!list.length) return out;
  const { resolve } = require('../services/resolverService');   // lazy: the engine loads before the services
  const refs = refsOf(links);
  for (const key of list) {
    const r = await resolve({ db, text: `{{${key}}}`, refs });
    const ok = r && r.status === 'success' && !(r.unresolved && r.unresolved.length);
    out.set(key, ok ? r.text : null);
  }
  return out;
}

module.exports = { isToken, collect, refsOf, load };
