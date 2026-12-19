// tests/helpers/brandsBr14Columns.js
//
// brands.marketing_sender / brands.marketing_reply_to (BR14) for a real-engine
// suite that builds `brands` from ref/database.sql. The dump gains a column
// only once its migration has run on the live DB, so a twin built from the
// dump before that has a table the code no longer matches. This adds whichever
// of the two the table lacks, with the migration script's own statements —
// and does nothing once the dump carries them.

'use strict';

const { COLUMNS } = require('../../scripts/brandsBr14MarketingSender');

async function addBr14Columns(db) {
  for (const name of Object.keys(COLUMNS)) {
    const [[{ n }]] = await db.query(
      "SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'brands' AND COLUMN_NAME = ?", [name]);
    if (Number(n) === 0) await db.query(`ALTER TABLE \`brands\` ${COLUMNS[name]}`);
  }
}

module.exports = { addBr14Columns };
