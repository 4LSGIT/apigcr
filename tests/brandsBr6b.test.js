/**
 * Brands BR6b — the person a message is from ({{staff.*}}), in memory.
 *
 * The same contract tests/brandsBr6b.mysql.test.js proves on a real engine
 * (CI skips that one), here on a scripted database that THROWS on any
 * statement it does not know and logs every one:
 *   - lib/staffRef: the order (refs.staff_user, the appointment's provider,
 *     the case's staff, the brand's default person, the firm setting), the
 *     first ACTIVE user winning, the field values, what a write may store.
 *   - resolverService: {{staff.X}} is a pseudo-table filled from it, looked
 *     up only when the text names it, never from refs.staff.
 *   - caseService / brandService: staff_user is NULL or an ACTIVE user, a 400
 *     otherwise before any write; the value a row already holds is kept.
 * Only the event emit is stubbed; no module under test is mocked.
 */
'use strict';

jest.mock('../lib/domainEvents', () => ({ ...jest.requireActual('../lib/domainEvents'), emit: jest.fn(() => Promise.resolve()) }));

const { primeFirm, resetFirm } = require('./helpers/brandsBr2World');
const fieldDefs = require('../services/fieldDefService');
const brandService = require('../services/brandService');
const caseService = require('../services/caseService');
const staffRef = require('../lib/staffRef');
const { resolve, scanExpressionRefs } = require('../services/resolverService');

const USERS = {
  1: { user: 1, user_auth: 'authorized', user_fname: 'Stuart', user_lname: 'Sandweiss', user_real_name: 'Stuart Sandweiss', user_initials: 'SS',
       email: 'stuart@firm.test', default_email: 'office@firm.test', phone: '2485550001', default_phone: '2485550002' },
  6: { user: 6, user_auth: 'authorized - su', user_fname: 'Fred', user_lname: 'Example', user_real_name: null, user_initials: 'FE',
       email: 'fred@firm.test', default_email: null, phone: null, default_phone: '' },
  9: { user: 9, user_auth: 'deactivated', user_fname: 'Gone', user_lname: 'Person', user_real_name: 'Gone Person', user_initials: 'GP',
       email: 'gone@firm.test', default_email: null, phone: null, default_phone: null },
  0: { user: 0, user_auth: 'authorized', user_fname: 'Auto', user_lname: 'Mation', user_real_name: 'Automation', user_initials: 'AU',
       email: 'auto@firm.test', default_email: null, phone: null, default_phone: null },
};
const APPT_WITH = 'SELECT appt_with FROM appts WHERE appt_id = ? LIMIT 1';
const CASE_STAFF = 'SELECT staff_user FROM cases WHERE case_id = ? LIMIT 1';
const USER_CHECK = 'SELECT user, user_auth, user_type, ai_as_staff FROM users WHERE user = ? LIMIT 1';
const USERS_IN = /^SELECT user, user_name, user_fname, user_lname, user_real_name, user_initials, email, default_email, phone, default_phone, user_title, user_pname, user_name_style FROM users WHERE user IN \(\?\) AND user_auth LIKE 'authorized%' AND \(user_type <> 2 OR ai_as_staff = 1\)$/;
const active = (u) => /^authorized/.test(u.user_auth);

