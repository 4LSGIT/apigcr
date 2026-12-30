// routes/api.alertIt.js
//
// POST /api/alert/it — push an alert to IT from an AI session (triage, docs
// review, any session that finds something burning) without a human
// round-trip. Rides the readonly-key auth class (X-Readonly-Api-Key), same
// as /api/readonly/sql and /api/scratch.
//
// Body: { subject, message, severity? }
//   subject   required, string, ≤ 200 chars
//   message   required, string, ≤ 10,000 chars, PLAIN TEXT. There is no HTML
//             sanitizer in this repo; the email is sent text-only and
//             emailService.textToHtml escapes it, so markup renders inert.
//   severity  'info' | 'warn' | 'critical' (default 'info'; 'warning' is
//             accepted as an alias of 'warn').
//
// DELIVERY IS DERIVED FROM SEVERITY — THERE IS NO channel PARAM.
//   info / warn  → email only
//   critical     → email + SMS (phones are for fires)
// A `channel` key in the body is an explicit 400, not silently ignored: a
// caller sending channel expects channel semantics, and teaching the caller
// the contract via the error beats delivering something it didn't ask for.
//
// WHO IS TOLD — THE PLATFORM OPERATOR, for every tenant (lib/operatorNotice.js;
//   Fred's ruling 2026-12-24): a session key is the operator's tool. Every
//   setting below is the OPERATOR's — the tenant lib/operatorNotice.js
//   noticeOwner() names: the environment-wired tenant, or the platform tenant
//   while env OPERATOR_NOTICES is `platform` and it can be had (tenancy R3) —
//   whichever tenant's key called; the send goes through the operator's
//   database and mail / phone lines, and for another tenant the subject, the
//   body and the text name the tenant it came from. The caller's own settings
//   decide nothing here. Its audit row and its rate limit stay its own.
//   While the platform tenant is the operator the FIRM is another tenant: its
//   alert is named, counted against the hourly budget of operator notices,
//   and answered with the fixed sentences below.
//
// Recipients — settings, not code (reusing EXISTING settings; no new rows):
//   email to    cfg('email_it')  (app_settings email_it → IT_EMAIL env),
//               then 4LSG's own IT address — same chain as api.issueReports.
//               The env and the literal answer the wired tenant only: the
//               platform tenant as operator has its email_it row or the
//               email fails ("no IT address configured").
//   email from  alert_from_email setting → cfg('email_automations')
//               (→ AUTO_EMAIL env, the wired tenant only). Same chain as
//               lib/alerting's sendAlertEmail, for the same
//               delivery-independence reason.
//   sms to      alert_critical_sms_to (csv). Unset → SMS silently skipped
//               and noted in the response (spec'd behavior).
//   sms from    sms_staff_from → sms_default_from (the taskService /
//               lib/alerting chain). Both sms settings and the line itself
//               are the operator's, and a platform tenant that cannot text
//               sends NO text for a critical alert — never one from the
//               firm's line. With no number to text, or both line settings
//               empty, that is a skip, noted (200). With a line setting that
//               names a number which is not one of its phone_lines rows (or
//               holds blank characters only) the send is ATTEMPTED and
//               fails: 502, "sms to the operator failed".
//
// Semantics:
//   SYNCHRONOUS send — this is the one place respond-first is wrong: an
//   alert that fails must fail loudly. Any ATTEMPTED send that fails → 502
//   with the error (sent flags in the body tell the caller what did go out).
//   A send that was never attempted because its config is unset (SMS
//   recipient / SMS from-line) is a skip, not a failure — noted, still 200.
//   While the firm is closed an info / warn email waits: 200 with
//   sent.email false, held_until and a note. A critical one never waits.
//
//   Rate limit 10/hour per ROOT key, in-memory sliding window keyed on
//   req.auth.rootKeyId — a child key (access-control D1) spends its parent's
//   budget, so minting children never multiplies it. Checked AFTER validation so a caller's malformed
//   attempts can't burn the quota it needs for the real alert. The 429 tells
//   the caller to fold overflow into one digest alert. In-memory means
//   per-instance; Cloud Run runs min-instances=1 so this is effectively
//   global, and an occasional second instance doubling the budget is
//   acceptable for an IT-alert path.
//
// Audit: every call — accept and reject — writes admin_audit_log with
// tool='it_alert' (auth-layer rejects are already logged by
// lib/auth.readonly under tool='readonlyKeys'). Audit failure never blocks
// the alert: delivery outranks the trail here.
//
// Out of scope (deliberate, per slice spec): templating, recipient lists,
// dedupe/quiet-hours. YAGNI until triage runs for a few weeks.

