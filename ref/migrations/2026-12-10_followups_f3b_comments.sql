-- Follow-ups F3b — the column comments F3b (the digest buttons) made incomplete:
-- followup_digests.shown gains `buttons` (each item's minted cta_links id) and is written before the send;
-- followup_events.actor's cta is F3b's; followup_events.detail: an action with actor cta adds {for_user, digest_id, via}.
-- Applied by scripts/followupsF3bComments.js --apply (CHECK by default; after scripts/followupsF4bEventComments.js --apply,
-- whose detail text is the old one here; it asserts shape, collation, position, keys, rows and every other comment unchanged).
-- Comment-only; the script is the record of the text (tests/followupsF3bComments.mysql.test.js fails when this file and the script disagree).

ALTER TABLE `followup_digests` MODIFY COLUMN `shown` json DEFAULT NULL
  COMMENT 'what the digest showed: followup_items ids per group {due_soon, new, open, unknown_no_message: {count, ids}}, and buttons {"<item id>": cta_links.id} when buttons were minted (F3b: the one link a digest button acts through). Written on the claimed row before the send. Ids only — no text, no address';

ALTER TABLE `followup_events` MODIFY COLUMN `actor` varchar(16) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
  COMMENT 'system (the sweep and triage) | cta (a digest button, F3b — lib/internal_functions/followupDigest.js followup_digest_action; detail.for_user names the person the digest went to, and closed_by is set to them) | user:<users.user> (a person on the Follow-ups page, F4 — services/followupActionService.js, which also sets followup_items.closed_by on every close it makes). Only system is the machine: scripts/followupsF2Eval.js --retriage re-opens an item only when its LATEST event is actor system, so a person''s action is never undone — app-validated';

ALTER TABLE `followup_events` MODIFY COLUMN `detail` json DEFAULT NULL
  COMMENT 'opened / inbound / reopened / replied / marked: {source: {t, id}, channel}; rekeyed: {from, to}; merged: {into, party_key}; absorbed: {from, party_key}; triaged / dismissed / no_reply_needed: {verdict, hash, ai_call_id, kept, model, prompt_version}; triage_failed: {hash, code, why, prompt_version} (F2); done / not_needed: {from_state}; snoozed: {from_state, until}; reassigned: {from, to}; task_made: {from_state, task_id}; restored: {from_state, close_reason, merged_into}, and on the open item a restore folded into {restored_from} (F4); flagged: {task_id, to} (F4b; the note is in the task); any action with actor cta (F3b, a digest button: done / not_needed / snoozed) adds {for_user, digest_id, via: ''digest''}';
