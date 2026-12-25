// tests/apiKeysKeptScopes.test.js
//
/**
 * Tenancy T8d-3 lane D — opening "scopes" on a machine key and saving no
 * longer takes a scope off that the page has no box for.
 *
 * The Cloud Scheduler's key holds `tick.fanout` (lib/capabilities.js
 * MACHINE_KEY_SCOPES) beside its route scopes. The edit dialog rebuilt the
 * list from its capability boxes and route chips alone, and PATCH replaces the
 * whole list: one save removed the scope, and every tick then ran one tenant.
 *
 * WHAT IS LOCKED
 *   - routes/admin.apiKeys.js: the GET serves scope_vocabulary.machine_scopes
 *     from MACHINE_KEY_SCOPES (the page holds no copy); the PATCH refuses
 *     (409, nothing written, no audit row) a list that leaves out a
 *     machine-key scope the key holds, unless `remove` names it; `remove`
 *     that is not a list of strings is a 400; a key that holds none is edited
 *     as before. (The same on a real engine: tests/keyEditRenew.mysql.test.js.)
 *   - public/apikeys.html, driven through its rendered controls (the row's
 *     "scopes" button, the dialog's Save): the held scope is a fixed chip with
 *     no remove button, is in the body sent, and an edit beside it still
 *     lands; a name the server no longer knows is shown struck out and left
 *     off; a key with neither sends exactly what it sent before.
 *
 * No pool: the route's db is scripted, the page's apiSend is a recorder.
 * Run: npx jest tests/apiKeysKeptScopes.test.js
 */
'use strict';

process.env.JWT_SECRET = 'kept-scopes-t8d3d-test-secret';
process.env.SU_RATE_LIMIT_API_KEYS = '10000';

const fs = require('fs');
const path = require('path');
const http = require('http');
const express = require('express');
const jwt = require('jsonwebtoken');
const { JSDOM } = require('jsdom');

const { CAPABILITIES, MACHINE_KEY_SCOPES } = require('../lib/capabilities');
const { mintElevationToken } = require('../lib/auth.superuser');

const ROOT = path.join(__dirname, '..');
const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => { jest.spyOn(console, 'error').mockImplementation(() => {}); jest.spyOn(console, 'log').mockImplementation(() => {}); });
afterEach(() => jest.restoreAllMocks());

// ── the route ────────────────────────────────────────────────────────────────

/** api_keys as one row; every statement the PATCH path makes is scripted, anything else throws. */
function keyDb(scopes) {
  const row = { id: 3, label: 'Scheduler', scopes: scopes === null ? null : JSON.stringify(scopes), revoked_at: null, expires_at: null };
  const calls = [];
  return {
    row, calls,
    async query(sql, params = []) {
      const f = String(sql).replace(/\s+/g, ' ').trim();
      calls.push(f.slice(0, 60));
      if (f === 'SELECT scopes FROM api_keys WHERE id = ?') return [params[0] === row.id ? [{ scopes: row.scopes }] : [], []];
      if (/^SELECT .* FROM api_keys WHERE id = \?/.test(f)) return [params[0] === row.id ? [{ ...row }] : [], []];
      if (f.startsWith('UPDATE api_keys SET scopes = ?')) { row.scopes = params[0]; return [{ affectedRows: 1 }, []]; }
      if (/FROM api_keys ORDER BY id DESC/.test(f)) return [[{ ...row }], []];
      if (/FROM app_settings/.test(f)) return [[], []];
      if (/INTO admin_audit_log/.test(f)) return [{ insertId: 1 }, []];
      if (/FROM users/.test(f)) return [[{ user: 6, username: 'IT', user_auth: 'authorized', roles: 'su' }], []];
      throw new Error('unscripted: ' + f);
    },
  };
}

function suCall(db, method, urlPath, body) {
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { req.db = db; next(); });
  app.use(require('../routes/admin.apiKeys'));
  const token = jwt.sign({ sub: 6, username: 'IT', user_auth: 'authorized', roles: ['su'], aud: 'staff' }, process.env.JWT_SECRET);
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const payload = body === undefined ? null : JSON.stringify(body);
      const rq = http.request({ port: server.address().port, path: urlPath, method, timeout: 8000,
        headers: Object.assign({ authorization: 'Bearer ' + token, 'x-su-elevation': mintElevationToken(6) }, payload ? { 'content-type': 'application/json' } : {}) }, (res) => {
        let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => { server.close(); resolve({ status: res.statusCode, body: JSON.parse(d || '{}') }); });
      });
      rq.on('timeout', () => rq.destroy(new Error('timed out')));
      rq.on('error', (e) => { server.close(); reject(e); });
      if (payload) rq.write(payload);
      rq.end();
    });
  });
}
const stored = (db) => (db.row.scopes === null ? null : JSON.parse(db.row.scopes));
const wrote = (db) => db.calls.filter((c) => c.startsWith('UPDATE api_keys')).length;
const audited = (db) => db.calls.filter((c) => /INTO admin_audit_log/.test(c)).length;

