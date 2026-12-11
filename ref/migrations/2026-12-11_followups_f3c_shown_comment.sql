-- Follow-ups F3c — followup_digests.shown gains open_folded {count, ids}: the Still-open items folded into one counted line.
-- Applied by scripts/followupsF3cShownComment.js --apply (CHECK by default; after scripts/followupsF3bComments.js --apply, whose
-- shown text is the old one here; it asserts shape, collation, position, keys, rows and every other comment unchanged).
-- Comment-only; tests/followupsF3cShownComment.mysql.test.js fails when this file and the script disagree.

ALTER TABLE `followup_digests` MODIFY COLUMN `shown` json DEFAULT NULL
  COMMENT 'what the digest showed: followup_items ids per group {due_soon, new, open, open_folded: {count, ids}, unknown_no_message: {count, ids}} (open_folded, F3c: the Still-open items folded into one counted line — no buttons, and not a list a digest button acts on), and buttons {"<item id>": cta_links.id} when buttons were minted (F3b: the one link a digest button acts through). Written on the claimed row before the send. Ids only — no text, no address';
