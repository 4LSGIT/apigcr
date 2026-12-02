-- ref/migrations/2026-12-03_casey_web_lookup_seed.sql
--
-- Casey v2 S9 — web lookup (ref/CASEY_V2_DESIGN.md §9 S9). The switch
-- casey_web_lookup follows the Casey flag polarity (on unless the row is '0';
-- lib/settingsRegistry.js, Casey section), and Fred wants it to START dark
-- (2026-12-03: "default off"), so this seeds the explicit '0' row — the one
-- SQL step of the slice's deploy order, run BEFORE the backend deploys (an
-- absent row would read as ON the moment the new image starts). The firm turns
-- it on later from Config → System → casey ("Casey web lookup" = 1).
--
-- Never overwrites an existing value. The two companion settings
-- (casey_web_lookup_model, casey_web_lookup_blocked_domains) need no row:
-- blank = Sonnet 5.5 and no blocked domains.

INSERT INTO app_settings (`key`, `value`, is_secret)
VALUES ('casey_web_lookup', '0', 0)
ON DUPLICATE KEY UPDATE `key` = `key`;