describe('routes/admin.apiKeys.js', () => {
  const HELD = ['route:/process-jobs', 'tick.fanout'];

  test('GET: the vocabulary names the machine-key scopes, from lib/capabilities — the page keeps no copy', async () => {
    const r = await suCall(keyDb(HELD), 'GET', '/api/api-keys');
    expect(r.status).toBe(200);
    expect(r.body.scope_vocabulary.machine_scopes).toEqual(Object.entries(MACHINE_KEY_SCOPES).map(([name, v]) => ({ name, desc: v.desc })));
    expect(r.body.scope_vocabulary.machine_scopes.map((m) => m.name)).toContain('tick.fanout');
    expect(r.body.scope_vocabulary.capabilities).toEqual(Object.entries(CAPABILITIES).map(([name, v]) => ({ name, desc: v.desc })));
    const page = fs.readFileSync(path.join(ROOT, 'public', 'apikeys.html'), 'utf8');
    for (const name of Object.keys(MACHINE_KEY_SCOPES)) expect(page).not.toContain(name);
  });

  test('PATCH leaving a held machine-key scope out: 409, nothing written, nothing audited', async () => {
    const db = keyDb(HELD);
    const r = await suCall(db, 'PATCH', '/api/api-keys/3', { scopes: ['route:/process-jobs', 'firm.settings'] });
    expect([r.status, r.body]).toEqual([409, { status: 'error', message: 'this key holds tick.fanout, and the list sent leaves it out — nothing was changed. Send it back in scopes to keep it, or name it in remove to take it off' }]);
    expect([stored(db), wrote(db), audited(db)]).toEqual([HELD, 0, 0]);
  });

  test.each([['a string', 'tick.fanout'], ['a list holding a number', [0]], ['a list holding a list', [['tick.fanout']]], ['an object', { 0: 'tick.fanout' }], ['null', null]])(
    'remove as %s: 400 before anything is read', async (_n, remove) => {
      const db = keyDb(HELD);
      const r = await suCall(db, 'PATCH', '/api/api-keys/3', { scopes: ['route:/process-jobs'], remove });
      expect([r.status, r.body.message]).toEqual([400, 'remove must be a list of scope names']);
      expect([db.calls.filter((c) => /api_keys/.test(c)), wrote(db)]).toEqual([[], 0]);
    });

  test('remove naming something else does not cover it; sent back it stays; named, it goes', async () => {
    const db = keyDb(HELD);
    expect((await suCall(db, 'PATCH', '/api/api-keys/3', { scopes: ['route:/process-jobs'], remove: ['firm.settings'] })).status).toBe(409);
    let r = await suCall(db, 'PATCH', '/api/api-keys/3', { scopes: ['route:/api/cases', 'tick.fanout'] });
    expect([r.status, r.body.after]).toEqual([200, { scopes: ['route:/api/cases', 'tick.fanout'] }]);
    expect(stored(db)).toEqual(['route:/api/cases', 'tick.fanout']);
    r = await suCall(db, 'PATCH', '/api/api-keys/3', { scopes: ['route:/api/cases'], remove: ['tick.fanout'] });
    expect([r.status, r.body.before, r.body.after]).toEqual([200, { scopes: ['route:/api/cases', 'tick.fanout'] }, { scopes: ['route:/api/cases'] }]);
    expect(stored(db)).toEqual(['route:/api/cases']);
  });

  test.each([
    ['holds routes and capabilities only', ['route:/process-jobs', 'firm.settings']],
    ['is unscoped (NULL)', null],
    ['holds a name no longer valid', ['route:/process-jobs', 'temp.ringcentral']],
  ])('a key that %s is edited as it always was', async (_n, held) => {
    const db = keyDb(held);
    const r = await suCall(db, 'PATCH', '/api/api-keys/3', { scopes: ['route:/api/cases'] });
    expect([r.status, r.body.after, stored(db)]).toEqual([200, { scopes: ['route:/api/cases'] }, ['route:/api/cases']]);
  });

  test('what setScopes refuses is still its refusal: no list, a bad scope, a missing key', async () => {
    // …and a list that is refused for what it asks never reads the key: the list is validated before the guard's read
    for (const body of [{}, { scopes: 'tick.fanout' }, { scopes: ['tick.fanout', 'nope'] }, { scopes: ['sql.ro'] }, { scopes: [7] }, { scopes: ['nope'], remove: ['tick.fanout'] }]) {
      const db = keyDb(HELD);
      const r = await suCall(db, 'PATCH', '/api/api-keys/3', body);
      expect([JSON.stringify(body), r.status, db.calls.filter((c) => /api_keys/.test(c))]).toEqual([JSON.stringify(body), 400, []]);
    }
    expect((await suCall(keyDb(HELD), 'PATCH', '/api/api-keys/4', { scopes: ['route:/process-jobs'] })).status).toBe(404);
  });
});

