/**
 * Automation credential security S4 (2026-12-25) — a credential picker keeps a
 * credential that is not in its list.
 *
 * GET /api/credentials no longer lists every credential to every login
 * (system-only ones are in no picker's list), and a credential can be deleted.
 * Each editor built its <select> from the list alone, so a step holding an
 * unlisted credential rendered "— none —" and the next save REMOVED the
 * credential — the step then sent its request with no authentication.
 *
 * The seven editors are large panes with no shared harness, so this runs the
 * SHIPPED expression itself: the statement that builds the options is cut out
 * of each page by its own text and evaluated with the names it reads. A cut
 * that no longer finds its statement fails the test (it never passes empty).
 * The options are parsed by jsdom, which is how a browser picks the selected
 * one: the LAST option carrying `selected`.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', 'automation', f), 'utf8');
const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function cut(src, start, end, nth = 1) {
  let i = -1;
  for (let n = 0; n < nth; n++) { i = src.indexOf(start, i + 1); if (i < 0) throw new Error('start not found: ' + start); }
  const j = src.indexOf(end, i);
  if (j < 0) throw new Error('end not found: ' + end);
  return src.slice(i, j + end.length);
}
function fnSrc(src, name) {
  const i = src.indexOf(`function ${name}(`);
  if (i < 0) throw new Error('function not found: ' + name);
  const j = src.indexOf('\n}\n', i);
  return src.slice(i, j + 3);
}

const LIST = [{ id: 3, name: 'Listed', type: 'bearer' }, { id: 4, name: 'Other', type: 'api_key' }];
const LOADING_END = 'loading credentials…</option>`;';

// name → (stored credential id, list) → the options' HTML
const EDITORS = {
  'workflows.html': (cur, list) => {
    const src = read('workflows.html');
    const stmt = cut(src, 'const credOpts = CREDENTIALS.loaded', LOADING_END);
    return new Function('esc', 'CREDENTIALS', 'curCred', `${fnSrc(src, 'wfUnlistedCredOption')}\n${stmt}\nreturn credOpts;`)(
      esc, { loaded: true, list }, cur == null ? '' : String(cur));
  },
  'sequences.html': (cur, list) => {
    const stmt = cut(read('sequences.html'), 'const credOpts = SEQ_CREDENTIALS.loaded', LOADING_END);
    return new Function('esc', 'SEQ_CREDENTIALS', 'curCred', `${stmt}\nreturn credOpts;`)(esc, { loaded: true, list }, cur == null ? '' : String(cur));
  },
  'scheduledJobs.html (edit)': (cur, list) => {
    const stmt = cut(read('scheduledJobs.html'), 'const credOpts = CREDENTIALS.loaded', LOADING_END, 2);   // 1st is the New-job form: nothing stored
    return new Function('esc', 'CREDENTIALS', 'curCred', `${stmt}\nreturn credOpts;`)(esc, { loaded: true, list }, cur == null ? '' : String(cur));
  },
  'hooks.html': (cur, list) => {
    const stmt = cut(read('hooks.html'), 'const credOpts = credentials.map(', ": '');");
    return '<option value="">None</option>' + new Function('esc', 'credentials', 't', `${stmt}\nreturn credOpts;`)(esc, list, { credential_id: cur });
  },
  'emailIngest.html': (cur, list) => {
    const stmt = cut(read('emailIngest.html'), 'const credOpts = (t.credentials || []).map(', ": '');");
    return '<option value="">None</option>' + new Function('esc', 't', 'cfg', `${stmt}\nreturn credOpts;`)(esc, { credentials: list }, { credential_id: cur });
  },
  'phoneIngest.html': (cur, list) => {
    const stmt = cut(read('phoneIngest.html'), 'const credOpts = (t.credentials || []).map(', ": '');");
    return '<option value="">None</option>' + new Function('esc', 't', 'cfg', `${stmt}\nreturn credOpts;`)(esc, { credentials: list }, { credential_id: cur });
  },
  'triggers.html': (cur, list) => {
    const piece = cut(read('triggers.html'), '<option value="">— none —</option>${meta.targets.credentials.map(', "(not in your list)</option>` : ''}");
    return new Function('esc', 'meta', 'cfg', 'return `' + piece + '`;')(esc, { targets: { credentials: list } }, { credential_id: cur });
  },
};

// The API Tester builds its <select> in the DOM, not as a string: its own
// setCredentialValue is cut out and run on a select holding the listed options,
// and what comes back is that select's options as HTML, so the same four tests
// read it. Every place the page fills the select goes through that function.
EDITORS['apiTester.html'] = (cur, list) => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'apiTester.html'), 'utf8');
  const dom = new JSDOM(`<!DOCTYPE html><select id="credential"><option value="">(none)</option>${list.map((c) => `<option value="${c.id}">${esc(c.name)}</option>`).join('')}</select>`);
  const { document } = dom.window;
  const sel = document.getElementById('credential');
  const setCredentialValue = new Function('$', 'document', `${fnSrc(src, 'setCredentialValue')}\nreturn setCredentialValue;`)((id) => document.getElementById(id), document);
  setCredentialValue(77);                 // an earlier unlisted one must not pile up
  setCredentialValue(cur);
  // the DOM cannot be injected through value / textContent; written back out escaped
  const html = Array.from(sel.options).map((o) => `<option value="${esc(o.value)}"${o.selected ? ' selected' : ''}>${esc(o.textContent)}</option>`).join('');
  dom.window.close();
  return html;
};

function selected(html) {
  const dom = new JSDOM(`<!DOCTYPE html><select id="s">${html}</select>`);
  const sel = dom.window.document.getElementById('s');
  const out = { value: sel.value, text: sel.options[sel.selectedIndex].textContent, count: sel.options.length };
  dom.window.close();
  return out;
}

describe.each(Object.keys(EDITORS))('%s — the credential picker', (name) => {
  const render = EDITORS[name];

  test('a stored credential that is not in the list stays selected, by its id', () => {
    for (const cur of [9, '9']) {
      const s = selected(render(cur, LIST));
      expect(s.value).toBe('9');
      expect(s.text).toBe('Credential #9 (not in your list)');
      expect(s.count).toBe(LIST.length + 2);
    }
    // an empty list (a login the server tells nothing) is the same case
    expect(selected(render(9, []))).toEqual({ value: '9', text: 'Credential #9 (not in your list)', count: 2 });
  });

  test('a listed credential is selected by name, with no extra option', () => {
    for (const cur of [4, '4']) {
      const s = selected(render(cur, LIST));
      expect(s.value).toBe('4');
      expect(s.text).toMatch(/^Other/);
      expect(s.count).toBe(LIST.length + 1);
    }
  });

  test('no stored credential: "none" is selected and nothing is added', () => {
    for (const cur of [null, undefined, '']) {
      const s = selected(render(cur, LIST));
      expect(s.value).toBe('');
      expect(s.count).toBe(LIST.length + 1);
    }
  });

  test('the stored value is escaped into the option', () => {
    const html = render('9"><img src=x onerror=1>', LIST);
    expect(html).not.toMatch(/<img/);
  });
});

describe('apiTester.html — every fill of the credential select keeps an unlisted id', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'public', 'apiTester.html'), 'utf8');
  test('nothing assigns the select\'s value but setCredentialValue', () => {
    expect(src).not.toMatch(/\$\("credential"\)\.value\s*=[^=]/);
    expect(fnSrc(src, 'setCredentialValue')).toContain('sel.value = v;');
  });
  test('a saved request, a history entry and a reload of the list all go through it', () => {
    expect(fnSrc(src, 'populatePanel')).toContain('setCredentialValue(row.credential_id);');
    expect(src).toContain('setCredentialValue(details.credential_id);');
    expect(fnSrc(src, 'loadCredentials')).toMatch(/const keep = sel\.value;[\s\S]+setCredentialValue\(keep\);/);
  });
});
