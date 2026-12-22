/**
 * lib/staffName.js — what to call a member of staff, and every greeting that
 * uses it. The SQL runs on MySQL in tests/staffName.mysql.test.js.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { goesBy, formalName, preferredName, nameFieldsFromBody, NAME_COLS } = require('../lib/staffName');

const SS = { user_fname: 'Stuart', user_lname: 'Sandweiss', user_real_name: 'Stuart Sandweiss', user_name: 'Stuart Sandweiss' };
const BLANKS = [undefined, null, '', '   ', '\n'];

describe('goesBy', () => {
  test('no style, or a row read without the columns → first name, title or not', () => {
    expect(goesBy(SS)).toBe('Stuart');
    for (const s of [...BLANKS, 'first', 'nonsense']) expect(goesBy({ ...SS, user_title: 'Mr.', user_pname: 'Stu', user_name_style: s })).toBe('Stuart');
  });
  test('formal → title + last name; preferred → the preferred name', () => {
    expect(goesBy({ ...SS, user_title: 'Mr.', user_name_style: 'formal' })).toBe('Mr. Sandweiss');
    expect(goesBy({ ...SS, user_pname: ' Stu ', user_name_style: 'preferred' })).toBe('Stu');
  });
  test('full → first + last as edited, whatever user_real_name says; one missing → the other', () => {
    const f = { ...SS, user_real_name: 'Old Name', user_title: 'Mr.', user_name_style: 'full' };
    expect(goesBy(f)).toBe('Stuart Sandweiss');
    expect(goesBy({ ...f, user_lname: '' })).toBe('Stuart');
    expect(goesBy({ ...f, user_fname: ' ' })).toBe('Sandweiss');
    expect(nameFieldsFromBody({ user_name_style: 'full' })).toEqual({ values: { user_name_style: 'full' } });
  });
  test('the chosen name is not set → first name, never blank', () => {
    for (const b of BLANKS) {
      expect(goesBy({ ...SS, user_title: b, user_name_style: 'formal' })).toBe('Stuart');
      expect(goesBy({ ...SS, user_title: 'Mr.', user_lname: b, user_name_style: 'formal' })).toBe('Stuart');
      expect(goesBy({ ...SS, user_pname: b, user_name_style: 'preferred' })).toBe('Stuart');
      expect(goesBy({ ...SS, user_fname: b, user_pname: b, user_name_style: 'preferred' })).toBe('Stuart Sandweiss');
    }
  });
  test('no name at all, or no row → null', () => {
    for (const f of [goesBy, formalName, preferredName]) { expect(f({})).toBeNull(); expect(f(null)).toBeNull(); }
  });
});

test('formalName ignores the style; no title → the full name', () => {
  for (const s of ['first', 'preferred', 'formal', null]) {
    expect(formalName({ ...SS, user_title: 'Mr.', user_pname: 'Stu', user_name_style: s })).toBe('Mr. Sandweiss');
    expect(formalName({ ...SS, user_name_style: s })).toBe('Stuart Sandweiss');
  }
  expect(formalName({ user_fname: 'Ann', user_lname: 'Lee' })).toBe('Ann Lee');
});

test('nameFieldsFromBody: only the keys present; first → NULL; bad values refused', () => {
  expect(nameFieldsFromBody({ user_fname: 'x' })).toEqual({ values: {} });
  expect(nameFieldsFromBody({ user_title: ' Mr.\n', user_pname: ' ', user_name_style: 'FORMAL' }))
    .toEqual({ values: { user_title: 'Mr.', user_pname: null, user_name_style: 'formal' } });
  for (const v of ['first', '', null]) expect(nameFieldsFromBody({ user_name_style: v })).toEqual({ values: { user_name_style: null } });
  for (const b of [{ user_title: 'x'.repeat(21) }, { user_pname: 'x'.repeat(51) }, { user_pname: 5 }, { user_name_style: 1 }, { user_name_style: 'nick' }]) {
    expect(nameFieldsFromBody(b).error).toBeTruthy();
  }
});

test('the daily task summary greets by goesBy, escaped', () => {
  const { buildDigestEmail } = require('../services/taskService');
  expect(buildDigestEmail({ ...SS, user_title: 'Mr.', user_name_style: 'formal' }, [], [], [], 'Tuesday')).toContain('Good morning, Mr. Sandweiss!');
  expect(buildDigestEmail(SS, [], [], [], 'Tuesday')).toContain('Good morning, Stuart!');
  expect(buildDigestEmail({ ...SS, user_pname: '<b>', user_name_style: 'preferred' }, [], [], [], 'Tuesday')).toContain('Good morning, &lt;b&gt;!');
});

// A greeting that calls goesBy on a row read without the columns would quietly
// stay on the first name, so each file must select them too.
test.each([
  ['lib/internal_functions/tasks.js', 2], ['services/followupDigestService.js', 1], ['services/eventService.js', 1],
  ['lib/internal_functions/users.js', 1], ['lib/staffRef.js', 1],
])('%s selects NAME_COLS in its users query', (file, n) => {
  const src = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  expect(src.split('${NAME_COLS}').length - 1).toBe(n);
  expect(NAME_COLS).toBe('user_title, user_pname, user_name_style');
});

// The shell's greeting is text a person typed, shown to a superuser in View as.
test('no page writes #myNameIs as HTML, except to empty it', () => {
  for (const f of ['public/index.html', 'public/settings.html']) {
    const src = fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
    const writes = src.match(/(?:E\("myNameIs"\)|\bmn)\.innerHTML = [^;]+/g) || [];
    expect(writes.filter((w) => !/= ""$/.test(w))).toEqual([]);
    expect(src).toMatch(/(?:E\("myNameIs"\)|\bmn)\.textContent = \w+\.goes_by \|\| /);
  }
});
