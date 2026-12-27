// routes/scheduled_jobs.js
const express = require("express");
const router = express.Router();
const jwtOrApiKey = require("../lib/auth.jwtOrApiKey");
const ms = require("ms"); //  for parsing "5m", "2h", etc.
const { CronExpressionParser } = require("cron-parser"); // resume → next future tick
const internalFunctions = require("../lib/internal_functions"); // __validateFunctionParams (Slice 5)
const { refusePromotionalWithoutCapability } = require('../lib/promotionalSendGate'); // C7
const { can } = require("../lib/capabilities");
const { credentialUses, refuseCredentialUse, callerOf } = require('../lib/credentialUseGate');
const { plainNumber } = require('../lib/functionLookupKey');
const { escapeLike } = require("../lib/escapeLike");
const { idempotentRequest, sendIdempotencyError } = require("../lib/requestIdempotency");

// Helper: parse delay string to milliseconds
function parseDelay(delayStr) {
  if (!delayStr) return 5000; // default 5 seconds
  const parsed = ms(delayStr);
  if (parsed === undefined) {
    throw new Error(`Invalid delay format: "${delayStr}". Examples: 30s, 5m, 2h, 1d`);
  }
  return parsed;
}

// What a request may ask a job to run (data.type) — one list for POST and PATCH.
// lib/job_executor.js runs more types than these: campaign sends and pumps,
// held messages and calls, task reminders, a composer's scheduled mail. Their
// services write those rows and the executor trusts what the row says (a
// scheduled mail goes out AS its data.user), so no request sets one or rewrites
// one, whoever is asking.
const JOB_DATA_TYPES = ['webhook', 'internal_function', 'custom_code'];

// Row types (scheduled_jobs.type) whose data is an engine's own as well.
const ENGINE_JOB_TYPES = new Set(['sequence_step', 'workflow_resume', 'hook_retry']);

// Fails closed: a stored row whose data.type is not on the list above is an engine's.
function dataIsTheEngines(rowType, stored) {
  const d = typeof stored === 'string' ? JSON.parse(stored) : stored;
  return ENGINE_JOB_TYPES.has(rowType) || !JOB_DATA_TYPES.includes(d && d.type);
}

// ─────────────────────────────────────────────────────────────
// Webhook job-data validation — shared by POST and PATCH.
//
// Mirrors the webhook validation in routes/workflows.js and
// routes/sequences.js (same allowed methods, same FK check on
// credential_id, same timeout cap). Kept local rather than imported
// because each engine's route file is the natural validation seam
// for its own create/update endpoints.
//
// `data` is the parsed jobData object (NOT the JSON string column).
// Returns null on success, or { status, error } on failure.
// ─────────────────────────────────────────────────────────────

const ALLOWED_HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const PLACEHOLDER_RE = /\{\{.*?\}\}/;
const MAX_TIMEOUT_MS = 120000;

async function validateWebhookJobData(db, data) {
  if (!data || typeof data !== 'object') return null; // not our concern
  if (data.type !== 'webhook') return null;

  const { url, method, credential_id, headers, body, timeout_ms } = data;

  if (!url || typeof url !== 'string' || !url.trim()) {
    return { status: 400, error: 'webhook job: url is required (non-empty string)' };
  }
  // Allow {{...}} for forward-compat — scheduled jobs don't currently resolve
  // placeholders in URLs, but the syntax is harmless and matches the workflow
  // and sequence webhook routes.
  if (!PLACEHOLDER_RE.test(url)) {
    try { new URL(url); }
    catch { return { status: 400, error: `webhook job: url is not a valid URL: ${url}` }; }
  }
  if (method !== undefined && method !== null && method !== '') {
    if (typeof method !== 'string' || !ALLOWED_HTTP_METHODS.includes(method.toUpperCase())) {
      return { status: 400, error: `webhook job: method must be one of ${ALLOWED_HTTP_METHODS.join(', ')}` };
    }
  }
  if (credential_id !== undefined && credential_id !== null && credential_id !== '') {
    const n = plainNumber(credential_id);
    if (!Number.isInteger(n) || n <= 0) {
      return { status: 400, error: 'webhook job: credential_id must be a positive integer' };
    }
    const [[row]] = await db.query(`SELECT id FROM credentials WHERE id = ?`, [n]);
    if (!row) {
      return { status: 400, error: `webhook job: credential_id ${n} does not exist in credentials table` };
    }
  }
  if (headers !== undefined && headers !== null) {
    if (typeof headers !== 'object' || Array.isArray(headers)) {
      return { status: 400, error: 'webhook job: headers must be a JSON object' };
    }
  }
  // body intentionally permissive — object, array, string, number all OK
  if (timeout_ms !== undefined && timeout_ms !== null) {
    const n = plainNumber(timeout_ms);
    if (!Number.isInteger(n) || n <= 0 || n > MAX_TIMEOUT_MS) {
      return { status: 400, error: `webhook job: timeout_ms must be a positive integer <= ${MAX_TIMEOUT_MS}` };
    }
  }
  return null;
}

