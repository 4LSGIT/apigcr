// routes/admin.systemAlerts.js
//
// Super-user-only management API for system_alerts. Companion UI:
// public/systemAlerts.html (iframed in index.html's Admin tab).
//
// Background: the sweep (lib/alerting.js) resolves by itself only the alerts
// of its state checks (oauth, stuck runs, start latency, the mail provider);
// everything else (uncaught_exception, action_failed, route_500, …) stays open
// forever and keeps the shell banner up until a human clears it. Until this
// route existed, that meant manual SQL. Now:
//
//   GET  /admin/system-alerts            list + filter + summary counts
//        ?status=open|acked|resolved|all   (default open)
//        &severity=critical|error|warning  (optional)
//        &source=<source>                  (optional)
//        &q=<substring>                    (optional; matches title/message/kind)
//        &limit=<1..500>&offset=<n>        (default 100 / 0)
//   POST /admin/system-alerts/ack        body { ids: [..] }   sets acked_at/acked_by
//   POST /admin/system-alerts/resolve    body { ids: [..] }   sets resolved_at (+ack if not acked)
//   POST /admin/system-alerts/reopen     body { ids: [..] }   clears acked_at/acked_by/resolved_at
//   POST /admin/system-alerts/:id/send-to-operator   no body — mails ONE alert of
//        this firm (title, message, context) to the platform operator, once
//        (tenancy E1; see "send to the operator" below)
//
// Status semantics mirror routes/api.systemStatus.js exactly:
//   open     = resolved_at IS NULL AND acked_at IS NULL   (what the banner counts)
//   acked    = acked_at IS NOT NULL AND resolved_at IS NULL
//   resolved = resolved_at IS NOT NULL
//
// Auth: superuserOnlyFor("system_alerts") — JWT-authed SU humans only,
// rate-limited, rejections audited. Every write is audited to
// admin_audit_log with tool='system_alerts'.

const express = require("express");
const { superuserOnlyFor, auditAdminAction } = require("../lib/auth.superuser");
const { escapeLike } = require("../lib/escapeLike");
const { cfg } = require("../lib/firmConfig");
const { tenantKey } = require("../lib/rateLimiter");
const { asOperator, mark } = require("../lib/operatorNotice");
const emailService = require("../services/emailService");
const appBuild = require("../lib/appBuild");

const router = express.Router();
const guard = superuserOnlyFor("system_alerts");

const SEVERITIES = ["critical", "error", "warning"];
const STATUSES = ["open", "acked", "resolved", "all"];

const ipOf = (req) =>
  req.headers["x-forwarded-for"]?.split(",").shift() || req.socket?.remoteAddress;

// ── helpers ──────────────────────────────────────────────────────────────────

function statusWhere(status) {
  switch (status) {
    case "open":     return "resolved_at IS NULL AND acked_at IS NULL";
    case "acked":    return "acked_at IS NOT NULL AND resolved_at IS NULL";
    case "resolved": return "resolved_at IS NOT NULL";
    default:         return "1=1"; // all
  }
}

// Validates body.ids into a bounded array of positive ints, or null.
function parseIds(body) {
  const ids = Array.isArray(body?.ids) ? body.ids : null;
  if (!ids || !ids.length || ids.length > 500) return null;
  const clean = ids.map(Number).filter((n) => Number.isInteger(n) && n > 0);
  return clean.length === ids.length ? clean : null;
}

async function audit(req, action, details, status = "ok", errorMessage = null, durationMs = null) {
  try {
    await auditAdminAction(req.db, {
      tool: "system_alerts",
      userId: req.auth?.userId,
      username: req.auth?.username,
      route: req.originalUrl,
      method: req.method,
      status,
      errorMessage,
      durationMs,
      ip: ipOf(req),
      userAgent: req.headers["user-agent"],
      details: { action, ...details },
    });
  } catch (e) {
    console.error("system_alerts audit failed:", e.message);
  }
}

