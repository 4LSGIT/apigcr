// lib/internal_functions/variables.js

const fns = {};

// ─────────────────────────────────────────────────────────────
// VARIABLE MANIPULATION
// ─────────────────────────────────────────────────────────────

/**
 * noop
 * Does nothing. Useful as a config-driven step that only uses
 * set_vars in the step config to set variables.
 *
 * example config:
 *   { "function_name": "noop", "params": {}, "set_vars": { "stage": "intake" } }
 */

fns.noop = async () => {
    console.log('[NOOP] Step executed');
    return { success: true };
  };

fns.noop.__meta = {
  category: 'variables',
  description: 'Does nothing. Useful as a config-driven step that only sets variables via set_vars.',
  params: [],
  example: {}
};

/**
 * set_var
 * Explicitly set one variable to a value.
 *
 * params:
 *   name   {string}  — variable name
 *   value  {any}     — value to assign
 *
 * example config:
 *   { "function_name": "set_var", "params": { "name": "stage", "value": "intake" } }
 */

fns.set_var = async (params) => {
    const { name, value } = params;
    if (!name) throw new Error('set_var requires a name');
    console.log(`[SET_VAR] ${name} = ${JSON.stringify(value)}`);
    return {
      success: true,
      set_vars: { [name]: value }
    };
  };

fns.set_var.__meta = {
  category: 'variables',
  description: 'Explicitly set one variable to a value.',
  params: [
    { name: 'name', type: 'string', required: true,
      description: 'Variable name.', example: 'stage' },
    { name: 'value', type: 'string', required: false, placeholderAllowed: true,
      description: 'Value to assign.', example: 'intake' },
  ],
  example: { name: 'stage', value: 'intake' }
};

/**
 * format_string
 * Build a string from a template and store it as a variable.
 * The engine resolves {{placeholders}} before this runs, so
 * `template` arrives already interpolated — this just stores it.
 *
 * params:
 *   template    {string}  — e.g. "Hello {{firstName}} {{lastName}}"
 *   output_var  {string}  — variable name to store the result in
 *
 * example config:
 *   {
 *     "function_name": "format_string",
 *     "params": { "template": "{{firstName}} {{lastName}}", "output_var": "fullName" }
 *   }
 */

fns.format_string = async (params) => {
    const { template, output_var } = params;
    if (!output_var) throw new Error('format_string requires output_var');
    const result = template ?? '';
    console.log(`[FORMAT_STRING] ${output_var} = "${result}"`);
    return {
      success: true,
      set_vars: { [output_var]: result }
    };
  };

fns.format_string.__meta = {
  category: 'variables',
  workflowOnly: true,
  description: 'Build a string from a template (placeholders resolved before this runs) and store it as a variable.',
  params: [
    { name: 'template', type: 'string', required: true, placeholderAllowed: true,
      multiline: true,
      description: 'Template string. {{placeholders}} are resolved by the engine before this runs.',
      example: 'Hello {{firstName}} {{lastName}}' },
    { name: 'output_var', type: 'string', required: true,
      description: 'Variable name to store the result in.', example: 'fullName' },
  ],
  example: { template: 'Hello {{firstName}}', output_var: 'greeting' }
};