// custom_code gate, mirroring routes/workflows.js refuseCodeStepWithoutCapability.
// This writer was the hole in the original gate (found 2026-10-22, safe-mode
// S2): POST /scheduled-jobs and PATCH /scheduled-jobs/:id both accepted a
// custom_code payload from any staff JWT while the workflow writers were
// gated — and both execute through the same lib/job_executor. Same policy as
// workflows: SAFE mode (code_mode 'safe', QuickJS guest engine —
// lib/safeCodeRunner.js) is open to all staff per Fred's 2026-10-22 ruling;
// STANDARD (absent or 'standard') is arbitrary server-side execution and
// needs automations.manage. Only the literal 'safe' passes ungated; an
// unknown value is a 400, so the gate fails closed.
function refuseStandardCodeJob(auth, code_mode) {
  if (code_mode !== undefined && code_mode !== 'standard' && code_mode !== 'safe') {
    return { status: 400, error: 'code_mode must be "standard" or "safe"' };
  }
  if (code_mode === 'safe') return null;
  if (can(auth, 'automations.manage')) return null;
  return {
    status: 403,
    error: 'standard custom_code jobs require the automations.manage capability',
    message: 'A standard code job runs arbitrary server-side code. Use code_mode "safe", an internal_function or a webhook job — or ask an administrator.'
  };
}

