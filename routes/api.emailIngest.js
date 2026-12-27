// routes/api.emailIngest.js
//
/**
 * Email Ingest Routes
 * routes/api.emailIngest.js
 *
 * POST /api/email/ingest — external adapter endpoint
 *
 * Authentication: per-source API key in X-Email-Ingest-Key header.
 * Each row in email_ingest_sources has its own key. Constant-time
 * compare in emailIngestService.authenticate.
 *
 * NOT mounted under JWT — the adapters (SiteGround PHP forwarder
 * pipe-from-Exim, GAS for Gmail) can't carry JWT.
 *
 * Response policy:
 *   401 — bad/missing X-Email-Ingest-Key (writes an auth_failed
 *         execution row so attack patterns surface in the table)
 *   400 — envelope validation failed (writes a validation_failed
 *         execution row, with the parse error in `error`)
 *   500 — unhandled exception, including DB connectivity issues.
 *         Adapter MAY retry on 500.
 *   200 — every other path (logged / duplicate / skipped_firm_to_firm
 *         / structured-log error). The adapter does NOT retry on 200,
 *         even when status='error' in the body; the email_log row
 *         IS persisted in that case and we don't want double-logging.
 *
 * Body: the canonical envelope shape (see worker prompt for the
 *       full 19-key schema and per-field semantics).
 */

const express   = require('express');
const router    = express.Router();
const rateLimit = require('express-rate-limit');
const { getClientIp, tenantKey } = require('../lib/rateLimiter');
const emailIngestService = require('../services/emailIngestService');

// ── Management API (Phase 3 Slice 3.1) deps.
const jwtOrApiKey            = require('../lib/auth.jwtOrApiKey');
const { auditAdminAction }   = require('../lib/auth.superuser');
const suppressionService     = require('../services/emailIngestSuppressionService');
const ruleService            = require('../services/emailIngestRuleService');
const executionsService      = require('../services/emailIngestExecutionsService');
const metaService            = require('../services/emailIngestMetaService');
const sampleService          = require('../services/emailIngestSampleService');
const rulePreview            = require('../services/ingestRulePreviewService');
const ingestCodeGate = require('../lib/ingestCodeGate');
const credentialUseGate = require('../lib/credentialUseGate');

// The credential uses already stored on a rule's actions — what a caller
// without automations.manage may keep (lib/credentialUseGate.js).
async function storedRuleCredentialUses(db, ruleId) {
  const rule = await ruleService.getById(db, ruleId);
  return credentialUseGate.usesOfRows(rule ? rule.actions : [], 'action_type', 'config');
}
const { refusePromotionalIngestRule, refusePromotionalIngestAction, refusePromotionalIngestActionUpdate } = require('../lib/promotionalSendGate'); // C7 re-review B1b + round 3
// The rule edit stamp + change log + stale-edit precondition (A20 slice 1):
// services/ingestRuleChangeLog.js. Every rule / rule-action writer passes the
// actor, and an OPTIONAL `expected_base: { definition_updated_at }` (P11's
// shape, routes/workflows.js) — checked under the rule's row lock inside the
// write's transaction; stale → 409 { error, conflict:{changed,expected,actual} },
// nothing written. Native callers that send none behave as before. The code
// gate stays first: refusal → shape check → service.
const changeLog = require('../services/ingestRuleChangeLog');
const { idempotentRequest, sendIdempotencyError } = require('../lib/requestIdempotency');
// Code-mode bodies run in the QuickJS guest engine in the sandbox child
// (lib/guestCode.js) — every writer and tester that accepts one takes it from
// any staff JWT and refuses it from an API key without automations.manage
// (lib/ingestCodeGate.js; CLAUDE.md, the custom_code invariant).


// ─────────────────────────────────────────────────────────────
// SENSITIVE HEADER STRIPPING
//
// Defense-in-depth: any header we might inadvertently store from
// the inbound request (e.g. for forensic purposes) must NOT carry
// auth material. Mirrors routes/api.hooks.js's denylist with the
// addition of x-email-ingest-key — our own per-source key, which
// is captured in source_id on the execution row and should never
// be redundantly stored in raw_input.
//
// (Slice 1.1 doesn't actually store any headers in raw_input — the
// raw_input column captures only req.body. This helper is here in
// case Phase 2 adds header storage for filter/transform evaluation,
// at which point the denylist applies automatically.)
// ─────────────────────────────────────────────────────────────

