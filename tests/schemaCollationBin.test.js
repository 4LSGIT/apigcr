// tests/schemaCollationBin.test.js — Dropbox ids are case-SENSITIVE base64url.
// general_ci merged 3,000+ distinct files into shared rows before anyone saw
// an error (2026-08-27). This is invisible at write time by construction —
// hence a schema lint, not a runtime check. Fix + fallout:
// ref/migrations/documents_s2_hotfix.sql and the S2 rollout report; the repair
// is
//   ALTER TABLE <t> MODIFY <col> VARCHAR(191) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin …
// followed by `npm run db:ref` so this test lints a current dump.
//
// ── S3.1 HARDENING ────────────────────────────────────────────────────────
// The original matcher was
//     /CREATE TABLE `documents`[\s\S]*?`external_id`[^\n]*/
// — non-greedy but UNBOUNDED, so it would run past the end of the documents
// block and match an `external_id` in some later table. That is a false
// NEGATIVE in the one scenario a guard exists for: drop or rename the column
// and the test keeps passing against a different table's line. The match is
// now bounded to the column list of the named CREATE TABLE, so an absent
// column fails loudly instead of finding a lookalike downstream.
'use strict';
const fs = require('fs'), path = require('path');
const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');

const BIN_COLUMNS = [
  ['documents',         'external_id'],
  ['entity_folders',    'external_id'],   // storage-seam D3a: the binding row's handle (ref/migrations/2026-11-17_storage_seam_d3a_entity_folders.sql)
  // Bearer-token columns (2026-10-05): lib/token mints case-SENSITIVE base62,
  // and under general_ci a mixed-case alphabet never buys the entropy it
  // appears to — the DB collapses case (lib/caseId.js hit exactly this).
  // Migration: ref/migrations/2026-10-05_token_base62_bin.sql.
  ['appts',             'appt_manage_token'],
  ['contacts',          'contact_token'],
  ['tasks',             'task_action_token'],
  ['video_views',       'track_token'],
  ['decision_requests', 'token'],
  ['user_secrets',      'reset_token'],   // ref/migrations/2026-12-24_user_secrets_create.sql
  // CTA bearer (/c/<t>) — ref/migrations/2026-10-07_cta.sql creates it _bin.
  ['cta_links',         'token'],
  // Shared values (2026-10-28) — ref/migrations/2026-10-28_shared_values.sql.
  // Names are case-SENSITIVE; the route's lowercase-only regex keeps PAD SPACE
  // from ever merging two of them.
  ['shared_namespaces', 'ns'],
  ['shared_values',     'ns'],
  ['shared_values',     'k'],
  // Its write history — ref/migrations/2026-10-28_shared_values_history.sql.
  ['shared_values_history', 'ns'],
  ['shared_values_history', 'k'],
  // Email attachments (2026-11-06) — the refile handle; Dropbox ids are
  // case-sensitive. ref/migrations/2026-11-06_mail_attachment_filings.sql.
  ['mail_attachment_filings', 'dropbox_id'],
  ['client_upload_batches','batch_key'],
  // MCP OAuth (ref/migrations/2026-12-23_mcp_oauth_p1a1_tables.sql): hashes,
  // URLs and opaque values compared exactly — a client id or return address
  // differing only in case is another client, another address.
  // Billing (ref/migrations/2026-12-29_billing_b1a_ledger.sql): another system's
  // ids, a processor's idempotency key and the key that groups one action's
  // entries are compared exactly — an id differing only in case is another row.
  ['billing_invoices',  'external_id'],
  ['billing_charges',   'external_id'],
  ['billing_payments',  'external_id'],
  ['billing_payments',  'idempotency_key'],
  ['billing_ledger',    'external_id'],
  ['billing_ledger',    'group_key'],
  ['mcp_clients',       'client_id'],
  ['mcp_auth_requests', 'request_hash'],
  ['mcp_auth_requests', 'redirect_uri'],
  ['mcp_auth_requests', 'code_challenge'],
  ['mcp_auth_requests', 'resource'],
  ['mcp_auth_requests', 'state'],
  ['mcp_grants',        'redirect_uri'],
  // Snippet box (scripts/mcpSnippetsS2aMigrate.js): the code is stored and
  // compared byte for byte, and its SHA-256 is what a run is checked against.
  ['mcp_snippets',      'code'],
  ['mcp_snippets',      'code_sha256'],
  ['mcp_grants',        'resource'],
  ['mcp_tokens',        'token_hash'],
  // Court document filing (ref/migrations/2026-12-24_court_docs_tables.sql):
  // the storage handle a file is known by (case-sensitive, as documents.external_id)
  // and the provider's content hash.
  ['court_doc_files',   'inbox_external_id'],
  ['court_doc_files',   'content_hash'],
  // Page visits (leads L3a, scripts/leadsL3aMigrate.js): the token a public page
  // holds for its visit, generateToken's case-sensitive base62.
  ['page_visits',       'token'],
];

/**
 * The body of one CREATE TABLE — everything between the opening paren and the
 * `) ENGINE=` that closes it. Stopping there is what bounds the search: the
 * dump indents every column line, so a `)` at column 0 always ends the
 * definition. (Same dump shape tests/schemaConventions.test.js parses.)
 */
function tableBody(table) {
  const m = dump.match(new RegExp(
    'CREATE TABLE `' + table + '` \\(\\n([\\s\\S]*?)\\n\\) ENGINE='));
  return m ? m[1] : null;
}

/** The one line defining `col` inside that body, or null. */
function columnLine(body, col) {
  if (!body) return null;
  const m = body.match(new RegExp('^\\s*`' + col + '` .*$', 'm'));
  return m ? m[0] : null;
}

describe.each(BIN_COLUMNS)('%s.%s', (table, col) => {
  test('the table and column are still present in the dump', () => {
    // Guards the guard: without this, dropping the column would turn the
    // collation assertion below into a no-op that passes forever.
    const body = tableBody(table);
    expect(body).not.toBeNull();
    expect(columnLine(body, col)).not.toBeNull();
  });

  test('is utf8mb4_bin', () => {
    expect(columnLine(tableBody(table), col)).toMatch(/COLLATE utf8mb4_bin/);
  });
});

// users.reset_token leaves with scripts/usersCredentialColumnsDrop.js: held to
// _bin while the dump has it, nothing to hold once it does not. The commit whose
// ref/database.sql no longer has the column may delete this test.
test('users.reset_token, while it is there, is utf8mb4_bin', () => {
  const body = tableBody('users');
  expect(columnLine(body, 'user')).not.toBeNull();
  const line = columnLine(body, 'reset_token');
  if (line) expect(line).toMatch(/COLLATE utf8mb4_bin/);
});

// The bound is real, not decorative: `documents` is followed in the dump by
// `email_credentials` and others, and the old unbounded matcher would have
// reached them. This pins that a lookalike column in a LATER table cannot
// satisfy an EARLIER table's assertion.
test('the search is bounded to one CREATE TABLE block', () => {
  const body = tableBody('documents');
  expect(body).not.toBeNull();
  // A column that exists elsewhere in the dump but NOT in `documents`.
  expect(dump).toMatch(/`smtp_host`/);
  expect(columnLine(body, 'smtp_host')).toBeNull();
});
