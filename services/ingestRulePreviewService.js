'use strict';
// A20.1 — preview an ingest rule's match / transform against a message WITHOUT
// side effects: the core of the four native dry-run endpoints, POST
// /api/{email,phone}-ingest/rules/test-match and .../test-transform
// (routes/api.emailIngest.js, routes/api.phoneIngest.js), whose responses are
// UNCHANGED — pinned byte-for-byte, queries included, by
// tests/ingestRulePreview.routes.test.js against a golden recorded before this
// extraction. (The extraction's second consumer, Casey v1's
// automation.preview_ingest_rule read kind, went at Casey v2 S6d-1, 2026-11-30.)
//
// Everything evaluates through the PRODUCTION functions —
// ruleService._evaluateMatch and ._runTransform — never evaluateRules, which is
// the live path: it bumps match_count/last_matched_at (and with them the
// rule's updated_at) and dispatches actions. Nothing here writes: no action
// dispatch, no execution row, no metrics bump, no log write. The only
// statements are the sample fetchers' SELECTs.
//
// productionEnvelope (bottom) has NO reader today: it is the `body` derivation
// evaluateRules applies and the native tester does not (ref/plans.md "The
// native ingest tester skips evaluateRules' email body derivation") — kept for
// that fix, which uses it in testMatch / testTransform and refreshes the golden.
//

const actionDispatchers = require('../lib/actionDispatchers');
const guestCode = require('../lib/guestCode');

// Lazy, like the ingest services themselves (their CIRCULAR-DEPENDENCY NOTE):
// the rule services pull hookService → actionDispatchers → engines.
const CHANNELS = {
  email: {
    name: 'email',
    ruleService: () => require('./emailIngestRuleService'),
    sampleService: () => require('./emailIngestSampleService'),
    async fetch(db, { execId, limit, since, until }) {
      const sample = this.sampleService();
      return execId !== undefined
        ? sample.fetchSyntheticEnvelopes(db, { exec_id: execId })
        : sample.fetchSyntheticEnvelopes(db, { limit, since, until, scope: 'wide' });
    },
    notFoundMessage(kind, execId) {
      return kind === 'no_email_log'
        ? `execution #${execId} has no email_log row — nothing to reconstruct (auth/validation failures never produced one)`
        : `execution #${execId} not found`;
    },
    shape(r) {
      return {
        from: (r.envelope.from && r.envelope.from.email != null) ? r.envelope.from.email : null,
        label: this.sampleService()._subjectSnippet(r.envelope.subject),
      };
    },
    reportsUnparseable: false,
  },
  phone: {
    name: 'phone',
    ruleService: () => require('./phoneIngestRuleService'),
    sampleService: () => require('./phoneIngestSampleService'),
    async fetch(db, { execId, limit, since, until }) {
      const sample = this.sampleService();
      return execId !== undefined
        ? sample.fetchEnvelopes(db, { exec_id: execId })
        : sample.fetchEnvelopes(db, { limit, since, until });
    },
    notFoundMessage(kind, execId, verb) {
      return kind === 'unparseable'
        ? `execution #${execId} has no parseable raw_input — nothing to ${verb}`
        : `execution #${execId} not found`;
    },
    shape(r) {
      return {
        from: (r.envelope && r.envelope.from != null) ? r.envelope.from : null,
        label: this.sampleService()._testLabel(r.envelope, r.event_type, r.ts),
      };
    },
    reportsUnparseable: true,
  },
};

function channelOf(name) {
  const ch = CHANNELS[name];
  if (!ch) throw new Error(`unknown ingest channel: ${name}`);
  return ch;
}

// ─────────────────────────────────────────────────────────────
// Native request validation (moved verbatim from the routes)
// ─────────────────────────────────────────────────────────────

