// lib/reportSchema/manifest.js
//
// THE CURATED REPORTING SCHEMA.
//
// This file is the single source of truth for what the reports engine — and,
// in Slice 3, the AI report author — is allowed to see and touch. It exists
// because the raw schema is actively misleading:
//
//   * 110 tables, of which ~25 are business-meaningful. The rest is telemetry
//     (jwt_api_audit_log 103k rows, query_log 35k, workflow_execution_steps
//     20k), backups (phase_c_backup_20260526, email_credentials_backup_*),
//     stalled imports (temp_contacts) and junk (mytable, test, `default`, checkitems1,
//     checklists1, seq_steps, seq_types, temp_seq, tempusers). Handed the
//     full dump, a model will eventually count a backup table and report a
//     confident wrong number.
//
//   * The semantics are not in the DDL. `case_source`'s top value is
//     'https://api.calendly' — a booking channel, not a lead source.
//     `case_type` contains 'potato hunting'. `case_chapter` is blank on 83%
//     of rows. No amount of schema introspection recovers any of that.
//
// So: tables are opt-IN, columns are opt-OUT, and both carry hand-written
// notes. Two consumers:
//   1. lib/reportSchema/validator.js — allowlist/denylist enforcement on
//      every save AND every run.
//   2. Slice 3's AI author — renders to a compact prompt context via
//      toPromptContext().
//
// ── MAINTENANCE ─────────────────────────────────────────────────────────────
// When a table gains a reporting-relevant column, add it here with a note or
// it stays invisible to reports. When you learn something surprising about a
// column (a fill rate, a sentinel value, a naming lie), write it in `note` —
// that is what stops the next wrong report. Notes are prose for a reader, not
// a schema language; be specific and be honest.
//
// GRANTS FOLLOW THIS FILE. The report + Ask Casey pool runs as the
// least-privilege `yc_report` account, whose per-column grants are GENERATED
// from TABLES and DENIED_COLUMNS by scripts/reportGrantUserProvision.js. A new
// table here, or a newly denied column, is unreadable (or still readable) on
// that pool until `--apply` is re-run against production — run it BEFORE the
// deploy that ships the manifest edit (ref/plans.md "Report/assistant
// least-privilege DB user").
//
// FILL-RATE FIGURES were measured against live data on 2026-07-28 (all tables)
// and re-measured 2026-08-08 for the `cases` table (n=1074) when its remaining
// columns were added for YisraView. They will drift. They are indicative, not
// contractual — they exist to warn, not to compute with.

// ─────────────────────────────────────────────────────────────────────────────
// GLOBAL NOTES — always sent to the AI author, always worth reading.
// ─────────────────────────────────────────────────────────────────────────────

const GLOBAL_NOTES = [
  "MySQL 8.4. The reporting connection runs sql_mode = IGNORE_SPACE,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION.",

  "Date columns are clean. The legacy '0000-00-00' values were purged 2026-07-29, and every write path now normalises a blank date to NULL (lib/blankDateToNull.js on cases/contacts/tasks; eventService rejects non-real dates outright). `WHERE col IS NOT NULL` is therefore a correct emptiness test — do NOT add defensive `CAST(col AS CHAR) <> '0000-00-00'` filters, they match nothing and only obscure the query. Never compare a DATE column to that literal either: under NO_ZERO_DATE it is a hard error (ER_WRONG_VALUE), not a no-op.",

  "Stage history is only PARTIAL. `case_stage_log` exists (pipeline engine, 2026-08) but covers ~72 of ~1,077 cases — the pipeline-enrolled ones only. Anything phrased as time-in-stage, stage transitions, funnel conversion between stages, or 'as of date X' is UNANSWERABLE ACROSS ALL CASES: either scope the answer explicitly to case_stage_log coverage and say so, or decline. Do NOT approximate it from the current stage. The date columns usable as progression signals are case_open_date / case_file_date / case_discharge_date / case_close_date; case_file_date is populated on only ~16% of cases and case_discharge_date on ~13% (139 rows, backfilled from EDMI notices 2026-08-19).",

  "Person names live on `contacts`, staff names on `users`. They are unrelated tables. `users.user` (TINYINT) is the staff id used by every *_by / *_with / *_to / *_from column across the schema — NOT `users.username`. user 0 is the 'Automations' pseudo-user and represents system activity, not a person; decide explicitly whether to include or exclude it and state which in the report description.",

  "Money: there is no billing or payments table in the reporting set. Revenue, fees collected, and AR questions cannot be answered.",

  "Prefer COUNT(*) over COUNT(col) unless you specifically mean 'rows where col is non-null'. Several columns here are NOT NULL but empty-string, so COUNT(col) and COUNT(*) agree while both overcount meaningfully-populated rows. Use NULLIF(col,'') when you mean 'actually filled in'.",

  "Empty string is used as 'no value' far more often than NULL in this schema, because the legacy tables are largely NOT NULL with '' defaults. COALESCE(NULLIF(col,''),'(blank)') is the idiomatic grouping expression here.",

  "MULTI-VALUE SET COLUMNS: several progress-tracking columns on `cases` are MySQL SET types (case_1st_course, case_2nd_course, case_pre_petition, case_post_petition, case_garnish, case_issues_bk_vehicle, case_issues_bk_other, matrix, schedules, filing_fee, docs). They read back as COMMA-SEPARATED strings — a row's value is 'Sent Info,Received', not 'Received' — so single-token EQUALITY silently returns ZERO rows: WHERE case_1st_course = 'Received' matches nothing. Test membership with FIND_IN_SET('Received', col). For an optional filter bound to one '?' placeholder where NULL means 'no filter', use: COALESCE(FIND_IN_SET(?, col), 1). '' means no tokens selected. Do NOT use LIKE '%token%' — tokens can be substrings of other tokens.",
];

// ─────────────────────────────────────────────────────────────────────────────
// COLUMN DENYLIST — never selectable, never referenced, in any report.
//
// Enforced by the validator as a substring/identifier scan over the SQL, so
// these are blocked even via alias, subquery or SELECT *. Two categories:
// personally sensitive (PII a report should never surface) and secret
// (credential material).
//
// contact_ssn and contact_dob were on this list until 2026-09-24 and are not
// any more (Fred's ruling). A bankruptcy firm files Form 121; staff read the
// SSN all day and a report that cannot show a date of birth cannot answer
// ordinary questions. What remains here is credential material and tokens
// that grant access if leaked — things no report needs at any time, rather
// than things that merely feel sensitive.
// ─────────────────────────────────────────────────────────────────────────────

