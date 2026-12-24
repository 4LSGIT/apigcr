/**
 * tests/decisionsExecutionUrl.test.js — request_decision carries a link to the
 * paused workflow run (AUTO_UI S1b, 2026-11-30).
 *
 *   · [[execution_url]] resolves in every template (subject, html, sms) to the
 *     run's staff-shell link, or to '' when none can be minted.
 *   · The DEFAULT email adds one staff line only when a run URL is given
 *     (the caller passes it for recipient_kind 'user' alone — a client has no
 *     YisraCase login).
 *   · The paired task's description gains a "Run:" line for staff.
 *
 * The resolver and the default email are reached through the module's `__`
 * test seams (the registry skips those keys — db.js / court.js precedent); the
 * request_decision wiring is pinned on its source.
 *
 *   npx jest tests/decisionsExecutionUrl.test.js
 */
'use strict';

jest.mock('../lib/firmConfig', () => ({
  cfg: jest.fn((k) => (k === 'app_url' ? 'https://app.4lsg.com' : '')),
  publicUrl: jest.fn(() => 'https://4lsg.com'),
  REGISTRY: jest.requireActual('../lib/firmConfig').REGISTRY,
  rowState: jest.requireActual('../lib/firmConfig').rowState,   // lib/firmTime.js reads the zone through it
}));

const fs = require('fs');
const path = require('path');
const fns = require('../lib/internal_functions/decisions');
const { automationLink } = require('../lib/deepLinks');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'lib', 'internal_functions', 'decisions.js'), 'utf8');
const RUN = 'https://app.4lsg.com/?open=tabMore~moreAutomations~workflows~11299~execution';
const ctx = (extra = {}) => ({
  question: 'File the amended plan?', options: [{ label: 'Yes', value: 'yes' }, { label: 'No', value: 'no' }],
  token: 'tok123', expiresFmt: 'Dec 2, 2026 at 10:00 AM EST', ...extra,
});

describe('[[execution_url]]', () => {
  test('resolves to the run link in text and html templates, beside the other tokens', () => {
    const url = automationLink('workflow_execution', 11299);
    expect(url).toBe(RUN);
    const out = fns.__resolveDecisionTokens('Run: [[execution_url]] — decide at [[decision_url]] by [[expires_at]]', ctx({ executionUrl: url, html: false }));
    expect(out).toBe(`Run: ${RUN} — decide at https://4lsg.com/d/tok123 by Dec 2, 2026 at 10:00 AM EST`);
    const html = fns.__resolveDecisionTokens('<a href="[[execution_url]]">run</a> [[options_html]]', ctx({ executionUrl: url, html: true }));
    expect(html).toContain(`<a href="${RUN}">run</a>`);
    expect(html).toContain('https://4lsg.com/d/tok123/yes');
  });

  test('with no link to mint the token resolves to an empty string, never the literal', () => {
    expect(fns.__resolveDecisionTokens('[[execution_url]]|', ctx({ executionUrl: null }))).toBe('|');
    expect(fns.__resolveDecisionTokens('[[execution_url]]|', ctx({}))).toBe('|');
  });

  test('the registry description names the token for authors', () => {
    expect(fns.request_decision.__meta.description).toMatch(/\[\[execution_url\]\]/);
  });
});

describe('the default email', () => {
  test('adds the staff line only when a run URL is passed', () => {
    const withLink = fns.__defaultDecisionEmailHtml(ctx({ staffRunUrl: RUN }));
    expect(withLink).toContain(`<a href="${RUN}" style="color:#4f46e5">open the workflow run</a>`);
    expect(withLink).toContain('Staff:');
    const without = fns.__defaultDecisionEmailHtml(ctx({}));
    expect(without).not.toContain('open the workflow run');
    expect(without).not.toContain('?open=');
    // the rest of the email is unchanged by the flag
    expect(without.replace(/\s+/g, ' ')).toContain('This request expires Dec 2, 2026 at 10:00 AM EST.');
    expect(withLink).toContain('https://4lsg.com/d/tok123/yes');
  });

  test('the run URL is HTML-escaped on the way into the attribute', () => {
    const html = fns.__defaultDecisionEmailHtml(ctx({ staffRunUrl: 'https://app.4lsg.com/?open=a&b="x"' }));
    expect(html).toContain('href="https://app.4lsg.com/?open=a&amp;b=&quot;x&quot;"');
  });
});