function _validateMatchRequest(body) {
  const { match_mode, match_config } = body;
  if (match_mode !== 'conditions' && match_mode !== 'code') {
    return { error: "match_mode must be 'conditions' or 'code'" };
  }

  let limit = 100;
  if (body.limit !== undefined && body.limit !== null) {
    const n = Number(body.limit);
    if (!Number.isInteger(n) || n < 1) return { error: 'limit must be a positive integer' };
    limit = Math.min(300, n);
  }

  let since;
  if (body.since !== undefined && body.since !== null && body.since !== '') {
    const d = new Date(body.since);
    if (isNaN(d.getTime())) return { error: 'Invalid since datetime' };
    since = body.since;
  }

  let until;
  if (body.until !== undefined && body.until !== null && body.until !== '') {
    const d = new Date(body.until);
    if (isNaN(d.getTime())) return { error: 'Invalid until datetime' };
    if (since !== undefined && d.getTime() < new Date(since).getTime()) {
      return { error: 'until must be >= since — the range is backwards' };
    }
    until = body.until;
  }

  let execId;
  if (body.exec_id !== undefined && body.exec_id !== null && body.exec_id !== '') {
    const n = Number(body.exec_id);
    if (!Number.isInteger(n) || n < 1) return { error: 'exec_id must be a positive integer' };
    if (since !== undefined || until !== undefined) {
      return { error: 'exec_id and since/until are mutually exclusive — target one execution or a date window, not both' };
    }
    execId = n; // limit is ignored in exec_id mode
  }

  const includeMisses = body.include_misses === true;

  if (match_mode === 'conditions') {
    // The production matcher treats a NULL conditions config as NON-match
    // (never match-all), so testing one is pointless — reject with the
    // explicit always-match shape instead.
    if (match_config == null || typeof match_config !== 'object' || Array.isArray(match_config)) {
      return { error: "conditions mode requires match_config to be an object — for an explicit always-match, use {operator:'and', conditions:[]}" };
    }
  } else {
    // code mode — extract the code string EXACTLY the way _evaluateMatch
    // does: a string config is JSON.parse'd FIRST (the matcher's defensive
    // parse), THEN code = string-or-.code. A raw (non-JSON) code string
    // therefore never matches in production — reject it up front instead of
    // returning a misleading 0-match run. Then compile ONCE so a syntax
    // error is a clean 400 instead of 0-matches-with-N-warnings. COMPILE
    // ONLY: `new Function` builds the function and it is DISCARDED, never
    // called — the body is not executed in this process. Per-row evaluation
    // goes through _evaluateMatch, i.e. the guest engine production uses, so
    // runtime semantics (error swallowing included) are production's. (V8's
    // parser is kept for this pre-check because its message is pinned by
    // the golden; a body V8 accepts and QuickJS rejects reports per row as a
    // code error, exactly as it would live.)
    let cfg = match_config;
    if (typeof cfg === 'string') {
      try { cfg = JSON.parse(cfg); }
      catch {
        return { error: "match_config string is not valid JSON — the production matcher would treat this as non-match on every event; send {code:'...'} instead" };
      }
    }
    const code = typeof cfg === 'string' ? cfg : cfg?.code;
    if (!code || typeof code !== 'string' || !code.trim()) {
      return { error: 'code mode requires a non-empty code string (match_config.code)' };
    }
    try {
      // eslint-disable-next-line no-new-func
      new Function('input', code);
    } catch (err) {
      return { error: `code does not compile: ${err.message}` };
    }
  }

  return { match_mode, match_config, limit, since, until, execId, includeMisses };
}

function _validateTransformRequest(body) {
  const { transform_mode, transform_config } = body;
  if (typeof transform_mode !== 'string' || !transform_mode) {
    return { error: 'transform_mode is required' };
  }

  const hasExec  = body.exec_id !== undefined && body.exec_id !== null && body.exec_id !== '';
  const hasInput = body.input   !== undefined && body.input   !== null;
  if (hasExec === hasInput) {
    return { error: 'provide exactly one of exec_id (historical execution) or input (inline event object)' };
  }

  let execId;
  if (hasExec) {
    const n = Number(body.exec_id);
    if (!Number.isInteger(n) || n < 1) return { error: 'exec_id must be a positive integer' };
    execId = n;
  } else if (typeof body.input !== 'object' || Array.isArray(body.input)) {
    return { error: 'input must be a JSON object (the event to transform)' };
  }

  let paramsMappings;
  if (body.params_mappings !== undefined && body.params_mappings !== null) {
    if (!Array.isArray(body.params_mappings) || body.params_mappings.length > 20) {
      return { error: 'params_mappings must be an array of at most 20 {label?, mapping} entries' };
    }
    for (const pm of body.params_mappings) {
      if (pm == null || typeof pm !== 'object' || Array.isArray(pm)
          || pm.mapping == null || typeof pm.mapping !== 'object' || Array.isArray(pm.mapping)) {
        return { error: 'each params_mappings entry needs a mapping object' };
      }
    }
    paramsMappings = body.params_mappings;
  }

  return { transform_mode, transform_config, execId, input: body.input, paramsMappings };
}

// ─────────────────────────────────────────────────────────────
// The shared core
// ─────────────────────────────────────────────────────────────

// Evaluate `rule` against each corpus row with the production matcher.
// A code-mode rule's body is pre-run over the whole corpus in ONE sandbox
// child (guestCode.batchRunner) and each row is then answered through the
// production _evaluateMatch with that runner — one child instead of one per
// row, same engine, same per-row semantics. The code is located exactly as
// _evaluateMatch locates it; if that ever drifted, the runner simply runs the
// uncovered call on its own (correct, only slower).
async function _matchCorpus(ch, rule, rows) {
  const ruleService = ch.ruleService();
  const envelopes = rows.map((r) => r.envelope);
  // A preview never runs in a production lane: a non-code rule (or a code
  // rule whose body _evaluateMatch locates differently) still evaluates
  // through the preview lane.
  let runCode = guestCode.laneRunner(guestCode.LANES.preview);
  if (rule.match_mode === 'code') {
    let cfg = rule.match_config;
    let parsed = true;
    if (typeof cfg === 'string') { try { cfg = JSON.parse(cfg); } catch (_) { parsed = false; } }
    const code = parsed ? (typeof cfg === 'string' ? cfg : cfg?.code) : null;
    if (code) {
      runCode = await guestCode.batchRunner(code, envelopes, {
        timeoutMs: guestCode.DEFAULT_TIMEOUT_MS, truthy: true, label: `${ch.name}IngestRule code`,
        lane: guestCode.LANES.preview,
      });
    }
  }
  const matches = [];
  const misses = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const envelope = envelopes[i];
    const matched = await ruleService._evaluateMatch(rule, envelope, { runCode });
    const label = ch.shape(r);
    const shaped = {
      exec_id:  r.exec_id,
      ts:       r.ts,
      from:     label.from,
      label:    label.label,
      matched,
      fidelity: r.fidelity,
      status:   r.status,
    };
    (matched ? matches : misses).push(shaped);
  }
  return { matches, misses };
}