const DENIED_COLUMNS = [
  // Staff credentials / session material
  "password",
  "password_hash",
  "reset_token",
  "reset_expires",
  "password_version",        // changes with every password (MCP OAuth P1a-4c)
  "recovery_email",          // where a reset link is mailed
  // Tokens that grant access if leaked
  "contact_token",           // renamed from booking_token 2026-08-17
  "appt_manage_token",
  "task_action_token",
  "draft_key",
  // A permanent public Dropbox link to a document's bytes (documents.
  // shared_link): whoever holds the URL reads the file, no sign-in. A
  // capability, never data — no report or Casey answer shows one.
  "shared_link",
  // Not a secret — the raw custom-fields JSON bag on cases AND contacts
  // (custom-fields S2, ref/CUSTOM_FIELDS_DESIGN.md §2–§3). A JSON-path read
  // of it (->>) compares case-sensitively and can flip results when an index
  // is added;
  // S3 gives every field a named, collated virtual column to report on
  // instead. Denied as an identifier, so every JSON path into it is too.
  "custom",
];

// Tables that are wholly off-limits regardless of the allowlist. Belt and
// braces: none of these are in TABLES below, so this is a second barrier
// against a careless future edit.
const DENIED_TABLES = [
  "credentials",
  "email_credentials",
  "email_credentials_backup_20260513",
  "api_keys",
  "readonly_api_keys",
  "readonly_query_log",
  "users_password",
  "jwt_api_audit_log",
  "admin_audit_log",
  "phase_c_backup_20260526",
];

// ─────────────────────────────────────────────────────────────────────────────
// TABLES — the allowlist. Anything absent is invisible AND rejected.
// ─────────────────────────────────────────────────────────────────────────────

