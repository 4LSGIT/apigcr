// tests/alertingDigestCta.test.js
//
/**
 * Alert CTA buttons — lib/alerting.js mints a per-group Acknowledge/Resolve
 * /c/ link (ref/CTA_DESIGN.md) and renders the buttons into each group block
 * of the failure-digest email (Phase B) AND into alert()'s critical
 * immediate email (kind='critical', `before` read back from the inserted
 * row so the cutoff is the DB's clock, not this process's).
 *
 * WHAT IS LOAD-BEARING HERE
 *
 *   1. The mint is REAL. ctaService.mintCta runs unmocked, so the digest's
 *      mint input passes the full §4 gauntlet (eligibility, frozen-literal
 *      params, __validateFunctionParams against set_system_alert_status's
 *      __meta, the repeatable/max_uses rules). A mocked mint would let the
 *      digest drift into an input the service rejects, and the first anyone
 *      would hear of it is a button-less production email.
 *
 *   2. The plan freezes `before` to the GROUP'S LATEST ROW at digest time —
 *      that is the whole safety story: a click days later clears what this
 *      email reported, never rows that arrived after it.
 *
 *   3. Decoration must never cost a digest. No active SU → no buttons,
 *      email still sends. Mint throws → that block renders without buttons,
 *      email still sends, rows still get digested. The alerter is the thing
 *      that tells you when things break; it cannot break because its
 *      buttons did.
 *
 * HARNESS: alertingStartLatency.test.js's shape — a db matched on SQL text
 * (unmatched SELECTs return [[]], making the Phase A scanners inert), with
 * emailService and firmConfig mocked at the module boundary. Everything
 * between runErrorSweep and the INSERT INTO cta_links is real code.
 *
 * Run: npx jest tests/alertingDigestCta.test.js
 */
'use strict';

jest.mock('../services/emailService', () => ({ sendEmail: jest.fn(async () => ({})) }));
jest.mock('../lib/firmConfig', () => ({
  publicUrl: jest.fn(() => 'https://4lsg.com'),
  // app_url feeds the digest's run links (lib/deepLinks.js, AUTO_UI S1b); every other key is the sender
  cfg: jest.fn((k) => (k === 'app_url' ? 'https://app.4lsg.com' : 'auto@4lsg.com')),
  // the real key map — lib/settingsRegistry's load-time alsoWrite check reads it
  REGISTRY: jest.requireActual('../lib/firmConfig').REGISTRY,
}));

const alerting = require('../lib/alerting');
const emailService = require('../services/emailService');

const TOKEN_RE = /^[0-9A-Za-z]{22}$/;
const T1 = new Date('2026-10-09T11:23:31.000Z');
const T2 = new Date('2026-10-09T11:40:00.000Z');

const GROUP_A = 'route_500:/api/mail/mailboxes';
const GROUP_B = 'route_500:/api/mail/messages';

function undigestedRow(id, group_key, created_at, extra = {}) {
  return {
    id, source: 'app', kind: 'route_500', group_key, severity: 'error',
    title: `500 on GET ${group_key.slice('route_500:'.length)}`,
    message: '{"status":"error","message":"Mail request failed"}',
    ref_table: null, ref_id: null, context: null, created_at,
    first_seen: created_at, last_alerted_at: null, occurrence_count: 1,
    ...extra,
  };
}

/**
 * suRows        → the `SELECT user, user_auth, roles FROM users` answer
 * failCtaInsert → INSERT INTO cta_links throws (the resilience case)
 */
