-- 2026-11-30 — Casey v2 S6c: drop Casey v1's three tables, delete its 24
-- retired app_settings rows (ref/CASEY_V2_DESIGN.md §9 S6c).
--
-- S6 (c1a9e1b, 2026-11-25) deleted v1 — every reader and writer of these
-- tables — and retired the 23 per-family casey_*_enabled switches and
-- casey_v2_enabled in lib/settingsRegistry.js (kind `retired`: never served,
-- never reused; the registry keeps the keys). Live before the drop: 32 chats,
-- 95 messages, 10 ledger rows (last chat 2026-11-22). Swept live 2026-11-30:
-- no foreign key from outside the three, no trigger / view / routine / event,
-- no stored definition (report SQL + versions, saved queries, trigger rules
-- and their actions, ingest rule actions, hooks and hook targets, scheduled
-- jobs, workflow / sequence steps, segments, tools) names them; no zero date
-- in any of their datetime columns (the archive is JSON).
--
-- APPLIED BY: node scripts/caseyS6cDropV1Tables.js --apply, from the MAIN
-- checkout on main AFTER the slice landed (one session: lock_wait_timeout = 5;
-- archives every row with each table's CREATE TABLE and the settings rows to
-- ONE timestamped JSON file, never overwritten, under the main checkout's
-- gitignored local/archive/ — the chats hold staff questions and the rows they
-- read, so the archive never enters this public repo — re-reads it against a
-- fresh live count, then ONE atomic DROP of whichever tables stand, deletes
-- the rows, verifies). The order is free: nothing in the backend names the
-- tables, and lib/sqlGuard.js keeps v1's two chat tables in the SENSITIVE
-- tier beside v2's, so they are covered while they stand and again if the
-- archive ever restores them. Not for the SU console.

SET SESSION lock_wait_timeout = 5;
-- ONE statement — atomic DDL on MySQL 8: a metadata-lock timeout on any of
-- them (the ledger and the chats both lock `users`, their FK parent, so an
-- open transaction that merely read `users` blocks them) leaves all standing.
DROP TABLE `assistant_chat_messages`, `assistant_action_ledger`, `assistant_chats`;
--   fk_assistant_chat_messages_chat → assistant_chats; fk_assistant_action_ledger_user, fk_assistant_chats_user → users
DELETE FROM `app_settings` WHERE `key` IN (
  'casey_hook_authoring_enabled', 'casey_workflow_authoring_enabled', 'casey_workflow_start_enabled',
  'casey_sequence_authoring_enabled', 'casey_sequence_enroll_enabled', 'casey_contact_relations_enabled',
  'casey_record_edits_enabled', 'casey_case_contacts_enabled', 'casey_case_pipeline_enabled',
  'casey_checklists_enabled', 'casey_documents_enabled', 'casey_case_docket_enabled', 'casey_forms_enabled',
  'casey_mail_triage_enabled', 'casey_document_relink_enabled', 'casey_mail_attachments_enabled',
  'casey_document_sync_roots_enabled', 'casey_form_templates_enabled', 'casey_send_enabled',
  'casey_answer_streaming_enabled', 'casey_report_authoring_enabled', 'casey_ingest_authoring_enabled',
  'casey_code_actions_enabled', 'casey_v2_enabled'
);

-- ROLLBACK: the archive file — run each table's `create` statement (chats,
-- then ledger and messages, for the foreign keys), INSERT its `rows`, and
-- INSERT the `app_settings` rows with their values. The three tables' DDL as
-- it stood is also in git: `git show c1a9e1b:ref/database.sql`. No deploy
-- either way: nothing in the code reads or writes any of it.
