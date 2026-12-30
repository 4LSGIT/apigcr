// routes/api.hooks.js
//
/**
 * Hook Routes
 * routes/api.hooks.js
 *
 * POST /hooks/:slug         — public receiver endpoint (auth per-hook config;
 *                             no session auth — untouched by the gate below)
 * GET/POST/PUT/DELETE /api/hooks/*      — management (access-control B5):
 *   requireAuth({ audience:'staff', can:'automations.manage', allowApiKey:true })
 *   — roles admin / it / su; x-api-key callers pass (machine trust until B2).
 *   Two reads stay on jwtOrApiKey for every staff user, by ruling:
 *     GET /api/hooks            the list — other pages' pickers (booking views)
 *                               read it. Non-holders get each row WITHOUT
 *                               auth_config / filter_config / transform_config
 *                               / captured_sample (the keys are absent, not
 *                               null); holders get full rows, secrets decrypted
 *                               for the editor (B4 ruling H1).
 *     GET /api/hooks/executions the global feed of the Automation Activity tab —
 *                               explicit columns, no payloads, no configs.
 *
 * Credential CRUD used to live here too (credentials began as hook-target
 * auth). It moved to routes/api.credentials.js once Connections made
 * credentials an app-wide concept.
 *
 * v1.2 — target CRUD now accepts `target_type` and `config` for internal
 * automation targets (workflow / sequence / internal_function). HTTP targets
 * continue to work exactly as before (target_type defaults to 'http').
 */

const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const { getClientIp, tenantKey } = require('../lib/rateLimiter');
const jwtOrApiKey = require('../lib/auth.jwtOrApiKey');
const requireAuth = require('../lib/auth.requireAuth');
const { can } = require('../lib/capabilities');
const credentialUseGate = require('../lib/credentialUseGate');
const hookService = require('../services/hookService');
const { stripCredentialHeaders, configuredHeaderNames } = require('../lib/hookCredentialHeaders');
const { idempotentRequest, sendIdempotencyError } = require('../lib/requestIdempotency');
const actionDispatchers = require('../lib/actionDispatchers');
const internalFunctions = require('../lib/internal_functions'); // __validateParamsMapping
const { listTransforms } = require('../services/hookTransforms');
const { listOperators } = require('../services/hookFilter');
const maintenance = require('../lib/maintenance');
const hookSpool = require('../lib/hookSpool');
const taskQueue = require('../lib/taskQueue');


// Rate limit the public receiver endpoint: 120 req/min per slug+IP. The IP
// is lib/rateLimiter.getClientIp — the visitor's address behind the front
// door, the last X-Forwarded-For element (what req.ip is) otherwise.
const hookReceiveLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 120,
  keyGenerator: (req) => tenantKey(req, `${req.params.slug}:${getClientIp(req)}`),   // a slug is one tenant's row
  standardHeaders: true,
  legacyHeaders: false,
  message: { status: 'error', message: 'Too many requests' },
  validate: false,
});

// Allowed target types — kept in one place so we can validate and expose
// them via /api/hooks/meta for the UI.
const VALID_TARGET_TYPES = ['http', 'workflow', 'sequence', 'internal_function'];
const { refusePromotionalMapping } = require('../lib/promotionalSendGate'); // C7

/** C7: a target mapping send_email's `promotional` needs campaigns.bulk (any writer shape). */
function refusePromotionalTarget(auth, payload) {
  if (!payload || payload.target_type !== 'internal_function' || !payload.config || typeof payload.config !== 'object') return null;
  return refusePromotionalMapping(auth, payload.config.function_name, payload.config.params_mapping);
}

// ─────────────────────────────────────────────────────────────
// SENSITIVE HEADER STRIPPING
//
// The hook receiver puts `req.headers` verbatim into `input.headers`, which
// is then passed to filter / transform / target-delivery code. Transforms
// in 'code' mode get full access to that input (the guest engine hands the
// body the whole input), which means a hook author with code-mode privileges could
// otherwise read any auth header from an inbound request and exfil it via
// an HTTP target.
//
// The specific motivating attack: a workflow webhook step uses an
// 'internal' credential to call /hooks/<slug> on this app's host. The
// internal-cred URL-scope check (lib/credentialInjection) approves the
// call (URL matches APP_URL host), so x-api-key: <INTERNAL_API_KEY>
// reaches the receiver. Without this strip, the configured transform on
// that hook can pull the key out of input.headers and a configured HTTP
// target can POST it to an external URL like webhook.site.
//
// Defense-in-depth: this strip closes the chain even if the URL-scope
// check is misconfigured (e.g., APP_URL env var unset → fails open in
// some future bug).
//
// Denylist rationale:
//   - 'x-api-key'      — our internal cred header; never a legitimate
//                        external-webhook payload field
//   - 'authorization'  — bearer/basic from any other internal auth path
//   - 'cookie'         — session cookies; never a legitimate external
//                        webhook payload field
//   - 'x-hook-key', 'x-signature' — the api_key / hmac auth's default
//                        headers; 'verification-token' — RingCentral's
//                        shared token; and the hook's OWN auth_config.header
//                        (any auth_type): a hook's credential is never data
//                        (lib/hookCredentialHeaders, 2026-11-02)
// External webhook senders (Stripe, Calendly, GitHub, etc.) put their
// signatures in vendor-specific headers (Stripe-Signature, X-Hub-Signature,
// etc.) that are NOT in the denylist, so legitimate use is unaffected.
//
// Express normalizes header keys to lowercase, so the comparison is
// straightforward — but we lowercase explicitly anyway in case middleware
// upstream did something different.
// ─────────────────────────────────────────────────────────────

// The names are lib/hookCredentialHeaders' (static credential names + the
// hook's own auth_config.header + every hook's configured header, any case —
// the union covers an event that fell to _catchall). Until 2026-11-02 only
// x-api-key / authorization / cookie were dropped here, so x-hook-key and
// RingCentral's Verification-Token were stored in every execution row.
function stripSensitiveHeaders(headers, hook, configured) {
  return stripCredentialHeaders(headers, hook, configured);
}

// ─────────────────────────────────────────────────────────────
// CATCH-ALL — reserved slug for unmatched webhooks
//
// If a POST arrives for a slug with no active hook, the receiver falls back
// to the hook with this slug (if it exists and is active) instead of 404ing.
// The execution row records the ATTEMPTED slug (executeHook inserts the slug
// argument, not hook.slug) in hook_executions.slug, and raw_input preserves
// the full payload even when the catch-all's filter suppresses its alert
// targets. No screen shows that column: the hook's Logs table and the
// Activity feed name the catch-all hook, so the attempted slug is read from
// the execution's raw input (meta.slug; _page for a landing post) or by SQL.
//
// Keep the catch-all hook's auth_type = 'none' — senders aimed at a real
// slug won't carry the catch-all's credentials, and a 401 here would drop
// exactly the data this exists to preserve.
// ─────────────────────────────────────────────────────────────

