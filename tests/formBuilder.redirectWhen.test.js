/**
 * Form Builder — external.postSubmit.redirectWhen (2026-12-02, the
 * feedback-survey port). public/formBuilder.html under jsdom.
 *
 * The Settings tab's External rendering group offers "Redirect only when" —
 * the shared condition editor (condGroup) writing PS.redirectWhen — once a
 * redirect is set. Locks:
 *   - the editor appears only beside a redirect, and adding a condition
 *     writes the showWhen-shaped object and REDRAWS THE SETTINGS TAB (condGroup
 *     used to redraw the inspector only, which would leave this panel stale);
 *   - field rename cascades into the condition, field delete removes it (the
 *     server 400s on a dangling target at the next save);
 *   - clearing the redirect drops redirectWhen (pair rule — the server refuses
 *     redirectWhen without redirect);
 *   - a stored redirectWhen round-trips untouched through an unrelated edit.
 *
 *   npx jest tests/formBuilder.redirectWhen.test.js
 */

const fs   = require('fs');
const path = require('path');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/formBuilder.html'), 'utf8');
const svc  = require(path.join(ROOT, 'services/formTemplateService.js'));

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const DOMS = [];
afterAll(() => DOMS.forEach(d => { try { d.window.close(); } catch (_) {} }));

function makeDraft(postSubmit) {
  return {
    toggle: false,
    sections: [
      { rows: [{ fields: [
        { name: 'rating', type: 'radio', options: ['1', '2', '3', '4', '5'] },
        { name: 'review', type: 'radio', options: ['YES', 'NO'] },
        { name: 'comments', type: 'textarea' },
      ] }] },
    ],
    external: { badLink: 'degrade', postSubmit },
  };
}

function bootBuilder(draft) {
  const ROW = {
    id: 1, form_key: 'fb_builder', title: 'Feedback builder', link_type: 'case',
    schema_version: 1, published_at: null, definition: null, draft_definition: draft,
  };
  const putBodies = [];
  const dom = new JSDOM(HTML, {
    url: 'https://app.4lsg.com/formBuilder.html?id=1',
    runScripts: 'dangerously',
    beforeParse(window) {
      window.apiSend = async (url, method, body) => {
        if (method === 'GET' && url === '/api/form-templates/1') {
          return { status: 'success', template: JSON.parse(JSON.stringify(ROW)) };
        }
        if (method === 'PUT' && url === '/api/form-templates/1') {
          putBodies.push(JSON.parse(JSON.stringify(body)));
          const t = JSON.parse(JSON.stringify(ROW));
          if (body.draft_definition) t.draft_definition = body.draft_definition;
          return { status: 'success', template: t };
        }
        throw new Error('unexpected apiSend ' + method + ' ' + url);
      };
    },
  });
  DOMS.push(dom);
  return { dom, win: dom.window, doc: dom.window.document, putBodies };
}

async function ready(p) {
  for (let i = 0; i < 100; i++) {
    if (p.win.FB && p.win.FB.model) return p;
    await sleep(20);
  }
  throw new Error('builder never initialized');
}

const groupByTitle = (doc, title) => [...doc.querySelectorAll('#settingsPane .ins-group')]
  .find(g => g.querySelector(':scope > .gtitle') && g.querySelector(':scope > .gtitle').textContent === title);
const settingsProp = (doc, label) => [...doc.querySelectorAll('#settingsPane .prop')]
  .find(pr => pr.querySelector('label') && pr.querySelector('label').textContent === label);
const fire = (win, el, type) => el.dispatchEvent(new win.Event(type, { bubbles: true }));
const PS = (win) => win.FB.model.external.postSubmit;

describe('builder: Redirect only when (postSubmit.redirectWhen)', () => {
  test('hidden without a redirect; shown beside one; Add writes a condition and redraws the Settings tab', async () => {
    const p1 = await ready(bootBuilder(makeDraft({ message: 'thanks' })));
    p1.win.showTab('settings');
    expect(groupByTitle(p1.doc, 'Redirect only when')).toBeUndefined();

    const p = await ready(bootBuilder(makeDraft({ message: 'thanks', redirect: 'https://g.page/r/x/review' })));
    p.win.showTab('settings');
    const g = groupByTitle(p.doc, 'Redirect only when');
    expect(g).toBeDefined();
    const add = [...g.querySelectorAll('button')].find(b => b.textContent === '+ Add redirect condition');
    expect(add).toBeDefined();
    add.click();
    expect(PS(p.win).redirectWhen).toEqual({ field: 'rating', op: 'eq', value: '' });
    // Redrawn in place: the group now shows the condition editor, not the Add button.
    const g2 = groupByTitle(p.doc, 'Redirect only when');
    expect(g2).toBeDefined();
    expect([...g2.querySelectorAll('button')].map(b => b.textContent)).toContain('+ AND condition');
    expect(g2.querySelector('select')).not.toBeNull();     // "When field"
  });

  test('field rename cascades into redirectWhen; deleting the field removes only its condition', async () => {
    const draft = makeDraft({ redirect: 'https://g.page/r/x/review', redirectWhen: [
      { field: 'review', op: 'eq', value: 'YES' }, { field: 'rating', op: 'in', value: ['4', '5'] }] });
    const p = await ready(bootBuilder(draft));
    const { win } = p;
    const review = win.FB.model.sections[0].rows[0].fields[1];
    win.FB.ops.renameField(review, 'google_review');
    expect(PS(win).redirectWhen[0].field).toBe('google_review');
    expect(PS(win).redirectWhen[1].field).toBe('rating');

    win.select({ t: 'field', si: 0, ri: 0, fi: 0 });       // rating
    win.confirm = () => true;
    await win.FB.ops.deleteSelected();
    expect(PS(win).redirectWhen).toEqual({ field: 'google_review', op: 'eq', value: 'YES' });   // array collapsed
    expect(() => svc.validateDefinition(win.FB.model)).not.toThrow();
  });

  test('clearing the redirect drops redirectWhen (pair rule) and the editor', async () => {
    const p = await ready(bootBuilder(makeDraft({ message: 'x', redirect: '/p/thanks',
      redirectWhen: { field: 'review', op: 'eq', value: 'YES' } })));
    p.win.showTab('settings');
    const input = settingsProp(p.doc, 'Redirect after submit (redirect)').querySelector('input');
    input.value = ''; fire(p.win, input, 'input');
    await sleep(10);
    expect('redirect' in PS(p.win)).toBe(false);
    expect('redirectWhen' in PS(p.win)).toBe(false);
    expect(groupByTitle(p.doc, 'Redirect only when')).toBeUndefined();
    expect(() => svc.validateDefinition(p.win.FB.model)).not.toThrow();
  });

  test('a stored redirectWhen round-trips byte-identically through an unrelated settings edit', async () => {
    const rw = [{ field: 'review', op: 'eq', value: 'YES' }, { field: 'rating', op: 'in', value: ['4', '5'] }];
    const p = await ready(bootBuilder(makeDraft({ message: 'x', redirect: 'https://g.page/r/x/review', redirectWhen: rw })));
    p.win.showTab('settings');
    const msg = settingsProp(p.doc, 'Thank-you message').querySelector('textarea');
    msg.value = 'Thank you!'; fire(p.win, msg, 'input');
    expect(PS(p.win).message).toBe('Thank you!');
    expect(PS(p.win).redirectWhen).toEqual(rw);
  });
});
