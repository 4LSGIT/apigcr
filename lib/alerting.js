// lib/alerting.js
//
/**
 * Centralized error alerting — Slice 1 core.
 *
 * Exports:
 *   alert(db, opts)        — fire-and-forget single-alert recorder. NEVER
 *                            throws. Critical severity attempts immediate
 *                            (throttled) delivery; everything else waits for
 *                            the sweep digest.
 *   runErrorSweep(db, p)   — the sweep (every 15 minutes). Phase A scans the automation
 *                            failure tables (watermarked) into system_alerts;
 *                            Phase B emails ONE grouped digest of undigested
 *                            rows. Exposed as the `run_error_sweep` internal
 *                            function and driven by the "Error Alert Sweep"
 *                            recurring job.
 *
 * Tables: system_alerts (rows), alert_state (per-group_key first/last seen,
 * last_alerted_at throttle, lifetime occurrence_count).
 *
 * WHOSE ALERT, WHOSE DELIVERY (tenancy T8d-3). The `db` handle says both: the
 * row goes into that database, and everything delivery reads beside it — the
 * sender (email_automations), the run link's host (app_url), the CTA links'
 * host, the firm's closed hours and zone, and whatever the email and SMS
 * senders read — is read AS THE TENANT THE HANDLE WAS HANDED OUT FOR
 * (lib/tenantDb.js tenantOf): alert()'s critical delivery and the whole of
 * runErrorSweep() run inside tenant.run(owner). The ambient tenant of the
 * caller does not decide it: lib/platformDb's handle raised inside another
 * tenant's request is still delivered from the platform's settings to the
 * platform's recipients. A handle nobody handed out (a transaction's
 * connection, a test's fake) has no owner of its own: it is the ambient
 * tenant's; with no ambient, the registry's only tenant; and with two
 * tenants and no ambient it is REFUSED (ALERT_HANDLE_UNOWNED) — the row is
 * still written (the handle says where), a critical's delivery is not
 * attempted and goes to the last resort, runErrorSweep rejects. Never a guess.
 * A non-critical alert() reads nothing but its handle and asks for no owner.
 *
 * Delivery independence: the email path uses emailService with a plain-SMTP
 * sender (alert_from_email setting → AUTO_EMAIL env fallback) and must NOT
 * depend on the Connections/OAuth system. The SMS fallback (RingCentral) DOES
 * ride Connections — the two channels fail independently by design, so an
 * OAuth outage can still page via email and an SMTP outage can still page
 * via SMS. When a CRITICAL alert's email AND SMS both fail (the database
 * being down silences both — they read their settings from it), or its
 * delivery path throws before both have answered, alert() posts a fixed,
 * content-free JSON to the last-resort webhook (lib/alertLastResort.js; env
 * ALERT_LAST_RESORT_URL, platform-level; no database read on that path; at
 * most one per 15 min per process — the platform's slot for the handle of
 * the alert sink's owner and for a handle with no owner, a slot of its own for
 * any other tenant's, so no firm can spend the one the platform's criticals
 * need). Never for the digest, never for a
 * critical that the once/hour throttle or its dedup_key held back.
 *
 * THE OPERATOR'S SINK HAS ONE OWNER (tenancy R2a): lib/platformDb.js
 * sinkOwner() — the environment-wired tenant, or the platform tenant while env
 * ALERT_SINK is `platform` and that tenant can be written to (R2c). Three things here are the
 * operator's and follow that owner, each asked at the moment it is decided.
 * Two ask _isSinkOwner: the platform's last-resort slot (_lastResort) and the
 * schema drift watch, which runs on the sink owner's sweep alone. The third,
 * the notice that a tenant's digest is held (_tellPlatformDigestHeld), does
 * not ask it: it is written on platformDb(), the owner's handle, and so
 * follows the owner that way. The drift watch's REFERENCE schema is not the sink's: it is the
 * wired tenant's (lib/tenant.js implicit()), handed to the watch as a handle
 * of its own. _zoneFault asks implicit() for the other reason — the wired
 * tenant's zone has an env fallback and is never unknown — and stays with it.
 * A drift watch that could not run is not only a log line: a row on the sink
 * says so (schema_drift_not_run), whether the watch answered `error` or its
 * reference handle could not be had. It is a warning unless no check has
 * FINISHED for more than a day past the day it was due — the watch's own
 * state row on the sink says when one last did — so a failure that a good
 * run follows is never an error. Where no check has ever finished (a new
 * sink) it is a warning the first day and an error when the day before has
 * a not-run row too; a state row that cannot be read is an error
 * (_driftNotRunSeverity says why).
 *
 * WHO WATCHES THE SINK (R2c). Once the sink is the platform tenant's, the
 * operator's sweep heartbeat is that tenant's alert_last_sweep_at, and a
 * sweep that has stopped there mails nobody about anything. So the WIRED
 * tenant's sweep, whenever it is not the sink's owner, reads that one row
 * through the sink's handle (_watchSink: one bounded read) and raises on ITS
 * OWN store — alert_sink_stale — when the heartbeat is older than
 * SINK_STALE_MS, was never written, is not a time, or cannot be read (a
 * database that does not answer is found here: lib/platformDb.js's fallback
 * sees only a handle that cannot be had). A warning the first time; an error
 * when a sweep of this hour or the hour before had found it too, then one
 * error row an hour while it lasts. The row says what is true of the
 * operator's alerts meanwhile: a heartbeat that is stale, missing or not a
 * time was READ, so they are recorded there and not mailed; a store that did
 * not answer may record none of them (they are in the process log only). It
 * never throws into the sweep and never changes the sweep's own heartbeat;
 * a watchdog that could not ask at all says so in the sweep's answer
 * (sink_watch.code `not_run:<code>`) and in the log.
 *
 * Settings (app_settings):
 *   alert_recipients          csv of emails (single send, csv `to`)
 *   alert_from_email          plain-SMTP sender; '' → AUTO_EMAIL env
 *   alert_critical_sms_to     csv of numbers; '' → SMS fallback skipped
 *   alert_cooldown_hours      per-group digest cooldown (default 6)
 *   alert_email_min_severity  min severity that TRIGGERS an email ('error')
 *   error_sweep_state         machine-managed watermark JSON
 *   alert_last_sweep_at       heartbeat — written ONLY on a fully successful,
 *                             non-dry sweep. A running-but-failing sweep must
 *                             look stale (slice 2 banner depends on this).
 *   alert_auto_send_to_operator
 *                             the firm's own switch, off unless '1': the sweep
 *                             mails the text of its error and critical alerts
 *                             to the platform operator (_autoSendToOperator)
 *   alert_sms_fallback_last_at
 *                             when the digest's "email delivery failed" SMS
 *                             last went out; the sweep sends that text at
 *                             most once per SMS_FALLBACK_COOLDOWN_MS. Rows
 *                             stay undigested and the heartbeat stays stale
 *                             either way — only the repeat text is held.
 *                             Critical pages are NOT subject to this (they
 *                             carry their own per-group once/hour throttle).
 */

const alertLastResort = require('./alertLastResort');

const SEVERITY_RANK = { info: 0, warning: 1, error: 2, critical: 3 };
const STREAM_BATCH_LIMIT = 500;   // per-source per-sweep row cap (backlog drains over runs)
const DIGEST_GROUP_CAP   = 50;    // full group blocks per digest email
const MSG_TRUNC          = 500;   // message column truncation
// The sweep runs every 15 min; while the mail relay is down every run fails
// the digest and would text again. One "delivery failed" text per hour is
// the page; the rest is noise (2026-10-27: 40 min of SiteGround SMTP
// unreachable from one Cloud Run instance = one text per sweep).
const SMS_FALLBACK_COOLDOWN_MS = 60 * 60 * 1000;

// ────────────────────────────────────────────────────────────
// Small helpers
// ────────────────────────────────────────────────────────────

function _trunc(s, n = MSG_TRUNC) {
  if (s == null) return null;
  const str = String(s);
  return str.length > n ? str.slice(0, n - 1) + '…' : str;
}

function _esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function _sevRank(sev) {
  return SEVERITY_RANK[sev] ?? SEVERITY_RANK.error;
}

function _fmtTs(d) {
  if (!d) return '—';
  try { return new Date(d).toISOString().replace('T', ' ').slice(0, 19) + ' UTC'; }
  catch { return String(d); }
}

async function _getSetting(db, key) {
  // Local copy of settingsService.getSetting to keep this module's require
  // surface minimal; same query.
  const [[row]] = await db.query(
    'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1', [key]
  );
  return row?.value ?? null;
}

async function _setSetting(db, key, value) {
  await db.query(
    `INSERT INTO app_settings (\`key\`, \`value\`, is_secret, is_editable)
     VALUES (?, ?, 0, 0)
     ON DUPLICATE KEY UPDATE \`value\` = VALUES(\`value\`)`,
    [key, value]
  );
}

// ────────────────────────────────────────────────────────────
// Delivery helpers — internal, never throw.
// ────────────────────────────────────────────────────────────

/**
 * The tenant a handle's alerts are delivered as (the header, WHOSE ALERT,
 * WHOSE DELIVERY): the tenant it was handed out for; for a handle nobody
 * handed out, lib/tenantDb.tenantFor's answer — the ambient tenant, else the
 * registry's only one — and a throw (ALERT_HANDLE_UNOWNED) when that has none.
 */
function _ownerOf(db, what) {
  const tenantDb = require('./tenantDb');   // lazy require — circular-dep safety convention (tenantDb raises through this file)
  const byHandle = tenantDb.tenantOf(db);
  if (byHandle) return byHandle;
  try {
    return tenantDb.tenantFor(db, what);
  } catch (err) {
    const e = new Error(`${what}: this handle was handed out for no tenant and nothing says whose it is (${(err && err.code) || 'error'}) — refused, not guessed`);
    e.code = 'ALERT_HANDLE_UNOWNED';
    throw e;
  }
}

/** Run fn as `owner` — every read of the ambient tenant inside follows the handle. */
const _asOwner = (owner, fn) => require('./tenant').run(owner, fn);
// The environment-wired tenant — for what the environment decides (its zone, the reference schema). Never for the sink.
const _isImplicit = (owner) => owner === require('./tenant').implicit();
// The owner of the operator's alert sink (lib/platformDb.js sinkOwner), asked at each decision, never kept.
const _isSinkOwner = (owner) => require('./platformDb').isSinkOwner(owner);   // lazy require (platformDb requires tenantDb, which raises through this file)

/**
 * A tenant other than the implicit one whose time zone is not known has no
 * known closed hours either: the code (FIRM_TZ_UNSET / FIRM_TZ_NOT_LOADED,
 * lib/firmTime.js), else null. The implicit tenant always has a zone and is
 * never asked. Asked HERE because the send gate answers a 'later' send with
 * "go" when the days cannot be known — and a zone that is not known reaches
 * it as exactly that.
 */
function _zoneFault(owner) {
  if (_isImplicit(owner)) return null;
  try { require('./firmTime').firmTzFor(owner); return null; }
  catch (err) { return err && /^FIRM_TZ_/.test(String(err.code)) ? String(err.code) : null; }
}

/**
 * The digest waits while the firm is closed: the rows stay undigested, and the
 * first sweep after it reopens mails them together. A critical alert never
 * waits (Fred, 2026-12-23). null = send now, also when the question fails —
 * EXCEPT for a tenant whose zone is not known (_zoneFault): { zoneFault: code },
 * and the digest is HELD. Sending would be guessing that an unknown firm is
 * open; holding costs a delay that the operator is told about (runErrorSweep)
 * and that ends when the zone is set — or by itself, when the settings were
 * only not read yet.
 */
const closedNow = (db, owner) => {
  const zoneFault = _zoneFault(owner);
  if (zoneFault) return Promise.resolve({ zoneFault });
  return require('../services/sendGate').check(db, { purpose: 'later' })
    .catch((err) => { console.error('[alerting] closed-day check failed (sending):', err.message); return null; });
};

/**
 * Send an alert email. from = alert_from_email setting, falling back to the
 * AUTO_EMAIL env var. Neither set → console.warn and report failure (caller
 * treats it as a send failure → rows stay undigested / SMS fallback fires).
 * @returns {Promise<boolean>} sent ok
 */
async function sendAlertEmail(db, { subject, html, text }) {
  try {
    const recipients = (await _getSetting(db, 'alert_recipients') || '').trim();
    if (!recipients) {
      console.warn('[alerting] alert_recipients is empty — cannot send alert email');
      return false;
    }
    // Lazy require — circular-dep safety convention. cfg() covers the
    // email_automations setting with AUTO_EMAIL env fallback.
    const { cfg } = require('./firmConfig');
    const from = (await _getSetting(db, 'alert_from_email') || '').trim()
      || cfg('email_automations')
      || '';
    if (!from) {
      console.warn('[alerting] no alert_from_email setting and no email_automations/AUTO_EMAIL — cannot send alert email');
      return false;
    }
    // Lazy require — circular-dep safety convention.
    const emailService = require('../services/emailService');
    await emailService.sendEmail(db, {
      from,
      to: recipients,         // csv passes through to nodemailer untouched
      subject,
      html,
      ...(text ? { text } : {}),
      purpose: 'alert',
      sent_by: 0,   // F1b: last in the literal — no spread after it can override it
    });
    return true;
  } catch (err) {
    console.error('[alerting] sendAlertEmail failed:', err.message);
    return false;
  }
}

/**
 * SMS fallback for failed/critical deliveries. alert_critical_sms_to empty →
 * skipped with console.warn. From-line resolved the same way
 * taskService.getSmsFrom does (sms_staff_from → sms_default_from).
 * @returns {Promise<boolean>} at least one SMS sent ok
 */
async function smsFallback(db, textBody) {
  try {
    const toSetting = (await _getSetting(db, 'alert_critical_sms_to') || '').trim();
    if (!toSetting) {
      console.warn('[alerting] alert_critical_sms_to is empty — SMS fallback skipped');
      return false;
    }
    const from =
      (await _getSetting(db, 'sms_staff_from')) ||
      (await _getSetting(db, 'sms_default_from')) ||
      null;
    if (!from) {
      console.warn('[alerting] no sms_staff_from/sms_default_from — SMS fallback skipped');
      return false;
    }
    const phoneService = require('../services/phoneService');
    let anySent = false;
    for (const to of toSetting.split(',').map(s => s.trim()).filter(Boolean)) {
      try {
        await phoneService.sendSms(db, from, to, textBody, { sentBy: 0, purpose: 'alert' });
        anySent = true;
      } catch (err) {
        console.error(`[alerting] SMS fallback to ${to} failed:`, err.message);
      }
    }
    return anySent;
  } catch (err) {
    console.error('[alerting] smsFallback failed:', err.message);
    return false;
  }
}

