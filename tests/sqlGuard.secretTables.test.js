// tests/sqlGuard.secretTables.test.js
//
// touchesSecretTable / matchedSecretTable answer for an ORDINARY session key
// at the PUBLIC readonly endpoint (routes/api.readonly.js): app_settings
// (is_secret credentials: internal_api_key and friends) and
// email_ingest_sources (plaintext ingest bearer keys) — SECRET, no key ever —
// plus SEC-3's SENSITIVE_TABLES (content; a sql.ro.sensitive key reads them —
// tests/sensitiveTier.test.js has the two-tier matrix). This check
// stands whatever the read-only account's MySQL grants are (lib/roGrants.js
// keeps those, from the same SECRET list). The SU
// dbConsole deliberately does NOT use it.

const { touchesSecretTable, matchedSecretTable, SECRET_TABLES, SENSITIVE_TABLES } = require("../lib/sqlGuard");

describe("sqlGuard.touchesSecretTable", () => {
  test("registry holds exactly the reviewed set", () => {
    // Adding a table here is an access decision — review the consumers.
    // SEC-3 split the old list in two (ACCESS_CONTROL_DESIGN §5.7).
    expect(SECRET_TABLES).toEqual(["app_settings", "app_settings_versions", "email_ingest_sources", "mcp_tokens", "mcp_auth_requests", "user_secrets"]);
    expect(SENSITIVE_TABLES).toEqual(["jwt_api_audit_log", "ai_calls", "comms_transcripts", "comms_no_transcribe", "comms_summary_guides", "admin_audit_log", "readonly_query_log", "casey_chats", "casey_messages", "casey_cards", "casey_card_steps", "assistant_chats", "assistant_chat_messages", "comm_consent_events", "followup_items", "followup_events", "cta_links", "cta_executions", "mcp_grants", "mcp_grant_levels", "mcp_call_log", "mcp_snippets", "code_run_confirms", "mcp_snippet_openers", "page_visit_salts", "mcp_drafts", "mcp_item_notices"]);
  });

  test.each([
    ["SELECT value FROM app_settings WHERE `key`='internal_api_key'"],
    ["select * from APP_SETTINGS"],
    ["SELECT s.value FROM `app_settings` s"],
    ["SELECT 1 FROM/**/app_settings"],
    ["EXPLAIN SELECT * FROM app_settings"],
    ["SELECT * FROM rw_scratch UNION SELECT `key`, value, 1, NULL, NULL FROM app_settings"],
    ["SELECT name, api_key FROM email_ingest_sources"],
    ["SELECT e.status, s.api_key FROM email_ingest_executions e JOIN `email_ingest_sources` s ON s.id = e.source_id"],
    ["select * from EMAIL_INGEST_SOURCES"],
    // staff credentials, apart from the staff directory
    ["SELECT user FROM user_secrets"],
    ["SELECT u.username FROM users u JOIN `USER_SECRETS` s ON s.user = u.user"],
    // comms archive S2: transcript text and the never-transcribe list
    ["SELECT full_text FROM comms_transcripts WHERE media_id = 1"],
    ["SELECT m.id, t.segments FROM comms_media m JOIN `comms_transcripts` t ON t.media_id = m.id"],
    ["SELECT COUNT(*) FROM comms_transcripts"],
    ["select phone from COMMS_NO_TRANSCRIBE"],
    // comms archive S3c: staff notes on calls
    ["SELECT note FROM comms_summary_guides WHERE transcript_id = 1"],
    ["SELECT t.id, g.note FROM comms_transcripts t JOIN `comms_summary_guides` g ON g.transcript_id = t.id"],
    // access B2 landing → SEC-3 sensitive tier: the gateway audit log.
    ["SELECT body FROM jwt_api_audit_log WHERE id = 1"],
    ["SELECT a.route FROM `jwt_api_audit_log` a LIMIT 5"],
    ["SELECT COUNT(*) FROM JWT_API_AUDIT_LOG"],
    // 2026-12-11: the CTA bearer tokens and the plan runs (ref/CTA_DESIGN.md R3)
    ["SELECT * FROM cta_links WHERE token='x'"],
    ["SELECT e.responder_ip FROM cta_executions e JOIN users u ON 1"],
  ])("denies: %s", (sql) => {
    expect(touchesSecretTable(sql)).toBe(true);
  });

  test.each([
    ["SELECT * FROM rw_scratch WHERE ns='fred'"],
    ["SHOW TABLES"],
    // bare-word match only — other *_settings tables stay readable
    ["SELECT * FROM user_settings"],
    ["SELECT 'app_settings_doc' AS label FROM dual"],
    // ingest executions/rules stay readable — only the key table is denied
    ["SELECT status, COUNT(*) FROM email_ingest_executions GROUP BY status"],
    ["SELECT * FROM email_ingest_rules"],
    // the archive registry and the STT job ledger (ids + cost) stay readable
    ["SELECT state, COUNT(*) FROM comms_media GROUP BY state"],
    ["SELECT state, SUM(est_cents) FROM comms_stt_jobs GROUP BY state"],
    // the summary QUEUE holds no content — it stays readable
    ["SELECT state, COUNT(*) FROM comms_summaries GROUP BY state"],
  ])("allows: %s", (sql) => {
    expect(touchesSecretTable(sql)).toBe(false);
  });

  // The endpoint names the refused table in its 400 — it must be the one
  // the statement actually touched.
  test.each([
    ["SELECT * FROM app_settings", "app_settings"],
    ["SELECT name, api_key FROM email_ingest_sources", "email_ingest_sources"],
    ["select * from `EMAIL_INGEST_SOURCES` s", "email_ingest_sources"],
    ["SELECT * FROM email_ingest_executions", null],
    ["SELECT * FROM comms_transcripts t", "comms_transcripts"],
    ["SELECT * FROM comms_no_transcribe", "comms_no_transcribe"],
    ["SELECT * FROM comms_summary_guides", "comms_summary_guides"],
  ])("matchedSecretTable(%s) = %s", (sql, want) => {
    expect(matchedSecretTable(sql)).toBe(want);
  });
});