// ── the page ─────────────────────────────────────────────────────────────────

function boot(keys, { vocabulary } = {}) {
  const html = fs.readFileSync(path.join(ROOT, 'public', 'apikeys.html'), 'utf8');
  const sent = [];
  const dom = new JSDOM(html, {
    runScripts: 'dangerously',
    beforeParse(w) {
      w.alert = (m) => sent.push({ alert: m });
      w.confirm = () => true;
      w.apiSend = async (url, method, body) => {
        sent.push({ url, method, body });
        if (method === 'GET' && url === '/api/api-keys') {
          return { status: 'success', keys, internal: { rotated: true }, scope_vocabulary: vocabulary || {
            capabilities: Object.entries(CAPABILITIES).map(([name, v]) => ({ name, desc: v.desc })),
            route_families: ['/api/cases', '/process-jobs'],
            machine_scopes: Object.entries(MACHINE_KEY_SCOPES).map(([name, v]) => ({ name, desc: v.desc })),
          } };
        }
        if (method === 'PATCH') return { status: 'success', after: { scopes: body.scopes } };
        return { status: 'success' };
      };
    },
  });
  return { w: dom.window, d: dom.window.document, sent };
}
const rowOf = (d, id) => [...d.querySelectorAll('#keysTbody tr')].find((tr) => tr.cells[0].textContent.trim() === String(id));
const click = (w, el) => el.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true }));
async function openOn(keys, id, opts) {
  const page = boot(keys, opts);
  await flush(); await flush();
  click(page.w, rowOf(page.d, id).querySelector('.edit-btn'));
  return page;
}
const save = async (page) => { click(page.w, page.d.getElementById('dlgOk')); await flush(); await flush(); return page.sent.find((s) => s.method === 'PATCH'); };

