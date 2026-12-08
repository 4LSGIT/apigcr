-- Brands BR6d — a workflow run can carry its case and appointment: the keys on
-- the workflow (which starting-data field holds each id) and the two columns
-- on the run, with the index the case page lists by.
-- Applied 2026-12-09 by scripts/brandsBr6dWorkflowLinks.js --apply (CHECK by
-- default; five statements under a 5 s lock wait; 44 workflows, 20569 runs,
-- every new value NULL). The script is the record of the checks around them.

ALTER TABLE `workflows`
  ADD COLUMN `default_case_id_from` varchar(100) DEFAULT NULL COMMENT 'init_data key holding the case id of a new run (→ workflow_executions.case_id); NULL = runs are tied to no case. Same convention as default_contact_id_from' AFTER `default_contact_id_from`,
  ALGORITHM=INSTANT;

ALTER TABLE `workflows`
  ADD COLUMN `default_appt_id_from` varchar(100) DEFAULT NULL COMMENT 'init_data key holding the appointment id of a new run (→ workflow_executions.appt_id); NULL = runs are tied to no appointment. Same convention as default_contact_id_from' AFTER `default_case_id_from`,
  ALGORITHM=INSTANT;

ALTER TABLE `workflow_executions`
  ADD COLUMN `case_id` varchar(20) DEFAULT NULL COMMENT 'cases.case_id (FK by convention) this run is about; NULL = none. Stamped when the run is created (explicit, else init_data[workflows.default_case_id_from]) and never changed. Lists the run on the case page; with appt_id it decides the brand and person behind {{firm.*}}, {{brand.*}} and {{staff.*}} in the run''s steps' AFTER `contact_id`,
  ALGORITHM=INSTANT;

ALTER TABLE `workflow_executions`
  ADD COLUMN `appt_id` int DEFAULT NULL COMMENT 'appts.appt_id (FK by convention) this run is about; NULL = none. Stamped when the run is created (explicit, else init_data[workflows.default_appt_id_from]) and never changed. An appointment decides the brand and person of the run''s steps ahead of case_id' AFTER `case_id`,
  ALGORITHM=INSTANT;

ALTER TABLE `workflow_executions`
  ADD KEY `idx_wf_exec_case` (`case_id`), ALGORITHM=INPLACE, LOCK=NONE;
