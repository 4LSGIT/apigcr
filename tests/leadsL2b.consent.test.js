/**
 * Leads L2b — lib/bookingConsent.js, the one judge of a booking view's
 * text-message consent, and what it adds to the snapshot and the log line
 * (lib/bookingQuestions.js snapshot / logFields).
 *
 *   normalize   the two columns: mode off | notice | required, the wording
 *               TEXT of at most 600 characters, required with a mode
 *   forPage     the public config: mode and text, nothing else
 *   readTick    the POST's `sms_consent`: a BOOLEAN or refused
 *   evidence    what a booking keeps: the wording verbatim + how it was shown
 *   logLine     one line for the appointment's log entry, never the address
 *   textsOffLine the sentence for a booker whose number has texts turned off
 *
 * Pure: no database. The route: tests/leadsL2b.booking.test.js.
 *
 * Run:  npx jest tests/leadsL2b.consent.test.js
 */
'use strict';

const BC = require('../lib/bookingConsent');
const BQ = require('../lib/bookingQuestions');

const IMG = '<img src=x onerror=window.__pwned=1>';
const SCRIPT = '"><script>window.__pwned=2</script>';
const WORDING = 'By booking I agree to receive text messages about my appointment. Reply STOP to end.';

describe('normalize — the two columns', () => {
  test('off: null, undefined and \'\' are no mode; the wording is kept when given', () => {
    for (const mode of [null, undefined, '']) {
      expect([String(mode), BC.normalize(mode, null)]).toEqual([String(mode), { ok: true, mode: null, text: null }]);
      expect([String(mode), BC.normalize(mode, WORDING)]).toEqual([String(mode), { ok: true, mode: null, text: WORDING }]);
    }
    expect(BC.normalize(undefined, undefined)).toEqual({ ok: true, mode: null, text: null });
  });

  test('the two modes, each with its wording', () => {
    expect(BC.MODES).toEqual(['notice', 'required']);
    for (const mode of BC.MODES) expect(BC.normalize(mode, WORDING)).toEqual({ ok: true, mode, text: WORDING });
  });

  test.each([
    ['another word', 'optional'], ['another letter case', 'Required'], ['padded', ' notice'], ['a list', ['required']],
    ['a number', 1], ['true', true], ['an object', { mode: 'required' }],
  ])('a mode that is not one of them — %s — is refused with the reason', (_n, mode) => {
    expect(BC.normalize(mode, WORDING)).toEqual({ ok: false, reason: 'Text message consent: the mode must be off, notice or required.' });
  });

  test.each([['null', null], ['undefined', undefined], ['blank', ''], ['spaces and new lines', ' \n\t '], ['control characters only', '\u0000\u0007']])(
    'a mode with no wording — %s — is refused: the code supplies none', (_n, text) => {
      for (const mode of BC.MODES) {
        expect(BC.normalize(mode, text)).toEqual({ ok: false, reason: 'Text message consent: write the wording the page shows (your attorney approves it), or set the mode to off.' });
      }
    });

  test.each([['a list', [WORDING]], ['a number', 5], ['true', true], ['an object', { text: WORDING }]])(
    'wording that is not text — %s — is refused, with a mode or without', (_n, text) => {
      for (const mode of [null, 'notice', 'required']) {
        expect(BC.normalize(mode, text)).toEqual({ ok: false, reason: 'Text message consent: the wording must be text.' });
      }
    });

  test('600 characters pass, 601 are refused — never cut', () => {
    expect(BC.TEXT_MAX).toBe(600);
    const ok = BC.normalize('required', 'x'.repeat(600));
    expect([ok.ok, ok.text.length]).toEqual([true, 600]);
    expect(BC.normalize('required', 'x'.repeat(601))).toEqual({ ok: false, reason: 'Text message consent: the wording is longer than 600 characters.' });
    expect(BC.normalize(null, 'x'.repeat(601)).ok).toBe(false);
    // the limit is on what is stored: surrounding space does not count
    expect(BC.normalize('notice', '  ' + 'x'.repeat(600) + ' \n').text.length).toBe(600);
  });

  test('what is stored: trimmed, new lines unified and kept, other control characters out', () => {
    expect(BC.normalize('notice', '  line one\r\nline two\rline three\u0007\u0000 end\t. ').text).toBe('line one\nline two\nline three  end\t.');
  });

  test('markup is text here: it is stored as written, nothing is stripped or refused', () => {
    for (const text of [IMG, SCRIPT, 'a < b & c > d "quoted" \'single\'']) {
      expect(BC.normalize('required', text)).toEqual({ ok: true, mode: 'required', text });
    }
  });
});

