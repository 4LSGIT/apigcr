// tests/userKindPickers.test.js
//
// AI user A2a: the pages' side of lib/userKind.js. The three user lists
// (GET /api/firm-data, /api/users, /api/admin/users) carry two booleans on
// every row: `ai` (an AI user) and `as_staff` (that AI user is shown as
// staff). The rule a page follows:
//
//   - where STAFF are picked (a task's holder, a setting that holds a user,
//     a follow-up's owner, a channel grant, a case's staff member, ...), a
//     hidden AI user (ai && !as_staff) is never offered and an AI user shown
//     as staff is: the test on the line is  !(u.ai && !u.as_staff)
//   - where PEOPLE are picked (an appointment provider, the owner of a
//     sender), no AI user is offered, whatever its switch:  !u.ai
//   - a stored value is kept: a picker that shows what a record already holds
//     lists it even when the rule would leave it out, so a save changes nothing
//   - a NAME for an id ("who did this") resolves for every row
//   - a list FILTER that finds records by user keeps everyone, as before
//
// FIRST HALF, THE SWEEP. Every line under public/ (html and js) that reads
// the user list is found by pattern and held to one entry of INVENTORY, in
// file order: a class and a piece of the line's own text. A line added,
// removed or moved past another fails here until its author classifies it.
//
//   staff    a choice of staff: the line itself holds  !(u.ai && !u.as_staff)
//   people   a choice of people: the line itself holds  !u.ai
//   name     an id to a name, or a label for a stored id: no choice is offered
//   find     a list filter that finds records by user: everyone (says why)
//   source   the list is loaded, held or handed on at this line and nothing
//            is offered by it (says why when the line filters or maps)
//   other    names one of the words and is not about the list (says why)
//   text     a line of prose inside a block comment
//
// WHAT THE SWEEP SEES: one line at a time; a line whose first characters are
// a comment marker (two slashes, a star, slash-star, an HTML comment) is
// skipped. The patterns: a `.users` property read, the same read in brackets
// (['users'], in any of the three quotes), the pages' own accessors by name
// (fdUsers, staffUsers, fuStaff, accStaff, accessUsers, firmUsers, users()),
// a destructured `users`, the `userslist` class, the three list routes, with
// or without a query string, and the words user_type, user_auth, .as_staff
// and u.ai.
// WHAT IT CANNOT SEE: the list under another name (a variable it was copied
// to, a new accessor, a parameter), a key or an address put together at run
// time (firmData['us' + 'ers'], a route held in a variable, a computed
// [key]), a destructuring that renames or spans lines, a list of staff that a route other than
// the three sends (the follow-up, channel and impersonation routes: the
// server holds those, tests/userKind.inventory.test.js), a file outside
// public/ or under public/js/vendor or public/manual, and whether a line
// classed `source` is later used to offer a choice: that rests on review and
// on the second half. public/users.html is the Users page: it lists every
// row and is held by its own tests below, not line by line.
//
// SECOND HALF, BEHAVIOUR, in jsdom with each page's real script, acting on the
// rendered control: the task dialog's holder and the transfer dialog
// (public/tasks.html), a setting that holds a user and one that holds a list
// (public/js/ycSettingRows.js), the appointment provider and the event
// dialog's selects (public/scripts.js), and the Users page's "User type".
// Fixture users are made up.
//
// Only `//` comments in this file: comment strippers in sibling sweeps read a
// slash-star wherever it stands.
//
// Run: npx jest --runTestsByPath tests/userKindPickers.test.js
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const read = (f) => fs.readFileSync(path.join(PUBLIC, f), 'utf8');

