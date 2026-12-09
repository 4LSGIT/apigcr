-- Follow-ups F1b — who sent an outgoing text or email (Fred's ruling 2026-12-09).
-- Run by scripts/followupsF1bSentBy.js --apply (CHECK by default; each statement
-- under a 5 s lock wait, ALGORITHM=INSTANT: metadata only, no table copy). The
-- script is the record of the checks around it (users.user is tinyint, users.user
-- 0 is 'automations', the shape of a column already there) and of the comment
-- text, which it compares exactly. Every existing row stays NULL.
--
-- ORDER: this runs BEFORE the F1b backend deploys (SQL -> backend). From that
-- commit on, phoneService and the three email adapters name sent_by in their
-- log INSERTs; without the column every INSERT is refused, so texts and emails
-- still go out with NO rc_messages_log / email_log row, and the comms hub's
-- daily send cap (mailboxSendService.checkBudget counts email_log) is not
-- enforced. lib/logWriteAlert raises one error alert per table per day if it
-- ever happens, but the alert is a backstop, not the order.

ALTER TABLE `rc_messages_log`
  ADD COLUMN `sent_by` tinyint DEFAULT NULL COMMENT 'Who sent this outgoing message (Follow-ups F1b, 2026-12): users.user of the signed-in staff member who typed and sent it; 0 = an automation or an API-key caller (users.user 0 = Automations); NULL = written before F1b, or a send path that states nothing (the legacy /ringcentral shims) - never read as staff or as automation. lib/sentBy.js. Written by phoneService.sendSms / sendMms.',
  ALGORITHM=INSTANT;

ALTER TABLE `email_log`
  ADD COLUMN `sent_by` tinyint DEFAULT NULL COMMENT 'Who sent this outgoing message (Follow-ups F1b, 2026-12): users.user of the signed-in staff member who typed and sent it; 0 = an automation or an API-key caller (users.user 0 = Automations); NULL = written before F1b, or a send path that states nothing (the legacy /ringcentral shims) - never read as staff or as automation. lib/sentBy.js. Outbound rows only, written by the email adapters from emailService''s sent_by; ingest rows (gmail-firm, mailbox-imap, ...) are always NULL, even mail staff sent from Gmail itself.',
  ALGORITHM=INSTANT;