router.post("/scheduled-jobs", jwtOrApiKey, async (req, res) => {
  const db = req.db;
  const {
    type,               // required: "one_time" | "recurring"
    job_type,           // required: "webhook" | "internal_function" | "custom_code"
    name,               // optional but recommended
    description,        // optional free-text note (what/why)
    delay,              // string e.g. "10m", "1h", "30s" - from now
    scheduled_time,     // ISO string e.g. "2026-02-15T14:30:00Z"
    timezone,
    recurrence_rule,    // cron string, only used if type = "recurring"
    max_attempts = 3,
    backoff_seconds = 300,
    max_executions = null,  // optional: stop after N successful executions
    expires_at = null,      // optional: stop after this datetime (ISO string)

    // job-specific payload
    url, method = "GET", headers = {}, body,           // webhook
    credential_id,                                     // webhook (optional, FK → credentials.id)
    timeout_ms,                                        // webhook (optional, capped at 120000ms)
    function_name, params = {},                        // internal_function
    code, input = {}, code_mode,                       // custom_code
  } = req.body;

  // --------------
  // 1. Validation
  // --------------

  if (!["one_time", "recurring"].includes(type)) {
    return res.status(400).json({ error: "type must be 'one_time' or 'recurring'" });
  }

  if (!JOB_DATA_TYPES.includes(job_type)) {
    return res.status(400).json({ error: "job_type must be webhook, internal_function or custom_code" });
  }

  if (max_executions !== null && (isNaN(parseInt(max_executions)) || parseInt(max_executions) < 1)) {
    return res.status(400).json({ error: "max_executions must be a positive integer" });
  }

  let finalExpiresAt = null;
  if (expires_at) {
    finalExpiresAt = new Date(expires_at);
    if (isNaN(finalExpiresAt.getTime())) {
      return res.status(400).json({ error: "expires_at must be a valid ISO datetime" });
    }
  }

  // Build job.data
  let jobData = { type: job_type };

  if (job_type === "webhook") {
    // Bare presence/string check first — validateWebhookJobData below does the
    // full check including URL parse, method enum, credential FK, timeout cap.
    if (!url) return res.status(400).json({ error: "url is required for webhook" });
    jobData.url = url;
    jobData.method = method;
    jobData.headers = headers;
    jobData.body = body;
    if (credential_id !== undefined && credential_id !== null && credential_id !== '') {
      // Coerce to integer here — validation below confirms FK
      jobData.credential_id = typeof credential_id === 'object' ? credential_id : parseInt(credential_id, 10);
    }
    if (timeout_ms !== undefined && timeout_ms !== null && timeout_ms !== '') {
      jobData.timeout_ms = typeof timeout_ms === 'object' ? timeout_ms : parseInt(timeout_ms, 10);
    }

    const v = await validateWebhookJobData(db, jobData);
    if (v) return res.status(v.status).json({ error: v.error });
  } else if (job_type === "internal_function") {
    if (!function_name || typeof function_name !== 'string' || !function_name.trim()) {
      return res.status(400).json({ error: "function_name is required (non-empty string)" });
    }
    jobData.function_name = function_name;
    jobData.params = params;

    // Slice 5 — metadata-driven param validation, shared with the workflow
    // routes via lib/internal_functions. Functions without __meta pass
    // through (engine validates at run time).
    const promo = refusePromotionalWithoutCapability(req.auth, function_name, params);
    if (promo) return res.status(promo.status).json({ error: promo.error, message: promo.message });
    const v = internalFunctions.__validateFunctionParams(function_name, params);
    if (v) return res.status(v.status || 400).json({ error: v.error });
  } else if (job_type === "custom_code") {
    if (!code) return res.status(400).json({ error: "code is required" });
    const g = refuseStandardCodeJob(req.auth, code_mode);
    if (g) return res.status(g.status).json({ error: g.error, message: g.message });
    jobData.code = code;
    jobData.input = input;
    if (code_mode !== undefined) jobData.code_mode = code_mode;
  }

  // Naming a credential needs automations.manage (lib/credentialUseGate.js);
  // a new job has nothing stored to keep.
  {
    const credRefusal = await refuseCredentialUse(callerOf(req), credentialUses(job_type, jobData));
    if (credRefusal) return res.status(credRefusal.status).json(credRefusal);
  }

  // --------------
  // 2. Calculate scheduled_time
  // --------------

  let finalScheduledTime;

  if (scheduled_time) {
    // If timezone is provided, interpret scheduled_time in that timezone and convert to UTC.
    // If no timezone, assume the value is already UTC (backward compatible).
    if (timezone) {
      const { DateTime } = require('luxon');
      const naive = scheduled_time.replace('T', ' ').replace('Z', '').slice(0, 19);
      const localDt = DateTime.fromSQL(naive, { zone: timezone });
      if (!localDt.isValid) {
        return res.status(400).json({ error: `Invalid scheduled_time or timezone: "${scheduled_time}" in "${timezone}"` });
      }
      finalScheduledTime = localDt.toUTC().toJSDate();
      console.log(`[SCHEDULED-JOBS] Converted ${naive} ${timezone} → ${finalScheduledTime.toISOString()} UTC`);
    } else {
      const dt = new Date(scheduled_time);
      if (isNaN(dt.getTime())) {
        return res.status(400).json({ error: "Invalid scheduled_time format (use ISO)" });
      }
      finalScheduledTime = dt;
    }
  } else if (delay) {
    // Parse human duration
    const msDelay = parseDelay(delay);
    finalScheduledTime = new Date(Date.now() + msDelay);
  } else {
    // Default: very soon
    finalScheduledTime = new Date(Date.now() + 5000);
  }

  // --------------
  // 3. Insert
  // --------------

  try {
    // Optional `Idempotency-Key` header: a repeat of the same key replays the
    // first create's result instead of making a second job (the Ask Casey
    // job family sends its draft_id here). A caller that sends no key is
    // completely unaffected (lib/requestIdempotency.js).
    const { value: created, replayed } = await idempotentRequest(req, 'scheduled_jobs.create', async () => {
      const [result] = await db.query(
        `
        INSERT INTO scheduled_jobs
        (type, scheduled_time, status, name, description, data, recurrence_rule, max_attempts, backoff_seconds, max_executions, expires_at)
        VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?)
        `,
        [
          type,
          finalScheduledTime,
          name || `${job_type} job`,
          (typeof description === 'string' && description.trim()) ? description.trim() : null,
          JSON.stringify(jobData),
          type === "recurring" ? recurrence_rule : null,
          max_attempts,
          backoff_seconds,
          max_executions ? parseInt(max_executions) : null,
          finalExpiresAt || null,
        ]
      );

      // Cloud Tasks accelerator (2026-08-23): the default scheduled_time here
      // is now+5s and the documented `delay` param accepts "30s" — API-created
      // one_time jobs can land squarely in the 0–60s cron dead zone. Ring the
      // doorbell for near-immediate ones. Recurring rows are NEVER enqueued:
      // the row id is immortal and rescheduled in place, which fights named-
      // task retention (lib/taskQueue.js header §3a). Awaited — never rejects,
      // bounded ≤15s; failure just means the row rides the cron.
      if (type === 'one_time') {
        const { enqueueJobDispatch, ACCEL_WINDOW_MS } = require('../lib/taskQueue');
        const dueMs = finalScheduledTime.getTime();
        if (Number.isFinite(dueMs) && dueMs <= Date.now() + ACCEL_WINDOW_MS) {
          await enqueueJobDispatch(result.insertId, dueMs);
        }
      }

      return {
        id: result.insertId,
        message: "Job created",
        scheduled_time: finalScheduledTime.toISOString(),
        type,
        job_type,
        max_executions: max_executions ? parseInt(max_executions) : null,
        expires_at: finalExpiresAt ? finalExpiresAt.toISOString() : null,
      };
    });

    res.status(201).json({ ...created, ...(replayed ? { replayed: true } : {}) });
  } catch (err) {
    if (sendIdempotencyError(res, err)) return;
    console.error("Failed to create job:", err);
    res.status(500).json({ error: "Failed to create job", detail: err.message });
  }
});




