// tests/hostsTableCommentWriter.test.js
//
/**
 * scripts/hostsTableCommentWriter.js without a database: the two comment
 * texts (what stands, what changed, the length MySQL allows), the filed
 * migration, and the comment ref/database.sql carries. The ALTER itself is
 * proven on a real engine in tests/hostsTableCommentWriter.mysql.test.js.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const S = require('../scripts/hostsTableCommentWriter');

describe('hostsTableCommentWriter: the two texts (no database)', () => {
  test('the first two sentences stand; the writer named is the script, with the registry; within the length MySQL allows', () => {
    const cut = S.OLD_COMMENT.indexOf(' Rows are changed in the SU db console');
    expect(cut).toBeGreaterThan(0);
    expect(S.NEW_COMMENT.startsWith(S.OLD_COMMENT.slice(0, cut))).toBe(true);
    expect(S.NEW_COMMENT).toMatch(/Rows are written by scripts\/frontDoor\.js/);
    expect(S.NEW_COMMENT).toMatch(/tenant registry in the same transaction/);
    expect(S.NEW_COMMENT).toMatch(/The app picks a change up within 60 s\.$/);
    expect(S.NEW_COMMENT).not.toMatch(/Rows are changed in the SU db console;/);
    expect(S.NEW_COMMENT.length).toBeLessThanOrEqual(2048);
    expect(S.pending({ comment: S.OLD_COMMENT })).toBe(true);
    expect(S.pending({ comment: S.NEW_COMMENT })).toBe(false);
    expect(() => S.pending({ comment: '' })).toThrow(/neither/);
  });

  test('the filed migration carries the new text, and ref/database.sql carries one of the two', () => {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'ref', 'migrations', '2026-12-28_hosts_table_comment_writer.sql'), 'utf8');
    expect(sql).toContain("ALTER TABLE `hosts` COMMENT = '" + S.NEW_COMMENT.replace(/'/g, "''") + "';");
    const T = require('../scripts/front-door/testDb');
    const m = / COMMENT='((?:[^']|'')*)'$/.exec(T.tableDdl('hosts'));
    expect(m).not.toBeNull();
    expect([S.OLD_COMMENT, S.NEW_COMMENT]).toContain(m[1].replace(/''/g, "'"));
  });
});