const SENSITIVE_HEADER_DENYLIST = new Set([
  'x-api-key',
  'authorization',
  'cookie',
  'x-email-ingest-key',
]);

// eslint-disable-next-line no-unused-vars
function stripSensitiveHeaders(headers) {
  if (!headers || typeof headers !== 'object') return {};
  const out = {};
  for (const k of Object.keys(headers)) {
    if (SENSITIVE_HEADER_DENYLIST.has(String(k).toLowerCase())) continue;
    out[k] = headers[k];
  }
  return out;
}


// ─────────────────────────────────────────────────────────────
// RECEIVER
//
// 60 req/min per IP. Adapter is ours; the limit catches runaway
// loops (Gmail filter loop, PHP forwarder firing in a hot retry
// loop) without affecting normal traffic. Mirrors the receive
// limit on the deprecated /email-router.
//
// Body size: server.js mounts express.json({limit:'10mb'}) globally
// BEFORE the route auto-mount loop, so by the time we get here the
// body is already parsed (or rejected as 413). The canonical envelope's
// raw.body_block can reach ~1 MB; 10 MB is enough headroom. A local
// express.json() here would be a no-op-second (body already parsed
// upstream) and would silently fail to enforce a smaller limit, so
// don't add one.
// ─────────────────────────────────────────────────────────────

const receiveLimiter = rateLimit({
  windowMs:        60 * 1000,
  max:             60,
  keyGenerator:    (req) => tenantKey(req, getClientIp(req)),   // behind the front door: the sender, not Cloudflare; a vendor's address serves every tenant, so per tenant
  standardHeaders: true,
  legacyHeaders:   false,
  message: { status: 'error', message: 'Too many requests' },
  validate: false,
});


/**
 * POST /api/email/ingest
 */
router.post('/api/email/ingest', receiveLimiter, async (req, res) => {
  const db = req.db;

  // ── 1. Auth.
  //   Read the key header. emailIngestService.authenticate returns
  //   either the source row or null.
  const apiKey = req.get('X-Email-Ingest-Key') || '';

  let source;
  try {
    source = await emailIngestService.authenticate(db, apiKey);
  } catch (err) {
    console.error('[email-ingest] auth lookup failed:', err);
    return res.status(500).json({
      status:  'error',
      message: 'auth backend unavailable',
    });
  }

  if (!source) {
    // Write an auth_failed execution row for attack-pattern visibility.
    // source_id=NULL because we have no matched source. error captures
    // whether the key was missing or just wrong — both useful signals.
    const errLabel = apiKey ? 'unknown key' : 'missing key';
    try {
      await db.query(
        `INSERT INTO email_ingest_executions
           (source_id, message_id, status, error, remote_ip)
         VALUES (NULL, NULL, 'auth_failed', ?, ?)`,
        [errLabel, req.ip || null]
      );
    } catch (err) {
      // Don't surface DB-write failure on the auth-failed path; the
      // 401 is the operationally correct response regardless.
      console.error('[email-ingest] failed to write auth_failed execution:', err.message);
    }
    return res.status(401).json({
      status:  'error',
      message: 'invalid api key',
    });
  }

  // ── 2. Dispatch the pipeline.
  let result;
  try {
    result = await emailIngestService.ingestEmail(
      db,
      source,
      req.body,
      req.ip
      // raw_input snapshot defaults to req.body, truncated by the service.
    );
  } catch (err) {
    console.error('[email-ingest] pipeline error:', err);
    // Best-effort execution row with status='error'. If this write
    // also fails, just log; we still return 500.
    try {
      await db.query(
        `INSERT INTO email_ingest_executions
           (source_id, message_id, status, error, remote_ip)
         VALUES (?, NULL, 'error', ?, ?)`,
        [source.id, String(err.message || err).slice(0, 1000), req.ip || null]
      );
    } catch (writeErr) {
      console.error('[email-ingest] failed to write error execution:', writeErr.message);
    }
    return res.status(500).json({
      status:  'error',
      message: 'pipeline error',
    });
  }

  // ── 3. Status-driven response shape.
  if (result.status === 'validation_failed') {
    return res.status(400).json({
      status:       'validation_failed',
      execution_id: result.executionId,
      error:        result.error,
    });
  }

  // All remaining paths return 200. The adapter does NOT retry on
  // 200 — duplicate / skip / structured-log error are all "we got
  // it, move on" outcomes from the sender's perspective.
  const payload = {
    status:       result.status,
    execution_id: result.executionId,
  };
  if (result.logId      != null) payload.log_id       = result.logId;
  if (result.emailLogId != null) payload.email_log_id = result.emailLogId;
  if (result.error      != null) payload.error        = result.error;

  return res.status(200).json(payload);
});