describe('public/apikeys.html — the scopes dialog', () => {
  test('the fixed chip escapes the scope name and its description (both come from the server)', async () => {
    const NAME = 'odd<b id="inj1">scope', DESC = 'x"><i id="inj2">y';
    const { d } = await openOn([{ id: 4, key_prefix: 'yck_X', label: 'Odd', scopes: [NAME], expires_at: null }], 4, {
      vocabulary: { capabilities: [], route_families: [], machine_scopes: [{ name: NAME, desc: DESC }] },
    });
    const chip = d.querySelector('#e-keptScopes .chip-fixed');
    expect([chip.textContent, chip.getAttribute('title'), chip.children.length]).toEqual([NAME, DESC, 0]);
    expect([d.getElementById('inj1'), d.getElementById('inj2')]).toEqual([null, null]);
  });

  const sched = { id: 3, key_prefix: 'yck_S', label: 'Scheduler', scopes: ['route:/process-jobs', 'tick.fanout', 'firm.settings'], expires_at: null };

  test('a held machine-key scope is a fixed chip — no box, no remove button — and says it is kept', async () => {
    const { d } = await openOn([sched], 3);
    const kept = d.querySelectorAll('#e-keptScopes .chip');
    expect([...kept].map((c) => c.textContent)).toEqual(['tick.fanout']);
    expect(kept[0].querySelector('button')).toBeNull();
    expect(kept[0].getAttribute('title')).toBe(MACHINE_KEY_SCOPES['tick.fanout'].desc);
    expect(d.getElementById('e-keptScopes').textContent).toMatch(/Kept as they are:.*they stay on the key when you save\./s);
    expect([...d.querySelectorAll('.ecap-box')].some((b) => b.value === 'tick.fanout')).toBe(false);
    expect([...d.querySelectorAll('#e-routeChips .chip')].map((c) => c.firstChild.textContent)).toEqual(['route:/process-jobs']);
    expect(d.getElementById('e-goneScopes')).toBeNull();
  });

  test('Save with nothing touched sends the key\'s own list back, the kept scope in it', async () => {
    const page = await openOn([sched], 3);
    expect(await save(page)).toEqual({ url: '/api/api-keys/3', method: 'PATCH', body: { scopes: ['route:/process-jobs', 'firm.settings', 'tick.fanout'] } });
  });

  test('an edit beside it lands and the kept scope rides along: a box unticked, a route removed and another added', async () => {
    const page = await openOn([sched], 3);
    const { w, d } = page;
    const box = [...d.querySelectorAll('.ecap-box')].find((b) => b.value === 'firm.settings');
    click(w, box);
    expect(box.checked).toBe(false);
    click(w, d.querySelector('#e-routeChips .chip button'));
    d.getElementById('e-routeFamily').value = '/api/cases';
    click(w, d.querySelector('#e-routeFamily + button'));
    expect((await save(page)).body).toEqual({ scopes: ['route:/api/cases', 'tick.fanout'] });
  });

  test('a key holding ONLY the machine scope can be saved (the list is not empty)', async () => {
    const page = await openOn([{ ...sched, scopes: ['tick.fanout'] }], 3);
    expect((await save(page)).body).toEqual({ scopes: ['tick.fanout'] });
    expect(page.sent.some((s) => s.alert)).toBe(false);
  });

  test('a name the server no longer knows is shown struck out and left off the save', async () => {
    const page = await openOn([{ ...sched, scopes: ['route:/process-jobs', 'temp.ringcentral', 'tick.fanout'] }], 3);
    const gone = page.d.querySelectorAll('#e-goneScopes .chip-gone');
    expect([...gone].map((c) => c.textContent)).toEqual(['temp.ringcentral']);
    expect(page.d.getElementById('e-goneScopes').textContent).toMatch(/No longer valid:.*Saving leaves these off the key\./s);
    expect((await save(page)).body).toEqual({ scopes: ['route:/process-jobs', 'tick.fanout'] });
  });

  test('a scope name is text, never markup', async () => {
    const page = await openOn([{ ...sched, scopes: ['route:/process-jobs', '<img src=x onerror=1>'] }], 3);
    expect(page.d.querySelector('#e-goneScopes img')).toBeNull();
    expect(page.d.querySelector('#e-goneScopes .chip-gone').textContent).toBe('<img src=x onerror=1>');
  });

  test('a key with neither: no extra rows, and the body is what it always was', async () => {
    const page = await openOn([{ ...sched, scopes: ['route:/process-jobs', 'firm.settings'] }], 3);
    expect([page.d.getElementById('e-keptScopes'), page.d.getElementById('e-goneScopes')]).toEqual([null, null]);
    expect((await save(page)).body).toEqual({ scopes: ['route:/process-jobs', 'firm.settings'] });
  });

  test('opening a second key forgets the first one\'s kept scope', async () => {
    const other = { id: 4, key_prefix: 'yck_P', label: 'Pabbly', scopes: ['route:/api/cases'], expires_at: null };
    const page = await openOn([sched, other], 3);
    click(page.w, rowOf(page.d, 4).querySelector('.edit-btn'));
    expect(page.d.getElementById('e-keptScopes')).toBeNull();
    expect((await save(page)).body).toEqual({ scopes: ['route:/api/cases'] });
  });

  test('the create form never sends a kept scope', async () => {
    const page = await openOn([sched], 3);
    expect(page.w.pickedScopes()).toEqual([]);
    expect(page.w.pickedScopes('edit')).toEqual(['route:/process-jobs', 'firm.settings', 'tick.fanout']);
  });

  test('an older server (no machine_scopes in the vocabulary): the scope is shown as not offered and left off — the route\'s 409 is then the guard', async () => {
    const page = await openOn([sched], 3, { vocabulary: { capabilities: Object.entries(CAPABILITIES).map(([name, v]) => ({ name, desc: v.desc })), route_families: [] } });
    expect([...page.d.querySelectorAll('#e-goneScopes .chip-gone')].map((c) => c.textContent)).toEqual(['tick.fanout']);
    expect((await save(page)).body).toEqual({ scopes: ['route:/process-jobs', 'firm.settings'] });
  });
});
