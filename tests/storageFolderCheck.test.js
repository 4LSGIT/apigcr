/**
 * storage-seam D4b — folder names are checked against what the storage
 * provider can hold when the `storage_folders` setting is saved.
 *
 * lib/storageFolderCheck.js is pure (rules in, sentence out); the registry
 * entry's `check` hands it the CONFIGURED provider's nameRules. Nothing is
 * mocked: the real registry, the real seam, Dropbox's real rules.
 *
 * Two things this suite exists to keep true:
 *   - the firm's own templates (tests/fixtures/storageSeamD3c.templates.before.json,
 *     the live row frozen at D3c) and the platform default SAVE — a rule that
 *     refused them would stop the firm saving any edit to its folder templates;
 *   - the check is LINEAR in the value. Any login that may edit firm settings
 *     sends it, 60,000 characters at most (routes/api.appSettings.js), and it
 *     runs inside the save's transaction: the first version stripped segment
 *     ends with the regex [. ]+$ and held the event loop 8 s on 60 KB of spaces.
 */
'use strict';

const reg = require('../lib/settingsRegistry');
const check = require('../lib/storageFolderCheck');
const sources = require('../services/documentSourceService');
const { STORAGE_DEFAULTS } = require('../lib/storageDefaults');
const LIVE_CASE = require('./fixtures/storageSeamD3c.templates.before.json');

const rules = sources.get('dropbox').nameRules;
const save = (tree) => reg.validate('storage_folders', JSON.stringify(tree));
const tree = (over = {}) => ({
  case: { active: { default: '/  Cases/ {{lfm_name}} - {{number}}', subfolders: [' Docket - {{contact_name}}'], ...over } },
  contact: null,
});
/** Rules that refuse by a predicate — another provider's verdicts. */
const refusing = (test, reason, extra = {}) => ({ canStore: (n) => (test(n) ? { ok: false, reason } : { ok: true }), ...extra });

describe('what must keep saving', () => {
  test('the firm\'s live templates, case-only, exactly as stored', () => {
    expect(Object.keys(LIVE_CASE).length).toBeGreaterThan(0);
    expect(save({ case: LIVE_CASE, contact: null })).toBe(true);
  });

  test('the platform default tree a new firm is provisioned with', () => {
    expect(save(STORAGE_DEFAULTS.storage_folders)).toBe(true);
  });

  test('leading spaces, a leading "/", a doubled "/", a placeholder-only segment and a segment ending in a placeholder', () => {
    expect(save(tree({ default: '/  Law Office//   Cases/{{contact_folder}}/ {{lfm_name}} - {{date}}' }))).toBe(true);
    expect(save(tree({ default: '/x/Active - {{case_type}}' }))).toBe(true);
  });

  test('a segment ENDING in a space or a period: the folder writers strip that end, and the stored value keeps it', () => {
    expect(save(tree({ default: '/Cases /{{lfm_name}} Inc.', subfolders: ['Z Closed ', ' Docs. .'] }))).toBe(true);
  });

  test('the characters Dropbox stores though Windows cannot show them — {{case_type_full}} itself writes "Bankruptcy: Ch 12"', () => {
    expect(save(tree({ default: '/Cases/Ch: 7 * {{lfm_name}}?', subfolders: ['"Drafts" | old'] }))).toBe(true);
  });

  test('a blank value (the row cleared back to the default) is not parsed', () => {
    expect(reg.validate('storage_folders', '')).toBe(true);
  });
});