// The word match above reads the statement's text: unsafeForm judges the
// request's shape, finalText is the text that is checked and sent.
describe("sqlGuard.unsafeForm / finalText / executableComment", () => {
  const { unsafeForm, finalText, executableComment, deniedTable } = require("../lib/sqlGuard");

  test.each([
    ["SELECT 1 FROM /*!80000t*/", true],
    ["SELECT 1 /*!FROM t*/", true],
    ["SELECT 1 FROM /* !50000t*/", true],
    ["SELECT 1 FROM /*M!100000t*/", true],
    ["SELECT /* an ordinary comment */ 1 FROM t /*+ a hint */", false],
    ["SELECT 1 FROM t WHERE a != 2", false],
  ])("executableComment(%s) → %s", (sql, want) => {
    expect(executableComment(sql)).toBe(want);
  });

  test("a letter that lower-cases to an ASCII one is read as that letter, and the statistics view is withheld from every key", () => {
    expect(deniedTable("SELECT 1 FROM `app_sett\u0130ngs`")).toEqual({ table: "app_settings", tier: "secret" });
    expect(deniedTable("SELECT 1 FROM `mcp_to\u212Aens`", { sensitive: true })).toEqual({ table: "mcp_tokens", tier: "secret" });
    expect(deniedTable("SELECT 1 FROM `a\u0130_calls`")).toEqual({ table: "ai_calls", tier: "sensitive" });
    expect(deniedTable("SELECT HISTOGRAM FROM information_schema.COLUMN_STATISTICS", { sensitive: true })).toEqual({ table: "column_statistics", tier: "secret" });
    expect(deniedTable("SELECT 1 FROM information_schema.COLUMNS", { sensitive: true })).toBeNull();
  });

  test("finalText writes the values in", () => {
    expect(finalText("SELECT 1 FROM t WHERE a = ? AND b = ? AND c <=> ?", [1, "x'y", null])).toBe("SELECT 1 FROM t WHERE a = 1 AND b = 'x\\'y' AND c <=> NULL");
    expect(finalText("SELECT 1 FROM t", undefined)).toBe("SELECT 1 FROM t");
    expect(deniedTable(finalText("SELECT 1 FROM t WHERE a = ?", ["mcp_tokens"]))).toEqual(expect.objectContaining({ table: "mcp_tokens", tier: "secret" }));
    // sent again with no values, the driver leaves the text as it is
    const t = finalText("SELECT 1 FROM t WHERE a = ?", ["? ?? '"]);
    expect(require("mysql2").format(t, [])).toBe(t);
  });

  test.each([
    ["SELECT 1 FROM ??", ["t"]],
    ["SELECT ?? FROM t", undefined],
    ["SELECT 1 FROM t WHERE ?", [{ a: 1 }]],
    ["SELECT 1 FROM t WHERE a IN (?)", [[1]]],
    ["SELECT 1 FROM t WHERE a = ?", [NaN]],
    ["SELECT 1 FROM t WHERE a = ?", [undefined]],
    ["SELECT 1 FROM t WHERE a = ?", "1"],
    ["SELECT 1 FROM t WHERE a = ?", { 0: 1 }],
  ])("refuses %s %j", (sql, params) => {
    expect(typeof unsafeForm(sql, params)).toBe("string");
  });

  test.each([
    ["SELECT 1 FROM t WHERE a = ? AND b = ?", [1, "x"]],
    ["SELECT 1 FROM t WHERE a <=> ? OR c = ?", [null, false]],
    ["SELECT /* an ordinary comment */ 1 FROM t /*+ a hint is not executed text */", undefined],
    ["SELECT 1 FROM t WHERE a = '?'", null],
    ["SELECT 1 FROM t", []],
  ])("allows %s %j", (sql, params) => {
    expect(unsafeForm(sql, params)).toBeNull();
  });
});
