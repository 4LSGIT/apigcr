// tests/caseyCardNames.test.js — Casey v2 S8: a card step names the records
// its ids point at (lib/caseyCardNames.js), computed on the owner's read
// (services/casey/cards.js presentFor). The library runs for REAL over a db
// answered by statement identity; nothing under test is mocked.
'use strict';

const N = require('../lib/caseyCardNames');
const cards = require('../services/casey/cards');
const { answerOptout } = require('./helpers/optoutFake');

const WORLD = {
  cases: [{ case_id: 'MKKHP4AX', case_caption: 'In re Jeffrey I. Rosenberg', case_number_full: '26-52012-prh' }, { case_id: 's7Neioty', case_caption: null, case_number_full: null }],
  contacts: [{ contact_id: 4351, contact_name: 'Heath D. Schmidt', contact_kind: 'person' }, { contact_id: 90, contact_name: 'Acme Lending', contact_kind: 'org' }],
  users: [{ user: 6, user_name: 'Fred Ross' }, { user: 1, user_name: 'Stuart Sandweiss' }],
  mailboxes: [{ id: 3, address: 'it@example.test', display_name: 'IT' }, { id: 4, address: 'bare@example.test', display_name: null }],
  lines: [{ id: 2, phone_number: '2489654574', display_name: 'Shoshana' }],
};
function fakeDb(w = WORLD) {
  const calls = [];
  const ids = (p) => p.map((x) => String(x));
  return {
    calls,
    async query(sql, p) {
      calls.push({ sql, p });
      if (/FROM cases WHERE case_id IN/.test(sql)) return [w.cases.filter((r) => ids(p).includes(r.case_id))];
      if (/FROM contacts WHERE contact_id IN/.test(sql)) return [w.contacts.filter((r) => ids(p).includes(String(r.contact_id)))];
      if (/FROM users WHERE user IN/.test(sql)) return [w.users.filter((r) => ids(p).includes(String(r.user)))];
      if (/FROM mailboxes WHERE id IN/.test(sql)) return [w.mailboxes.filter((r) => ids(p).includes(String(r.id)))];
      if (/FROM phone_lines WHERE id IN/.test(sql)) return [w.lines.filter((r) => ids(p).includes(String(r.id)))];
      const o = answerOptout(sql, p, { contacts: [], phones: [], emails: [], states: [], topics: [] });   // presentFor's opt-out hint, answered empty
      if (o) return o;
      throw new Error(`unscripted ${sql}`);
    },
  };
}
const step = (o) => ({ step_no: 1, method: 'POST', path: '/api/tasks', body: null, path_sent: null, body_sent: null, status: 'pending', ...o });