const express = require("express");
const router  = express.Router();
const { readonlyApiKeyAuth, requireKeyScope } = require("../lib/auth.readonly");
const { auditAdminAction }   = require("../lib/auth.superuser");
const { getSetting }         = require("../services/settingsService");
const { cfg }                = require("../lib/firmConfig");
const { tenantKey }          = require("../lib/rateLimiter");
const { implicitOnly }       = require("../lib/tenantDefaults");
const { asOperator }         = require("../lib/operatorNotice");

const SUBJECT_MAX    = 200;
const MESSAGE_MAX    = 10_000;
const RATE_LIMIT     = 10;                 // alerts per window per root key
const RATE_WINDOW_MS = 60 * 60 * 1000;     // 1 hour, sliding
const SMS_BODY_MAX   = 400;                // ≤ 3 segments; subject leads

const SEVERITIES = new Set(["info", "warn", "critical"]);

const ipOf = (req) =>
  req.headers["x-forwarded-for"]?.split(",").shift() || req.socket?.remoteAddress;

function trunc(s, n) {
  const str = String(s);
  return str.length > n ? str.slice(0, n - 1) + "…" : str;
}

// ── rate limiter (per-key, sliding window, in-memory) ────────────────────
// Same idiom as lib/auth.superuser's SU limiter, scoped to this route.
const hits = new Map(); // `t<tenant id>:<rootKeyId>` → [epoch ms, …] within the window (T4: key ids collide across tenants)

function rateLimitCheck(keyId) {
  const now    = Date.now();
  const cutoff = now - RATE_WINDOW_MS;
  const arr    = (hits.get(keyId) || []).filter((t) => t >= cutoff);
  if (arr.length >= RATE_LIMIT) {
    hits.set(keyId, arr);
    return { ok: false, retryInMs: arr[0] + RATE_WINDOW_MS - now };
  }
  arr.push(now);
  hits.set(keyId, arr);
  // Opportunistic prune of dead keys so the map can't grow unbounded.
  if (hits.size > 200) {
    for (const [k, a] of hits) {
      if (!a.length || a[a.length - 1] < cutoff) hits.delete(k);
    }
  }
  return { ok: true };
}

// ── audit ────────────────────────────────────────────────────────────────
async function audit(req, status, details, errorMessage, durationMs) {
  try {
    await auditAdminAction(req.db, {
      tool: "it_alert",
      userId: null,
      username: null,
      route: req.originalUrl,
      method: req.method,
      status,
      errorMessage: errorMessage ?? null,
      durationMs,
      ip: ipOf(req),
      userAgent: req.headers["user-agent"] || "unknown",
      details,
    });
  } catch (err) {
    console.error("[api.alertIt] audit write failed:", err.message);
  }
}