// GET /scheduled-jobs/:id
router.get("/scheduled-jobs/:id", jwtOrApiKey, async (req, res) => {
  const db = req.db;
  const { id } = req.params;
  const includeHistory = req.query.history === "true";

  // History paging. `?history=true` used to return EVERY job_results row for
  // the job — for a long-lived recurring job that is thousands of rows and
  // megabytes of output_data (live check 2026-09-02: job 867 = 3,025 rows /
  // 1.15 MB, job 4312 = 984 rows / 1.59 MB) sent to a dialog that renders a
  // dozen. Now bounded: default 25, cap 200, with `history_offset` for paging
  // and `history_total` in the response so callers can page or say
  // "showing 25 of 3025". Callers that genuinely want everything walk the
  // offset — no single response is unbounded.
  const HISTORY_DEFAULT_LIMIT = 25;
  const HISTORY_MAX_LIMIT     = 200;
  const historyLimit = Math.min(
    HISTORY_MAX_LIMIT,
    Math.max(1, parseInt(req.query.history_limit, 10) || HISTORY_DEFAULT_LIMIT)
  );
  const historyOffset = Math.max(0, parseInt(req.query.history_offset, 10) || 0);

  try {
    // 1. Get job metadata
    const [jobs] = await db.query(
      `SELECT * FROM scheduled_jobs WHERE id = ?`,
      [id]
    );

    if (jobs.length === 0) {
      return res.status(404).json({ error: "Job not found" });
    }

    const job = jobs[0];

    // Parse JSON data field
    let parsedData = job.data;
    try {
      parsedData = typeof job.data === "string"
        ? JSON.parse(job.data)
        : job.data;
    } catch (err) {
      parsedData = null;
    }

    // 2. Get execution stats
    const [statsRows] = await db.query(
      `
      SELECT 
        COUNT(*) AS total_runs,
        SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS total_failures
      FROM job_results
      WHERE job_id = ?
      `,
      [id]
    );

    const stats = statsRows[0];

    // 3. Get latest execution
    const [latestRows] = await db.query(
      `
      SELECT *
      FROM job_results
      WHERE job_id = ?
      ORDER BY execution_number DESC, attempt DESC
      LIMIT 1
      `,
      [id]
    );

    let latestExecution = null;

    if (latestRows.length > 0) {
      latestExecution = latestRows[0];

      if (latestExecution.output_data) {
        try {
          latestExecution.output_data =
            typeof latestExecution.output_data === "string"
              ? JSON.parse(latestExecution.output_data)
              : latestExecution.output_data;
        } catch {
          latestExecution.output_data = null;
        }
      }
    }

    // 4. Optional history page (bounded — see historyLimit block at top)
    let history = undefined;

    if (includeHistory) {
      const [historyRows] = await db.query(
        `
        SELECT *
        FROM job_results
        WHERE job_id = ?
        ORDER BY execution_number DESC, attempt DESC
        LIMIT ? OFFSET ?
        `,
        [id, historyLimit, historyOffset]
      );

      history = historyRows.map((row) => {
        if (row.output_data) {
          try {
            row.output_data =
              typeof row.output_data === "string"
                ? JSON.parse(row.output_data)
                : row.output_data;
          } catch {
            row.output_data = null;
          }
        }
        return row;
      });
    }

    // 5. Response
    res.json({
      id: job.id,
      name: job.name,
      type: job.type,
      status: job.status,
      scheduled_time: job.scheduled_time,
      recurrence_rule: job.recurrence_rule,
      attempts: job.attempts,
      max_attempts: job.max_attempts,
      backoff_seconds: job.backoff_seconds,
      execution_count: job.execution_count,
      created_at: job.created_at,
      updated_at: job.updated_at,

      data: parsedData,

      max_executions:  job.max_executions || null,
      expires_at:      job.expires_at || null,

      stats: {
        total_runs: stats.total_runs || 0,
        total_failures: stats.total_failures || 0,
      },

      latest_execution: latestExecution,

      ...(includeHistory && {
        history,
        // total_runs counts the same rows the history query pages over, so it
        // doubles as history_total — no second COUNT needed.
        history_total:  Number(stats.total_runs) || 0,
        history_limit:  historyLimit,
        history_offset: historyOffset,
      }),
    });

  } catch (err) {
    console.error("Failed to fetch job:", err);
    res.status(500).json({
      error: "Failed to fetch job",
      detail: err.message,
    });
  }
});