/** One world: appts {id: {appt_with, brand_id}}, cases {id: {staff_user, brand_id}}, brands {id: row}, the firm setting. */
function world({ appts = {}, cases = {}, brands = {}, firmDefault = null, users = USERS } = {}) {
  const sql = []; const writes = [];
  const caseRow = { case_id: 'C1', case_type: 'Mediation', brand_id: null, staff_user: null, custom: '{}', ...(cases.C1 || {}) };
  const query = async (text, params = []) => {
    const flat = String(text).replace(/\s+/g, ' ').trim();
    sql.push(flat);
    if (flat === APPT_WITH) return [params[0] in appts ? [{ appt_with: appts[params[0]].appt_with }] : []];
    if (flat === CASE_STAFF) return [params[0] in cases ? [{ staff_user: cases[params[0]].staff_user ?? null }] : []];
    if (flat === 'SELECT brand_id FROM appts WHERE appt_id = ? LIMIT 1') return [params[0] in appts ? [{ brand_id: appts[params[0]].brand_id ?? null }] : []];
    if (flat === 'SELECT brand_id FROM cases WHERE case_id = ? LIMIT 1') return [params[0] in cases ? [{ brand_id: cases[params[0]].brand_id ?? null }] : []];
    if (flat === 'SELECT * FROM brands WHERE id = ? LIMIT 1') return [params[0] in brands ? [{ ...brands[params[0]] }] : []];
    if (flat === 'SELECT id FROM brands WHERE id = ? LIMIT 1') return [params[0] in brands ? [{ id: params[0] }] : []];
    if (flat === 'SELECT staff_user FROM brands WHERE id = ? LIMIT 1') return [params[0] in brands ? [{ staff_user: brands[params[0]].staff_user ?? null }] : []];
    if (flat === 'SELECT `key`, `value` FROM app_settings WHERE `key` IN (?)') {
      expect(params[0]).toEqual(['firm_default_staff']);
      return [firmDefault == null ? [] : [{ key: 'firm_default_staff', value: firmDefault }]];
    }
    if (flat === USER_CHECK) return [params[0] in users ? [{ user: params[0], user_auth: users[params[0]].user_auth }] : []];
    if (USERS_IN.test(flat)) return [[...params[0]].reverse().filter((id) => users[id] && active(users[id])).map((id) => ({ ...users[id] }))];
    if (/^SELECT COLUMN_NAME FROM information_schema\.COLUMNS/.test(flat)) {
      return [['case_id', 'case_type', 'brand_id', 'staff_user', 'custom'].map((c) => ({ COLUMN_NAME: c }))];
    }
    if (flat === 'SELECT * FROM cases WHERE case_id = ?') return [[{ ...caseRow }]];
    if (flat === 'SELECT case_id FROM cases WHERE case_id = ? LIMIT 1') return [[{ case_id: 'C1' }]];
    if (/^(UPDATE|INSERT INTO) (cases|brands) /.test(flat)) { writes.push([flat, params]); return [{ affectedRows: 1, insertId: 44 }]; }
    if (/FROM field_defs/.test(flat) || /entity_folders/.test(flat)) return [[]];
    throw new Error(`brandsBr6b world: unexpected statement: ${flat}`);
  };
  return { query, sql, writes, count: (s) => sql.filter((x) => (s instanceof RegExp ? s.test(x) : x === s)).length };
}
const refusal = async (p) => { try { await p; return 'no error'; } catch (e) { return e.status; } };
const who = async (db, refs, text = '{{staff.id|default:NOBODY}}') => (await resolve({ db, text, refs })).text;
const BRAND = { id: 3, slug: 'vmc', name: 'Mediation Brand', active: 1, staff_user: 6 };

beforeEach(async () => {
  fieldDefs.bump();
  brandService.invalidate();
  await primeFirm();
});
afterAll(() => resetFirm());

