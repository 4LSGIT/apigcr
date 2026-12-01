// services/hookMapper.js
//
/**
 * Hook Mapper — Declarative Mapping Engine
 * services/hookMapper.js
 *
 * Executes mapping rules to transform input into output.
 * Supports three source modes per rule:
 *   - from:     single dot-path with optional transforms
 *   - template: string with {{path|transform|transform}} tokens
 *   - value:    static literal
 *
 * Output supports dot-notation for nested objects and numeric keys for arrays.
 *
 * Usage:
 *   const { executeMapper } = require('./hookMapper');
 *   const output = executeMapper(rules, input);
 */

const { applyChain, applyTransform } = require('./hookTransforms');

// ─────────────────────────────────────────────────────────────
// PATH RESOLUTION
// ─────────────────────────────────────────────────────────────

/**
 * Resolve a dot-notation path against an object.
 * Supports numeric indices for arrays: "items.0.name"
 *
 * @param {object} obj   - the source object
 * @param {string} path  - dot-notation path, e.g. "body.payload.name"
 * @returns {*} resolved value, or undefined if path doesn't exist
 */
function resolvePath(obj, path) {
  if (!obj || !path) return undefined;
  const keys = path.split('.');
  let current = obj;
  for (const key of keys) {
    if (current == null) return undefined;
    // Support array index access
    if (Array.isArray(current) && /^\d+$/.test(key)) {
      current = current[parseInt(key, 10)];
    } else {
      current = current[key];
    }
  }
  return current;
}

/**
 * Set a value at a dot-notation path, creating intermediate
 * objects/arrays as needed.
 *
 * "contact.name"   → { contact: { name: value } }
 * "phones.0"       → { phones: [value] }
 *
 * @param {object} obj   - the target object (mutated)
 * @param {string} path  - dot-notation path
 * @param {*}      value - value to set
 */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function setNestedValue(obj, path, value) {
  const keys = path.split('.');
  // Prototype-pollution guard (Trigger R3 / review S15): a mapping rule
  // targeting __proto__.x would pollute Object.prototype process-wide.
  if (keys.some(k => FORBIDDEN_KEYS.has(k))) {
    throw new Error(`setNestedValue: forbidden key in path "${path}"`);
  }
  let current = obj;
  for (let i = 0; i < keys.length - 1; i++) {
    const key = keys[i];
    const nextKey = keys[i + 1];
    const nextIsIndex = /^\d+$/.test(nextKey);

    if (Array.isArray(current)) {
      const idx = parseInt(key, 10);
      if (current[idx] == null) {
        current[idx] = nextIsIndex ? [] : {};
      }
      current = current[idx];
    } else {
      if (current[key] == null) {
        current[key] = nextIsIndex ? [] : {};
      }
      current = current[key];
    }
  }

  const lastKey = keys[keys.length - 1];
  if (Array.isArray(current)) {
    current[parseInt(lastKey, 10)] = value;
  } else {
    current[lastKey] = value;
  }
}


// ─────────────────────────────────────────────────────────────
// TEMPLATE RESOLUTION
// ─────────────────────────────────────────────────────────────

/**
 * Is the ENTIRE string one token, and nothing else?
 *
 * Structural check, not a regex — a token is allowed to contain single braces
 * (regex quantifiers: {6}, {4,8}) but never "{{" or "}}". Slicing the delimiters
 * off and inspecting the inside is exact; a lazy `^\{\{(.+?)\}\}$` would wrongly
 * call "{{a}}{{b}}" a single token with the content "a}}{{b".
 *
 * @param {*} t
 * @returns {boolean}
 */
function _isSingleToken(t) {
  if (typeof t !== 'string' || t.length < 5) return false;   // "{{x}}" is the shortest
  if (!t.startsWith('{{') || !t.endsWith('}}')) return false;
  const inner = t.slice(2, -2);
  return !inner.includes('{{') && !inner.includes('}}');
}

/**
 * Resolve a template string with {{path}} and {{path|transform|transform}} tokens.
 *
 * If the template contains exactly ONE token and no surrounding text,
 * returns the raw resolved value (preserving type). Otherwise returns a string.
 *
 * Token content may contain single braces, so regex quantifiers work:
 *   {{message|regex:(\d{6})}}   →  "564795"
 * The previous [^}]+ token pattern stopped at the first "}", so any {m} / {m,n}
 * quantifier made the token unmatchable — the literal template was returned and
 * stored, with no error. Token content still may NOT contain "{{" or "}}".
 * [\s\S] (not .) keeps the newline tolerance the old [^}]+ had.
 *
 * opts.settings — a lib/settingRefs map (prefetch()ed by the caller): makes
 * {{setting.KEY[.FIELD]}} tokens read app settings, |transforms included.
 * opts.users — a lib/userRefs map: makes {{user(PATH).FIELD}} tokens resolve.
 * Absent (mapper rules, previews) → "setting.…" is an ordinary input path, as
 * before. Single pass: a resolved value is never scanned for tokens again.
 *
 * @param {string} template - e.g. "{{body.name|capitalize}} ({{body.email|lowercase}})"
 * @param {object} input    - the source object
 * @param {{settings?: Map}} [opts]
 * @returns {*}
 */
