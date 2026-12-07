-- Hosts-routes S2c — drop the retired pin columns of `pages`.
--
-- Applied by scripts/pagesHostPathDrop.js --apply (CHECK by default; it asserts
-- both columns are NULL in every row, that no schema object and no stored
-- definition names them, and that the code production runs no longer does),
-- AFTER the backend that stopped naming them was live — the reverse of the
-- usual SQL -> backend order, because code that selects a dropped column fails.
--
-- A page's address on a public host is a `host_routes` row
-- (2026-12-07_host_routes_s2.sql). The index idx_pages_host_path (host, path)
-- goes with its columns.
--
-- A revision older than hosts-routes S2c selects both columns on every landing
-- page. Before rolling production back that far, put them back:
--   ALTER TABLE `pages` ADD COLUMN `host` varchar(255) DEFAULT NULL AFTER `slug`,
--                       ADD COLUMN `path` varchar(255) DEFAULT NULL AFTER `host`;

ALTER TABLE `pages` DROP COLUMN `host`, DROP COLUMN `path`;