describe('{{staff.*}} in the resolver', () => {
  test('the fields: default senders first, else the user\'s own; the full name built when none is stored', async () => {
    const all = '{{staff.id}}|{{staff.fname}}|{{staff.lname}}|{{staff.name}}|{{staff.initials}}|{{staff.email}}|{{staff.phone|default:NOPHONE}}';
    expect(await who(world(), { staff_user: 1 }, all)).toBe('1|Stuart|Sandweiss|Stuart Sandweiss|SS|office@firm.test|2485550002');
    expect(await who(world(), { staff_user: '6' }, all)).toBe('6|Fred|Example|Fred Example|FE|fred@firm.test|NOPHONE');
    expect(staffRef.FIELDS).toEqual(['id', 'fname', 'lname', 'name', 'initials', 'email', 'phone', 'title', 'pname', 'goes_by', 'formal_name']);
    expect(Object.keys(staffRef.valuesOf(USERS[1]))).toEqual([...staffRef.FIELDS]);
    expect(staffRef.valuesOf({ ...USERS[1], default_email: '', default_phone: null })).toMatchObject({ email: 'stuart@firm.test', phone: '2485550001' });
  });

  test('goes_by follows the person\'s style, formal_name never does, and neither is ever blank (lib/staffName)', async () => {
    const all = '{{staff.goes_by}}|{{staff.formal_name}}|{{staff.pname}}|{{staff.title|default:NOTITLE}}';
    const w = (over) => world({ users: { ...USERS, 1: { ...USERS[1], ...over } } });
    expect(await who(w({}), { staff_user: 1 }, all)).toBe('Stuart|Stuart Sandweiss|Stuart|NOTITLE');
    expect(await who(w({ user_title: 'Mr.' }), { staff_user: 1 }, all)).toBe('Stuart|Mr. Sandweiss|Stuart|Mr.');
    expect(await who(w({ user_title: 'Mr.', user_name_style: 'formal' }), { staff_user: 1 }, all)).toBe('Mr. Sandweiss|Mr. Sandweiss|Stuart|Mr.');
    expect(await who(w({ user_pname: '', user_name_style: 'preferred' }), { staff_user: 1 }, all)).toBe('Stuart|Stuart Sandweiss|Stuart|NOTITLE');
  });

  test('modifiers and escaping apply as to any value; an unknown field is unresolved', async () => {
    expect(await who(world(), { staff_user: 1 }, '{{staff.phone|phone}} {{staff.fname|upper}}')).toBe('(248) 555-0002 STUART');
    const r = await resolve({ db: world(), text: '{{staff.password}} {{staff.user_auth}}', refs: { staff_user: 1 } });
    expect(r.text).toBe('{{staff.password}} {{staff.user_auth}}');
    expect(r.unresolved).toEqual(['{{staff.password}}', '{{staff.user_auth}}']);
    expect(await who(world(), { staff_user: 1 }, '{{staff.constructor|default:NONE}} {{staff.constructor.name|default:NONE}} {{staff.__proto__|default:NONE}}')).toBe('NONE NONE NONE');
  });

  test('the order, each step taking over from the one below it', async () => {
    const w = (over = {}) => world({
      appts: { 70: { appt_with: 1, brand_id: 3 } }, cases: { C1: { staff_user: 6, brand_id: 3 }, C2: { staff_user: null, brand_id: 3 }, C3: {} },
      brands: { 3: BRAND }, firmDefault: '1', ...over });
    expect(await who(w(), {})).toBe('1');                                                     // the firm's
    expect(await who(w({ firmDefault: null }), {})).toBe('NOBODY');
    expect(await who(w(), { cases: { case_id: 'C3' } })).toBe('1');                           // an unbranded case with nobody: the firm's
    expect(await who(w(), { cases: { case_id: 'C2' } })).toBe('6');                           // the case's brand's person
    expect(await who(w({ firmDefault: '9' }), { brand_id: 3 })).toBe('6');
    expect(await who(w({ cases: { C1: { staff_user: 1, brand_id: 3 } } }), { cases: { case_id: 'C1' } })).toBe('1');   // the case's own
    expect(await who(w({ firmDefault: null }), { cases: { case_id: 'C1' }, appts: { appt_id: 70 } })).toBe('1');       // the provider
    expect(await who(w(), { cases: { case_id: 'C1' }, appts: { appt_id: 70 }, staff_user: 6 })).toBe('6');             // the caller's
    expect(await who(w({ firmDefault: null }), { cases: { case_id: 'C1' }, appts: { appt_id: 70 }, staff_user: null })).toBe('1');
  });

  test('a deactivated user, an unknown one and user 0 are passed over; the first ACTIVE one wins, whatever order the rows come back in', async () => {
    const w = (over = {}) => world({
      appts: { 71: { appt_with: 9, brand_id: null } }, cases: { C1: { staff_user: 55 } }, brands: { 3: BRAND }, firmDefault: '1', ...over });
    expect(await who(w(), { appts: { appt_id: 71 }, cases: { case_id: 'C1' } })).toBe('1');
    expect(await who(w(), { appts: { appt_id: 71 }, cases: { case_id: 'C1' }, brand_id: 3 })).toBe('6');   // brand before firm (rows come back reversed)
    expect(await who(w({ firmDefault: '9' }), { appts: { appt_id: 71 } })).toBe('NOBODY');
    expect(await who(w({ firmDefault: '0' }), {})).toBe('NOBODY');
    expect(await who(w({ firmDefault: 'Stuart' }), {})).toBe('NOBODY');
    expect(await who(w({ firmDefault: '1,6' }), {})).toBe('NOBODY');
    expect(await who(w({ firmDefault: ' 6 ' }), {})).toBe('6');                                          // a stored value with spaces                                        // one person, not a list
    expect(await who(w(), { staff_user: 9 })).toBe('1');
  });

  test('only an anchor on the id, holding a scalar, is looked up', async () => {
    const db = world({ appts: { 70: { appt_with: 1 } }, cases: { C1: { staff_user: 6 } } });
    for (const refs of [{ appts: { appt_case_id: 70 } }, { appts: { appt_case_id: 'C1', appt_id: 70 } }, { cases: { case_number: 'C1' } }, { appts: { appt_id: { appt_with: 1 } } },
      { appts: { appt_id: [70] } }, { cases: { case_id: ['C1'] } }, { appts: { appt_id: '' } }, { appts: [70] }]) {
      expect([refs, await who(db, refs)]).toEqual([refs, 'NOBODY']);
    }
    expect([db.count(APPT_WITH), db.count(CASE_STAFF)]).toEqual([0, 0]);
    expect(await who(db, { appts: { appt_id: '70' } })).toBe('1');
  });

  test('an unknown appointment or case names nobody; refs.staff is never read', async () => {
    expect(await who(world(), { appts: { appt_id: 999 }, cases: { case_id: 'NOPE' } })).toBe('NOBODY');
    expect(await who(world(), { staff: { id: 1, fname: 'Mallory' } }, '{{staff.fname|default:NOBODY}}')).toBe('NOBODY');
  });

  test('beside a refs.firm snapshot there is no brand, so its person is skipped — the rest of the order stands', async () => {
    const db = world({ brands: { 3: BRAND }, cases: { C1: { staff_user: 1 } } });
    expect(await who(db, { brand_id: 3, firm: { name: 'Snap' } })).toBe('NOBODY');
    expect(await who(db, { brand_id: 3, firm: { name: 'Snap' }, cases: { case_id: 'C1' } })).toBe('1');
    expect(db.count('SELECT * FROM brands WHERE id = ? LIMIT 1')).toBe(0);
  });

  test('a text without {{staff.*}} asks nothing; one with it asks once per source, however many fields it names', async () => {
    const quiet = world({ appts: { 70: { appt_with: 1 } } });
    await resolve({ db: quiet, text: 'No person here, {{trigger_data.x|default:ok}}', refs: { appts: { appt_id: 70 }, trigger_data: {} } });
    expect(quiet.sql).toEqual([]);
    const db = world({ appts: { 70: { appt_with: 1 } }, cases: { C1: { staff_user: 6 } } });
    await resolve({ db, text: '{{staff.fname}} {{staff.lname}} {{staff.email|default:{{staff.phone}}}}', refs: { appts: { appt_id: 70 }, cases: { case_id: 'C1' } } });
    expect([db.count(APPT_WITH), db.count(CASE_STAFF), db.count(USERS_IN), db.count(/app_settings/)]).toEqual([1, 1, 1, 1]);
  });

  test('a {{staff.*}} inside a default is found; e-sign and portal callers see `staff` as a table they do not know', async () => {
    expect(await who(world(), { staff_user: 6 }, '{{trigger_data.signer|default:{{staff.fname}}}}')).toBe('Fred');
    expect(scanExpressionRefs('{{staff.fname}}').refs).toEqual([{ table: 'staff', column: 'fname' }]);
  });
});

