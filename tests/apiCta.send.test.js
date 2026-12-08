// tests/apiCta.send.test.js
//
/**
 * POST /api/cta/:id/send — send an ACTIVE CTA link by email or SMS (send
 * slice, 2026-10-08). routes/api.cta.js + lib/ctaLinks.composeSend.
 *
 * WHAT IS LOCKED
 *   - Auth: the same superuserOnlyFor('cta') chain as every /api/cta route.
 *   - Active only: used / disabled / cancelled / expired / exhausted → 409
 *     not_active, and NOTHING is sent, logged or audited.
 *   - Email: default subject + default email with the REAL token's URLs and a
 *     plain-text part; a send-time email_template / subject resolves the same
 *     [[...]] tokens as a mint, and an unknown [[respond_url:X]] is a 400
 *     before anything is sent. The template is never stored.
 *   - SMS: prompt + "Respond: <landing>" (request_decision's default SMS);
 *     subject / email_template are refused for SMS.
 *   - from defaults: email_automations (taskService.getFromEmail); SMS
 *     sms_staff_from → sms_default_from (taskService.getSmsFrom); neither
 *     set and no from → 400.
 *   - Log: against the link when set — an 'email' row for email, a 'note'
 *     row (never an 'sms' row: the provider webhook writes that) for SMS;
 *     no link → no row.
 *   - Audit: every real attempt (ok, or error with the transport message);
 *     never the token or a password. dry_run sends/logs/audits nothing.
 *   - A password-protected link's password never appears in anything sent.
 *   - Opt-out WARNS (ruling 2026-10-27, optoutService.optoutGate — the staff
 *     rule of the Comms routes): a real SMS send to an opted-out number → 409
 *     opted_out, nothing sent or logged, the refusal audited;
 *     acknowledge_optout:true (a boolean; anything else is a 400) sends and
 *     audits the overridden contact ids. An email opt-out is marketing-only
 *     (YisraMail D18) and never gates this operational send. An ended row, a
 *     consenting row, and dry_run are not gated.
 *
 * HARNESS: the REAL superuserOnlyFor chain + REAL ctaService over
 * tests/helpers/ctaWorld.js (as tests/apiCta.routes.test.js). Mocked: the
 * alert sink and the two transports (emailService.sendEmail,
 * phoneService.sendSms) — external side effects, not the code under test.
 */
'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-cta-send';
process.env.INTERNAL_API_KEY = process.env.INTERNAL_API_KEY || 'test-internal-key-cta-send';

jest.mock('../lib/alerting', () => ({ alert: jest.fn(async () => {}) }));
jest.mock('../services/emailService', () => ({
  ...jest.requireActual('../services/emailService'),
  sendEmail: jest.fn(async () => ({ messageId: 'm-1' })),
}));
jest.mock('../services/phoneService', () => ({
  ...jest.requireActual('../services/phoneService'),
  sendSms: jest.fn(async () => ({ id: 's-1' })),
}));

const express = require('express');
const jwt = require('jsonwebtoken');
const firmConfig = require('../lib/firmConfig');
const { seedPublicHosts, resetPublicHosts } = require('./helpers/publicHostsSeed');
const emailService = require('../services/emailService');
const phoneService = require('../services/phoneService');
const { mintElevationToken, _resetRateLimits } = require('../lib/auth.superuser');
const { makeCtaWorld, decodeAudit, decodeLog } = require('./helpers/ctaWorld');

const SECRET = process.env.JWT_SECRET;
const SU_ID = 6;

let db;
let W;
let server;
let base;

beforeAll((done) => {
  seedPublicHosts('4lsg.com');
  firmConfig._test({ resetCache: true });
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.db = db; next(); });
  app.use(require('../routes/api.cta'));
  server = app.listen(0, '127.0.0.1', () => {
    base = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});
afterAll((done) => {
  resetPublicHosts();
  firmConfig._test({ resetCache: true });
  if (server.closeAllConnections) server.closeAllConnections();
  server.close(done);
});