// ── GET /admin/system-alerts ─────────────────────────────────────────────────
router.get("/admin/system-alerts", guard, async (req, res) => {
  try {
    const status = STATUSES.includes(req.query.status) ? req.query.status : "open";
    const severity = SEVERITIES.includes(req.query.severity) ? req.query.severity : null;
    const source = typeof req.query.source === "string" && req.query.source.trim()
      ? req.query.source.trim() : null;
    const q = typeof req.query.q === "string" && req.query.q.trim()
      ? req.query.q.trim() : null;
    const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);

    const where = [statusWhere(status)];
    const params = [];
    if (severity) { where.push("severity = ?"); params.push(severity); }
    if (source)   { where.push("source = ?");   params.push(source); }
    if (q) {
      where.push("(title LIKE ? OR message LIKE ? OR kind LIKE ?)");
      const like = `%${escapeLike(q)}%`;
      params.push(like, like, like);
    }
    const whereSql = where.join(" AND ");

    // The two sent-to-operator columns are read when the schema has them
    // (scripts/systemAlertsSentToOperatorMigrate.js). On a schema that lags —
    // the code deployed before the migration ran there — the list reads as it
    // always did and says so (`operator_send: false`): the page then offers
    // no "Send to operator".
    const listSql = (extra) =>
      `SELECT id, source, kind, group_key, severity, title, message, context,
              ref_table, ref_id, digested_at, resolved_at, acked_at, acked_by,
              created_at${extra}
         FROM system_alerts
        WHERE ${whereSql}
        ORDER BY id DESC
        LIMIT ? OFFSET ?`;
    let rows;
    let operatorSend = true;
    try {
      [rows] = await req.db.query(listSql(", sent_to_operator_at, sent_to_operator_by"), [...params, limit, offset]);
    } catch (err) {
      if (!noSuchColumn(err)) throw err;
      operatorSend = false;
      [rows] = await req.db.query(listSql(""), [...params, limit, offset]);
    }

    const [[{ total }]] = await req.db.query(
      `SELECT COUNT(*) AS total FROM system_alerts WHERE ${whereSql}`, params
    );

    // Summary counts are filter-independent — they describe the whole table,
    // matching what the banner / system-status endpoint reports.
    const [[counts]] = await req.db.query(
      `SELECT
         SUM(severity='critical' AND resolved_at IS NULL AND acked_at IS NULL) AS open_critical,
         SUM(severity='error'    AND resolved_at IS NULL AND acked_at IS NULL) AS open_error,
         SUM(severity='warning'  AND resolved_at IS NULL AND acked_at IS NULL) AS open_warning,
         SUM(acked_at IS NOT NULL AND resolved_at IS NULL)                     AS acked,
         SUM(resolved_at >= NOW() - INTERVAL 7 DAY)                            AS resolved_7d,
         SUM(digested_at IS NULL AND acked_at IS NULL AND resolved_at IS NULL) AS undigested
       FROM system_alerts`
    );

    // Distinct sources for the filter dropdown.
    const [srcRows] = await req.db.query(
      `SELECT DISTINCT source FROM system_alerts ORDER BY source`
    );

    res.json({
      rows,
      total,
      limit,
      offset,
      counts: Object.fromEntries(
        Object.entries(counts).map(([k, v]) => [k, Number(v) || 0])
      ),
      sources: srcRows.map((r) => r.source),
      operator_send: operatorSend,
    });
  } catch (err) {
    console.error("GET /admin/system-alerts failed:", err);
    res.status(500).json({ error: "Failed to list alerts" });
  }
});

// ── write actions ────────────────────────────────────────────────────────────
// All three share shape: body {ids}, respond { updated: n }.

