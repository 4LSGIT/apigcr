// tests/alertingLastResort.test.js
//
/**
 * lib/alerting.js alert() → the last-resort webhook (lib/alertLastResort.js).
 *
 * THE CALL-SITE MATRIX (critical immediate delivery, alert() step 3)
 *   email ok                                   → no fire
 *   email fails, SMS ok                        → no fire
 *   email fails, SMS throws                    → ONE fire, email_and_sms_failed
 *   email fails, SMS unconfigured (no number / no line) → ONE fire
 *   the path throws before both channels answered        → ONE fire, delivery_path_threw
 *   the path throws AFTER a delivery (a stamp)           → no fire
 *   throttled (alerted < 1 h ago) / duplicate dedup_key  → no fire (nothing attempted)
 *   error / warning / info, even with email down         → never
 *   the digest, email AND SMS down                       → never
 *   the DATABASE DOWN (every db method throws)           → ONE fire
 * The fire is AWAITED: alert() resolves only after the webhook has answered.
 *
 * HARNESS: alertingSmsCooldown.test.js's shape — a db matched on SQL text,
 * emailService / phoneService / firmConfig / deepLinks mocked at the module
 * boundary. lib/alerting and lib/alertLastResort are both REAL; only the
 * global fetch is a stub, and ALERT_LAST_RESORT_URL is a fake set per test
 * (restored after). Nothing here reaches a network or a pool.
 *
 * Run: npx jest tests/alertingLastResort.test.js
 */
'use strict';

jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({})) }));
jest.mock('../services/phoneService', () => ({ sendSms: jest.fn(async () => ({ id: 'sms1' })) }));
jest.mock('../lib/firmConfig', () => ({
  publicUrl: jest.fn(() => 'https://4lsg.com'),
  cfg: jest.fn(() => 'auto@4lsg.com'),
}));
jest.mock('../lib/deepLinks', () => ({ automationLink: jest.fn(() => null) }));

const alerting = require('../lib/alerting');
const lastResort = require('../lib/alertLastResort');
const emailService = require('../services/emailService');
const phoneService = require('../services/phoneService');
const deepLinks = require('../lib/deepLinks');

const FAKE_URL = 'https://lr-hook.example.invalid/catch/FAKE';

/**
 * smsTo          alert_critical_sms_to ('' → SMS skipped)
 * smsFrom        sms_staff_from (null → no line → SMS skipped)
 * lastAlertedAt  alert_state.last_alerted_at (throttle)
 * affectedRows   the system_alerts INSERT (0 = duplicate dedup_key)
 * throwOn        a regex: a matching statement throws SYNCHRONOUSLY
 */
function makeDb({ smsTo = '+12485550100', smsFrom = '+12485550199', lastAlertedAt = null,
                  affectedRows = 1, throwOn = null } = {}) {
  return {
    query: jest.fn((sql, params = []) => {
      if (throwOn && throwOn.test(sql)) throw new Error('statement exploded');
      return (async () => {
        if (/FROM app_settings/i.test(sql)) {
          const key = params[0];
          if (key === 'alert_recipients') return [[{ value: 'it@4lsg.com' }]];
          if (key === 'alert_from_email') return [[{ value: 'alerts@4lsg.com' }]];
          if (key === 'alert_critical_sms_to') return [[{ value: smsTo }]];
          if (key === 'sms_staff_from') return [smsFrom ? [{ value: smsFrom }] : []];
          if (key === 'error_sweep_state') {
            return [[{ value: JSON.stringify({
              wf_step_id: 0, job_result_id: 0, seq_log_id: 0, hook_exec_id: 0,
              email_ingest_id: 0, phone_ingest_id: 0, campaign_sent_at: '2026-01-01 00:00:00',
            }) }]];
          }
          return [[]];
        }
        if (/INTO system_alerts/i.test(sql)) return [{ affectedRows, insertId: affectedRows ? 77 : 0 }];
        if (/SELECT last_alerted_at FROM alert_state/i.test(sql)) return [[{ last_alerted_at: lastAlertedAt }]];
        if (/SELECT created_at FROM system_alerts/i.test(sql)) return [[{ created_at: new Date() }]];
        if (/SELECT `user`, user_auth, roles FROM users/i.test(sql)) return [[]];   // no SU → no buttons
        if (/FROM system_alerts a\s+LEFT JOIN alert_state/i.test(sql)) {
          return [[{ id: 9, source: 'app', kind: 'k', group_key: 'app:k', severity: 'critical', title: 't',
                     message: 'm', ref_table: null, ref_id: null, created_at: new Date(),
                     first_seen: new Date(), last_alerted_at: null, occurrence_count: 1 }]];
        }
        return [[]];
      })();
    }),
  };
}