function makeDb({ undigested = [], suRows = [], failCtaInsert = false,
  throttled = false, criticalRowCreatedAt = T1, failCreatedAtSelect = false } = {}) {
  const ctaInserts = [];
  const digestedStamps = [];
  const alertInserts = [];
  let nextCtaId = 1;

  const db = {
    ctaInserts, digestedStamps, alertInserts,
    query: jest.fn(async (sql, params = []) => {
      // ── settings ────────────────────────────────────────────────────────
      if (/FROM app_settings/i.test(sql)) {
        const key = params[0];
        if (key === 'error_sweep_state') {
          return [[{ value: JSON.stringify({
            wf_step_id: 0, job_result_id: 0, seq_log_id: 0, hook_exec_id: 0,
            email_ingest_id: 0, phone_ingest_id: 0, campaign_sent_at: '2026-01-01 00:00:00',
          }) }]];
        }
        if (key === 'alert_recipients') return [[{ value: 'it@4lsg.com' }]];
        if (key === 'alert_from_email') return [[{ value: 'alerts@4lsg.com' }]];
        return [[]];
      }
      if (/INSERT INTO app_settings/i.test(sql)) return [{ affectedRows: 1 }];

      // ── Phase B inputs ──────────────────────────────────────────────────
      if (/FROM system_alerts a\s+LEFT JOIN alert_state/i.test(sql)) return [undigested];
      if (/SELECT `user`, user_auth, roles FROM users/i.test(sql)) return [suRows];

      // ── alert() critical path ───────────────────────────────────────────
      if (/SELECT last_alerted_at FROM alert_state/i.test(sql)) {
        return [throttled ? [{ last_alerted_at: new Date() }] : []];
      }
      if (/SELECT created_at FROM system_alerts WHERE id = \?/i.test(sql)) {
        if (failCreatedAtSelect) throw new Error('created_at lookup blew up');
        return [[{ created_at: criticalRowCreatedAt }]];
      }
      if (/^\s*INSERT (IGNORE )?INTO system_alerts/i.test(sql)) {
        alertInserts.push({ sql, params });
        return [{ affectedRows: 1, insertId: 900 }];
      }

      // ── the CTA mint (real ctaService) ──────────────────────────────────
      if (/INSERT INTO cta_links/i.test(sql)) {
        if (failCtaInsert) throw new Error('cta_links is on fire');
        ctaInserts.push({ sql, params });
        return [{ affectedRows: 1, insertId: nextCtaId++ }];
      }

      // ── Phase B stamps ──────────────────────────────────────────────────
      if (/UPDATE system_alerts SET digested_at = NOW\(\) WHERE id IN/i.test(sql)) {
        digestedStamps.push({ sql, params });
        return [{ affectedRows: params[0].length }];
      }
      if (/UPDATE system_alerts SET digested_at = NOW\(\) WHERE id = \?/i.test(sql)) {
        digestedStamps.push({ sql, params });
        return [{ affectedRows: 1 }];
      }
      if (/INSERT INTO alert_state/i.test(sql)) return [{ affectedRows: 1 }];
      if (/UPDATE system_alerts SET resolved_at/i.test(sql)) return [{ affectedRows: 0 }];

      // Everything else (the seven stream scanners, oauth, stuck, latency)
      // returns an empty set — this file is only about the digest buttons.
      return [[]];
    }),
  };
  return db;
}

/** The parsed cta_links insert: positional params per ctaService.mintCta. */
function parseMint(ins) {
  const p = ins.params;
  return {
    token: p[0], name: p[1], prompt: p[2], options: JSON.parse(p[4]),
    mode: p[5], max_uses: p[6], expires_at: p[7], protection: p[9],
    password_hash: p[10], mint_source: p[13], source_execution_id: p[14],
    minted_by: p[15],
  };
}

const SU = [{ user: 1, user_auth: 'authorized', roles: 'su' }];

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

