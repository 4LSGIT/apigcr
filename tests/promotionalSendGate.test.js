// tests/promotionalSendGate.test.js
//
/**
 * lib/promotionalSendGate.js against the engines it guards (BG1): whatever a
 * step's function_name is, and however its promotional is spelled, a config the
 * REAL lookup runs as a promotional send_email is one the gate refuses to a
 * caller without campaigns.bulk. The lookups are called, not restated:
 * lib/job_executor.js executeJob, lib/actionDispatchers.js dispatch, and the
 * placeholder resolvers of the workflow and sequence engines. The other gates
 * that key on a function name are held to the same lookup. Through the routes:
 * tests/promotionalSendGate.routes.test.js.
 */
'use strict';

const registry = require('../lib/internal_functions');
const { executeJob } = require('../lib/job_executor');
const actionDispatchers = require('../lib/actionDispatchers');
const { resolvePlaceholders } = require('../lib/workflow_engine');
const { resolveConfigValues } = require('../lib/sequenceEngine');
const campaignService = require('../services/campaignService');
const emailService = require('../services/emailService');
const sendGate = require('../services/sendGate');
const gate = require('../lib/promotionalSendGate');
const { emailFromOf, refuseNonTextFrom } = require('../lib/stepEmailFrom');
const { credentialUses } = require('../lib/credentialUseGate');
const cta = require('../services/ctaService');

const STAFF = { type: 'jwt', roles: ['staff'], userId: 9 };
const ADMIN = { type: 'jwt', roles: ['admin'], userId: 6 };
const MACHINE = { type: 'api_key', scopes: null };
const noDb = { query: async () => { throw new Error('no SQL here'); } };

