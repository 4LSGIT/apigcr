/**
 * public/users.html — the "automated tasks: daily summary only" box
 * (users.task_email_mode, lib/taskEmailMode). The page booted in jsdom as the
 * shell would load it (its parent = this window, holding apiSend + firmData):
 *   - edit: the box reflects the row ('digest' ticked, NULL / 'all' not) and
 *     the PATCH carries task_email_mode 'digest' / 'all';
 *   - add: the box is hidden and the create POST does not carry the field
 *     (a new user starts at NULL; the route's insert does not list it).
 * The route's rules: tests/adminUsersRoles.test.js; the real row:
 * tests/taskEmailMode.mysql.test.js.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');

const HTML = fs.readFileSync(path.join(__dirname, '..', 'public', 'users.html'), 'utf8');

async function boot(users) {
  const calls = [];
  const vc = new VirtualConsole();
  const errors = [];
  vc.on('jsdomError', (e) => errors.push(e.message));
  const dom = new JSDOM(HTML, {
    url: 'https://app.4lsg.com/users.html', runScripts: 'dangerously', virtualConsole: vc,
    beforeParse(w) {
      w.firmData = { currentUser: { user: 6, roles: 'it,admin,su' }, emailFrom: [], phoneLines: [] };
      w.apiSend = async (endpoint, method = 'GET', payload = null) => {
        calls.push({ endpoint, method, payload });
        if (endpoint === '/api/admin/users' && method === 'GET') return { status: 'success', users };
        if (method === 'POST') return { status: 'success', user: 99 };
        return { status: 'success' };
      };
      w.alert = () => {};
      w.HTMLElement.prototype.scrollIntoView = () => {};
    },
  });
  const w = dom.window;
  for (let i = 0; i < 50 && !calls.length; i++) await new Promise((r) => setTimeout(r, 10));
  await new Promise((r) => setTimeout(r, 20));
  return { w, calls, errors, $: (s) => w.document.querySelector(s) };
}

const row = (user, mode) => ({ user, username: 'u' + user, user_name: 'U' + user, user_fname: 'U', user_lname: String(user),
  user_initials: 'UU', user_auth: 'authorized', roles: 'staff', user_type: 1, email: `u${user}@x.test`, phone: null,
  default_phone: null, default_email: null, allow_sms: 0, does_appts: 0, ringcentral: 0, user_gcal_id: null,
  task_email_mode: mode, has_password: false, has_hash: true, reset_pending: false });

test("edit: the box shows the row's mode; the PATCH carries digest / all", async () => {
  const t = await boot([row(5, 'digest'), row(7, null)]);
  expect(t.errors).toEqual([]);
  t.w.openForm(5);
  expect(t.$('#taskModeWrap').style.display).toBe('');
  expect(t.$('#f_task_email_mode').checked).toBe(true);
  t.$('#f_task_email_mode').checked = false;
  let n = t.calls.length;
  await t.w.saveForm();
  expect(t.calls.slice(n)[0]).toMatchObject({ endpoint: '/api/admin/users/5', method: 'PATCH', payload: { task_email_mode: 'all' } });

  t.w.openForm(7);
  expect(t.$('#f_task_email_mode').checked).toBe(false);
  t.$('#f_task_email_mode').checked = true;
  n = t.calls.length;
  await t.w.saveForm();
  expect(t.calls.slice(n)[0]).toMatchObject({ endpoint: '/api/admin/users/7', method: 'PATCH', payload: { task_email_mode: 'digest' } });
});

test('edit: title, preferred name and Greet as load from the row and go back in the PATCH (lib/staffName)', async () => {
  const t = await boot([{ ...row(5, null), user_title: 'Mrs.', user_pname: null, user_name_style: 'formal' }, row(7, null)]);
  t.w.openForm(5);
  expect([t.$('#f_user_title').value, t.$('#f_user_pname').value, t.$('#f_user_name_style').value]).toEqual(['Mrs.', '', 'formal']);
  t.$('#f_user_pname').value = ' Shosh ';
  t.$('#f_user_name_style').value = 'preferred';
  const n = t.calls.length;
  await t.w.saveForm();
  expect(t.calls.slice(n)[0].payload).toMatchObject({ user_title: 'Mrs.', user_pname: 'Shosh', user_name_style: 'preferred' });
  t.w.openForm(7);   // nothing carries over from the last person
  expect([t.$('#f_user_title').value, t.$('#f_user_pname').value, t.$('#f_user_name_style').value]).toEqual(['', '', 'first']);
  t.w.openForm(null);
  expect([...t.w.document.querySelectorAll('.nameField')].map((e) => e.style.display)).toEqual(['none', 'none', 'none']);
});

test('add: the box is hidden and the create POST leaves the field out', async () => {
  const t = await boot([row(5, 'digest')]);
  t.w.openForm(5);
  t.w.openForm(null);
  expect(t.$('#taskModeWrap').style.display).toBe('none');
  expect(t.$('#f_task_email_mode').checked).toBe(false);
  t.$('#f_username').value = 'new'; t.$('#f_user_fname').value = 'N'; t.$('#f_user_lname').value = 'U'; t.$('#f_user_initials').value = 'NU';
  const n = t.calls.length;
  await t.w.saveForm();
  const post = t.calls.slice(n)[0];
  expect([post.endpoint, post.method]).toEqual(['/api/admin/users', 'POST']);
  for (const k of ['task_email_mode', 'user_title', 'user_pname', 'user_name_style']) expect(post.payload).not.toHaveProperty(k);
});