// ═════════════════════════════════════════════════════════════
// MANAGEMENT API (Phase 3 Slice 3.1)
//
// All endpoints below are mounted under /api/email-ingest/ and gated by
// jwtOrApiKey (same as routes/api.hooks.js). The public receiver above
// (/api/email/ingest, singular) is UNCHANGED and stays key-authed.
//
// Writes emit an admin_audit_log row via auditAdminAction(db, {...}),
// matching the credentials endpoints in api.hooks.js. tool = 'email_ingest'.
// last_modified_by is set server-side from req.auth.userId on suppression /
// rule writes (action rows have no such column).
//
// Validation errors thrown by the services (ValidationError, carrying a
// .validationErrors array) are translated to a structured 400 here.
// ═════════════════════════════════════════════════════════════

const EI_TOOL = 'email_ingest';

function _reqMeta(req) {
  return {
    ip:        req.headers['x-forwarded-for']?.split(',').shift() || req.socket?.remoteAddress,
    userAgent: req.headers['user-agent'] || 'unknown',
  };
}

function auditEI(req, { status = 'success', errorMessage, details }) {
  const meta = _reqMeta(req);
  return auditAdminAction(req.db, {
    tool:     EI_TOOL,
    userId:   req.auth?.userId,
    username: req.auth?.username,
    route:    req.originalUrl,
    method:   req.method,
    status,
    ...(errorMessage ? { errorMessage } : {}),
    ...meta,
    details: details || {},
  }).catch((err) => console.error('[email-ingest] audit log failed:', err.message));
}

// Translate a thrown ValidationError into the structured 400 body. Returns
// true if it handled the error (response sent), false otherwise.
function _handleValidationError(err, res) {
  if (err && err.name === 'ValidationError' && Array.isArray(err.validationErrors)) {
    const errs = err.validationErrors;
    if (errs.length === 1) {
      res.status(400).json({
        error:   'validation_failed',
        field:   errs[0].field,
        message: errs[0].message,
      });
    } else {
      res.status(400).json({ error: 'validation_failed', errors: errs });
    }
    return true;
  }
  return false;
}

// The write options for a rule / rule-action service call: the actor, and the
// optional expected_base. A malformed expected_base is a 400 here (returns
// null, response sent) — after the code gate, before the service.
function _ruleWriteOpts(req, res) {
  const expectedBase = req.body ? req.body.expected_base : undefined;
  if (expectedBase !== undefined) {
    const message = changeLog.expectedBaseShapeError(expectedBase);
    if (message) {
      res.status(400).json({ error: 'validation_failed', field: 'expected_base', message });
      return null;
    }
  }
  return { actor: changeLog.actorFromAuth(req.auth), expectedBase };
}

// A stale expected_base → the structured 409. Returns true if handled.
function _handleStaleDefinition(err, res) {
  if (err && err.name === 'StaleDefinitionError') {
    res.status(409).json(changeLog.conflictBody(err));
    return true;
  }
  return false;
}


// ─────────────────────────────────────────────────────────────
// SUPPRESSIONS
// ─────────────────────────────────────────────────────────────