// ─────────────────────────────────────────────────────────────
// GET /scheduled-jobs — list jobs
// ─────────────────────────────────────────────────────────────
router.get("/scheduled-jobs", jwtOrApiKey, async (req, res) => {
  const db = req.db;
  const { status, type, page = 1, limit = 30, search, active } = req.query;
  const offset   = (Math.max(1, parseInt(page)) - 1) * Math.min(100, parseInt(limit));
  const limitInt = Math.min(100, Math.max(1, parseInt(limit)));

  // Optional active filter. active=true → only active (non-paused) jobs;
  // active=false → only paused. Omitted → all. The "show inactive" toggle is
  // default-off, so the UI passes active=true to hide paused jobs.
  const activeFilter = active === undefined ? null : (active === 'true' ? 1 : 0);

  // T7: optional time window. Filters on updated_at, NOT created_at and NOT
  // scheduled_time: updated_at is the row's "last activity" — it moves on
  // every run/state change — and it is what the Activity merge treats as the
  // job's timestamp (normJob). A created_at bound would hide a months-old
  // recurring job that failed an hour ago, the exact row a failure window
  // exists to surface; scheduled_time points at the NEXT occurrence for
  // recurring jobs. `since` is inclusive (>=), `until` EXCLUSIVE (<) for
  // time-cursor paging. When either bound is present the list also orders by
  // updated_at DESC so LIMIT truncation and the cursor walk the same axis;
  // with no bound the order stays scheduled_time DESC exactly as before
  // (scheduledJobs.html and every other existing caller see no change).
  // Parse/format copies GET /api/hooks/executions (400 on garbage, UTC
  // 'YYYY-MM-DD HH:MM:SS' literal — server + DB both run UTC).
  let sinceSql = null;
  let untilSql = null;
  if (req.query.since) {
    const d = new Date(req.query.since);
    if (isNaN(d.getTime())) {
      return res.status(400).json({ error: "Invalid since datetime" });
    }
    sinceSql = d.toISOString().slice(0, 19).replace("T", " ");
  }
  if (req.query.until) {
    const d = new Date(req.query.until);
    if (isNaN(d.getTime())) {
      return res.status(400).json({ error: "Invalid until datetime" });
    }
    untilSql = d.toISOString().slice(0, 19).replace("T", " ");
  }

  try {
    let query  = `SELECT id, type, status, active, name, description, scheduled_time, recurrence_rule,
                    attempts, max_attempts, execution_count, created_at, updated_at
                  FROM scheduled_jobs WHERE 1=1`;
    const params = [];

    if (status) { query += ` AND status = ?`;         params.push(status); }
    if (type)   { query += ` AND type = ?`;           params.push(type); }
    if (search) { query += ` AND (name LIKE ? OR description LIKE ?)`; params.push(`%${escapeLike(search)}%`, `%${escapeLike(search)}%`); }
    if (activeFilter !== null) { query += ` AND active = ?`; params.push(activeFilter); }

    // Hide internal workflow/sequence jobs from the list by default
    if (!req.query.internal) {
      query += ` AND type NOT IN ('workflow_resume', 'sequence_step')`;
    }

    // T7 time window (see parse block above for the updated_at rationale).
    if (sinceSql) { query += ` AND updated_at >= ?`; params.push(sinceSql); }
    if (untilSql) { query += ` AND updated_at < ?`;  params.push(untilSql); }

    // Time-bounded callers page on updated_at, so order by it; everyone else
    // keeps the original scheduled_time ordering. The count query's regex
    // strips whichever ORDER BY is present.
    query += (sinceSql || untilSql)
      ? ` ORDER BY updated_at DESC LIMIT ? OFFSET ?`
      : ` ORDER BY scheduled_time DESC LIMIT ? OFFSET ?`;
    params.push(limitInt, offset);

    const [rows] = await db.query(query, params);

    const countQuery  = query.replace(/SELECT [\s\S]* FROM/, 'SELECT COUNT(*) as total FROM').replace(/ORDER BY[\s\S]*$/, '');
    const countParams = params.slice(0, -2);
    const [[{ total }]] = await db.query(countQuery, countParams);

    res.json({
      success: true,
      jobs: rows,
      pagination: { page: parseInt(page), limit: limitInt, total, totalPages: Math.ceil(total / limitInt) }
    });
  } catch (err) {
    console.error("Failed to list jobs:", err);
    res.status(500).json({ error: "Failed to list jobs", detail: err.message });
  }
});