/** A database that is DOWN: every property is a method that throws. */
function deadDb() {
  const calls = [];
  const db = new Proxy({}, {
    get(_, prop) {
      if (prop === 'then') return undefined;   // not a thenable
      return (...a) => { calls.push(prop); throw new Error('connect ECONNREFUSED 127.0.0.1:3306'); };
    },
  });
  return { db, calls };
}

const CRIT = { source: 'process', kind: 'uncaught', group_key: 'process:uncaught', severity: 'critical',
               title: 'Client Jane Roe crashed the thing', message: 'SSN 000-00-0000 in the stack' };

let savedUrl;
beforeEach(() => {
  jest.clearAllMocks();
  // clearAllMocks keeps implementations — reset every boundary to "healthy"
  emailService.sendEmail.mockImplementation(async () => ({}));
  phoneService.sendSms.mockImplementation(async () => ({ id: 'sms1' }));
  deepLinks.automationLink.mockImplementation(() => null);
  lastResort._resetForTests();
  savedUrl = process.env.ALERT_LAST_RESORT_URL;
  process.env.ALERT_LAST_RESORT_URL = FAKE_URL;
  global.fetch = jest.fn(async () => ({ status: 200 }));
  for (const m of ['log', 'warn', 'error']) jest.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => {
  process.env.ALERT_LAST_RESORT_URL = savedUrl;
  delete global.fetch;
  jest.restoreAllMocks();
});
const realFetch = globalThis.fetch;
afterAll(() => { if (realFetch) global.fetch = realFetch; });

const fired = () => global.fetch.mock.calls.map(([, init]) => JSON.parse(init.body).reason);
const emailFails = () => emailService.sendEmail.mockImplementation(async () => { throw new Error('connect ETIMEDOUT'); });
const smsFails = () => phoneService.sendSms.mockImplementation(async () => { throw new Error('RingCentral 503'); });

describe('critical immediate delivery → last resort only when nothing delivered', () => {
  test('email ok → no fire', async () => {
    await alerting.alert(makeDb(), CRIT);
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    expect(fired()).toEqual([]);
  });

  test('email fails, SMS ok → no fire', async () => {
    emailFails();
    await alerting.alert(makeDb(), CRIT);
    expect(phoneService.sendSms).toHaveBeenCalledTimes(1);
    expect(fired()).toEqual([]);
  });

  test('email fails, every SMS throws → one fire, email_and_sms_failed, no alert content', async () => {
    emailFails(); smsFails();
    await alerting.alert(makeDb({ smsTo: '+12485550100,+12485550101' }), CRIT);
    expect(phoneService.sendSms).toHaveBeenCalledTimes(2);
    expect(fired()).toEqual(['email_and_sms_failed']);
    const body = global.fetch.mock.calls[0][1].body;
    expect(Object.keys(JSON.parse(body)).sort()).toEqual([...lastResort.BODY_KEYS].sort());
    expect(body).not.toMatch(/Jane|SSN|crashed|process:uncaught|uncaught/);
  });

  test('email fails, SMS unconfigured (no number) → one fire', async () => {
    emailFails();
    await alerting.alert(makeDb({ smsTo: '' }), CRIT);
    expect(phoneService.sendSms).not.toHaveBeenCalled();
    expect(fired()).toEqual(['email_and_sms_failed']);
  });

  test('email fails, SMS unconfigured (no from line) → one fire', async () => {
    emailFails();
    await alerting.alert(makeDb({ smsFrom: null }), CRIT);
    expect(phoneService.sendSms).not.toHaveBeenCalled();
    expect(fired()).toEqual(['email_and_sms_failed']);
  });

  test('the delivery path throws before anything was sent → one fire, delivery_path_threw', async () => {
    deepLinks.automationLink.mockImplementation(() => { throw new Error('NO_TENANT'); });
    await expect(alerting.alert(makeDb(), { ...CRIT, source: 'workflow', context: { execution_id: 5 } })).resolves.toBeUndefined();
    expect(emailService.sendEmail).not.toHaveBeenCalled();
    expect(fired()).toEqual(['delivery_path_threw']);
  });

  test('a throw AFTER a delivery (the digested_at stamp) → no fire', async () => {
    await alerting.alert(makeDb({ throwOn: /UPDATE system_alerts SET digested_at/ }), CRIT);
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith('[alerting] alert() critical-delivery path failed:', 'statement exploded');
    expect(fired()).toEqual([]);
  });

  test('throttled (alerted 10 min ago) → nothing attempted, no fire', async () => {
    emailFails(); smsFails();
    await alerting.alert(makeDb({ lastAlertedAt: new Date(Date.now() - 10 * 60 * 1000) }), CRIT);
    expect(emailService.sendEmail).not.toHaveBeenCalled();
    expect(fired()).toEqual([]);
  });

  test('duplicate dedup_key → nothing attempted, no fire', async () => {
    emailFails(); smsFails();
    await alerting.alert(makeDb({ affectedRows: 0 }), { ...CRIT, dedup_key: 'd1' });
    expect(emailService.sendEmail).not.toHaveBeenCalled();
    expect(fired()).toEqual([]);
  });

  test('error / warning / info never fire, email and SMS down or not', async () => {
    emailFails(); smsFails();
    for (const severity of ['error', 'warning', 'info', 'bogus']) {
      await alerting.alert(makeDb(), { ...CRIT, severity });
    }
    expect(fired()).toEqual([]);
  });

  test('the fire is AWAITED: alert() resolves only after the webhook answered', async () => {
    emailFails(); smsFails();
    let answered = false;
    global.fetch = jest.fn(() => new Promise((r) => setImmediate(() => { answered = true; r({ status: 200 }); })));
    await alerting.alert(makeDb(), CRIT);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(answered).toBe(true);
  });

  test('the webhook failing does not make alert() throw', async () => {
    emailFails(); smsFails();
    global.fetch = jest.fn(async () => { throw new TypeError('fetch failed'); });
    await expect(alerting.alert(makeDb(), CRIT)).resolves.toBeUndefined();
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('the database is down — the case the webhook exists for', () => {
  test('every db method throws → alert() resolves and the webhook fires once', async () => {
    const { db, calls } = deadDb();
    await expect(alerting.alert(db, CRIT)).resolves.toBeUndefined();
    expect(calls.length).toBeGreaterThan(0);                 // it really asked the dead db
    expect(calls.every((c) => c === 'query')).toBe(true);
    expect(emailService.sendEmail).not.toHaveBeenCalled();   // recipients unreadable
    expect(phoneService.sendSms).not.toHaveBeenCalled();     // numbers unreadable
    expect(fired()).toEqual(['email_and_sms_failed']);
  });

  test('a second critical inside 15 min is rate limited (one page per process window)', async () => {
    await alerting.alert(deadDb().db, CRIT);
    await alerting.alert(deadDb().db, { ...CRIT, group_key: 'process:other' });
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });
});

describe('the digest never fires it', () => {
  test('runErrorSweep with the digest email AND its SMS down → no webhook', async () => {
    emailFails(); smsFails();
    const out = await alerting.runErrorSweep(makeDb(), {});
    expect(emailService.sendEmail).toHaveBeenCalled();
    expect(out.email_sent).toBe(false);
    expect(out.sms_fallback_used).toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
