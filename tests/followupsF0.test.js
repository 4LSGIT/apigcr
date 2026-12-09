/**
 * Follow-ups F0 — the website acknowledgement in wf 27 v13 (ref/FOLLOWUPS_DESIGN.md §13).
 * In memory: no database. The real-engine half (seed script, both console
 * snippets against the real routes, steps 51–57 through the real engine) is
 * tests/followupsF0.mysql.test.js.
 *
 * Pins:
 *   - the compose step's code (scripts/followupsF0WebAckCompose.guest.js) run
 *     through the REAL custom_code dispatch in safe mode (lib/job_executor →
 *     the QuickJS child): each channel's gates, the one-pass fill, a typed
 *     token or HTML in the name left verbatim, the blank-name greeting, the
 *     phone rules;
 *   - its token list equals the registry's ACK_TOKENS, and it holds no double
 *     brace (the engine resolves the whole step config, code included);
 *   - the registry entries: section acks, the checks on the texts, the
 *     defaults the seed script writes pass them;
 *   - the builder: the payload and both snippets are what it builds (drift),
 *     the v12 fixture is the base its fingerprints name, the whole-draft
 *     fingerprint helper equals lib/versionDiff.draftFingerprint, and the
 *     target map (only step 7 moves; nothing in v12 points past 50).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { executeJob } = require('../lib/job_executor');
const registry = require('../lib/settingsRegistry');
const { stepFingerprint, draftFingerprint } = require('../lib/versionDiff');
const builder = require('../scripts/followupsF0Wf27V13');
const seed = require('../scripts/followupsF0AckSettings');
const V12_ROWS = require('./fixtures/wf27_v12_steps.json');

const ROOT = path.join(__dirname, '..');
const CODE = fs.readFileSync(path.join(ROOT, 'scripts/followupsF0WebAckCompose.guest.js'), 'utf8');
const O = '{' + '{';
const C = '}' + '}';
const t = (n) => O + n + C;

const BASE = Object.freeze({
  sites: 'LSG,MDBL', site: 'LSG', email_on: '1', sms_on: '1',
  subject_tpl: seed.SEED.web_ack_email_subject, email_tpl: seed.SEED.web_ack_email_body, sms_tpl: seed.SEED.web_ack_sms_body,
  response_time: 'one business day', email_from: '', sms_from: '',
  email_from_default: 'automations@firm.test', sms_from_default: '2485550100',
  firm_name: 'Firm LLP', firm_phone: '2485550100',
  lead_name: 'Jane Q Public', lead_email: 'jane@example.test', lead_phone: '2485550123', preferred_contact: 'either',
});

async function compose(over = {}) {
  const r = await executeJob({ id: 1, data: { type: 'custom_code', code_mode: 'safe', code: CODE, input: { ...BASE, ...over } } }, null);
  return r.set_vars;
}

describe('step 52 — the compose code, in the real safe-mode dispatch', () => {
  jest.setTimeout(30000);

  test('a clean lead with both addresses: email and text, the default wording filled once', async () => {
    const v = await compose();
    expect(v.ack_email).toBe('1');
    expect(v.ack_sms).toBe('1');
    expect(v.ack_from).toBe('automations@firm.test');
    expect(v.ack_to).toBe('jane@example.test');
    expect(v.ack_subject).toBe('We received your message');
    expect(v.ack_email_text).toBe(
      'Hello Jane,\n\nThank you for contacting Firm LLP. This is an automated message to confirm that your inquiry reached us.\n\n' +
      'Someone from our office will contact you within one business day. If it is urgent, please call us at (248) 555-0100.\n\n' +
      'Please do not reply with confidential details. This message is not legal advice and does not make us your attorneys.\n\nFirm LLP');
    expect(v.ack_sms_from).toBe('2485550100');
    expect(v.ack_sms_to).toBe('2485550123');
    expect(v.ack_sms_text).toBe('Firm LLP: we received your inquiry and will contact you within one business day. Urgent? Call (248) 555-0100. This is an automated message. Reply STOP to opt out.');
    expect(v.ack_note).toBe('email and text');
  });

  test('a name typed with tokens or HTML is never written back: not a name, so "Hello,"; nothing expanded', async () => {
    const name = `${t('firm.phone')}${t('response_time')}<b>x</b>&amp;`;
    const v = await compose({ lead_name: name });
    expect(v.ack_email_text.startsWith('Hello,\n\nThank you for contacting Firm LLP.')).toBe(true);
    expect(v.ack_email_text).not.toMatch(/<b>|&amp;/);
    // A token in a FILLED value is not read again: the firm name holding a token stays literal.
    const w = await compose({ firm_name: `A ${t('first_name')} B` });
    expect(w.ack_sms_text.startsWith(`A ${t('first_name')} B: we received`)).toBe(true);
  });

  test('the greeting name: 1-30 letters (any script), apostrophes, hyphens — anything else is "Hello,"', async () => {
    const hello = async (n) => (await compose({ lead_name: n })).ack_email_text.split('\n')[0];
    for (const ok of ["O'Brien", 'Mary-Jane', 'O\u2019Neil', 'José', 'Zoe\u0308', 'שרה', 'Иван', 'A'.repeat(30)]) {
      expect([ok, await hello(`${ok} Smith`)]).toEqual([ok, `Hello ${ok},`]);
    }
    for (const bad of ['https://evil.example/x', 'jane@example.test', '12345', 'J4ne', 'A'.repeat(31), "'-", '<b>Jane</b>', 'www.x.com']) {
      expect([bad, await hello(`${bad} Smith`)]).toEqual([bad, 'Hello,']);
    }
    // the email and text still go; only the word is dropped
    expect(await compose({ lead_name: 'https://evil.example/x' })).toMatchObject({ ack_email: '1', ack_sms: '1', ack_note: 'email and text' });
  });

  test('the name check is linear: a 200,000-letter name is refused fast', async () => {
    const started = Date.now();
    const v = await compose({ lead_name: 'a'.repeat(200000) + '!' });
    expect(v.ack_email_text.startsWith('Hello,\n')).toBe(true);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test('a token the text uses with an EMPTY value turns that channel off, naming it; "within ." is never sent', async () => {
    expect(await compose({ response_time: '  ' })).toMatchObject({
      ack_email: '', ack_sms: '', ack_email_text: '', ack_sms_text: '',
      ack_note: `email: ${t('response_time')} has no value; text: ${t('response_time')} has no value` });
    expect(await compose({ firm_phone: '' })).toMatchObject({ ack_email: '', ack_sms: '',
      ack_note: `email: ${t('firm.phone')} has no value; text: ${t('firm.phone')} has no value` });
    expect(await compose({ firm_name: ' ', firm_phone: '' })).toMatchObject({ ack_email: '',
      ack_note: `email: ${t('firm.name')}, ${t('firm.phone')} has no value; text: ${t('firm.name')}, ${t('firm.phone')} has no value` });
    // only the channel whose text uses it: a text without the empty token still goes
    expect(await compose({ response_time: '', sms_tpl: `Thanks, ${t('firm.name')}. Reply STOP to opt out.` }))
      .toMatchObject({ ack_email: '', ack_sms: '1', ack_sms_text: 'Thanks, Firm LLP. Reply STOP to opt out.' });
    // the subject counts too
    expect(await compose({ response_time: '', email_tpl: 'Hello.', subject_tpl: `Within ${t('response_time')}` }))
      .toMatchObject({ ack_email: '', ack_note: expect.stringMatching(/^email: \{\{response_time\}\} has no value/) });
  });

  test('no name: the token and the one space before it go ("Hello,")', async () => {
    expect((await compose({ lead_name: '   ' })).ack_email_text.startsWith('Hello,\n\nThank you')).toBe(true);
    expect((await compose({ lead_name: '  Ann   Lee ' })).ack_email_text.startsWith('Hello Ann,\n')).toBe(true);
  });

  test('the text is skipped when the form asked for email; the email still goes', async () => {
    const v = await compose({ preferred_contact: 'email' });
    expect([v.ack_email, v.ack_sms]).toEqual(['1', '']);
    expect(v.ack_note).toBe('text: the form asked for email');
    expect((await compose({ preferred_contact: 'phone' })).ack_sms).toBe('1');
    expect((await compose({ preferred_contact: 'Email' })).ack_sms).toBe('1');   // exactly 'email'
  });

  test('a site off the list gets nothing; the list ignores case and spaces', async () => {
    const v = await compose({ site: 'yisracase.com' });
    expect([v.ack_email, v.ack_sms]).toEqual(['', '']);
    expect(v.ack_note).toMatch(/site "yisracase\.com" is not in the site list/);
    expect((await compose({ site: 'mdbl', sites: ' LSG , MDBL ' })).ack_email).toBe('1');
    expect((await compose({ sites: '' })).ack_email).toBe('');
    expect((await compose({ site: '' })).ack_email).toBe('');
  });

  test('each switch: anything but 0 is on', async () => {
    expect(await compose({ email_on: '0' })).toMatchObject({ ack_email: '', ack_sms: '1', ack_note: 'email: switched off' });
    expect(await compose({ sms_on: ' 0 ' })).toMatchObject({ ack_email: '1', ack_sms: '', ack_note: 'text: switched off' });
    expect(await compose({ email_on: '', sms_on: 'yes' })).toMatchObject({ ack_email: '1', ack_sms: '1' });
  });

  test('the phone: 10 digits, or 11 starting with 1 (sent as 10); anything else no text', async () => {
    expect((await compose({ lead_phone: '1 (248) 555-0123' })).ack_sms_to).toBe('2485550123');
    expect((await compose({ lead_phone: '22485550123' })).ack_sms).toBe('');
    expect((await compose({ lead_phone: '5550123' })).ack_note).toBe('text: no 10-digit phone');
    expect((await compose({ lead_phone: '' })).ack_sms).toBe('');
  });

  test('the email needs an address shape and a sender; a sender setting wins over the default', async () => {
    expect((await compose({ lead_email: 'not an address' })).ack_note).toBe('email: no usable address');
    expect((await compose({ email_from_default: '' })).ack_note).toBe('email: no sender');
    expect((await compose({ email_from: 'intake@firm.test' })).ack_from).toBe('intake@firm.test');
    expect((await compose({ sms_from: '(248) 555-0199' })).ack_sms_from).toBe('2485550199');
    expect((await compose({ sms_from_default: '' })).ack_note).toBe('text: no sending line');
  });

  test('firm.phone: (xxx) xxx-xxxx at 10 digits or 11 starting with 1, else as stored', async () => {
    expect((await compose({ firm_phone: '12485550100' })).ack_sms_text).toMatch(/Call \(248\) 555-0100\./);
    expect((await compose({ firm_phone: '+44 20 7946 0000' })).ack_sms_text).toMatch(/Call \+44 20 7946 0000\./);
  });

  test('a text with any other placeholder, a stray brace pair, or nothing in it turns its channel off', async () => {
    expect(await compose({ sms_tpl: `Hi ${t('contacts.contact_fname')}` })).toMatchObject({ ack_sms: '', ack_note: `text: unknown placeholder ${t('contacts.contact_fname')}` });
    expect(await compose({ subject_tpl: `Re ${O}firm.name` })).toMatchObject({ ack_email: '', ack_note: 'email: subject - a stray brace pair' });
    expect(await compose({ email_tpl: '  ' })).toMatchObject({ ack_email: '', ack_note: 'email: text - empty' });
    expect((await compose({ sms_tpl: `${t(' firm.name ')} ok` })).ack_sms_text).toBe('Firm LLP ok');
  });
});

describe('the token list and the double-brace rule', () => {
  test('the code fills exactly the registry\'s ACK_TOKENS', () => {
    const m = CODE.match(/^var TOKENS = (\[[^\]]*\]);$/m);
    expect(m).not.toBeNull();
    expect(JSON.parse(m[1].replace(/'/g, '"'))).toEqual([...registry.ACK_TOKENS]);
  });

  test('no double brace anywhere in the code (the engine would resolve it inside the step config)', () => {
    expect(CODE.includes(O)).toBe(false);
    expect(CODE.includes(C)).toBe(false);
  });

  test('the payload\'s step 52 carries this file verbatim, in safe mode', () => {
    const p = JSON.parse(fs.readFileSync(path.join(ROOT, builder.FILES.payload), 'utf8'));
    expect(p.steps['52'].config.code).toBe(CODE);
    expect(p.steps['52'].config.code_mode).toBe('safe');
  });
});

describe('the registry — section acks', () => {
  test('nine firm keys in the acks section, edited in the UI, none writable by automation', () => {
    const keys = Object.keys(registry.SETTINGS).filter((k) => registry.SETTINGS[k].section === 'acks');
    expect(keys.sort()).toEqual(Object.keys(seed.SEED).sort());
    for (const k of keys) {
      expect(registry.SETTINGS[k]).toMatchObject({ kind: 'firm', home: 'firm' });
      expect(registry.automationMayWrite(k).ok).toBe(false);
    }
    expect(registry.SECTIONS.firm.map((s) => s.id)).toContain('acks');
  });

  test('every default the seed writes passes its own registry check', () => {
    for (const [k, v] of Object.entries(seed.SEED)) expect([k, registry.validate(k, v)]).toEqual([k, true]);
  });

  test('the texts refuse any other placeholder and stray braces; the response time refuses any', () => {
    expect(registry.validate('web_ack_sms_body', `Hi ${t('contacts.contact_fname')}`)).toMatch(/unknown placeholder/);
    expect(registry.validate('web_ack_email_body', `Hi ${t('setting.firm_name')}`)).toMatch(/unknown placeholder/);
    expect(registry.validate('web_ack_email_subject', `Re ${O} x`)).toMatch(/not part of a placeholder/);
    expect(registry.validate('web_ack_email_body', `${t(' first_name ')} ${t('firm.phone')}`)).toBe(true);
    expect(registry.validate('web_ack_response_time', t('response_time'))).toMatch(/plain words only/);
  });

  test('the template check is linear (a staff JWT can send any body)', () => {
    const t0 = Date.now();
    registry.validate('web_ack_sms_body', O + ' '.repeat(50000));
    registry.validate('web_ack_sms_body', O.repeat(25000));
    registry.validate('web_ack_sms_body', `${O}a`.repeat(20000));
    expect(Date.now() - t0).toBeLessThan(500);
  });
});

describe('the builder — payload, snippets, fingerprints, target map', () => {
  test('the payload and both snippets on disk are what the builder builds', () => {
    for (const [f, txt] of Object.entries(builder.build())) expect([f, fs.readFileSync(path.join(ROOT, f), 'utf8') === txt]).toEqual([f, true]);
  });

  test('the v12 fixture is the base: every step\'s fingerprint, and step 7 as the builder states it', () => {
    expect(V12_ROWS).toHaveLength(50);
    V12_ROWS.forEach((r, i) => expect([r.step_number, stepFingerprint(r)]).toEqual([builder.V12[i][0], builder.V12[i][4]]));
    expect(stepFingerprint(builder.asRow(7, builder.STEP7_V12))).toBe(builder.V12[6][4]);
  });

  test('the whole-draft fingerprint helper is lib/versionDiff.draftFingerprint', () => {
    expect(builder.fpOfList(V12_ROWS.map(stepFingerprint))).toBe(draftFingerprint(V12_ROWS));
    const steps = builder.v13Steps();
    const v13Rows = [...V12_ROWS.map((r) => (r.step_number === 7 ? builder.asRow(7, steps[7]) : r)),
      ...[51, 52, 53, 54, 55, 56, 57].map((n) => builder.asRow(n, steps[n]))];
    expect(builder.plan().draft).toBe(draftFingerprint(v13Rows));
  });

  test('target map: only step 7 changes in v12; 51–57 point inside 1..57 and end at 8; no v12 step points past 50', () => {
    const steps = builder.v13Steps();
    const targets = (cfg) => {
      const p = cfg.params || {};
      const out = [];
      for (const k of ['then', 'else', 'value', 'nextStep']) if (Number.isInteger(p[k])) out.push(p[k]);
      for (const b of p.branches || []) out.push(b.then);
      return out;
    };
    expect(targets(steps[7].config)).toEqual([27, 51, 51]);
    expect(targets(builder.STEP7_V12.config)).toEqual([27, 8, 8]);
    for (const n of [51, 53, 55, 57]) for (const x of targets(steps[n].config)) expect(x >= 1 && x <= 57).toBe(true);
    expect(targets(steps[51].config)).toEqual([8, 8, 52]);
    expect(targets(steps[57].config)).toEqual([8]);
    for (const r of V12_ROWS) {
      if (r.type !== 'internal_function') continue;
      for (const x of targets(r.config)) expect([r.step_number, x <= 50]).toEqual([r.step_number, true]);
    }
  });

  test('52, 54 and 56 continue on failure with no retry; the sends read only the compose step\'s vars', () => {
    const steps = builder.v13Steps();
    for (const n of [52, 54, 56]) expect(steps[n].error_policy).toEqual({ strategy: 'ignore', max_retries: 0 });
    expect(steps[54].config.params).toEqual({ from: `${O}ack_from${C}`, to: `${O}ack_to${C}`, subject: `${O}ack_subject${C}`, text: `${O}ack_email_text${C}` });
    expect(steps[56].config.params).toEqual({ from: `${O}ack_sms_from${C}`, to: `${O}ack_sms_to${C}`, message: `${O}ack_sms_text${C}` });
    // every setting step 52 reads is registered (a missing ROW fails it at run time; the seed script writes them)
    const refs = JSON.stringify(steps[52].config.input).match(/setting\.([a-z_]+)/g).map((s) => s.slice(8));
    for (const k of refs) expect([k, registry.isRegistered(k)]).toEqual([k, true]);
    expect(refs.filter((k) => k.startsWith('web_ack_')).sort()).toEqual([...builder.ACK_KEYS].sort());
  });
});
