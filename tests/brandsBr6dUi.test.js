/**
 * Brands BR6d — the two screens.
 *
 *   • public/automation/workflows.html, the Edit Workflow dialog: three boxes
 *     under "What a run is about" (the workflow's default_*_id_from keys).
 *     wfEdit, wfLinkKeysHtml and wfReadLinkKeys are lifted from the shipped
 *     inline script and run in jsdom; Swal is a stand-in that renders the
 *     dialog's html into the document and calls its preConfirm, so the boxes
 *     are read the way a click on Save reads them.
 *   • public/automation/automationsWidget.html, case mode: a workflow run tied
 *     to the case and to no contact reads "This case" in the Contact column.
 *
 * jsdom applies no CSS: nothing here is a claim about layout (the six-width
 * survey covers the dialog).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { JSDOM } = require('jsdom');

function inlineScript(file) {
  const html = fs.readFileSync(path.join(__dirname, '..', 'public', 'automation', file), 'utf8');
  return html.match(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/)[1];
}
function extract(src, name, kind = 'function') {
  let start = kind === 'const' ? src.indexOf(`const ${name} = `) : src.indexOf(`async function ${name}(`);
  if (start === -1 && kind !== 'const') start = src.indexOf(`function ${name}(`);
  if (start === -1) throw new Error(`${name} not found — did it get renamed?`);
  const open = kind === 'const' ? '[' : '{'; const close = kind === 'const' ? ']' : '}';
  let depth = 0;
  for (let i = src.indexOf(open, start); i < src.length; i++) {
    if (src[i] === open) depth++;
    else if (src[i] === close && --depth === 0) return src.slice(start, i + 1) + (kind === 'const' ? ';' : '');
  }
  throw new Error(`unbalanced ${name}`);
}

describe('the Edit Workflow dialog: what a run is about', () => {
  const SRC = inlineScript('workflows.html');
  const F = ['default_contact_id_from', 'default_case_id_from', 'default_appt_id_from'];

  /** Opens the dialog for `wf`, lets `fill` type into it, presses Save. → { sent, message, html } */
  async function save(wf, fill = () => {}) {
    const dom = new JSDOM('<!doctype html><body><div id="wf-canvas-title"></div><div id="dlg"></div></body>');
    const { document } = dom.window;
    const calls = []; let message = null; let html = null;
    const sandbox = {
      document, console,
      WF: { activeWf: { id: 5, name: 'Intake', description: '', active: 1, test_input: null, ...wf }, activeWfId: 5, workflows: [], showInactive: true, tab: 'edit', activeStepIdx: null, steps: [] },
      esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
      Swal: {
        showValidationMessage: (m) => { message = m; },
        fire: async (o) => {
          if (!o.preConfirm) return {};
          html = o.html;
          document.getElementById('dlg').innerHTML = o.html;
          fill(document);
          const value = o.preConfirm();
          return value === false ? {} : { value };
        },
      },
      api: async (url, method, body) => { calls.push({ url, method, body }); return { workflow: { ...sandbox.WF.activeWf, ...(body || {}) } }; },
      loadWorkflows: async () => {}, wfRenderWfMeta: () => {}, wfRenderTester: () => {},
    };
    vm.createContext(sandbox);
    vm.runInContext([extract(SRC, 'WF_LINK_KEYS', 'const'), extract(SRC, 'wfLinkKeysHtml'), extract(SRC, 'wfReadLinkKeys'), extract(SRC, 'wfEdit')].join('\n'), sandbox);
    await vm.runInContext('wfEdit()', sandbox);
    const put = calls.find((c) => c.method === 'PUT');
    return { sent: put ? put.body : null, url: put ? put.url : null, message, html, document };
  }

  test('three labelled boxes, each showing what the workflow holds', async () => {
    const { document } = await save({ default_contact_id_from: 'contact_id', default_case_id_from: null, default_appt_id_from: 'appt' });
    const boxes = [...document.querySelectorAll('#swal-wf-linkkeys input')];
    expect(boxes.map((b) => b.id)).toEqual(F.map((f) => `swal-wf-${f}`));
    expect(boxes.map((b) => b.value)).toEqual(['contact_id', '', 'appt']);
    expect(boxes.map((b) => document.querySelector(`label[for="${b.id}"]`).textContent)).toEqual(['Contact', 'Case', 'Appointment']);
    expect(boxes.map((b) => b.getAttribute('maxlength'))).toEqual(['100', '100', '100']);
    expect(document.getElementById('dlg').textContent).toContain('What a run is about');
  });

  test('Save sends the three keys beside the old fields: a name as typed (trimmed), a blank box as null', async () => {
    const { sent, url } = await save({ default_contact_id_from: 'contact_id' }, (doc) => {
      doc.getElementById('swal-wf-default_contact_id_from').value = '';
      doc.getElementById('swal-wf-default_case_id_from').value = '  case_id ';
      doc.getElementById('swal-wf-default_appt_id_from').value = 'apptId';
    });
    expect(url).toBe('/workflows/5');
    expect(sent).toEqual({ name: 'Intake', description: '', test_input: null, active: true,
      default_contact_id_from: null, default_case_id_from: 'case_id', default_appt_id_from: 'apptId' });
  });

  test('an untouched box is not sent at all — a rename never rewrites a key, even one the dialog would refuse to type', async () => {
    const { sent, message } = await save({ default_case_id_from: 'matter', default_contact_id_from: 'Contact ID' });
    expect(message).toBeNull();
    expect(sent).toEqual({ name: 'Intake', description: '', test_input: null, active: true });
    // a workflow row that came without the fields (an older server): blank boxes, nothing cleared
    const old = await save({});
    expect(old.sent).toEqual({ name: 'Intake', description: '', test_input: null, active: true });
    // retyping the same value is not a change either
    const same = await save({ default_case_id_from: 'matter' }, (doc) => { doc.getElementById('swal-wf-default_case_id_from').value = ' matter '; });
    expect(same.sent).not.toHaveProperty('default_case_id_from');
  });

  test.each([['case id'], ['{{case_id}}'], ['a.b'], ['1st'], ['x'.repeat(101)]])('a value that is not a field name (%s) is refused in the dialog, naming the box; nothing is sent', async (bad) => {
    const { sent, message } = await save({}, (doc) => { doc.getElementById('swal-wf-default_case_id_from').value = bad; });
    expect(sent).toBeNull();
    expect(message).toMatch(/^Case: a field name is letters, numbers and underscores/);
  });

  test('a stored key is written into the box as text, never as markup', async () => {
    const { document } = await save({ default_case_id_from: '"><img src=x onerror=1>' });
    expect(document.querySelector('#dlg img')).toBeNull();
    expect(document.getElementById('swal-wf-default_case_id_from').value).toBe('"><img src=x onerror=1>');
  });

  test('the dialog accepts exactly what the server accepts', () => {
    const route = fs.readFileSync(path.join(__dirname, '..', 'routes', 'workflows.js'), 'utf8');
    const RE = '/^[A-Za-z_][A-Za-z0-9_]{0,99}$/';
    expect(route).toContain(`return ${RE}.test(s) ? s : undefined;`);
    expect(extract(SRC, 'wfReadLinkKeys')).toContain(`!${RE}.test(raw)`);
  });
});