describe('request_decision wiring (source pins)', () => {
  const fn = SRC.slice(SRC.indexOf('fns.request_decision = async'), SRC.indexOf('fns.request_decision.__meta'));

  test('mints the run link from the execution id, staff-only for the default email and the paired task', () => {
    expect(fn).toMatch(/const executionUrl = kind === 'contact'\s*\n\s*\? null\s*\n\s*: require\('\.\.\/deepLinks'\)\.automationLink\('workflow_execution', executionId\);/);
    expect(fn).toMatch(/const staffRunUrl = kind === 'user' \? executionUrl : null;/);
    // the token context carries it for every template…
    expect(fn).toMatch(/const tokenCtx\s*=\s*\{ question, options, token, expiresFmt, executionUrl \};/);
    // …the default email gets the STAFF url, not the raw one
    expect(fn).toMatch(/defaultDecisionEmailHtml\(\{ \.\.\.tokenCtx, staffRunUrl \}\)/);
    expect(fn).not.toMatch(/defaultDecisionEmailHtml\(tokenCtx\)/);
    // …and the paired task's description ends with the run line when there is one
    expect(fn).toMatch(/\+ \(staffRunUrl \? `\\nRun: \$\{staffRunUrl\}` : ''\)/);
  });

  test('the executionUrl is minted before the paired task is created (the task reads it)', () => {
    expect(fn.indexOf('const executionUrl =')).toBeLessThan(fn.indexOf('taskService.createTask'));
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// The privacy property, behaviourally: the REAL request_decision over stubbed
// collaborators (services at the module boundary, a db answering by SQL text).
// A staff recipient's default email and paired task carry the run link; a
// contact's email never does, even when the author's own template asks for
// [[execution_url]]; a raw recipient gets what the template asks for.
jest.mock('../services/taskService', () => ({
  createTask: jest.fn(async () => ({ task_id: 77 })),
  getFromEmail: jest.fn(async () => 'auto@4lsg.com'),
  getSmsFrom: jest.fn(async () => '+12485550100'),
}));
jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({})) }));
jest.mock('../services/optoutService', () => ({ assertNotOptedOut: jest.fn(async () => {}) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({})) }));

describe('request_decision — who receives the run link', () => {
  const taskService = require('../services/taskService');
  const emailService = require('../services/emailService');
  const phoneService = require('../services/phoneService');

  function makeDb() {
    return { query: jest.fn(async (sql) => {
      if (/FROM users WHERE user = \?/.test(sql)) return [[{ user: 6, user_name: 'Fred', email: 'fred@4lsg.com', phone: null }]];
      if (/FROM contacts WHERE contact_id = \?/.test(sql)) return [[{ contact_id: 9, contact_name: 'A Client', contact_email: 'client@example.test', contact_phone: null }]];
      if (/^\s*INSERT INTO decision_requests/.test(sql)) return [{ insertId: 501 }];
      if (/^\s*INSERT INTO scheduled_jobs/.test(sql)) return [{ insertId: 900 }];
      return [[{}]];
    }) };
  }
  const base = (extra) => ({
    _execution_id: 11299, _step_number: 4,
    question: 'File the amended plan?', options: [{ label: 'Yes', value: 'yes' }, { label: 'No', value: 'no' }],
    result_var: 'answer', timeout: '2h', timeout_value: 'none', ...extra,
  });
  beforeEach(() => { jest.clearAllMocks(); });

  test("a staff recipient ('user'): the default email and the paired task carry the run link", async () => {
    const res = await fns.request_decision(base({ recipient_kind: 'user', recipient_id: 6 }), makeDb());
    expect(res).toBeTruthy();
    const { html, to } = emailService.sendEmail.mock.calls[0][1];
    expect(to).toBe('fred@4lsg.com');
    expect(html).toContain(`<a href="${RUN}" style="color:#4f46e5">open the workflow run</a>`);
    expect(taskService.createTask.mock.calls[0][1].desc).toMatch(new RegExp(`\\nRun: ${RUN.replace(/[?.]/g, '\\$&')}$`));
  });

  test("a contact: no run link in the default email, and [[execution_url]] in the author's template resolves to nothing", async () => {
    await fns.request_decision(base({ recipient_kind: 'contact', recipient_id: 9 }), makeDb());
    let { html, to } = emailService.sendEmail.mock.calls[0][1];
    expect(to).toBe('client@example.test');
    expect(html).not.toContain('?open=');
    expect(html).not.toContain('open the workflow run');
    expect(taskService.createTask).not.toHaveBeenCalled();   // no paired task for a contact

    jest.clearAllMocks();
    await fns.request_decision(base({ recipient_kind: 'contact', recipient_id: 9,
      email_html: '<p>[[question]]</p><p>run:[[execution_url]]</p>[[options_html]]' }), makeDb());
    ({ html } = emailService.sendEmail.mock.calls[0][1]);
    expect(html).toContain('<p>run:</p>');
    expect(html).not.toContain('?open=');
    expect(html).toContain('https://4lsg.com/d/');   // the client's own decision links are intact
  });

  test("a raw recipient: the token resolves (the author's call), the default email adds no staff line", async () => {
    await fns.request_decision(base({ recipient_kind: 'raw', recipient_email: 'paralegal@4lsg.com',
      email_subject: 'Decide — [[execution_url]]' }), makeDb());
    const { subject, html } = emailService.sendEmail.mock.calls[0][1];
    expect(subject).toBe(`Decide — ${RUN}`);
    expect(html).not.toContain('open the workflow run');
    expect(phoneService.sendSms).not.toHaveBeenCalled();
  });
});