function resolveTemplate(template, input, opts) {
  // Whole string is one token → return the raw resolved value (preserve type)
  if (_isSingleToken(template)) {
    return resolveToken(template.slice(2, -2), input, opts);
  }

  // Multiple tokens or mixed text — result is always a string
  return template.replace(/\{\{([\s\S]+?)\}\}/g, (_, tokenContent) => {
    const resolved = resolveToken(tokenContent, input, opts);
    return resolved == null ? '' : String(resolved);
  });
}

/**
 * Resolve a single token: "path" or "path|transform|transform"
 *
 * @param {string} tokenContent - e.g. "body.name|capitalize|trim"
 * @param {object} input
 * @returns {*}
 */
function resolveToken(tokenContent, input, opts) {
  const parts = tokenContent.split('|');
  const path = parts[0].trim();
  const transformDescriptors = parts.slice(1).map((t) => t.trim());

  let value;
  if (opts && opts.settings !== undefined && path.startsWith('setting.')) {
    const r = require('../lib/settingRefs').valueFor(opts.settings, path.slice(8));
    value = r.error ? undefined : r.value;
  } else if (opts && opts.users !== undefined && require('../lib/userRefs').isUserToken(path)) {
    // {{user(PATH).FIELD}} — loaded by the caller (lib/userRefs.js)
    value = require('../lib/userRefs').valueFor(opts.users, path);
  } else {
    value = resolvePath(input, path);
  }

  // Apply inline transforms
  if (transformDescriptors.length) {
    value = applyChain(value, transformDescriptors);
  }

  return value;
}


// ─────────────────────────────────────────────────────────────
// RULE EXECUTION
// ─────────────────────────────────────────────────────────────

/**
 * Execute a single mapping rule against input.
 *
 * @param {object} rule  - { from?, template?, value?, to, transforms? }
 * @param {object} input - the source object
 * @returns {{ key: string, value: * }}
 */
function executeRule(rule, input) {
  let value;

  if (rule.template !== undefined) {
    // Template mode — resolve {{path|transforms}} tokens
    value = resolveTemplate(rule.template, input);
  } else if (rule.from !== undefined) {
    // Path mode — resolve single path, apply rule-level transforms
    value = resolvePath(input, rule.from);
    if (Array.isArray(rule.transforms) && rule.transforms.length) {
      value = applyChain(value, rule.transforms);
    }
  } else if (rule.value !== undefined) {
    // Static value mode
    value = rule.value;
  } else {
    throw new Error(`Mapping rule for "${rule.to}" has no source (from, template, or value)`);
  }

  // Rule-level fallback. manual/03-YisraFlow/09-yisrahook.md has documented
  // "`default:` on any rule provides a fallback when the source resolves to
  // undefined or null" since the mapper shipped, and no code honoured it
  // (found by AUTO_UI T1's tests, 2026-11-30; no live rule carried the key).
  // Null and undefined only — '' is a value the source produced.
  if (rule.default !== undefined && value == null) value = rule.default;

  return { key: rule.to, value };
}


// ─────────────────────────────────────────────────────────────
// MAPPER ENGINE
// ─────────────────────────────────────────────────────────────

/**
 * Execute a full set of mapping rules against input.
 *
 * @param {object[]} rules - array of mapping rule objects
 * @param {object}   input - the unified event input
 * @returns {{ output: object, errors: string[] }}
 */
function executeMapper(rules, input) {
  if (!Array.isArray(rules) || !rules.length) {
    return { output: {}, errors: [] };
  }

  const output = {};
  const errors = [];

  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];

    if (!rule.to) {
      errors.push(`Rule ${i}: missing "to" field`);
      continue;
    }

    try {
      const { key, value } = executeRule(rule, input);
      setNestedValue(output, key, value);
    } catch (err) {
      errors.push(`Rule ${i} (→ ${rule.to}): ${err.message}`);
    }
  }

  return { output, errors };
}

/**
 * Resolve a body template against the transform output.
 * Same template syntax as mapper templates: {{path|transforms}}
 *
 * If the template is a JSON string, attempts to parse, resolve each
 * string value, and re-stringify. Otherwise resolves as plain text.
 *
 * @param {string} template     - the body template string
 * @param {object} transformOutput - the data to resolve against
 * @param {{settings?: Map}} [opts] - see resolveTemplate
 * @returns {string}
 */
function resolveBodyTemplate(template, transformOutput, opts) {
  if (!template || typeof template !== 'string') return JSON.stringify(transformOutput);

  // Try to handle as JSON template
  try {
    const parsed = JSON.parse(template);
    const resolved = resolveObjectTemplates(parsed, transformOutput, opts);
    return JSON.stringify(resolved);
  } catch {
    // Not JSON — resolve as plain text template
    return resolveTemplate(template, transformOutput, opts);
  }
}

/**
 * Recursively resolve {{}} tokens in all string values of an object/array.
 * @param {*} val
 * @param {object} data
 * @returns {*}
 */
function resolveObjectTemplates(val, data, opts) {
  if (typeof val === 'string') {
    return resolveTemplate(val, data, opts);
  }
  if (Array.isArray(val)) {
    return val.map((item) => resolveObjectTemplates(item, data, opts));
  }
  if (val && typeof val === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = resolveObjectTemplates(v, data, opts);
    }
    return out;
  }
  return val;
}


module.exports = {
  resolvePath,
  setNestedValue,
  resolveTemplate,
  executeMapper,
  resolveBodyTemplate,
};