describe('the case page\'s Automations list: a run tied to the case itself', () => {
  const SRC = inlineScript('automationsWidget.html');
  function cell(row, { mode = 'case', caseId = 'AbC12xyz' } = {}) {
    const sandbox = { MODE: mode, CASE_ID: caseId, cseqEsc: (s) => String(s).replace(/</g, '&lt;') };
    vm.createContext(sandbox);
    vm.runInContext(extract(SRC, 'contactCellHtml'), sandbox);
    return vm.runInContext(`contactCellHtml(${JSON.stringify(row)})`, sandbox);
  }

  test('no contact, this case: "This case"', () => {
    expect(cell({ contact_id: null, contact_name: null, case_id: 'AbC12xyz' })).toBe('<td class="wcol-contact">This case</td>');
  });
  test('a contact is still the link it was, case-tied or not', () => {
    const want = '<td class="wcol-contact"><a href="#" onclick="openAutomationContact(77);return false">Pat Client</a></td>';
    expect(cell({ contact_id: 77, contact_name: 'Pat Client', case_id: 'AbC12xyz' })).toBe(want);
    expect(cell({ contact_id: 77, contact_name: 'Pat Client' })).toBe(want);
  });
  test('the case id compares without letter case, as the database does', () => {
    expect(cell({ contact_id: null, case_id: 'abc12XYZ' })).toBe('<td class="wcol-contact">This case</td>');
  });
  test('no contact and no case (a sequence row), or another case\'s id: the dash it was', () => {
    expect(cell({ contact_id: null })).toBe('<td class="wcol-contact">—</td>');
    expect(cell({ contact_id: null, case_id: 'OTHER001' })).toBe('<td class="wcol-contact">—</td>');
  });
  test('contact mode draws no cell', () => {
    expect(cell({ contact_id: null, case_id: 'AbC12xyz' }, { mode: 'contact' })).toBe('');
  });
});