beforeEach(() => { for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

let deep = 'send_email';
for (let i = 0; i < 30; i++) deep = [deep];
const VARS = { f: 'send_email', a: ['send_email'], other: 'noop', half: 'email' };
// Every way of writing a name; `hidden` = not a plain string without a placeholder.
const NAMES = [
  'send_email', 'send_sms', 'noop', '', ' send_email', 'send_email ', 'send_email\n', 'Send_Email', 'SEND_EMAIL', 'send_email\0', 'constructor', '__proto__',
  ['send_email'], [['send_email']], deep, ['send_email', null], ['send_email', 'x'], ['noop'], [], [null],
  { a: 1 }, { toString: () => 'send_email' }, { toString: 1, valueOf: 1 }, { toString: null, valueOf: () => 'send_email' },
  0, 1, true, false, null, undefined,
  '{{f}}', '{{ f }}', 'send_{{half}}', '{{a}}', ['{{f}}'], '{{other}}', '{{trigger_data.none|default:send_email}}',
];
const isHidden = (n) => typeof n !== 'string' || n.includes('{{');

/** Did send_email run for this config? — by the engine's own lookup. */
async function ran(run) {
  const spy = jest.spyOn(registry, 'send_email').mockImplementation(async () => ({ success: true }));
  try { await run(); } catch { /* unknown function, or one that wants params */ }
  const hit = spy.mock.calls.length > 0;
  spy.mockRestore();
  return hit;
}
const runners = {
  'the executor, as written': (name) => ran(() => executeJob({ data: { type: 'internal_function', function_name: name, params: {} } }, noDb)),
  'a workflow step': (name) => ran(() => executeJob({ data: { ...resolvePlaceholders({ function_name: name, params: {} }, { variables: VARS }), type: 'internal_function' } }, noDb)),
  'a sequence step': (name) => ran(async () => {
    const { config } = await resolveConfigValues(noDb, { function_name: name, params: {} }, { trigger_data: {} });
    await executeJob({ data: { ...config, type: 'internal_function' } }, noDb);
  }),
  'a trigger / hook / ingest action': (name) => ran(() => actionDispatchers.dispatch(noDb, 'internal_function', { function_name: name, params_mapping: {} }, {}, { target: { id: 1 } })),
};

describe.each(Object.entries(runners))('names, against %s', (_who, runs) => {
  test('every name it runs as send_email is one the gate treats as send_email', async () => {
    let hits = 0;
    for (const name of NAMES) {
      if (!(await runs(name))) continue;
      hits++;
      expect([name, gate.refusePromotionalWithoutCapability(STAFF, name, { promotional: true })]).toEqual([name, expect.objectContaining({ status: 403 })]);
      expect([name, gate.refusePromotionalMapping(STAFF, name, { promotional: 'x' })]).toEqual([name, expect.objectContaining({ status: 403 })]);
    }
    expect(hits).toBeGreaterThan(5); // the bare name and its disguises did run
  });
});

test('the resolvers do reach send_email through a placeholder (or the parity above proves nothing about them)', async () => {
  expect(await runners['a workflow step']('{{f}}')).toBe(true);
  expect(await runners['a workflow step']('{{a}}')).toBe(true);
  expect(await runners['a sequence step']('{{trigger_data.none|default:send_email}}')).toBe(true);
  expect(await runners['the executor, as written']('{{f}}')).toBe(false);
});

describe('the table: name x promotional x capability', () => {
  const PROMO = [[true, 1], ['true', 1], ['1', 1], [1, 1], ['yes', 1], ['{{v}}', 1], [['true'], 1], [{}, 1], ['maybe', 1],
    [undefined, 0], [null, 0], ['', 0], [false, 0], ['false', 0], ['0', 0], [0, 0]];
  test('step, mapping and ingest shapes', () => {
    for (const name of NAMES) {
      const asSend = name === 'send_email' || isHidden(name);
      for (const [v, on] of PROMO) {
        const refused = asSend && !!on;
        const step = { function_name: name, params: { promotional: v } };
        expect([name, v, !!gate.refusePromotionalStep(STAFF, 'internal_function', step)]).toEqual([name, v, refused]);
        for (const who of [ADMIN, MACHINE]) expect([name, v, gate.refusePromotionalStep(who, 'internal_function', step)]).toEqual([name, v, null]);
      }
      for (const [mapping, on] of [[{ promotional: false }, 1], [JSON.parse('{"__proto__":{"promotional":true}}'), 1], [JSON.parse('{"__proto__":"$"}'), 1], [{ to: 'x', Promotional: 'x' }, 0], [{}, 0], [null, 0]]) {
        const action = { action_type: 'internal_function', config: { function_name: name, params_mapping: mapping } };
        const refused = asSend && !!on;
        expect([name, mapping, !!gate.refusePromotionalMapping(STAFF, name, mapping)]).toEqual([name, mapping, refused]);
        expect([name, mapping, !!gate.refusePromotionalIngestAction(STAFF, action)]).toEqual([name, mapping, refused]);
        for (const who of [ADMIN, MACHINE]) expect([name, mapping, gate.refusePromotionalIngestAction(who, action)]).toEqual([name, mapping, null]);
      }
    }
  });
  test('params that are a placeholder may hold promotional; other text and lists cannot', () => {
    for (const [params, refused] of [['{{p}}', true], [' {{p}} ', true], ['p', false], ['{"promotional":true}', false], [['{{p}}'], false], [null, false], [7, false]]) {
      expect([params, !!gate.refusePromotionalStep(STAFF, 'email', { function_name: 'send_email', params })]).toEqual([params, refused]);
    }
  });
  test('as written (a dry run, the first look of a live test): the plain spelling only', () => {
    const as = (config) => gate.refusePromotionalAsWritten(STAFF, 'internal_function', config);
    expect(as({ function_name: 'send_email', params: { promotional: '{{v}}' } })).toMatchObject({ status: 403 });
    for (const config of [null, 'x', { function_name: 'send_email', params: '{{p}}' }, ...NAMES.filter((n) => n !== 'send_email').map((n) => ({ function_name: n, params: { promotional: true } }))]) expect([config, as(config)]).toEqual([config, null]);
  });
});

describe('promotional, against send_email\'s own reading', () => {
  let marketing;
  beforeEach(() => {
    marketing = jest.spyOn(campaignService, 'sendPromotional').mockImplementation(async () => ({ sent: true }));
    jest.spyOn(emailService, 'sendEmail').mockImplementation(async () => ({ messageId: '<m>' }));
    jest.spyOn(sendGate, 'holdCall').mockImplementation(async () => null);
  });
  const MAIL = { from: 'a@firm.test', to: 'x@y.test', subject: 'S', html: '<p>x</p>', topic: 'newsletter', contact_id: 2 };
  const db = { query: async () => [[]] };
  const wentAsMarketing = async (run) => { marketing.mockClear(); try { await run(); } catch { /* refused by the function */ } return marketing.mock.calls.length > 0; };

  test('direct params: every form that goes out as marketing is refused', async () => {
    let hits = 0;
    const J = JSON.stringify({ ...MAIL, promotional: true });
    const forms = [{}, ...[true, 1, 'true', 'TRUE', 'Yes', '1', [true], ['yes'], [[1]], false, 0, '', null, 'on', 2].map((promotional) => ({ promotional })),
      { Promotional: true }, { ' promotional': true }, { marketing_sender: 'news@firm.test' }, JSON.parse('{"__proto__":{"promotional":true}}')].map((x) => { const p = { ...MAIL }; for (const k of Object.keys(x)) Object.defineProperty(p, k, { value: x[k], enumerable: true, configurable: true, writable: true }); return p; });
    for (const params of [...forms, J, [J], [{ promotional: true }]]) {
      if (!(await wentAsMarketing(() => executeJob({ data: { type: 'internal_function', function_name: 'send_email', params } }, db)))) continue;
      hits++;
      expect([params, gate.refusePromotionalStep(STAFF, 'internal_function', { function_name: 'send_email', params })]).toEqual([params, expect.objectContaining({ status: 403 })]);
    }
    expect(hits).toBeGreaterThanOrEqual(9);
  });

  test('mapped params: an own __proto__ key stays a key, and is refused all the same', async () => {
    const event = { ...MAIL, promotional: true, credential_id: 1 };
    const base = Object.fromEntries(Object.keys(MAIL).map((k) => [k, k]));
    const deliver = (mapping) => wentAsMarketing(() => actionDispatchers.dispatch(db, 'internal_function', { function_name: 'send_email', params_mapping: mapping }, event, { target: { id: 1 } }));
    expect(await deliver({ ...base, promotional: 'promotional' })).toBe(true);
    for (const proto of ['{"__proto__":{"promotional":true}}', '{"__proto__":"$"}', '{"__proto__":"{{x}}"}']) {
      const mapping = JSON.parse(proto);
      Object.assign(mapping, base);
      expect([proto, await deliver(mapping)]).toEqual([proto, false]);
      expect(gate.refusePromotionalMapping(STAFF, 'send_email', mapping)).toMatchObject({ status: 403 });
      const out = actionDispatchers.resolveParamsMapping(mapping, event);
      expect([out.promotional, out.credential_id, Object.getPrototypeOf(out) === Object.prototype, Object.keys(out).includes('__proto__')]).toEqual([undefined, undefined, true, true]);
    }
    expect(actionDispatchers.resolveParamsMapping({ to: 'to', n: 5, q: "'x'" }, event)).toEqual({ to: MAIL.to, n: 5, q: 'x' });
  });
});

describe('the other gates that key on a function name', () => {
  test('the From a step test judges: found for every name the executor runs as send_email', async () => {
    for (const name of NAMES) {
      const cfg = { function_name: name, params: { from: 'a@firm.test' } };
      if (await runners['the executor, as written'](name)) expect([name, emailFromOf('internal_function', cfg)]).toEqual([name, { param: 'from', value: 'a@firm.test' }]);
      expect(() => refuseNonTextFrom('internal_function', cfg)).not.toThrow();
    }
  });
  test('a credential use is seen under every name, and none of them throws', () => {
    for (const name of NAMES) expect([name, credentialUses('internal_function', { function_name: name, params: { credential_id: 1 } })]).toEqual([name, [expect.stringContaining('params.credential_id')]]);
    const [plain] = credentialUses('internal_function', { function_name: 'gcal_get_event', params: { credential_id: 1 } });
    expect(credentialUses('internal_function', { function_name: ['gcal_get_event'], params: { credential_id: 1 } })).toEqual([plain]);
    expect(credentialUses('internal_function', { function_name: 'send_email', params_mapping: JSON.parse('{"__proto__":{"credential_id":1}}') })).toHaveLength(1);
  });
  test('a CTA plan takes a plain registered name only', () => {
    for (const denied of cta.CTA_FN_DENYLIST) for (const name of [denied, [denied], ` ${denied}`, denied.toUpperCase(), `{{${denied}}}`, { toString: () => denied }]) expect([name, cta.isCtaEligible(name)]).toEqual([name, false]);
    expect([cta.isCtaEligible('send_email'), cta.isCtaEligible(['send_email'])]).toEqual([true, false]);
  });
  test('the function validator refuses every name that is not plain text; none given stays the caller\'s question', () => {
    const v = registry.__validateFunctionParams;
    for (const name of NAMES.filter((n) => typeof n !== 'string' && n != null)) expect([name, v(name, {})]).toEqual([name, { status: 400, error: expect.stringMatching(/^Unknown function_name "/) }]);
    for (const name of [undefined, null, '']) expect(v(name, {})).toBe(null);
  });
});
