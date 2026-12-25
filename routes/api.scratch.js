// routes/api.scratch.js
//
// Cross-session key-value scratch store. Same auth as /api/readonly/sql
// (X-Readonly-Api-Key header — any active readonly key works).
//
// This route exposes only the WRITE surface:
//   PUT    /api/scratch/:ns/:k         upsert
//   DELETE /api/scratch/:ns/:k         delete one
//   DELETE /api/scratch/:ns?confirm=1  wipe namespace
//
// Reads go through /api/readonly/sql against the rw_scratch table — no read
// endpoint is needed HERE. Staff reading scratch in the browser go through
// routes/api.adminScratch.js instead (SU guard chain, staff JWT). Keep the two
// separate: different auth, different audience, different audit table.
//
// Table-escape protection:
//   Every SQL statement in this file is a fixed string. The table name
//   is hardcoded. Dynamic input (ns, k, v, meta) is bound via mysql2
//   `?` placeholders, never interpolated. There is no API path from
//   caller input to arbitrary SQL or arbitrary tables.
//
// Audit:
//   Every operation (success + reject) logs to readonly_query_log
//   under the calling key — same table as /api/readonly/sql so the
//   admin UI's per-key log view shows a complete picture of what the
//   key did.
//
// The bodies of the two single-key routes are services/devTools/scratch.js
// (MCP OAuth P1c-2), written so that a connected AI app's developer tools
// can call the same functions (no such tool exists yet), so this file is
// their auth, their scope and their answer. The
// namespace wipe below is this file's own — no tool reaches it.

const express = require("express");
const router  = express.Router();
const { readonlyApiKeyAuth, requireKeyScope } = require("../lib/auth.readonly");
const scratch  = require("../services/devTools/scratch");
const queryLog = require("../services/devTools/queryLog");

const { NS_K_RE } = scratch;

const ipOf = (req) =>
  req.headers["x-forwarded-for"]?.split(",").shift() || req.socket?.remoteAddress;

// Who is calling and from where, as the shared functions and the log take it
// (services/devTools/): the key auth just loaded, the request's address and
// user-agent text.
const callerOf = (req) => ({ apiKeyId: req.auth.keyId });
const clientOf = (req) => ({ ip: ipOf(req), userAgent: req.headers["user-agent"] });

function logOp(req, fields) {
  queryLog.note(scratch.LOG_TAG, req.db, callerOf(req), clientOf(req), fields);
}

// ─── UPSERT ─────────────────────────────────────────────────────────
// The body is services/devTools/scratch.js put(): the name rule, the value
// rule, the statement, the log row, the answer.
router.put("/api/scratch/:ns/:k", readonlyApiKeyAuth, requireKeyScope("scratch"), async (req, res) => {
  const { v, meta } = req.body || {};
  const out = await scratch.put({ db: req.db, caller: callerOf(req), client: clientOf(req), ns: req.params.ns, k: req.params.k, v, meta });
  res.status(out.status).json(out.body);
});

// ─── DELETE one ─────────────────────────────────────────────────────
router.delete("/api/scratch/:ns/:k", readonlyApiKeyAuth, requireKeyScope("scratch"), async (req, res) => {
  const out = await scratch.remove({ db: req.db, caller: callerOf(req), client: clientOf(req), ns: req.params.ns, k: req.params.k });
  res.status(out.status).json(out.body);
});

// ─── DELETE namespace (confirm-gated) ───────────────────────────────
router.delete("/api/scratch/:ns", readonlyApiKeyAuth, requireKeyScope("scratch"), async (req, res) => {
  const started = Date.now();
  const { ns } = req.params;

  if (!NS_K_RE.test(ns)) {
    return res.status(400).json({ error: "ns must match [A-Za-z0-9_-]{1,64}" });
  }
  if (req.query.confirm !== "1") {
    return res.status(400).json({ error: "Namespace-wide delete requires ?confirm=1" });
  }

  try {
    const [r] = await req.db.query(
      `DELETE FROM rw_scratch WHERE ns = ?`,
      [ns]
    );
    logOp(req, {
      sql_text: "DELETE FROM rw_scratch WHERE ns=?",
      params_json: { ns },
      row_count: r.affectedRows, duration_ms: Date.now() - started,
      status: "success",
    });
    res.json({ ok: true, deleted: r.affectedRows });
  } catch (err) {
    logOp(req, {
      sql_text: "DELETE FROM rw_scratch WHERE ns=?",
      params_json: { ns },
      duration_ms: Date.now() - started,
      status: "error", error_text: err.message,
    });
    res.status(400).json({ error: err.message, code: err.code || null });
  }
});

module.exports = router;