// Route adapter — POST /api/{email,phone}-ingest/rules/test-match.
async function testMatch(db, channelName, body) {
  const ch = channelOf(channelName);
  const v = _validateMatchRequest(body || {});
  if (v.error) return { status: 400, body: { error: v.error } };

  // exec_id → that one execution. Otherwise the windowed corpus (email: scope
  // 'wide' — suppressed/skipped events in, duplicates out).
  const corpus = await ch.fetch(db, v);
  if (corpus.not_found) {
    return { status: 404, body: { error: ch.notFoundMessage(corpus.not_found, v.execId, 'evaluate') } };
  }

  const testRule = { id: 'test-match', name: '(editor)', match_mode: v.match_mode, match_config: v.match_config };
  const { matches, misses } = await _matchCorpus(ch, testRule, corpus.rows);

  const out = {
    success:       true,
    total:         corpus.rows.length,
    matched_count: matches.length,
  };
  if (ch.reportsUnparseable) out.unparseable_skipped = corpus.unparseable_skipped;
  out.rows = v.includeMisses ? matches.concat(misses) : matches;
  if ((v.since !== undefined || v.until !== undefined) && corpus.window_total !== undefined) {
    out.window_total = corpus.window_total;
    out.truncated    = corpus.window_total > corpus.rows.length;
  }
  return { status: 200, body: out };
}

// Route adapter — POST /api/{email,phone}-ingest/rules/test-transform.
async function testTransform(db, channelName, body) {
  const ch = channelOf(channelName);
  const v = _validateTransformRequest(body || {});
  if (v.error) return { status: 400, body: { error: v.error } };

  let envelope, source;
  if (v.execId !== undefined) {
    const corpus = await ch.fetch(db, { execId: v.execId });
    if (corpus.not_found) {
      return { status: 404, body: { error: ch.notFoundMessage(corpus.not_found, v.execId, 'transform') } };
    }
    const row = corpus.rows[0];
    envelope = row.envelope;
    source   = { exec_id: row.exec_id, ts: row.ts, fidelity: row.fidelity, status: row.status };
  } else {
    envelope = v.input;
    source   = 'inline';
  }

  const testRule = { id: 'test-transform', name: '(editor)', transform_mode: v.transform_mode, transform_config: v.transform_config };
  const tr = await ch.ruleService()._runTransform(testRule, envelope, { runCode: guestCode.laneRunner(guestCode.LANES.preview) });
  const transform = tr.ok ? { ok: true, output: tr.output } : { ok: false, error: tr.error };

  const out = { success: true, source, input: envelope, transform };
  if (tr.ok && v.paramsMappings) {
    // {{setting.…}} values resolve like a real dispatch; a bad reference shows
    // as that mapping's error instead of failing the whole preview.
    out.resolved_params = await Promise.all(v.paramsMappings.map(async (pm, i) => {
      const label = (typeof pm.label === 'string' && pm.label) ? pm.label : `mapping #${i + 1}`;
      try {
        return { label, params: await actionDispatchers.resolveParamsMappingWithSettings(db, pm.mapping, tr.output) };
      } catch (err) {
        return { label, params: actionDispatchers.resolveParamsMapping(pm.mapping, tr.output), error: err.message };
      }
    }));
  }
  return { status: 200, body: out };
}

// ─────────────────────────────────────────────────────────────
// The production envelope (no reader today — see the header)
// ─────────────────────────────────────────────────────────────

// What evaluateRules hands the matcher. Email only: evaluateRules derives
// `body` = text || html || '' (the wire envelope carries no body). A
// reconstructed row (raw_input truncated) carries no text/html but already
// holds email_log.body, which IS that derivation as stored at ingest — keep it.
// A user sample with no text/html may state body directly.
function productionEnvelope(channel, envelope, { fidelity, sample } = {}) {
  if (channel !== 'email' || envelope == null || typeof envelope !== 'object') return envelope;
  if (fidelity === 'reconstructed') return envelope;
  const derived = envelope.text || envelope.html || '';
  if (sample && !envelope.text && !envelope.html) return { ...envelope, body: envelope.body != null ? envelope.body : '' };
  return { ...envelope, body: derived };
}

module.exports = {
  testMatch,
  testTransform,
  productionEnvelope,
  CHANNELS,
};
