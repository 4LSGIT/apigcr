// lib/sqlGuard.js
//
// Shared read-only SQL validator. Same semantics as the local copy in
// routes/admin.dbConsole.js (left in place to avoid scope creep). Both
// the admin dbConsole and the new /api/readonly/sql endpoint rely on
// this, but the readonly endpoint also has a DB-grant safety layer
// (the yc_ro MySQL user has SELECT-only privileges), so this
// validator is defense-in-depth, not the sole barrier.
//
// A query is "read-only" if its first meaningful keyword is
// SELECT / SHOW / DESCRIBE / DESC / EXPLAIN. Block + line comments
// at the head of the statement are stripped first so a commented
// header doesn't confuse the check.
//
// Deliberately does NOT include WITH — MySQL 8 allows `WITH ... UPDATE`,
// which is a write. CTEs can still be expressed inside a SELECT.

function isReadOnlyQuery(sql) {
  let s = String(sql || "").trim();
  // strip leading block comments
  while (s.startsWith("/*")) {
    const end = s.indexOf("*/");
    if (end < 0) return false;
    s = s.slice(end + 2).trim();
  }
  // strip leading line comments. MySQL only treats `--` as a comment when the
  // next char is whitespace/control or the end; `--x` is not one, so it is
  // left in place and the first-word check refuses it (fail closed).
  while ((s.startsWith("--") && (s.length === 2 || s.charCodeAt(2) <= 0x20)) || s.startsWith("#")) {
    const end = s.indexOf("\n");
    if (end < 0) return false;
    s = s.slice(end + 1).trim();
  }
  const first = (s.split(/\s+/)[0] || "").toUpperCase();
  return ["SELECT", "SHOW", "DESCRIBE", "DESC", "EXPLAIN"].includes(first);
}

// Reject INTO OUTFILE / INTO DUMPFILE explicitly. The DB-level
// no-FILE-priv check would block these anyway, but a clear app-level
// error is friendlier than a cryptic permission error from MySQL.
function hasFileExfilClause(sql) {
  return /\bINTO\s+(OUTFILE|DUMPFILE)\b/i.test(String(sql || ""));
}

// The table tiers below are judged on the statement's TEXT, so the text they
// read must be the text the server runs. Three functions keep that true, and
// the route uses them in this order:
//   unsafeForm(sql, params)  the request's shape → null, or a reason (400):
//     `??`, the driver's identifier placeholder, is refused, and every
//     parameter must be a plain value (string, finite number, boolean, null).
//   finalText(sql, params)   the statement with its values written in, by the
//     driver's own formatter. EVERY text check (read-only, file clause,
//     executableComment, deniedTable) runs on this, and this is what is sent,
//     with no values — the driver and the server do not agree on where a
//     comment or a quoted string ends, so a check of the statement before its
//     values are in is a check of some other statement.
//   executableComment(text)  `/*! … */` is a comment the server EXECUTES; the
//     version digits that may follow the `!` run straight into the first
//     word, so a word match does not see it.
// String-literal false positives are acceptable on this surface, as below: a
// VALUE that spells a withheld table's name is refused like a literal is.
function executableComment(sql) {
  return /\/\*\s*M?!/i.test(String(sql || ""));
}
// "Z": every pool's timezone (startup/db*.js) — a Date value is written as the pool would write it.
function finalText(sql, params) {
  return require("mysql2").format(String(sql || ""), Array.isArray(params) ? params : [], false, "Z");
}
function unsafeForm(sql, params) {
  const s = String(sql || "");
  if (s.includes("??")) return "?? (an identifier placeholder) is not allowed — write the table or column name in the statement";
  if (params !== undefined && params !== null) {
    if (!Array.isArray(params)) return "params must be an array of plain values";
    for (const p of params) {
      const plain = p === null || typeof p === "string" || typeof p === "boolean" || (typeof p === "number" && Number.isFinite(p));
      if (!plain) return "each parameter must be a string, a number, true/false or null";
    }
  }
  return null;
}