const SKIP = [/^js\/vendor\//, /^manual\//, /\.min\.js$/];
// The Users page lists every row; its own describe below holds it.
const ADMIN_PAGES = ['users.html'];
const SITE = /(?<!\.)\.users\b(?!\.manage|\.impersonate|\s*\()|\b(fdUsers|staffUsers|fuStaff|accStaff|accessUsers|firmUsers)\b|\busers\(\)|\{[^}]*\busers\b[^}]*\}\s*=|userslist|\/api\/(admin\/|impersonation\/)?users(['"`]|\?)|\[\s*['"`]users['"`]\s*\]|\buser_type\b|\buser_auth\b|\.as_staff\b|\bu\.ai\b/;
const COMMENT = /^\s*(\/\/|\*|\/\*|<!--)/;
const STAFF_PROOF = '!(u.ai && !u.as_staff)';
const PEOPLE_PROOF = '!u.ai';
const CLASSES = ['staff', 'people', 'name', 'find', 'source', 'other', 'text'];
const CLASS_COUNTS = { staff: 17, people: 5, name: 12, find: 11, source: 49, other: 2, text: 1 };

const INVENTORY = {
  'apptform2.html': [
    ['text', "`select.userslist` populator reads — and flags who takes appointments with"],
    ['find', "try { users = (P.firmData && P.firmData.users) || []; } catch (_) { users = []; }", "the appointment search's With filter: providers by does_appts, which an AI user is refused"],
  ],
  'automationManager.html': [
    ['source', "function fdUsers()       { return (window.parent?.firmData?.users)       || []; }"],
    ['staff', "const usOpts = fdUsers().filter(u => u.active !== false && !(u.ai && !u.as_staff)).map(u => {   // suggestions"],
    ['source', "window.fdUsers             = fdUsers;"],
  ],
  'calendar.html': [
    ['name', "const u = ((P.firmData && P.firmData.users) || []).find(u => Number(u.user) === Number(id));"],
    ['source', "if (P.apiSend && P.firmData && Array.isArray(P.firmData.users) && P.firmData.users.length) return init();"],
  ],
  'case.html': [
    ['source', "document.querySelectorAll('select.userslist').forEach(sel => {"],
    ['find', "? (window.firmData?.users || []).filter(u => u[filterField])", "the userslist populator's filtered branch (a column such as does_appts): a list filter, everyone the column marks"],
    ['find', ": (window.firmData?.users || []);", "the userslist populator: a list filter that finds records by user, everyone"],
    ['source', "const users = (window.firmData && Array.isArray(window.firmData.users)) ? window.firmData.users : [];"],
    ['staff', "const list = users.filter(u => u && Number(u.user) > 0 && ((u.active && !(u.ai && !u.as_staff)) || String(u.us"],
  ],
  'caseconfig/brands.html': [
    ['source', "function staffUsers() { const u = firmData().users; return Array.isArray(u) ? u.filter((x) => isObj(x) && Numb", "staffUsers(): every user but the automations user; the two readers below apply the rule"],
    ['name', "const u = staffUsers().find((x) => String(x.user) === String(id).trim());"],
    ['staff', "return u && u.active && !(u.ai && !u.as_staff) ? String(u.user_name || 'User ' + u.user) : '';"],
    ['staff', "const list = staffUsers().filter((u) => (u.active && !(u.ai && !u.as_staff)) || String(u.user) === cur);"],
  ],
  'caseconfig/firm.html': [
    ['source', "users() { return P.firmData && Array.isArray(P.firmData.users) ? P.firmData.users : []; },"],
    ['name', "const u = this.users().find((x) => String(x.user) === String(uid));"],
    ['staff', "const opts = this.users().filter((u) => u.user_type && u.active !== false && !(u.ai && !u.as_staff) && !taken."],
    ['source', "const firmUsers = () => (P.firmData && Array.isArray(P.firmData.users) ? P.firmData.users : []);"],
    ['source', "rows, api, users: firmUsers, lookups: lookups || undefined,"],
  ],
  'caseconfig/lists.html': [
    ['source', "const firmUsers = () => (P.firmData && Array.isArray(P.firmData.users) ? P.firmData.users : []);"],
    ['source', "container: host, rows, api, users: firmUsers, editors: EDITORS,"],
  ],
  'caseconfig/system.html': [
    ['source', "const firmUsers = () => (P.firmData && Array.isArray(P.firmData.users) ? P.firmData.users : []);"],
    ['source', "container: host, rows, api, users: firmUsers, lookups,"],
  ],
  'checklistsView.html': [
    ['source', "function users()    { return shell()?.firmData?.users || []; }"],
    ['name', "const u = users().find(x => String(x.user) === String(id));"],
    ['staff', "const offered = users().filter(u => !(u.ai && !u.as_staff));   // never a hidden AI user"],
    ['source', "if (users().length) head.appendChild(sel);"],
  ],
  'comms.html': [
    ['staff', "const users = ((P.firmData && P.firmData.users) || []).filter((u) => Number(u.user) > 0 && u.active !== false "],
  ],
  'contact.html': [
    ['source', "document.querySelectorAll('select.userslist').forEach(sel => {"],
    ['find', "? (window.firmData?.users || []).filter(u => u[filterField])", "the userslist populator's filtered branch (a column such as does_appts): a list filter, everyone the column marks"],
    ['find', ": (window.firmData?.users || []);", "the userslist populator: a list filter that finds records by user, everyone"],
  ],
  'ctaManager.html': [
    ['name', "const u = ((P.firmData && P.firmData.users) || []).find((x) => Number(x.user) === Number(id));"],
    ['source', "const users = ((P.firmData && P.firmData.users) || []).filter((u) => Number(u.user) > 0);", "every user but the automations user, kept whole to name a stored value; activeUsers below is what is offered"],
    ['staff', "const activeUsers = users.filter((u) => u.active !== false && !(u.ai && !u.as_staff));"],
  ],
  'eventform.html': [
    ['name', "const u = (efFirm().users || []).find(x => String(x.user) === String(id));"],
    ['source', "(efFirm().users || [])"],
    ['people', ".filter(u => u.does_appts && u.active !== false && !u.ai)"],
  ],
  'followups.html': [
    ['source', "function fuStaff() {"],
    ['source', "const users = (window.top.firmData && window.top.firmData.users) || [];"],
    ['staff', "return users.filter((u) => Number(u.user) > 0 && u.user_type && u.active !== false && !(u.ai && !u.as_staff));"],
    ['source', "const opts = '<option value=\"\">Nobody</option>' + fuStaff().map((u) =>", "fuStaff() has applied the rule"],
    ['source', "const opts = fuStaff().map((u) =>", "fuStaff() has applied the rule"],
    ['source', "const staff = fuStaff();"],
  ],
  'forms/liveHost.html': [
    ['source', "users:        (data && data.users)       || [],"],
  ],
  'index.html': [
    ['find', "<select id=\"tabApptsWith\" class=\"userslist\" data-userlist-filter=\"does_appts\" style=\"width: auto\">", "the Appointments tab's With filter: providers by does_appts, which an AI user is refused"],
    ['find', "<select id=\"calxWith\" class=\"userslist\" data-userlist-filter=\"does_appts\" style=\"width: auto\">", "the calendar's With filter: providers by does_appts, which an AI user is refused"],
    ['name', "const u = (window.firmData?.users || []).find(x => Number(x.user) === Number(a.id));"],
    ['name', "const u = (window.firmData?.users || []).find(x => Number(x.user) === Number(a.id));"],
    ['find', "<select id=\"tabLogBy\" class=\"userslist\" style=\"width: auto\">", "the Log tab's By filter: finds entries by who made them, so everyone, an AI user included"],
    ['source', "window.firmData.users       = data.users       || [];"],
    ['source', "users = window.firmData.users       || [];"],
    ['source', "document.querySelectorAll('select.userslist').forEach(sel => {"],
    ['find', "? (window.firmData?.users || []).filter(u => u[filterField])", "the userslist populator's filtered branch (does_appts on both selects that use it)"],
    ['find', ": (window.firmData?.users || []);", "the userslist populator: the Log tab's By filter, everyone"],
    ['other', "auth: user && user.user_auth", "the signed-in user's own sign-in state in the diagnostics report, not the list"],
  ],
  'js/channelAccess.js': [
    ['other', "...(g.user_auth === 'disabled' ? [' ', el('span', { class: 'yc-acc-badge yc-acc-off' }, 'disabled')] : []),", "a grant row's own flag from the server, for its 'disabled' badge"],
    ['source', "list = (await opts.users()) || [];"],
  ],
  'js/ycNoTranscribe.js': [
    ['staff', "const staff = ((fd && fd.users) || []).filter((u) => u.user_type && u.active !== false && !(u.ai && !u.as_staf"],
  ],
  'js/ycSettingRows.js': [
    ['staff', "return users.filter(function (u) { return u && u.user_type && u.active !== false && !(u.ai && !u.as_staff); })"],
    ['name', "if (!u.user_type) return name + ' (not a staff member)';"],
    ['source', "var users = ctx.users;"],
    ['source', "var doc = ctx.doc, users = ctx.users;"],
    ['source', "var sub = { doc: doc, id: ctx.id, users: ctx.users, required: ctx.required, changed: function () { cur = inner"],
    ['source', "function users() {"],
    ['source', "var u = typeof opts.users === 'function' ? opts.users() : opts.users;"],
    ['source', "var ctx = { doc: doc, id: id, required: required, users: users(), lk: lk, pending: pending, changed: function "],
    ['source', "var t = displayText(row, s, ctx.users);"],
  ],
  'mailboxAdmin.html': [
    ['source', "const [u, c] = await Promise.allSettled([api('/api/users', 'GET'), readSenders()]);"],
    ['source', "state.users = (u.status === 'fulfilled' && Array.isArray(u.value && u.value.users) ? u.value.users : [])"],
    ['source', "async function accessUsers() {"],
    ['staff', "return state.users.filter((u) => u.user_auth !== 'disabled' && !(u.ai && !u.as_staff));"],
    ['source', "users: accessUsers,"],
    ['source', "users: accessUsers,"],
    ['source', "owners = (await api('/api/admin/users', 'GET')).users || [];"],
    ['people', "+ owners.filter((u) => !u.ai || String(u.user) === String(e.owner_user)).map((u) => `<option value=\"${esc(u.us"],
  ],
  'portaladmin/portalSettings.html': [
    ['source', "const users = (P.firmData && P.firmData.users) || [];"],
    ['staff', "const active = users.filter((u) => Number(u.user) > 0 && u.user_type && u.active !== false && !(u.ai && !u.as_"],
  ],
  'reports.html': [
    ['name', "const u = (P.users || []).find(x => Number(x.user) === Number(r.created_by));"],
  ],
  'scripts.js': [
    ['name', "const users = (window.firmData && window.firmData.users) || [];"],
    ['source', "const apptUsers = (firm.users || [])"],
    ['people', ".filter(u => u.does_appts && u.active !== false && !u.ai)   // active providers only (firmData `active`; creat"],
    ['source', "appt_with: seeded from firmData.users where does_appts, sorted by user id,"],
    ['source', "const apptUsers = (firm.users || [])"],
    ['people', ".filter(u => u.does_appts && u.active !== false && !u.ai)   // active providers only (firmData `active`; creat"],
    ['staff', "const reminderUsers = (firm.users || []).filter(u => u.user_type && u.active !== false && !(u.ai && !u.as_staf"],
    ['source', "const blocksWithUsers = (firm.users || [])"],
    ['people', ".filter(u => String(u.user) === keepWith || (u.does_appts && u.active !== false && !u.ai))"],
  ],
  'settings.html': [
    ['source', "function accStaff() {"],
    ['source', "const users = window.top.firmData?.users || [];"],
    ['staff', "return users.filter(u => Number(u.user) > 0 && u.user_type && u.active !== false && !(u.ai && !u.as_staff));"],
    ['source', "users: accStaff,"],
  ],
  'sharedValues.html': [
    ['name', "const users = (P.firmData && Array.isArray(P.firmData.users)) ? P.firmData.users : [];"],
  ],
  'tasks.html': [
    ['find', "const users = (firm().users || []).filter(u => u.user_type);", "the Assigned By / Assigned To filters find tasks, a departed holder's included: everyone but the automations user"],
    ['staff', "const users = (firm().users || []).filter(u => u.user_type && u.active !== false && !(u.ai && !u.as_staff) && "],
    ['staff', "(firm().users || []).filter(u => u.user_type && ((u.active !== false && !(u.ai && !u.as_staff)) || (isEdit && "],
  ],
};

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(html|js)$/.test(e.name)) out.push(path.relative(PUBLIC, p).split(path.sep).join('/'));
  }
  return out;
}
const sitesIn = (src) => src.split('\n').filter((l) => !COMMENT.test(l) && SITE.test(l)).map((l) => l.trim());
const FILES = walk(PUBLIC).sort().filter((f) => !SKIP.some((re) => re.test(f)));
const FOUND = {};
for (const f of FILES) {
  if (ADMIN_PAGES.includes(f)) continue;
  const lines = sitesIn(read(f));
  if (lines.length) FOUND[f] = lines;
}