/**
 * transform
 * Shape data without code (AUTO_UI T1, 2026-11-30): run the declarative mapper
 * (services/hookMapper.js — the engine behind hook, email-rule and phone-rule
 * mapper transforms) over an input object and store the result as variables.
 * Replaces the code steps that only shift a date, pull a field out of a
 * webhook payload or compute a flag.
 *
 * params:
 *   input       {object}  — what the rules read. {{placeholders}} are resolved
 *                           by the engine BEFORE this runs, so a value may be a
 *                           whole variable ("{{body}}" stays an object).
 *   rules       {array}   — mapper rules: { to, from | value | template,
 *                           transforms?: ["date_add:14", "date:yyyy-LL-dd"], default? }.
 *                           `from` is a dot-path into input. A `template` holds
 *                           WORKFLOW placeholders ({{fname}} {{lname}}): the
 *                           engine resolves them before this runs, so the
 *                           template reaches here as finished text and is
 *                           handed to the mapper AS A LITERAL (`value`) — never
 *                           re-read as a mapper template. That matters: a
 *                           variable's VALUE may be sender-controlled webhook
 *                           or email text, and re-reading it as a template
 *                           would let "{{x|regex:(a+)+$}}" inside it run a
 *                           sender's regex in this process (review r1,
 *                           2026-11-30). A |pipe written in the template
 *                           itself is refused at save (workflow placeholders
 *                           have no modifiers); chain `transforms` on a
 *                           `from` rule instead.
 *   output_var  {string}  — optional: store the whole result under ONE
 *                           variable instead of one variable per top-level `to`.
 *
 * returns { success, output, set_vars }: `output` is the mapper's result (so
 * {{this.output.x}} reads it too); set_vars is output (one variable per
 * top-level key — a nested `to` like "contact.name" makes `contact` an
 * object) or { [output_var]: output }. A rule that throws (`required`, an
 * unknown transform, a bad regex) FAILS THE STEP with the rule named — in a
 * workflow the author decides through error_policy; hooks' partial-delivery
 * posture does not apply here.
 */
fns.transform = async (params) => {
  const { executeMapper } = require('../../services/hookMapper');   // lazy require (convention)
  const input = params.input === undefined || params.input === null ? {} : params.input;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('transform: input must resolve to an object (a {{placeholder}} naming an object variable, or a JSON object)');
  }
  const rules = params.rules;
  if (!Array.isArray(rules) || !rules.length) throw new Error('transform requires rules (a non-empty array of mapper rules)');
  const outputVar = params.output_var == null ? '' : String(params.output_var).trim();
  if (outputVar && !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(outputVar)) {
    throw new Error('transform: output_var must be a variable name ([A-Za-z_][A-Za-z0-9_]*)');
  }
  // The engine already filled every {{…}} in `template` — what is left is
  // text (variable values included). The mapper must not interpolate it again.
  // `from` is cleared with it so the mapper's precedence (template wins over
  // from) survives the conversion for a hand-written rule carrying both.
  const literalRules = rules.map((r) => (r && typeof r === 'object' && r.template !== undefined)
    ? Object.assign({}, r, { value: r.template, template: undefined, from: undefined })
    : r);
  const { output, errors } = executeMapper(literalRules, input);
  if (errors.length) throw new Error(`transform: ${errors.join('; ')}`);
  const set_vars = outputVar ? { [outputVar]: output } : output;
  console.log(`[TRANSFORM] ${Object.keys(set_vars).length} variable(s): ${Object.keys(set_vars).join(', ')}`);
  return { success: true, output, set_vars };
};

fns.transform.__meta = {
  category: 'variables',
  workflowOnly: true,
  description: 'Shape data without code: run mapper rules (from a path, a literal value, or a template; chains of transforms such as date_add:14, date:yyyy-LL-dd, regex, phone, eq:yes) over an input object and store each result as a variable. Replaces a code step that only shifts a date, extracts a field or computes a flag.',
  params: [
    { name: 'input', type: 'object', required: false, placeholderAllowed: true,
      description: 'The object the rules read. Placeholders are resolved first, so "{{body}}" hands the whole body in; or build one: {"filed": "{{file_date}}"}.',
      example: { filed: '{{file_date}}' } },
    { name: 'rules', type: 'array', required: true,
      description: 'Mapper rules. Each: to (the variable to set), and one of from (a dot-path into input), value (a literal) or template (text with workflow {{placeholders}}, filled before the step runs — no |pipes); optional transforms (a chain) and default.',
      example: [{ to: 'docs_deadline', from: 'filed', transforms: ['date_add:14', 'date:yyyy-LL-dd'] }] },
    { name: 'output_var', type: 'string', required: false,
      description: 'Store the whole result under this one variable instead of one variable per rule.',
      example: 'deadlines' },
  ],
  example: { input: { filed: '{{file_date}}' }, rules: [{ to: 'docs_deadline', from: 'filed', transforms: ['date_add:14'] }] },
};

module.exports = fns;