describe('what is refused on Dropbox, with the name and where it is', () => {
  test('a segment that is ONLY periods and spaces: its level would vanish from the path', () => {
    expect(save(tree({ default: '/Cases/ . /{{lfm_name}}' })))
      .toBe('the folder name " . " (case, active, default) cannot be used on this storage: nothing is left of it once the trailing periods and spaces are removed');
    expect(save(tree({ subfolders: [' Docket', ' '] }))).toMatch(/" " \(case, active, subfolders\).*nothing is left/);
  });

  test('a name longer than Dropbox allows — counted after the end is stripped, and the message does not echo all of it', () => {
    const long = 'a'.repeat(256);
    const out = save(tree({ default: `/${long}/{{lfm_name}}` }));
    expect(out).toBe(`the folder name "${'a'.repeat(77)}..." (case, active, default) cannot be used on this storage: longer than 255 characters`);
    expect(save(tree({ default: `/${'a'.repeat(255)}/{{lfm_name}}` }))).toBe(true);
    expect(save(tree({ default: `/${'a'.repeat(255)}   /{{lfm_name}}` }))).toBe(true);
  });

  test('a per-type template is named by its key, a subfolder by "subfolders", a "/" inside a subfolder splits it', () => {
    const long = 'b'.repeat(256);
    expect(save(tree({ 'Bankruptcy:Chapter 7': `/Cases/${long}` }))).toMatch(/\(case, active, Bankruptcy:Chapter 7\).*longer than 255/);
    expect(save(tree({ subfolders: [' Docket', long] }))).toMatch(/\(case, active, subfolders\).*longer than 255/);
    expect(save(tree({ subfolders: [`Docket/${long}`] }))).toMatch(/"b{77}\.\.\." \(case, active, subfolders\)/);
    expect(save(tree({ subfolders: [`${'c'.repeat(200)}/${'c'.repeat(200)}`] }))).toBe(true);
  });

  test('the contact block is checked too, and every stage', () => {
    expect(save({ case: {}, contact: { default: '/Clients/ ./{{lfm_name}}', subfolders: [] } })).toMatch(/" \." \(contact, default\).*nothing is left/);
    expect(save({ case: {}, contact: { default: '/Clients/{{lfm_name}}', subfolders: ['..'] } })).toMatch(/"\.\." \(contact, subfolders\).*nothing is left/);
    expect(save({ case: { potential: { default: '/ok/{{lfm_name}}' }, active: { default: '/ . /{{lfm_name}}' } }, contact: null }))
      .toMatch(/" \. " \(case, active, default\)/);
  });
});

describe('the rules are the PROVIDER\'s, not a list kept here', () => {
  test('another provider\'s rules give another verdict on the same tree', () => {
    const noColon = refusing((n) => n.includes(':'), 'a colon');
    expect(check.problem(tree({ default: '/Cases /a:b' }), rules)).toBeNull();
    expect(check.problem(tree({ default: '/Cases /a:b' }), noColon))
      .toBe('the folder name "a:b" (case, active, default) cannot be used on this storage: a colon');
    const noLeadingSpace = refusing((n) => n.startsWith(' '), 'starts with a space');
    expect(check.problem(tree({ default: '/Cases/a' }), noLeadingSpace))
      .toBe('the folder name " Docket - {{contact_name}}" (case, active, subfolders) cannot be used on this storage: starts with a space');
    expect(check.problem(tree({ default: '/Cases/a', subfolders: [] }), noLeadingSpace)).toBeNull();
  });

  test('a provider that does not strip segment ends has its own verdict on them; one that does is asked about the stripped name', () => {
    const endRule = (n) => /[. ]$/.test(n);
    expect(check.problem(tree({ default: '/Cases /{{lfm_name}}' }), refusing(endRule, 'ends with a period or a space')))
      .toBe('the folder name "Cases " (case, active, default) cannot be used on this storage: ends with a period or a space');
    expect(check.problem(tree({ default: '/Cases /{{lfm_name}}' }), refusing(endRule, 'ends with a period or a space', { trimEnd: rules.trimEnd }))).toBeNull();
  });

  test('the registry asks the CONFIGURED provider — not Dropbox by name', () => {
    sources.register('d4b-strict', { nameRules: refusing(() => true, 'nothing is allowed') });
    expect(save(tree())).toBe(true);
    expect(sources._setConfigured('d4b-strict')).toBe(true);
    try {
      expect(save(tree())).toBe('the folder name "  Cases" (case, active, default) cannot be used on this storage: nothing is allowed');
    } finally {
      sources._setConfigured('dropbox');
    }
    expect(save(tree())).toBe(true);
  });

  test('a placeholder is read as ONE ordinary character: never dropped, never judged by its braces, and alone it is not judged at all', () => {
    // dropped, "{{lfm_name}}. {{number}}" would read ". " and vanish; as "x. x" it is a name
    expect(save(tree({ default: '/Cases/{{lfm_name}}. {{number}}' }))).toBe(true);
    expect(check.problem(tree(), refusing((n) => /[{}]/.test(n), 'a brace'))).toBeNull();
    const noSingles = refusing((n) => n.length === 1, 'one character');
    expect(check.problem(tree({ default: '/Cases/{{contact_folder}}/{{a}}{{b}}/ok' }), noSingles)).toBeNull();
    expect(check.problem(tree({ default: '/Cases/{{a}}b' }), noSingles)).toBeNull();
    expect(check.problem(tree({ default: '/Cases/b' }), noSingles)).toMatch(/"b" \(case, active, default\).*one character/);
  });

  test('rules without canStore are a thrown error, never a pass', () => {
    expect(() => check.problem(tree(), {})).toThrow(/canStore is required/);
    expect(() => check.problem(tree(), { validateName: () => ({ ok: true }) })).toThrow(/canStore is required/);
    expect(() => check.problem(tree(), null)).toThrow(/canStore is required/);
  });

  test('shape is not this check\'s business: non-objects and non-strings are skipped', () => {
    const none = refusing(() => true, 'nothing');
    expect(check.problem(null, none)).toBeNull();
    expect(check.problem([], none)).toBeNull();
    expect(check.problem({ case: { active: { default: 7, subfolders: 'xy' } }, contact: ['ab'] }, none)).toBeNull();
    expect(check.problem({ case: { active: 'ab', closed: ['ab'] }, contact: 'ab', other: { default: '/ab' } }, none)).toBeNull();
    expect(check.segmentProblem('', none)).toBeNull();
    expect(check.segmentProblem('{{a}}{{b}}', none)).toBeNull();
  });
});