/**
 * The last-resort page for a critical alert nothing delivered (`owner`: the
 * tenant the alert was being delivered as, null when nobody could say).
 * Awaited by alert(): alertLastResort.fire never throws, reads no database, and is
 * bounded at its FIRE_TIMEOUT_MS (5 s) — the latency lands only on a path
 * that has already waited out a failed SMTP send and a failed SMS. Awaited
 * rather than detached because a detached request starves under Cloud Run's
 * post-response CPU throttle (CLAUDE.md, the hook receiver's doorbell).
 */
async function _lastResort(reason, owner) {
  // The platform's slot for the sink's owner and for an alert nobody owns;
  // any other tenant's undelivered critical spends that tenant's own.
  try { await alertLastResort.fire(owner && !_isSinkOwner(owner) ? { reason, tenantId: owner.id } : { reason }); }
  catch (_) { console.error('[alerting] last-resort fire threw'); }
}

// ────────────────────────────────────────────────────────────
// Digest CTA buttons — per-group Acknowledge/Resolve links.
//
// Each shown digest group mints one /c/ CTA (ref/CTA_DESIGN.md) with two
// options whose plans call set_system_alert_status, `before` frozen to the
// group's latest row at digest time: a click days later clears exactly the
// rows this email reported (and older open ones in the group), never rows
// that arrived after it. Mints are su-attributed (ruled 2026-10-09) — the
// active SU is minted_by, so the SU kill switch covers these links.
//
// Best-effort at every level: the alerter must never fail, or even lose a
// digest, because its decoration failed — any error here renders the block
// without buttons. A digest whose SEND fails leaves its minted links orphaned
// until the next sweep re-mints; they expire on their own (DIGEST_CTA_TIMEOUT).
// ────────────────────────────────────────────────────────────

const DIGEST_CTA_TIMEOUT  = '7d'; // explicit — the repeatable default is 30d
const DIGEST_CTA_MAX_USES = 4;    // ack now, resolve later, room for a retry

/**
 * The active SU's user id, or null (then buttons are skipped). Filtered
 * through auth.superuser.rowIsSuperuser — the single source of truth for
 * "SU" on a DB row (roles SET + legacy user_auth string until A2b) — rather
 * than duplicating its literals here. users is a tiny table.
 */
async function _activeSuUserId(db) {
  try {
    const { rowIsSuperuser } = require('./auth.superuser');
    const [rows] = await db.query('SELECT `user`, user_auth, roles FROM users');
    const su = (rows || []).find(u => rowIsSuperuser(u));
    return su ? Number(su.user) : null;
  } catch (err) {
    console.error('[alerting] SU lookup for digest CTA failed:', err.message);
    return null;
  }
}

/**
 * Mint one group's Acknowledge/Resolve CTA. Returns { ackUrl, resolveUrl }
 * or null. NEVER throws. Used by the digest (kind='digest', per shown group)
 * and by alert()'s critical immediate email (kind='critical', count 1);
 * `kind` feeds the link name and the acked_by attribution (`email-<kind>`).
 */
async function _mintAlertCta(db, { groupKey, count, latestCreatedAt, kind = 'digest' }, suUserId) {
  try {
    const ctaService = require('../services/ctaService'); // lazy — circular-dep safety convention
    const ctaLinks = require('./ctaLinks');
    const before = new Date(latestCreatedAt).toISOString();
    const plan = (action) => [{
      fn: 'set_system_alert_status',
      params: { action, group_key: groupKey, before, by: `email-${kind}` },
    }];
    const receipt = await ctaService.mintCta(db, {
      name: `${kind} ${groupKey}`.slice(0, 120),
      prompt:
        `${kind === 'critical' ? 'Critical alert' : 'Failure digest'} — alert group "${groupKey}" ` +
        `(${count} new failure(s), latest ${before}).\n` +
        `Acknowledge clears it from the open-alerts banner; Resolve marks it handled. ` +
        `Only this email's rows (and older open ones in the group) are touched — ` +
        `new failures will still alert.`,
      options: [
        { value: 'ack',     label: 'Acknowledge', plan: plan('ack') },
        { value: 'resolve', label: 'Resolve',     plan: plan('resolve') },
      ],
      mode: 'repeatable',
      max_uses: DIGEST_CTA_MAX_USES,
      timeout: DIGEST_CTA_TIMEOUT,
      protection: 'none',
      mint_source: 'su',
      minted_by: suUserId,
    });
    const { urls } = ctaLinks.ctaUrls(receipt.token, receipt.options);
    return { ackUrl: urls.ack, resolveUrl: urls.resolve };
  } catch (err) {
    console.error(`[alerting] ${kind} CTA mint for ${groupKey} failed:`, err.message);
    return null;
  }
}

/** The compact button row appended to a group block, or '' . */
function _digestCtaButtonsHtml(links) {
  if (!links || !links.ackUrl || !links.resolveUrl) return '';
  return `
            <div style="margin-top:10px">
              <a href="${_esc(links.ackUrl)}" style="display:inline-block;padding:6px 14px;border:1px solid #d1d5db;border-radius:5px;font-size:12px;font-weight:600;color:#374151;text-decoration:none;margin-right:8px">Acknowledge</a>
              <a href="${_esc(links.resolveUrl)}" style="display:inline-block;padding:6px 14px;background:#059669;border:1px solid #059669;border-radius:5px;font-size:12px;font-weight:600;color:#ffffff;text-decoration:none">Resolve</a>
            </div>`;
}

// ────────────────────────────────────────────────────────────
// alert() — single-alert recorder
// ────────────────────────────────────────────────────────────

/**
 * Record one alert. Fire-and-forget contract: NEVER throws.
 *
 * @param {object} db
 * @param {object} o
 *   source, kind, group_key, title         required
 *   severity                               'info'|'warning'|'error'|'critical' (default 'error')
 *   message, context, ref_table, ref_id    optional
 *   dedup_key                              optional; INSERT IGNORE when set
 */