beforeEach(() => {
  db = makeCtaWorld();
  W = db.W;
  W.contacts.set(1001, { contact_id: 1001, contact_name: 'Pat Doe', contact_email: 'pat@example.com' });
  W.settings.set('email_automations', 'automations@example.com');
  W.settings.set('sms_staff_from', '5555550100');
  _resetRateLimits();
  emailService.sendEmail.mockReset().mockImplementation(async () => ({ messageId: 'm-1' }));
  phoneService.sendSms.mockReset().mockImplementation(async () => ({ id: 's-1' }));
});

const staffToken = (over = {}) => jwt.sign(
  { sub: SU_ID, username: 'fred', user_type: 'staff', user_auth: 'authorized', aud: 'staff', roles: ['su'], ...over },
  SECRET, { expiresIn: '1h' }
);
function call(p, { method = 'GET', bearer, elev, body } = {}) {
  return fetch(base + p, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(elev ? { 'x-su-elevation': elev } : {}),
    },
    ...(method === 'GET' ? {} : { body: JSON.stringify(body || {}) }),
  });
}
const su = (p, opts = {}) => call(p, { bearer: staffToken(), elev: mintElevationToken(SU_ID), ...opts });
const send = (id, body) => su(`/api/cta/${id}/send`, { method: 'POST', body });

const LOOKUP = { fn: 'lookup_contact', params: { contact_id: '1001' } };
const mintBody = (over = {}) => ({
  name: 'Suspect lead 42',
  prompt: 'Is this lead   spam?\nFrom the contact form.',
  options: [
    { value: 'spam', label: 'Mark as spam', plan: [LOOKUP] },
    { value: 'keep', label: 'Keep', plan: [LOOKUP] },
  ],
  link_type: 'contact',
  link_id: '1001',
  ...over,
});
async function mint(over) {
  const r = await su('/api/cta', { method: 'POST', body: mintBody(over) });
  expect(r.status).toBe(201);
  return r.json();
}
const sendAudits = () => W.audits.map(decodeAudit).filter((a) => a.tool === 'cta' && a.details && a.details.action === 'send');
const logs = () => W.logs.map(decodeLog);

// ═════════════════════════════════════════════════════════════════════════════

describe('auth', () => {
  test('same SU chain: no elevation → 401 elevation_required; non-SU → 403; nothing sent', async () => {
    const m = await mint();
    const noElev = await call(`/api/cta/${m.id}/send`, { method: 'POST', bearer: staffToken(), body: { channel: 'email', to: 'a@example.com' } });
    expect(noElev.status).toBe(401);
    expect((await noElev.json()).code).toBe('elevation_required');
    const nonSu = await call(`/api/cta/${m.id}/send`, { method: 'POST', bearer: staffToken({ sub: 22, user_auth: 'authorized', roles: [] }), body: { channel: 'email', to: 'a@example.com' } });
    expect(nonSu.status).toBe(403);
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });
});