describe('Dropbox\'s own two rules (services/documentSourceService.js)', () => {
  test('canStore: empty and over-long are refused; the writers\' file-name convention is NOT applied', () => {
    expect(rules.canStore('a:b*c?"d|e')).toEqual({ ok: true });
    expect(rules.canStore('')).toEqual({ ok: false, reason: 'empty' });
    expect(rules.canStore(7)).toEqual({ ok: false, reason: 'empty' });
    expect(rules.canStore('x'.repeat(255))).toEqual({ ok: true });
    expect(rules.canStore('x'.repeat(256))).toEqual({ ok: false, reason: 'longer than 255 characters' });
    expect(rules.validateName('a:b')).toEqual({ ok: false, reason: 'illegal character' });   // unchanged: the e-sign / upload convention
  });

  test('trimEnd is caseService._trimPathSegments for one segment: trailing periods and spaces, nothing else', () => {
    for (const s of ['Cases ', 'Inc.', ' Docs. .', '  Active Cases', ' . ', '', 'a.b c', 'tab\t ', 'x .y. ']) {
      expect(rules.trimEnd(s)).toBe(s.replace(/[. ]+$/, ''));
    }
  });
});

describe('linear in the value', () => {
  // Each of these took SECONDS with a regex end-strip (quadratic: the engine
  // retries from every start position inside a long run that is not at the end).
  const worst = [
    ['spaces before a letter', `/${' '.repeat(59900)}x`],
    ['periods and spaces before a letter', `/${'. '.repeat(29900)}x`],
    ['a run of spaces in every one of many segments', Array.from({ length: 100 }, () => `${' '.repeat(590)}x`).join('/')],
    ['unclosed placeholders', `/${'{{a'.repeat(19000)}`],
  ];
  test.each(worst)('60 KB of %s is judged in well under a second', (_name, value) => {
    const body = JSON.stringify(tree({ default: value }));
    expect(body.length).toBeLessThanOrEqual(60000 + 200);
    const t0 = process.hrtime.bigint();
    const out = reg.validate('storage_folders', body);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    expect(typeof out === 'string' || out === true).toBe(true);
    expect(ms).toBeLessThan(500);   // measured ~1 ms; the quadratic strip took 6,800–8,000 ms
  });
});