async function alert(db, o = {}) {
  const severity = SEVERITY_RANK[o.severity] != null ? o.severity : 'error';
  let channelsAnswered = false;   // email and SMS have both had their say (step 3)
  let owner = null;               // the tenant the critical is delivered as (step 3)
  let insertId = null;
  let inserted = false;
  let insertError = null;

  // 1. Insert the row. (INSERT IGNORE when dedup_key provided — duplicate
  //    dedup_key is a silent no-op, affectedRows 0.)
  try {
    if (!o.source || !o.kind || !o.group_key || !o.title) {
      throw new Error('alert() requires source, kind, group_key, title');
    }
    const verb = o.dedup_key ? 'INSERT IGNORE' : 'INSERT';
    const [r] = await db.query(
      `${verb} INTO system_alerts
         (source, kind, group_key, severity, title, message, context, ref_table, ref_id, dedup_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        o.source, o.kind, o.group_key, severity,
        _trunc(o.title, 500), _trunc(o.message),
        o.context != null ? JSON.stringify(o.context) : null,
        o.ref_table ?? null, o.ref_id ?? null, o.dedup_key ?? null,
      ]
    );
    inserted = r.affectedRows > 0;
    insertId = inserted ? r.insertId : null;
  } catch (err) {
    insertError = err;
    console.error('[alerting] alert() insert failed:', err.message);
  }

  // 2. Upsert alert_state (only when a row was actually recorded — dedup
  //    re-reads must not inflate occurrence_count).
  try {
    if (inserted) {
      await db.query(
        `INSERT INTO alert_state (group_key, first_seen, last_seen, occurrence_count)
         VALUES (?, NOW(), NOW(), 1)
         ON DUPLICATE KEY UPDATE last_seen = NOW(), occurrence_count = occurrence_count + 1`,
        [o.group_key]
      );
    }
  } catch (err) {
    console.error('[alerting] alert() state upsert failed:', err.message);
  }

  // 3. Critical → attempt immediate delivery, throttled to once/hour per group.
  //    Email, then SMS; neither delivered → the last-resort webhook
  //    (lib/alertLastResort.js), as is a throw before both had answered.
  //    Throttled / deduped criticals attempt nothing, so never reach it.
  //    Partial-DB-failure best effort: if the system_alerts INSERT itself
  //    threw, still ATTEMPT the direct email before swallowing. (Known
  //    limitation: total DB death also kills emailService's credential
  //    lookup, so this only helps partial failures — e.g. system_alerts
  //    corrupt/locked while the rest of the DB answers. Total DB death is
  //    what the last-resort webhook is for: it reads no database.)
  try {
    if (severity !== 'critical') return;
    if (!inserted && !insertError) return; // duplicate dedup_key — already alerted on the first insert

    let throttled = false;
    if (!insertError) {
      try {
        const [[st]] = await db.query(
          'SELECT last_alerted_at FROM alert_state WHERE group_key = ?', [o.group_key]
        );
        throttled = !!(st?.last_alerted_at &&
          (Date.now() - new Date(st.last_alerted_at).getTime()) < 60 * 60 * 1000);
      } catch (err) {
        console.error('[alerting] throttle check failed (sending anyway):', err.message);
      }
    }
    if (throttled) return;

    // From here on delivery reads settings beside the handle: as the handle's
    // owner, whatever tenant the caller is in (the header). No owner: thrown,
    // and the catch below pages the last resort.
    owner = _ownerOf(db, 'alerting.alert');
    await _asOwner(owner, async () => {

    // Ack/Resolve buttons — the digest's per-group CTA (see _mintAlertCta),
    // kind='critical'. Only when a real row exists: its created_at, read
    // back from the DB, is the exact `before` cutoff (never this process's
    // clock against the DB's NOW()). Best-effort at every level — a failed
    // mint costs the buttons, never the critical page.
    let buttons = '';
    if (inserted && insertId) {
      try {
        const [[row]] = await db.query(
          'SELECT created_at FROM system_alerts WHERE id = ?', [insertId]
        );
        const suUserId = row ? await _activeSuUserId(db) : null;
        if (row && suUserId != null) {
          const links = await _mintAlertCta(db, {
            groupKey: o.group_key, count: 1, latestCreatedAt: row.created_at, kind: 'critical',
          }, suUserId);
          buttons = _digestCtaButtonsHtml(links);
        }
      } catch (err) {
        console.error('[alerting] critical CTA mint failed:', err.message);
      }
    }

    const subject = `[YisraCase] CRITICAL: ${o.title}`;
    // The run behind a critical alert (a runaway loop is one), as a link —
    // this email is stamped digested on delivery, so the digest's link would
    // never follow it (AUTO_UI S1b, review r1).
    const runLink = _rowRunLink({ source: o.source, context: o.context, ref_table: o.ref_table, ref_id: o.ref_id });
    const html = `
      <div style="font-family:Arial,Helvetica,sans-serif;max-width:640px">
        <h2 style="margin:0 0 8px;font-size:20px;color:#b91c1c">🚨 ${_esc(o.title)}</h2>
        <p style="margin:0 0 6px;font-size:13px;color:#6b7280">
          source: <strong>${_esc(o.source)}</strong> · kind: <strong>${_esc(o.kind)}</strong> · group: <strong>${_esc(o.group_key)}</strong>
        </p>
        ${o.message ? `<div style="margin:12px 0;padding:12px 14px;background:#fef2f2;border-left:3px solid #dc2626;border-radius:4px;font-size:13px;color:#374151;white-space:pre-wrap">${_esc(_trunc(o.message))}</div>` : ''}
        ${o.context ? `<pre style="margin:8px 0;padding:10px;background:#f9fafb;border-radius:4px;font-size:11px;color:#4b5563;overflow:auto">${_esc(JSON.stringify(o.context, null, 2))}</pre>` : ''}
        ${runLink ? `<p style="margin:8px 0 0;font-size:13px"><a href="${_esc(runLink)}" style="color:#4f46e5">Open the run in YisraCase</a></p>` : ''}${buttons}
        <p style="margin:14px 0 0;font-size:12px;color:#9ca3af">Sent immediately (critical). Recurring alerts for this group are throttled to once/hour; the rest ride the digest.${buttons ? ` Acknowledge/Resolve act on this alert and older open ones in its group (confirmation page before anything runs); links expire in ${DIGEST_CTA_TIMEOUT}.` : ''}</p>
      </div>`;

    let delivered = await sendAlertEmail(db, { subject, html });
    if (!delivered) {
      delivered = await smsFallback(db, `YisraCase CRITICAL: ${_trunc(o.title, 120)} (${o.group_key})`);
    }
    channelsAnswered = true;
    // Neither channel delivered (an SMS skipped for no number / no line counts
    // as not delivered) → the last-resort webhook, awaited (its own bound).
    if (!delivered) await _lastResort('email_and_sms_failed', owner);

    // On SUCCESSFUL immediate delivery: digest must not re-mail it, and the
    // throttle window starts now.
    if (delivered && !insertError) {
      if (insertId) {
        await db.query('UPDATE system_alerts SET digested_at = NOW() WHERE id = ?', [insertId])
          .catch(err => console.error('[alerting] digested_at stamp failed:', err.message));
      }
      await db.query(
        `INSERT INTO alert_state (group_key, first_seen, last_seen, occurrence_count, last_alerted_at)
         VALUES (?, NOW(), NOW(), 1, NOW())
         ON DUPLICATE KEY UPDATE last_alerted_at = NOW()`,
        [o.group_key]
      ).catch(err => console.error('[alerting] last_alerted_at stamp failed:', err.message));
    }

    });   // _asOwner
  } catch (err) {
    console.error('[alerting] alert() critical-delivery path failed:', err.message);
    // Thrown before email and SMS had both answered: nothing may have gone
    // out. After they answered, the page (or the last resort) already went.
    if (severity === 'critical' && !channelsAnswered) await _lastResort('delivery_path_threw', owner);
  }
}

// ────────────────────────────────────────────────────────────
// Phase A — source scanners.
//
// Each scanner returns { count, rows, watermark } where rows are candidate
// system_alerts inserts (with dedup_key) and watermark is the new value for
// its key, or undefined when nothing moved. Scanners only SELECT — the sweep
// inserts (or, in dry_run, just counts). All stream scans ORDER BY id with a
// LIMIT so a pathological backlog drains across runs instead of OOMing one.
// ────────────────────────────────────────────────────────────

/**
 * The run behind a digest row, as a staff-shell link (lib/deepLinks.js;
 * AUTO_UI S1b) — or null, and the block carries no link line. Reads the ids
 * the scanners stored in the row's context (a JSON column: mysql2 hands back
 * an object or a string) and, for the state checks, the row's own ref.
 * Sources and ids: the _scan* / _scanStuck* functions below.
 */
function _rowRunLink(r) {
  let ctx = r.context;
  if (typeof ctx === 'string') { try { ctx = JSON.parse(ctx); } catch (_) { ctx = null; } }
  ctx = ctx && typeof ctx === 'object' ? ctx : {};
  const { automationLink } = require('./deepLinks');
  const refIf = (table) => (r.ref_table === table ? r.ref_id : null);
  switch (r.source) {
    case 'workflow':      return automationLink('workflow_execution', ctx.execution_id ?? refIf('workflow_executions'));
    case 'scheduled_job': return automationLink('scheduled_job', ctx.job_id);
    case 'sequence':      return automationLink('sequence_enrollment', ctx.enrollment_id ?? refIf('sequence_enrollments'));
    case 'hook':          return automationLink('hook_execution', refIf('hook_executions'));
    case 'email_ingest':  return automationLink('email_ingest_execution', ctx.execution_id ?? refIf('email_ingest_executions'));
    case 'phone_ingest':  return automationLink('phone_ingest_execution', ctx.execution_id ?? refIf('phone_ingest_executions'));
    default:              return null;
  }
}

function _streamRow(source, kind, refTable, refId, groupKey, severity, title, message, context) {
  return {
    source, kind, group_key: groupKey, severity,
    title: _trunc(title, 500),
    message: _trunc(message),
    context,
    ref_table: refTable, ref_id: refId,
    dedup_key: `${source}:${kind}:${refTable}:${refId}`,
  };
}

async function _scanWorkflows(db, wm) {
  const [rows] = await db.query(
    `SELECT s.id, s.workflow_execution_id, s.step_number, s.error_message, s.executed_at,
            e.workflow_id, e.status AS exec_status, w.name AS workflow_name
       FROM workflow_execution_steps s
       JOIN workflow_executions e ON e.id = s.workflow_execution_id
       JOIN workflows w ON w.id = e.workflow_id
      WHERE s.status = 'failed' AND s.id > ?
      ORDER BY s.id
      LIMIT ${STREAM_BATCH_LIMIT}`,
    [wm]
  );
  const out = rows.map(r => _streamRow(
    'workflow', 'step_failed', 'workflow_execution_steps', r.id,
    `workflow:${r.workflow_id}`,
    // error if the whole execution failed; warning for an ignore-policy step
    // failure inside a completed_with_errors/active execution.
    r.exec_status === 'failed' ? 'error' : 'warning',
    `Workflow ${r.workflow_id} (${r.workflow_name}) step ${r.step_number} failed`,
    r.error_message,
    { workflow_id: r.workflow_id, execution_id: r.workflow_execution_id,
      step_number: r.step_number, exec_status: r.exec_status }
  ));
  return { count: rows.length, rows: out,
    watermark: rows.length ? rows[rows.length - 1].id : undefined };
}

async function _scanScheduledJobs(db, wm) {
  // FINALS ONLY: recurring jobs never rest at status='failed' (they
  // reschedule to pending after exhausting attempts) — the
  // attempt >= max_attempts clause catches recurring cycle finals;
  // j.status='failed' catches one-time finals. Mid-retry attempts excluded.
  //
  // SELF-EXCLUSION via JSON_EXTRACT (not LIKE): scheduled_jobs.data is a
  // verified {type, function_name, params} JSON shape, so the typed extract
  // is exact; a LIKE '%run_error_sweep%' would false-positive on any job
  // whose params merely mention the string.
  const [rows] = await db.query(
    `SELECT r.id, r.job_id, r.attempt, r.error_message, r.executed_at,
            j.name AS job_name, j.status AS job_status, j.max_attempts
       FROM job_results r
       JOIN scheduled_jobs j ON j.id = r.job_id
      WHERE r.status = 'failed' AND r.id > ?
        AND (j.status = 'failed' OR r.attempt >= j.max_attempts)
        AND COALESCE(JSON_UNQUOTE(JSON_EXTRACT(j.data, '$.function_name')), '') <> 'run_error_sweep'
      ORDER BY r.id
      LIMIT ${STREAM_BATCH_LIMIT}`,
    [wm]
  );
  // Watermark must advance past EVERY failed row scanned (including excluded
  // mid-retry rows) or they'd be re-read forever. Simplest correct watermark:
  // max(job_results.id) among status='failed' rows <= the batch ceiling. We
  // take max id from the unfiltered failed stream in the same window.
  const [[mx]] = await db.query(
    `SELECT MAX(id) AS m FROM (
       SELECT id FROM job_results WHERE status='failed' AND id > ? ORDER BY id LIMIT ${STREAM_BATCH_LIMIT}
     ) t`,
    [wm]
  );
  const out = rows.map(r => _streamRow(
    'scheduled_job', 'job_failed', 'job_results', r.id,
    `job:${r.job_id}`, 'error',
    `Job ${r.job_id} (${r.job_name}) failed (attempt ${r.attempt}/${r.max_attempts})`,
    r.error_message,
    { job_id: r.job_id, attempt: r.attempt, max_attempts: r.max_attempts, job_status: r.job_status }
  ));
  return { count: rows.length, rows: out,
    watermark: mx?.m != null ? Number(mx.m) : undefined };
}

async function _scanSequences(db, wm) {
  // sequence_step_log 'failed' rows are FINALS (verified: sequenceEngine
  // retries in an in-memory loop and calls logStep('failed') exactly once,
  // after retries are exhausted) — no per-attempt filtering needed.
  // sequence identity = sequence_enrollments.template_id (there is no
  // sequence_id column; templates ARE the sequences).
  const [rows] = await db.query(
    `SELECT l.id, l.enrollment_id, l.step_number, l.error_message, l.executed_at,
            en.template_id, t.name AS template_name
       FROM sequence_step_log l
       JOIN sequence_enrollments en ON en.id = l.enrollment_id
       LEFT JOIN sequence_templates t ON t.id = en.template_id
      WHERE l.status = 'failed' AND l.id > ?
      ORDER BY l.id
      LIMIT ${STREAM_BATCH_LIMIT}`,
    [wm]
  );
  const out = rows.map(r => _streamRow(
    'sequence', 'step_failed', 'sequence_step_log', r.id,
    `sequence:${r.template_id}`, 'error',
    `Sequence ${r.template_id} (${r.template_name || 'unknown'}) step ${r.step_number} failed (enrollment ${r.enrollment_id})`,
    r.error_message,
    { template_id: r.template_id, enrollment_id: r.enrollment_id, step_number: r.step_number }
  ));
  return { count: rows.length, rows: out,
    watermark: rows.length ? rows[rows.length - 1].id : undefined };
}

// Severity of a failed/partial hook execution (CLAUDE.md alert severity
// convention). A failure whose EVERY cause is GUEST_CODE_BUSY — a code
// transform that got no sandbox slot in time (hookService tags the error
// "[GUEST_CODE_BUSY]") — is a warning: transient, replayable, and already
// alerted by guestCode itself as `guest_code_saturated:hooks`, which owns the
// escalation (warning, then error on a repeat within 30 min). An error here
// too would page twice for one burst. Anything else — a body that throws,
// loops, returns a non-object, a target that broke — stays an error.
// A hook-level PARTIAL mapping's rule errors ("Rule 2 (→ x): …", hookMapper)
// ride in front of the target errors on a partial/failed row; they are
// warnings beside a usable output, not causes, so they do not count — unless
// nothing else is left (an all-broken mapper IS the failure: error).
const _MAPPER_RULE_WARNING = /^Rule \d+(?: \(→ [^)]*\))?: /;
function _hookExecutionSeverity(error) {
  const parts = String(error || '').split('; ').filter(Boolean);
  const causes = parts.filter((p) => !_MAPPER_RULE_WARNING.test(p));
  return causes.length && causes.every((p) => p.includes('[GUEST_CODE_BUSY]')) ? 'warning' : 'error';
}

async function _scanHooks(db, wm) {
  const [rows] = await db.query(
    `SELECT id, hook_id, slug, status, error, created_at
       FROM hook_executions
      WHERE status IN ('failed','partial') AND id > ?
      ORDER BY id
      LIMIT ${STREAM_BATCH_LIMIT}`,
    [wm]
  );
  const out = rows.map(r => _streamRow(
    'hook', 'delivery_failed', 'hook_executions', r.id,
    `hook:${r.slug}`, _hookExecutionSeverity(r.error),
    `Hook '${r.slug}' delivery ${r.status}`,
    r.error,
    { hook_id: r.hook_id, slug: r.slug, status: r.status }
  ));
  return { count: rows.length, rows: out,
    watermark: rows.length ? rows[rows.length - 1].id : undefined };
}

/**
 * Summarize failed Layer-3 action outcomes from an executions metadata JSON.
 * Verified shape (identical in email + phone pipelines —
 * emailIngestService._buildMetadata / phoneIngestService._buildMetadata):
 *   metadata.action_outcomes = [{ rule_id, rule_action_id, action_type,
 *                                 status:'success'|'failed'
 *                                       |'skipped_test_envelope',
 *                                 error?, result? }]
 *
 * THREE entry shapes now reach this function, all counted identically by the
 * action_failure_count generated column:
 *   real action  { rule_id:N,    rule_action_id:N,    action_type:<dispatchable> }
 *   transform    { rule_id:N,    rule_action_id:null, action_type:'transform' }      T6/F-3
 *   evaluator    { rule_id:null, rule_action_id:null, action_type:'rule_evaluation' } T7/F-8
 * The null ids are meaningful, not missing data: a failed transform skips the
 * whole action set (no single action to blame), and a thrown evaluator never
 * matched a rule at all. _describeOutcome renders each without printing
 * "null" at a reader.
 */
function _describeOutcome(f) {
  const where = f.rule_id != null
    ? (f.rule_action_id != null ? `rule ${f.rule_id} action ${f.rule_action_id}`
                                : `rule ${f.rule_id}`)
    : 'layer 3';
  return `${where} (${f.action_type}): ${f.error || 'failed'}`;
}
function _failedOutcomes(metadata) {
  let m = metadata;
  if (typeof m === 'string') { try { m = JSON.parse(m); } catch { return []; } }
  const arr = m?.action_outcomes;
  if (!Array.isArray(arr)) return [];
  return arr.filter(a => a && a.status === 'failed');
}

async function _scanEmailIngest(db, wm) {
  // action_failure_count is T2's indexed VIRTUAL generated column
  // (ref/migrations/2026-08-19_ingest_action_failure_count.sql). Using it
  // instead of a JSON_SEARCH predicate keeps ONE definition of "a failed
  // outcome" (the column expression) and lets the optimizer use
  // idx_action_failures — observed as an index_merge sort_union with
  // idx_status_created on a cold/backlogged watermark, or a PRIMARY range when
  // `id > ?` is already tiny. _failedOutcomes() below still parses metadata for
  // the alert BODY; only the row-selection predicate keys off the column.
  const [rows] = await db.query(
    `SELECT id, source_id, message_id, status, error, metadata, remote_ip, created_at
       FROM email_ingest_executions
      WHERE id > ?
        AND (status IN ('error','auth_failed','validation_failed')
             OR action_failure_count > 0)
      ORDER BY id
      LIMIT ${STREAM_BATCH_LIMIT}`,
    [wm]
  );
  const out = rows.map(r => {
    const errorStatuses = ['error', 'auth_failed', 'validation_failed'];
    const failed = _failedOutcomes(r.metadata);
    // ONE row per execution: status-kind wins when status is in the error
    // set; otherwise (clean status, failed action) → action_failed.
    const kind = errorStatuses.includes(r.status) ? r.status : 'action_failed';

    let title, message, context;
    if (kind === 'auth_failed') {
      // 'missing key' vs 'unknown key' is stored verbatim in `error` by
      // routes/api.emailIngest.js. "unknown key from a consistent IP" is the
      // broken-GAS-forwarder signature — surface the distinction.
      const keyState = r.error || 'unknown';
      title = `Email ingest auth failed (${keyState}) from ${r.remote_ip || 'unknown IP'}`;
      message = `${keyState} — remote_ip ${r.remote_ip || 'unknown'}`;
      context = { remote_ip: r.remote_ip, key_state: keyState, execution_id: r.id };
    } else if (kind === 'action_failed') {
      const summ = failed.map(_describeOutcome).join('; ');
      // 'failure(s)' not 'action(s)': the set now includes transform
      // (T6/F-3) and evaluator (T7/F-8) entries, which are not actions.
      // `kind` stays 'action_failed' — it feeds dedup_key and group_key,
      // and renaming it would orphan every existing alert row.
      title = `Email ingest: ${failed.length} Layer-3 failure(s) (execution ${r.id})`;
      message = summ;
      context = { execution_id: r.id, source_id: r.source_id, message_id: r.message_id,
                  failed_actions: failed.map(f => ({ rule_id: f.rule_id, rule_action_id: f.rule_action_id,
                    action_type: f.action_type, error: f.error || null })) };
    } else {
      title = `Email ingest execution ${r.id} ${kind}`;
      message = r.error;
      context = { execution_id: r.id, source_id: r.source_id, message_id: r.message_id,
                  remote_ip: r.remote_ip, ...(failed.length ? { also_failed_actions: failed.length } : {}) };
    }
    return _streamRow('email_ingest', kind, 'email_ingest_executions', r.id,
      `email_ingest:${kind}`, 'error', title, message, context);
  });
  return { count: rows.length, rows: out,
    watermark: rows.length ? rows[rows.length - 1].id : undefined };
}

async function _scanPhoneIngest(db, wm) {
  // Phone metadata shape verified separately — phoneIngestService._buildMetadata
  // and phoneIngestRuleService._dispatchAction are line-identical to email's
  // (same action_outcomes entry shape). Statuses differ: phone is
  // logged|suppressed|error|duplicate ('duplicate' added by MTH-2 — a true
  // provider redelivery; Layer 2/3 skipped, metadata null, so it can never
  // carry a failed outcome and needs no predicate here).
  //
  // action_failure_count predicate: same rationale as _scanEmailIngest —
  // single source of truth for "failed outcome" + idx_action_failures.
  const [rows] = await db.query(
    `SELECT id, event_log_id, status, error, metadata, created_at
       FROM phone_ingest_executions
      WHERE id > ?
        AND (status = 'error'
             OR action_failure_count > 0)
      ORDER BY id
      LIMIT ${STREAM_BATCH_LIMIT}`,
    [wm]
  );
  const out = rows.map(r => {
    const failed = _failedOutcomes(r.metadata);
    const kind = r.status === 'error' ? 'error' : 'action_failed';
    let title, message, context;
    if (kind === 'action_failed') {
      const summ = failed.map(_describeOutcome).join('; ');
      // 'failure(s)' not 'action(s)': the set now includes transform
      // (T6/F-3) and evaluator (T7/F-8) entries, which are not actions.
      // `kind` stays 'action_failed' — it feeds dedup_key and group_key,
      // and renaming it would orphan every existing alert row.
      title = `Phone ingest: ${failed.length} Layer-3 failure(s) (execution ${r.id})`;
      message = summ;
      context = { execution_id: r.id, event_log_id: r.event_log_id,
                  failed_actions: failed.map(f => ({ rule_id: f.rule_id, rule_action_id: f.rule_action_id,
                    action_type: f.action_type, error: f.error || null })) };
    } else {
      title = `Phone ingest execution ${r.id} error`;
      message = r.error;
      context = { execution_id: r.id, event_log_id: r.event_log_id,
                  ...(failed.length ? { also_failed_actions: failed.length } : {}) };
    }
    return _streamRow('phone_ingest', kind, 'phone_ingest_executions', r.id,
      `phone_ingest:${kind}`, 'error', title, message, context);
  });
  return { count: rows.length, rows: out,
    watermark: rows.length ? rows[rows.length - 1].id : undefined };
}

async function _scanCampaigns(db, wmSentAt) {
  // campaign_results rows are UPSERTED on retry — id watermarks unsafe.
  // Overlap-inclusive >= on sent_at is intentional: the dedup_key absorbs
  // boundary re-reads. Watermark = max(sent_at) seen (as 'YYYY-MM-DD HH:MM:SS').
  const [rows] = await db.query(
    `SELECT result_id, campaign_id, contact_id, status, error, sent_at
       FROM campaign_results
      WHERE status = 'failed' AND sent_at >= ?
      ORDER BY sent_at
      LIMIT ${STREAM_BATCH_LIMIT}`,
    [wmSentAt]
  );
  const out = rows.map(r => _streamRow(
    'campaign', 'send_failed', 'campaign_results', r.result_id,
    `campaign:${r.campaign_id}`, 'error',
    `Campaign ${r.campaign_id} send failed (contact ${r.contact_id})`,
    r.error,
    { campaign_id: r.campaign_id, contact_id: r.contact_id, result_id: r.result_id }
  ));
  let watermark;
  if (rows.length) {
    const maxTs = rows[rows.length - 1].sent_at;
    watermark = new Date(maxTs).toISOString().slice(0, 19).replace('T', ' ');
  }
  return { count: rows.length, rows: out, watermark };
}

/**
 * Stateful oauth source — open/close, dedup_key NULL.
 * OPEN: refresh_failed credential with no open alert row → one critical row.
 *   NOT routed through the immediate-send path — it rides this sweep's digest
 *   at the top (critical-first ordering).
 * CLOSE: any open oauth row whose group_key doesn't match a currently-
 *   refresh_failed credential gets resolved — covers both recovered AND
 *   deleted credentials in one pass.
 */
async function _scanOauth(db, dryRun) {
  const [failing] = await db.query(
    `SELECT id, name, oauth_last_error, oauth_last_error_at
       FROM credentials
      WHERE type = 'oauth2' AND oauth_status = 'refresh_failed'`
  );
  const [openRows] = await db.query(
    `SELECT id, group_key FROM system_alerts
      WHERE source = 'oauth' AND resolved_at IS NULL`
  );
  const openByGroup = new Map(openRows.map(r => [r.group_key, r.id]));
  const failingGroups = new Set(failing.map(c => `oauth:${c.id}`));

  const toOpen = failing.filter(c => !openByGroup.has(`oauth:${c.id}`));
  const toClose = openRows.filter(r => !failingGroups.has(r.group_key));

  let opened = 0, closed = 0;
  if (!dryRun) {
    for (const c of toOpen) {
      const gk = `oauth:${c.id}`;
      try {
        await db.query(
          `INSERT INTO system_alerts
             (source, kind, group_key, severity, title, message, context, ref_table, ref_id, dedup_key)
           VALUES ('oauth', 'refresh_failed', ?, 'critical', ?, ?, ?, 'credentials', ?, NULL)`,
          [
            gk,
            _trunc(`OAuth credential ${c.id} (${c.name}) refresh failed`, 500),
            _trunc(`oauth_last_error: ${c.oauth_last_error || '(none recorded)'}`),
            JSON.stringify({ credential_id: c.id, name: c.name,
              oauth_last_error_at: c.oauth_last_error_at }),
            c.id,
          ]
        );
        await db.query(
          `INSERT INTO alert_state (group_key, first_seen, last_seen, occurrence_count)
           VALUES (?, NOW(), NOW(), 1)
           ON DUPLICATE KEY UPDATE last_seen = NOW(), occurrence_count = occurrence_count + 1`,
          [gk]
        );
        opened++;
      } catch (err) {
        console.error(`[alerting] oauth open for ${gk} failed:`, err.message);
      }
    }
    if (toClose.length) {
      const [r] = await db.query(
        `UPDATE system_alerts SET resolved_at = NOW()
          WHERE source = 'oauth' AND resolved_at IS NULL AND group_key IN (?)`,
        [toClose.map(r => r.group_key)]
      );
      closed = r.affectedRows;
    }
  } else {
    opened = toOpen.length;
    closed = toClose.length;
  }
  return { opened, closed, failingCount: failing.length };
}

/**
 * Stateful stuck-execution source — open/close, dedup_key NULL.
 * Catches workflow executions that stopped moving but never reached a
 * terminal status — invisible to every stream scanner above (no row
 * anywhere says 'failed'):
 *   - 'processing' stale > STUCK_EXEC_MINUTES: recoverStuckJobs (1-min
 *     poll cadence, 15-min window) should have flipped it within ~16 min —
 *     if it's still 'processing', recovery itself is down or erroring.
 *   - 'active' stale with no pending/running workflow_resume job: zombie —
 *     the detached advance died and nothing will ever resume it (observed
 *     7×, 2026-03→2026-08: executions 16, 17, 850, 4850, 5060, 6702, 8336).
 *   - 'delayed' stale with no pending/running workflow_resume job:
 *     orphaned delay — its resume job was cancelled or lost.
 * 'held' is deliberate parking (capture slice) — excluded.
 * OPEN: stuck execution with no open alert row → one 'error' row per
 *   execution (rides this sweep's digest).
 * CLOSE: open row whose execution no longer matches the predicate —
 *   covers auto-resume success, manual remediation, and deletion.
 */
const STUCK_EXEC_MINUTES = 30;

// Workflow start-latency thresholds (see _scanStartLatency below).
// Start latency = workflow_executions.created_at → the EARLIEST executed_at
// of that execution's step_number = 1 row(s). Measured on live data
// 2026-08-01 → 08-22, split on the 2026-08-20 07:20:38 dispatch deploy that
// introduced a uniform 0–60s wait before the first step:
//     before   n=1586,   10 starts >20s  ( 0.6%),  max  55s
//     after    n= 197,  147 starts >20s  (74.6%),  max  61s
// Two orders of magnitude apart, so a plain rate-over-threshold separates
// them cleanly and no percentile function is warranted.
const START_LAT_BREACH_S   = 20;  // a start slower than this is a breach
const START_LAT_WINDOW_MIN = 60;  // trailing window. NB the sweep (job 867)
                                  // runs */15, so this window is evaluated
                                  // ~4x/hour with 75% overlap — overlap
                                  // smooths; stateful open/close can't flap.
const START_LAT_MIN_SAMPLE = 5;   // below this the rate is noise — skip entirely
const START_LAT_OPEN_PCT   = 25;  // open above this breach rate (0.6% vs 74.6%)

async function _scanStuckExecutions(db, dryRun) {
  const [stuck] = await db.query(
    `SELECT e.id, e.workflow_id, e.status, e.current_step_number,
            e.steps_executed_count, e.updated_at, w.name AS workflow_name
       FROM workflow_executions e
       LEFT JOIN workflows w ON w.id = e.workflow_id
      WHERE e.updated_at < NOW() - INTERVAL ${STUCK_EXEC_MINUTES} MINUTE
        AND (
             e.status = 'processing'
          OR (e.status IN ('active','delayed') AND NOT EXISTS (
                SELECT 1 FROM scheduled_jobs j
                 WHERE j.workflow_execution_id = e.id
                   AND j.type = 'workflow_resume'
                   AND j.status IN ('pending','running')))
        )
      LIMIT 200`
  );
  const [openRows] = await db.query(
    `SELECT id, group_key FROM system_alerts
      WHERE source = 'workflow' AND kind = 'execution_stuck' AND resolved_at IS NULL`
  );
  const openByGroup = new Map(openRows.map(r => [r.group_key, r.id]));
  const stuckGroups = new Set(stuck.map(e => `wf_exec_stuck:${e.id}`));

  const toOpen = stuck.filter(e => !openByGroup.has(`wf_exec_stuck:${e.id}`));
  const toClose = openRows.filter(r => !stuckGroups.has(r.group_key));

  let opened = 0, closed = 0;
  if (!dryRun) {
    for (const e of toOpen) {
      const gk = `wf_exec_stuck:${e.id}`;
      try {
        await db.query(
          `INSERT INTO system_alerts
             (source, kind, group_key, severity, title, message, context, ref_table, ref_id, dedup_key)
           VALUES ('workflow', 'execution_stuck', ?, 'error', ?, ?, ?, 'workflow_executions', ?, NULL)`,
          [
            gk,
            _trunc(`Workflow ${e.workflow_id} (${e.workflow_name || 'unknown'}) execution ${e.id} stuck at '${e.status}'`, 500),
            _trunc(
              `No progress since ${e.updated_at instanceof Date ? e.updated_at.toISOString() : e.updated_at}. ` +
              `${e.steps_executed_count ?? 0} step(s) executed, step pointer ${e.current_step_number ?? 'NULL'}. ` +
              `Needs triage: resume, or mark completed/cancelled.`
            ),
            JSON.stringify({
              execution_id: e.id, workflow_id: e.workflow_id,
              exec_status: e.status, current_step_number: e.current_step_number,
              steps_executed_count: e.steps_executed_count,
            }),
            e.id,
          ]
        );
        await db.query(
          `INSERT INTO alert_state (group_key, first_seen, last_seen, occurrence_count)
           VALUES (?, NOW(), NOW(), 1)
           ON DUPLICATE KEY UPDATE last_seen = NOW(), occurrence_count = occurrence_count + 1`,
          [gk]
        );
        opened++;
      } catch (err) {
        console.error(`[alerting] stuck-exec open for ${gk} failed:`, err.message);
      }
    }
    if (toClose.length) {
      const [r] = await db.query(
        `UPDATE system_alerts SET resolved_at = NOW()
          WHERE source = 'workflow' AND kind = 'execution_stuck' AND resolved_at IS NULL
            AND group_key IN (?)`,
        [toClose.map(r => r.group_key)]
      );
      closed = r.affectedRows;
    }
  } else {
    opened = toOpen.length;
    closed = toClose.length;
  }
  return { opened, closed, stuckCount: stuck.length };
}

/**
 * Stateful stuck-enrollment source — open/close, dedup_key NULL. The
 * sequence-side sibling of _scanStuckExecutions.
 *
 * A sequence enrollment is driven by exactly one scheduled_jobs row at a
 * time: executeStep inserts the NEXT step's job before its own job is marked
 * completed, so a healthy 'active' enrollment always has a pending or running
 * sequence_step job. 'active' with none is a WEDGE — nothing will ever send
 * again, and no row anywhere says 'failed':
 *   - scheduling the next step threw after the current step ran
 *     (sequenceEngine.safeAdvanceToNextStep catch — the May 2026 enrollment
 *     61 shape: step logged 'sent', job 'completed', no successor);
 *   - enrollment INSERTed but scheduling its first step threw
 *     (_enrollWithTemplate — the caller sees the error, the row stays);
 *   - a step's job failed before its action ran (executeStep threw on load).
 * _scanSequences cannot see the first two: they write no 'failed' log row.
 *
 * The repair is operator-driven (POST /sequences/enrollments/:id/recover —
 * the "Recover stuck enrollment" button), and recovery deliberately SKIPS
 * appointment reminders whose send time passed while the enrollment sat
 * wedged. How much gets skipped is therefore set by how fast someone finds
 * out — which, before this scan, was "when somebody happens to open the
 * enrollment".
 *
 * Idle clock (OPEN only): the newest of the enrollment's own updated_at and
 * its jobs' updated_at. The enrollment row alone is not a reliable clock —
 * the advance bumps it only if it gets as far as its current_step UPDATE, so
 * a wedge that throws earlier (or an executeStep early return:
 * step_not_found, template_version_row_missing) leaves updated_at at
 * whenever the wedging step was SCHEDULED, possibly a week ago. The job's
 * updated_at is written when that step's job is closed, i.e. at the wedge.
 * A row with no clock at all (both enrollment timestamps NULL — not a shape
 * the app writes) is reported rather than silently skipped.
 *
 * Severity 'error', not 'warning': nothing about a wedge is transient or
 * self-healing, and a warning never triggers a digest on its own.
 * OPEN: one row per enrollment that is wedged AND idle past the threshold.
 * CLOSE: on the wedge condition ALONE (no longer 'active', or it has a
 * pending/running step job again) — deliberately NOT on the idle clock.
 *   Two things bump the clock on an enrollment that is still wedged: a
 *   Recover that fails after scheduleFromStep's current_step UPDATE, and a
 *   migrate_in_flight publish (touches every active enrollment on the
 *   template). Closing on the open-query's result set would resolve the
 *   alert at that moment and re-open it 15 minutes later — a flap whose
 *   second email the per-group cooldown then holds back.
 * Closing also clears the group's cooldown (alert_state.last_alerted_at): a
 *   RE-wedge after a successful Recover is a new incident on the same
 *   group_key, and with recovery skipping reminders that pass in the
 *   meantime it must not wait out a 6-hour cooldown to be emailed.
 */
const STUCK_ENROLLMENT_MINUTES = 15;

async function _scanStuckEnrollments(db, dryRun) {
  const [stuck] = await db.query(
    `SELECT s.* FROM (
       SELECT e.id, e.template_id, e.contact_id, e.appt_id, e.current_step, e.total_steps,
              t.name AS template_name,
              GREATEST(
                COALESCE(e.updated_at, e.enrolled_at),
                COALESCE((SELECT MAX(j2.updated_at) FROM scheduled_jobs j2
                           WHERE j2.sequence_enrollment_id = e.id
                             AND j2.type = 'sequence_step'),
                         e.updated_at, e.enrolled_at)
              ) AS idle_since,
              (SELECT CONCAT(l.step_number, ' (', l.status, ')') FROM sequence_step_log l
                WHERE l.enrollment_id = e.id ORDER BY l.id DESC LIMIT 1) AS last_logged
         FROM sequence_enrollments e
         LEFT JOIN sequence_templates t ON t.id = e.template_id
        WHERE e.status = 'active'
          AND NOT EXISTS (
                SELECT 1 FROM scheduled_jobs j
                 WHERE j.sequence_enrollment_id = e.id
                   AND j.type = 'sequence_step'
                   AND j.status IN ('pending','running'))
     ) s
     WHERE (s.idle_since IS NULL
            OR s.idle_since < NOW() - INTERVAL ${STUCK_ENROLLMENT_MINUTES} MINUTE)
     ORDER BY s.id
     LIMIT 200`
  );
  const [openRows] = await db.query(
    `SELECT id, group_key FROM system_alerts
      WHERE source = 'sequence' AND kind = 'enrollment_stuck' AND resolved_at IS NULL`
  );
  const openByGroup = new Map(openRows.map(r => [r.group_key, r.id]));

  const toOpen = stuck.filter(e => !openByGroup.has(`seq_enr_stuck:${e.id}`));

  // CLOSE on the wedge condition alone — see the doc comment. An open row
  // stays open for as long as its enrollment is active with no live job,
  // whatever the idle clock says.
  let toClose = [];
  if (openRows.length) {
    const openIds = openRows
      .map(r => Number(String(r.group_key).split(':')[1]))
      .filter(n => Number.isInteger(n) && n > 0);
    const [stillWedged] = openIds.length
      ? await db.query(
          `SELECT e.id FROM sequence_enrollments e
            WHERE e.id IN (?)
              AND e.status = 'active'
              AND NOT EXISTS (
                    SELECT 1 FROM scheduled_jobs j
                     WHERE j.sequence_enrollment_id = e.id
                       AND j.type = 'sequence_step'
                       AND j.status IN ('pending','running'))`,
          [openIds]
        )
      : [[]];
    const stillGroups = new Set(stillWedged.map(e => `seq_enr_stuck:${e.id}`));
    toClose = openRows.filter(r => !stillGroups.has(r.group_key));
  }

  let opened = 0, closed = 0;
  if (!dryRun) {
    for (const e of toOpen) {
      const gk = `seq_enr_stuck:${e.id}`;
      try {
        await db.query(
          `INSERT INTO system_alerts
             (source, kind, group_key, severity, title, message, context, ref_table, ref_id, dedup_key)
           VALUES ('sequence', 'enrollment_stuck', ?, 'error', ?, ?, ?, 'sequence_enrollments', ?, NULL)`,
          [
            gk,
            _trunc(`Sequence ${e.template_id} (${e.template_name || 'unknown'}) enrollment ${e.id} stuck — active with no pending step`, 500),
            _trunc(
              `No pending or running step since ${_fmtTs(e.idle_since)}. ` +
              `Last logged step: ${e.last_logged || 'none'}; step pointer ${e.current_step ?? 'NULL'}/${e.total_steps ?? '?'}. ` +
              `Nothing more will send until it is recovered. Open the enrollment (contact #${e.contact_id} → Automations, ` +
              `or Sequences → Enrollments) and use "Recover stuck enrollment" — or cancel it.`
            ),
            JSON.stringify({
              enrollment_id: e.id, template_id: e.template_id, contact_id: e.contact_id,
              appt_id: e.appt_id ?? null, current_step: e.current_step, total_steps: e.total_steps,
            }),
            e.id,
          ]
        );
        await db.query(
          `INSERT INTO alert_state (group_key, first_seen, last_seen, occurrence_count)
           VALUES (?, NOW(), NOW(), 1)
           ON DUPLICATE KEY UPDATE last_seen = NOW(), occurrence_count = occurrence_count + 1`,
          [gk]
        );
        opened++;
      } catch (err) {
        console.error(`[alerting] stuck-enrollment open for ${gk} failed:`, err.message);
      }
    }
    if (toClose.length) {
      const closeKeys = toClose.map(r => r.group_key);
      const [r] = await db.query(
        `UPDATE system_alerts SET resolved_at = NOW()
          WHERE source = 'sequence' AND kind = 'enrollment_stuck' AND resolved_at IS NULL
            AND group_key IN (?)`,
        [closeKeys]
      );
      closed = r.affectedRows;
      // Fresh cooldown for the next incident on these enrollments.
      try {
        await db.query(
          `UPDATE alert_state SET last_alerted_at = NULL WHERE group_key IN (?)`,
          [closeKeys]
        );
      } catch (err) {
        console.error('[alerting] stuck-enrollment cooldown reset failed:', err.message);
      }
    }
  } else {
    opened = toOpen.length;
    closed = toClose.length;
  }
  return { opened, closed, stuckCount: stuck.length };
}

