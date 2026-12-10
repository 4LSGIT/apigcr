-- Follow-ups F4 — the column comments of `followup_events` that F4 made incomplete
-- (five new actions written by a person on the Follow-ups page, actor user:<users.user>, and their detail shapes).
-- Applied by scripts/followupsF4EventComments.js --apply (CHECK by default; it asserts the shape, collation,
-- position, keys, rows and every other comment are unchanged). Comment-only; the script is the record of the text
-- (tests/followupsF4EventComments.mysql.test.js fails when this file and the script disagree).

ALTER TABLE `followup_events` MODIFY COLUMN `actor` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
  COMMENT 'system (the sweep and triage) | cta (a digest button, F6) | user:<users.user> (a person on the Follow-ups page, F4 — services/followupActionService.js, which also sets followup_items.closed_by on every close it makes). Only system is the machine: scripts/followupsF2Eval.js --retriage re-opens an item only when its LATEST event is actor system, so a person''s action is never undone — app-validated';

ALTER TABLE `followup_events` MODIFY COLUMN `action` varchar(24) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
  COMMENT 'opened | inbound | reopened | replied | marked | rekeyed | merged | absorbed (F1) | triaged | dismissed | no_reply_needed | triage_failed (F2 triage) | restored | done | snoozed | not_needed | reassigned | task_made (F4, a person on the Follow-ups page; restored is what F2 triage reads: a restored party is never auto-dropped again) — services/followupSweepService.js EVENT_ACTIONS, app-validated';

ALTER TABLE `followup_events` MODIFY COLUMN `detail` json DEFAULT NULL
  COMMENT 'opened / inbound / reopened / replied / marked: {source: {t, id}, channel}; rekeyed: {from, to}; merged: {into, party_key}; absorbed: {from, party_key}; triaged / dismissed / no_reply_needed: {verdict, hash, ai_call_id, kept, model, prompt_version}; triage_failed: {hash, code, why, prompt_version} (F2); done / not_needed: {from_state}; snoozed: {from_state, until}; reassigned: {from, to}; task_made: {from_state, task_id}; restored: {from_state, close_reason, merged_into}, and on the open item a restore folded into {restored_from} (F4)';
