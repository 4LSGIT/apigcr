// tests/helpers/brandsBr14Columns.js
//
// The columns BR14 and BR14b added, for a real-engine suite that builds its
// tables from ref/database.sql: brands.marketing_sender / marketing_reply_to
// (BR14), brands.unsub_own_host and comm_unsub_tokens.brand_id (BR14b). The
// dump gains a column only once its migration has run on the live DB, so a
// twin built from the dump before that has a table the code no longer
// matches. Each function adds whichever columns its table lacks, with the
// migration scripts' own statements — and does nothing once the dump (or the
// suite's own migration run) carries them.

'use strict';

const { COLUMNS } = require('../../scripts/brandsBr14MarketingSender');
const BR14B = require('../../scripts/brandsBr14bUnsubBrand').COLUMNS;

// leads L1b: brands.share_image_url, as scripts/leadsL1bMigrate.js adds it (its own ALTER, minus the table name).
const L1B_BRAND_SHARE_IMAGE = (() => {
  const M = require('../../scripts/leadsL1bMigrate');
  const col = M.COLUMNS.find((c) => c.table === 'brands' && c.name === 'share_image_url');
  return M.alterSql(col).replace(/^ALTER TABLE brands /, '');
})();

async function addMissing(db, table, clauses) {
  for (const [name, clause] of Object.entries(clauses)) {
    const [[{ n }]] = await db.query(
      'SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', [table, name]);
    if (Number(n) === 0) await db.query(`ALTER TABLE \`${table}\` ${clause}`);
  }
}

/** brands: BR14's two columns, BR14b's switch, BR15's colour, BR16's documents email and leads L1b's share image. */
async function addBr14Columns(db) {
  await addMissing(db, 'brands', {
    ...COLUMNS, unsub_own_host: BR14B.brands.unsub_own_host[0],
    accent_color: require('../../scripts/brandsBr15AccentColor').ADD_ACCENT_COLOR,   // BR15: brandService writes it
    docs_email: require('../../scripts/brandsBr16DocsEmail').ADD_DOCS_EMAIL,           // BR16: likewise
    share_image_url: L1B_BRAND_SHARE_IMAGE,                                             // leads L1b: likewise
  });
}

/** comm_unsub_tokens.brand_id (BR14b). */
async function addUnsubBrandColumn(db) {
  await addMissing(db, 'comm_unsub_tokens', { brand_id: BR14B.comm_unsub_tokens.brand_id[0] });
}

module.exports = { addBr14Columns, addUnsubBrandColumn };
