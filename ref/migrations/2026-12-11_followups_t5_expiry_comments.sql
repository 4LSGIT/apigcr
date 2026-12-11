-- Follow-ups T5 part 2 — the column comments expiry made incomplete:
-- followup_items.close_reason and followup_events.action gain `expired` (the system closed a folded unknown caller
-- after followup_unknown_expire_days days folded, state dismissed); followup_events.detail: expired: {days, kept, last_inbound_at, folded_at}.
-- followup_digests.shown gains expired: {count, ids} (the digest's line of what expiry closed since the last digest; old text F3c's,
-- so after scripts/followupsF3cShownComment.js --apply).
-- Applied by scripts/followupsT5ExpiryComments.js --apply (CHECK by default; after the T5 land — a comment is not read by code;
-- it asserts shape, collation, position, keys, rows and every other comment unchanged).
-- Comment-only; the script is the record of the text (tests/followupsT5ExpiryComments.mysql.test.js fails when this file and the script disagree).

ALTER TABLE `followup_items` MODIFY COLUMN `close_reason` varchar(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci DEFAULT NULL
  COMMENT 'replied | manual | dismissed | no_reply_needed | merged | expired (T5: the system closed a folded unknown caller — no message, folded followup_unknown_expire_days days — with state dismissed, so it sits in the Dropped view and Restore works; services/followupExpiryService.js) — app-validated (CLOSE_REASONS)';

ALTER TABLE `followup_events` MODIFY COLUMN `action` varchar(24) CHARACTER SET utf8mb4 COLLATE utf8mb4_general_ci NOT NULL
  COMMENT 'opened | inbound | reopened | replied | marked | rekeyed | merged | absorbed (F1) | triaged | dismissed | no_reply_needed | triage_failed (F2 triage) | restored | done | snoozed | not_needed | reassigned | task_made (F4, a person on the Follow-ups page; restored is what F2 triage reads: a restored party is never auto-dropped again) | flagged (F4b: a person sent the item to a reviewer as a task; the item is unchanged) | expired (T5: the system closed a folded unknown caller after followup_unknown_expire_days days folded; actor system) — services/followupSweepService.js EVENT_ACTIONS, app-validated';

ALTER TABLE `followup_events` MODIFY COLUMN `detail` json DEFAULT NULL
  COMMENT 'opened / inbound / reopened / replied / marked: {source: {t, id}, channel}; rekeyed: {from, to}; merged: {into, party_key}; absorbed: {from, party_key}; triaged / dismissed / no_reply_needed: {verdict, hash, ai_call_id, kept, model, prompt_version}; triage_failed: {hash, code, why, prompt_version} (F2); done / not_needed: {from_state}; snoozed: {from_state, until}; reassigned: {from, to}; task_made: {from_state, task_id}; restored: {from_state, close_reason, merged_into}, and on the open item a restore folded into {restored_from} (F4); flagged: {task_id, to} (F4b; the note is in the task); any action with actor cta (F3b, a digest button: done / not_needed / snoozed) adds {for_user, digest_id, via: ''digest''}; expired: {days, kept, last_inbound_at, folded_at} (T5)';

ALTER TABLE `followup_digests` MODIFY COLUMN `shown` json DEFAULT NULL
  COMMENT 'what the digest showed: followup_items ids per group {due_soon, new, open, open_folded: {count, ids}, unknown_no_message: {count, ids}, expired: {count, ids}} (open_folded, F3c: the Still-open items folded into one counted line — no buttons, and not a list a digest button acts on; expired, T5: the items expiry closed since the last digest, one counted line — no buttons, not acted on either), and buttons {"<item id>": cta_links.id} when buttons were minted (F3b: the one link a digest button acts through). Written on the claimed row before the send. Ids only — no text, no address';