/**
 * Stateful start-latency source — open/close, dedup_key NULL.
 *
 * WHY THIS EXISTS: on 2026-08-20 a dispatch change added a uniform 0–60s
 * wait before hook-started workflows ran their first step. It went unnoticed
 * for ~36 hours and surfaced only as a stale Clio 2FA code two layers
 * downstream. The regression was plainly visible in this data the whole
 * time — nothing was looking at it. This scanner looks at it.
 *
 * METRIC: per execution, created_at → MIN(executed_at) across its
 * step_number = 1 rows, over a trailing START_LAT_WINDOW_MIN window.
 * Three details in that query are load-bearing:
 *
 *   MIN(), not a bare join. A step 1 that fails and retries writes a SECOND
 *   step_number = 1 row rather than updating the first (live proof:
 *   execution 9609 — row 41414 failed at +9s, row 41427 succeeded at
 *   +2518s). A bare join both double-counts the denominator and scores the
 *   RETRY as a slow start; that one row is the entire difference between a
 *   2518s and a 55s pre-deploy maximum. Step failure/retry is
 *   _scanWorkflows' job, not this one's.
 *
 *   executed_at IS NOT NULL on the join. An execution in flight, or one
 *   that never started at all, contributes to NEITHER numerator nor
 *   denominator — it cannot be scored as a zero-latency start, and it
 *   cannot be scored as a breach.
 *
 *   GREATEST(diff, 0). A negative diff is a clock artifact or a backdated
 *   created_at, never evidence of slowness. Clamping keeps the row in the
 *   denominator without letting it score as a breach; dropping it instead
 *   would quietly shrink the sample during exactly the sort of
 *   infrastructure incident this exists to catch. (0 observed since
 *   2026-08-01.)
 *
 * SEVERITY IS 'error', DELIBERATELY. Phase B sends email only when an
 * eligible group meets alert_email_min_severity (default 'error');
 * sub-threshold groups piggyback on someone else's digest but never trigger
 * one alone. A 'warning' here could therefore sit unread for days waiting
 * for an unrelated error to ride in on — the precise failure this scanner
 * exists to prevent.
 *
 * ONE GLOBAL GROUP, not one per workflow. The failure mode is systemic (a
 * shared dispatch path), so per-workflow rows would fire several at once
 * and all say the same thing. The per-workflow breakdown rides in context.
 *
 * OPEN:  breach rate > START_LAT_OPEN_PCT with no open row → one 'error' row.
 * CLOSE: an open row on a later sweep where the rate is back under the bar.
 *
 * BLIND SPOT (documented, not accidental): if dispatch dies COMPLETELY, no
 * execution ever gets a step-1 row, sampleSize is 0, and this scanner stays
 * silent — total failure is indistinguishable here from a quiet night. That
 * case belongs to _scanStuckExecutions, which covers 'processing' /
 * 'active' / 'delayed' but NOT 'pending' — so a dispatcher that never picks
 * anything up at all is presently unwatched by either. Flagged, not fixed
 * here.
 */
