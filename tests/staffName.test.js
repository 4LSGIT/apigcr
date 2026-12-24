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

// users.user_real_name may hold a different name on purpose (a person who works
// under another one): it is {{staff.name}}'s, and no name here ever reads it.
test('nothing reads user_real_name: first + last as edited, then the display name', () => {
  const works = { user_fname: 'Charlie', user_lname: 'Green', user_name: 'Charlie Green', user_real_name: 'Charlie Grunberger' };
  expect(formalName(works)).toBe('Charlie Green');
  expect(formalName({ ...works, user_title: 'Mr.' })).toBe('Mr. Green');
  expect(formalName({ ...works, user_lname: null })).toBe('Charlie');
  expect(formalName({ ...works, user_fname: ' ', user_lname: '' })).toBe('Charlie Green');   // the display name
  expect(formalName({ user_name: 'CG', user_real_name: 'Charlie Grunberger' })).toBe('CG');
  for (const f of [goesBy, formalName, preferredName]) expect(f({ user_real_name: 'Charlie Grunberger' })).toBeNull();
  for (const style of ['first', 'preferred', 'formal', 'full']) {
    expect(goesBy({ ...works, user_name_style: style })).not.toMatch(/Grunberger/);
  }
  expect(fs.readFileSync(path.join(__dirname, '..', 'lib', 'staffName.js'), 'utf8')).not.toMatch(/\bu\.user_real_name/);   // no code reads it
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
// stay on the first name, so each users SELECT that carries the name columns
// carries ALL SIX that goesBy reads. (What the queries return to the greeting is
// tests/staffGreetings.test.js and tests/featureRequestEmails.test.js.)
describe('every users SELECT behind a goesBy reads all six columns', () => {
  const SIX = ['user_fname', 'user_lname', 'user_name', 'user_title', 'user_pname', 'user_name_style'];
  const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
  /** The select lists (SELECT … FROM) of `src` that name the style column, NAME_COLS spelled out. */
  const lists = (src) => src.split(/\bSELECT\b/).slice(1).map((c) => c.split(/\bFROM\b/)[0].replace('${NAME_COLS}', NAME_COLS))
    .filter((c) => /\buser_name_style\b/.test(c));

  test.each([
    ['lib/internal_functions/tasks.js', 2], ['services/followupDigestService.js', 1], ['services/eventService.js', 1],
    ['lib/staffRef.js', 1], ['services/issueReportService.js', 1], ['routes/api.featureRequests.js', 1],
    ['routes/admin.users.js', 1],
  ])('%s', (file, n) => {
    const found = lists(read(file));
    expect(found).toHaveLength(n);
    for (const list of found) {
      const missing = SIX.filter((c) => !new RegExp(`\\b${c}\\b`).test(list));
      expect([file, missing]).toEqual([file, []]);
    }
  });

  test('NAME_COLS is the three added columns; lookup_user builds its list from RETURNED_COLUMNS + NAME_COLS', () => {
    expect(NAME_COLS).toBe('user_title, user_pname, user_name_style');
    const src = read('lib/internal_functions/users.js');
    expect(src).toContain("`SELECT ${RETURNED_COLUMNS.map(c => `\\`${c}\\``).join(', ')}, ${NAME_COLS} FROM users`");
    const cols = require('../lib/internal_functions/users').__USER_RETURNED_COLUMNS;
    expect(cols).toEqual(expect.arrayContaining(['user_fname', 'user_lname', 'user_name']));
  });

  test('every file that calls goesBy is listed above, or reads the whole row', () => {
    const root = path.join(__dirname, '..');
    const walk = (dir) => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) =>
      (e.isDirectory() ? walk(path.join(dir, e.name)) : (e.name.endsWith('.js') ? [path.join(dir, e.name)] : [])));
    const callers = ['lib', 'routes', 'services'].flatMap(walk)
      .filter((f) => f !== path.join('lib', 'staffName.js') && /\b(?:goesBy|formalName|preferredName|workingName)\(/.test(read(f))).sort();
    expect(callers).toEqual([
      'lib/internal_functions/tasks.js', 'lib/internal_functions/users.js', 'lib/staffRef.js',
      'routes/api.featureRequests.js', 'routes/api.firmData.js', 'routes/api.users.js', 'routes/auth.profile.js',   // SELECT *, SELECT *, and PROFILE_COLUMNS
      // workingName (first, last, display name only): tests/providerWorkingName.test.js
      'routes/api.bookingViews.js', 'routes/booking.js', 'routes/manage.js', 'services/apptService.js',
      'services/eventService.js', 'services/followupDigestService.js', 'services/issueReportService.js', 'services/taskService.js',   // taskService: run_task_digest's row
    ].sort());
    for (const f of ['routes/api.firmData.js', 'routes/api.users.js']) {
      expect(read(f)).toMatch(/SELECT \* FROM users WHERE user = \?/);
    }
    expect(require('../routes/auth.profile').PROFILE_COLUMNS).toEqual(expect.arrayContaining(SIX));
  });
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

// The welcome toast, lifted out of index.html and run: SweetAlert renders
// `title` as HTML and `titleText` as text.
test('the welcome toast shows the name as text (titleText), never as HTML', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public/index.html'), 'utf8');
  expect(src.split('`Welcome ${').length - 1).toBe(1);
  const at = src.indexOf('`Welcome ${');
  const call = src.slice(src.lastIndexOf('Toast.fire({', at), src.indexOf('});', at) + 3);
  const fired = [];
  const fire = (user) => { new Function('Toast', 'user', call)({ fire: (o) => fired.push(o) }, user); return fired.pop(); };
  const o = fire({ goes_by: '<img src=x>', user_name: 'Fred Ross' });
  expect(o.titleText).toBe('Welcome <img src=x>!');
  expect(Object.keys(o).filter((k) => ['title', 'html', 'text'].includes(k))).toEqual([]);
  expect(fire({ user_name: 'Fred Ross' }).titleText).toBe('Welcome Fred Ross!');
});