const CATCHALL_SLUG = '_catchall';

// ─────────────────────────────────────────────────────────────
// RECEIVER — the catch-all webhook endpoint
// ─────────────────────────────────────────────────────────────

/**
 * POST /hooks/:slug
 *
 * Receives external webhooks. Authentication is per-hook (not JWT).
 * Returns 200 to the sender — errors are logged internally — with one
 * exception, maintenance (below).
 *
 * ACK FIRST, WORK AFTER (async hook receiver S1, 2026-10-27). The normal path
 * writes the event to hook_executions (hookService.recordExecution — status
 * 'received', queued), rings the Cloud Tasks doorbell
 * (taskQueue.enqueueHookExecutionDispatch → POST /process-hook-execution/:id,
 * routes/process_jobs.js) and answers {status:'received', slug} — about
 * 50–150 ms, no code body of ours in the way; the doorbell RPC itself is
 * capped at 1.5 s (taskQueue.HOOK_DOORBELL_DEADLINE_MS), so a slow Cloud
 * Tasks costs latency the cron repays, never a late answer past RC's 3 s. lib/hookDrain runs filter,
 * transform and targets request-bound from that route, or from the 60 s
 * /process-jobs cron when the doorbell never landed. RingCentral requires the
 * 200 within 3000 ms and blacklists after ~10 min of late answers; a slow hook
 * body (up to 15 s) or a saturated sandbox lane used to make every RC answer
 * late for as long as it lasted. The row is the scheduling authority; the task
 * is a doorbell (the domain_event_queue pattern). Both the INSERT and the
 * enqueue are awaited BEFORE res.json — a detached enqueue starves under Cloud
 * Run's post-response CPU throttle (measured: 37% of detached domain-event
 * doorbells land within 2 s vs 97% of awaited ones). A code filter or
 * transform that finds the sandbox busy is re-queued by the drain and run
 * again a tick later — no sender is asked to redeliver anything.
 *
 * Kill switch: registry key `hook_async_ack` — only an explicit '0' selects
 * the previous SPLIT-PHASE path (filter, transform and the workflow start
 * before the answer). Instances converge within 60 s.
 *
 * MAINTENANCE_MODE=1 (lib/maintenance.js). The pipeline must
 * not run (the database is write-frozen), and "200 no matter what" would then
 * mean "acknowledged and lost". So after the usual lookup + authentication the
 * event is CAPTURED to the hook spool (lib/hookSpool.js) and replayed later
 * through /internal/hook-replay. The 200 body is unchanged when capture
 * succeeds; if the event could NOT be stored — or the hook could not even be
 * looked up — the answer is 503, because for once the honest reply to the
 * sender is "send it again".
 *
 * Capture-mode branch: when hook.capture_mode === 'capturing', we await the
 * pipeline synchronously so we can report {status:'captured',execution_id}
 * back to the sender. The guarded UPDATE inside executeHook is the race-free
 * primitive — concurrent events during a capture window result in exactly
 * one capture; the others fall through to the normal pipeline.
 */
router.post('/hooks/:slug', hookReceiveLimiter, async (req, res) => {
  const validationToken = req.get('Validation-Token');
  // RC subscription validation handshake — echo Validation-Token and return before any DB / auth work. Empty body required; fires once at subscription create. See manual/03-YisraFlow/09-yisrahook.md.
  if (validationToken) {
    res.set('Validation-Token', validationToken);
    return res.status(200).end();
  }

  const { slug } = req.params;
  const db = req.db;

  try {
    // Look up hook for auth check, then pass it through to avoid double lookup
    let hook = await hookService.getHookBySlug(db, slug);
    let unmatched = false;

    // Catch-all fallback: unknown slug → route to the reserved '_catchall'
    // hook so the payload is stored and reviewable instead of dropped.
    // See the CATCHALL_SLUG block above for rationale.
    if (!hook) {
      hook = await hookService.getHookBySlug(db, CATCHALL_SLUG);
      if (!hook) {
        return res.status(404).json({ status: 'error', message: 'Hook not found' });
      }
      unmatched = true;
    }

    // Authenticate
    const auth = hookService.authenticateRequest(hook, req);
    if (!auth.valid) {
      // Auth failures deliberately leave NO hook_executions row (junk stays
      // out of the table), which makes a MISCONFIGURED secret invisible —
      // real deliveries just vanish. Log the rejection so a wrong signing
      // key shows up in Cloud Run logs instead of as silent lead loss.
      // (2026-09-06, added alongside the Calendly timestamped-HMAC flip.)
      console.warn(`[hook] auth failed for ${slug} from ${req.ip}: ${auth.error}`);
      return res.status(401).json({ status: 'error', message: auth.error });
    }

    // Build unified event shape. Credential headers (lib/hookCredentialHeaders:
    // the static names, this hook's own header and every hook's configured
    // header) are stripped BEFORE being placed into input.headers — see the
    // denylist rationale above. Authentication ran on the raw req above, so
    // per-hook HMAC/header auth still works against the unscrubbed headers.
    const input = {
      body: req.body || {},
      headers: stripSensitiveHeaders(req.headers, hook, await configuredHeaderNames(db, req.tenant)),
      query: req.query || {},
      method: req.method,
      meta: {
        source: 'http',
        received_at: new Date().toISOString(),
        slug,
        remote_ip: req.ip,
        ...(unmatched ? { unmatched: true } : {}),
      },
    };

    // Maintenance: capture, do not execute. Sits AFTER authentication (so the
    // spool only ever holds events the hook would have accepted, and a
    // timestamped-HMAC sender is judged now, not at replay) and BEFORE the
    // capture-mode branch below, which writes to `hooks`.
    if (maintenance.isOn()) {
      const spoolId = hookSpool.newSpoolId();
      input.meta.spooled = true;
      input.meta.spool_id = spoolId;
      try {
        const stored = await hookSpool.put({ slug, input, spoolId });
        console.log(`[hook] maintenance: spooled ${slug} as ${spoolId} (${stored.bytes} bytes)`);
        return res.json({ status: 'received', slug });
      } catch (err) {
        console.error(`[hook] maintenance: could NOT spool ${slug} — answering 503 so the sender retries: ${err.message}`);
        return retryLater(res);
      }
    }

    // Capture mode: synchronous so we can respond with the captured status.
    if (hook.capture_mode === 'capturing') {
      try {
        const result = await hookService.executeHook(db, slug, input, { hook });
        if (result && result.status === 'captured') {
          return res.json({ status: 'captured', execution_id: result.execution_id });
        }
        // Race-loser: pipeline ran normally. Respond with the same shape the
        // sender would see outside capture mode — external API surface stays
        // consistent for webhook senders.
        return res.json({ status: 'received', slug });
      } catch (err) {
        console.error(`[hook] Capture-mode pipeline error for ${slug}:`, err);
        return res.status(200).json({ status: 'received', slug });
      }
    }

    // Normal path — ACK FIRST (see the route header). Record, ring, answer.
    // The response body is byte-identical to every earlier contract
    // ({status:'received', slug}, well under RingCentral's 1024-byte cap), and
    // the catch keeps the standing guarantee: our failure never turns into a
    // sender-side retry — a row that could not be written is logged and the
    // sender still gets 200 (the same loss shape the old pipeline had when its
    // INSERT failed). enqueue never rejects; a false return means the cron
    // drains the row within a minute.
    if (asyncAckEnabled()) {
      try {
        const rec = await hookService.recordExecution(db, hook, slug, input, { dedup: true });
        if (rec.duplicate) {
          // The provider sent this event again (hooks.dedup_path, S3). It is
          // already recorded — and probably already ran — so: no row, no
          // doorbell, the same 200 it got the first time. Quo redelivers a few
          // times a week; RingCentral has not been seen to.
          // console.warn, not log: a dedup_path that points at a non-unique
          // field (an event type, a line number) would make EVERY later event
          // a "duplicate" with no row and no Logs-tab trace — this line is the
          // only evidence. (ref/plans.md: an operator-facing guard.)
          console.warn(`[hook] ${slug}: duplicate delivery of provider event ${rec.dedupKey} — already recorded, nothing queued`);
          return res.json({ status: 'received', slug });
        }
        await taskQueue.enqueueHookExecutionDispatch(rec.executionId);
        return res.json({ status: 'received', slug });
      } catch (err) {
        console.error(`[hook] could not record ${slug} (event NOT queued — nothing will run it):`, err);
        if (!res.headersSent) res.status(200).json({ status: 'received', slug });
        return;
      }
    }

    // Kill-switch path (`hook_async_ack` = '0') — the SPLIT-PHASE receiver
    // (2026-08-24 → 2026-10-27): the FAST targets (workflow/sequence) are
    // delivered BEFORE the response, request-bound at full CPU; http /
    // internal_function targets stay detached via the returned `detached`
    // promise. Kept as the rollback for the ack-first path, not as a mode to
    // choose: a slow code body here makes RingCentral late. executeHook
    // inserts its own row CLAIMED, so the drain leaves it alone.
    try {
      const result = await hookService.executeHook(db, slug, input, { hook, splitPhase: true });
      res.json({ status: 'received', slug });
      if (result && result.detached) {
        result.detached.catch((err) => {
          console.error(`[hook] Detached-phase pipeline error for ${slug}:`, err);
        });
      }
    } catch (err) {
      console.error(`[hook] Pipeline error for ${slug}:`, err);
      if (!res.headersSent) res.status(200).json({ status: 'received', slug });
    }

  } catch (err) {
    console.error(`[hook] Receiver error for ${slug}:`, err);
    // In maintenance nothing was stored (the hook lookup itself failed), so a
    // 200 here would be a silent drop — see the route header.
    if (maintenance.isOn()) return retryLater(res);
    // Still return 200 to avoid sender retries on our errors
    res.status(200).json({ status: 'received', slug });
  }
});