describe('idRefsOf — the ids a step names, read from the stored request', () => {
  test('body keys by name, in KEYS order; the path\'s :id after a known collection first; deduped per kind+id', () => {
    const s = step({ path: '/api/cases/MKKHP4AX/notes', body: JSON.stringify({ contact_id: 4351, case_id: 'MKKHP4AX', appt_with: 6, mailbox_id: '3', line_id: 2, note: 'x' }) });
    expect(N.idRefsOf(s)).toEqual([
      { kind: 'case', id: 'MKKHP4AX', from: 'path' },
      { kind: 'contact', id: 4351, from: 'contact_id' },
      { kind: 'user', id: 6, from: 'appt_with' },
      { kind: 'mailbox', id: 3, from: 'mailbox_id' },
      { kind: 'line', id: 2, from: 'line_id' },
    ]);
  });
  test('shape first: a case id is the opaque 1–20 char key, the rest positive integers; a $N reference, a boolean, a negative, a non-id string earn nothing', () => {
    expect(N.idRefsOf(step({ body: { case_id: 'a/b', contact_id: '$1.contact_id', user_id: -1, mailbox_id: true, line_id: 'two', appt_case_id: 'x'.repeat(21) } }))).toEqual([]);
    expect(N.idRefsOf(step({ body: { contact_id: ' 42 ', case_id: 'ab_c-1' } }))).toEqual([{ kind: 'case', id: 'ab_c-1', from: 'case_id' }, { kind: 'contact', id: 42, from: 'contact_id' }]);
    expect(N.normId('case', 12)).toBeNull();            // a number is not a case id here (cases.case_id is varchar(20), never numeric)
    expect(N.normId('contact', '0')).toBeNull();
    expect(N.normId('contact', 7.5)).toBeNull();
  });
  test('the path: only the segment right after /api/<collection>; a query string and a $N segment are ignored; path_sent wins over path', () => {
    expect(N.idRefsOf(step({ path: '/api/contacts/4351?x=1' }))).toEqual([{ kind: 'contact', id: 4351, from: 'path' }]);
    expect(N.idRefsOf(step({ path: '/api/phone-lines/2/sms' }))).toEqual([{ kind: 'line', id: 2, from: 'path' }]);
    expect(N.idRefsOf(step({ path: '/api/cases/$1.case_id/contacts/9' }))).toEqual([]);   // the contact there is not the route's :id
    expect(N.idRefsOf(step({ path: '/api/tasks/4351' }))).toEqual([]);                    // tasks are not resolved
    expect(N.idRefsOf(step({ path: '/api/contacts/$1.cid', path_sent: '/api/contacts/90' }))).toEqual([{ kind: 'contact', id: 90, from: 'path' }]);
    expect(N.idRefsOf(step({ path: '/API/Users/6' }))).toEqual([{ kind: 'user', id: 6, from: 'path' }]);
  });
  test('route-conditional keys: on /api/tasks `to` is the assignee (a user id; `from` is the caller — the route ignores a JWT body\'s from); on a send `to` is a recipient and not resolved', () => {
    expect(N.idRefsOf(step({ path: '/api/tasks', body: { to: 6, from: 1, title: 't' } }))).toEqual([{ kind: 'user', id: 6, from: 'to' }]);
    expect(N.idRefsOf(step({ path: '/api/phone-lines/2/sms', body: { to: '3135550001', message: 'hi' } }))).toEqual([{ kind: 'line', id: 2, from: 'path' }]);
    expect(N.idRefsOf(step({ path: '/api/mail/send', body: { to: ['6'], mailbox_id: 3 } }))).toEqual([{ kind: 'mailbox', id: 3, from: 'mailbox_id' }]);
  });
  test('polymorphic pairs (review r1 — how a note, a task, a document, a form is filed to a client): link_type/link_id, about_type/about_id, task_link_type/task_link_id; case or contact resolve, email / phone / junk stay', () => {
    expect(N.idRefsOf(step({ path: '/api/log', body: { type: 'note', link_type: 'case', link_id: 'MKKHP4AX', about_type: 'contact', about_id: 4351, message: 'called' } }))).toEqual([{ kind: 'case', id: 'MKKHP4AX', from: 'link_id' }, { kind: 'contact', id: 4351, from: 'about_id' }]);
    expect(N.idRefsOf(step({ path: '/api/tasks/5', method: 'PATCH', body: { task_link_type: 'Contact ', task_link_id: '90' } }))).toEqual([{ kind: 'contact', id: 90, from: 'task_link_id' }]);
    expect(N.idRefsOf(step({ path: '/api/log', body: { link_type: 'email', link_id: 77, about_type: 'phone', about_id: 3 } }))).toEqual([]);
    expect(N.idRefsOf(step({ path: '/api/log', body: { link_type: 'case', link_id: 77 } }))).toEqual([]);          // a numeric case id is no case id
    expect(N.idRefsOf(step({ path: '/api/log', body: { link_type: 'contact', link_id: 'MKKHP4AX' } }))).toEqual([]);
    expect(N.idRefsOf(step({ path: '/api/log', body: { link_type: 7, link_id: 4351 } }))).toEqual([]);              // the type must be a string
    expect(N.idRefsOf(step({ path: '/api/log', body: { link_id: 4351 } }))).toEqual([]);                            // no type, no kind
    expect(N.idRefsOf(step({ path: '/api/log', body: { contact_id: 4351, link_type: 'contact', link_id: 4351 } }))).toEqual([{ kind: 'contact', id: 4351, from: 'contact_id' }]);   // deduped
  });
  test('bodies that are not an object: none, a cut text, an array', () => {
    for (const body of [null, '{cut…', '[1]', 'null']) expect([body, N.idRefsOf(step({ body }))]).toEqual([body, []]);
  });
});