// ─────────────────────────────────────────────────────────────
// PATCH /scheduled-jobs/:id — edit a job
// Only pending/failed/cancelled jobs can be edited.
// sequence_step rows: only while PENDING (see the guard below).
// `data` may only be one of JOB_DATA_TYPES, on a row that already holds one: an
// engine's row keeps its data whoever asks; its name, time and limits stay open.
// An edit of `data` judges and writes the row under one lock.
// ─────────────────────────────────────────────────────────────
router.patch("/scheduled-jobs/:id", jwtOrApiKey, async (req, res) => {
  const db  = req.db;
  const { id } = req.params;
  const { name, description, scheduled_time, timezone, recurrence_rule, max_attempts, backoff_seconds, data, max_executions, expires_at } = req.body;

  // Returns { refused: { status, body } } or { job, newScheduledDt }.
  const refuse = (status, body) => ({ refused: { status, body } });
  const edit = async (db, locked) => {
    const [[job]] = locked
      ? await db.query(`SELECT id, status, type, data FROM scheduled_jobs WHERE id = ? FOR UPDATE`, [id])
      : await db.query(`SELECT id, status, type FROM scheduled_jobs WHERE id = ?`, [id]);
    if (!job) return refuse(404, { error: "Job not found" });

    if (!['pending', 'failed', 'cancelled'].includes(job.status)) {
      return refuse(409, {
        error: `Cannot edit a job with status '${job.status}'. Only pending, failed, or cancelled jobs can be edited.`
      });
    }

    // Sequence steps: pending only. Editing scheduled_time on a failed or
    // cancelled row resets it to 'pending' (below) — the jobs manager's
    // Retry — and for a sequence step that re-runs the step OUTSIDE the
    // engine's one-job-per-enrollment invariant. Traced 2026-10-12:
    //   - enrollment not active → executeStep skips, leaving a junk
    //     sequence_step_log row (step_number 0);
    //   - enrollment active → the step's action runs again and the advance
    //     rewrites current_step and queues step N+1 unless one is already
    //     pending. After a Recover that is the same step sent twice
    //     (scheduleStepJob only dedupes against pending/running rows); if
    //     the enrollment had moved on, every step in between re-sends.
    // The one shape where it happens to work — a never-recovered enrollment
    // whose step job failed BEFORE its action ran — still sends the step
    // now, whatever its timing rule says, and nothing on the job row tells
    // the operator whether the enrollment has since been recovered. The
    // repair for a stuck enrollment is POST
    // /sequences/enrollments/:id/recover, which re-places the step by its
    // own timing; a pending step is sent early with /fire-next. Same stance
    // as DELETE (refuses engine jobs) and /active (never pauses them). workflow_resume and hook_retry are
    // deliberately NOT covered: retrying a failed resume row is the repair
    // for an execution stranded 'delayed' (POST /executions/:id/resume
    // refuses a live execution), and a hook retry is an explicit re-delivery.
    // Moving a PENDING step's time stays allowed — that is a reschedule.
    if (job.type === 'sequence_step' && job.status !== 'pending') {
      return refuse(409, {
        error: `Cannot edit or retry a ${job.status} sequence step job. `
             + `To restart a stuck enrollment, open it and use "Recover stuck enrollment"; `
             + `to send a pending step early, use Fire Now.`
      });
    }

    const updates = [];
    const params  = [];

    if (name             !== undefined) { updates.push("name = ?");             params.push(name); }
    if (description      !== undefined) { updates.push("description = ?");      params.push((typeof description === 'string' && description.trim()) ? description.trim() : null); }
    let newScheduledDt = null; // hoisted for the post-UPDATE accelerator enqueue
    if (scheduled_time   !== undefined) {
      let dt;
      if (timezone) {
        const { DateTime } = require('luxon');
        const naive = scheduled_time.replace('T', ' ').replace('Z', '').slice(0, 19);
        const localDt = DateTime.fromSQL(naive, { zone: timezone });
        if (!localDt.isValid) return refuse(400, { error: `Invalid scheduled_time or timezone` });
        dt = localDt.toUTC().toJSDate();
      } else {
        dt = new Date(scheduled_time);
        if (isNaN(dt.getTime())) return refuse(400, { error: "Invalid scheduled_time" });
      }
      updates.push("scheduled_time = ?"); params.push(dt);
      newScheduledDt = dt;
    }
    if (recurrence_rule  !== undefined) { updates.push("recurrence_rule = ?");  params.push(recurrence_rule); }
    if (max_attempts     !== undefined) { updates.push("max_attempts = ?");     params.push(parseInt(max_attempts)); }
    if (backoff_seconds  !== undefined) { updates.push("backoff_seconds = ?");  params.push(parseInt(backoff_seconds)); }
    if (data             !== undefined) {
      // A plain object only. Every check below reads the object form, and a
      // JSON string was stored as written and parsed back by the runner — so
      // '{"type":"custom_code",…}' sent as text passed every gate here
      // (found in review, 2026-12-25).
      if (data === null || typeof data !== 'object' || Array.isArray(data)) {
        return refuse(400, { error: "data must be a JSON object" });
      }

      // An engine's row names what the engine will run: a colleague's scheduled
      // mail, a held text, a campaign send, a hook retry's target_id (delivered
      // to with that target's credential, whichever hook it belongs to). Nobody
      // rewrites or retypes one here; its own page changes or cancels it.
      if (dataIsTheEngines(job.type, job.data)) {
        return refuse(409, { error: "This job was created by another part of YisraCase, so what it runs cannot be changed here. Its name and time can." });
      }
      if (!JOB_DATA_TYPES.includes(data.type)) {
        return refuse(400, { error: `data.type must be ${JOB_DATA_TYPES.slice(0, -1).join(", ")} or ${JOB_DATA_TYPES.at(-1)}` });
      }

      // Validate webhook job-data shape if the new data IS a webhook payload.
      const v = await validateWebhookJobData(db, data);
      if (v) return refuse(v.status, { error: v.error });

      // A PATCH replaces the whole data object: a caller without
      // automations.manage keeps the job's stored credential use or names none.
      {
        const credRefusal = await refuseCredentialUse(
          callerOf(req), credentialUses(data.type, data),
          async () => {
            const sd = typeof job.data === 'string' ? JSON.parse(job.data) : job.data;
            return credentialUses(sd.type, sd);
          });
        if (credRefusal) return refuse(credRefusal.status, credRefusal);
      }

      // custom_code data payloads are gated like the create route: a PATCH
      // replaces the whole data object, so it is a code writer too.
      if (data && typeof data === 'object' && data.type === 'custom_code') {
        const g = refuseStandardCodeJob(req.auth, data.code_mode);
        if (g) return refuse(g.status, { error: g.error, message: g.message });
      }

      // Slice 5 — validate internal_function job data (function_name presence
      // + metadata-driven param validation shared with the workflow routes).
      if (data && typeof data === 'object' && data.type === 'internal_function') {
        const fn = data.function_name;
        if (!fn || typeof fn !== 'string' || !fn.trim()) {
          return refuse(400, { error: "internal_function job: function_name is required (non-empty string)" });
        }
        const promo = refusePromotionalWithoutCapability(req.auth, fn, data.params);
        if (promo) return refuse(promo.status, { error: promo.error, message: promo.message });
        const pv = internalFunctions.__validateFunctionParams(fn, data.params);
        if (pv) return refuse(pv.status || 400, { error: pv.error });
      }

      updates.push("data = ?"); params.push(JSON.stringify(data));
    }
    if (max_executions   !== undefined) { updates.push("max_executions = ?");   params.push(max_executions !== null ? parseInt(max_executions) : null); }
    if (expires_at       !== undefined) {
      const dt = expires_at ? new Date(expires_at) : null;
      if (dt && isNaN(dt.getTime())) return refuse(400, { error: "Invalid expires_at" });
      updates.push("expires_at = ?"); params.push(dt || null);
    }

    if (!updates.length) return refuse(400, { error: "Nothing to update" });

    // If rescheduling a failed/cancelled job, reset it to pending
    if (scheduled_time && ['failed', 'cancelled'].includes(job.status)) {
      updates.push("status = 'pending'");
      updates.push("attempts = 0");
    }

    params.push(id);
    await db.query(
      `UPDATE scheduled_jobs SET ${updates.join(", ")}, updated_at = NOW() WHERE id = ?`,
      params
    );
    return { job, newScheduledDt };
  };

  try {
    // The other fields do not depend on what the row holds: no lock.
    const { refused, job, newScheduledDt } = data !== undefined
      ? await db.withTransaction((conn) => edit(conn, true)) : await edit(db, false);
    if (refused) return res.status(refused.status).json(refused.body);

    // Cloud Tasks accelerator (2026-08-23): an admin moving a job to
    // now/near-now expects it to run promptly, but this path UPDATEs in
    // place — no insert-site enqueue exists for it. Ring the doorbell when
    // the NEW time is near-immediate. Recurring rows excluded (immortal id,
    // lib/taskQueue.js header §3a); failed/cancelled rows were reset to
    // pending above whenever scheduled_time is edited, so the targeted
    // claim can take them. The due-time-suffixed task name keeps this
    // distinct from any task the row had at its original schedule.
    if (newScheduledDt && job.type !== 'recurring') {
      const { enqueueJobDispatch, ACCEL_WINDOW_MS } = require('../lib/taskQueue');
      const dueMs = newScheduledDt.getTime();
      if (Number.isFinite(dueMs) && dueMs <= Date.now() + ACCEL_WINDOW_MS) {
        await enqueueJobDispatch(parseInt(id), dueMs);
      }
    }

    res.json({ success: true, id: parseInt(id), message: "Job updated" });
  } catch (err) {
    console.error("Failed to edit job:", err);
    res.status(500).json({ error: "Failed to edit job", detail: err.message });
  }
});