// 503 for a hook event that could not be captured during maintenance — the
// one time the honest answer is "send it again" (there is nowhere to put it).
// Short Retry-After: unlike the gate's page-level 503, this is transient.
function retryLater(res) {
  return res.status(503).set('Retry-After', '60').json({
    status: 'error',
    message: 'Temporarily unavailable — retry shortly',
  });
}

// The ack-first kill switch. Deferred require: lib/firmConfig is loaded by the
// app before any route runs, but this file is also mounted bare by tests.
// Only an explicit '0' selects the split-phase path (settingsRegistry
// hook_async_ack); unset, blank or anything else = ack first. The switch is
// the operator's (platformCfg, lib/firmConfig.js PLATFORM_ONLY_KEYS): the
// receiving tenant's own row is not read.
function asyncAckEnabled() {
  const { platformCfg } = require('../lib/firmConfig');
  return platformCfg('hook_async_ack') !== '0';
}

// hooks.dedup_path (S3): a dot-path into the received event naming the
// provider's event id — `body.uuid` (RingCentral), `body.id` (Quo). Segments
// are identifier-ish or array indexes; blank / null clears it. The receiver
// resolves it with hookMapper.resolvePath (hookService.dedupKeyFor).
const DEDUP_PATH_RE = /^[A-Za-z0-9_$-]+(\.[A-Za-z0-9_$-]+)*$/;
function normalizeDedupPath(v) {
  if (v === null || v === undefined) return null;
  const s = String(v).trim();
  return s ? s : null;
}
function validateDedupPath(v) {
  if (v === undefined) return null;
  const s = normalizeDedupPath(v);
  if (s === null) return null;
  if (typeof v !== 'string') return 'dedup_path must be a string (a dot-path such as body.uuid) or null';
  if (s.length > 100) return 'dedup_path must be at most 100 characters';
  if (!DEDUP_PATH_RE.test(s)) return 'dedup_path must be a dot-path of identifier segments, e.g. body.uuid or body.data.0.id';
  return null;
}


// ─────────────────────────────────────────────────────────────
// MANAGEMENT API — Hooks
// ─────────────────────────────────────────────────────────────

// The management gate (B5) — every /api/hooks route below except the list
// and the global executions feed (see the header).
const manageHooks = requireAuth({ audience: 'staff', can: 'automations.manage', allowApiKey: true });

// The credential uses of a hook target (lib/credentialUseGate.js). Every
// caller here holds automations.manage, so the gate lets all of them through
// but one: a sealed code run. The credential is the target's own column, with
// its method and URL; an internal target's config is scanned at any depth.
// For a run a credentialed target is saved only when the WHOLE of it — every
// column below that decides what it sends and when — equals a target stored
// on the same hook; its name, position and active flag are not compared.
const TARGET_JSON_COLUMNS = ['headers', 'config', 'conditions', 'transform_config'];
const TARGET_WHOLE_COLUMNS = ['target_type', 'method', 'url', 'credential_id', 'headers', 'body_mode', 'body_template',
  'config', 'conditions', 'transform_mode', 'transform_config'];
