-- Casey v2 S7 (2026-12-01): Casey messages IT — a note Casey itself sends the firm's IT through
-- its message_it tool is filed as an issue report of kind `from_casey` (ref/CASEY_V2_DESIGN.md
-- §4.8; as built §9 S7). Applied by scripts/caseyS7FromCaseyKind.js (CHECK / --apply), which
-- reads this file, so the file and the applied schema cannot differ. Runs BEFORE the S7 backend
-- deploys (SQL → backend): the new route accepts the kind the moment it lands, and on the old enum
-- a relaxed sql_mode would store '' for it (the email still going out); the old route on the new
-- enum is harmless (nothing sends the kind). The order is the whole safeguard. One statement, ending with ';' at end of line: the
-- enum widens at the END (INSTANT in MySQL 8 — no rebuild; the script sets lock_wait_timeout 5
-- first); every stored value stays valid.
ALTER TABLE issue_reports
  MODIFY COLUMN kind enum('problem','idea','question','casey','from_casey') NOT NULL DEFAULT 'problem' COMMENT 'What the reporter filed: problem / idea / question from the Help & Support button; `casey` (Casey v2 S4b) from the flag on a Casey answer or Casey''s own flag_for_review tool; `from_casey` (Casey v2 S7) a message Casey itself sent the firm''s IT through its message_it tool — not shown in the user''s chat (the pane hides the step outside review), and it has no reply outcomes (the answer is a Casey Note or a code change). Both Casey kinds carry context.casey {chat_id, seq, model, prompt_version, by} naming the chat, which a superuser reads in Admin → Casey Chats.';