// ─────────────────────────────────────────────────────────────
// PATCH /scheduled-jobs/:id/active — pause (active=0) or resume (active=1)
//
// Pause keeps the row intact (rule + history) but the processor's claim query
// skips it. Resume re-enables it; for a recurring job, scheduled_time is
// advanced to the next future cron tick so a paused-through occurrence is
// skipped rather than fired as a stale catch-up. One-time jobs resume in place
// (they fire on the next processor pass — the user chose to un-pause it).
//
// Eligibility: only user-facing one_time / recurring jobs in pending or failed
// status. Internal engine-managed types (workflow_resume, sequence_step,
// hook_retry) are never pausable — pausing one would strand a workflow,
// sequence step, or retry.
// ─────────────────────────────────────────────────────────────
router.patch("/scheduled-jobs/:id/active", jwtOrApiKey, async (req, res) => {
  const db = req.db;
  const { id } = req.params;
  const { active } = req.body;

  if (typeof active !== 'boolean') {
    return res.status(400).json({ error: "Body must include boolean 'active'" });
  }

  try {
    const [[job]] = await db.query(
      `SELECT id, type, status, active, scheduled_time, recurrence_rule
       FROM scheduled_jobs WHERE id = ?`,
      [id]
    );
    if (!job) return res.status(404).json({ error: "Job not found" });

    // Only user-facing job types are pausable.
    if (!['one_time', 'recurring'].includes(job.type)) {
      return res.status(409).json({
        error: `Cannot pause/resume a '${job.type}' job. Only one_time and recurring jobs support pausing.`
      });
    }

    // Only pending/failed jobs are pausable — running/completed are out of scope.
    if (!['pending', 'failed'].includes(job.status)) {
      return res.status(409).json({
        error: `Cannot pause/resume a job with status '${job.status}'. Only pending or failed jobs.`
      });
    }

    const target = active ? 1 : 0;

    // No-op if already in the requested state.
    if (job.active === target) {
      return res.json({ success: true, id: parseInt(id), active: !!target, message: "No change" });
    }

    const updates = ['active = ?'];
    const params  = [target];

    // Resume of a recurring job: skip to the next future cron tick so we don't
    // fire a stale occurrence the moment the processor next runs.
    if (active && job.type === 'recurring' && job.recurrence_rule) {
      try {
        const interval = CronExpressionParser.parse(job.recurrence_rule, { currentDate: new Date() });
        const nextTime = interval.next().toDate();
        updates.push('scheduled_time = ?');
        params.push(nextTime);
      } catch (e) {
        return res.status(400).json({ error: `Invalid recurrence_rule, cannot compute next run: ${e.message}` });
      }
    }

    params.push(id);
    await db.query(
      `UPDATE scheduled_jobs SET ${updates.join(', ')}, updated_at = NOW() WHERE id = ?`,
      params
    );

    res.json({
      success: true,
      id: parseInt(id),
      active: !!target,
      message: active ? "Job resumed" : "Job paused"
    });
  } catch (err) {
    console.error("Failed to toggle job active:", err);
    res.status(500).json({ error: "Failed to update job", detail: err.message });
  }
});