function targetWhole(t) {
  const whole = {};
  for (const k of TARGET_WHOLE_COLUMNS) {
    let v = t[k] === undefined ? null : t[k];
    if (TARGET_JSON_COLUMNS.includes(k) && typeof v === 'string') {
      try { v = JSON.parse(v); } catch { /* compared as the text it is */ }
    }
    if (k === 'credential_id' && (typeof v === 'number' || typeof v === 'string')) v = String(v).trim();
    whole[k] = v;
  }
  return whole;
}
function targetCredentialUses(t) {
  if (!t || typeof t !== 'object') return [];
  const type = t.target_type == null || t.target_type === '' ? 'http' : t.target_type;
  return credentialUseGate.asItem([
    ...credentialUseGate.credentialUses('http', { credential_id: t.credential_id, method: t.method, url: t.url }),
    ...credentialUseGate.credentialUses(`hook_target:${typeof type === 'string' ? type : JSON.stringify(type)}`, t.config),
  ], targetWhole(t));
}
const TARGET_USE_COLUMNS = TARGET_WHOLE_COLUMNS.join(', ');
const storedTargetUses = (db, hookId) => async () => {
  const [rows] = await db.query(`SELECT ${TARGET_USE_COLUMNS} FROM hook_targets WHERE hook_id = ?`, [hookId]);
  return credentialUseGate.mergeUses(rows.map(targetCredentialUses));
};
// The parts of a hook itself that decide which events reach its targets and what they are handed.
const HOOK_SHAPING_FIELDS = ['slug', 'auth_type', 'auth_config', 'filter_mode', 'filter_config', 'transform_mode', 'transform_config', 'dedup_path', 'active'];
function sendCredentialRefusal(res, refusal) {
  if (!refusal) return false;
  const { status, ...body } = refusal;
  res.status(status).json({ status: 'error', ...body });
  return true;
}

// Row keys a non-holder never receives from the list: the per-hook secret,
// the filter/transform logic, and the captured raw payload.
const LIST_HOLDER_ONLY_KEYS = ['auth_config', 'filter_config', 'transform_config', 'captured_sample'];