describe('forPage — the public config', () => {
  test('no mode: null', () => {
    expect(BC.forPage(BC.normalize(null, WORDING))).toBeNull();
    expect(BC.forPage(null)).toBeNull();
    expect(BC.forPage(BC.normalize('bogus', WORDING))).toBeNull();          // a refused pair shows nothing
  });

  test('a mode: the mode and the wording — exactly those two keys', () => {
    for (const mode of BC.MODES) {
      const page = BC.forPage({ ...BC.normalize(mode, WORDING), secret: 'x', view_id: 7 });
      expect(page).toEqual({ mode, text: WORDING });
      expect(Object.keys(page)).toEqual(['mode', 'text']);
    }
  });
});

describe('readTick — the tick of a POST is a boolean or it is refused', () => {
  const NOT_BOOLEAN = [['the text "true"', 'true'], ['the text "on"', 'on'], ['1', 1], ['0', 0], ['a list holding true', [true]], ['an empty list', []],
    ['an object', { ticked: true }], ['an empty string', '']];

  test.each(NOT_BOOLEAN)('%s is invalid_consent in every mode', (_n, v) => {
    for (const mode of [null, 'notice', 'required']) expect([mode, BC.readTick(mode, v)]).toEqual([mode, { ok: false, code: 'invalid_consent' }]);
  });

  test('required: true is the tick; false, null and absent are consent_required', () => {
    expect(BC.readTick('required', true)).toEqual({ ok: true, ticked: true });
    for (const v of [false, null, undefined]) expect([String(v), BC.readTick('required', v)]).toEqual([String(v), { ok: false, code: 'consent_required' }]);
  });

  test('notice and off: there is no box — a boolean is ignored and nothing is ticked', () => {
    for (const mode of [null, 'notice']) {
      for (const v of [true, false, null, undefined]) expect([mode, String(v), BC.readTick(mode, v)]).toEqual([mode, String(v), { ok: true, ticked: null }]);
    }
  });
});

describe('evidence — what a booking keeps', () => {
  const AT = new Date('2026-12-28T15:04:05.678Z');
  const REQ = { viewId: 7, host: 'Book.Example.test', ip: '203.0.113.9', userAgent: 'Mozilla/5.0 (X11)', at: AT };

  test('no mode: null', () => {
    expect(BC.evidence(BC.normalize(null, WORDING), REQ)).toBeNull();
    expect(BC.evidence(null, REQ)).toBeNull();
  });

  test('required: the wording verbatim, ticked, the view, host, address, browser and ISO time', () => {
    const e = BC.evidence(BC.normalize('required', IMG + '\n' + SCRIPT), { ...REQ, ticked: true });
    expect(e).toEqual({ mode: 'required', text: IMG + '\n' + SCRIPT, ticked: true, view_id: 7, host: 'Book.Example.test', ip: '203.0.113.9', user_agent: 'Mozilla/5.0 (X11)', at: '2026-12-28T15:04:05.678Z' });
    expect(Object.keys(e)).toEqual(['mode', 'text', 'ticked', 'view_id', 'host', 'ip', 'user_agent', 'at']);
  });

  test('notice: the same without a tick — there was no box', () => {
    const e = BC.evidence(BC.normalize('notice', WORDING), { ...REQ, ticked: true });
    expect(Object.keys(e)).toEqual(['mode', 'text', 'view_id', 'host', 'ip', 'user_agent', 'at']);
    expect(e.mode).toBe('notice');
  });

  test('required and anything but a literal true: ticked is false, never truthy', () => {
    for (const ticked of [null, undefined, 1, 'true', [true]]) {
      expect([String(ticked), BC.evidence(BC.normalize('required', WORDING), { ...REQ, ticked }).ticked]).toEqual([String(ticked), false]);
    }
  });

  test('the browser string is capped at 300, the host at 255, the address at 64; control characters out; nothing said is null', () => {
    const e = BC.evidence(BC.normalize('notice', WORDING), { viewId: 7, host: 'h'.repeat(400), ip: '9'.repeat(100), userAgent: 'UA\u0000\n' + 'a'.repeat(400), at: AT });
    expect([e.user_agent.length, e.host.length, e.ip.length]).toEqual([300, 255, 64]);
    expect(e.user_agent.startsWith('UA a')).toBe(true);
    const none = BC.evidence(BC.normalize('notice', WORDING), { viewId: null, host: '', ip: undefined, userAgent: ['x'], at: AT });
    expect([none.view_id, none.host, none.ip, none.user_agent]).toEqual([null, null, null, null]);
  });

  test('no time given, or one that is not a date: now', () => {
    for (const at of [null, undefined, new Date('nope'), '2026-01-01']) {
      const e = BC.evidence(BC.normalize('notice', WORDING), { at });
      expect(Math.abs(Date.parse(e.at) - Date.now())).toBeLessThan(5000);
    }
  });
});