describe('what a write may store (lib/staffRef)', () => {
  test('assignable: nothing → null with no lookup; an active user → its id as a NUMBER', async () => {
    const db = world();
    expect([await staffRef.assignable(db, undefined), await staffRef.assignable(db, null), await staffRef.assignable(db, '')]).toEqual([null, null, null]);
    expect(db.sql).toEqual([]);
    expect([await staffRef.assignable(db, 6), await staffRef.assignable(db, '1')]).toEqual([6, 1]);
  });

  test('assignable refuses a malformed id (no lookup), an unknown user, a deactivated one and user 0', async () => {
    const db = world();
    for (const v of ['Fred', '6 OR 1=1', -1, 1.5, 128, '1000', 0, '0', true, [6], { id: 6 }, ' 6']) {
      expect([v, await refusal(staffRef.assignable(db, v))]).toEqual([v, 400]);
    }
    expect(db.sql).toEqual([]);
    expect([await refusal(staffRef.assignable(db, 55)), await refusal(staffRef.assignable(db, 9))]).toEqual([400, 400]);
    await expect(staffRef.assignable(db, 9, 'Default person')).rejects.toThrow('That user is not active');
    expect(await staffRef.assignable(world({ users: { 6: { ...USERS[6], user_auth: 'Authorized' } } }), 6)).toBe(6);   // as the column's collation reads it
    await expect(staffRef.assignable(db, 'x', 'Default person')).rejects.toThrow('Default person must be a user id or null.');
  });

  test('assignableKeeping keeps the held value without asking — that one only', async () => {
    const db = world();
    expect([await staffRef.assignableKeeping(db, 9, 9), await staffRef.assignableKeeping(db, '9', 9)]).toEqual([9, 9]);
    expect(db.sql).toEqual([]);
    expect(await refusal(staffRef.assignableKeeping(db, 9, 6))).toBe(400);
    expect(await refusal(staffRef.assignableKeeping(db, 9, null))).toBe(400);
    expect(await staffRef.assignableKeeping(db, null, 9)).toBeNull();
  });
});

