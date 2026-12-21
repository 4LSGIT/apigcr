-- Task email mode — users.task_email_mode: a person may take the tasks
-- Automations give them (task_from 0) in the daily task summary only
-- (lib/taskEmailMode.js). NULL = every email, as before.
-- Applied by scripts/taskEmailModeMigrate.js --apply (CHECK by default; the
-- ALTER only when missing, under a 5 s lock wait). The script is the record of
-- the checks around it. Not in the report manifest: no yc_report regrant.

ALTER TABLE `users`
  ADD COLUMN `task_email_mode` varchar(10) DEFAULT NULL COMMENT 'lib/taskEmailMode: NULL or ''all'' = every task email and text; ''digest'' = for tasks from Automations (task_from 0) no assignment email/text and no due-day or start-day reminder, only the daily task summary (task_remind_freq days). Tasks a person gives always notify; a transfer email always goes. App-validated; read at send time',
  ALGORITHM=INSTANT;