const START_LAT_GROUP_KEY = 'wf_start_latency:global';

async function _scanStartLatency(db, dryRun) {
  const [perWf] = await db.query(
    `SELECT t.workflow_id,
            COALESCE(w.name, CONCAT('workflow ', t.workflow_id)) AS workflow_name,
            COUNT(*)                           AS n,
            SUM(t.lat > ${START_LAT_BREACH_S}) AS breaches,
            ROUND(AVG(t.lat), 1)               AS avg_s,
            MAX(t.lat)                         AS max_s
       FROM (
         SELECT e.id, e.workflow_id,
                GREATEST(TIMESTAMPDIFF(SECOND, e.created_at, MIN(s.executed_at)), 0) AS lat
           FROM workflow_executions e
           JOIN workflow_execution_steps s
             ON s.workflow_execution_id = e.id
            AND s.step_number = 1
            AND s.executed_at IS NOT NULL
          WHERE e.created_at >= NOW() - INTERVAL ${START_LAT_WINDOW_MIN} MINUTE
          GROUP BY e.id, e.workflow_id
       ) t
       LEFT JOIN workflows w ON w.id = t.workflow_id
      GROUP BY t.workflow_id, w.name
      ORDER BY breaches DESC, n DESC`
  );

  const byWorkflow = (perWf || []).map(r => ({
    workflow_id:   r.workflow_id,
    workflow_name: r.workflow_name,
    n:             Number(r.n)        || 0,
    breaches:      Number(r.breaches) || 0,
    avg_s:         Number(r.avg_s)    || 0,
    max_s:         Number(r.max_s)    || 0,
  }));
  const sampleSize = byWorkflow.reduce((a, r) => a + r.n, 0);
  const breaches   = byWorkflow.reduce((a, r) => a + r.breaches, 0);

  const [openRows] = await db.query(
    `SELECT id FROM system_alerts
      WHERE source = 'workflow' AND kind = 'start_latency'
        AND group_key = ? AND resolved_at IS NULL`,
    [START_LAT_GROUP_KEY]
  );
  const isOpen = (openRows || []).length > 0;

  // QUIET-HOUR GATE — below the sample floor we do NOTHING: no open, and no
  // close either. CHOSE SKIP OVER CLOSE. A window holding two starts is not
  // evidence that latency is healthy, so resolving on one would let a live
  // regression clear itself at 03:00 and go quiet. Concretely: on
  // 2026-08-20 the hourly sample fell below 5 seven times while the
  // regression was active — closing on those would have flapped this alert
  // open and shut five separate times instead of opening once and staying
  // open until the fix landed.
  if (sampleSize < START_LAT_MIN_SAMPLE) {
    return {
      opened: 0, closed: 0, breachRate: null, sampleSize,
      breaches, skipped: 'below_min_sample', alreadyOpen: isOpen,
    };
  }

  const breachRate = breaches / sampleSize;
  const pct        = Math.round(breachRate * 100);
  const degraded   = pct > START_LAT_OPEN_PCT;

  let opened = 0, closed = 0;

  if (degraded && !isOpen) {
    if (dryRun) {
      opened = 1;
    } else {
      try {
        const shown = byWorkflow.filter(r => r.breaches > 0).slice(0, 5);
        const more  = byWorkflow.filter(r => r.breaches > 0).length - shown.length;
        await db.query(
          `INSERT INTO system_alerts
             (source, kind, group_key, severity, title, message, context, ref_table, ref_id, dedup_key)
           VALUES ('workflow', 'start_latency', ?, 'error', ?, ?, ?, NULL, NULL, NULL)`,
          [
            START_LAT_GROUP_KEY,
            _trunc(
              `Workflow start latency degraded — ${pct}% of starts over ` +
              `${START_LAT_BREACH_S}s in the last hour (n=${sampleSize})`, 500),
            _trunc(
              `${breaches} of ${sampleSize} workflow start(s) in the last ` +
              `${START_LAT_WINDOW_MIN}min exceeded ${START_LAT_BREACH_S}s from execution ` +
              `creation to first step. Baseline is under 1%.\nPer workflow:\n` +
              shown.map(r =>
                `  #${r.workflow_id} ${r.workflow_name}: ${r.breaches}/${r.n} over, ` +
                `avg ${r.avg_s}s max ${r.max_s}s`).join('\n') +
              (more > 0 ? `\n  …and ${more} more` : '') +
              `\nLook at the dispatch path that starts step 1, not the workflows.`
            ),
            JSON.stringify({
              window_minutes:     START_LAT_WINDOW_MIN,
              window_start:       new Date(Date.now() - START_LAT_WINDOW_MIN * 60000).toISOString(),
              window_end:         new Date().toISOString(),
              breach_threshold_s: START_LAT_BREACH_S,
              open_threshold_pct: START_LAT_OPEN_PCT,
              sample_size:        sampleSize,
              breaches,
              breach_rate:        Number(breachRate.toFixed(3)),
              by_workflow:        byWorkflow,
            }),
          ]
        );
        await db.query(
          `INSERT INTO alert_state (group_key, first_seen, last_seen, occurrence_count)
           VALUES (?, NOW(), NOW(), 1)
           ON DUPLICATE KEY UPDATE last_seen = NOW(), occurrence_count = occurrence_count + 1`,
          [START_LAT_GROUP_KEY]
        );
        opened = 1;
      } catch (err) {
        console.error(`[alerting] start-latency open for ${START_LAT_GROUP_KEY} failed:`, err.message);
      }
    }
  } else if (!degraded && isOpen) {
    if (dryRun) {
      closed = openRows.length;
    } else {
      const [r] = await db.query(
        `UPDATE system_alerts SET resolved_at = NOW()
          WHERE source = 'workflow' AND kind = 'start_latency'
            AND group_key = ? AND resolved_at IS NULL`,
        [START_LAT_GROUP_KEY]
      );
      closed = r.affectedRows;
    }
  }

  return {
    opened, closed,
    breachRate: Number(breachRate.toFixed(3)),
    sampleSize, breaches,
  };
}

// ────────────────────────────────────────────────────────────
// runErrorSweep
// ────────────────────────────────────────────────────────────