async function runAction(req, res, action) {
  const started = Date.now();
  const ids = parseIds(req.body);
  if (!ids) {
    await audit(req, action, { ids: req.body?.ids }, "rejected_bad_ids", "invalid ids");
    return res.status(400).json({ error: "body.ids must be a non-empty array of ints (max 500)" });
  }

  let sql;
  if (action === "ack") {
    // Only rows not already acked/resolved — keeps first-acker attribution.
    sql = `UPDATE system_alerts
              SET acked_at = NOW(), acked_by = ?
            WHERE id IN (?) AND acked_at IS NULL AND resolved_at IS NULL`;
  } else if (action === "resolve") {
    // Resolving implies acknowledging; preserve an existing ack's attribution.
    sql = `UPDATE system_alerts
              SET resolved_at = NOW(),
                  acked_at = COALESCE(acked_at, NOW()),
                  acked_by = COALESCE(acked_by, ?)
            WHERE id IN (?) AND resolved_at IS NULL`;
  } else { // reopen
    sql = `UPDATE system_alerts
              SET acked_at = NULL, acked_by = NULL, resolved_at = NULL
            WHERE id IN (?) AND (acked_at IS NOT NULL OR resolved_at IS NOT NULL)`;
  }

  try {
    const params = action === "reopen"
      ? [ids]
      : [req.auth?.username || `user:${req.auth?.userId}`, ids];
    const [result] = await req.db.query(sql, params);
    await audit(req, action, { ids, updated: result.affectedRows }, "ok", null, Date.now() - started);
    res.json({ updated: result.affectedRows });
  } catch (err) {
    console.error(`POST /admin/system-alerts/${action} failed:`, err);
    await audit(req, action, { ids }, "error", err.message, Date.now() - started);
    res.status(500).json({ error: `Failed to ${action} alerts` });
  }
}

router.post("/admin/system-alerts/ack",     guard, (req, res) => runAction(req, res, "ack"));
router.post("/admin/system-alerts/resolve", guard, (req, res) => runAction(req, res, "resolve"));
router.post("/admin/system-alerts/reopen",  guard, (req, res) => runAction(req, res, "reopen"));

// ── send to the operator ─────────────────────────────────────────────────────
// POST /admin/system-alerts/:id/send-to-operator        (tenancy E1; ref/plans.md
// R2c, Fred's ruling 2026-12-30, thing (1))
//
// A firm's alerts are rows of its OWN database, and the platform operator
// sees a firm's failure as a code only. This is how the firm's superuser hands
// the operator the TEXT of one alert, by their own act: one mail, through
// lib/operatorNotice.js asOperator (kind `alert_report`: the operator's
// mailbox and sender, the operator's database, the origin named in the subject
// and at the top of the body, 30 an hour per firm).
//
//   no body        nothing is read from the request but the id in the path
//   200 { ok: true, sent_to_operator_at, held? }   mailed (or, `held: true`,
//                  stored by the operator's mail service to go out when the
//                  operator reopens) and stamped: sent_to_operator_at / _by
//   400            a bad id, or this firm IS the operator (it has the row)
//   404            no such alert
//   409            already sent (the stamp), or being sent at this moment
//   429            the firm's hourly budget of these notices is spent
//   502            the operator could not be reached or its mail failed — and,
//                  while env OPERATOR_NOTICES says platform, whenever the
//                  platform tenant cannot be had: this notice is sent with
//                  `platformOnly`, so the wired tenant never delivers one
//                  firm's alert text in the platform's place
//   503            this schema lacks the two columns (the migration has not run)
//
// ONE MAIL PER ALERT. The stamp is one conditional UPDATE (… WHERE
// sent_to_operator_at IS NULL) written AFTER the mail service took the
// notice, so a row never says "sent" for a mail that did not leave; two
// requests for one alert at the same moment are held apart in this process
// (`sending`), and across instances the second mail is possible and the
// stamp is still written once.
//
// NOTHING OF THE OPERATOR'S COMES BACK: every refusal is { error, code } — a
// fixed sentence and its key in SENT_SENTENCES — and so is the audit row; the provider's error and the operator's settings go to the
// server log only. Plain text only — the mail service escapes it into HTML.

const SUBJECT_TITLE_MAX = 120;
const MESSAGE_MAX = 32 * 1024;      // characters of the alert's message in the mail
const CONTEXT_MAX = 16 * 1024;      // characters of the alert's context JSON in the mail
const ID_RE = /^[1-9]\d{0,17}$/;

const sending = new Set();          // `t<tenant>:<alert id>` of the sends in flight in this process

const noSuchColumn = (err) => !!err && (err.code === "ER_BAD_FIELD_ERROR" || err.errno === 1054);

// `text` cut to `max` characters, with a line saying how much was left out.
function bounded(text, max) {
  const s = String(text);
  if (s.length <= max) return s;
  return `${s.slice(0, max)}\n… [truncated: the first ${max} of ${s.length} characters]`;
}