const TABLES = {
  // ── Cases ────────────────────────────────────────────────────────────────
  cases: {
    note:
      "One row per matter. ~1,070 rows. The firm is a bankruptcy practice, so " +
      "case_type is 'Bankruptcy' on ~92% of rows and is a weak grouping " +
      "dimension. PK is case_id, a VARCHAR — not an integer. The table also " +
      "has a JSON column `custom` (admin-defined custom fields) that is on the " +
      "column denylist and cannot appear in a report, not even via a JSON path. " +
      "The individual custom fields ARE reportable, each as its own named " +
      "`cf_*` column — they are listed, with their types and option values, in " +
      "the generated 'Admin-defined custom fields' section appended below " +
      "(lib/reportSchema/customFieldsAppendix.js). Nothing is listed there when " +
      "the firm has defined none.",
    columns: {
      case_id: { type: "varchar(20)", note: "PK. VARCHAR, not an int. Join target for case_relate.case_relate_case_id and (as text) appts.appt_case_id." },
      case_number: { type: "varchar(20)", note: "Short-form docket. Opaque free text — never parse its shape." },
      case_number_full: { type: "varchar(20)", note: "Full-form docket, e.g. '24-48734-mlo'. Court email log rows carry THIS form in log.log_link_id." },
      case_type: { type: "varchar(40)", note: "~92% 'Bankruptcy'. Also contains 'Other', 'Litigation', '' and at least one junk value ('potato hunting'). Low signal." },
      case_subtype: { type: "varchar(40)" },
      case_stage: {
        type: "enum('Open','Pending','Filed','Concluded','Closed')",
        note:
          "CURRENT stage only — cases.case_stage itself carries no history. " +
          "Live distribution (2026-08-19, after the discharge backfill): " +
          "Open 695, Closed 324, Filed 32, Concluded 13, Pending 13. " +
          "'Concluded' means discharge entered but no Final Decree yet — it " +
          "was a zero-row enum value until 2026-08-19 and is still small, so " +
          "do not treat it as a major bucket.",
      },
      case_status: { type: "varchar(50)", note: "Free-text status line, not a controlled vocabulary. Poor grouping dimension; expect long-tail near-duplicates." },
      case_chapter: { type: "char(2)", note: "'7' or '13'. EMPTY STRING on ~83% of rows (888 of 1068) — chapter is only recorded once a case is actually filed. Any chapter breakdown must state that it covers filed cases only." },
      case_open_date: { type: "date", note: "Populated on ~79% of cases. The most reliable date on this table." },
      case_file_date: { type: "date", note: "Petition filing date. Populated on only ~16% of cases (169 rows; the 5 former zero-date rows are now NULL). One case has a file date EARLIER than its open date, so a naive MIN(DATEDIFF(...)) over this pair returns a negative number — mention that in caveats or filter it out explicitly." },
      case_discharge_date: { type: "date", note: "Date the court entered the discharge order. Populated on 139 rows (~13%) as of 2026-08-19, backfilled from EDMI 'Order Discharging Debtor(s)' notices. DISTINCT from case_close_date, which is the Final Decree — discharge precedes closing, typically by a few days, and a case can be discharged with no close date yet. Absent does NOT mean not discharged for pre-2026-08 rows outside the backfilled set." },
      case_close_date: { type: "date", note: "Final Decree / case closed. Populated on ~27% of cases. Not a discharge date — see case_discharge_date; a case can be closed WITHOUT discharge (EDMI 'Case Closed Without Discharge and Final Decree')." },
      case_source: {
        type: "varchar(40)",
        note:
          "MARKETING LEAD SOURCE, staff-entered on the case Overview tab as of " +
          "2026-08. Free text suggested from the 'fe-lead_sources' vocabulary " +
          "(Google, Referral - Client, Referral - Attorney, Past Client, Radio, " +
          "TV, Social Media, Direct Mail, Walk-in, Other) — the column is NOT " +
          "constrained to it. LEGACY CAVEAT: rows written before 2026-08 carry " +
          "intake-channel junk from the old booking flow — 'https://api.calendly' " +
          "(~567 rows), 'Acuity' (~67) — and ~436 rows are NULL. Those values are " +
          "NOT lead sources and must be excluded from any lead-source or " +
          "attribution report: filter to the vocabulary list, or restrict by " +
          "case_open_date >= '2026-08-01'. Coverage will stay thin for months; " +
          "state the window and the exclusion in every such report.",
      },
      case_source_ref: { type: "varchar(100)" },
      case_primary_reason: { type: "varchar(100)", note: "Free text reason for filing. Sparse." },
      case_judge: { type: "varchar(100)", note: "Judge NAME as free text (authoritative display value). Canonical link is case_judge_contact_id → contacts (contact_roles role='judge'); the old judges table is dropped." },
      case_trustee: { type: "varchar(100)", note: "Trustee NAME as free text (authoritative display value). Canonical link is case_trustee_contact_id → contacts (contact_roles role='trustee'); the old trustees table is dropped. Populated on ~16% of rows." },
      case_341_current: { type: "datetime", note: "Current scheduled 341 meeting datetime." },
      case_341_initial: { type: "date" },
      "341_status": { type: "enum('Continued','Completed')", note: "DEAD COLUMN — 'Continued' on 100% of 1074 rows (2026-08-08). It is a column default carrying ZERO signal; any '341 status breakdown' built on it is a single bar. Do not group, filter, or report on it. Column name starts with a digit — backtick-quote if referenced: `341_status`. Same for `341_appt_id`." },
      "341_appt_id": { type: "int", note: "Backtick-quote required. Links to appts.appt_id for the 341 hearing." },
      case_objection: { type: "date" },
      case_180: { type: "date" },
      case_preference: { type: "date" },
      docs_due: { type: "date" },
      matrix_date_original: { type: "date" },
      schedules_due_original: { type: "date" },

      // ── Remainder added 2026-08-08 for YisraView (work-list views). ──────
      // Fill rates measured live that day against n=1074. The SET columns
      // below are all subject to the MULTI-VALUE SET COLUMNS global note:
      // equality against one token matches nothing; use FIND_IN_SET.
      case_1st_course: {
        type: "set('Sent Info','Received','Filed')",
        note:
          "First credit-counseling course progress. SET column — see global " +
          "note. Non-empty on 191/1074 (18%). Observed values: '' 883, " +
          "'Sent Info,Received' 150, 'Filed' 37, 'Sent Info,Received,Filed' 2, " +
          "'Received,Filed' 2. WHERE case_1st_course = 'Received' returns " +
          "ZERO rows — use FIND_IN_SET('Received', case_1st_course). Tokens " +
          "are independent flags, not a cumulative ladder: most 'Filed' rows " +
          "carry neither 'Sent Info' nor 'Received'.",
      },
      case_2nd_course: {
        type: "set('Sent Info','Received','Filed')",
        note:
          "Second course (debtor education). SET column — see global note. " +
          "Non-empty on 108/1074 (10%): 'Sent Info,Received' 91, 'Filed' 16, " +
          "all three 1.",
      },
      case_pre_petition: {
        type: "set('Sent','Signed')",
        note:
          "Pre-petition contract progress. SET column — see global note. " +
          "Non-empty on 131/1074 (12%): 'Sent,Signed' 96, 'Signed' 35. Note " +
          "'Sent' alone never occurs live — a 'sent but not signed' filter is " +
          "FIND_IN_SET('Sent', col) AND NOT FIND_IN_SET('Signed', col) and " +
          "currently matches zero rows; say so rather than shipping an " +
          "always-empty view.",
      },
      case_post_petition: {
        type: "set('Sent','Signed','N/A')",
        note:
          "Post-petition contract progress. SET column — see global note. " +
          "Non-empty on 128/1074 (12%): 'Sent,Signed' 94, 'Signed' 31, " +
          "'Sent' 1, 'N/A' 2.",
      },
      case_garnish: {
        type: "set('Pre-Petition','Post-Petition')",
        note:
          "Garnishment flag. SET column. Non-empty on 223/1074 (21%): " +
          "'Pre-Petition' 222, 'Post-Petition' 1.",
      },
      case_issues_bk_vehicle: {
        type: "set('Reaffirmation','Redemption','Replacement')",
        note: "Effectively unused — 2/1074 rows non-empty.",
      },
      case_issues_bk_other: {
        type: "set('Automatic Stay Violation','Student Loans','Confirmation Objections','Other')",
        note: "Effectively unused — 2/1074 rows non-empty.",
      },
      matrix: {
        type: "set('Extension Motion','Uploaded')",
        note: "Creditor-matrix progress. SET column. Non-empty on 34/1074 (3%).",
      },
      matrix_date_proposed: { type: "date", note: "4/1074 rows. Proposed extension date for the matrix; matrix_date_original is the court's original deadline." },
      schedules: {
        type: "set('Extension Motion','Filed')",
        note: "Schedules progress. SET column. Non-empty on 32/1074 (3%).",
      },
      schedules_due_proposed: { type: "date", note: "3/1074 rows. Proposed extension date for schedules." },
      filing_fee: {
        type: "set('Order Uploaded','Order Issued','Show Cause','Deadline Extended','Fee Paid','Fee Waived')",
        note:
          "Installment filing-fee progress. SET column — see global note. " +
          "Non-empty on 21/1074 (2%): 'Fee Paid' 7, 'Order Uploaded' 5, " +
          "'Show Cause' 5, 'Deadline Extended' 3, 'Show Cause,Deadline " +
          "Extended' 1. Sparse because it only applies to installment-fee " +
          "cases.",
      },
      final_installment: { type: "date", note: "Final filing-fee installment due date. 129/1074 (12%)." },
      show_cause: { type: "datetime", note: "Order-to-show-cause hearing datetime, written by the court-email pipeline. 5/1074 rows — only live OSCs; it is cleared when the OSC is dissolved, so it is a CURRENT-state flag, not history." },
      filing_fee_extended_deadline: { type: "date", note: "5/1074 rows." },
      docs: {
        type: "set('Uploaded','Missing')",
        note: "Client-documents progress. SET column. Non-empty on 26/1074 (2%).",
      },
      docs_missing: { type: "text", note: "Free text listing which documents are missing. 20/1074 (2%). Partly staff shorthand; display, don't parse." },
      case_notes: {
        type: "text",
        note:
          "Free-text case notes. Non-empty on 423/1074 (39%). PARTLY " +
          "CLIENT-WRITTEN through intake forms — treat as untrusted display " +
          "text, and remember the author never sees result rows for exactly " +
          "this reason. Useful as a display column on work-list views; " +
          "useless for grouping.",
      },
      case_caption: { type: "varchar(150)", note: "The court's name for the case. Set on docketed cases only, so blank on leads and unfiled matters. Bankruptcy reads 'In re <debtors>'; adversary and other court cases read 'X v. Y'. On pre-2025 closed cases it comes from the client's contact name, not the court, so wording is approximate. Display, never a grouping key." },
      case_our_role: { type: "varchar(40)", note: "Effectively unused — 7/1074 rows non-empty." },
      case_rec: { type: "varchar(128)", note: "Attorney recommendation text. Effectively unused — 5/1074 rows, mostly test junk." },
      // case_dropbox is RETIRED (storage-seam D3d-2, 2026-11-18; the column is
      // dropped in D3d-3): the case folder link is entity_folders.human_link —
      // see that table below for the join. The case API still exposes it as
      // the field case_dropbox, read from the binding.
      case_341_link: { type: "varchar(255)", note: "Virtual 341-hearing URL (phone/video details). 168/1074 (16%)." },
      case_intake_form: { type: "varchar(20)", note: "Internal pointer to a form_submissions record, not a display value. 466/1074 (43%). Its main reporting use is EXISTENCE: NULLIF(case_intake_form,'') IS NOT NULL means an intake form was submitted." },
      case_detailed_form: { type: "varchar(20)", note: "Form-submission pointer, same semantics as case_intake_form. 126/1074 (12%)." },
      case_detailed_link: { type: "varchar(255)", note: "URL for the detailed form. 55/1074 (5%)." },
      case_ISSN_form: { type: "varchar(20)", note: "Form-submission pointer (income/SSN form). 483/1074 (45%)." },
      case_341_form: { type: "varchar(20)", note: "Form-submission pointer (341 prep form). 40/1074 (4%)." },
      brand_id: { type: "int unsigned", note: "→ brands.id — the brand this case belongs to, set by staff on the case. NULL = the firm itself (every row before 2026-12-08). An appointment has its OWN appts.brand_id, which may differ from its case's." },
      staff_user: { type: "tinyint", note: "→ users.user — the staff member who carries this case, set by staff on the case. NULL = nobody set (every row before 2026-12-08). Not who an appointment is with: that is appts.appt_with." },
      // DELIBERATELY OMITTED dead columns (zero non-empty rows on 2026-08-08):
      // case_form, `341_docs`, `341_amend`, `341_notes`,
      // case_alerts (1 row). They exist on the table and remain hand-selectable
      // (columns are opt-OUT), but listing them would only invite the author to
      // build on nothing. If one comes alive, add it back WITH its fill rate.
    },
  },

  case_relate: {
    note:
      "Join table between cases and contacts. This — not any column on cases — " +
      "is how you get from a case to its client. ~812 rows.",
    columns: {
      case_relate_id: { type: "int unsigned", note: "PK." },
      case_relate_case_id: { type: "varchar(8)", note: "→ cases.case_id." },
      case_relate_client_id: { type: "int unsigned", note: "→ contacts.contact_id." },
      case_relate_type: { type: "enum('Primary','Secondary','Other','Bystander')", note: "Filter to 'Primary' when you want one row per case; otherwise a joint filing yields two rows and doubles your counts." },
    },
  },

  // ── Contacts ─────────────────────────────────────────────────────────────
  contacts: {
    note:
      "People AND organizations — clients, leads, and other parties. ~1,009 rows. " +
      "contact_kind ('person'|'org') separates the two; org rows carry a blank " +
      "contact_fname/contact_lname and name themselves via contact_org_name. " +
      "contact_ssn and contact_dob are selectable (2026-09-24 ruling) — see their column notes for the format traps. " +
      "The JSON column `custom` (admin-defined custom fields) is on the column denylist and cannot appear in a " +
      "report, not even via a JSON path. The individual custom fields ARE reportable, each as its own named " +
      "`cf_*` column — see the generated 'Admin-defined custom fields' section appended below.",
    columns: {
      contact_id: { type: "int unsigned", note: "PK." },
      contact_kind: { type: "varchar(12)", note: "THE ENTITY AXIS: 'person' or 'org'. This — not contact_type — is what tells you whether a row is a human or a company. Org rows have BLANK contact_fname / contact_mname / contact_lname; their name lives in contact_org_name and is mirrored verbatim into all three derived name columns. Filter on this before grouping or splitting on name parts." },
      contact_org_name: { type: "varchar(120)", note: "Organization name. Non-empty only when contact_kind = 'org'; '' on person rows. Mirrored verbatim (no comma flip) into contact_name / contact_lfm_name / contact_rname." },
      contact_type: { type: "varchar(20)", note: "Free text ROLE-ish label, NOT the person/org axis — use contact_kind for that. Inconsistent; as of 2026-09-08 the distinct values are 'person' (950), 'Client' (74) and '' (26), and the value 'person' here has nothing to do with contact_kind = 'person'. Two routes disagree on the default for new rows (api.intake writes 'Client', booking writes 'person'). Inspect distinct values before grouping on it." },
      contact_name: { type: "varchar(120)", note: "Display name, trigger-computed. Person: 'First M Last'. Org: the org name verbatim. contact_fname / contact_lname hold the parts on person rows only." },
      contact_fname: { type: "varchar(20)", note: "BLANK on org rows." },
      contact_lname: { type: "varchar(30)", note: "BLANK on org rows." },
      contact_city: { type: "varchar(20)", note: "Denormalised legacy address on the contact row. contact_addresses is the current source of truth and the two can disagree." },
      contact_state: { type: "char(2)", note: "Legacy denormalised. See contact_addresses." },
      contact_zip: { type: "char(5)", note: "Legacy denormalised. See contact_addresses." },
      contact_marital_status: { type: "enum('Single','Married','Separated','Divorced','Widowed')" },
      contact_dob: { type: "date", note: "NULLable and mostly NULL — 189 of 1,088 rows have one (2026-09-24). Selectable since the 2026-09-24 ruling. Age arithmetic must exclude NULLs explicitly; COUNT(contact_dob) and COUNT(*) are very different numbers here." },
      contact_ssn: { type: "char(11)", note: "SSN for persons, EIN for orgs — ONE column serving both, by design. Selectable since the 2026-09-24 ruling. NOT NULL but usually '': 151 of 1,088 rows are non-empty (2026-09-24), so filter on contact_ssn <> '', never IS NOT NULL. FORMAT IS INCONSISTENT — staff type it both ways and 14 of the 151 carry dashes ('123-45-6789' vs '123456789'), so equality matching and LENGTH() are both unreliable; strip non-digits before comparing. A report that prints this is printing a real SSN — prefer RIGHT(<digits>, 4) unless the whole number is the point." },
      contact_tags: { type: "varchar(255)", note: "COMMA-SEPARATED string, not a relation. Grouping on it directly gives you tag-combinations, not tags. Use FIND_IN_SET(...) to test membership." },
      contact_created: { type: "datetime", note: "Best available 'when did this person enter the system' signal." },
      contact_updated: { type: "timestamp", note: "Bumped explicitly by every write path (no ON UPDATE on the column). Useless as a business date — it changes on any write, including bulk syncs." },
    },
  },

  contact_phones: {
    note:
      "Current phone numbers, one row per number. Effective-dated: a row is " +
      "CURRENT when end_date IS NULL. Forgetting that predicate silently " +
      "double-counts people who changed numbers.",
    columns: {
      id: { type: "int unsigned" },
      contact_id: { type: "int unsigned", note: "→ contacts.contact_id." },
      phone: { type: "char(10)", note: "10 digits, no formatting, no country code." },
      label: { type: "enum('Mobile','Home','Work','Office','Fax','Other')" },
      is_primary: { type: "tinyint(1)" },
      sms_optout: { type: "tinyint(1)", note: "A CACHE of the number's SMS consent (comm_consent_state, scope 'all' — the truth since YisraMail P1). 1 = the number opted out of texts. Read it on CURRENT rows only." },
      end_date: { type: "date", note: "NULL = still current. ALWAYS filter `end_date IS NULL` unless you deliberately want history." },
      created_at: { type: "datetime" },
    },
  },

  contact_emails: {
    note: "Current email addresses. Same effective-dating rule as contact_phones — filter end_date IS NULL.",
    columns: {
      id: { type: "int unsigned" },
      contact_id: { type: "int unsigned", note: "→ contacts.contact_id." },
      email: { type: "varchar(100)" },
      label: { type: "enum('Personal','Work','Other')" },
      is_primary: { type: "tinyint(1)" },
      email_optout: { type: "tinyint(1)", note: "A CACHE of the address's MARKETING email consent (comm_consent_state, scope 'marketing'). 1 = no marketing email — it never stops case / appointment email (YisraMail D18). Read it on CURRENT rows only." },
      end_date: { type: "date", note: "NULL = still current. Always filter." },
      created_at: { type: "datetime" },
    },
  },

  contact_addresses: {
    note: "Current addresses; the source of truth over the denormalised contact_* address columns. Same effective-dating rule — filter end_date IS NULL.",
    columns: {
      id: { type: "int unsigned" },
      contact_id: { type: "int unsigned", note: "→ contacts.contact_id." },
      city: { type: "varchar(50)" },
      state: { type: "char(2)" },
      zip: { type: "varchar(10)" },
      label: { type: "enum('Home','Work','Mailing','Other')" },
      is_primary: { type: "tinyint(1)" },
      end_date: { type: "date", note: "NULL = still current. Always filter." },
      created_at: { type: "datetime" },
    },
  },

  // ── Appointments & calendar ──────────────────────────────────────────────
  appts: {
    note:
      "Appointments. ~2,150 rows and the richest behavioural dataset in the " +
      "system. One row per appointment, NOT per client — reschedules create " +
      "additional rows, so counts here are event counts. Appointment display " +
      "times are stored as naive wall time in the firm's configured timezone " +
      "(FIRM_TIMEZONE; normally America/Detroit), not UTC.",
    columns: {
      appt_id: { type: "int", note: "PK." },
      appt_client_id: { type: "int", note: "→ contacts.contact_id." },
      appt_case_id: { type: "varchar(8)", note: "→ cases.case_id. Often empty for pre-engagement consults." },
      appt_type: { type: "varchar(60)", note: "Free text appointment type. Inspect distinct values before grouping." },
      appt_status: {
        type: "enum('Attended','No Show','Rescheduled','Canceled','Scheduled')",
        note:
          "Live distribution: Scheduled ~744, Attended ~646, Canceled ~280, " +
          "No Show ~264, Rescheduled ~253, plus 6 rows with an empty value. " +
          "'Scheduled' includes PAST appointments never reconciled, so a raw " +
          "show-rate over all time is misleading — bound it to a past window " +
          "and say so.",
      },
      appt_date: {
        type: "datetime",
        note:
          "FIRM-LOCAL naive wall-time appointment start (FIRM_TIMEZONE; normally America/Detroit). " +
          "This is the column to filter, group, and show to staff. It is NEVER UTC. The mysql2 " +
          "driver may serialize it as an ISO value ending in Z; that Z is only a transport artifact, " +
          "not its timezone. For user-facing output select DATE_FORMAT(appt_date, '%Y-%m-%d %H:%i:%s') " +
          "AS appt_date_local.",
      },
      appt_date_utc: {
        type: "datetime",
        note:
          "The real UTC twin of appt_date, used for scheduling and cross-timezone integrations. " +
          "Use this only when the question explicitly needs UTC; do not mix the twins in one comparison.",
      },
      appt_end: {
        type: "datetime",
        note: "Generated from appt_date + appt_length and therefore also FIRM-LOCAL naive wall time, never UTC.",
      },
      appt_length: { type: "tinyint", note: "Minutes." },
      appt_platform: { type: "enum('telephone','Zoom','in-person')" },
      appt_with: { type: "tinyint", note: "→ users.user — the staff member taking the appointment." },
      appt_source: { type: "varchar(60)", note: "Booking channel. Values look like 'calendly' (the Calendly workflow) or a booking view's source tag; a view embedded on a website with ?src=<tag> writes '<view tag or slug>:<tag>' (e.g. 'bk-consult:ditchurdebt'). NULL for staff-entered appointments and most historical rows." },
      appt_create_date: { type: "datetime", note: "When it was booked. appt_date minus this gives booking lead time." },
      brand_id: { type: "int unsigned", note: "→ brands.id — the brand this appointment was booked under. NULL = the firm itself (every row before 2026-12, and every staff-entered appointment). Stamped at booking and carried to a reschedule's successor row." },
    },
  },

  brands: {
    note:
      "Separately branded businesses the firm runs through this one account (e.g. a mediation practice). " +
      "A handful of rows. A brand is a public face, not a separate client base: contacts, cases and staff are shared. " +
      "A NULL column means the brand uses the firm's own value. Retired brands have active = 0 and are never deleted.",
    columns: {
      id: { type: "int unsigned", note: "PK. appts.brand_id and cases.brand_id point here." },
      slug: { type: "varchar(60)", note: "Short unique key." },
      name: { type: "varchar(150)", note: "The brand's public name. Use this in output." },
      active: { type: "tinyint(1)", note: "0 = retired." },
      phone: { type: "varchar(20)", note: "The number clients are told to call. NULL = the firm's." },
      site_url: { type: "varchar(500)", note: "NULL = the firm's." },
      email: { type: "varchar(255)", note: "Contact address shown to clients. NULL = the firm's." },
      sms_from: { type: "varchar(20)", note: "The line this brand's client texts are sent from. NULL = the firm's default line." },
      email_from: { type: "varchar(255)", note: "The address this brand's client email is sent from. NULL = the firm's default sender." },
      staff_user: { type: "tinyint", note: "→ users.user — the brand's default person, who a branded message is from when its appointment and case name nobody. NULL = the firm's default." },
      public_url: { type: "varchar(255)", note: "Base URL of the brand's client links. NULL = inherited (the brand's own public host if it has one, else the firm's)." },
      created_at: { type: "datetime" },
    },
  },

  events: {
    note: "Calendar events — court dates, deadlines, and other dated items. ~131 rows. Distinct from appts.",
    columns: {
      event_id: { type: "int unsigned" },
      event_type: { type: "varchar(60)" },
      event_link_type: { type: "enum('case','contact','case_number')", note: "Discriminator for event_link_id — always pair the two in a join predicate." },
      event_link_id: { type: "varchar(20)", note: "Meaning depends on event_link_type." },
      event_title: { type: "varchar(200)" },
      event_date: { type: "date" },
      event_time: { type: "time" },
      event_status: { type: "enum('Scheduled','Completed','Canceled','Rescheduled')",
        note: "U6c: 'Rescheduled' means the row was superseded by a successor "
            + "event (paired with superseded_by_event_id). It is a TOMBSTONE — exclude it "
            + "from any 'what is on the calendar' report exactly as you would exclude "
            + "appt_status='Rescheduled'. 'Canceled' means the court cancelled it." },
      event_with: { type: "tinyint", note: "→ users.user." },
      event_created_by: { type: "tinyint", note: "→ users.user." },
      event_create_date: { type: "datetime" },
    },
  },

  firm_blocks: {
    note: "Time the firm is closed (made from its closed-days list) driving availability. ~111 rows. Useful for capacity context, not client reporting.",
    columns: {
      block_id: { type: "int unsigned" },
      block_start: { type: "datetime" },
      block_end: { type: "datetime" },
      label: { type: "varchar(120)" },
      source: { type: "enum('shabbos','yom_tov','manual','rule')" },
      active: { type: "tinyint(1)" },
    },
  },

  // ── Tasks & checklists ───────────────────────────────────────────────────
  tasks: {
    note:
      "Internal task list. Only ~55 rows live — the firm does not use this " +
      "heavily, so task-based productivity reports will look sparse and " +
      "should not be read as a measure of actual work done.",
    columns: {
      task_id: { type: "int unsigned" },
      task_status: { type: "enum('Pending','Due Today','Overdue','Completed','Canceled','Deleted')", note: "'Deleted' is a soft-delete state — exclude it from almost every report. Note the live data has more Deleted (19) than Completed (6)." },
      task_from: { type: "tinyint unsigned", note: "→ users.user, the assigner." },
      task_to: { type: "tinyint unsigned", note: "→ users.user, the assignee." },
      task_date: { type: "datetime", note: "Created." },
      task_due: { type: "date" },
      task_link_type: { type: "enum('contact','case','appt','bill','event','email')", note: "Discriminator for task_link_id. 'email' (comms-polish-2 C2, 2026-11-16) = mail_messages.id, the Comms hub's stored message." },
      task_link_id: { type: "varchar(20)" },
      task_title: { type: "varchar(100)" },
      task_last_update: { type: "datetime", note: "There is no explicit completed_at; this is the closest proxy for completion time on a Completed row." },
    },
  },

  checklists: {
    note: "Per-case/contact checklists AND notes (the Notes & Lists tab). ~236 lists with ~1,742 items.",
    columns: {
      id: { type: "int" },
      title: { type: "varchar(255)" },
      kind: { type: "enum('checklist','note')", note: "'checklist' holds items (checkitems); 'note' holds freeform text in `body` and never has items. Filter on this before counting lists or items." },
      body: { type: "text", note: "A note's text (kind = 'note'); NULL on checklists." },
      status: { type: "enum('incomplete','complete')", note: "Derived from the items on a checklist (complete only when every item is); set by hand on a note." },
      link_type: { type: "enum('contact','case','bill','appt','task','user','event')", note: "Discriminator for `link`." },
      link: { type: "varchar(20)", note: "The linked id; meaning depends on link_type." },
      tag: { type: "varchar(50)" },
      created_by: { type: "tinyint", note: "→ users.user." },
      created_date: { type: "datetime" },
      updated_date: { type: "datetime" },
    },
  },

  checkitems: {
    note: "Individual checklist items. ~1,742 rows.",
    columns: {
      id: { type: "int" },
      checklist_id: { type: "int", note: "→ checklists.id." },
      name: { type: "varchar(255)" },
      status: { type: "enum('incomplete','complete')" },
      position: { type: "int" },
      tag: { type: "varchar(50)" },
      created_date: { type: "datetime" },
      updated_date: { type: "datetime", note: "Closest proxy for 'when completed' on a complete row; there is no dedicated timestamp." },
    },
  },

  // ── Documents ────────────────────────────────────────────────────────────
  documents: {
    note:
      "The document registry: one row per FILE the Dropbox sync has seen (Documents subsystem). ~155,100 " +
      "active rows + ~300 deleted (2026-11-02). Rows are FILES, not court filings or form submissions. " +
      "The staff-owned columns title / doc_type / tags were never filled (NULL on every row, 2026-11-02), so " +
      "classify by name / ext / path, not by doc_type. A document belongs to a case or contact only through " +
      "document_links (~119,100 active rows have NO link). Filter status = 'active' unless you mean deleted files. " +
      "Unlisted columns are sync/provider internals (external_id, path_lower, path_hash, content_hash, rev, " +
      "ai_meta, created_at) — not for display; shared_link is DENIED (a public link is a capability).",
    columns: {
      id: { type: "bigint unsigned", note: "PK. Read it as `documents.id AS document_id` — document_links.document_id points here." },
      source: { type: "varchar(20)", note: "Storage provider; 'dropbox' on every row." },
      name: { type: "varchar(512)", note: "The FILE NAME as Dropbox shows it (sync-owned; staff never edit it). The human handle together with path." },
      path: { type: "text", note: "Where the file last sat in Dropbox (a cache, not an identity — files move). Case folders sit under the firm's case roots, so the path usually names the client." },
      ext: { type: "varchar(20)", note: "Lowercase extension without the dot ('pdf', 'jpg', 'docx')." },
      mime: { type: "varchar(128)" },
      size: { type: "bigint unsigned", note: "Bytes. NULL when the provider did not report one." },
      server_modified: { type: "datetime", note: "When Dropbox last wrote the FILE (UTC wall clock) — the file's own recency. updated_at is the registry's, and after the backfill it is one value shared by ~150k rows." },
      title: { type: "varchar(255)", note: "Staff label (human-owned; the sync never writes it). NULL on every row as of 2026-11-02." },
      doc_type: { type: "varchar(64)", note: "Staff free-text type (human-owned). NULL on every row as of 2026-11-02 — do not group on it yet." },
      tags: { type: "varchar(512)", note: "Staff tags, COMMA-SEPARATED, stored lowercase with spaces as hyphens. Test membership with FIND_IN_SET." },
      status: { type: "enum('active','deleted','missing')", note: "ALWAYS filter on this. 'deleted' = gone from Dropbox." },
      pending_delete_at: { type: "datetime", note: "Set when Dropbox reported the file deleted; status stays 'active' for a ~30-minute grace (a move can look like delete + add) before it becomes 'deleted'. NULL normally." },
      updated_at: { type: "datetime", note: "When the REGISTRY last wrote the row — not file recency (see server_modified)." },
    },
  },

  document_links: {
    note:
      "Which case or contact a document belongs to — the only such relation. ~36,100 rows (2026-11-02): " +
      "almost all link_type 'case' with relation 'path' (made by the sync from the file's case folder); a " +
      "handful 'upload' (filed by a person or an upload flow). UNIQUE (document_id, link_type, link_id). " +
      "A document can carry several links. A case's Documents tab also shows its contacts' documents " +
      "(one hop through case_relate) — that view is computed, not stored here.",
    columns: {
      id: { type: "bigint unsigned", note: "PK." },
      document_id: { type: "bigint unsigned", note: "→ documents.id." },
      link_type: { type: "varchar(32)", note: "'case' or 'contact'. Discriminator for link_id — pair them in every join." },
      link_id: { type: "varchar(64)", note: "The target id AS TEXT: cases.case_id for 'case', the contact_id as a string for 'contact'. Join a contact link as dl.link_id = c.contact_id (MySQL compares them as numbers); CAST(c.contact_id AS CHAR) can fail with an illegal mix of collations. Never join a case link on case_number." },
      relation: { type: "varchar(32)", note: "'path' = made by the Dropbox sync because the file sits in that case's folder (the sync retracts it when the file moves); 'upload' / other words = a person's or an upload flow's statement, kept even when the file moves. NULL allowed." },
      created_by: { type: "int", note: "→ users.user for a link a person made; NULL for the sync's and the client upload flows' links." },
      created_at: { type: "datetime" },
    },
  },

  entity_folders: {
    note:
      "One row per (entity, storage source): the folder an entity's documents file into — THE case folder link " +
      "since storage-seam D3d-2 (2026-11-18); cases.case_dropbox is retired and not in this manifest. Join: " +
      "LEFT JOIN entity_folders f ON f.entity_kind = 'case' AND f.entity_id = c.case_id AND f.source = 'dropbox'. " +
      "1,106 rows on 2026-11-18, every one entity_kind 'case' / source 'dropbox' and fully resolved (link, path and " +
      "handle set, 0 errors); the firm has no contact folders yet. 1,106 of 1,429 cases are bound — an unbound case " +
      "has no row, so count cases through a LEFT JOIN, never an inner one.",
    columns: {
      entity_kind: { type: "enum('case','contact')", note: "Which table entity_id names. Filter to 'case' for case folders; pair it with entity_id in every join." },
      entity_id: { type: "varchar(20)", note: "→ cases.case_id (a VARCHAR) for 'case'; the contact_id AS TEXT for 'contact' (join contacts ON entity_id = CAST(contact_id AS CHAR))." },
      source: { type: "varchar(20)", note: "Storage provider, documents.source vocabulary — 'dropbox' on every row today. Filter on it: an entity may one day hold one folder per provider." },
      human_link: { type: "varchar(512)", note: "The URL a person opens for the folder (Dropbox shared link) — the value cases.case_dropbox held, exposed on the case API as case_dropbox. Longest live value is 125. A link column for views, not a grouping dimension." },
      path_display: { type: "text", note: "The folder's path as displayed (leading spaces kept)." },
      path_lower: { type: "text", note: "The folder's path lowercased by the provider — the key the documents sync attributes files by. documents.path is display-cased: compare with LOWER(documents.path)." },
      resolve_error: { type: "varchar(255)", note: "Last error resolving the link to a folder; NULL when resolved. 0 rows carry one on 2026-11-18 — a non-NULL value is a broken case folder link worth listing." },
      resolved_at: { type: "datetime", note: "UTC. When the link was last resolved or last failed; NULL = never tried." },
    },
  },

  // ── Activity & communications ────────────────────────────────────────────
  log: {
    note:
      "THE activity log — ~50,000 rows and the largest reporting table. One " +
      "row per logged communication or event. Volume is dominated by SMS " +
      "(~32k) and email (~12.6k), so an ungrouped chart will be flattened by " +
      "those two. Always bound queries by log_date; an unbounded scan here is " +
      "the most likely source of a slow report.",
    columns: {
      log_id: { type: "int", note: "PK." },
      log_type: {
        type: "enum",
        note:
          "Values: email, sms, call, other, form, status, note, 'court email', " +
          "docs, appt, update, task, event, esign — plus a few empty strings. " +
          "Note 'court email' contains a SPACE.",
      },
      log_date: { type: "datetime", note: "Always filter on this. Indexed usage assumed." },
      log_link_type: { type: "enum('contact','case','appt','bill','phone','email','task','event')", note: "Discriminator for log_link_id. Pair them in every join." },
      log_link_id: { type: "varchar(255)", note: "For case rows it depends on log_type: 'court email' and 'event' rows hold the docket (usually the FULL form, e.g. '24-48734-mlo' = cases.case_number_full); status, note, task, docs, esign, form and appt rows hold cases.case_id. For everything on a case match all three: log_link_type='case' AND log_link_id IN (case_id, case_number_full, case_number). Calls, texts and emails are filed under phone / email instead, with the number or address as the id." },
      log_by: { type: "tinyint unsigned", note: "→ users.user. 0 = Automations, i.e. system-generated, not a person." },
      log_direction: { type: "enum('incoming','outgoing')", note: "Only meaningful for communication types. NULL/empty on note/status/update rows." },
      log_from: { type: "varchar(100)" },
      log_to: { type: "varchar(100)" },
      log_subject: { type: "varchar(1000)" },
      log_data: { type: "text", note: "Free-text body of the log entry. Long and unstructured — good for spot-checking a row, useless as a grouping dimension." },
    },
  },

  email_log: {
    note:
      "Raw inbound email capture from the ingest pipeline (~21,700 rows). " +
      "This is plumbing, not the user-facing activity feed — `log` is what " +
      "staff see. Use email_log only for ingest-pipeline questions.",
    columns: {
      id: { type: "int" },
      source: { type: "varchar(64)", note: "Which ingest source delivered it." },
      from_email: { type: "varchar(255)" },
      to_email: { type: "varchar(255)" },
      subject: { type: "text" },
      processed_at: { type: "datetime", note: "Filter on this." },
    },
  },

  // ── Forms, signatures, campaigns, sequences ──────────────────────────────
  form_submissions: {
    note: "YisraForm submissions (~140 rows). `data` is a JSON blob whose shape varies per form_key; extract with JSON_EXTRACT / ->> and expect nulls.",
    columns: {
      id: { type: "bigint unsigned" },
      form_key: { type: "varchar(50)", note: "Which form. Group by this before touching `data`." },
      link_type: { type: "varchar(20)", note: "Discriminator for link_id." },
      link_id: { type: "varchar(20)" },
      status: { type: "enum('draft','submitted')", note: "Filter to 'submitted' for anything reported as a real submission." },
      schema_version: { type: "int unsigned" },
      submitted_by: { type: "int unsigned" },
      created_at: { type: "datetime" },
      updated_at: { type: "datetime(3)", note: "Millisecond resolution since 2026-11-11 (the draft save precondition compares it)." },
    },
  },

  signing_requests: {
    note: "E-signature requests via Zoho Sign (~31 rows — the integration is new, so volumes are small and trends are not yet meaningful).",
    columns: {
      id: { type: "int unsigned" },
      provider: { type: "varchar(32)" },
      linkable_type: { type: "varchar(64)", note: "Discriminator for linkable_id." },
      linkable_id: { type: "varchar(64)" },
      kind: { type: "varchar(64)" },
      status: { type: "varchar(32)", note: "Free-text-ish status from the provider, not a DB enum." },
      document_name: { type: "varchar(255)" },
      sent_at: { type: "datetime" },
      completed_at: { type: "datetime", note: "completed_at minus sent_at gives turnaround time." },
      expires_at: { type: "datetime" },
      created_by: { type: "int unsigned", note: "→ users.user." },
      created_at: { type: "datetime" },
    },
  },

  campaigns: {
    note: "Bulk SMS/email campaigns (~102 rows).",
    columns: {
      campaign_id: { type: "int" },
      type: { type: "enum('sms','email')" },
      subject: { type: "text" },
      status: { type: "enum('draft','scheduled','sending','sent','failed','partial_fail','canceled')" },
      scheduled_time: { type: "datetime" },
      contact_count: { type: "int unsigned", note: "Denormalised recipient count; campaign_results is the authoritative per-recipient record." },
      created_by: { type: "tinyint unsigned", note: "→ users.user." },
      created: { type: "timestamp" },
      brand_id: { type: "int unsigned", note: "→ brands.id — the brand the campaign was sent as; NULL = the firm itself. Operational campaigns only." },
    },
  },

  campaign_results: {
    note: "Per-recipient campaign outcome (~203 rows). UNIQUE on (campaign_id, contact_id), so one row per recipient per campaign.",
    columns: {
      result_id: { type: "int" },
      campaign_id: { type: "int", note: "→ campaigns.campaign_id." },
      contact_id: { type: "int", note: "→ contacts.contact_id." },
      status: { type: "enum('sent','failed','skipped')" },
      sent_at: { type: "datetime" },
    },
  },

  campaign_contacts: {
    note: "Campaign recipient list (~144 rows) — who was targeted, as opposed to campaign_results' what happened.",
    columns: {
      id: { type: "int unsigned" },
      campaign_id: { type: "int", note: "→ campaigns.campaign_id." },
      contact_id: { type: "int unsigned", note: "→ contacts.contact_id." },
    },
  },

  sequence_enrollments: {
    note: "Automation sequence enrollments (~86 rows).",
    columns: {
      id: { type: "bigint unsigned" },
      template_id: { type: "int unsigned" },
      contact_id: { type: "int unsigned", note: "→ contacts.contact_id." },
      status: { type: "enum('active','completed','cancelled')" },
      current_step: { type: "int unsigned" },
      total_steps: { type: "int unsigned" },
      cancel_reason: { type: "varchar(200)" },
      enrolled_at: { type: "datetime" },
      completed_at: { type: "datetime" },
    },
  },

  // ── Reference ────────────────────────────────────────────────────────────
  users: {
    note:
      "Staff (9 rows). Join target for every *_by / *_with / *_to / *_from " +
      "column via `user` (TINYINT), NOT `username`. user 0 = 'Automations' " +
      "(system, not a person). `roles` is the canonical statement of what kind " +
      "of staff member someone is; user_auth and does_appts are not roles. " +
      "Password, reset and recovery-address columns are DENIED.",
    columns: {
      user: { type: "tinyint", note: "THE staff id. Join on this." },
      user_name: { type: "varchar(20)", note: "Display name, e.g. 'Stuart Sandweiss'." },
      user_initials: { type: "varchar(3)" },
      user_auth: { type: "varchar(20)", note: "'authorized' or 'disabled' — login status only, not a role." },
      roles: {
        type: "set('it','admin','staff','attorney','automation','form_dev','su')",
        note:
          "Canonical staff roles as a comma-separated MySQL SET. Use this to answer a person's formal " +
          "role/capabilities. `attorney` means attorney; `staff` is ordinary staff; `admin`, `it`, " +
          "`form_dev`, and `su` are additional access roles; `automation` marks the system pseudo-user. " +
          "A person can have several roles. Test membership with FIND_IN_SET, not equality.",
      },
      does_appts: { type: "tinyint(1)", note: "Whether this user takes appointments." },
    },
  },
  // The `trustees` and `judges` reference tables were DROPPED (slice 7B / m6,
  // 2026-09-23). Judge/trustee identity now lives on contacts + contact_roles
  // (roles 'judge' / 'trustee'), linked from cases via the *_contact_id twins.
};

