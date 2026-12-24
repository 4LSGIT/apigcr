/**
 * tests/reportSchemaDenylist.test.js
 *
 * REPORT COLUMN DENYLIST — what a report may and may not reference.
 *
 * ── WHY THIS FILE EXISTS ───────────────────────────────────────────────────
 *
 * The denylist in lib/reportSchema/manifest.js is the only thing between a
 * staff-authored (or AI-authored) report and a CSV of credential material. It
 * had NO jest coverage before 2026-09-24 — the only check was
 * tests/test_report_author.sh, a live smoke test that needs a deployed app, a
 * superuser JWT and an Anthropic key, and that PRINTS its findings rather than
 * asserting them. A harness that prints is not a gate.
 *
 * It got its first real test on the day the list changed, which is the worst
 * possible day to have no test: contact_ssn and contact_dob came OFF the list
 * (Fred's ruling — a bankruptcy firm files Form 121, and a report that cannot
 * show a date of birth cannot answer ordinary questions). Both directions are
 * pinned here so the next edit to that list has to mean it:
 *
 *   - SSN and DOB are selectable, including through the alias / subquery /
 *     backtick routes the scanner is built to catch.
 *   - Credential material is still refused by those same routes, so the
 *     mechanism demonstrably still works rather than having been switched off.
 *   - SELECT * stays banned. Its comment used to justify itself with
 *     contact_ssn; the reason is now password_hash, and the ban is unchanged.
 *
 *   npx jest tests/reportSchemaDenylist.test.js
 */

'use strict';

const { validateSql } = require('../lib/reportSchema/validator');
const { DENIED_COLUMNS, isDeniedColumn } = require('../lib/reportSchema/manifest');

/** validateSql returns {ok:true,...} or {ok:false,error,detail?}. */
const ok  = (sql) => validateSql(sql).ok === true;
const err = (sql) => { const r = validateSql(sql); return `${r.error || ''} ${r.detail || ''}`; };

// ─────────────────────────────────────────────────────────────
// The ruling: SSN and DOB are ordinary columns
// ─────────────────────────────────────────────────────────────