router.get('/api/email-ingest/suppressions', jwtOrApiKey, async (req, res) => {
  try {
    const suppressions = await suppressionService.listAll(req.db);
    res.json({ status: 'success', suppressions });
  } catch (err) {
    console.error('[email-ingest] list suppressions error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.get('/api/email-ingest/suppressions/:id', jwtOrApiKey, async (req, res) => {
  try {
    const row = await suppressionService.getById(req.db, req.params.id);
    if (!row) return res.status(404).json({ status: 'error', message: 'Suppression not found' });
    res.json({ status: 'success', suppression: row });
  } catch (err) {
    console.error('[email-ingest] get suppression error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.post('/api/email-ingest/suppressions', jwtOrApiKey, async (req, res) => {
  try {
    if (ingestCodeGate.sendRefusal(res, ingestCodeGate.refuseIngestCodeWithoutCapability(
      req.auth, ingestCodeGate.suppressionWriteCarriesCode(req.body, null)))) return;
    const row = await suppressionService.create(req.db, req.body, req.auth.userId);
    auditEI(req, { details: { entity: 'suppression', entity_id: row.id, after: row } });
    res.status(201).json({ status: 'success', suppression: row });
  } catch (err) {
    if (_handleValidationError(err, res)) return;
    console.error('[email-ingest] create suppression error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.put('/api/email-ingest/suppressions/:id', jwtOrApiKey, async (req, res) => {
  try {
    const before = await suppressionService.getById(req.db, req.params.id);
    if (!before) return res.status(404).json({ status: 'error', message: 'Suppression not found' });
    if (ingestCodeGate.sendRefusal(res, ingestCodeGate.refuseIngestCodeWithoutCapability(
      req.auth, ingestCodeGate.suppressionWriteCarriesCode(req.body, before)))) return;

    const after = await suppressionService.update(req.db, req.params.id, req.body, req.auth.userId);
    auditEI(req, { details: { entity: 'suppression', entity_id: Number(req.params.id), before, after } });
    res.json({ status: 'success', suppression: after });
  } catch (err) {
    if (_handleValidationError(err, res)) return;
    console.error('[email-ingest] update suppression error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.delete('/api/email-ingest/suppressions/:id', jwtOrApiKey, async (req, res) => {
  try {
    const before = await suppressionService.getById(req.db, req.params.id);
    if (!before) return res.status(404).json({ status: 'error', message: 'Suppression not found' });

    await suppressionService.remove(req.db, req.params.id);
    auditEI(req, { details: { entity: 'suppression', entity_id: Number(req.params.id), before } });
    res.status(204).end();
  } catch (err) {
    console.error('[email-ingest] delete suppression error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});


// ─────────────────────────────────────────────────────────────
// RULES
// ─────────────────────────────────────────────────────────────

router.get('/api/email-ingest/rules', jwtOrApiKey, async (req, res) => {
  try {
    const rules = await ruleService.listAll(req.db);
    res.json({ status: 'success', rules });
  } catch (err) {
    console.error('[email-ingest] list rules error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.get('/api/email-ingest/rules/:id', jwtOrApiKey, async (req, res) => {
  try {
    const rule = await ruleService.getById(req.db, req.params.id);
    if (!rule) return res.status(404).json({ status: 'error', message: 'Rule not found' });
    res.json({ status: 'success', rule });
  } catch (err) {
    console.error('[email-ingest] get rule error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.post('/api/email-ingest/rules', jwtOrApiKey, async (req, res) => {
  try {
    if (ingestCodeGate.sendRefusal(res, ingestCodeGate.refuseIngestCodeWithoutCapability(
      req.auth, ingestCodeGate.ruleWriteCarriesCode(req.body, null)))) return;
    // Inline actions of a create: nothing is stored, so naming a credential
    // needs the capability.
    if (ingestCodeGate.sendRefusal(res, await credentialUseGate.refuseCredentialUse(
      credentialUseGate.callerOf(req), credentialUseGate.usesOfRows(
        req.body && Array.isArray(req.body.actions) ? req.body.actions : [], 'action_type', 'config')))) return;
    const promo = refusePromotionalIngestRule(req.auth, req.body);
    if (promo) return res.status(promo.status).json({ status: 'error', message: promo.message });
    // Optional Idempotency-Key (A20.2 — Ask Casey's rule card sends its
    // draft_id): a retry replays the first create instead of minting a second
    // rule. No key = the native editor's create, unchanged. A refusal (400)
    // releases the claim.
    const { value: rule, replayed } = await idempotentRequest(req, 'email_ingest.rules_create', () =>
      ruleService.createRule(req.db, req.body, req.auth.userId,
        { actor: changeLog.actorFromAuth(req.auth) }));
    if (!replayed) auditEI(req, { details: { entity: 'rule', entity_id: rule.id, after: rule } });
    res.status(201).json({ status: 'success', rule, ...(replayed ? { replayed: true } : {}) });
  } catch (err) {
    if (sendIdempotencyError(res, err)) return;
    if (_handleValidationError(err, res)) return;
    console.error('[email-ingest] create rule error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.put('/api/email-ingest/rules/:id', jwtOrApiKey, async (req, res) => {
  try {
    const before = await ruleService.getById(req.db, req.params.id);
    if (!before) return res.status(404).json({ status: 'error', message: 'Rule not found' });
    if (ingestCodeGate.sendRefusal(res, ingestCodeGate.refuseIngestCodeWithoutCapability(
      req.auth, ingestCodeGate.ruleWriteCarriesCode(req.body, before)))) return;
    const opts = _ruleWriteOpts(req, res);
    if (!opts) return;

    const after = await ruleService.updateRule(req.db, req.params.id, req.body, req.auth.userId, opts);
    auditEI(req, { details: { entity: 'rule', entity_id: Number(req.params.id), before, after } });
    res.json({ status: 'success', rule: after });
  } catch (err) {
    if (_handleStaleDefinition(err, res)) return;
    if (_handleValidationError(err, res)) return;
    console.error('[email-ingest] update rule error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.delete('/api/email-ingest/rules/:id', jwtOrApiKey, async (req, res) => {
  try {
    const before = await ruleService.getById(req.db, req.params.id);
    if (!before) return res.status(404).json({ status: 'error', message: 'Rule not found' });
    const opts = _ruleWriteOpts(req, res);
    if (!opts) return;

    await ruleService.deleteRule(req.db, req.params.id, opts);
    auditEI(req, { details: { entity: 'rule', entity_id: Number(req.params.id), before } });
    res.status(204).end();
  } catch (err) {
    if (_handleStaleDefinition(err, res)) return;
    console.error('[email-ingest] delete rule error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

// Deep-copy a rule + its actions. The copy is created INACTIVE with name
// "<source> (copy)" — see ruleService.duplicateRule. The body is ignored except
// an optional expected_base, which guards the SOURCE rule.
router.post('/api/email-ingest/rules/:id/duplicate', jwtOrApiKey, async (req, res) => {
  try {
    const opts = _ruleWriteOpts(req, res);
    if (!opts) return;
    // A sealed code run copies no rule that holds a credential use; anyone else copies as before.
    if (ingestCodeGate.sendRefusal(res, credentialUseGate.refuseRunCopy(
      credentialUseGate.callerOf(req), await storedRuleCredentialUses(req.db, req.params.id)))) return;
    const rule = await ruleService.duplicateRule(req.db, req.params.id, req.auth.userId, opts);
    if (!rule) return res.status(404).json({ status: 'error', message: 'Rule not found' });
    auditEI(req, { details: { entity: 'rule', entity_id: rule.id, duplicated_from: Number(req.params.id), after: rule } });
    res.status(201).json({ status: 'success', rule });
  } catch (err) {
    if (_handleStaleDefinition(err, res)) return;
    console.error('[email-ingest] duplicate rule error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});


// ─────────────────────────────────────────────────────────────
// RULE ACTIONS
// ─────────────────────────────────────────────────────────────

router.post('/api/email-ingest/rules/:id/actions', jwtOrApiKey, async (req, res) => {
  try {
    const promoA = refusePromotionalIngestAction(req.auth, req.body);
    if (promoA) return res.status(promoA.status).json({ status: 'error', message: promoA.message });
    if (ingestCodeGate.sendRefusal(res, await credentialUseGate.refuseCredentialUse(
      credentialUseGate.callerOf(req), credentialUseGate.credentialUses(req.body && req.body.action_type, req.body && req.body.config),
      () => storedRuleCredentialUses(req.db, req.params.id)))) return;
    const opts = _ruleWriteOpts(req, res);
    if (!opts) return;
    const action = await ruleService.addAction(req.db, req.params.id, req.body, opts);
    if (action === null) return res.status(404).json({ status: 'error', message: 'Rule not found' });
    auditEI(req, { details: { entity: 'rule_action', entity_id: action.id, rule_id: Number(req.params.id), after: action } });
    res.status(201).json({ status: 'success', action });
  } catch (err) {
    if (_handleStaleDefinition(err, res)) return;
    if (_handleValidationError(err, res)) return;
    console.error('[email-ingest] add action error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.put('/api/email-ingest/rule-actions/:id', jwtOrApiKey, async (req, res) => {
  try {
    const before = await ruleService.getActionById(req.db, req.params.id);
    if (!before) return res.status(404).json({ status: 'error', message: 'Action not found' });
    // The gate judges the EFFECTIVE action (stored + body merged): a type flip
    // with no config, or a config change with no type, both land here.
    const promoU = refusePromotionalIngestActionUpdate(req.auth, before, req.body);
    if (promoU) return res.status(promoU.status).json({ status: 'error', message: promoU.message });
    // The EFFECTIVE action again (stored + body merged), as the gate above.
    {
      const b = req.body || {};
      if (ingestCodeGate.sendRefusal(res, await credentialUseGate.refuseCredentialUse(
        credentialUseGate.callerOf(req),
        credentialUseGate.credentialUses(
          b.action_type !== undefined ? b.action_type : before.action_type,
          b.config !== undefined ? b.config : before.config),
        () => storedRuleCredentialUses(req.db, before.rule_id)))) return;
    }
    const opts = _ruleWriteOpts(req, res);
    if (!opts) return;

    const after = await ruleService.updateAction(req.db, req.params.id, req.body, opts);
    auditEI(req, { details: { entity: 'rule_action', entity_id: Number(req.params.id), before, after } });
    res.json({ status: 'success', action: after });
  } catch (err) {
    if (_handleStaleDefinition(err, res)) return;
    if (_handleValidationError(err, res)) return;
    console.error('[email-ingest] update action error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.delete('/api/email-ingest/rule-actions/:id', jwtOrApiKey, async (req, res) => {
  try {
    const before = await ruleService.getActionById(req.db, req.params.id);
    if (!before) return res.status(404).json({ status: 'error', message: 'Action not found' });
    const opts = _ruleWriteOpts(req, res);
    if (!opts) return;

    await ruleService.deleteAction(req.db, req.params.id, opts);
    auditEI(req, { details: { entity: 'rule_action', entity_id: Number(req.params.id), before } });
    res.status(204).end();
  } catch (err) {
    if (_handleStaleDefinition(err, res)) return;
    console.error('[email-ingest] delete action error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});


// ─────────────────────────────────────────────────────────────
// EXECUTIONS (read-only)
// ─────────────────────────────────────────────────────────────

// NOTE ON `status`: this endpoint takes ONE enum value. executionsService
// .list() validates it against VALID_STATUSES and SILENTLY DROPS anything
// unrecognized rather than erroring — so `?status=error,validation_failed`
// does not filter, it returns EVERY row while looking like it worked. Do not
// copy the comma-list idiom from /api/hooks/executions (which does split on
// commas). Callers wanting several statuses must issue parallel requests.
//
// T2 adds two flags:
//   slim=true        drop raw_input from the rows (~16.5 KB/row on live data)
//   has_failure=true only rows whose Layer-3 actions failed — NOT the same as
//                    a failure `status`, which stays green in that case
router.get('/api/email-ingest/executions', jwtOrApiKey, async (req, res) => {
  try {
    // has_match is TRI-STATE again as of T8. T6/F-4 had collapsed it to
    // true-or-absent because the SERVICE had no false predicate, so a parsed
    // `false` was silently identical to omitting the param. The service now
    // has that predicate (metadata->>'$.matched_rules' IS NULL), which is
    // exactly the precondition T6/F-4 named, so the false branch is live:
    // has_match=false means "rows where NO rule matched".
    const hasMatch = req.query.has_match === 'true'  ? true
                   : req.query.has_match === 'false' ? false
                   : undefined;

    // T8 — rule-scoped filters.
    //   rule_id       matched THAT rule (metadata.matched_rules)
    //   action_status an action outcome with that status; scoped to rule_id
    //                 when both are present.
    // Both are REJECTED with 400 on a bad value rather than silently dropped:
    // the whole point of these filters is answering "did rule N fire", and a
    // silently-ignored filter answers "yes" for every row on the page.
    let ruleId;
    if (req.query.rule_id !== undefined && req.query.rule_id !== '') {
      ruleId = Number(req.query.rule_id);
      if (!Number.isInteger(ruleId) || ruleId < 1) {
        return res.status(400).json({
          status: 'error',
          message: 'rule_id must be a positive integer',
        });
      }
    }
    const actionStatus = req.query.action_status || undefined;
    if (actionStatus && !executionsService.VALID_ACTION_STATUSES.has(actionStatus)) {
      return res.status(400).json({
        status: 'error',
        message: `action_status must be one of: ${[...executionsService.VALID_ACTION_STATUSES].join(', ')}`,
      });
    }

    const { rows, total, page, page_size, names } = await executionsService.list(req.db, {
      page:        req.query.page,
      page_size:   req.query.page_size,
      status:      req.query.status,
      source:      req.query.source,
      since:       req.query.since,
      until:       req.query.until,
      has_match:     hasMatch,
      has_failure:   req.query.has_failure === 'true',
      rule_id:       ruleId,
      action_status: actionStatus,
      slim:          req.query.slim === 'true',
    });
    // `names` is additive — activity.html and any other consumer read only
    // `executions` and are unaffected.
    res.json({ executions: rows, page, page_size, total, names });
  } catch (err) {
    console.error('[email-ingest] list executions error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});

router.get('/api/email-ingest/executions/:id', jwtOrApiKey, async (req, res) => {
  try {
    const result = await executionsService.getById(req.db, req.params.id);
    if (!result) return res.status(404).json({ status: 'error', message: 'Execution not found' });
    res.json(result); // { execution, linked }
  } catch (err) {
    console.error('[email-ingest] get execution error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});


// ─────────────────────────────────────────────────────────────
// META
// ─────────────────────────────────────────────────────────────

router.get('/api/email-ingest/meta', jwtOrApiKey, async (req, res) => {
  try {
    const meta = await metaService.getMeta(req.db);
    res.json(meta);
  } catch (err) {
    console.error('[email-ingest] meta error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});


// ─────────────────────────────────────────────────────────────
// SAMPLE EVENTS (read-only, UI field-discovery aid)
//
// Returns the newest-N logged email events, each RECONSTRUCTED from clean
// columns (email_log + log.log_extra) and projected to the match-field catalog
// — newest first. Email's raw_input is ~75% truncated/unparseable, so unlike
// phone we cannot read it directly; the adapter rebuilds a synthetic envelope
// (8/12 fields always; the other 4 overlaid only when raw_input is intact). No
// value redaction; projection limited to catalog paths for correctness. See
// services/emailIngestSampleService.js + lib/ingestSampleProjection.js.
// ─────────────────────────────────────────────────────────────

router.get('/api/email-ingest/sample-events', jwtOrApiKey, async (req, res) => {
  try {
    const result = await sampleService.getSampleEvents(req.db);
    res.json(result); // { samples: [{ exec_id, type, ts, label, fields:[...] }] }
  } catch (err) {
    console.error('[email-ingest] sample-events error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});


// ─────────────────────────────────────────────────────────────
// TEST-MATCH (Slice 10A — read-only, zero side effects)
//
// POST /api/email-ingest/rules/test-match
//
// Evaluates an editor's CURRENT (unsaved) match config against recent
// historical email events, using the PRODUCTION matcher
// (emailIngestRuleService._evaluateMatch) — so semantics, including per-row
// error swallowing, are byte-identical to what the rule would do live. The
// corpus is the same synthetic-envelope reconstruction the sample panel uses
// (sampleService.fetchSyntheticEnvelopes — one reconstruction implementation);
// each row carries `fidelity` ('full' when raw_input was intact and the 4
// raw-only fields — from.name, kind, headers.list_id, headers.in_reply_to —
// were overlaid; 'reconstructed' otherwise, where those 4 fields are ABSENT
// and conditions on them will read as non-match on that row).
//
// No suppression evaluation — this tests the RULE layer only. No DB writes,
// no audit row (nothing changed), no dispatching.
//
// Slice 10C — the corpus is now scope:'wide' (suppressed/skipped events
// included, duplicates excluded — suppressed mail is disproportionately what
// rules are written FOR), `since` anchors the window at its START (oldest-
// first from the date, with truncation reporting), and `exec_id` targets one
// specific execution with no status filter at all.
//
// Body: { match_mode, match_config, limit?, since?, until?, exec_id?, include_misses? }
//   until — inclusive upper date bound (Slice 10D); composable with since
//           for a range (400 when until < since); exec_id excludes it too.
//   exec_id — positive int; mutually exclusive with since (400 if both);
//             limit is ignored with it; not found / not reconstructable → 404.
// Response:
//   { success:true, total, matched_count,
//     rows: [ { exec_id, ts, from, label, matched, fidelity, status } ] }
//   + when since and/or until was used: window_total (rows in range) and
//     truncated (window_total > total — the range overflowed the cap).
//   rows = matches newest-first (oldest-first when since given); when
//   include_misses, misses appended after them (same ordering).
// ─────────────────────────────────────────────────────────────

router.post('/api/email-ingest/rules/test-match', jwtOrApiKey, async (req, res) => {
  // Core extracted to services/ingestRulePreviewService.js (A20.1, for a Casey
  // v1 read kind that went at Casey v2 S6d); this response is unchanged —
  // pinned against a pre-extraction golden by tests/ingestRulePreview.routes.test.js.
  try {
    if (ingestCodeGate.sendRefusal(res, ingestCodeGate.refuseIngestCodeWithoutCapability(
      req.auth, ingestCodeGate.testMatchCarriesCode(req.body)))) return;
    const r = await rulePreview.testMatch(req.db, 'email', req.body || {});
    return res.status(r.status).json(r.body);
  } catch (err) {
    console.error('[email-ingest] test-match error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});


// ─────────────────────────────────────────────────────────────
// TEST-TRANSFORM (read-only, zero side effects)
//
// POST /api/email-ingest/rules/test-transform
//
// Runs an editor's CURRENT (unsaved) transform config against ONE event —
// either a historical execution (exec_id, sourced through the SAME fetcher
// test-match uses, so fidelity/status semantics carry over) or an inline
// `input` object — using the PRODUCTION runner
// (ruleService._runTransform), so semantics are byte-identical to what the
// rule would do live. A failed transform is a RESULT here (transform.ok =
// false, HTTP 200), not a request error: "your transform fails on this
// event — actions would be skipped" is the diagnostic payoff. Only
// request-shape problems 400.
//
// Production-parity note: _runTransform's mapper branch console.warns
// per-rule mapper errors but still returns ok:true with the partial output
// (mirroring the hook system's non-fatal mapper errors). Those warnings are
// NOT surfaced in this response — surfacing them would require bypassing the
// production runner. The output shown IS what actions would receive.
//
// params_mappings (optional, ≤20 of {label?, mapping}): each mapping is
// resolved against the transform output with actionDispatchers.
// resolveParamsMapping — deliberately the dispatcher's copy, which carries
// the Slice 9A '$' whole-object rule that live ingest dispatch uses
// (hookService's local copy lacks it). Skipped when the transform failed.
//
// Body: { transform_mode, transform_config, exec_id? | input?, params_mappings? }
//   exec_id — positive int; mutually exclusive with input (exactly one).
//   input   — inline event object (the shape the transform sees in prod).
// Response:
//   { success:true, source: {exec_id, ts, fidelity, status} | 'inline',
//     input, transform: {ok, output?, error?}, resolved_params?:
//     [{label, params}] }
// ─────────────────────────────────────────────────────────────

router.post('/api/email-ingest/rules/test-transform', jwtOrApiKey, async (req, res) => {
  // Core extracted to services/ingestRulePreviewService.js (A20.1, for a Casey
  // v1 read kind that went at Casey v2 S6d); this response is unchanged —
  // pinned against a pre-extraction golden by tests/ingestRulePreview.routes.test.js.
  try {
    if (ingestCodeGate.sendRefusal(res, ingestCodeGate.refuseIngestCodeWithoutCapability(
      req.auth, ingestCodeGate.testTransformCarriesCode(req.body)))) return;
    const r = await rulePreview.testTransform(req.db, 'email', req.body || {});
    return res.status(r.status).json(r.body);
  } catch (err) {
    console.error('[email-ingest] test-transform error:', err);
    res.status(500).json({ status: 'error', message: err.message });
  }
});


module.exports = router;