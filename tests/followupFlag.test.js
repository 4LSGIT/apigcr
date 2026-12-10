// tests/followupFlag.test.js
//
// Follow-ups F4b — the parts of services/followupFlagService.js and its seams that run
// everywhere (CI has no MySQL lane; tests/followupFlag.mysql.test.js is the real engine):
// the open-task list the Flagged chip reads is the task code's own constant and matches the
// tasks.task_status enum in ref/database.sql; the note's cleaning; the flagged event is one the
// sweep knows; the reviewer setting is registered beside the owners. Synthetic data only.
'use strict';

const fs = require('fs');
const path = require('path');
const flagSvc = require('../services/followupFlagService');
const { OPEN_TASK_STATUSES } = require('../services/taskService');

describe('the open-task list (the Flagged chip)', () => {
  test('taskService.OPEN_TASK_STATUSES is the tasks.task_status enum minus the finished states', () => {
    const dump = fs.readFileSync(path.join(__dirname, '..', 'ref', 'database.sql'), 'utf8');
    const m = dump.match(/CREATE TABLE `tasks`[\s\S]*?\n {2}`task_status` enum\(([^)]*)\)/);
    const all = m[1].split(',').map((x) => x.trim().replace(/^'|'$/g, ''));
    expect(all.filter((x) => !['Completed', 'Canceled', 'Deleted'].includes(x))).toEqual([...OPEN_TASK_STATUSES]);
    expect(Object.isFrozen(OPEN_TASK_STATUSES)).toBe(true);
  });

  test('the read model takes the list from the task code, never a copied literal', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'services', 'followupListService.js'), 'utf8');
    expect(src).toMatch(/const \{ OPEN_TASK_STATUSES \} = require\('\.\/taskService'\)/);
    expect(src).not.toMatch(/'Due Today'/);
  });
});

describe('the note', () => {
  const { cleanNote } = flagSvc._test;
  test('trimmed; CRLF → LF; control characters but the line break dropped', () => {
    expect(cleanNote('  a\r\nb\rc\u0000d\u0007e\tf\u001bg\u007f  ')).toBe('a\nb\ncdefg');
  });
  test.each([[undefined], [null], [''], ['  \n\t '], [12], [{}], ['x'.repeat(flagSvc.NOTE_MAX + 1)]])('%j → 400 bad_input', (v) => {
    expect(() => cleanNote(v)).toThrow(expect.objectContaining({ status: 400, code: 'bad_input' }));
  });
  test('exactly NOTE_MAX characters pass, and the note plus its footer fits createTask\'s 1000-character desc', () => {
    expect(cleanNote('x'.repeat(flagSvc.NOTE_MAX))).toHaveLength(flagSvc.NOTE_MAX);
    // the footer: "\n\nFlagged by <name> on Follow-ups item #<10 digits>.\n<origin>/?open=tabFollowups~item-<10 digits>"
    const footer = `\n\nFlagged by ${'N'.repeat(60)} on Follow-ups item #${'9'.repeat(10)}.\nhttps://app.example.com/?open=tabFollowups~item-${'9'.repeat(10)}`;
    expect(flagSvc.NOTE_MAX + footer.length).toBeLessThanOrEqual(1000);
  });
});

describe('the seams', () => {
  test('flagged is one of the sweep\'s EVENT_ACTIONS', () => {
    expect(require('../services/followupSweepService').EVENT_ACTIONS).toContain('flagged');
  });
  test('followup_review_user is a registered user setting in the follow-ups section, sorted among the owners', () => {
    const reg = require('../lib/settingsRegistry');
    const all = reg.SETTINGS;
    const e = all.followup_review_user;
    expect(e).toMatchObject({ kind: 'firm', home: 'firm', section: 'followups', type: 'user' });
    expect(e.sort).toBeGreaterThan(all.followup_owner_default.sort);
    expect(e.sort).toBeLessThan(all.followup_digest_subject.sort);
    expect(flagSvc.REVIEW_KEYS).toEqual(['followup_review_user', 'followup_owner_default']);
  });
  test('the task\'s deep link is the digest\'s spelling of the page link (one place)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'services', 'followupFlagService.js'), 'utf8');
    expect(src).toMatch(/digest\(\)\.PAGE_PATH/);
    expect(src).toMatch(/digest\(\)\.ITEM_SUFFIX/);
    expect(src).not.toMatch(/open=tabFollowups/);
  });
  test('a caller with no user is refused before any read', async () => {
    const db = { query: jest.fn() };
    await expect(flagSvc.flag(db, 1, { note: 'x' }, { userId: null })).rejects.toMatchObject({ status: 403, code: 'no_user' });
    await expect(flagSvc.report(db, { note: 'x' }, { userId: 0 })).rejects.toMatchObject({ status: 403, code: 'no_user' });
    await expect(flagSvc.flag(db, 1, { note: 'x' }, { userId: 128 })).rejects.toMatchObject({ status: 403, code: 'no_user' });
    expect(db.query).not.toHaveBeenCalled();
  });
});