describe('the snapshot (lib/bookingQuestions.js) with consent', () => {
  const VIEW = { id: 7, slug: 'bk-consult' };
  const ASKED = [{ id: 'q_a', label: 'A?', type: 'yes_no', required: false }];
  const CONSENT = BC.evidence(BC.normalize('required', WORDING), { ticked: true, viewId: 7, host: 'h.test', ip: '203.0.113.9', userAgent: 'UA', at: new Date('2026-12-28T15:04:05.678Z') });

  test('no questions, no typed number, no consent mode: still null', () => {
    expect(BQ.snapshot(VIEW, null, {}, {})).toBeNull();
    expect(BQ.snapshot(VIEW, null, {}, { consent: null })).toBeNull();
    expect(BQ.snapshot(VIEW, [], {}, { typedPhone: null, consent: BC.evidence(BC.normalize(null, WORDING), {}) })).toBeNull();
  });

  test('a consent mode ALWAYS gives a snapshot, even when the view asks nothing', () => {
    expect(BQ.snapshot(VIEW, null, {}, { consent: CONSENT })).toEqual({ v: 1, view_id: 7, view_slug: 'bk-consult', questions: [], consent: CONSENT });
  });

  test('with questions and a typed number: consent is one more key, after them', () => {
    const snap = BQ.snapshot(VIEW, ASKED, { q_a: 'yes' }, { typedPhone: '3135550199', consent: CONSENT });
    expect(Object.keys(snap)).toEqual(['v', 'view_id', 'view_slug', 'questions', 'typed_phone', 'consent']);
    expect(snap.consent).toBe(CONSENT);
  });

  test('anything that is not an object is not consent', () => {
    for (const consent of ['required', true, 1, [CONSENT]]) expect([String(consent), BQ.snapshot(VIEW, null, {}, { consent })]).toEqual([String(consent), null]);
  });

  test('the log entry gains ONE line: how it was shown — not the wording, the address or the browser', () => {
    const ticked = BQ.logFields(BQ.snapshot(VIEW, ASKED, { q_a: 'no' }, { consent: CONSENT }));
    expect(Object.keys(ticked)).toEqual(['Intake 1: A?', 'Text consent']);
    expect(ticked['Text consent']).toBe('The visitor ticked the consent checkbox on the booking page; the wording shown is kept with the appointment');
    const notice = BQ.logFields(BQ.snapshot(VIEW, null, {}, { consent: BC.evidence(BC.normalize('notice', WORDING), { ip: '203.0.113.9', userAgent: 'UA', host: 'h.test' }) }));
    expect(notice).toEqual({ 'Text consent': 'The consent wording was shown on the booking page (a notice, no checkbox); it is kept with the appointment' });
    for (const line of [ticked['Text consent'], notice['Text consent']]) expect(line).not.toMatch(/203\.0\.113\.9|UA|h\.test|By booking/);
  });

  test('a required block that was not ticked says so; a block that is not one adds no line', () => {
    expect(BC.logLine({ consent: { mode: 'required', text: WORDING, ticked: false } })).toEqual({ 'Text consent': 'The consent checkbox on the booking page was NOT ticked' });
    for (const snap of [null, {}, { consent: null }, { consent: 'required' }, { consent: { mode: 'optional', text: WORDING } }, { consent: { mode: 'notice' } }, { consent: [{ mode: 'notice', text: WORDING }] }]) {
      expect([JSON.stringify(snap), BC.logLine(snap)]).toEqual([JSON.stringify(snap), {}]);
    }
    expect(BQ.logFields(BQ.snapshot(VIEW, ASKED, {}, {}))).toEqual({ 'Intake 1: A?': '(no answer)' });
  });

  test('the hook\'s answers are the questions alone: consent is not handed to the hook', () => {
    expect(BQ.hookAnswers(BQ.snapshot(VIEW, null, {}, { consent: CONSENT }))).toBeNull();
    expect(BQ.hookAnswers(BQ.snapshot(VIEW, ASKED, { q_a: 'yes' }, { consent: CONSENT }))).toEqual([{ id: 'q_a', label: 'A?', type: 'yes_no', answer: 'yes' }]);
  });
});

describe('textsOffLine — what a booker with texts turned off is told', () => {
  test('with the firm\'s line: the number, in words a person reads', () => {
    for (const from of ['2485550100', '+12485550100', '(248) 555-0100', 12485550100]) {
      expect([String(from), BC.textsOffLine(from)]).toEqual([String(from),
        'Text messages to the phone number for this appointment are turned off, so you will not get reminders by text. To turn appointment reminders by text back on, text START to (248) 555-0100.']);
    }
  });

  test('no line that is a ten-digit number: "our office number", and no number', () => {
    for (const from of [null, undefined, '', '555', 'not a number', '248555010012']) {
      const line = BC.textsOffLine(from);
      expect([String(from), line]).toEqual([String(from),
        'Text messages to the phone number for this appointment are turned off, so you will not get reminders by text. To turn appointment reminders by text back on, text START to our office number.']);
      expect(line).not.toMatch(/\d/);
    }
  });
});