/**
 * A tenant's digest is held because its zone is not known (closedNow): one
 * row a day on the PLATFORM sink — a code and the tenant's id, no text of the
 * tenant's. A zone that was only not read yet is a warning (it mends itself);
 * one that is not set is an error. Never throws.
 */
async function _tellPlatformDigestHeld(owner, code) {
  try {
    await alert(require('./platformDb').platformDb(), {   // lazy require (platformDb requires tenantDb, which raises through this file)
      source: 'app',
      kind: 'tenant_digest_held',
      group_key: `tenant_digest_held:${owner.id}`,
      severity: code === 'FIRM_TZ_NOT_LOADED' ? 'warning' : 'error',
      title: `Tenant ${owner.id}: its failure digest is held — its time zone is not known`,
      message: `code ${code}; tenant ${owner.id}. Its undigested alerts wait (a critical still goes at once) until firm_timezone is set for it; its sweep heartbeat stays stale meanwhile.`,
      context: { tenant_id: owner.id, code },
      dedup_key: `tenant_digest_held:${owner.id}:${code}:${new Date().toISOString().slice(0, 10)}`,
    });
  } catch (err) {
    console.error(`[alerting] could not tell the platform that tenant ${owner.id}'s digest is held:`, (err && err.code) || 'error');
  }
}

/**
 * Stateful: the mail provider (services/mailProviderWatchService.js), asked at
 * most every 6 hours; `out` is left alone when it was not. Never throws. A
 * failure of its own is a scan_error row, never an unhealthy sweep: the
 * heartbeat speaks for the automations' failures.
 */
async function _watchMailProvider(db, out) {
  let mp;
  try {
    mp = await require('../services/mailProviderWatchService').run(db);   // lazy require — circular-dep safety convention
  } catch (err) {
    console.error('[alerting] the mail provider watch did not run:', err.message);
    mp = { ran: false, reason: 'error' };
  }
  if (mp.ran) {
    out.opened += mp.opened;
    out.closed += mp.closed;
    out.scanned.mail_provider = mp.found;
    out.mail_provider = mp;   // raised / unread — makes a sweep run legible
  }
  if (mp.reason === 'error') {
    out.scanned.mail_provider = null;
    await alert(db, {
      source: 'sweep', kind: 'scan_error', group_key: 'sweep:mail_provider',
      severity: 'error', title: `Error sweep: 'mail_provider' scan failed`, message: 'The reason is in the server log ([mailProviderWatch]).',
      dedup_key: `sweep:scan_error:mail_provider:${new Date().toISOString().slice(0, 10)}`,
    });
  }
}

// The schema drift watch (services/platform/schemaDriftWatch.js), on the sink owner's sweep only. It is handed TWO
// handles, by name: `sink` — this sweep's own, where its alerts, its state row and its switch are — and `reference`,
// the WIRED tenant's, whose schema every other tenant's is compared with. While the sweep's owner is the wired tenant
// the two are the one handle this sweep was given (no second lookup); under any other owner the reference is asked
// of lib/tenantDb for the wired tenant. The other ACTIVE tenants and their handles are handed in from here, so the
// watch names no tenant module. It compares at most once a day and never throws. A watch that could not run — it
// answered `error`, or the reference handle could not be had — is told on the sink (_tellDriftWatchBlocked).
async function _watchSchemaDrift(sink, owner, out) {
  let blocked = null;
  try {
    const tenants = require('./tenant');
    // the reference is the IMPLICIT tenant, whatever its id and whoever owns the sink: never a literal 1
    const others = tenants.active().filter((t) => t !== tenants.implicit());
    if (!others.length) return;
    const tenantDb = require('./tenantDb');   // lazy require — circular-dep safety convention (tenantDb raises through this file)
    const byId = new Map(others.map((t) => [t.id, t]));
    const reference = _isImplicit(owner) ? sink : tenantDb.getDb(tenants.implicit());
    const r = await require('../services/platform/schemaDriftWatch').run({ reference, sink }, {   // lazy require — circular-dep safety convention
      tenants: others.map((t) => ({ id: t.id, slug: t.slug })),
      poolFor: (t) => tenantDb.getDb(byId.get(t.id)),
    });
    if (r.ran) out.schema_drift = r;
    if (r.reason === 'error') blocked = _codeShaped(r.code);
  } catch (err) {
    console.error('[alerting] the schema drift watch did not run:', (err && err.code) || 'error');
    blocked = _codeShaped(err && err.code);
  }
  if (blocked !== null) await _tellDriftWatchBlocked(sink, blocked, out);
}

// A code as an alert may carry it, else 'error': never a message.
const _codeShaped = (code) => (typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_:.-]{1,79}$/.test(code) ? code : 'error');
const _utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const _utcHour = (ms) => new Date(ms).toISOString().slice(0, 13);

const DRIFT_OVERDUE_MS = 24 * 60 * 60 * 1000;   // a check this long past due has really not run

// Is a watch that could not run a warning or an error? An error means NO CHECK HAS FINISHED for more than a day past
// the day it was due — read from the watch's own state row on the sink (`at`, written only by a check that
// finished): a failure followed by a good run is never an error, on any day. A store where no check has ever
// finished has no `at` (a new sink, the day the owner changes): there a warning the first day, an error when the day
// before has a not-run row too. A state that cannot be READ is an error: this is asked only after the watch itself
// failed, a sink that then refuses a one-row read is in trouble of its own, and a warning is never mailed.
// → { severity, last } — `last` the time a check last finished, or null.
async function _driftNotRunSeverity(sink, now) {
  try {
    const watch = require('../services/platform/schemaDriftWatch');   // lazy require — circular-dep safety convention
    const [rows] = await sink.query('SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1', [watch.STATE_KEY]);
    let state = null;
    try { state = rows && rows[0] ? JSON.parse(rows[0].value) : null; } catch (_e) { state = null; }
    const at = state && typeof state === 'object' && typeof state.at === 'string' ? Date.parse(state.at) : NaN;
    if (Number.isFinite(at) && at - now <= SINK_AHEAD_MS) {
      return { severity: now - at > watch.CHECK_EVERY_MS + DRIFT_OVERDUE_MS ? 'error' : 'warning', last: new Date(at).toISOString() };
    }
    const day = _utcDay(now - 24 * 60 * 60 * 1000);
    const [[row]] = await sink.query('SELECT COUNT(*) AS n FROM system_alerts WHERE dedup_key IN (?, ?)', [`schema_drift:not_run:warning:${day}`, `schema_drift:not_run:error:${day}`]);
    return { severity: !!row && Number(row.n) > 0 ? 'error' : 'warning', last: null };
  } catch (err) {
    console.error('[alerting] the drift watch\'s state could not be read:', _codeShaped(err && err.code));
    return { severity: 'error', last: null };
  }
}

/**
 * The schema drift watch could not run: a row on the sink — a code, no
 * schema's name — at most one a day per severity. Warning or error:
 * _driftNotRunSeverity. Never throws.
 */
async function _tellDriftWatchBlocked(sink, code, out) {
  try {
    const now = Date.now();
    const { severity, last } = await _driftNotRunSeverity(sink, now);
    await alert(sink, {
      source: 'app', kind: 'schema_drift_not_run', group_key: 'schema_drift:not_run', severity,
      title: 'The schema drift watch could not run: no tenant\'s schema was compared',
      message: `${code}. ${last === null ? 'No check has finished on this store yet' : `A check last finished at ${last}`}. Nothing is concluded from this about any tenant. It is tried again at the next sweep. By hand: node scripts/tenants.js drift`,
      context: { code, last_finished: last },
      dedup_key: `schema_drift:not_run:${severity}:${_utcDay(now)}`,
    });
    out.schema_drift_not_run = code;
  } catch (err) {
    console.error('[alerting] could not say that the schema drift watch did not run:', _codeShaped(err && err.code));
  }
}

// The sink watchdog (the header, WHO WATCHES THE SINK).
const SINK_STALE_MS = 45 * 60 * 1000;   // three sweeps missed — what scripts/tenantAlertReadiness.js calls healthy
const SINK_AHEAD_MS = 5 * 60 * 1000;    // two instances' clocks differ a little
const SINK_READ_MS = 5000;

