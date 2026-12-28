// tests/helpers/quillListBrowser.js
//
// The browser half of tests/quillListHtml.browser.test.js, in a child process (puppeteer-core is
// ESM-only: see tests/campaignDesigner.browser.test.js). stdin: { name: { before, after } }, HTML
// strings; stdout: one JSON line, what Chromium shows for each on a page with NO stylesheet.

'use strict';

const puppeteer = require('puppeteer-core');

const hard = setTimeout(() => { console.error('HARD DEADLINE'); process.exit(3); }, 60000);

// Runs in the page.
function look() {
  const items = [...document.querySelectorAll('li')].map((l) => ({
    type: getComputedStyle(l).listStyleType,
    display: getComputedStyle(l).display,
    left: l.getBoundingClientRect().left,
  }));
  return { text: document.body.innerText, all: document.body.textContent, items };
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const cases = JSON.parse(raw);
  const browser = await puppeteer.launch({ executablePath: process.env.PUPPETEER_EXECUTABLE_PATH, headless: true, args: ['--no-sandbox'] });
  const out = {};
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    await page.setRequestInterception(true);
    page.on('request', (r) => (/^(data|about):/.test(r.url()) ? r.continue() : r.abort()));
    const client = await page.createCDPSession();
    for (const [name, c] of Object.entries(cases)) {
      out[name] = {};
      for (const side of ['before', 'after']) {
        await page.setContent(`<!doctype html><meta charset="utf-8"><body>${c[side]}</body>`, { waitUntil: 'domcontentloaded' });
        const r = await page.evaluate(look);
        // What stands in front of each item, as Chromium tells a screen reader: "• ", "2. ".
        const { nodes } = await client.send('Accessibility.getFullAXTree');
        r.markers = nodes.filter((n) => n.role && n.role.value === 'ListMarker').map((n) => n.name && n.name.value);
        out[name][side] = r;
      }
    }
  } finally {
    await browser.close();
    clearTimeout(hard);
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

main().catch((err) => { console.error(err); process.exit(1); });
