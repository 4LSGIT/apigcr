'use strict';
// The key the executor's lookup makes of a step's function_name. The engines
// run `internalFunctions[function_name]` (lib/job_executor.js,
// lib/actionDispatchers.js), and a property lookup turns its key into text, so
// ['send_email'] runs send_email. A gate that asks "is this function X?" about
// a value it did not refuse as non-text compares this, never the raw value.
// null = it has no text at all ({ toString: 1 }): the lookup itself throws.
function functionLookupKey(functionName) {
  try { return String(functionName); } catch { return null; }
}

// Number() for a request value that may be an object: a list or object is no
// number (NaN), where Number({ toString: 1, valueOf: 1 }) would throw.
function plainNumber(v) {
  return v !== null && typeof v === 'object' ? NaN : Number(v);
}

module.exports = { functionLookupKey, plainNumber };