// ── Tables the PUBLIC readonly endpoint withholds — two tiers ─────────────
// (access-control SEC-3, ref/ACCESS_CONTROL_DESIGN.md §5.7.) This text check
// stands whatever the MySQL grants are. lib/roGrants.js reads SECRET_TABLES
// too: what is listed there, app_settings apart, is what the read-only
// account is not to be granted. SENSITIVE_TABLES are granted — which key may
// read them is decided here, per request.
// Matched as a bare word anywhere in the statement: to query a table MySQL
// requires its literal name, so a word match cannot be aliased around;
// string-literal false positives are acceptable on this surface. deniedTable() is
// called by routes/api.readonly.js ONLY — the SU dbConsole keeps its own local
// validator and full access by design.
//
// SECRET_TABLES — ABSOLUTE: no key reads them, whatever its scopes. They hold
// live credentials, and a row-level split (is_secret) is not expressible in
// a statement-regex guard.
//   app_settings: is_secret rows (internal_api_key and friends) — an RO key
//     reading it would escalate to internal-API authority (found 2026-10-07,
//     CTA S1 review).
//   email_ingest_sources: api_key is a plaintext bearer for POST
//     /api/email/ingest — reading it lets an RO key forge envelopes and fire
//     Layer-3 rules (court, e-sign). Added 2026-10-08 with the gmail-firm key
//     rotation.
//   mcp_tokens / mcp_auth_requests (MCP OAuth P1a-1, ref/MCP_OAUTH_DESIGN.md
//     §8): hashes of authorization codes, access and refresh tokens and of
//     pending consent requests, plus the 60-second encrypted successor pair.
//     Nothing a session needs; a readable index of them only helps an attacker
//     time or correlate a theft. Listed before the tables exist.
//   user_secrets (lib/userSecrets.js): staff password hashes and live reset
//     links.
//   app_settings_versions: the values settings held before. Its writers never
//     record a setting that is secret when it is written, but a value stored
//     while its setting was an ordinary one stays in the history after the
//     setting is marked secret. Settings and their history are read in the app.
const SECRET_TABLES = ["app_settings", "app_settings_versions", "email_ingest_sources", "mcp_tokens", "mcp_auth_requests", "user_secrets"];

// SENSITIVE_TABLES — CONTENT: readable only by a session key holding the
// `sql.ro.sensitive` scope (lib/capabilities; explicit — a legacy NULL-scopes
// key does not hold it; mint-capped at a short TTL).
//   jwt_api_audit_log: the gateway log — held SU-console statements, SMS and
//     email bodies and search terms until SEC-2 stored value shapes and
//     scrubbed the history; still every route + who.
//   ai_calls: request_excerpt + full response for every AI consumer (client
//     content). The ai_spend VIEW carries its metadata columns to ordinary keys.
//   comms_transcripts / comms_no_transcribe (comms archive S2): privileged
//     call content and the numbers whose calls must never be transcribed —
//     the RO endpoint bypasses the line grant check and the content audit.
//     comms_stt_jobs (ids + cost) stays readable for monitoring. comms_summary_guides (S3c): staff notes on calls.
//   admin_audit_log: SU-console query texts and admin-action details.
//   readonly_query_log: every session's SQL (and its params).
//   casey_chats / casey_messages / casey_cards / casey_card_steps (Casey v2,
//     S6c 2026-11-30 — v1's assistant_chats / assistant_chat_messages held the
//     tier from 2026-10-21 until their drop): a chat's stored blocks hold the
//     rows Casey read (sql_read results, api_get responses — the raw content
//     of whatever tables that user's questions reached), its answers and the
//     user's questions; a card step holds the body of every write proposed
//     and sent as the user. Owner-scoped in the app (a superuser reads any
//     chat only through the elevated review route), but the RO endpoint
//     bypasses that scoping, so any ycro key could otherwise read every
//     user's chats. casey_notes (the prompt's firm notes, staff-edited) stays
//     readable. v1's two names STAY listed after their drop: a restore from
//     the S6c archive is born covered, and the tier never depended on the
//     drop's timing (S6c review).
//   comm_consent_events (YisraMail P3, 2026-10-30): the consent ledger's
//     `evidence` holds a recipient's IP and user agent from the unsubscribe
//     page / one-click POST, and an unsubscribe-page note (P2 adds raw SMS
//     bodies) — ref/plans.md "YisraMail P1", last bullet: it joins this tier
//     in the slice that starts writing them. comm_consent_state (what sends
//     read: destination + scope + state) stays readable for monitoring.
//   followup_items / followup_events (Follow-ups F1, ref/FOLLOWUPS_DESIGN.md
//     §4): who is waiting on the firm and why — party identifiers, source
//     references, and from F2 the AI's one-line `want` drawn from message
//     content. followup_cursors (source watermarks only) stays readable.
//   cta_links / cta_executions (2026-12-11, Fred's ruling; ref/CTA_DESIGN.md
//     R3): cta_links.token is the plaintext bearer of a /c/ button — any
//     sql.ro key, a worker's child key included, could read a live one and
//     click it — next to what each button runs (options / plans, prompt,
//     context_html); cta_executions holds a public clicker's IP, the clicker's
//     own inputs and every plan step's output (client data, e.g.
//     lookup_contact). The tier removes the INDEX of tokens, not every copy: a
//     sent button's URL also sits in email_log.body, mail_messages.body_html
//     and a workflow mint's step output / variables, all still readable
//     (ref/plans.md, "CTA tokens copied into readable tables").
//   mcp_grants / mcp_grant_levels / mcp_call_log (MCP OAuth P1a-1): who has
//     connected which AI client with which levels, and every tool call made
//     through a connection with its arguments (client data). mcp_clients (the
//     fetched client documents — public by nature) stays readable.
//   mcp_snippets (snippet box S2a): the code a connected AI app filed for a
//     person to run as themselves, with the AI's own account of what it does
//     — owner-only in the app; the RO endpoint would bypass that.
//   code_run_confirms (snippet box S2c): which requests of a sealed code run
//     a person confirmed — the address with its query string, and hashes.
//   mcp_snippet_openers (snippet box S4): whom each person has named to open
//     the code their AI connections file — who may run code on whose word.
//   mcp_drafts (message drafts D1): the emails and texts a connected AI app
//     filed for a person to send — message text and recipients, that
//     person's alone in the app; the RO endpoint would bypass that.
//   mcp_item_notices ("From your AI"): which person was told about, and
//     which person flagged, which item an AI app filed — when and with which
//     reason word. Ids, times and one word, no content; sensitive as
//     mcp_snippet_openers is: it says who did what about whose filed items.
//   page_visit_salts (leads L3a): the per-day key of
//     page_visits.visitor_day_hash. With it a known client address and user
//     agent can be tested against that day's visits — the one thing the hash
//     exists to prevent. page_visits itself (no address, no user agent, no
//     full URL) stays readable. Sensitive, not secret: the key reads nothing
//     and grants nothing, and a secret table's name must be live before its
//     migration runs (lib/roGrants.js).
// A sensitive key can read readonly_query_log / admin_audit_log, i.e. its
// own audit trail — the limitation §5.7 states and Fred accepted.
const SENSITIVE_TABLES = [
  "jwt_api_audit_log", "ai_calls", "comms_transcripts", "comms_no_transcribe", "comms_summary_guides",
  "admin_audit_log", "readonly_query_log", "casey_chats", "casey_messages", "casey_cards", "casey_card_steps",
  "assistant_chats", "assistant_chat_messages", "comm_consent_events",
  "followup_items", "followup_events", "cta_links", "cta_executions",
  "mcp_grants", "mcp_grant_levels", "mcp_call_log", "mcp_snippets", "code_run_confirms",
  "mcp_snippet_openers", "page_visit_salts", "mcp_drafts", "mcp_item_notices",
];