// ── route ────────────────────────────────────────────────────────────────
router.post("/api/alert/it", readonlyApiKeyAuth, requireKeyScope("alert"), async (req, res) => {
  const started  = Date.now();
  const db       = req.db;
  const keyId    = req.auth.keyId;
  const keyLabel = req.auth.label;
  const rootKeyId = req.auth.rootKeyId ?? keyId;

  // 1. Validate.
  const body = req.body || {};
  let { subject, message, severity } = body;
  const errors = [];

  if (typeof subject !== "string" || !subject.trim()) {
    errors.push("subject is required (non-empty string)");
  } else if (subject.length > SUBJECT_MAX) {
    errors.push(`subject exceeds ${SUBJECT_MAX} chars`);
  }
  if (typeof message !== "string" || !message.trim()) {
    errors.push("message is required (non-empty string, plain text)");
  } else if (message.length > MESSAGE_MAX) {
    errors.push(`message exceeds ${MESSAGE_MAX} chars`);
  }
  if (severity == null || severity === "") {
    severity = "info";
  } else {
    severity = String(severity).toLowerCase();
    if (severity === "warning") severity = "warn"; // codebase-wide spelling; cheap to accept
    if (!SEVERITIES.has(severity)) {
      errors.push("severity must be one of: info, warn, critical");
    }
  }
  if ("channel" in body) {
    errors.push(
      "channel is not accepted — delivery is derived from severity (critical → email + SMS, otherwise email only)"
    );
  }

  if (errors.length) {
    await audit(req, "rejected_validation", {
      keyId, keyLabel, errors,
      subject: typeof subject === "string" ? trunc(subject, SUBJECT_MAX) : null,
    }, null, Date.now() - started);
    return res.status(400).json({ error: errors.join("; ") });
  }
  subject = subject.trim();

  // 2. Rate limit (post-validation — malformed attempts don't burn quota).
  const rl = rateLimitCheck(tenantKey(req, rootKeyId));
  if (!rl.ok) {
    await audit(req, "rejected_rate_limit", {
      keyId, rootKeyId, keyLabel, severity, subject: trunc(subject, SUBJECT_MAX),
    }, null, Date.now() - started);
    return res.status(429).json({
      error:
        `Rate limit: ${RATE_LIMIT} IT alerts per hour per key — a child key shares its parent's budget. ` +
        `Fold further findings into a single digest alert instead of sending more.`,
      retryInMs: rl.retryInMs,
    });
  }

  const sent     = { email: false, sms: false };
  const notes    = [];
  const failures = [];
  let heldUntil = null;
  let held = false;
  let smsState = "not_applicable";
  // For a caller that is NOT the operator, what comes back — the 502, the
  // notes, the audit row in the CALLER's database — carries fixed sentences
  // only: the operator's numbers, provider errors, missing settings and
  // closed hours are the operator's. The detail goes to the server log.
  let forOther = false;
  const fail = (fixed, detail) => {
    if (!forOther) return failures.push(detail);
    console.error(`[api.alertIt] ${fixed}:`, detail);
    return failures.push(fixed);
  };
  const note = (fixed, detail) => {
    if (!forOther) return notes.push(detail);
    return notes.includes(fixed) ? 0 : notes.push(fixed);
  };

  // Steps 3 and 4 run AS THE OPERATOR (lib/operatorNotice.js): for the operator
  // itself exactly where and as they always did (opDb is req.db, origin null);
  // for another tenant inside the operator's context on the operator's handle,
  // so every setting read below is the operator's, and `origin` names the caller.
  try {
  await asOperator(db, async (opDb, origin) => {
  forOther = !!origin;
  const prefixed = `${origin ? origin.tag : ""}[YC-ALERT:${severity.toUpperCase()}] ${subject}`;
  const text = origin ? `${origin.line}\n\n${message}` : message;

  // 3. Email — every severity.
  try {
    const from =
      ((await getSetting(opDb, "alert_from_email")) || "").trim() ||
      cfg("email_automations") || "";
    if (!from) {
      throw new Error(
        "no sender configured (alert_from_email setting / email_automations / AUTO_EMAIL env)"
      );
    }
    const to = cfg("email_it") || implicitOnly("it@4lsg.com", "email_it");   // read as the operator: the literal answers the wired tenant only
    if (!to) throw new Error("no IT address configured (email_it)");          // an operator that is not the wired tenant, with no row
    // Lazy require — circular-dep safety convention (see lib/alerting.js).
    const emailService = require("../services/emailService");
    // text-only: textToHtml escapes, so message markup renders inert.
    // Critical goes even while the firm is closed; the rest then waits for it to reopen (services/sendGate.js).
    const out = await emailService.sendEmail(opDb, { from, to, subject: prefixed, text, sent_by: 0, purpose: severity === "critical" ? "alert" : "later" });
    if (out && out.held) {
      held = forOther || !!out.until;   // the operator's own: "held" exactly when it has a time, as before
      heldUntil = forOther ? null : out.until;
      note("held", `email not sent yet: ${out.reason}; it goes at ${out.until}`);
    } else {
      sent.email = true;
    }
  } catch (err) {
    fail("email to the operator failed", `email: ${err.message}`);
  }

  // 4. SMS — critical only. Unset config = skip + note; attempted-and-failed
  //    = loud failure.
  if (severity === "critical") {
    try {
      const toSetting = ((await getSetting(opDb, "alert_critical_sms_to")) || "").trim();
      if (!toSetting) {
        smsState = forOther ? "skipped" : "skipped_unset";
        note("sms to the operator skipped", "sms skipped: alert_critical_sms_to unset");
      } else {
        const from =
          (await getSetting(opDb, "sms_staff_from")) ||
          (await getSetting(opDb, "sms_default_from")) ||
          null;
        if (!from) {
          smsState = forOther ? "skipped" : "skipped_no_from";
          note("sms to the operator skipped", "sms skipped: no sms_staff_from / sms_default_from line configured");
        } else {
          const phoneService = require("../services/phoneService");
          const smsBody = trunc(`${prefixed} — ${message}`, SMS_BODY_MAX);   // prefixed already names another tenant
          const recipients = toSetting.split(",").map((s) => s.trim()).filter(Boolean);
          const smsErrors = [];
          for (const to of recipients) {
            try {
              await phoneService.sendSms(opDb, from, to, smsBody, { sentBy: 0, purpose: "alert" });
            } catch (err) {
              smsErrors.push(`${to}: ${err.message}`);
            }
          }
          if (smsErrors.length) {
            fail("sms to the operator failed", `sms: ${smsErrors.join("; ")}`);
            sent.sms = smsErrors.length < recipients.length; // partial truth
            smsState = sent.sms ? "partial" : "failed";
          } else {
            sent.sms = true;
            smsState = "sent";
          }
        }
      }
    } catch (err) {
      fail("sms to the operator failed", `sms: ${err.message}`);
      smsState = "failed";
    }
  }
  }, { kind: "alert" });
  } catch (err) {
    // The operator could not be reached at all (no tenant in context, the
    // operator's handle unavailable): nothing went out, and nothing falls back
    // to the caller's own settings. A fixed sentence (the operator's own call
    // cannot get here); the detail is logged.
    console.error("[api.alertIt] the operator could not be reached:", err && err.message);
    failures.push(err && err.code === "OPERATOR_NOTICE_BUDGET" ? "too many notices to the operator this hour" : "the operator could not be reached");
  }

  // 5. Respond + audit.
  const details = {
    keyId, keyLabel, severity,
    subject: trunc(subject, SUBJECT_MAX),
    sent, sms: smsState,
    ...(notes.length ? { notes } : {}),
    ...(failures.length ? { failures } : {}),
  };

  if (failures.length) {
    await audit(req, "send_failed", details, failures.join(" | "), Date.now() - started);
    return res.status(502).json({
      ok: false, sent,
      error: failures.join(" | "),
      ...(notes.length ? { notes } : {}),
    });
  }

  await audit(req, held ? "held" : "sent", details, null, Date.now() - started);
  return res.json({ ok: true, severity, sent, ...(heldUntil ? { held_until: heldUntil } : {}), ...(notes.length ? { notes } : {}) });
});

// Test seam — jest resets the sliding window between tests.
router._test = {
  resetRateLimit() { hits.clear(); },
  RATE_LIMIT,
};

module.exports = router;