describe('every line under public/ that reads the user list is classified', () => {
  test('the sweep walks the pages and the shared scripts, and finds lines at all', () => {
    expect(FILES.length).toBeGreaterThan(100);
    for (const f of ['index.html', 'tasks.html', 'scripts.js', 'js/ycSettingRows.js', 'caseconfig/firm.html', 'portaladmin/portalSettings.html', 'users.html']) expect(FILES).toContain(f);
    expect(Object.values(FOUND).reduce((n, l) => n + l.length, 0)).toBeGreaterThan(80);
  });

  test('the patterns: what is a site and what is not', () => {
    const n = (s) => sitesIn(s).length;
    for (const s of ['const a = P.firmData.users || [];', 'x = (firm().users || []).filter(f);', 'const l = fd?.users;', 'const { users } = P.firmData;', 'const { a, users, b } = fd;',
      'fdUsers().map(f)', 'const s = fuStaff();', 'this.users().find(f)', '<select class="userslist">', "api('/api/users', 'GET')", 'api("/api/admin/users")', 'api(`/api/impersonation/users`)',
      'if (u.user_type) x();', "const l = P.firmData['users'] || [];", 'const l = fd["users"];', 'const l = fd?.[`users`];', "api('/api/users?x=1')", 'api(`/api/admin/users?active=1`)', "u.user_auth === 'disabled'", 'u.ai && !u.as_staff', 'if (u.ai) x();', 'row.as_staff']) {
      expect([s, n(s)]).toEqual([s, 1]);
    }
    for (const s of ["can('users.manage')", '<i class="fa-solid fa-users"></i>', 'const list = [...users.entries()];', "api('/api/users/me')", 'api(`/api/admin/users/${id}/disable`)', 'const users = [];',
      '  // P.firmData.users is the list', '   * firmData.users', '<!-- firmData.users -->', 'u.aim = 1;', 'user_types', "row['user']", "api('/api/usersx')"]) {
      expect([s, n(s)]).toEqual([s, 0]);
    }
  });

  test('every file with such a line is in INVENTORY with one entry per line, and no file is listed that has none', () => {
    const counts = (o) => Object.fromEntries(Object.keys(o).sort().map((f) => [f, o[f].length]));
    expect(counts(FOUND)).toEqual(counts(INVENTORY));
  });

  test('every entry, in file order, is a piece of its line; staff and people lines hold the rule; find, other and a source that filters say why', () => {
    const wrong = [];
    for (const [file, entries] of Object.entries(INVENTORY)) {
      entries.forEach((e, i) => {
        const [cls, piece, why] = e;
        const line = (FOUND[file] || [])[i] || '';
        const at = `${file} #${i + 1} (${cls}): ${piece}`;
        if (!CLASSES.includes(cls)) wrong.push(`${at} — not a class`);
        if (typeof piece !== 'string' || piece.length < 10 || !line.includes(piece)) wrong.push(`${at} — not the line found there: ${line}`);
        if (cls === 'staff' && !line.includes(STAFF_PROOF)) wrong.push(`${at} — the line does not hold ${STAFF_PROOF}`);
        if (cls === 'people' && (!line.includes(PEOPLE_PROOF) || line.includes(STAFF_PROOF))) wrong.push(`${at} — the line does not hold ${PEOPLE_PROOF} alone`);
        if (!['staff', 'people'].includes(cls) && (line.includes('u.ai') || line.includes('as_staff'))) wrong.push(`${at} — reads a flag but is not classed staff or people`);
        if (cls === 'name' && /\.(filter|map)\(/.test(line)) wrong.push(`${at} — a name lookup does not filter or map`);
        const needsWhy = cls === 'find' || cls === 'other' || (cls === 'source' && /\.(filter|map)\(/.test(line));
        if (needsWhy && !(typeof why === 'string' && why.length >= 25)) wrong.push(`${at} — says no reason`);
        if (!needsWhy && why !== undefined) wrong.push(`${at} — a reason where none is asked for`);
      });
    }
    expect(wrong).toEqual([]);
  });

  test('the counts by class (a change here is a change to say in the slice report)', () => {
    const n = {};
    for (const entries of Object.values(INVENTORY)) for (const e of entries) n[e[0]] = (n[e[0]] || 0) + 1;
    expect(n).toEqual(CLASS_COUNTS);
  });

  test('the old idioms do not come back: a staff filter names the rule, and so does a provider filter', () => {
    const bare = [];
    for (const f of FILES) {
      read(f).split('\n').forEach((l, i) => {
        if (COMMENT.test(l)) return;
        if (/user_type\b[^;]*\bactive\s*!==\s*false/.test(l) && !l.includes(STAFF_PROOF)) bare.push(`${f}:${i + 1} staff filter without the rule`);
        if (/does_appts\s*&&[^;]*\bactive\s*!==\s*false/.test(l) && !l.includes(PEOPLE_PROOF)) bare.push(`${f}:${i + 1} provider filter without the rule`);
      });
    }
    expect(bare).toEqual([]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Behaviour
// ─────────────────────────────────────────────────────────────────────────────

// The roster every page sees. The two AI rows carry does_appts, which the
// server refuses on one: a page must leave them out of a provider list anyway.
const PERSON = 1, OFF = 2, PROVIDER = 3, HIDDEN = 20, SHOWN = 21;
const USERS = [
  { user: 0, user_name: 'Automation', user_type: 0, does_appts: 0, active: true, ai: false, as_staff: false },
  { user: PERSON, user_name: 'Made Up Person', user_type: 1, does_appts: 0, active: true, ai: false, as_staff: false },
  { user: OFF, user_name: 'Switched Off', user_type: 1, does_appts: 1, active: false, ai: false, as_staff: false },
  { user: PROVIDER, user_name: 'Made Up Provider', user_type: 1, does_appts: 1, active: true, ai: false, as_staff: false },
  { user: HIDDEN, user_name: 'Hidden Helper', user_type: 2, does_appts: 1, active: true, ai: true, as_staff: false },
  { user: SHOWN, user_name: 'Shown Helper', user_type: 2, does_appts: 1, active: true, ai: true, as_staff: true },
];
const DOMS = [];
afterEach(() => DOMS.splice(0).forEach((d) => { try { d.window.close(); } catch (_) { } }));
const vals = (sel) => [...sel.options].map((o) => o.value);
const wait = (w, ms = 40) => new Promise((r) => w.setTimeout(r, ms));
const click = (w, el) => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
// A dialog stand-in: the dialog's own html is put on the page and its didOpen runs, as SweetAlert does.
const dialogs = (w) => ({
  mixin: () => ({ fire: () => {} }), isLoading: () => false, showValidationMessage: () => {}, showLoading: () => {}, update: () => {},
  close: () => { const b = w.document.getElementById('dialog-box'); if (b) b.remove(); },
  fire: (cfg) => {
    let b = w.document.getElementById('dialog-box');
    if (!b) { b = w.document.createElement('div'); b.id = 'dialog-box'; w.document.body.appendChild(b); }
    b.innerHTML = `<div class="swal2-popup">${(cfg && cfg.html) || ''}</div>`;
    if (cfg && cfg.didOpen) cfg.didOpen();
    return new Promise(() => {});
  },
});

describe('public/tasks.html: who a task can be given to', () => {
  const HTML = read('tasks.html');
  const task = (id, to) => ({ id, status: 'Pending', title: `Made-up task ${id}`, desc: 'words', due: '2099-01-01', start: null, created: '2026-08-01T12:00:00.000Z', notify: false,
    from: { id: PERSON, name: 'Made Up Person' }, to: { id: to, name: (USERS.find((u) => u.user === to) || {}).user_name }, link: null, action_token: null, source: null });

  async function boot(tasks) {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'https://app.example.test/tasks.html', runScripts: 'dangerously' });
    DOMS.push(dom);
    const w = dom.window;
    w.apiSend = async (url, method) => {
      if (/\/history$/.test(url)) return { data: [] };
      if (url === '/api/tasks' && method === 'GET') return { data: tasks, total: tasks.length };
      return { status: 'success', title: 'ok', message: 'ok' };
    };
    w.firmData = { users: USERS, firmTimezone: 'America/Detroit' };
    w.user = { user: PERSON, user_name: 'Made Up Person' };
    w.addFile = () => {};
    w.E = (id) => w.document.getElementById(id);
    w.getTabPref = (t, k, d) => d;
    w.setTabPref = () => {};
    w.YcPager = { getLimit: (k, d) => d, setLimit: () => {}, renderFooter: () => {}, renderPages: () => {} };
    w.Toast = { fire: () => {} };
    w.ycFiltersToggle = () => {};
    w.ycFiltersSync = () => {};
    w.sort = () => {}; w.sortSelect = () => {}; w.sortMarksSync = () => {};
    w.Swal = dialogs(w);
    const errors = [];
    w.addEventListener('error', (e) => errors.push(String(e.error || e.message)));
    w.addEventListener('unhandledrejection', (e) => errors.push(String(e.reason)));
    w.document.body.innerHTML = HTML.slice(HTML.indexOf('<body>') + 6, HTML.indexOf('<script>'));
    w.eval(HTML.slice(HTML.indexOf('<script>') + 8, HTML.lastIndexOf('</script>')));
    await wait(w, 60);
    return { w, errors, $: (id) => w.document.getElementById(id) };
  }
  const rowLink = (w, id) => [...w.document.querySelectorAll('#tasksTable a')].find((a) => (a.getAttribute('onclick') || '').includes(`viewTask(${id})`));
  const button = (w, re) => [...w.document.querySelectorAll('button')].find((b) => re.test(b.getAttribute('onclick') || ''));

  test('Create Task: the holder list has the person and the AI user shown as staff; not the hidden one, the switched-off person or the automations user', async () => {
    const { w, $, errors } = await boot([task(1, PERSON)]);
    click(w, button(w, /^newTaskDialog\(\)/));
    await wait(w);
    expect(vals($('tkAssignTo'))).toEqual(['', String(PERSON), String(PROVIDER), String(SHOWN)]);
    expect(errors).toEqual([]);
  });

  test.each([['the hidden AI user', HIDDEN], ['a switched-off person', OFF]])('Edit: a task that %s already holds keeps its holder listed and selected, beside the same choices', async (_n, holder) => {
    const { w, $ } = await boot([task(7, holder)]);
    click(w, button(w, /^editTask\(7\)/));
    await wait(w);
    expect(vals($('tkAssignTo'))).toEqual(['', String(PERSON), String(PROVIDER), String(holder), String(SHOWN)].sort((a, b) => Number(a) - Number(b)));
    expect($('tkAssignTo').value).toBe(String(holder));
  });

  test('Transfer: the same list without the present holder; a task the AI user shown as staff holds offers the people', async () => {
    const { w, $ } = await boot([task(7, PERSON), task(8, SHOWN)]);
    click(w, rowLink(w, 7));
    await wait(w);
    click(w, button(w, /^taskModalAction\(7,'Transfer'\)/));
    await wait(w);
    expect(vals($('tkXferTo'))).toEqual(['', String(PROVIDER), String(SHOWN)]);
    click(w, rowLink(w, 8));
    await wait(w);
    click(w, button(w, /^taskModalAction\(8,'Transfer'\)/));
    await wait(w);
    expect(vals($('tkXferTo'))).toEqual(['', String(PERSON), String(PROVIDER)]);
  });

  test('the Assigned By / Assigned To filters find tasks: everyone but the automations user, as before', async () => {
    const { $ } = await boot([task(1, PERSON)]);
    for (const id of ['fBy', 'fTo']) expect(vals($(id)).filter((v) => /^\d+$/.test(v))).toEqual([PERSON, OFF, PROVIDER, HIDDEN, SHOWN].map(String));
  });
});

describe('public/js/ycSettingRows.js: a setting that holds a user', () => {
  const SRC = read('js/ycSettingRows.js');
  const { makeSettingsApi } = require('./helpers/settingsApiFake');
  const flush = async (n = 12) => { for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0)); };

  async function mount(values) {
    const fake = makeSettingsApi({ values, variables: [], caps: { firm: true, system: true } });
    const dom = new JSDOM('<!DOCTYPE html><html><head></head><body><div id="host"></div></body></html>', { runScripts: 'dangerously', url: 'https://app.example.test/', pretendToBeVisual: true });
    DOMS.push(dom);
    const w = dom.window;
    w.eval(SRC);
    const got = await fake.api('/api/app-settings?home=firm,system');
    fake.st.calls.length = 0;
    const view = w.ycSettingRows.create({ container: w.document.getElementById('host'), rows: got.settings, api: fake.api, users: () => USERS });
    await view.ready;
    await flush();
    const row = (k) => w.document.querySelector(`.ycsr-row[data-key="${k}"]`);
    return { w, fake, view, flush, row, sel: (k) => row(k).querySelector('.ycsr-main select') };
  }
  const opts = (sel) => [...sel.options].map((o) => [o.value, o.textContent]);

  test('a user row offers the person and the AI user shown as staff, never the hidden one; choosing the shown one is saved', async () => {
    const t = await mount({ billing_tasks_to: String(PERSON), office_alerts_to: String(PERSON) });
    expect(opts(t.sel('billing_tasks_to'))).toEqual([['', '— none —'], [String(PERSON), 'Made Up Person'], [String(PROVIDER), 'Made Up Provider'], [String(SHOWN), 'Shown Helper']]);
    const sel = t.sel('billing_tasks_to');
    sel.value = String(SHOWN);
    sel.dispatchEvent(new t.w.Event('change', { bubbles: true }));
    await t.view.save();
    await t.flush();
    expect(t.fake.st.calls.filter((c) => c.method === 'PUT').map((c) => [c.endpoint, c.payload])).toEqual([['/api/app-settings/billing_tasks_to', { value: String(SHOWN) }]]);
  });

  test('a stored hidden AI user is kept, named, and is not among the choices of another row', async () => {
    const t = await mount({ billing_tasks_to: String(HIDDEN), default_task_assignee: String(PERSON) });
    expect(opts(t.sel('billing_tasks_to'))).toEqual([['', '— none —'], [String(HIDDEN), 'Hidden Helper'], [String(PERSON), 'Made Up Person'], [String(PROVIDER), 'Made Up Provider'], [String(SHOWN), 'Shown Helper']]);
    expect(t.sel('billing_tasks_to').value).toBe(String(HIDDEN));
    expect(opts(t.sel('default_task_assignee')).map((o) => o[0])).toEqual(['', String(PERSON), String(PROVIDER), String(SHOWN)]);
    expect([t.view.value('billing_tasks_to'), t.view.isDirty()]).toEqual([String(HIDDEN), false]);
  });

  test('a list of users: "Add a person" offers the same staff, without the hidden AI user', async () => {
    const t = await mount({ office_alerts_to: String(PERSON) });
    const add = t.row('office_alerts_to').querySelector('.ycsr-main select');
    expect(vals(add).filter((v) => v !== '')).toEqual([String(PROVIDER), String(SHOWN)]);
  });
});

describe('public/scripts.js: providers are people, a reminder goes to staff', () => {
  const SCRIPTS = read('scripts.js');
  function boot() {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', { url: 'https://app.example.test/index.html', runScripts: 'dangerously' });
    DOMS.push(dom);
    const w = dom.window;
    w.apiSend = async (url) => (url === '/api/availability' ? { slots: {} } : { status: 'success', data: [] });
    w.firmData = { users: USERS, settings: {}, currentUser: { user: PERSON } };
    w.Swal = dialogs(w);
    w.eval(SCRIPTS + '\n;window.E = E;');
    return w;
  }
  const ev = (over) => ({ event_id: 9, event_title: 't', event_type: 'Meeting', event_date: '2026-11-02', event_time: '10:00:00', event_all_day: 0, ...over });

  test('a new appointment, and a new contact with an appointment: the provider list holds no AI user, whatever its switch', async () => {
    const w = boot();
    w.newApptDialog({});
    await wait(w);
    expect(vals(w.document.getElementById('naWith'))).toEqual([String(PROVIDER)]);
    w.newContact();
    await wait(w);
    expect(vals(w.document.getElementById('NCApptWith'))).toEqual([String(PROVIDER)]);
  });

  test('a new event: "Blocks calendar of" holds no AI user; the reminder goes to staff, the AI user shown as staff among them', async () => {
    const w = boot();
    w.newEventDialog({});
    await wait(w);
    expect(vals(w.document.getElementById('neBlocksWith'))).toEqual(['', '0', String(PROVIDER)]);
    expect(vals(w.document.getElementById('neRemindTo'))).toEqual(['', String(PERSON), String(PROVIDER), String(SHOWN)]);
  });

  test.each([['the hidden AI user', HIDDEN], ['the AI user shown as staff', SHOWN]])('an event that already blocks the calendar of %s keeps it, listed and selected', async (_n, id) => {
    const w = boot();
    w.newEventDialog({ event: ev({ event_with: id }) });
    await wait(w);
    expect(vals(w.document.getElementById('neBlocksWith'))).toEqual(['', '0', String(PROVIDER), String(id)]);
    expect(w.document.getElementById('neBlocksWith').value).toBe(String(id));
    // by its name, from the list: not the "User #n" stand-in of an id the list lacks
    expect(w.document.getElementById('neBlocksWith').selectedOptions[0].textContent).toBe(`${USERS.find((u) => u.user === id).user_name} only`);
  });
});

describe('public/users.html: "User type" is not a way to change a row\'s kind', () => {
  const HTML = read('users.html');
  const row = (user, user_type, over) => ({ user, username: 'u' + user, user_name: 'Made Up ' + user, user_fname: 'Made', user_lname: 'Up', user_initials: 'MU',
    user_auth: 'authorized', roles: 'staff', user_type, email: null, phone: null, default_phone: null, default_email: null, allow_sms: 0, does_appts: 0, ringcentral: 0,
    user_gcal_id: null, task_email_mode: null, has_password: false, has_hash: false, reset_pending: false, ai: false, as_staff: false, ...over });
  const ROWS = [row(PERSON, 1), row(HIDDEN, 2, { ai: true })];
  async function boot() {
    const sent = [];
    let listed = false;
    const dom = new JSDOM(HTML, {
      url: 'https://app.example.test/users.html', runScripts: 'dangerously', virtualConsole: new (require('jsdom').VirtualConsole)(),
      beforeParse(w) {
        w.firmData = { currentUser: { user: PERSON, roles: 'it,admin,su' }, emailFrom: [], phoneLines: [] };
        w.apiSend = async (endpoint, method = 'GET', payload = null) => {
          if (method === 'GET') { listed = true; return { status: 'success', users: ROWS }; }
          sent.push([endpoint, method, payload]);
          return { status: 'success', user: 99 };
        };
        w.alert = () => {};
        w.HTMLElement.prototype.scrollIntoView = () => {};
      },
    });
    DOMS.push(dom);
    const w = dom.window;
    for (let i = 0; i < 50 && !listed; i++) await new Promise((r) => setTimeout(r, 10));
    await wait(w, 30);
    return { w, sent, F: (id) => w.document.getElementById('f_' + id) };
  }
  const editButton = (w, id) => [...w.document.querySelectorAll('button, a')].find((b) => new RegExp(`^openForm\\(${id}\\)`).test(b.getAttribute('onclick') || ''));
  const saveButton = (w) => [...w.document.querySelectorAll('button')].find((b) => /^saveForm\(\)/.test(b.getAttribute('onclick') || ''));

  test('an edit that leaves the type alone does not send it', async () => {
    const { w, sent, F } = await boot();
    click(w, editButton(w, PERSON));
    await wait(w);
    expect([F('user_type').value, F('user_type').disabled]).toEqual(['1', false]);
    F('user_name').value = 'Made Up Person Two';
    click(w, saveButton(w));
    await wait(w);
    expect(sent.map(([url, method]) => [url, method])).toEqual([[`/api/admin/users/${PERSON}`, 'PATCH']]);
    expect(Object.keys(sent[0][2])).not.toContain('user_type');
    expect(sent[0][2].user_name).toBe('Made Up Person Two');
  });

  // A2b: "User type" is a list of two (a person, the automations kind), not a number box; 2 is not offered (tests/aiUserA2b.page.test.js)
  test('a type changed on a person is sent as chosen (the server judges it)', async () => {
    const { w, sent, F } = await boot();
    click(w, editButton(w, PERSON));
    await wait(w);
    expect([...F('user_type').options].map((o) => o.value)).toEqual(['1', '0']);
    F('user_type').value = '0';
    click(w, saveButton(w));
    await wait(w);
    expect(sent[0][2].user_type).toBe(0);
  });

  // A2b: an AI user's row no longer opens the person form at all; its own form has no "User type"
  test('an AI user\'s row: Edit opens the AI form, which has no type, and a save does not send one', async () => {
    const { w, sent, F } = await boot();
    expect(editButton(w, HIDDEN)).toBeUndefined();
    click(w, [...w.document.querySelectorAll('button')].find((b) => b.getAttribute('onclick') === `openAiForm(${HIDDEN})`));
    await wait(w);
    expect([w.document.getElementById('formPanel').style.display, w.document.getElementById('aiPanel').style.display]).toEqual(['none', '']);
    expect(w.document.getElementById('aiPanel').querySelector('#f_user_type')).toBeNull();
    click(w, [...w.document.querySelectorAll('button')].find((b) => b.getAttribute('onclick') === 'saveAiForm()'));
    await wait(w);
    expect(Object.keys(sent[0][2]).sort()).toEqual(['ai_as_staff', 'user_name']);
    // and the person form is free for the next row opened
    click(w, editButton(w, PERSON));
    await wait(w);
    expect([F('user_type').disabled, F('user_type').value]).toEqual([false, '1']);
  });

  test('a new user still carries its type', async () => {
    const { w, sent, F } = await boot();
    click(w, [...w.document.querySelectorAll('button')].find((b) => /^openForm\(null\)/.test(b.getAttribute('onclick') || '')));
    await wait(w);
    expect(F('user_type').disabled).toBe(false);
    F('username').value = 'newperson';
    click(w, saveButton(w));
    await wait(w);
    expect([sent[0][0], sent[0][1], sent[0][2].user_type]).toEqual(['/api/admin/users', 'POST', 1]);
  });
});

// Three pickers that keep the stored value: each page's own function, lifted
// by its text and run in jsdom over a real select. A hidden AI user is not
// offered; the one a record already holds is listed under its NAME (the
// "User 20" fallback is for an id no row holds) and nobody else comes with it.
function lift(src, a, b) {
  const i = src.indexOf(a); const j = src.indexOf(b, i + a.length);
  if (i < 0 || j < 0 || src.indexOf(a, i + 1) >= 0) throw new Error(`userKindPickers: cannot lift ${a}`);
  return src.slice(i, j);
}
const texts = (sel) => [...sel.options].map((o) => [o.value, o.textContent]);
function bare(body) {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>${body}</body></html>`, { url: 'https://app.test/', runScripts: 'dangerously' });
  DOMS.push(dom);
  return dom.window;
}

describe('pickers that keep the value a record holds', () => {
  test('public/case.html, the Staff box: no hidden AI user; the one the case holds stays, by name', () => {
    const src = read('case.html');
    const w = bare('<select id="caseStaffSelect"></select>');
    w.firmData = { users: USERS };
    w.eval(`function E(id) { return document.getElementById(id); }\n${lift(src, 'function renderCaseStaff(c) {', 'async function caseStaffChanged(')}\nwindow.renderCaseStaff = renderCaseStaff;`);
    const sel = w.document.getElementById('caseStaffSelect');
    w.renderCaseStaff({ staff_user: PERSON });
    expect(texts(sel)).toEqual([['', 'Nobody set'], ['1', 'Made Up Person'], ['3', 'Made Up Provider'], ['21', 'Shown Helper']]);
    expect(sel.value).toBe('1');
    w.renderCaseStaff({ staff_user: HIDDEN });
    expect(texts(sel)).toEqual([['', 'Nobody set'], ['1', 'Made Up Person'], ['3', 'Made Up Provider'], ['20', 'Hidden Helper'], ['21', 'Shown Helper']]);
    expect(sel.value).toBe('20');
    w.renderCaseStaff({ staff_user: null });
    expect(vals(sel)).toEqual(['', '1', '3', '21']);
  });

  test('public/caseconfig/brands.html, the Default person: no hidden AI user; the one the brand holds stays, by name', () => {
    const src = read('caseconfig/brands.html');
    const w = bare('<select id="br-staff_user"></select>');
    w.eval(`const P = { firmData: { users: ${JSON.stringify(USERS)} } }; const E = (id) => document.getElementById(id);
      const isObj = (o) => o !== null && typeof o === 'object' && !Array.isArray(o);
      function firmData() { return P.firmData || {}; }
      ${lift(src, 'function staffUsers() {', 'const Page = {')}
      window.drawStaff = drawStaff; window.staffName = staffName;`);
    const sel = w.document.getElementById('br-staff_user');
    w.drawStaff('');
    expect(texts(sel)).toEqual([['', "The firm's (no override)"], ['1', 'Made Up Person'], ['3', 'Made Up Provider'], ['21', 'Shown Helper']]);
    w.drawStaff('20');
    expect(texts(sel)).toEqual([['', "The firm's (no override)"], ['1', 'Made Up Person'], ['3', 'Made Up Provider'], ['20', 'Hidden Helper'], ['21', 'Shown Helper']]);
    w.drawStaff('2');
    expect(texts(sel).filter(([v]) => v === '2' || v === '20')).toEqual([['2', 'Switched Off (inactive)']]);
    // the hint under the field names an active person or a shown AI user, never a hidden one
    expect([w.staffName(1), w.staffName(21), w.staffName(20), w.staffName(2)]).toEqual(['Made Up Person', 'Shown Helper', '', '']);
  });

  test('public/portaladmin/portalSettings.html, the callback task: no hidden AI user; the stored one stays, selected and named', () => {
    const src = read('portaladmin/portalSettings.html');
    const w = bare('<select id="pick"></select>');
    w.eval(`const P = { firmData: { users: ${JSON.stringify(USERS)} } };
      ${lift(src, 'function esc(s) {', '\n}\n')}\n}
      ${lift(src, 'function callbackPicker(current) {', 'function isLive() {')}
      window.callbackPicker = callbackPicker;`);
    const sel = w.document.getElementById('pick');
    const draw = (cur) => { const r = w.callbackPicker(cur); sel.innerHTML = r.html; return r.kept; };
    expect(draw('1')).toBeNull();
    expect(texts(sel)).toEqual([['1', 'Made Up Person'], ['3', 'Made Up Provider'], ['21', 'Shown Helper']]);
    expect(sel.value).toBe('1');
    expect(draw('')).toBeNull();
    expect(vals(sel)).toEqual(['', '1', '3', '21']);
    expect(draw('20')).toBe('not assignable');
    expect(texts(sel)).toEqual([['1', 'Made Up Person'], ['3', 'Made Up Provider'], ['21', 'Shown Helper'], ['20', 'Hidden Helper (not assignable)']]);
    expect(sel.value).toBe('20');
    expect(draw('2')).toBe('inactive');
    expect(sel.value).toBe('2');
  });
});