describe('email', () => {
  test('default: subject + email with the real URLs + a text part; from = email_automations; logged on the link; audited', async () => {
    const m = await mint();
    const r = await send(m.id, { channel: 'email', to: 'ss@example.com' });
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j).toEqual({
      sent: true, channel: 'email', cta_id: m.id, to: 'ss@example.com', from: 'automations@example.com',
      template: 'default', subject: 'Action requested: Is this lead spam? From the contact form.', log_id: expect.any(Number),
    });

    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    const [, mail] = emailService.sendEmail.mock.calls[0];
    expect(mail.from).toBe('automations@example.com');
    expect(mail.to).toBe('ss@example.com');
    expect(mail.subject).toBe(j.subject);
    expect(mail.html).toContain(`href="https://4lsg.com/c/${m.token}/spam"`);
    expect(mail.html).toContain('YisraCase — Action Requested');
    expect(mail.text).toContain(`Mark as spam: https://4lsg.com/c/${m.token}/spam`);
    expect(mail.text).toContain(`All options: https://4lsg.com/c/${m.token}`);

    const [log] = logs();
    expect(log).toMatchObject({ type: 'email', link_type: 'contact', link_id: '1001', by: SU_ID });
    expect(log.data).toMatchObject({ from: 'automations@example.com', to: 'ss@example.com', subject: j.subject, cta_id: m.id, template: 'default' });
    expect(log.data.body).toContain(`Keep: https://4lsg.com/c/${m.token}/keep`);

    const [a] = sendAudits();
    expect(a).toMatchObject({ status: 'ok', method: 'POST', route: `/api/cta/${m.id}/send` });
    expect(a.details).toEqual({
      action: 'send', cta_id: m.id, name: 'Suspect lead 42', channel: 'email', to: 'ss@example.com',
      from: 'automations@example.com', template: 'default', subject: j.subject, log_id: j.log_id,
    });
    expect(JSON.stringify(W.audits)).not.toContain(m.token);
  });

  test('send-time template + subject resolve the [[...]] tokens; template kind "custom"; no text part forced; never stored', async () => {
    const m = await mint();
    const r = await send(m.id, {
      channel: 'email', to: 'ss@example.com', from: 'office@example.com',
      subject: 'Please decide by [[expires_at]]',
      email_template: '<p>Hi — <a href="[[respond_url:spam]]">spam</a> or [[options_html]]</p>',
    });
    expect(r.status).toBe(200);
    const [, mail] = emailService.sendEmail.mock.calls[0];
    expect(mail.from).toBe('office@example.com');
    expect(mail.subject).toMatch(/^Please decide by \w{3} \d{1,2}, \d{4} at /);
    expect(mail.html).toContain(`<a href="https://4lsg.com/c/${m.token}/spam">spam</a>`);
    expect(mail.html).toContain(`href="https://4lsg.com/c/${m.token}/keep"`);
    expect(mail).not.toHaveProperty('text');
    expect(sendAudits()[0].details.template).toBe('custom');
    expect(logs()[0].data.template).toBe('custom');
    // never stored: the row carries no trace of the template
    expect(JSON.stringify(W.link(m.id))).not.toContain('Please decide');
  });

  test('an unknown [[respond_url:X]] in the template is a 400 BEFORE anything is sent, logged or audited', async () => {
    const m = await mint();
    const r = await send(m.id, { channel: 'email', to: 'ss@example.com', email_template: '<a href="[[respond_url:nope]]">x</a>' });
    expect(r.status).toBe(400);
    const j = await r.json();
    expect(j.code).toBe('invalid');
    expect(j.message).toContain('unknown option value "nope"');
    expect(emailService.sendEmail).not.toHaveBeenCalled();
    expect(logs()).toEqual([]);
    expect(sendAudits()).toEqual([]);
  });

  test('an unknown [[respond_url:X]] in the SUBJECT is the same 400', async () => {
    const m = await mint();
    const r = await send(m.id, { channel: 'email', to: 'ss@example.com', subject: 'Go: [[respond_url:nope]]' });
    expect(r.status).toBe(400);
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  test('a transport failure is a 502 send_failed, audited as error with the message, and not logged', async () => {
    emailService.sendEmail.mockImplementation(async () => { throw new Error('No credentials found for sender: x@example.com'); });
    const m = await mint();
    const r = await send(m.id, { channel: 'email', to: 'ss@example.com', from: 'x@example.com' });
    expect(r.status).toBe(502);
    const j = await r.json();
    expect(j).toMatchObject({ code: 'send_failed', message: 'cta: email send failed — No credentials found for sender: x@example.com' });
    expect(logs()).toEqual([]);
    const all = W.audits.map(decodeAudit).filter((a) => a.details && a.details.action === 'send');
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ status: 'error', error_message: 'No credentials found for sender: x@example.com' });
  });
});