// ─────────────────────────────────────────────────────────────
describe('digest buttons', () => {
  test('mints one su-attributed repeatable CTA per group, before frozen to the latest row, buttons in the html', async () => {
    const t0 = Date.now();
    const db = makeDb({
      undigested: [undigestedRow(163, GROUP_A, T1), undigestedRow(164, GROUP_B, T2)],
      suRows: SU,
    });

    const out = await alerting.runErrorSweep(db, {});

    expect(out.email_sent).toBe(true);
    expect(db.ctaInserts).toHaveLength(2);

    const mints = db.ctaInserts.map(parseMint);
    const byGroup = { [GROUP_A]: T1, [GROUP_B]: T2 };
    for (const m of mints) {
      expect(m.token).toMatch(TOKEN_RE);
      expect(m.mode).toBe('repeatable');
      expect(m.max_uses).toBe(4);
      expect(m.protection).toBe('none');
      expect(m.password_hash).toBeNull();
      expect(m.mint_source).toBe('su');
      expect(m.minted_by).toBe(1);
      // the week limit, applied as an explicit timeout at mint
      const exp = new Date(m.expires_at).getTime();
      expect(Math.abs(exp - (t0 + 7 * 24 * 3600 * 1000))).toBeLessThan(60 * 1000);

      expect(m.options.map((o) => o.value)).toEqual(['ack', 'resolve']);
      const group = m.options[0].plan[0].params.group_key;
      expect(byGroup[group]).toBeDefined();
      for (const o of m.options) {
        expect(o.plan).toEqual([{
          fn: 'set_system_alert_status',
          params: {
            action: o.value, group_key: group,
            before: byGroup[group].toISOString(),   // frozen to the group's latest row
            by: 'email-digest',
          },
        }]);
      }
    }
    // two groups, two distinct links
    expect(new Set(mints.map((m) => m.options[0].plan[0].params.group_key)).size).toBe(2);
    expect(new Set(mints.map((m) => m.token)).size).toBe(2);

    const { html } = emailService.sendEmail.mock.calls[0][1];
    for (const m of mints) {
      expect(html).toContain(`https://4lsg.com/c/${m.token}/ack`);
      expect(html).toContain(`https://4lsg.com/c/${m.token}/resolve`);
    }
    expect(html).toContain('Acknowledge/Resolve act only on the failures in this email');

    // the digest itself is unchanged: both rows stamped
    expect(db.digestedStamps).toHaveLength(1);
    expect(db.digestedStamps[0].params[0].sort()).toEqual([163, 164]);
  });

  test('no active SU → no mints, no buttons, the digest still sends', async () => {
    const db = makeDb({ undigested: [undigestedRow(163, GROUP_A, T1)], suRows: [] });
    const out = await alerting.runErrorSweep(db, {});

    expect(out.email_sent).toBe(true);
    expect(db.ctaInserts).toHaveLength(0);
    const { html } = emailService.sendEmail.mock.calls[0][1];
    expect(html).not.toContain('/c/');
    expect(html).not.toContain('Acknowledge/Resolve act only');
    expect(db.digestedStamps).toHaveLength(1);
  });

  test('a mint that throws costs the buttons, never the digest', async () => {
    const db = makeDb({
      undigested: [undigestedRow(163, GROUP_A, T1)],
      suRows: SU,
      failCtaInsert: true,
    });
    const out = await alerting.runErrorSweep(db, {});

    expect(out.email_sent).toBe(true);
    const { html } = emailService.sendEmail.mock.calls[0][1];
    expect(html).toContain(GROUP_A);        // the block itself is intact
    expect(html).not.toContain('/c/');      // just without buttons
    expect(db.digestedStamps).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────
describe('critical immediate email buttons', () => {
  const CRITICAL = {
    source: 'oauth', kind: 'refresh_failed', group_key: 'oauth:42',
    severity: 'critical', title: 'OAuth credential 42 refresh failed',
    message: 'boom',
  };

  test("mints one kind='critical' CTA, before frozen to the row's DB created_at, buttons in the html", async () => {
    const db = makeDb({ suRows: SU, criticalRowCreatedAt: T2 });
    await alerting.alert(db, CRITICAL);

    expect(db.ctaInserts).toHaveLength(1);
    const m = parseMint(db.ctaInserts[0]);
    expect(m.name).toBe('critical oauth:42');
    expect(m.mode).toBe('repeatable');
    expect(m.protection).toBe('none');
    expect(m.mint_source).toBe('su');
    expect(m.minted_by).toBe(1);
    for (const o of m.options) {
      expect(o.plan).toEqual([{
        fn: 'set_system_alert_status',
        params: {
          action: o.value, group_key: 'oauth:42',
          before: T2.toISOString(),            // the row read back, not Date.now()
          by: 'email-critical',
        },
      }]);
    }

    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    const { subject, html } = emailService.sendEmail.mock.calls[0][1];
    expect(subject).toMatch(/CRITICAL/);
    expect(html).toContain(`https://4lsg.com/c/${m.token}/ack`);
    expect(html).not.toContain('Open the run in YisraCase');   // an oauth row names no run
    expect(html).toContain(`https://4lsg.com/c/${m.token}/resolve`);
    expect(html).toContain('Acknowledge/Resolve act on this alert');
    // the delivered row is stamped digested, as before
    expect(db.digestedStamps).toHaveLength(1);
    expect(db.digestedStamps[0].params).toEqual([900]);
  });

  test('throttled group → no mint, no email (the pre-existing contract)', async () => {
    const db = makeDb({ suRows: SU, throttled: true });
    await alerting.alert(db, CRITICAL);
    expect(db.ctaInserts).toHaveLength(0);
    expect(emailService.sendEmail).not.toHaveBeenCalled();
  });

  test('a mint that throws costs the buttons, never the critical email', async () => {
    const db = makeDb({ suRows: SU, failCtaInsert: true });
    await alerting.alert(db, CRITICAL);
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    const { html } = emailService.sendEmail.mock.calls[0][1];
    expect(html).toContain('oauth:42');
    expect(html).not.toContain('/c/');
    expect(db.digestedStamps).toHaveLength(1);
  });

  test('a cutoff lookup that throws costs the buttons, never the critical email (the wrapper catch)', async () => {
    const db = makeDb({ suRows: SU, failCreatedAtSelect: true });
    await alerting.alert(db, CRITICAL);
    expect(db.ctaInserts).toHaveLength(0);
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    expect(emailService.sendEmail.mock.calls[0][1].html).not.toContain('/c/');
  });

  test('no active SU → no mint, email still sends', async () => {
    const db = makeDb({ suRows: [] });
    await alerting.alert(db, CRITICAL);
    expect(db.ctaInserts).toHaveLength(0);
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    expect(emailService.sendEmail.mock.calls[0][1].html).not.toContain('/c/');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// AUTO_UI S1b — each group block links the LATEST row's run in the staff shell
// (lib/deepLinks.js). The ids come from the row's context (the scanners' JSON,
// which mysql2 hands back parsed or as a string) or, for the state checks, the
// row's own ref. A row that names no run gets no line — never a dead link.
describe('digest blocks link the run (AUTO_UI S1b)', () => {
  const LINK = 'https://app.4lsg.com/?open=tabMore~moreAutomations~';

  async function digestHtml(rows) {
    const db = makeDb({ undigested: rows, suRows: [] });
    await alerting.runErrorSweep(db, {});
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    return emailService.sendEmail.mock.calls[0][1].html;
  }

  test('the Phase B query selects the context column the links are read from (the stub db ignores column lists)', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'lib', 'alerting.js'), 'utf8');
    expect(src).toMatch(/a\.ref_table, a\.ref_id, a\.context, a\.created_at,\s*\n\s*st\.first_seen/);
  });

  test('a workflow step failure links its execution — parsed context, and a JSON string alike', async () => {
    const html = await digestHtml([
      undigestedRow(1, 'workflow:47', T1, { source: 'workflow', kind: 'step_failed', ref_table: 'workflow_execution_steps', ref_id: 5,
        context: { workflow_id: 47, execution_id: 11299, step_number: 3 } }),
      undigestedRow(2, 'workflow:48', T2, { source: 'workflow', kind: 'step_failed', ref_table: 'workflow_execution_steps', ref_id: 6,
        context: JSON.stringify({ workflow_id: 48, execution_id: 11300 }) }),
    ]);
    expect(html).toContain(`href="${LINK}workflows~11299~execution"`);
    expect(html).toContain(`href="${LINK}workflows~11300~execution"`);
    expect(html.match(/Open the run in YisraCase/g)).toHaveLength(2);
  });

  test('the latest row of a group decides the link', async () => {
    const html = await digestHtml([
      undigestedRow(1, 'workflow:47', T1, { source: 'workflow', kind: 'step_failed', context: { execution_id: 100 } }),
      undigestedRow(2, 'workflow:47', T2, { source: 'workflow', kind: 'step_failed', context: { execution_id: 101 } }),
    ]);
    expect(html).toContain(`${LINK}workflows~101~execution`);
    expect(html).not.toContain(`${LINK}workflows~100~execution`);
  });

  test('every scanner source resolves to its pane: jobs, enrollments, hook deliveries, ingest executions, the stuck checks', async () => {
    const html = await digestHtml([
      undigestedRow(1, 'job:3', T1, { source: 'scheduled_job', kind: 'job_failed', ref_table: 'job_results', ref_id: 900, context: { job_id: 3, attempt: 2 } }),
      undigestedRow(2, 'sequence:20', T1, { source: 'sequence', kind: 'step_failed', ref_table: 'sequence_step_log', ref_id: 77, context: { template_id: 20, enrollment_id: 812 } }),
      undigestedRow(3, 'hook:22', T1, { source: 'hook', kind: 'delivery_failed', ref_table: 'hook_executions', ref_id: 41384, context: { hook_id: 22 } }),
      undigestedRow(4, 'email_ingest:rule:15', T1, { source: 'email_ingest', kind: 'action_failed', ref_table: 'email_ingest_executions', ref_id: 7, context: { execution_id: 7 } }),
      undigestedRow(5, 'phone_ingest:rule:4', T1, { source: 'phone_ingest', kind: 'action_failed', ref_table: 'phone_ingest_executions', ref_id: 4529, context: { execution_id: 4529 } }),
      undigestedRow(6, 'workflow_stuck:51', T1, { source: 'workflow', kind: 'execution_stuck', ref_table: 'workflow_executions', ref_id: 11301, context: { status: 'processing' } }),
      undigestedRow(7, 'sequence_stuck:813', T1, { source: 'sequence', kind: 'enrollment_stuck', ref_table: 'sequence_enrollments', ref_id: 813, context: null }),
    ]);
    for (const rest of ['scheduledJobs~3', 'sequences~812~enrollment', 'hooks~41384~execution', 'emailIngest~7~execution',
      'phoneIngest~4529~execution', 'workflows~11301~execution', 'sequences~813~enrollment']) {
      expect(html).toContain(`href="${LINK}${rest}"`);
    }
  });

  test('a row that names no run carries no link line: app/route rows, oauth, a bad id, an unknown source', async () => {
    const html = await digestHtml([
      undigestedRow(1, GROUP_A, T1),
      undigestedRow(2, 'oauth:9', T1, { source: 'oauth', kind: 'refresh_failed', ref_table: 'credentials', ref_id: 9, context: {} }),
      undigestedRow(3, 'workflow:49', T1, { source: 'workflow', kind: 'step_failed', ref_table: 'workflow_execution_steps', ref_id: 8, context: { execution_id: 'DROP TABLE' } }),
      undigestedRow(4, 'hook:23', T1, { source: 'hook', kind: 'delivery_failed', ref_table: 'hooks', ref_id: 23, context: {} }),
      undigestedRow(5, 'campaign:1', T1, { source: 'campaign', kind: 'send_failed', ref_table: 'campaign_results', ref_id: 1, context: { campaign_id: 1 } }),
    ]);
    expect(html).not.toContain('Open the run in YisraCase');
    expect(html).not.toContain('?open=');
    expect(html).toContain(GROUP_A);   // the blocks themselves are intact
  });
});


describe('the critical immediate email links the run (AUTO_UI S1b)', () => {
  test('a runaway-loop page carries the execution link; it is stamped digested, so the digest could never add it', async () => {
    const db = makeDb({ suRows: [] });
    await alerting.alert(db, {
      source: 'workflow', kind: 'runaway_loop', group_key: 'workflow:27', severity: 'critical',
      title: 'Workflow 27 looped 480 times', message: 'loop guard tripped',
      ref_table: 'workflow_executions', ref_id: 11302, context: { execution_id: 11302, workflow_id: 27 },
    });
    expect(emailService.sendEmail).toHaveBeenCalledTimes(1);
    const { html } = emailService.sendEmail.mock.calls[0][1];
    expect(html).toContain('href="https://app.4lsg.com/?open=tabMore~moreAutomations~workflows~11302~execution"');
    expect(html).toContain('Open the run in YisraCase');
  });
});
