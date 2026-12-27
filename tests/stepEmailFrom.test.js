// tests/stepEmailFrom.test.js
//
/**
 * lib/stepEmailFrom.js (E1b): every workflow function that sends email from an
 * address its step names is in EMAIL_FROM_PARAM, under the param that names it —
 * found in the registry's __meta, not from memory, so a new one fails here until
 * it is added. What the route does with it: tests/emailSendGate.routes.test.js.
 */
'use strict';

const { EMAIL_FROM_PARAM, emailFromOf, refuseNonTextFrom } = require('../lib/stepEmailFrom');
const registry = require('../lib/internal_functions');

/** A param that names a sender: the sender widget, a description that says so, or a name that does. */
const namesSender = (p) => p.widget === 'email_from' || /(^|_)email_from$/.test(p.name)
  || (/^(from|sender)$|_from$/.test(p.name) && /email_credentials/.test(p.description || ''));

test('the table is exactly the functions whose __meta names a sender', () => {
  const found = [];
  for (const [name, fn] of Object.entries(registry)) {
    for (const p of (typeof fn === 'function' && fn.__meta && fn.__meta.params) || []) if (namesSender(p)) found.push([name, p.name]);
  }
  expect(found.sort()).toEqual([...EMAIL_FROM_PARAM].sort());
  expect(found.length).toBeGreaterThan(5);
});

test('which From a step names: none for another type, function or shape, or a blank one', () => {
  const cfg = (params, function_name = 'send_email') => ({ function_name, params });
  expect(emailFromOf('internal_function', cfg({ from: 'a@x.test' }))).toEqual({ param: 'from', value: 'a@x.test' });
  expect(emailFromOf('internal_function', cfg({ email_from: 'a@x.test', from: 'b@x.test' }, 'request_decision'))).toEqual({ param: 'email_from', value: 'a@x.test' });
  expect(emailFromOf('internal_function', cfg({ from: 'a@x.test' }, ['send_email']))).toEqual({ param: 'from', value: 'a@x.test' }); // as the executor looks it up
  for (const [type, c] of [['webhook', cfg({ from: 'a' })], ['internal_function', cfg({ from: 'a' }, 'send_sms')], ['internal_function', cfg(null)], ['internal_function', cfg('x')], ['internal_function', null],
    ['internal_function', cfg({})], ['internal_function', cfg({ from: '  ' })], ['internal_function', cfg({ from: null })]]) expect([type, c, emailFromOf(type, c)]).toEqual([type, c, null]);
});

test('a From that is not text is refused; text is not judged here', () => {
  for (const v of [[0], ['a@x.test'], {}, 0, false, true]) expect([v, refuseNonTextFrom('internal_function', { function_name: 'send_email', params: { from: v } })]).toEqual([v, { status: 400, error: 'from must be text (an email address)' }]);
  expect(refuseNonTextFrom('internal_function', { function_name: 'send_email', params: { from: '{{x}}' } })).toBe(null);
});