// ─────────────────────────────────────────────────────────────
// DELETE /scheduled-jobs/:id — cancel/delete a job
// Pending jobs → deleted. Running/completed/failed → marked cancelled (status update).
// ─────────────────────────────────────────────────────────────
router.delete("/scheduled-jobs/:id", jwtOrApiKey, async (req, res) => {
  const db = req.db;
  const { id } = req.params;

  try {
    const [[job]] = await db.query(`SELECT id, status, type FROM scheduled_jobs WHERE id = ?`, [id]);
    if (!job) return res.status(404).json({ error: "Job not found" });

    // Don't allow deleting internal engine jobs
    if (['workflow_resume', 'sequence_step'].includes(job.type)) {
      return res.status(403).json({ error: "Cannot delete internal engine jobs directly" });
    }

    if (job.status === 'pending') {
      await db.query(`DELETE FROM scheduled_jobs WHERE id = ?`, [id]);
      return res.json({ success: true, action: "deleted", message: "Pending job deleted" });
    }

    // For running/completed/failed — mark as cancelled so it won't run again
    await db.query(
      `UPDATE scheduled_jobs SET status = 'cancelled', updated_at = NOW() WHERE id = ?`, [id]
    );
    res.json({ success: true, action: "cancelled", message: `Job cancelled (was ${job.status})` });
  } catch (err) {
    console.error("Failed to delete job:", err);
    res.status(500).json({ error: "Failed to delete job", detail: err.message });
  }
});


module.exports = router;