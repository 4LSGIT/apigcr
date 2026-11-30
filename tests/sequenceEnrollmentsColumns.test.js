// tests/sequenceEnrollmentsColumns.test.js
//
/**
 * Every plain column routes/sequences.js SELECTs from sequence_enrollments
 * exists in the schema (ref/database.sql).
 *
 * WHY: the sequence draft-diff route selected `created_at` — the table has
 * `enrolled_at` — and MySQL refuses an unknown column even when no row
 * matches, so EVERY sequence draft-diff 500'd ("Unknown column 'created_at'
 * in 'field list'"): the editor's publish dialog and the RG→SB definitions
 * script both stopped there (2026-12-01). Mocked-db route tests cannot see a
 * wrong column name; this reads the real schema dump.
 *
 * Run: npx jest tests/sequenceEnrollmentsColumns.test.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const schema = fs.readFileSync(path.join(ROOT, 'ref', 'database.sql'), 'utf8');
const route = fs.readFileSync(path.join(ROOT, 'routes', 'sequences.js'), 'utf8');

function tableColumns(table) {
  const m = new RegExp('CREATE TABLE `' + table + '` \\(([\\s\\S]*?)\\n\\)', 'm').exec(schema);
  if (!m) throw new Error(`no CREATE TABLE \`${table}\` in ref/database.sql`);
  return new Set([...m[1].matchAll(/^\s*`(\w+)`/gm)].map((x) => x[1]));
}

test('sequence_enrollments columns selected by routes/sequences.js exist', () => {
  const cols = tableColumns('sequence_enrollments');
  expect(cols.has('enrolled_at')).toBe(true);
  const selects = [...route.matchAll(/SELECT\s+([^`]*?)\s+FROM\s+sequence_enrollments\b(?!\s+\w+\s+(?:JOIN|,))/gi)];
  expect(selects.length).toBeGreaterThan(0);
  const missing = [];
  for (const [, list] of selects) {
    for (const raw of list.split(',')) {
      const item = raw.trim();
      if (!/^\w+(\s+AS\s+\w+)?$/i.test(item) || item === '*') continue;   // expressions / aggregates skipped
      const col = item.split(/\s+/)[0];
      if (!cols.has(col)) missing.push(col);
    }
  }
  expect(missing).toEqual([]);
});