/** What is wrong with the sink's sweep heartbeat: { code, minutes? }, or null when it is fresh. ONE read, bounded. Never throws. */
async function _sinkBeatFault(sink, now) {
  let timer = null;
  try {
    const read = sink.query({ sql: 'SELECT `value` FROM app_settings WHERE `key` = ? LIMIT 1', values: ['alert_last_sweep_at'], timeout: SINK_READ_MS });
    const guard = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('the sink did not answer'), { code: 'SINK_READ_TIMEOUT' })), SINK_READ_MS + 1000);
    });
    const [rows] = await Promise.race([read, guard]);   // the race keeps a handler on the loser: a read that fails after the guard won is not unhandled
    const value = rows && rows[0] ? rows[0].value : null;
    if (value == null || String(value).trim() === '') return { code: 'no_heartbeat' };
    const at = Date.parse(String(value));
    if (!Number.isFinite(at) || at - now > SINK_AHEAD_MS) return { code: 'bad_heartbeat' };
    if (now - at > SINK_STALE_MS) return { code: 'stale', minutes: Math.round((now - at) / 60000) };
    return null;
  } catch (err) {
    return { code: `unread:${_codeShaped(err && err.code)}` };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * On the WIRED tenant's sweep while it is not the sink's owner: is the sink
 * owner's sweep alive? `db` is this sweep's own handle, and the alert goes
 * there. See the header. Never throws.
 */
async function _watchSink(db, out) {
  try {
    const now = Date.now();
    const platform = require('./platformDb');   // lazy require (platformDb requires tenantDb, which raises through this file)
    if (platform.owns(db)) return;   // the sink fell back to this sweep's own store since the sweep asked: its heartbeat is this sweep's
    const fault = await _sinkBeatFault(platform.platformDb(), now);
    if (fault === null) return;
    const keys = [now, now - 60 * 60 * 1000].flatMap((ms) => ['warning', 'error'].map((sev) => `alert_sink:stale:${sev}:${_utcHour(ms)}`));
    let again = true;
    try {
      const [[row]] = await db.query('SELECT COUNT(*) AS n FROM system_alerts WHERE dedup_key IN (?, ?, ?, ?)', keys);
      again = !!row && Number(row.n) > 0;
    } catch (err) { console.error('[alerting] the sink watchdog\'s earlier row could not be asked for:', _codeShaped(err && err.code)); }
    const severity = again ? 'error' : 'warning';
    const said = fault.code === 'stale' ? `stale: it last finished cleanly ${fault.minutes} minutes ago` : fault.code;
    // What is true of the operator's alerts meanwhile differs: a store that answered holds them unmailed; one that
    // did not answer may hold none of them.
    const meanwhile = fault.code.startsWith('unread:')
      ? 'its sweep heartbeat (alert_last_sweep_at there) could not be read. While that store does not answer, an alert for the operator may not be recorded at all: it is then in the process log only, and nobody is mailed'
      : 'its sweep heartbeat (alert_last_sweep_at there) is not fresh: until it is, those alerts are recorded there and nobody is mailed';
    await alert(db, {
      source: 'app', kind: 'alert_sink_stale', group_key: 'alert_sink:stale', severity,
      title: 'The operator\'s alert sweep is not running on the platform tenant',
      message: `${said}. The operator's alerts are written on the platform tenant's store, and ${meanwhile}. Check: node scripts/tenantAlertReadiness.js --database <the platform tenant's schema>`,
      context: fault,
      dedup_key: `alert_sink:stale:${severity}:${_utcHour(now)}`,
    });
    out.sink_watch = { ...fault, severity };
  } catch (err) {
    // not only a log line: the sweep's own answer says the question was not asked
    console.error('[alerting] the sink watchdog did not run:', _codeShaped(err && err.code));
    out.sink_watch = { code: `not_run:${_codeShaped(err && err.code)}` };
  }
}

// ────────────────────────────────────────────────────────────
// The automatic alert report to the platform operator (tenancy E2)
// ────────────────────────────────────────────────────────────
//
// Fred's ruling of 2026-12-30, the second of its two parts (ref/plans.md R2c):
// a per-tenant switch that sends every error's text to the operator without
// asking. The switch is the firm's own setting AUTO_SEND_KEY, and it is OFF
// unless the stored value is exactly '1' (spaces around it aside): it sends a
// firm's own text out of its store, so it is opted INTO.
//
// One notice a sweep, at most: the firm's error and critical alerts that were
// never sent to the operator (sent_to_operator_at IS NULL — so one a superuser
// sent by hand is not sent again) and are no older than AUTO_WINDOW_HOURS (so
// switching it on does not send the history), oldest first, AUTO_MAX_ALERTS at
// most. A warning is never sent. It goes as a NOTICE — mail, through the
// operator-notice module's asOperator, kind `alert_auto`, platformOnly as the
// hand-sent report is — and never as a row of the operator's system_alerts:
// the operator's sink holds codes, not a firm's text.
//
// THE ROWS ARE STAMPED AFTER THE MAIL SERVICE TOOK THE NOTICE (or holds it for
// the operator's open hours), never before: sent_to_operator_at = UTC now,
// sent_to_operator_by NULL — which is how the System Alerts page tells an
// automatic send from a person's — in ONE conditional UPDATE over exactly the
// alerts whose text was in the notice. A row is never marked sent for a mail
// that did not leave. The other way round — the mail left and the stamp
// failed — would be mailed again by every sweep while the rows are inside the
// 24 hours (about 96 times; four sweeps an hour never reach the hourly
// budget). So the rows are PROVED WRITABLE BEFORE THE MAIL: a write of the
// same shape over the same ids that changes nothing (sent_to_operator_by =
// NULL where it is NULL). A database that takes reads and refuses writes, a
// row locked past the lock wait, a schema without the column: the probe
// throws, and nothing is sent. What is left is a stamp that fails in the
// moment after a probe that passed; it is said in the log as an error and
// those rows go again with the next sweep.
//
// ONE SEND AT A TIME PER DATABASE. The sweep's job row is claimed by one
// instance at a time (routes/process_jobs.js), but a sweep that runs past the
// runner's recovery window is queued again, and the internal function can be
// run by hand beside the job. So the read, the mail and the stamp are held
// under a named lock of this database (lib/dbLock.js; lib/alertReport.js
// SEND_LOCK) on a connection of its own; a second sweep that finds it taken
// sends nothing (`busy`) and the rows wait for the next one. A superuser's
// own send of one alert (routes/admin.systemAlerts.js) takes the SAME lock
// around its read, mail and stamp, so one alert is never mailed by both at
// the same moment. Nothing is claimed on the rows
// themselves, so nothing is lost when a process dies with the lock: the
// connection goes, the lock with it, the rows are still unsent.
//
// IT NEVER FAILS THE SWEEP AND NEVER RAISES AN ALERT. Whatever goes wrong —
// the platform operator cannot be had (the fallback never carries a firm's
// text), the firm's hourly budget of these notices, the mail, a schema without
// the two columns, a handle that pins no connection — nothing is sent, nothing
// is stamped, the sweep's heartbeat is not touched, and NO row is written to
// this firm's system_alerts: a row about a failed send would be an error
// alert, and the next sweep would try to send it. One line in the process log
// and a code in the sweep's answer (out.operator_auto). The operator's own
// tenant sends itself nothing (the alerts are already in its own store), and
// says nothing about it. A switch that cannot be READ is a switch that is
// off: nothing in the answer and no line — the sweep that cannot read a
// setting has said so several times already.
const AUTO_SEND_KEY = 'alert_auto_send_to_operator';
const AUTO_SEND_LOCK = require('./alertReport').SEND_LOCK;

async function _autoSendToOperator(db, owner, out) {
  let lock = null;
  let mailed = 0;
  try {
    let raw = null;
    try { raw = await _getSetting(db, AUTO_SEND_KEY); } catch (_) { return; }
    if (raw == null || String(raw).trim() !== '1') return;
    out.operator_auto = { code: 'failed', sent: 0 };

    const report = require('./alertReport');                              // lazy require (convention)
    const common = require('../services/commsArchiveCommon');             // lazy require (convention)
    lock = await common.acquireLock(db, AUTO_SEND_LOCK, 0);
    if (!lock) {
      out.operator_auto.code = 'busy';
      console.warn(`[alerting] tenant ${owner.id}: the automatic alert report is being sent by another sweep — nothing sent by this one`);
      return;
    }

    // The statement and its count read the same rows: one WHERE for both.
    const waitingWhere =
      `a.severity IN ('error', 'critical')
          AND a.sent_to_operator_at IS NULL
          AND a.created_at >= NOW() - INTERVAL ${report.AUTO_WINDOW_HOURS} HOUR`;
    const [rows] = await db.query(
      `SELECT a.id, a.source, a.kind, a.group_key, a.severity, a.title, a.message, a.context, a.created_at,
              st.first_seen, st.last_seen, st.occurrence_count
         FROM system_alerts a
         LEFT JOIN alert_state st ON st.group_key = a.group_key
        WHERE ${waitingWhere}
        ORDER BY a.created_at, a.id
        LIMIT ?`, [report.AUTO_MAX_ALERTS]);
    if (!rows.length) { out.operator_auto.code = 'none'; return; }
    const [[counted]] = await db.query(`SELECT COUNT(*) AS n FROM system_alerts a WHERE ${waitingWhere}`);
    const mail = report.autoMail(rows, Number(counted && counted.n) || 0);

    // Before anything leaves: the rows can be written (the header). It changes nothing; a throw sends nothing.
    await db.query(
      `UPDATE system_alerts SET sent_to_operator_by = NULL
        WHERE id IN (?) AND sent_to_operator_at IS NULL`, [mail.ids]);

    // Lazy requires — circular-dep safety convention (the operator-notice module raises through this file).
    const { asOperator, mark } = require('./operatorNotice');
    const sentMail = await asOperator(db, async (opDb, origin) => {
      if (!origin) {
        const own = new Error('the caller is the operator');
        own.code = 'OPERATOR_IS_CALLER';
        throw own;
      }
      const { cfg } = require('./firmConfig');
      const to = String(cfg('email_it') || '').trim();
      const from = String(cfg('email_automations') || '').trim();
      if (!to || !from) throw new Error(`the operator has no ${to ? 'sender (email_automations)' : 'IT address (email_it)'}`);
      const { subject, text } = mark(origin, mail);
      // `later`: nobody is waiting — it goes when the operator is open (services/sendGate.js), and a held one is a sent one.
      const sent = await require('../services/emailService').sendEmail(opDb, { from, to, subject, text, purpose: 'later', sent_by: 0 });
      return { held: !!(sent && sent.held) };
    }, { kind: 'alert_auto', platformOnly: true });
    mailed = mail.ids.length;

    const [stamped] = await db.query(
      `UPDATE system_alerts
          SET sent_to_operator_at = UTC_TIMESTAMP(), sent_to_operator_by = NULL
        WHERE id IN (?) AND sent_to_operator_at IS NULL`, [mail.ids]);
    out.operator_auto = {
      code: 'sent', sent: mailed, recorded: Number(stamped && stamped.affectedRows) || 0, waiting: mail.waiting,
      ...(sentMail.held ? { held: true } : {}),
    };
    console.log(`[alerting] tenant ${owner.id}: ${mailed} alert(s) sent to the platform operator automatically${sentMail.held ? ' (held for its open hours)' : ''}; ${mail.waiting} more waiting`);
  } catch (err) {
    const code = err && err.code;
    if (mailed > 0) {
      // The mail left and the stamp did not: said as it is, and the next sweep sends these again.
      out.operator_auto = { code: 'sent_unrecorded', sent: mailed, recorded: 0 };
      console.error(`[alerting] tenant ${owner.id}: ${mailed} alert(s) were sent to the platform operator automatically and could NOT be recorded as sent (${_codeShaped(code)}) — the next sweep sends them again`);
    } else if (code === 'OPERATOR_IS_CALLER') {
      out.operator_auto.code = 'is_operator';
    } else {
      out.operator_auto.code =
        code === 'OPERATOR_NOTICE_NO_PLATFORM' ? 'no_platform'
          : code === 'OPERATOR_NOTICE_BUDGET' ? 'budget'
            : (code === 'ER_BAD_FIELD_ERROR' || (err && err.errno === 1054)) ? 'no_columns'
              : 'failed';
      console.warn(`[alerting] tenant ${owner.id}: the automatic alert report to the platform operator was not sent (${out.operator_auto.code}: ${_codeShaped(code)}) — nothing sent, nothing recorded`);
    }
  } finally {
    if (lock) await lock.release();
  }
}

const WM_DEFS = [
  // [stateKey, scanner, initializer]
  ['wf_step_id',      _scanWorkflows,     (db) => _maxId(db, 'workflow_execution_steps')],
  ['job_result_id',   _scanScheduledJobs, (db) => _maxId(db, 'job_results')],
  ['seq_log_id',      _scanSequences,     (db) => _maxId(db, 'sequence_step_log')],
  ['hook_exec_id',    _scanHooks,         (db) => _maxId(db, 'hook_executions')],
  ['email_ingest_id', _scanEmailIngest,   (db) => _maxId(db, 'email_ingest_executions')],
  ['phone_ingest_id', _scanPhoneIngest,   (db) => _maxId(db, 'phone_ingest_executions')],
  ['campaign_sent_at', _scanCampaigns,    () => Promise.resolve(_nowSql())],
];

const SOURCE_LABEL = {
  wf_step_id: 'workflow', job_result_id: 'scheduled_job', seq_log_id: 'sequence',
  hook_exec_id: 'hook', email_ingest_id: 'email_ingest', phone_ingest_id: 'phone_ingest',
  campaign_sent_at: 'campaign',
};

async function _maxId(db, table) {
  const [[r]] = await db.query(`SELECT COALESCE(MAX(id), 0) AS m FROM \`${table}\``);
  return Number(r.m);
}

function _nowSql() {
  return new Date().toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Error sweep — job 867, every 15 minutes. Phase A scans + records; Phase B digests + emails.
 *
 * @param {object} db
 * @param {object} params
 * @param {boolean} [params.dry_run] — scan + build digest, send nothing,
 *   advance no watermarks, write no rows; return what WOULD happen.
 *   NOTES on dry_run semantics (documented limitations, not bugs):
 *     - new_alerts is the candidate count (upper bound — dedup against
 *       already-inserted rows is not simulated).
 *     - Phase B evaluates EXISTING undigested rows only (the dry candidates
 *       were never inserted, so they can't appear in the digest preview).
 *     - First-run watermark initialization is NOT persisted; the first real
 *       run re-initializes.
 */
async function runErrorSweep(db, params = {}) {
  // The whole sweep runs as the handle's owner (the header): the digest's
  // sender, links, closed hours and every send follow the database swept. A
  // handle with no owner rejects (ALERT_HANDLE_UNOWNED) before anything is read.
  const owner = _ownerOf(db, 'alerting.runErrorSweep');
  return _asOwner(owner, () => _runErrorSweep(db, params, owner));
}

async function _runErrorSweep(db, params, owner) {
  const dryRun = !!params.dry_run;
  const out = {
    scanned: {}, new_alerts: 0, opened: 0, closed: 0,
    groups_digested: 0, groups_suppressed: 0, warnings_included: 0,
    email_sent: false, sms_fallback_used: false, sms_fallback_suppressed: false, dry_run: dryRun,
  };
  let sweepHealthy = true;

  // ── PHASE A — SCAN ──────────────────────────────────────────
  let state = {};
  try {
    const raw = await _getSetting(db, 'error_sweep_state');
    state = raw ? JSON.parse(raw) : {};
    if (state == null || typeof state !== 'object') state = {};
  } catch (err) {
    console.error('[alerting] error_sweep_state unreadable, treating as fresh:', err.message);
    state = {};
  }

  const persistState = async () => {
    if (dryRun) return;
    try { await _setSetting(db, 'error_sweep_state', JSON.stringify(state)); }
    catch (err) { sweepHealthy = false; console.error('[alerting] watermark persist failed:', err.message); }
  };

  // Initialize missing watermarks to current max / NOW() — first run alerts
  // on nothing historical. Persist the initialized state immediately.
  let initialized = false;
  for (const [key, , init] of WM_DEFS) {
    if (state[key] == null) {
      try { state[key] = await init(db); initialized = true; }
      catch (err) {
        sweepHealthy = false;
        console.error(`[alerting] watermark init for ${key} failed:`, err.message);
      }
    }
  }
  if (initialized) await persistState();

  for (const [key, scanner] of WM_DEFS) {
    const source = SOURCE_LABEL[key];
    try {
      if (state[key] == null) throw new Error(`watermark ${key} uninitialized`);
      const res = await scanner(db, state[key]);
      out.scanned[source] = res.count;

      if (!dryRun) {
        for (const row of res.rows) {
          try {
            const [r] = await db.query(
              `INSERT IGNORE INTO system_alerts
                 (source, kind, group_key, severity, title, message, context, ref_table, ref_id, dedup_key)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              [row.source, row.kind, row.group_key, row.severity, row.title, row.message,
               row.context != null ? JSON.stringify(row.context) : null,
               row.ref_table, row.ref_id, row.dedup_key]
            );
            if (r.affectedRows > 0) {
              out.new_alerts++;
              await db.query(
                `INSERT INTO alert_state (group_key, first_seen, last_seen, occurrence_count)
                 VALUES (?, NOW(), NOW(), 1)
                 ON DUPLICATE KEY UPDATE last_seen = NOW(), occurrence_count = occurrence_count + 1`,
                [row.group_key]
              );
            }
          } catch (err) {
            sweepHealthy = false;
            console.error(`[alerting] insert for ${row.dedup_key} failed:`, err.message);
          }
        }
        // Persist this source's watermark immediately after its inserts —
        // the dedup_key makes a crash between insert and watermark harmless.
        if (res.watermark !== undefined) {
          state[key] = res.watermark;
          await persistState();
        }
      } else {
        out.new_alerts += res.count; // upper bound (see dry_run notes)
      }
    } catch (err) {
      // One broken source query must not kill the rest.
      sweepHealthy = false;
      console.error(`[alerting] scan for source '${source}' failed:`, err.message);
      out.scanned[source] = null;
      if (!dryRun) {
        await alert(db, {
          source: 'sweep', kind: 'scan_error', group_key: `sweep:${source}`,
          severity: 'error',
          title: `Error sweep: '${source}' scan failed`,
          message: err.message,
          context: { source, watermark_key: key, watermark_value: state[key] ?? null },
          // Date-bucketed dedup: one ledger row per broken source per day —
          // without this a persistently broken scan inserts 24 rows/day.
          dedup_key: `sweep:scan_error:${source}:${new Date().toISOString().slice(0, 10)}`,
        });
      }
    }
  }

  // Stateful: oauth open/close.
  try {
    const oc = await _scanOauth(db, dryRun);
    out.opened = oc.opened;
    out.closed = oc.closed;
    out.scanned.oauth = oc.failingCount;
  } catch (err) {
    sweepHealthy = false;
    console.error('[alerting] oauth scan failed:', err.message);
    out.scanned.oauth = null;
    if (!dryRun) {
      await alert(db, {
        source: 'sweep', kind: 'scan_error', group_key: 'sweep:oauth',
        severity: 'error', title: `Error sweep: 'oauth' scan failed`, message: err.message,
        dedup_key: `sweep:scan_error:oauth:${new Date().toISOString().slice(0, 10)}`,
      });
    }
  }

  // Stateful: stuck workflow executions open/close.
  try {
    const sc = await _scanStuckExecutions(db, dryRun);
    out.opened += sc.opened;
    out.closed += sc.closed;
    out.scanned.stuck_executions = sc.stuckCount;
  } catch (err) {
    sweepHealthy = false;
    console.error('[alerting] stuck-execution scan failed:', err.message);
    out.scanned.stuck_executions = null;
    if (!dryRun) {
      await alert(db, {
        source: 'sweep', kind: 'scan_error', group_key: 'sweep:stuck_executions',
        severity: 'error', title: `Error sweep: 'stuck_executions' scan failed`, message: err.message,
        dedup_key: `sweep:scan_error:stuck_executions:${new Date().toISOString().slice(0, 10)}`,
      });
    }
  }

  // Stateful: stuck (wedged) sequence enrollments open/close.
  try {
    const se = await _scanStuckEnrollments(db, dryRun);
    out.opened += se.opened;
    out.closed += se.closed;
    out.scanned.stuck_enrollments = se.stuckCount;
  } catch (err) {
    sweepHealthy = false;
    console.error('[alerting] stuck-enrollment scan failed:', err.message);
    out.scanned.stuck_enrollments = null;
    if (!dryRun) {
      await alert(db, {
        source: 'sweep', kind: 'scan_error', group_key: 'sweep:stuck_enrollments',
        severity: 'error', title: `Error sweep: 'stuck_enrollments' scan failed`, message: err.message,
        dedup_key: `sweep:scan_error:stuck_enrollments:${new Date().toISOString().slice(0, 10)}`,
      });
    }
  }

  // Stateful: workflow start-latency degradation open/close.
  try {
    const lc = await _scanStartLatency(db, dryRun);
    out.opened += lc.opened;
    out.closed += lc.closed;
    out.scanned.start_latency = lc.sampleSize;
    out.start_latency = lc;   // breachRate/sampleSize — makes a sweep run legible
  } catch (err) {
    sweepHealthy = false;
    console.error('[alerting] start-latency scan failed:', err.message);
    out.scanned.start_latency = null;
    if (!dryRun) {
      await alert(db, {
        source: 'sweep', kind: 'scan_error', group_key: 'sweep:start_latency',
        severity: 'error', title: `Error sweep: 'start_latency' scan failed`, message: err.message,
        dedup_key: `sweep:scan_error:start_latency:${new Date().toISOString().slice(0, 10)}`,
      });
    }
  }

  // ── PHASE B — DIGEST ────────────────────────────────────────
  try {
    const cooldownHours = Number(await _getSetting(db, 'alert_cooldown_hours')) || 6;
    const minSevName = (await _getSetting(db, 'alert_email_min_severity')) || 'error';
    const minSev = _sevRank(minSevName);

    const [rows] = await db.query(
      `SELECT a.id, a.source, a.kind, a.group_key, a.severity, a.title, a.message,
              a.ref_table, a.ref_id, a.context, a.created_at,
              st.first_seen, st.last_alerted_at, st.occurrence_count
         FROM system_alerts a
         LEFT JOIN alert_state st ON st.group_key = a.group_key
        WHERE a.digested_at IS NULL AND a.acked_at IS NULL AND a.resolved_at IS NULL
        ORDER BY a.id`
    );

    // Group by group_key.
    const groups = new Map();
    for (const r of rows) {
      let g = groups.get(r.group_key);
      if (!g) {
        g = { group_key: r.group_key, source: r.source, rows: [], maxSev: 0,
              first_seen: r.first_seen, last_alerted_at: r.last_alerted_at,
              occurrence_count: r.occurrence_count };
        groups.set(r.group_key, g);
      }
      g.rows.push(r);
      g.maxSev = Math.max(g.maxSev, _sevRank(r.severity));
    }

    // Cooldown: groups alerted within the window stay undigested (counted
    // for the footer).
    const now = Date.now();
    const eligible = [];
    for (const g of groups.values()) {
      const la = g.last_alerted_at ? new Date(g.last_alerted_at).getTime() : null;
      if (la && (now - la) < cooldownHours * 3600 * 1000) out.groups_suppressed++;
      else eligible.push(g);
    }

    // EMAIL TRIGGER RULE: send ONLY if at least one eligible group meets the
    // min-severity bar. Sub-threshold ("warning") groups piggyback as compact
    // lines but never trigger an email alone. INTENTIONAL: with no
    // error/critical for days, warnings accumulate undigested and ride the
    // next real digest as a visible backlog.
    const triggering = eligible.filter(g => g.maxSev >= minSev);
    const piggyback  = eligible.filter(g => g.maxSev < minSev);

    // A critical group here is one whose own email failed: it goes now.
    const urgent = triggering.some(g => g.maxSev >= SEVERITY_RANK.critical);
    const heldNow = triggering.length && !dryRun && !urgent ? await closedNow(db, owner) : null;
    if (heldNow && heldNow.zoneFault) {
      // Held, and NOT quietly: the rows stay undigested, the heartbeat goes
      // stale (the firm's own banner), and the platform — which sets a
      // firm's zone — is told the code and the tenant's id, once a day.
      sweepHealthy = false;
      out.digest_held_reason = heldNow.zoneFault;
      console.error(`[alerting] tenant ${owner.id}: the digest is HELD — its time zone is not known (${heldNow.zoneFault}), so neither are its closed hours`);
      await _tellPlatformDigestHeld(owner, heldNow.zoneFault);
    } else if (heldNow) {
      out.digest_held_until = heldNow.until.toISOString();
    } else if (triggering.length && !dryRun) {
      triggering.sort((a, b) => b.maxSev - a.maxSev || a.group_key.localeCompare(b.group_key));

      const totalRows = triggering.reduce((n, g) => n + g.rows.length, 0)
                      + piggyback.reduce((n, g) => n + g.rows.length, 0);
      const sources = new Set([...triggering, ...piggyback].map(g => g.source));
      const anyCritical = triggering.some(g => g.maxSev >= SEVERITY_RANK.critical);
      const subject = `${anyCritical ? 'CRITICAL: ' : ''}[YisraCase] ${totalRows} failure(s) across ${sources.size} source(s)`;

      const sevColor = { critical: '#b91c1c', error: '#dc2626', warning: '#d97706', info: '#6b7280' };
      const blocks = [];
      const shown = triggering.slice(0, DIGEST_GROUP_CAP);
      // Ack/Resolve buttons: su-attributed mints, so the active SU is
      // resolved once per digest; null skips buttons for the whole email.
      const suUserId = await _activeSuUserId(db);
      let anyButtons = false;
      for (const g of shown) {
        const latest = g.rows[g.rows.length - 1];
        const runLink = _rowRunLink(latest);   // the latest row's run — a link, or nothing (AUTO_UI S1b)
        const first = g.rows[0];
        const sevName = Object.keys(SEVERITY_RANK).find(k => SEVERITY_RANK[k] === g.maxSev) || 'error';
        const ongoing = (g.occurrence_count && g.occurrence_count > g.rows.length)
          ? `<div style="font-size:11px;color:#9ca3af;margin-top:4px">(ongoing since ${_fmtTs(g.first_seen)}, ${g.occurrence_count} total)</div>`
          : '';
        const refs = g.rows.slice(-5).map(r => `${r.ref_table || '?'}#${r.ref_id ?? '?'}`).join(', ');
        const btnLinks = suUserId != null
          ? await _mintAlertCta(db, {
              groupKey: g.group_key, count: g.rows.length, latestCreatedAt: latest.created_at,
            }, suUserId)
          : null;
        const buttons = _digestCtaButtonsHtml(btnLinks);
        if (buttons) anyButtons = true;
        blocks.push(`
          <div style="margin:0 0 18px;padding:12px 14px;border:1px solid #e5e7eb;border-left:4px solid ${sevColor[sevName] || '#dc2626'};border-radius:4px">
            <div style="font-size:14px;font-weight:700;color:#111827">${_esc(g.group_key)} — ${g.rows.length} failure(s)</div>
            <div style="font-size:12px;color:#6b7280;margin:2px 0 6px">
              ${_esc(sevName)} · first ${_fmtTs(first.created_at)} · last ${_fmtTs(latest.created_at)} · refs: ${_esc(refs)}
            </div>
            <div style="font-size:13px;color:#374151;margin:0 0 4px">${_esc(latest.title)}</div>
            ${latest.message ? `<div style="font-size:12px;color:#4b5563;background:#f9fafb;padding:8px 10px;border-radius:3px;white-space:pre-wrap">${_esc(_trunc(latest.message, 400))}</div>` : ''}
            ${runLink ? `<div style="font-size:12px;margin:6px 0 0"><a href="${_esc(runLink)}" style="color:#4f46e5">Open the run in YisraCase</a></div>` : ''}
            ${ongoing}${buttons}
          </div>`);
      }
      if (triggering.length > DIGEST_GROUP_CAP) {
        blocks.push(`<p style="font-size:12px;color:#6b7280">…and ${triggering.length - DIGEST_GROUP_CAP} more group(s) not shown (${triggering.slice(DIGEST_GROUP_CAP).reduce((n, g) => n + g.rows.length, 0)} failures).</p>`);
      }

      let warnSection = '';
      if (piggyback.length) {
        const lines = piggyback.map(g => {
          const latest = g.rows[g.rows.length - 1];
          return `<tr>
            <td style="padding:4px 8px 4px 0;font-size:12px;color:#92400e;font-weight:600;white-space:nowrap">${_esc(g.group_key)}</td>
            <td style="padding:4px 8px 4px 0;font-size:12px;color:#6b7280;white-space:nowrap">×${g.rows.length}</td>
            <td style="padding:4px 0;font-size:12px;color:#4b5563">${_esc(_trunc(latest.message || latest.title, 140))}</td>
          </tr>`;
        }).join('');
        warnSection = `
          <h3 style="margin:20px 0 6px;font-size:14px;color:#92400e">Warnings (piggybacked)</h3>
          <table cellpadding="0" cellspacing="0" style="width:100%">${lines}</table>`;
      }

      const footer =
        (anyButtons
          ? `<p style="margin:16px 0 0;font-size:12px;color:#9ca3af">Acknowledge/Resolve act only on the failures in this email (confirmation page before anything runs); links expire in ${DIGEST_CTA_TIMEOUT}. New failures still alert.</p>`
          : '') +
        (out.groups_suppressed > 0
          ? `<p style="margin:16px 0 0;font-size:12px;color:#9ca3af">${out.groups_suppressed} ongoing group(s) suppressed by cooldown.</p>`
          : '');

      const html = `
        <div style="font-family:Arial,Helvetica,sans-serif;max-width:680px">
          <h2 style="margin:0 0 14px;font-size:20px;color:#111827">${anyCritical ? '🚨' : '⚠️'} YisraCase failure digest</h2>
          ${blocks.join('')}
          ${warnSection}
          ${footer}
        </div>`;

      const sent = await sendAlertEmail(db, { subject, html });
      out.email_sent = sent;

      if (sent) {
        // ON SUCCESSFUL SEND ONLY: stamp included rows (warnings too) and
        // included groups.
        const includedGroups = [...shown, ...piggyback];
        const ids = includedGroups.flatMap(g => g.rows.map(r => r.id));
        if (ids.length) {
          await db.query('UPDATE system_alerts SET digested_at = NOW() WHERE id IN (?)', [ids]);
        }
        const gks = includedGroups.map(g => g.group_key);
        if (gks.length) {
          await db.query(
            `INSERT INTO alert_state (group_key, first_seen, last_seen, occurrence_count, last_alerted_at)
             VALUES ${gks.map(() => '(?, NOW(), NOW(), 0, NOW())').join(', ')}
             ON DUPLICATE KEY UPDATE last_alerted_at = NOW()`,
            gks
          );
        }
        out.groups_digested = shown.length;
        out.warnings_included = piggyback.length;
      } else {
        // Rows stay undigested — next sweep retries. SMS fallback, at most
        // once per SMS_FALLBACK_COOLDOWN_MS: the sweep re-runs every 15 min
        // and a relay outage would otherwise text on every one. The stamp is
        // written only when a text actually went out, so a skipped/failed
        // SMS (no number configured, RingCentral down) never starts the
        // window. A read failure fails OPEN — the text sends; losing the
        // page is worse than a repeat.
        sweepHealthy = false;
        const pending = triggering.reduce((n, g) => n + g.rows.length, 0);
        let lastSmsAt = NaN;
        try { lastSmsAt = Date.parse(await _getSetting(db, 'alert_sms_fallback_last_at') || ''); }
        catch (err) { console.error('[alerting] alert_sms_fallback_last_at unreadable:', err.message); }
        const sinceLast = Date.now() - lastSmsAt;   // NaN when never sent / unreadable
        if (sinceLast >= 0 && sinceLast < SMS_FALLBACK_COOLDOWN_MS) {
          out.sms_fallback_suppressed = true;
          console.warn(`[alerting] digest email failed (${pending} pending); SMS fallback sent ${Math.round(sinceLast / 60000)} min ago — not texting again yet`);
        } else {
          out.sms_fallback_used = await smsFallback(
            db, `YisraCase: alert email delivery failed. ${pending} alerts pending.`
          );
          if (out.sms_fallback_used) {
            try { await _setSetting(db, 'alert_sms_fallback_last_at', new Date().toISOString()); }
            catch (err) { console.error('[alerting] alert_sms_fallback_last_at write failed:', err.message); }
          }
        }
      }
    } else if (triggering.length && dryRun) {
      out.groups_digested = Math.min(triggering.length, DIGEST_GROUP_CAP);
      out.warnings_included = piggyback.length;
      out.email_sent = false; // would have sent
    }
  } catch (err) {
    sweepHealthy = false;
    console.error('[alerting] digest phase failed:', err.message);
  }

  // ── HEARTBEAT — only on a fully successful, non-dry run ────
  if (!dryRun && sweepHealthy) {
    try { await _setSetting(db, 'alert_last_sweep_at', new Date().toISOString()); }
    catch (err) { console.error('[alerting] heartbeat write failed:', err.message); }
  }

  // Last, so a slow provider holds up neither the digest nor the heartbeat: what
  // it opens rides the next sweep's digest. A dry run does not ask.
  if (!dryRun) await _watchMailProvider(db, out);

  // The sink owner's sweep also asks, once a day, whether another tenant's schema has fallen behind the wired one's.
  if (!dryRun && _isSinkOwner(owner)) await _watchSchemaDrift(db, owner, out);
  // The wired tenant's sweep, when the sink is not its own, asks whether the sink owner's sweep is alive.
  else if (!dryRun && _isImplicit(owner)) await _watchSink(db, out);

  // Last of all, after the firm's own digest was decided and whatever it decided: while the firm's switch is on,
  // its error and critical alerts go to the platform operator. It cannot fail the sweep. A dry run sends nothing.
  if (!dryRun) await _autoSendToOperator(db, owner, out);

  return out;
}

module.exports = { alert, runErrorSweep, sendAlertEmail, smsFallback,
  // A2 test hook — the digest-CTA SU pick (tests/accessA2SuRole.test.js)
  _activeSuUserId,
  // the same pick for another system mint (services/followupDigestService.js, the follow-ups digest buttons)
  activeSuUserId: _activeSuUserId,
  // test hook — the hook-execution stream scanner (tests/hookTransformFailure.test.js)
  _scanHooks,
  // the sink watchdog's bounds (tests/alertSinkOwner.watch.test.js), and the two R2c writers by themselves for the
  // real-engine twin, which has no tables for a whole sweep (tests/alertSinkOwner.mysql.test.js)
  SINK_STALE_MS, SINK_READ_MS, DRIFT_OVERDUE_MS, _watchSink, _tellDriftWatchBlocked,
  // the automatic alert report by itself, for its unit suite and its real-engine twin (tests/alertAutoSend*.test.js)
  _autoSendToOperator, AUTO_SEND_LOCK };