// ─────────────────────────────────────────────────────────────────────────────
// Derived lookups + helpers
// ─────────────────────────────────────────────────────────────────────────────

const ALLOWED_TABLES = new Set(Object.keys(TABLES));
const DENIED_TABLE_SET = new Set(DENIED_TABLES.map((t) => t.toLowerCase()));
const DENIED_COLUMN_SET = new Set(DENIED_COLUMNS.map((c) => c.toLowerCase()));

/** Is this table name reportable? */
function isAllowedTable(name) {
  return ALLOWED_TABLES.has(String(name || "").toLowerCase());
}

/** Is this an explicitly forbidden table? */
function isDeniedTable(name) {
  return DENIED_TABLE_SET.has(String(name || "").toLowerCase());
}

/** Is this an explicitly forbidden column, anywhere? */
function isDeniedColumn(name) {
  return DENIED_COLUMN_SET.has(String(name || "").toLowerCase());
}

/**
 * Render the manifest as compact prompt context for the Slice 3 AI author.
 * Kept here (not in the prompt file) so there is exactly one place where
 * reporting schema knowledge lives.
 *
 * @returns {string}
 */
function toPromptContext() {
  const lines = [];

  lines.push("## Global rules");
  for (const n of GLOBAL_NOTES) lines.push(`- ${n}`);
  lines.push("");
  lines.push(
    `## Forbidden columns (never reference, in any form): ${DENIED_COLUMNS.join(", ")}`
  );
  lines.push("");
  lines.push("## Tables (ONLY these exist for reporting purposes)");

  for (const [table, def] of Object.entries(TABLES)) {
    lines.push("");
    lines.push(`### ${table}`);
    if (def.note) lines.push(def.note);
    for (const [col, meta] of Object.entries(def.columns || {})) {
      const bits = [`  - ${col} (${meta.type || "?"})`];
      if (meta.note) bits.push(`— ${meta.note}`);
      lines.push(bits.join(" "));
    }
  }

  return lines.join("\n");
}

/** Small summary for the UI's "what can I ask about?" panel. */
function summary() {
  return Object.entries(TABLES).map(([table, def]) => ({
    table,
    note: def.note || null,
    columnCount: Object.keys(def.columns || {}).length,
  }));
}

module.exports = {
  TABLES,
  GLOBAL_NOTES,
  DENIED_COLUMNS,
  DENIED_TABLES,
  ALLOWED_TABLES,
  isAllowedTable,
  isDeniedTable,
  isDeniedColumn,
  toPromptContext,
  summary,
};
