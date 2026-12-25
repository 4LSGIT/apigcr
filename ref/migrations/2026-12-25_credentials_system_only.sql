-- credentials.system_only — applied by scripts/credentialsSystemOnlyAdd.js --apply (one connection,
-- SET SESSION lock_wait_timeout = 5 first). Record of the statement; do not paste into the SU console:
-- no session setting reaches a statement there.

ALTER TABLE credentials
  ADD COLUMN system_only tinyint(1) NOT NULL DEFAULT 0 COMMENT '1 = reserved for the one built-in integration made for this credential (today: Migadu mail). lib/credentialInjection.loadCredential returns the row only to a caller passing { system: true }; to every other caller - webhook steps, HTTP actions, hook targets, the API Tester - it reads as absent and nothing is sent. Default-refuse: a new caller is refused without opting in. Set on the Connections page (SU). 0 = an ordinary credential' AFTER verbose,
  ALGORITHM=INSTANT;