describe('contact_ssn / contact_dob are selectable (2026-09-24 ruling)', () => {
  test.each(['contact_ssn', 'contact_dob'])('%s is not on the denylist', (col) => {
    expect(DENIED_COLUMNS).not.toContain(col);
    expect(isDeniedColumn(col)).toBe(false);
  });

  test('a plain SELECT of both validates', () => {
    expect(ok('SELECT contact_id, contact_ssn, contact_dob FROM contacts')).toBe(true);
  });

  test('aliased, and inside a subquery, and backticked', () => {
    expect(ok('SELECT contact_ssn AS ssn FROM contacts')).toBe(true);
    expect(ok('SELECT x.contact_dob FROM (SELECT contact_dob FROM contacts) x')).toBe(true);
    expect(ok('SELECT `contact_ssn` FROM contacts')).toBe(true);
  });

  test('the realistic Form 121 shape — last four, non-empty only', () => {
    // contact_ssn is NOT NULL but usually ''; 14 of 151 non-empty rows carry
    // dashes. Both facts are in the manifest column note.
    expect(ok(
      "SELECT contact_id, RIGHT(REGEXP_REPLACE(contact_ssn, '[^0-9]', ''), 4) AS ssn4 " +
      "FROM contacts WHERE contact_ssn <> ''"
    )).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────
// The mechanism still works
// ─────────────────────────────────────────────────────────────

describe('credential material is still refused', () => {
  test.each(['password', 'password_hash', 'password_version', 'recovery_email', 'reset_token', 'contact_token', 'draft_key'])(
    '%s is still denied', (col) => {
      expect(DENIED_COLUMNS).toContain(col);
      expect(isDeniedColumn(col)).toBe(true);
    });

  test('a denied column is caught plain, aliased, backticked and in a subquery', () => {
    expect(ok('SELECT password_hash FROM users')).toBe(false);
    expect(ok('SELECT password_hash AS p FROM users')).toBe(false);
    expect(ok('SELECT `password_hash` FROM users')).toBe(false);
    expect(ok('SELECT u.p FROM (SELECT password_hash AS p FROM users) u')).toBe(false);
  });

  test('the refusal names the column AND lists the denylist', () => {
    const msg = err('SELECT password_hash FROM users');
    expect(msg).toMatch(/password_hash/);
    expect(msg).toMatch(/denylist/i);
    // The list it prints is the live one — no SSN or DOB in it any more.
    expect(msg).not.toMatch(/contact_ssn|contact_dob/);
  });
});

// ─────────────────────────────────────────────────────────────
// SELECT * — unchanged, for a reason that is no longer SSN
// ─────────────────────────────────────────────────────────────

describe('SELECT * stays banned', () => {
  test('a select-list star is refused even now that SSN is allowed', () => {
    expect(ok('SELECT * FROM contacts')).toBe(false);
    expect(ok('SELECT c.* FROM contacts c')).toBe(false);
  });

  test('multiplication is not a star — percentage reports still validate', () => {
    // An earlier naive "any bare *" check rejected these.
    expect(ok(
      'SELECT ROUND(100.0 * SUM(contact_id) / COUNT(*), 1) AS pct FROM contacts'
    )).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────
// A11 (2026-11-02): the document registry joins the manifest — and its
// public link does not
// ─────────────────────────────────────────────────────────────

describe('documents / document_links are readable; shared_link is a capability, never data', () => {
  const { TABLES, isAllowedTable } = require('../lib/reportSchema/manifest');

  test('both tables are on the allowlist, with document_id as the documented join', () => {
    expect([isAllowedTable('documents'), isAllowedTable('document_links')]).toEqual([true, true]);
    expect(ok(
      "SELECT d.id AS document_id, d.name, d.path, d.title, d.doc_type, d.tags, d.status, dl.link_type, dl.link_id, dl.relation " +
      "FROM documents d JOIN document_links dl ON dl.document_id = d.id WHERE d.status = 'active' AND dl.link_type = 'case' LIMIT 20"
    )).toBe(true);
    expect(TABLES.documents.columns.id.note).toMatch(/documents\.id AS document_id/);
  });

  test('shared_link is denied plain, aliased, backticked and in a subquery — and is not advertised', () => {
    expect(DENIED_COLUMNS).toContain('shared_link');
    for (const sql of ['SELECT shared_link FROM documents', 'SELECT d.shared_link AS u FROM documents d',
      'SELECT `shared_link` FROM documents', 'SELECT x.u FROM (SELECT shared_link AS u FROM documents) x']) {
      expect({ sql, ok: ok(sql) }).toEqual({ sql, ok: false });
    }
    expect(err('SELECT shared_link FROM documents')).toMatch(/shared_link/);
    expect(Object.keys(TABLES.documents.columns)).not.toContain('shared_link');
    // The other sync / provider internals stay selectable (columns are opt-out)
    // but unlisted, so the AI author is not invited to build on them.
    for (const col of ['external_id', 'path_hash', 'path_lower', 'content_hash', 'rev', 'ai_meta']) {
      expect(Object.keys(TABLES.documents.columns)).not.toContain(col);
    }
  });

  test('entity_folders is readable (D3d-2b) and the retired case folder pair is not advertised', () => {
    // The case folder link moved to entity_folders.human_link (storage-seam
    // D3d-2); case_folder_cache was never allowlisted and cases.case_dropbox is
    // retired. GRANTS FOLLOW THIS FILE: adding the table here is what made the
    // yc_report regrant part of this slice's deploy order.
    expect([isAllowedTable('entity_folders'), isAllowedTable('case_folder_cache')]).toEqual([true, false]);
    expect(Object.keys(TABLES.entity_folders.columns)).toEqual(['entity_kind', 'entity_id', 'source', 'human_link', 'path_display', 'path_lower', 'resolve_error', 'resolved_at']);
    expect(Object.keys(TABLES.cases.columns)).not.toContain('case_dropbox');
    expect(ok(
      "SELECT c.case_id, c.case_number, f.human_link AS case_dropbox FROM cases c " +
      "LEFT JOIN entity_folders f ON f.entity_kind = 'case' AND f.entity_id = c.case_id AND f.source = 'dropbox' LIMIT 20"
    )).toBe(true);
    expect(ok('SELECT path_lower FROM case_folder_cache LIMIT 1')).toBe(false);
  });

  test('the checklists entry describes what it holds: kind, body, and every link_type', () => {
    expect(Object.keys(TABLES.checklists.columns)).toEqual(expect.arrayContaining(['kind', 'body']));
    expect(TABLES.checklists.columns.link_type.type).toBe("enum('contact','case','bill','appt','task','user','event')");
  });
});
