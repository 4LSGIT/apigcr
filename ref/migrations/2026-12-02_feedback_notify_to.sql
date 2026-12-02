-- ref/migrations/2026-12-02_feedback_notify_to.sql
--
-- Client Feedback Survey (the YisraForm port of Jotform 231151773843153): who
-- gets the email for each submission. A user_csv routing setting
-- (lib/settingsRegistry.js feedback_notify_to; Config → Firm → routing,
-- "Client feedback notices to"), read ONLY by the workflow
-- "Client Feedback Survey — notify" as {{setting.feedback_notify_to.email}}
-- (ref/migrations/2026-12-02_feedback_notify_workflow.json). Set to SB (user 5)
-- — Fred, 2026-12-02. The Jotform's own notification went to stuart@4lsg.com.
--
-- Applied by the one-paste setup console script (with the workflow and the
-- "feedback" template), AFTER the code deploy — the registry entry is what
-- gives the setting its .email field. Kept here as the record. Never
-- overwrites an existing value.

INSERT INTO app_settings (`key`, `value`, is_secret)
VALUES ('feedback_notify_to', '5', 0)
ON DUPLICATE KEY UPDATE `key` = `key`;