// A DATETIME as mysql2 hands it (a Date on a UTC pool) → `YYYY-MM-DD HH:MM:SS UTC`; anything else as text.
function when(v) {
  if (v == null) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : `${v.toISOString().slice(0, 19).replace("T", " ")} UTC`;
  return String(v);
}

// The mail for one alert row: subject and plain text. Built in the SENDING firm's context.
function operatorMail(row, { seen, senderName, senderId }) {
  let ctx = "";
  if (row.context != null && row.context !== "") {
    try { ctx = JSON.stringify(typeof row.context === "string" ? JSON.parse(row.context) : row.context, null, 2); }
    catch (_) { ctx = String(row.context); }
  }
  // One line, and no control character: a subject is a mail HEADER, and the title is whatever raised the alert.
  const oneLine = String(row.title == null ? "" : row.title).replace(/\s+/g, " ").replace(/[\x00-\x1f\x7f]/g, "").trim();
  const title = oneLine.length > SUBJECT_TITLE_MAX ? `${oneLine.slice(0, SUBJECT_TITLE_MAX - 1)}…` : oneLine;
  const facts = [
    ["Sent by", `${senderName} (user ${senderId})`],
    ["Alert", `#${row.id}`],
    ["Severity", row.severity],
    ["Source", row.source],
    ["Kind", row.kind],
    ["Group", row.group_key],
    ["Created", when(row.created_at)],
    ["First seen", seen ? when(seen.first_seen) : null],
    ["Last seen", seen ? when(seen.last_seen) : null],
    ["Occurrences", seen && seen.occurrence_count != null ? String(seen.occurrence_count) : null],
    ["App build", `${appBuild.build}${appBuild.commit ? ` (commit ${String(appBuild.commit).slice(0, 12)})` : ""}`],
  ];
  const text = [
    "A superuser of this firm sent this alert from the firm's own System Alerts to the platform operator.",
    "",
    ...facts.filter(([, v]) => v != null && v !== "").map(([k, v]) => `${k}: ${v}`),
    "",
    "--- title ---",
    String(row.title == null ? "" : row.title),
    "",
    "--- message ---",
    row.message == null || row.message === "" ? "(none)" : bounded(row.message, MESSAGE_MAX),
    "",
    "--- context ---",
    ctx ? bounded(ctx, CONTEXT_MAX) : "(none)",
  ].join("\n");
  return { subject: `[YisraCase] Alert report: ${title || `alert #${row.id}`}`, text };
}

const SENT_SENTENCES = Object.freeze({
  bad_id: "The alert's id must be a whole number.",
  not_found: "There is no such alert.",
  already_sent: "This alert was already sent to the operator.",
  in_flight: "This alert is being sent to the operator at this moment.",
  is_operator: "This firm is the platform operator: the alert is already in the operator's own System Alerts. Nothing was sent.",
  budget: "Too many alerts were sent to the operator this hour. Try again later. Nothing was sent.",
  no_columns: "This firm's database has not been updated for sending alerts to the operator yet. Nothing was sent.",
  failed: "The alert could not be sent to the operator. Nothing was recorded as sent.",
});

router.post("/admin/system-alerts/:id/send-to-operator", guard, async (req, res) => {
  const started = Date.now();
  const say = (status, key, auditStatus) =>
    audit(req, "send_to_operator", { id: String(req.params.id).slice(0, 40) }, auditStatus, SENT_SENTENCES[key], Date.now() - started)
      .then(() => res.status(status).json({ error: SENT_SENTENCES[key], code: key }));

  // The id is the path's own text (always a string), held to digits before it is a SQL parameter.
  if (typeof req.params.id !== "string" || !ID_RE.test(req.params.id)) return say(400, "bad_id", "rejected_bad_id");
  const id = req.params.id;
  const key = tenantKey(req, `alert:${id}`);
  if (sending.has(key)) return say(409, "in_flight", "rejected_in_flight");
  sending.add(key);
  try {
    let row;
    try {
      [[row]] = await req.db.query(
        `SELECT id, source, kind, group_key, severity, title, message, context, created_at, sent_to_operator_at
           FROM system_alerts WHERE id = ? LIMIT 1`, [id]);
    } catch (err) {
      if (noSuchColumn(err)) return await say(503, "no_columns", "rejected_no_columns");
      throw err;
    }
    if (!row) return await say(404, "not_found", "rejected_not_found");
    if (row.sent_to_operator_at != null) return await say(409, "already_sent", "rejected_already_sent");

    // First / last seen and the count are the GROUP's (alert_state); a row without them is sent without.
    let seen = null;
    try {
      [[seen]] = await req.db.query(
        "SELECT first_seen, last_seen, occurrence_count FROM alert_state WHERE group_key = ? LIMIT 1", [String(row.group_key)]);
    } catch (err) {
      console.error("[system-alerts] alert_state read failed (sent without it):", err.message);
    }
    const senderId = Number(req.auth.userId);
    let senderName = req.auth.username || `#${senderId}`;
    try {
      const [[u]] = await req.db.query("SELECT user_name FROM users WHERE user = ? LIMIT 1", [senderId]);
      if (u && u.user_name) senderName = String(u.user_name);
    } catch (err) {
      console.error("[system-alerts] user lookup failed:", err.message);
    }
    const mail = operatorMail(row, { seen: seen || null, senderName, senderId });

    let out;
    try {
      out = await asOperator(req.db, async (opDb, origin) => {
        if (!origin) {
          const own = new Error("the caller is the operator");
          own.code = "OPERATOR_IS_CALLER";
          throw own;
        }
        const to = String(cfg("email_it") || "").trim();
        const from = String(cfg("email_automations") || "").trim();
        if (!to || !from) throw new Error(`the operator has no ${to ? "sender (email_automations)" : "IT address (email_it)"}`);
        const { subject, text } = mark(origin, mail);
        // `later`: set by a person — it waits only while the operator is closed (services/sendGate.js).
        const sent = await emailService.sendEmail(opDb, { from, to, subject, text, sent_by: 0, purpose: "later" });
        return { held: !!(sent && sent.held) };
      }, { kind: "alert_report", platformOnly: true });
    } catch (err) {
      if (err && err.code === "OPERATOR_IS_CALLER") return await say(400, "is_operator", "rejected_is_operator");
      if (err && err.code === "OPERATOR_NOTICE_BUDGET") return await say(429, "budget", "rejected_budget");
      if (err && err.code === "OPERATOR_NOTICE_NO_PLATFORM") {
        console.error("[system-alerts] not sent: the platform operator cannot be had, and an alert's text is never sent by the fallback");
        return await say(502, "failed", "rejected_no_platform");
      }
      console.error("[system-alerts] the notice to the platform operator failed:", (err && err.message) || String(err));
      return await say(502, "failed", "error");
    }

    // The mail service took it (or holds it for the operator's open hours): stamp, once.
    let recorded = true;
    let at = null;
    try {
      await req.db.query(
        `UPDATE system_alerts SET sent_to_operator_at = UTC_TIMESTAMP(), sent_to_operator_by = ?
          WHERE id = ? AND sent_to_operator_at IS NULL`, [senderId, id]);
      const [[now]] = await req.db.query("SELECT sent_to_operator_at FROM system_alerts WHERE id = ? LIMIT 1", [id]);
      at = now && now.sent_to_operator_at != null ? now.sent_to_operator_at : null;
      if (at == null) recorded = false;
    } catch (err) {
      recorded = false;
      console.error("[system-alerts] sent_to_operator stamp failed:", err.message);
    }
    await audit(req, "send_to_operator", { id, held: out.held, recorded }, "ok", null, Date.now() - started);
    return res.json({ ok: true, sent_to_operator_at: at, ...(out.held ? { held: true } : {}), ...(recorded ? {} : { recorded: false }) });
  } catch (err) {
    console.error("POST /admin/system-alerts/:id/send-to-operator failed:", err);
    await audit(req, "send_to_operator", { id }, "error", "failed", Date.now() - started);
    return res.status(500).json({ error: "Failed to send the alert to the operator" });
  } finally {
    sending.delete(key);
  }
});

module.exports = router;