describe('caseService: staff_user', () => {
  test('update writes an active user as a NUMBER after one check; null and "" clear it', async () => {
    for (const v of [6, '6']) {
      const db = world();
      const r = await caseService.updateCase(db, 'C1', { staff_user: v });
      expect(db.writes).toEqual([['UPDATE cases SET `staff_user` = ? WHERE case_id = ?', [6, 'C1']]]);
      expect(db.count(USER_CHECK)).toBe(1);
      expect(r.updated_fields).toEqual(['staff_user']);
    }
    for (const v of [null, '']) {
      const db = world({ cases: { C1: { staff_user: 6 } } });
      await caseService.updateCase(db, 'C1', { staff_user: v });
      expect(db.writes).toEqual([['UPDATE cases SET `staff_user` = ? WHERE case_id = ?', [null, 'C1']]]);
    }
  });

  test('update refuses anyone else and writes nothing; the deactivated user the case holds is kept', async () => {
    for (const v of ['Fred', 0, 9, 55, 128]) {
      const db = world();
      expect([v, await refusal(caseService.updateCase(db, 'C1', { staff_user: v, case_type: 'Other' }))]).toEqual([v, 400]);
      expect(db.writes).toEqual([]);
    }
    const db = world({ cases: { C1: { staff_user: 9 } } });
    await caseService.updateCase(db, 'C1', { staff_user: '9', case_type: 'Other' });
    expect(db.count(USER_CHECK)).toBe(0);
    expect(db.writes).toHaveLength(1);
  });

  test('the key is found in any letter case, and two spellings in one write are refused — on update and on create', async () => {
    const db = world();
    await caseService.updateCase(db, 'C1', { STAFF_USER: '6' });
    expect(db.writes[0][1]).toEqual([6, 'C1']);
    const two = world();
    expect(await refusal(caseService.updateCase(two, 'C1', { staff_user: 6, Staff_User: 9 }))).toBe(400);
    expect(await refusal(caseService.createCase(two, { case_type: 'Mediation', staff_user: 6, STAFF_USER: 9 }))).toBe(400);
    expect(two.writes).toEqual([]);
  });

  test('create stores an active user and refuses anyone else before the insert', async () => {
    const db = world();
    await caseService.createCase(db, { case_type: 'Mediation', Staff_User: '6' });
    const ins = db.writes.find(([s]) => /^INSERT INTO cases /.test(s));
    expect(ins[0]).toMatch(/`Staff_User`/);
    expect(ins[1]).toContain(6);
    for (const v of ['Fred', 0, 9, 55]) {
      const bad = world();
      expect([v, await refusal(caseService.createCase(bad, { case_type: 'Mediation', staff_user: v }))]).toEqual([v, 400]);
      expect(bad.writes).toEqual([]);
    }
  });
});

describe('brandService: staff_user', () => {
  test('it is a settable field, bound as a NUMBER or NULL, on create and on update', async () => {
    expect(brandService.FIELDS).toContain('staff_user');
    const db = world({ brands: { 3: { ...BRAND, staff_user: null }, 44: { id: 44 } } });
    await brandService.create(db, { slug: 'two', name: 'Two', staff_user: '6' }, 1);
    const cols = db.writes[0][0].match(/\(([^)]+)\)/)[1].split(', ');
    expect(db.writes[0][1][cols.indexOf('staff_user')]).toBe(6);
    await brandService.update(db, 3, { staff_user: 1 }, 1);
    await brandService.update(db, 3, { staff_user: '' }, 1);
    expect(db.writes.slice(1)).toEqual([
      ['UPDATE brands SET staff_user = ?, updated_by = ? WHERE id = ?', [1, 1, 3]],
      ['UPDATE brands SET staff_user = ?, updated_by = ? WHERE id = ?', [null, 1, 3]],
    ]);
  });

  test('anyone but an active user is a 400 and nothing is written; the deactivated person a brand holds is kept', async () => {
    for (const v of ['Fred', 0, -1, 128, 9, 55]) {
      const db = world({ brands: { 3: { ...BRAND, staff_user: 6 } } });
      expect([v, await refusal(brandService.update(db, 3, { staff_user: v, name: 'X' }, 1))]).toEqual([v, 400]);
      expect([v, await refusal(brandService.create(db, { slug: 'bad', name: 'Bad', staff_user: v }, 1))]).toEqual([v, 400]);
      expect(db.writes).toEqual([]);
    }
    const db = world({ brands: { 3: { ...BRAND, staff_user: 9 } } });
    await brandService.update(db, 3, { staff_user: '9', name: 'Renamed' }, 1);
    expect(db.count(USER_CHECK)).toBe(0);
    expect(db.writes).toHaveLength(1);
  });

  test('a patch that does not name it asks nothing about users', async () => {
    const db = world({ brands: { 3: BRAND } });
    await brandService.update(db, 3, { name: 'Renamed' }, 1);
    expect(db.sql.filter((s) => /users|staff_user FROM brands/.test(s))).toEqual([]);
  });
});
