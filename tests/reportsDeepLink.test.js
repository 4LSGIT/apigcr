'use strict';
/**
 * tests/reportsDeepLink.test.js
 *
 * A16 — the Reports pane's narrow deep-link bridge (`report~<digits>` in the
 * workspace URL's rest). The grammar is `report~<digits>` and nothing else:
 * the id is handed to openReport (the same read a click on the report's card
 * does) and a cold pane takes the rest the shell held. Casey v1's shell
 * navigation and its readiness handshake went at Casey v2 S6d (2026-11-30).
 * Functions run straight out of the page's own source.
 */

const fs = require('fs');
const path = require('path');

const reportsHtml = fs.readFileSync(path.join(__dirname, '..', 'public', 'reports.html'), 'utf8');

function fnSrc(src, name) {
  const start = src.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`function ${name} not found`);
  let depth = 0;
  for (let i = src.indexOf('{', start); i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i + 1);
  }
  throw new Error(`${name} unbalanced`);
}

function bridge({ openReport }) {
  const window = {};
  // eslint-disable-next-line no-new-func
  const open = new Function('openReport', 'window', `${fnSrc(reportsHtml, 'ycAssistantOpenDestination')}\nreturn ycAssistantOpenDestination;`)(openReport, window);
  return { open };
}

describe('the Reports deep-link bridge', () => {
  test('report~<id> opens that report on the run panel; a failed open is swallowed (openReport shows its own dialog)', async () => {
    const openReport = jest.fn().mockResolvedValue();
    const { open } = bridge({ openReport });
    expect(open('report~21')).toBe(true);
    expect(openReport).toHaveBeenCalledWith(21);
    const failing = jest.fn(() => Promise.reject(new Error('404')));
    expect(bridge({ openReport: failing }).open('report~99')).toBe(true);
    await new Promise((r) => setImmediate(r));
    expect(failing).toHaveBeenCalledWith(99);
    expect(reportsHtml).not.toContain('ycAssistantChildReady');
  });

  test.each(['', 'report', 'report~', 'report~abc', 'report~1~x', 'workflows~3', 'report~12345678901', null, undefined, 'report~-1'])(
    'anything but report~<digits> is refused (%p)', (rest) => {
      const openReport = jest.fn().mockResolvedValue();
      const { open } = bridge({ openReport });
      expect(open(rest)).toBe(false);
      expect(openReport).not.toHaveBeenCalled();
    });

  test('a cold pane takes the held rest at boot; no warm bridge is exposed any more (S6d-1)', () => {
    const init = fnSrc(reportsHtml, 'init');
    expect(init).toContain('ycSubTab.leaf.take()');
    expect(init).toContain('ycAssistantOpenDestination(held)');
    expect(reportsHtml).not.toContain('window.ycAssistantOpenDestination');
    expect(reportsHtml).toContain('<script src="/js/ycSubTab.js"></script>');
  });

});