describe('withNames — the owner\'s card with `names` on every step naming an id', () => {
  test('one query per kind over the whole card; a found row gives its display name, a missing one null; a step naming nothing gets no `names` key; other steps keep their fields', async () => {
    const db = fakeDb();
    const card = { id: 9, status: 'proposed', steps: [
      step({ path: '/api/cases/MKKHP4AX/notes', body: JSON.stringify({ contact_id: 4351, note: 'x' }) }),
      step({ step_no: 2, path: '/api/tasks', body: JSON.stringify({ to: 6, title: 'Call' }), optout: { message: 'keep me' } }),
      step({ step_no: 3, path: '/api/mail/send', body: JSON.stringify({ mailbox_id: 4, to: ['a@x.test'] }) }),
      step({ step_no: 4, path: '/api/phone-lines/2/sms', body: JSON.stringify({ to: '3135550001', message: 'hi' }) }),
      step({ step_no: 5, path: '/api/contacts/90', method: 'PATCH', body: JSON.stringify({ case_id: 'NOPE1234', appt_with: 99 }) }),
      step({ step_no: 6, path: '/api/tasks', body: JSON.stringify({ title: 'no ids here' }) }),
    ] };
    const out = await N.withNames(db, card);
    expect(out.steps[0].names).toEqual([
      { kind: 'case', label: 'Case', id: 'MKKHP4AX', name: 'In re Jeffrey I. Rosenberg · 26-52012-prh', from: 'path' },
      { kind: 'contact', label: 'Contact', id: 4351, name: 'Heath D. Schmidt', from: 'contact_id' },
    ]);
    expect(out.steps[1].names).toEqual([{ kind: 'user', label: 'User', id: 6, name: 'Fred Ross', from: 'to' }]);
    expect(out.steps[1].optout).toEqual({ message: 'keep me' });   // what was on the step stays
    expect(out.steps[2].names).toEqual([{ kind: 'mailbox', label: 'Mailbox', id: 4, name: 'bare@example.test', from: 'mailbox_id' }]);
    expect(out.steps[3].names).toEqual([{ kind: 'line', label: 'Phone line', id: 2, name: 'Shoshana (248) 965-4574', from: 'path' }]);
    expect(out.steps[4].names).toEqual([
      { kind: 'contact', label: 'Contact', id: 90, name: 'Acme Lending (organization)', from: 'path' },
      { kind: 'case', label: 'Case', id: 'NOPE1234', name: null, from: 'case_id' },        // no such row: the page shows it in red
      { kind: 'user', label: 'User', id: 99, name: null, from: 'appt_with' },
    ]);
    expect(out.steps[5]).not.toHaveProperty('names');
    const lookups = db.calls.filter((c) => /IN \(/.test(c.sql));
    expect(lookups.map((c) => c.sql.match(/FROM (\w+)/)[1]).sort()).toEqual(['cases', 'contacts', 'mailboxes', 'phone_lines', 'users']);   // one per kind, batched
    expect(lookups.find((c) => /FROM cases/.test(c.sql)).p).toEqual(['MKKHP4AX', 'NOPE1234']);
    expect(lookups.find((c) => /FROM contacts/.test(c.sql)).p).toEqual([4351, 90]);
    for (const c of lookups) expect(c.sql).not.toMatch(/ssn|notes|\*/i);   // name columns only
    expect(card.steps[0]).not.toHaveProperty('names');   // the input is not mutated
  });
  test('a mailbox with a display name reads "name <address>"; a caption-less case says so; every status of card gets names (the ledger reads better too)', async () => {
    const out = await N.withNames(fakeDb(), { id: 1, status: 'resumed', steps: [step({ status: 'applied', path: '/api/cases/s7Neioty', method: 'PATCH', body: JSON.stringify({ mailbox_id: 3 }) })] });
    expect(out.steps[0].names).toEqual([
      { kind: 'case', label: 'Case', id: 's7Neioty', name: '(no caption) · no case number', from: 'path' },
      { kind: 'mailbox', label: 'Mailbox', id: 3, name: 'IT <it@example.test>', from: 'mailbox_id' },
    ]);
  });
  test('a case id in another case matches the row the route finds (cases.case_id is general_ci) and keeps the id as written (review r1)', async () => {
    const w = { ...WORLD }; const db = fakeDb(w);
    db.query = (orig => async (sql, p) => { if (/FROM cases WHERE case_id IN/.test(sql)) return [w.cases.filter((r) => p.map((x) => String(x).toLowerCase()).includes(r.case_id.toLowerCase()))]; return orig(sql, p); })(db.query);
    const out = await N.withNames(db, { id: 1, status: 'proposed', steps: [step({ body: JSON.stringify({ case_id: 'mkkhp4ax', link_type: 'case', link_id: 'S7NEIOTY' }) })] });
    expect(out.steps[0].names).toEqual([
      { kind: 'case', label: 'Case', id: 'mkkhp4ax', name: 'In re Jeffrey I. Rosenberg · 26-52012-prh', from: 'case_id' },
      { kind: 'case', label: 'Case', id: 'S7NEIOTY', name: '(no caption) · no case number', from: 'link_id' },
    ]);
  });
  test('never throws: a db failure logs and hands the card back untouched; too many ids skips the lookup; a card with no steps or null passes through', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const boom = { async query() { throw new Error('db down'); } };
      const card = { id: 2, status: 'proposed', steps: [step({ body: JSON.stringify({ contact_id: 4351 }) })] };
      expect(await N.withNames(boom, card)).toBe(card);
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/names skipped for card 2: db down/));
      const many = { id: 3, status: 'proposed', steps: [step({ body: JSON.stringify(Object.fromEntries(Object.keys(N.KEYS).map((k, i) => [k, k.includes('case') ? `C${i}` : i + 1]))) })].concat(
        Array.from({ length: 10 }, (_, i) => step({ step_no: i + 2, path: `/api/contacts/${1000 + i}`, method: 'PATCH', body: JSON.stringify({ user_id: 500 + i, mailbox_id: 600 + i, line_id: 700 + i }) }))) };
      const db = fakeDb();
      expect(await N.withNames(db, many)).toBe(many);
      expect(db.calls).toEqual([]);
      expect(await N.withNames(db, null)).toBeNull();
      expect(await N.withNames(db, { id: 4, steps: [] })).toEqual({ id: 4, steps: [] });
    } finally { warn.mockRestore(); }
  });
  test('cards.presentFor carries the names beside the content block and the opt-out hint (the one owner read)', async () => {
    const out = await cards.presentFor(fakeDb(), { id: 9, status: 'proposed', steps: [step({ path: '/api/tasks', body: JSON.stringify({ to: 6, title: 'Call' }) })] });
    expect(out.steps[0].content.fields).toEqual([{ label: 'to', value: '6' }, { label: 'title', value: 'Call' }]);   // the stored value stays as it is
    expect(out.steps[0].names).toEqual([{ kind: 'user', label: 'User', id: 6, name: 'Fred Ross', from: 'to' }]);
  });
  test('the tables are frozen and exact (a change is a deliberate review)', () => {
    expect(N.KEYS).toEqual({
      case_id: 'case', appt_case_id: 'case',
      contact_id: 'contact', appt_client_id: 'contact',
      user_id: 'user', appt_with: 'user', assigned_to: 'user', task_to: 'user', task_from: 'user',
      mailbox_id: 'mailbox',
      line_id: 'line',
    });
    expect(N.PAIRS).toEqual([['link_type', 'link_id'], ['about_type', 'about_id'], ['task_link_type', 'task_link_id']]);
    expect(N.PAIR_KINDS).toEqual({ case: 'case', contact: 'contact' });
    expect(N.ROUTE_KEYS.map((r) => [r.re.source, r.keys])).toEqual([['^\\/api\\/tasks(\\/|$)', { to: 'user' }]]);
    expect(N.PATH_KINDS).toEqual({ cases: 'case', contacts: 'contact', users: 'user', mailboxes: 'mailbox', 'phone-lines': 'line' });
    for (const o of [N.KEYS, N.PAIRS, N.PAIR_KINDS, N.ROUTE_KEYS, N.PATH_KINDS, N.LABEL]) expect(Object.isFrozen(o)).toBe(true);
    expect(N.MAX_IDS).toBe(40);
  });
});