router.get('/api/hooks', jwtOrApiKey, async (req, res) => {
  try {
    const rows = await hookService.listHooks(req.db);
    const hooks = can(req.auth, 'automations.manage')
      // Secrets decrypted for the editor's display (B4 ruling H1).
      ? rows.map(hookService.withReadableAuth)
      : rows.map((r) => {
          const out = { ...r };
          for (const k of LIST_HOLDER_ONLY_KEYS) delete out[k];
          return out;
        });
    res.json({ status: 'success', hooks });
  } catch (err) {
    console.error('[hook] list error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.get('/api/hooks/meta', manageHooks, async (req, res) => {
  // Return available transforms, operators, and target types for the UI
  res.json({
    status: 'success',
    transforms: listTransforms(),
    operators: listOperators(),
    target_types: VALID_TARGET_TYPES,
  });
});

// ─────────────────────────────────────────────────────────────
// GET /api/hooks/executions — GLOBAL executions list (Slice 7,
// cross-automation Activity tab).
//
// ROUTE-ORDER CRITICAL: this must be registered BEFORE
// GET /api/hooks/:id below, or Express matches '/api/hooks/executions'
// with :id = 'executions' and the handler 404s ("Hook not found").
// /api/hooks/meta above sits before :id for the same reason. The
// existing detail route GET /api/hooks/executions/:id (further down,
// ~L615 in baseline) is unaffected by :id — it has two path segments
// after /api/hooks, which the one-segment :id pattern can't capture —
// and it doesn't conflict with this route either (different segment
// counts).
//
// Query params:
//   status — optional. Single value or comma-separated list drawn from
//            the hook_executions enum: received | filtered | processing |
//            delivered | partial | failed | captured.
//            (Failure statuses for the Activity view: failed, partial.)
//   since  — optional ISO datetime; filters created_at >= since.
//   until  — optional ISO datetime; filters created_at < until (EXCLUSIVE,
//            T7 — a time-cursor pager passes the oldest row it already
//            holds and must not get it back on the next page).
//   limit  — default 50, capped at 200.
//
// Returns { status: 'success', executions: [...] } — each row carries
// the hook name (LEFT JOIN so orphaned executions still list) and a
// delivery_count subquery mirroring the per-hook listExecutions shape.
// ─────────────────────────────────────────────────────────────
router.get('/api/hooks/executions', jwtOrApiKey, async (req, res) => {
  try {
    const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 50));
    const where = ['1=1'];
    const params = [];

    if (req.query.status) {
      const statuses = String(req.query.status)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (statuses.length) {
        where.push(`he.status IN (${statuses.map(() => '?').join(',')})`);
        params.push(...statuses);
      }
    }

    if (req.query.since) {
      const d = new Date(req.query.since);
      if (isNaN(d.getTime())) {
        return res.status(400).json({ status: 'error', message: 'Invalid since datetime' });
      }
      // Server and DB both run in UTC (TZ=UTC); format the cutoff as a
      // UTC 'YYYY-MM-DD HH:MM:SS' literal so a 'Z'-suffixed ISO string
      // from the client never trips MySQL's datetime parsing.
      where.push('he.created_at >= ?');
      params.push(d.toISOString().slice(0, 19).replace('T', ' '));
    }

    // T7: exclusive upper bound — see the param comment above.
    if (req.query.until) {
      const d = new Date(req.query.until);
      if (isNaN(d.getTime())) {
        return res.status(400).json({ status: 'error', message: 'Invalid until datetime' });
      }
      where.push('he.created_at < ?');
      params.push(d.toISOString().slice(0, 19).replace('T', ' '));
    }

    const [rows] = await req.db.query(
      `SELECT he.id, he.hook_id, he.slug, he.status, he.error, he.created_at,
              h.name AS hook_name,
              (SELECT COUNT(*) FROM hook_delivery_logs hdl WHERE hdl.execution_id = he.id) AS delivery_count
       FROM hook_executions he
       LEFT JOIN hooks h ON h.id = he.hook_id
       WHERE ${where.join(' AND ')}
       ORDER BY he.created_at DESC
       LIMIT ?`,
      [...params, limit]
    );

    res.json({ status: 'success', executions: rows });
  } catch (err) {
    console.error('[hook] global executions list error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.get('/api/hooks/:id', manageHooks, async (req, res) => {
  try {
    const hook = await hookService.getHookById(req.db, req.params.id);
    if (!hook) return res.status(404).json({ status: 'error', message: 'Hook not found' });
    // Secrets decrypted for the editor's display (B4 ruling H1).
    res.json({ status: 'success', hook: hookService.withReadableAuth(hook) });
  } catch (err) {
    console.error('[hook] get error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.post('/api/hooks', manageHooks, async (req, res) => {
  try {
    const { slug, name, description, auth_type, auth_config,
            filter_mode, filter_config, transform_mode, transform_config,
            dedup_path, active, targets } = req.body;
    if (!name) return res.status(400).json({ status: 'error', message: 'name is required' });
    const dedupErr = validateDedupPath(dedup_path);
    if (dedupErr) return res.status(400).json({ status: 'error', message: dedupErr });

    // Optional inline targets (A19.0): validated UP FRONT with the same rules
    // as POST /api/hooks/:hookId/targets, created in the same transaction as
    // the hook — one idempotent request births the whole thing (Casey's hook
    // card sends its draft_id as the Idempotency-Key, so a retry cannot mint
    // a second inbound endpoint).
    const inlineTargets = targets === undefined ? [] : targets;
    if (!Array.isArray(inlineTargets) || inlineTargets.length > 5) {
      return res.status(400).json({ status: 'error', message: 'targets must be an array of at most 5' });
    }
    for (let i = 0; i < inlineTargets.length; i++) {
      const vErr = validateTargetPayload(inlineTargets[i], { isUpdate: false });
      if (vErr) return res.status(400).json({ status: 'error', message: `targets[${i}]: ${vErr}` });
      // a new hook has no stored target to keep
      if (sendCredentialRefusal(res, await credentialUseGate.refuseCredentialUse(
        credentialUseGate.callerOf(req), targetCredentialUses(inlineTargets[i])))) return;
      const promo = refusePromotionalTarget(req.auth, inlineTargets[i]);
      if (promo) return res.status(promo.status).json({ status: 'error', message: promo.message });
    }

    const data = {};
    if (slug) data.slug = slug;
    data.name = name;
    if (description !== undefined) data.description = description;
    if (auth_type) data.auth_type = auth_type;
    if (auth_config !== undefined) data.auth_config = JSON.stringify(auth_config);
    if (filter_mode) data.filter_mode = filter_mode;
    if (filter_config !== undefined) data.filter_config = JSON.stringify(filter_config);
    if (transform_mode) data.transform_mode = transform_mode;
    if (transform_config !== undefined) data.transform_config = JSON.stringify(transform_config);
    if (dedup_path !== undefined) data.dedup_path = normalizeDedupPath(dedup_path);
    // active is accepted explicitly so a caller can create a hook DARK
    // (Casey's card always does; the human activates in the editor).
    if (active !== undefined) data.active = active ? 1 : 0;
    data.last_modified_by = req.auth.userId;

    const { value: created, replayed } = await idempotentRequest(req, 'hooks.create', async () => {
      if (!inlineTargets.length) {
        const id = await hookService.createHook(req.db, data);
        return { id, target_ids: [] };
      }
      return req.db.withTransaction(async (conn) => {
        const id = await hookService.createHook(conn, data);
        const target_ids = [];
        for (let i = 0; i < inlineTargets.length; i++) {
          const t = inlineTargets[i];
          const tData = { name: t.name, target_type: t.target_type || 'http' };
          if (t.url !== undefined && t.url !== null && t.url !== '') tData.url = t.url;
          if (t.method) tData.method = t.method;
          if (t.headers !== undefined) tData.headers = JSON.stringify(t.headers);
          if (t.credential_id !== undefined && t.credential_id !== null && t.credential_id !== '') tData.credential_id = t.credential_id;
          if (t.body_mode) tData.body_mode = t.body_mode;
          if (t.body_template !== undefined) tData.body_template = t.body_template;
          if (t.config !== undefined) tData.config = t.config == null ? null : JSON.stringify(t.config);
          if (t.position !== undefined) tData.position = t.position; else tData.position = i;
          if (t.conditions !== undefined) tData.conditions = JSON.stringify(t.conditions);
          if (t.transform_mode) tData.transform_mode = t.transform_mode;
          if (t.transform_config !== undefined) tData.transform_config = JSON.stringify(t.transform_config);
          if (t.active !== undefined) tData.active = t.active ? 1 : 0;
          target_ids.push(await hookService.createTarget(conn, id, tData));
        }
        return { id, target_ids };
      });
    });
    res.json({ status: 'success', ...created, ...(replayed ? { replayed: true } : {}) });
  } catch (err) {
    if (sendIdempotencyError(res, err)) return;
    console.error('[hook] create error:', err);
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ status: 'error', message: 'A hook with this slug already exists' });
    }
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.put('/api/hooks/:id', manageHooks, async (req, res) => {
  try {
    const data = {};
    const allowed = ['slug', 'name', 'description', 'auth_type', 'auth_config',
                     'filter_mode', 'filter_config', 'transform_mode', 'transform_config', 'dedup_path', 'active'];
    const dedupErr = validateDedupPath(req.body.dedup_path);
    if (dedupErr) return res.status(400).json({ status: 'error', message: dedupErr });
    // A sealed code run changes none of these while a target of the hook holds a credential use.
    if (HOOK_SHAPING_FIELDS.some((k) => req.body[k] !== undefined)
      && sendCredentialRefusal(res, await credentialUseGate.refuseRunEdit(
        credentialUseGate.callerOf(req), storedTargetUses(req.db, req.params.id)))) return;
    for (const key of allowed) {
      if (req.body[key] !== undefined) {
        if (key === 'dedup_path') { data.dedup_path = normalizeDedupPath(req.body.dedup_path); continue; }
        // JSON-stringify object fields
        if (['auth_config', 'filter_config', 'transform_config'].includes(key) && typeof req.body[key] === 'object') {
          data[key] = JSON.stringify(req.body[key]);
        } else {
          data[key] = req.body[key];
        }
      }
    }
    data.last_modified_by = req.auth.userId;
    await hookService.updateHook(req.db, req.params.id, data);
    res.json({ status: 'success' });
  } catch (err) {
    console.error('[hook] update error:', err);
    if (err.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ status: 'error', message: 'A hook with this slug already exists' });
    }
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// Deep-copy a hook + its targets. The copy gets a fresh random slug, is
// created INACTIVE, and copies auth verbatim — see hookService.duplicateHook.
// Body is ignored.
router.post('/api/hooks/:id/duplicate', manageHooks, async (req, res) => {
  try {
    // A sealed code run copies no hook whose target holds a credential use.
    if (sendCredentialRefusal(res, credentialUseGate.refuseRunCopy(
      credentialUseGate.callerOf(req), await storedTargetUses(req.db, req.params.id)()))) return;
    const hook = await hookService.duplicateHook(req.db, req.params.id, req.auth.userId);
    if (!hook) return res.status(404).json({ status: 'error', message: 'Hook not found' });
    res.status(201).json({ status: 'success', hook });
  } catch (err) {
    console.error('[hook] duplicate error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.delete('/api/hooks/:id', manageHooks, async (req, res) => {
  try {
    await hookService.deleteHook(req.db, req.params.id);
    res.json({ status: 'success' });
  } catch (err) {
    console.error('[hook] delete error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});


// ─────────────────────────────────────────────────────────────
// MANAGEMENT API — Targets
// ─────────────────────────────────────────────────────────────

// The dispatcher looks the name up as an object key, so ['send_email'] would
// run send_email. An absent name is the callers' own question.
const FUNCTION_NAME_NOT_TEXT = 'config.function_name must be text (the function\'s name)';
const functionNameIsText = (cfg) => cfg.function_name == null || typeof cfg.function_name === 'string';

/**
 * Validate a target payload based on its target_type.
 * @returns {string|null} error message, or null if valid
 */
function validateTargetPayload(body, { isUpdate = false } = {}) {
  const type = body.target_type || 'http';

  if (!VALID_TARGET_TYPES.includes(type)) {
    return `Unknown target_type: "${type}" (allowed: ${VALID_TARGET_TYPES.join(', ')})`;
  }

  // On create, name is required. On update, only validate if provided.
  if (!isUpdate && !body.name) return 'name is required';

  if (type === 'http') {
    // HTTP targets require a URL (on create; on update only if the type is being set)
    if (!isUpdate && !body.url) {
      return 'HTTP targets require url';
    }
    return null;
  }

  // Internal target types require config with type-specific fields
  const cfg = body.config;
  const missingConfig = !cfg || typeof cfg !== 'object';

  if (type === 'workflow') {
    if (!isUpdate && (missingConfig || cfg.workflow_id == null || cfg.workflow_id === '')) {
      return 'workflow targets require config.workflow_id (number)';
    }
    if (cfg && cfg.workflow_id !== undefined && cfg.workflow_id !== null && cfg.workflow_id !== '') {
      const wfId = Number(cfg.workflow_id);
      if (!Number.isInteger(wfId) || wfId <= 0) {
        return 'config.workflow_id must be a positive integer';
      }
    }
    return null;
  }

if (type === 'sequence') {
    // Exactly one of template_type or template_id must be present.
    const hasType = cfg && cfg.template_type !== undefined && cfg.template_type !== null && cfg.template_type !== '';
    const hasId   = cfg && cfg.template_id   !== undefined && cfg.template_id   !== null && cfg.template_id   !== '';

    if (!isUpdate) {
      if (missingConfig) {
        return 'sequence targets require config with template_type or template_id';
      }
      if (hasType && hasId) {
        return 'sequence targets must set exactly one of config.template_type or config.template_id, not both';
      }
      if (!hasType && !hasId) {
        return 'sequence targets require config.template_type (string) or config.template_id (positive integer)';
      }
    } else if (cfg) {
      // On update, if config is provided, still enforce "not both" (but don't
      // require one of them to be set — matches the existing lenient update
      // policy for sequence/template_type-only updates).
      if (hasType && hasId) {
        return 'sequence targets must set exactly one of config.template_type or config.template_id, not both';
      }
    }

    // Type checks on whichever value is present
    if (hasId) {
      const idInt = Number(cfg.template_id);
      if (!Number.isInteger(idInt) || idInt <= 0) {
        return 'config.template_id must be a positive integer';
      }
      // Cascade filters are cascade-mode only
      if ((cfg.appt_type_filter != null && cfg.appt_type_filter !== '') ||
          (cfg.appt_with_filter != null && cfg.appt_with_filter !== '')) {
        return 'config.appt_type_filter and config.appt_with_filter are only valid alongside config.template_type (cascade mode); omit them when using config.template_id';
      }
    }

    if (cfg && cfg.trigger_data_fields !== undefined && !Array.isArray(cfg.trigger_data_fields)) {
      return 'config.trigger_data_fields must be an array of field names';
    }
    return null;
  }

  if (type === 'internal_function') {
    if (!isUpdate && (missingConfig || !cfg.function_name)) {
      return 'internal_function targets require config.function_name (string)';
    }
    if (cfg && !functionNameIsText(cfg)) return FUNCTION_NAME_NOT_TEXT;
    if (cfg && cfg.params_mapping !== undefined
        && (typeof cfg.params_mapping !== 'object' || Array.isArray(cfg.params_mapping))) {
      return 'config.params_mapping must be an object of { paramName: "source" }';
    }
    // params_mapping literal-form checks — currently csvList params
    // (advance_stage guards). See the CSV LIST PARAMS block in
    // lib/internal_functions/index.js. Returns null when function_name is
    // absent or unregistered, so this adds no new failure mode to updates that
    // legitimately omit it.
    if (cfg && typeof cfg.function_name === 'string' && cfg.function_name.trim() !== '') {
      const pmErr = internalFunctions.__validateParamsMapping(
        cfg.function_name.trim(), cfg.params_mapping
      );
      if (pmErr) return pmErr.error;
    }
    return null;
  }

  return null;
}

router.get('/api/hooks/:hookId/targets', manageHooks, async (req, res) => {
  try {
    const hook = await hookService.getHookById(req.db, req.params.hookId);
    if (!hook) return res.status(404).json({ status: 'error', message: 'Hook not found' });
    res.json({ status: 'success', targets: hook.targets });
  } catch (err) {
    console.error('[hook] list targets error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.post('/api/hooks/:hookId/targets', manageHooks, async (req, res) => {
  try {
    const validationError = validateTargetPayload(req.body, { isUpdate: false });
    if (validationError) {
      return res.status(400).json({ status: 'error', message: validationError });
    }
    if (sendCredentialRefusal(res, await credentialUseGate.refuseCredentialUse(
      credentialUseGate.callerOf(req), targetCredentialUses(req.body), storedTargetUses(req.db, req.params.hookId)))) return;
    const promoT = refusePromotionalTarget(req.auth, req.body);
    if (promoT) return res.status(promoT.status).json({ status: 'error', message: promoT.message });

    const { name, position, target_type, method, url, headers, credential_id,
            body_mode, body_template, config, conditions,
            transform_mode, transform_config, active } = req.body;

    const data = { name };
    data.target_type = target_type || 'http';

    // HTTP fields
    if (url !== undefined && url !== null && url !== '') data.url = url;
    if (method) data.method = method;
    if (headers !== undefined) data.headers = JSON.stringify(headers);
    if (credential_id !== undefined && credential_id !== null && credential_id !== '') {
      data.credential_id = credential_id;
    }
    if (body_mode) data.body_mode = body_mode;
    if (body_template !== undefined) data.body_template = body_template;

    // Internal-target config (single JSON column)
    if (config !== undefined) {
      data.config = config == null ? null : JSON.stringify(config);
    }

    // Shared fields
    if (position !== undefined) data.position = position;
    if (conditions !== undefined) data.conditions = JSON.stringify(conditions);
    if (transform_mode) data.transform_mode = transform_mode;
    if (transform_config !== undefined) data.transform_config = JSON.stringify(transform_config);
    if (active !== undefined) data.active = active ? 1 : 0;

    const id = await hookService.createTarget(req.db, req.params.hookId, data);
    res.json({ status: 'success', id });
  } catch (err) {
    console.error('[hook] create target error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.put('/api/hooks/targets/:id', manageHooks, async (req, res) => {
  try {
    const validationError = validateTargetPayload(req.body, { isUpdate: true });
    if (validationError) {
      return res.status(400).json({ status: 'error', message: validationError });
    }
    // The EFFECTIVE target's credential use — the stored row with the body
    // laid over it — against the uses stored on the same hook.
    {
      const [[row]] = await req.db.query(`SELECT hook_id, ${TARGET_USE_COLUMNS} FROM hook_targets WHERE id = ?`, [req.params.id]);
      const eff = {};
      for (const k of TARGET_WHOLE_COLUMNS) {
        eff[k] = req.body && req.body[k] !== undefined ? req.body[k] : (row ? row[k] : undefined);
      }
      if (sendCredentialRefusal(res, await credentialUseGate.refuseCredentialUse(
        credentialUseGate.callerOf(req), targetCredentialUses(eff), row ? storedTargetUses(req.db, row.hook_id) : undefined))) return;
    }
    // C7 round 3: gate the EFFECTIVE target — the stored row merged with the
    // body — or a type flip with no config slips a smuggled mapping through
    // (the same shape as the ingest-action bypass; manageHooks holders are
    // near-admin, the merge is for consistency and depth).
    {
      const [[beforeT]] = await req.db.query('SELECT target_type, config FROM hook_targets WHERE id = ?', [req.params.id]);
      const prevCfg = beforeT && typeof beforeT.config === 'string' ? JSON.parse(beforeT.config) : (beforeT ? beforeT.config : null);
      const eff = {
        target_type: req.body && req.body.target_type !== undefined ? req.body.target_type : (beforeT ? beforeT.target_type : undefined),
        config: req.body && req.body.config !== undefined ? req.body.config : prevCfg,
      };
      // The body may leave target_type out, so validateTargetPayload never saw it as a function target.
      // Text in place of the config object would be parsed and run at delivery, unread by the gate.
      if (eff.target_type === 'internal_function' && (req.body.config !== undefined || req.body.target_type !== undefined) && eff.config != null) {
        if (typeof eff.config !== 'object') return res.status(400).json({ status: 'error', message: 'config must be a JSON object' });
        if (!functionNameIsText(eff.config)) return res.status(400).json({ status: 'error', message: FUNCTION_NAME_NOT_TEXT });
      }
      if (eff.target_type === 'internal_function' && eff.config && typeof eff.config === 'object') {
        const promoU = refusePromotionalMapping(req.auth, eff.config.function_name, eff.config.params_mapping);
        if (promoU) return res.status(promoU.status).json({ status: 'error', message: promoU.message });
      }
    }

    const data = {};
    const allowed = ['name', 'position', 'target_type', 'method', 'url', 'headers', 'credential_id',
                     'body_mode', 'body_template', 'config', 'conditions',
                     'transform_mode', 'transform_config', 'active'];
    const jsonFields = new Set(['headers', 'conditions', 'transform_config', 'config']);

    for (const key of allowed) {
      if (req.body[key] !== undefined) {
        const val = req.body[key];
        if (jsonFields.has(key)) {
          // Allow explicit null to clear the column
          data[key] = val == null ? null : JSON.stringify(val);
        } else {
          data[key] = val;
        }
      }
    }

    if (data.active !== undefined) data.active = data.active ? 1 : 0;

    await hookService.updateTarget(req.db, req.params.id, data);
    res.json({ status: 'success' });
  } catch (err) {
    console.error('[hook] update target error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.delete('/api/hooks/targets/:id', manageHooks, async (req, res) => {
  try {
    await hookService.deleteTarget(req.db, req.params.id);
    res.json({ status: 'success' });
  } catch (err) {
    console.error('[hook] delete target error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});


// ─────────────────────────────────────────────────────────────
// MANAGEMENT API — Test
// ─────────────────────────────────────────────────────────────

/**
 * POST /api/hooks/:id/test
 * Dry-run test: runs the full pipeline without delivery.
 */
router.post('/api/hooks/:id/test', manageHooks, async (req, res) => {
  try {
    const hook = await hookService.getHookById(req.db, req.params.id);
    if (!hook) return res.status(404).json({ status: 'error', message: 'Hook not found' });

    const sampleInput = req.body.input || req.body;

    // Wrap in unified shape if not already
    const input = sampleInput.meta ? sampleInput : {
      body: sampleInput,
      headers: {},
      query: {},
      method: 'POST',
      meta: { source: 'test', received_at: new Date().toISOString(), slug: hook.slug },
    };

    const result = await hookService.executeHook(req.db, hook.slug, input, { dryRun: true });
    res.json({ status: 'success', result });
  } catch (err) {
    console.error('[hook] test error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

/**
 * POST /api/hooks/:id/live-test
 * Full pipeline with real delivery, against a sample input.
 * Mirrors the dry-run endpoint's smart-unwrap so feeding a captured_sample
 * round-trips cleanly (no double-wrap). JWT-protected; bypasses per-hook
 * auth and rate limiting (management-side test, not an external webhook).
 */
router.post('/api/hooks/:id/live-test', manageHooks, async (req, res) => {
  try {
    const hook = await hookService.getHookById(req.db, req.params.id);
    if (!hook) return res.status(404).json({ status: 'error', message: 'Hook not found' });

    const sampleInput = req.body.input || req.body;

    // Wrap in unified shape if not already — same detection as the dry-run route.
    //
    // The already-wrapped branch STAMPS meta rather than passing it through. A
    // captured_sample carries the ORIGINAL meta (source:'http', the original
    // received_at, and the slug of whichever hook captured it), so replaying one
    // landed in hook_executions indistinguishable from a real delivery —
    // including under a DIFFERENT hook's slug. That cost real debugging time
    // (2026-09-06: a hook-32 capture replayed through hook 40 read as a genuine
    // misrouted Calendly invitee.created, and the only tell was that its
    // meta.received_at matched another execution's to the millisecond).
    // body/headers/query/method stay verbatim — only the envelope is corrected,
    // because it must describe THIS fire, not the one that produced the sample.
    const input = sampleInput.meta
      ? {
          ...sampleInput,
          meta: {
            ...sampleInput.meta,
            source:      'live_test',
            slug:        hook.slug,
            replayed_at: new Date().toISOString(),
          },
        }
      : {
          body: sampleInput,
          headers: {},
          query: {},
          method: 'POST',
          meta: { source: 'live_test', received_at: new Date().toISOString(), slug: hook.slug },
        };

    const result = await hookService.executeHook(req.db, hook.slug, input);
    res.json({ status: 'success', result });
  } catch (err) {
    console.error('[hook] live-test error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ─────────────────────────────────────────────────────────────
// MANAGEMENT API — Transform test (stateless)
//
// POST /api/hooks/test-transform
//
// Tests a transform config against sample input WITHOUT loading, saving, or
// executing any hook — the editor's current (unsaved) state is testable.
// Complements /api/hooks/:id/test, which dry-runs the SAVED pipeline.
//
// Body:
//   transform_mode / transform_config — the transform under test
//   input          — sample event; smart-wrapped into the unified
//                    {body,headers,query,method,meta} envelope exactly like
//                    /test and /live-test when not already wrapped
//   slug?          — carried into meta.slug of the wrap (fidelity for
//                    transforms that read it); no lookup is performed
//   pre_transform? — {transform_mode, transform_config} run FIRST; its output
//                    feeds the main transform. Used by the target editor to
//                    chain hook-level transform → target-level transform so
//                    params previews see realistic input.
//   params_mapping? — resolved against the FINAL transform output.
//                    Deliberately resolved with actionDispatchers'
//                    resolveParamsMapping — the copy carrying the Slice 9A
//                    '$' whole-object rule that live delivery runs.
//                    (hookService's local copy, which buildDryRunPreview
//                    uses, lacks the '$' rule — a known preview divergence
//                    this endpoint does not inherit.)
//
// Transform failures are RESULTS (errors[] in a 200), mirroring
// runTransform's own posture; only request-shape problems 400. runTransform
// does not throw on a bad config (an unparseable string config comes back
// `failed: true` with its error, as every transform failure does); the
// safeRun wrapper is a backstop that would give an unexpected throw the same
// errors[] shape.
//
// Response: { status:'success', result: { input, pre?, transform:
//   {output, errors}, resolved_params? } }
// ─────────────────────────────────────────────────────────────

router.post('/api/hooks/test-transform', manageHooks, async (req, res) => {
  try {
    const body = req.body || {};
    const { transform_mode, transform_config, pre_transform, params_mapping, slug } = body;

    if (typeof transform_mode !== 'string' || !transform_mode) {
      return res.status(400).json({ status: 'error', message: 'transform_mode is required' });
    }
    const rawInput = body.input;
    if (rawInput == null || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
      return res.status(400).json({ status: 'error', message: 'input must be a JSON object (the sample event to transform)' });
    }
    if (pre_transform != null && (typeof pre_transform !== 'object' || Array.isArray(pre_transform)
        || typeof pre_transform.transform_mode !== 'string' || !pre_transform.transform_mode)) {
      return res.status(400).json({ status: 'error', message: 'pre_transform must be an object with transform_mode/transform_config' });
    }
    if (params_mapping != null && (typeof params_mapping !== 'object' || Array.isArray(params_mapping))) {
      return res.status(400).json({ status: 'error', message: 'params_mapping must be an object' });
    }

    // Smart-wrap — same detection as /test and /live-test
    const input = rawInput.meta ? rawInput : {
      body: rawInput,
      headers: {},
      query: {},
      method: 'POST',
      meta: {
        source: 'transform_test',
        received_at: new Date().toISOString(),
        ...(typeof slug === 'string' && slug ? { slug } : {}),
      },
    };

    const safeRun = async (mode, config, data) => {
      // An editor test: the guest-code preview lane, never the live hooks lane.
      try { return await hookService.runTransform(mode, config, data, { lane: 'preview' }); }
      catch (err) { return { output: {}, errors: [`Transform failed: ${err.message}`] }; }
    };

    let stageInput = input;
    let pre;
    if (pre_transform) {
      pre = await safeRun(pre_transform.transform_mode, pre_transform.transform_config, input);
      stageInput = pre.output;
    }

    const transform = await safeRun(transform_mode, transform_config, stageInput);

    const result = { input, ...(pre ? { pre } : {}), transform };

    if (params_mapping) {
      // {{setting.…}} values resolve like a real delivery; a bad reference is
      // reported beside the params rather than failing the test.
      try {
        result.resolved_params = await actionDispatchers.resolveParamsMappingWithSettings(req.db, params_mapping, transform.output);
      } catch (err) {
        result.resolved_params = actionDispatchers.resolveParamsMapping(params_mapping, transform.output);
        result.resolved_params_error = err.message;
      }
    }

    res.json({ status: 'success', result });
  } catch (err) {
    console.error('[hook] test-transform error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ─────────────────────────────────────────────────────────────
// CAPTURE MODE CONTROL (slice 2.2)
// Start/stop do NOT clear captured_sample — it's preserved until a
// new capture replaces it.
// ─────────────────────────────────────────────────────────────

router.post('/api/hooks/:id/capture/start', manageHooks, async (req, res) => {
  try {
    const [result] = await req.db.query(
      `UPDATE hooks SET capture_mode = 'capturing' WHERE id = ?`,
      [req.params.id]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ status: 'error', message: 'Hook not found' });
    }
    res.json({ status: 'success', capture_mode: 'capturing' });
  } catch (err) {
    console.error('[hook] capture start error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.post('/api/hooks/:id/capture/stop', manageHooks, async (req, res) => {
  try {
    const [result] = await req.db.query(
      `UPDATE hooks SET capture_mode = 'off' WHERE id = ?`,
      [req.params.id]
    );
    if (result.affectedRows === 0) {
      return res.status(404).json({ status: 'error', message: 'Hook not found' });
    }
    res.json({ status: 'success', capture_mode: 'off' });
  } catch (err) {
    console.error('[hook] capture stop error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// ─────────────────────────────────────────────────────────────
// MANAGEMENT API — Executions / Logs
// ─────────────────────────────────────────────────────────────

router.get('/api/hooks/:hookId/executions', manageHooks, async (req, res) => {
  try {
    const { limit = 50, offset = 0 } = req.query;
    const result = await hookService.listExecutions(req.db, req.params.hookId, { limit, offset });
    res.json({ status: 'success', ...result });
  } catch (err) {
    console.error('[hook] list executions error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.get('/api/hooks/executions/:id', manageHooks, async (req, res) => {
  try {
    const execution = await hookService.getExecution(req.db, req.params.id);
    if (!execution) return res.status(404).json({ status: 'error', message: 'Execution not found' });
    res.json({ status: 'success', execution });
  } catch (err) {
    console.error('[hook] get execution error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});


module.exports = router;