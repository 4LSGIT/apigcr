/**
 * tests/casesJudgeTrusteeColumns.test.js
 *
 * The Cases tab's optional Judge / Trustee columns (2026-11-16) — the
 * server half: caseService.listCases' sort whitelist. The columns' picker /
 * render half is pinned in tests/caseColumns.s3a.test.js (the shipped
 * model and picker functions in jsdom).
 *
 *   npx jest tests/casesJudgeTrusteeColumns.test.js
 *
 *   - sort_by c.case_judge / c.case_trustee order by the column with blanks
 *     LAST both ways (the caption precedent), ties broken by case_id;
 *   - both columns ride every row already (the CSV export reads them);
 *   - an unknown sort key still falls back to case_open_date.
 */

const caseService = require('../services/caseService');

function db() {
  const seen = [];
  return {
    seen,
    query: async (sql) => {
      const s = String(sql).replace(/\s+/g, ' ').trim();
      seen.push(s);
      if (/^SELECT COUNT\(\*\) AS total/.test(s)) return [[{ total: 0 }]];
      return [[]];
    },
  };
}
const listSql = (d) => d.seen.find((s) => /^SELECT c\.case_id,/.test(s));

test.each([
  ['c.case_judge', 'ASC'], ['c.case_judge', 'DESC'],
  ['c.case_trustee', 'ASC'], ['c.case_trustee', 'DESC'],
])('sort_by %s %s orders by the column, blanks last both ways, ties by case_id', async (key, dir) => {
  const d = db();
  await caseService.listCases(d, { sort_by: key, sort_dir: dir });
  expect(listSql(d)).toContain(`ORDER BY (NULLIF(${key}, '') IS NULL), ${key} ${dir}, c.case_id ${dir}`);
});

test('every row carries case_judge and case_trustee (the columns need no new select)', async () => {
  const d = db();
  await caseService.listCases(d, {});
  expect(listSql(d)).toContain('c.case_judge, c.case_trustee, c.case_chapter');
});

// The optional Brand column (2026-12-22). The real-engine half — the name
// read, the firm's cases last both ways — is tests/listSorting.mysql.test.js.
test.each(['ASC', 'DESC'])('sort_by brand_name %s orders by the brand\'s name, cases with no brand last, ties by case_id', async (dir) => {
  const d = db();
  await caseService.listCases(d, { sort_by: 'brand_name', sort_dir: dir });
  expect(listSql(d)).toContain(`ORDER BY ((SELECT b.name FROM brands b WHERE b.id = c.brand_id) IS NULL), (SELECT b.name FROM brands b WHERE b.id = c.brand_id) ${dir}, c.case_id ${dir}`);
});

test('every row carries brand_name, and the count query is the one it was', async () => {
  const d = db();
  await caseService.listCases(d, {});
  expect(listSql(d)).toContain('(SELECT b.name FROM brands b WHERE b.id = c.brand_id) AS brand_name,');
  expect(d.seen.find((s) => /^SELECT COUNT/.test(s))).toBe('SELECT COUNT(*) AS total FROM cases c WHERE c.case_type LIKE ? AND c.case_stage LIKE ? AND c.case_status LIKE ?');
});

test('an unknown sort key still falls back to the open date', async () => {
  const d = db();
  await caseService.listCases(d, { sort_by: 'c.case_judge; DROP TABLE cases', sort_dir: 'ASC' });
  expect(listSql(d)).toContain('ORDER BY c.case_open_date ASC, c.case_id ASC');
});