describe('sms', () => {
  test('prompt + "Respond: <landing>" from sms_staff_from; logged as a NOTE (never an sms row); audited', async () => {
    const m = await mint();
    const r = await send(m.id, { channel: 'sms', to: '(313) 555-0199' });
    expect(r.status).toBe(200);
    expect(phoneService.sendSms).toHaveBeenCalledTimes(1);
    const [, from, to, text] = phoneService.sendSms.mock.calls[0];
    expect(from).toBe('5555550100');
    expect(to).toBe('(313) 555-0199');
    expect(text).toBe(`Is this lead spam? From the contact form.\nRespond: https://4lsg.com/c/${m.token}`);
    const [log] = logs();
    expect(log.type).toBe('note');
    expect(log).toMatchObject({ link_type: 'contact', link_id: '1001', by: SU_ID });
    expect(log.message).toContain('link sent by SMS to (313) 555-0199 from 5555550100');
    expect(logs().some((l) => l.type === 'sms')).toBe(false);
    expect(sendAudits()[0].details).toMatchObject({ channel: 'sms', template: 'default', to: '(313) 555-0199', from: '5555550100' });
  });

  test('from falls back to sms_default_from; neither set and no from → 400, nothing sent', async () => {
    const m = await mint();
    W.settings.delete('sms_staff_from');
    W.settings.set('sms_default_from', '5555550111');
    expect((await send(m.id, { channel: 'sms', to: '3135550199' })).status).toBe(200);
    expect(phoneService.sendSms.mock.calls[0][1]).toBe('5555550111');
    W.settings.delete('sms_default_from');
    const r = await send(m.id, { channel: 'sms', to: '3135550199' });
    expect(r.status).toBe(400);
    expect((await r.json()).message).toContain('no sending line');
    expect(phoneService.sendSms).toHaveBeenCalledTimes(1);
  });

  test('subject / email_template are refused for SMS; sms_text is refused for email', async () => {
    const m = await mint();
    for (const extra of [{ subject: 'x' }, { email_template: '<p>x</p>' }]) {
      const r = await send(m.id, { channel: 'sms', to: '3135550199', ...extra });
      expect(r.status).toBe(400);
    }
    const e = await send(m.id, { channel: 'email', to: 'ss@example.com', sms_text: 'Go: [[cta_url]]' });
    expect(e.status).toBe(400);
    expect((await e.json()).message).toContain("sms_text applies to channel 'sms' only");
    expect(phoneService.sendSms).not.toHaveBeenCalled();
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  describe('sms_text (r2: editable SMS)', () => {
    test('tokens resolve; sent verbatim (trimmed, CRLF → LF); template "custom" in the response, log note and audit; never stored', async () => {
      const m = await mint();
      const r = await send(m.id, {
        channel: 'sms', to: '3135550199',
        sms_text: '  Hi Stuart — spam? [[respond_url:spam]]\r\nKeep: [[respond_url:keep]]\r\nBy [[expires_at]] ',
      });
      expect(r.status).toBe(200);
      expect((await r.json()).template).toBe('custom');
      const text = phoneService.sendSms.mock.calls[0][3];
      expect(text).toMatch(new RegExp(`^Hi Stuart — spam\\? https://4lsg\\.com/c/${m.token}/spam\\nKeep: https://4lsg\\.com/c/${m.token}/keep\\nBy \\w{3} \\d{1,2}, \\d{4} at .+[AP]M E[DS]T$`));
      expect(sendAudits()[0].details).toMatchObject({ channel: 'sms', template: 'custom' });
      expect(logs()[0].data).toMatchObject({ channel: 'sms', template: 'custom' });
      expect(JSON.stringify(W.link(m.id))).not.toContain('Hi Stuart');
    });

    test('a typed landing URL counts as the link; blank sms_text = the default text', async () => {
      const m = await mint();
      expect((await send(m.id, { channel: 'sms', to: '3135550199', sms_text: `Please look: https://4lsg.com/c/${m.token}` })).status).toBe(200);
      expect(phoneService.sendSms.mock.calls[0][3]).toBe(`Please look: https://4lsg.com/c/${m.token}`);
      const j = await (await send(m.id, { channel: 'sms', to: '3135550199', sms_text: '   ' })).json();
      expect(j.template).toBe('default');
      expect(phoneService.sendSms.mock.calls[1][3]).toBe(`Is this lead spam? From the contact form.\nRespond: https://4lsg.com/c/${m.token}`);
    });

    test('400 before anything is sent, logged or audited: no link, unknown [[respond_url:X]], over 1000 chars resolved, not a string', async () => {
      const m = await mint();
      const cases = [
        [{ sms_text: 'Please call the office about the lead.' }, 'the SMS must carry the link'],
        [{ sms_text: 'Go: [[respond_url:nope]]' }, 'unknown option value "nope"'],
        // 960 typed chars + a 41-char resolved URL: under 1000 typed, over 1000 sent
        [{ sms_text: `${'x'.repeat(960)} [[cta_url]]` }, 'characters with the link filled in — the limit is 1000'],
        [{ sms_text: 42 }, 'sms_text must be a string'],
      ];
      for (const [extra, msg] of cases) {
        const r = await send(m.id, { channel: 'sms', to: '3135550199', ...extra });
        expect([extra, r.status]).toEqual([extra, 400]);
        expect((await r.json()).message).toContain(msg);
      }
      // dry_run gets the same refusal
      expect((await send(m.id, { channel: 'sms', dry_run: true, sms_text: 'no link here' })).status).toBe(400);
      expect(phoneService.sendSms).not.toHaveBeenCalled();
      expect(logs()).toEqual([]);
      expect(sendAudits()).toEqual([]);
    });

    test('exactly 1000 resolved characters is allowed', async () => {
      const m = await mint();
      const url = `https://4lsg.com/c/${m.token}`;
      const pad = 1000 - url.length - 1;
      const r = await send(m.id, { channel: 'sms', to: '3135550199', sms_text: `${'y'.repeat(pad)} [[cta_url]]` });
      expect(r.status).toBe(200);
      expect(phoneService.sendSms.mock.calls[0][3]).toHaveLength(1000);
    });

    test('dry_run returns the resolved custom text', async () => {
      const m = await mint();
      const j = await (await send(m.id, { channel: 'sms', dry_run: true, sms_text: 'Spam? [[respond_url:spam]]' })).json();
      expect(j).toMatchObject({ dry_run: true, channel: 'sms', template: 'custom', text: `Spam? https://4lsg.com/c/${m.token}/spam` });
      expect(phoneService.sendSms).not.toHaveBeenCalled();
    });
  });
});

describe('active links only', () => {
  const states = {
    used: (id) => { W.link(id).status = 'used'; W.link(id).uses_count = 1; },
    disabled: (id) => { W.link(id).status = 'disabled'; },
    cancelled: (id) => { W.link(id).status = 'cancelled'; },
    expired: (id) => { W.link(id).expires_at = new Date(Date.now() - 60e3); },
  };
  for (const [state, apply] of Object.entries(states)) {
    test(`${state} → 409 not_active; nothing sent, logged or audited (email and SMS)`, async () => {
      const m = await mint();
      apply(m.id);
      for (const body of [{ channel: 'email', to: 'ss@example.com' }, { channel: 'sms', to: '3135550199' }, { channel: 'email', dry_run: true }]) {
        const r = await send(m.id, body);
        expect([state, r.status]).toEqual([state, 409]);
        const j = await r.json();
        expect(j).toMatchObject({ code: 'not_active', message: `cta: only an active link can be sent — CTA ${m.id} is ${state}` });
      }
      expect(emailService.sendEmail).not.toHaveBeenCalled();
      expect(phoneService.sendSms).not.toHaveBeenCalled();
      expect(logs()).toEqual([]);
      expect(sendAudits()).toEqual([]);
    });
  }

  test('exhausted (repeatable at max_uses) → 409 not_active', async () => {
    const m = await mint({ mode: 'repeatable', max_uses: 2 });
    W.link(m.id).uses_count = 2;
    const r = await send(m.id, { channel: 'email', to: 'ss@example.com' });
    expect(r.status).toBe(409);
    expect((await r.json()).message).toContain('is exhausted');
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  test('missing CTA → 404', async () => {
    expect((await send(999, { channel: 'email', to: 'ss@example.com' })).status).toBe(404);
  });
});

describe('password, dry run, validation, unlinked', () => {
  test('a protected link: the generated password appears in nothing that is sent, logged or audited', async () => {
    const m = await mint({ protection: 'password' });
    expect(m.password).toMatch(/^[0-9A-Za-z]{22}$/);
    await send(m.id, { channel: 'email', to: 'ss@example.com' });
    await send(m.id, { channel: 'sms', to: '3135550199' });
    const sent = JSON.stringify([emailService.sendEmail.mock.calls, phoneService.sendSms.mock.calls.map((c) => c.slice(1)), W.logs, W.audits]);
    expect(sent).not.toContain(m.password);
    expect(emailService.sendEmail.mock.calls[0][1].html).toContain("You'll need the password you were given");
  });

  test('dry_run: the composed message and resolved from; to optional; nothing sent, logged or audited', async () => {
    const m = await mint();
    const r = await send(m.id, { channel: 'email', dry_run: true });
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j).toMatchObject({ dry_run: true, channel: 'email', cta_id: m.id, from: 'automations@example.com', to: null, template: 'default' });
    expect(j.html).toContain(`https://4lsg.com/c/${m.token}/keep`);
    expect(j.subject).toBe('Action requested: Is this lead spam? From the contact form.');
    const s = await (await send(m.id, { channel: 'sms', dry_run: true })).json();
    expect(s.text).toBe(`Is this lead spam? From the contact form.\nRespond: https://4lsg.com/c/${m.token}`);
    expect(emailService.sendEmail).not.toHaveBeenCalled();
    expect(phoneService.sendSms).not.toHaveBeenCalled();
    expect(logs()).toEqual([]);
    expect(sendAudits()).toEqual([]);
  });

  test('validation 400s: unknown field, channel, dry_run type, missing / malformed to', async () => {
    const m = await mint();
    const bad = [
      { channel: 'email', to: 'a@example.com', cc: 'x' },
      { channel: 'fax', to: 'a@example.com' },
      { channel: 'email', to: 'a@example.com', dry_run: 'true' },
      { channel: 'email' },
      { channel: 'email', to: 'not-an-email' },
      { channel: 'sms', to: '555-0199' },
    ];
    for (const body of bad) {
      const r = await send(m.id, body);
      expect([body, r.status]).toEqual([body, 400]);
    }
    expect(emailService.sendEmail).not.toHaveBeenCalled();
    expect(phoneService.sendSms).not.toHaveBeenCalled();
  });

  test('a link with no link_type/link_id: sent and audited, no log row, log_id null', async () => {
    const m = await mint({ link_type: undefined, link_id: undefined });
    const j = await (await send(m.id, { channel: 'email', to: 'ss@example.com' })).json();
    expect(j.sent).toBe(true);
    expect(j.log_id).toBeNull();
    expect(logs()).toEqual([]);
    expect(sendAudits()).toHaveLength(1);
  });
});

describe('opt-out (ruling 2026-10-27 for SMS; D18 for email): staff are warned, not refused', () => {
  beforeEach(() => {
    W.contacts.set(900, { contact_id: 900, contact_name: 'Pat One' });
    W.contacts.set(901, { contact_id: 901, contact_name: 'Sam Two' });
    W.contactEmails = [
      { id: 1, contact_id: 900, email: 'Pat@Example.com', end_date: null, email_optout: 1 },
      { id: 2, contact_id: 901, email: 'sam@example.com', end_date: null, email_optout: 0 },
      { id: 3, contact_id: 901, email: 'old@example.com', end_date: '2026-01-01', email_optout: 1 },
    ];
    W.contactPhones = [
      { id: 1, contact_id: 900, phone: '3135550199', end_date: null, sms_optout: 1 },
      { id: 2, contact_id: 901, phone: '3135550111', end_date: null, sms_optout: 0 },
    ];
  });

  test('email (D18): a marketing opt-out never gates this operational send — sent, logged, audited ok, nothing acknowledged', async () => {
    const m = await mint();
    const r = await send(m.id, { channel: 'email', to: 'pat@example.com' });
    expect(r.status).toBe(200);
    expect((await r.json()).sent).toBe(true);
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    expect(logs()).toHaveLength(1);
    const [a] = sendAudits();
    expect(sendAudits()).toHaveLength(1);
    expect(a.status).toBe('ok');
    expect(a.details).not.toHaveProperty('acknowledged_optout');
    expect(a.details).not.toHaveProperty('opted_out');
  });

  test('sms: 409 opted_out with the server\'s words; nothing sent or logged; the refusal audited', async () => {
    const m = await mint();
    const r = await send(m.id, { channel: 'sms', to: '3135550199' });
    expect(r.status).toBe(409);
    const j = await r.json();
    expect(j).toMatchObject({ code: 'opted_out', acknowledge_with: 'acknowledge_optout' });
    expect(j.message).toMatch(/^Pat One \(313\) 555-0199 \(contact #900\) has opted out of texts\. Send anyway only if/);
    expect(j.opted_out).toEqual([{ channel: 'sms', destination: '3135550199', contact_id: 900, contact_name: 'Pat One', row_id: 1 }]);
    expect(phoneService.sendSms).not.toHaveBeenCalled();
    expect(logs()).toEqual([]);
    const [a] = sendAudits();
    expect(sendAudits()).toHaveLength(1);
    expect(a).toMatchObject({ status: 'error', error_message: 'refused_opted_out' });
    expect(a.details).toMatchObject({ channel: 'sms', opted_out: [900], opted_out_destinations: ['3135550199'] });
  });

  test('sms: the 10-digit number is what is looked up (a formatted `to` matches); 409, nothing sent', async () => {
    const m = await mint();
    for (const to of ['(313) 555-0199', '+1 313 555 0199']) {
      const r = await send(m.id, { channel: 'sms', to });
      expect([to, r.status, (await r.json()).code]).toEqual([to, 409, 'opted_out']);
    }
    expect(phoneService.sendSms).not.toHaveBeenCalled();
  });

  test('acknowledge_optout:true sends, logs and audits the overridden contact ids; only a boolean is accepted', async () => {
    const m = await mint();
    for (const ack of ['true', 1]) {
      for (const channel of ['email', 'sms']) {
        const r = await send(m.id, { channel, to: channel === 'sms' ? '3135550199' : 'pat@example.com', acknowledge_optout: ack });
        expect([channel, ack, r.status]).toEqual([channel, ack, 400]);
      }
    }
    expect((await send(m.id, { channel: 'sms', to: '3135550199', acknowledge_optout: false })).status).toBe(409);
    expect(phoneService.sendSms).not.toHaveBeenCalled();
    const r = await send(m.id, { channel: 'sms', to: '3135550199', acknowledge_optout: true });
    expect(r.status).toBe(200);
    expect((await r.json()).sent).toBe(true);
    expect(phoneService.sendSms).toHaveBeenCalledTimes(1);
    expect(logs()).toHaveLength(1);
    const ok = sendAudits().filter((a) => a.status === 'ok');
    expect(ok).toHaveLength(1);
    expect(ok[0].details.acknowledged_optout).toEqual([900]);
    // fix round minor 6: the destination too — a destination with no active row has no contact id
    expect(ok[0].details.acknowledged_optout_destinations).toEqual(['3135550199']);
  });

  test('not gated: a consenting row, an ENDED opted-out row, an unknown address, and dry_run', async () => {
    const m = await mint();
    for (const body of [
      { channel: 'email', to: 'sam@example.com' },
      { channel: 'email', to: 'old@example.com' },
      { channel: 'email', to: 'nobody@example.com' },
      { channel: 'sms', to: '3135550111' },
    ]) {
      const r = await send(m.id, body);
      expect([body, r.status]).toEqual([body, 200]);
    }
    expect(sendAudits().every((a) => a.status === 'ok' && !('acknowledged_optout' in a.details))).toBe(true);
    const dry = await send(m.id, { channel: 'email', to: 'pat@example.com', dry_run: true });
    expect(dry.status).toBe(200);
    expect((await dry.json()).dry_run).toBe(true);
  });
});
