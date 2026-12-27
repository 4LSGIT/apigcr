'use strict';
// The address an internal-function step sends email FROM, and the check a LIVE
// step test makes on it (E1b, POST /workflows/test-step in routes/workflows.js).
//
// A staff login that runs a step sends the mail itself, now — so its From is
// held to the rule every staff send is held to: an address that belongs to a
// mailbox needs Send on it (services/mailboxService.js staffEmailSendGate). A
// SAVED step is not held to it: engines and jobs send as the machine (D6).
//
// EMAIL_FROM_PARAM = every function that takes a sender, and the param it takes
// it in; tests/stepEmailFrom.test.js finds the functions by their __meta and
// fails when one is missing here. A blank From is not a use: the function
// refuses it or falls back to the firm's own automations sender. A promotional
// send_email ignores its From, but one that is filled in is judged all the same.

const { functionLookupKey } = require('./functionLookupKey');

const EMAIL_FROM_PARAM = new Map([
  ['send_email', 'from'],
  ['forward_as_email', 'from'],
  ['request_decision', 'email_from'],
  ['lead_summary', 'from'],
  ['report_email', 'from'],
  ['court_activity_summary', 'from'],
  ['validate_case_trustee', 'debug_email_from'],
]);

/** → { param, value } when the step names a sender, else null. */
function emailFromOf(stepType, config) {
  if (stepType !== 'internal_function' || !config || typeof config !== 'object') return null;
  const param = EMAIL_FROM_PARAM.get(functionLookupKey(config.function_name)); // ['send_email'] runs send_email
  const params = config.params;
  if (!param || !params || typeof params !== 'object') return null;
  const value = params[param];
  if (value === undefined || value === null || (typeof value === 'string' && !value.trim())) return null;
  return { param, value };
}

/** A From that is not text → { status, error }: mysql2 writes [0] as a bare 0, which matches nearly every sender. */
function refuseNonTextFrom(stepType, config) {
  const from = emailFromOf(stepType, config);
  if (!from || typeof from.value === 'string') return null;
  return { status: 400, error: `${from.param} must be text (an email address)` };
}

module.exports = { EMAIL_FROM_PARAM, emailFromOf, refuseNonTextFrom };