// Two non-ASCII letters lower-case to an ASCII one (U+0130 → i, U+212A → k),
// so a server that folds table names would read them as the name; the match
// reads them that way whatever the server's setting.
// information_schema views that hold column VALUES of any table, so naming one
// is refused for every key like a secret table.
const VALUE_VIEWS = ["column_statistics"];

const firstNamed = (list, sql) => {
  const s = String(sql || "").replace(/\u0130/g, "i").replace(/\u212A/g, "k");
  return list.find(t => new RegExp(`\\b${t}\\b`, "i").test(s)) || null;
};

/**
 * deniedTable(sql, { sensitive }) — what the readonly endpoint must refuse.
 *   → { table, tier: 'secret' }      a SECRET table is named (always, first)
 *   → { table, tier: 'sensitive' }   a SENSITIVE table is named and the
 *                                    caller does not hold sql.ro.sensitive
 *   → null                           readable
 * `sensitive` is the caller's keyAllows(auth, 'sql.ro.sensitive').
 */
function deniedTable(sql, { sensitive = false } = {}) {
  const secret = firstNamed(SECRET_TABLES, sql) || firstNamed(VALUE_VIEWS, sql);
  if (secret) return { table: secret, tier: "secret" };
  if (sensitive) return null;
  const t = firstNamed(SENSITIVE_TABLES, sql);
  return t ? { table: t, tier: "sensitive" } : null;
}

// The pre-SEC-3 names, kept with their meaning for an ORDINARY key: "the
// first table this statement may not read" — secret or sensitive.
function matchedSecretTable(sql) {
  const d = deniedTable(sql);
  return d ? d.table : null;
}

function touchesSecretTable(sql) {
  return matchedSecretTable(sql) !== null;
}

module.exports = {
  isReadOnlyQuery, hasFileExfilClause, unsafeForm, finalText, executableComment, deniedTable, touchesSecretTable, matchedSecretTable,
  SECRET_TABLES, SENSITIVE_TABLES,
};
