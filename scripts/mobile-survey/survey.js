#!/usr/bin/env node
// scripts/mobile-survey/survey.js
//
// Boots the REAL shell (public/index.html) against the mock origin in
// server.js, at phone widths, and walks every surface it hosts:
//
//   tabs     every sidebar tab
//   panels   every More Features / Admin panel ([data-target] tiles)
//   files    a case file and a contact file, every one of their tabs
//   dialogs  the shell-level form dialogs (new client/case/appt/event, …)
//
// For each one it records HORIZONTAL OVERFLOW — the shell document, the pane
// document, any visible nested frame, and an open SweetAlert popup; in each
// document, also any visible element cut off at the right edge while the
// document itself fits (position:fixed chrome) — plus a screenshot and any page
// errors (puppeteer's pageerror AND window error / unhandledrejection in every
// frame). Exit code 1 if anything overflows, so it can gate a UI change. It does
// NOT judge looks; read the screenshots for that.
//
//   node scripts/mobile-survey/survey.js [options]
//     --widths 320,375,414   viewport widths (default 375)
//     --only tabs,panels,files,dialogs
//     --out DIR              screenshots + report.json (default
//                            $TMPDIR/yc-mobile-survey)
//     --fail-on-errors       page errors also fail the run
//
// Needs Chrome/Chromium: PUPPETEER_EXECUTABLE_PATH, else the usual install
// locations (see findChrome). puppeteer-core is already a dependency.

'use strict';

const fs        = require('fs');
const os        = require('os');
const path      = require('path');
const puppeteer = require('puppeteer-core');
const { start, fakeJwt } = require('./server');

// ── args ────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const arg = (name, dflt) => {
  const i = argv.indexOf('--' + name);
  return i === -1 ? dflt : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : true);
};
const WIDTHS = String(arg('widths', '375')).split(',').map(Number).filter(Boolean);
const ONLY   = new Set(String(arg('only', 'tabs,panels,files,dialogs')).split(','));
const OUT    = arg('out', path.join(os.tmpdir(), 'yc-mobile-survey'));
const FAIL_ON_ERRORS = !!arg('fail-on-errors', false);

function findChrome() {
  const candidates = [
    process.env.PUPPETEER_EXECUTABLE_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome',
  ].filter(Boolean);
  const hit = candidates.find((p) => { try { return fs.existsSync(p); } catch (_) { return false; } });
  if (!hit) {
    console.error('No Chrome found. Set PUPPETEER_EXECUTABLE_PATH. Looked at:\n  ' + candidates.join('\n  '));
    process.exit(2);
  }
  return hit;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── measurement (runs inside a document) ───────────────────────────────────
// docW > clientW means the document scrolls sideways. The offenders are the
// OUTERMOST elements past the right edge — anything inside a scroll box (or
// already counted through its parent) is skipped, so the list names the
// element to fix rather than its 200 descendants.
// `seen` is the subset a user would see cut off at the edge. It fails a
// surface even when the document FITS: a position:fixed element never widens
// the document, so the shell header clipped Log Out at 769-1150px while docW
// said ok (H1, Oct 2026). Left out of `seen`: an element not rendered visible
// (checkVisibility — display, visibility, opacity 0, on it or an ancestor),
// and one PARKED off-screen on purpose — positioned (absolute/fixed) or
// transformed, and lying wholly past the right edge, the way an off-canvas
// drawer or a hidden toast waits. Zero-size and clipped-by-an-ancestor
// elements are skipped for both lists, as before.
function measureDoc() {
  const w = document.documentElement.clientWidth;
  const offenders = [], seen = [];
  for (const el of document.body ? document.body.querySelectorAll('*') : []) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const r = el.getBoundingClientRect();
    if ((!r.width && !r.height) || r.right <= w + 1) continue;
    let a = el.parentElement, skip = false;
    while (a && a !== document.body) {
      if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(a).overflowX)) { skip = true; break; }
      if (a.getBoundingClientRect().right > w + 1) { skip = true; break; }
      a = a.parentElement;
    }
    if (skip) continue;
    const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/)[0] : '';
    const name = `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${cls}`;
    offenders.push(`${name} (${Math.round(r.width)}px)`);
    const parked = r.left >= w - 1 && (/^(absolute|fixed)$/.test(cs.position) || cs.transform !== 'none' || cs.translate !== 'none');
    if (!parked && el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
      seen.push(`${name} (${Math.round(r.width)}px, right ${Math.round(r.right)})`);
    }
  }
  return { docW: document.documentElement.scrollWidth, clientW: w, offenders: offenders.slice(0, 6), seen: seen.slice(0, 6) };
}

// The code of the two "requests that ask for an OK" states (dialog:code-box:confirms, and — as the code of
// fixtures/api/code-box/snippets/9003.json, which tests/codeBoxSealed.test.js holds to this text —
// dialog:snippet-confirms). The mock answers 428 to the address until the request carries a confirmation.
const CONFIRM_RUN_CODE = [
  'const to = "/api/survey/outside-send?to=a.long.unbroken.address.that.must.wrap.inside.the.record.at.every.width@example.test&n=";',
  'const out = [];',
  'for (const n of [1, 2]) {',
  '  try { await apiSend(to + n, "POST", { subject: "Made up" }); out.push("request " + n + " was answered"); }',
  '  catch (e) { out.push("request " + n + ": " + e.message); }',
  '}',
  'console.log("Request 1: sent. The server answered OK.");',
  'return out;',
].join('\n');

// Answers the sealed run's two confirmations as a person would — "Send it" on the first once it is live, "Don't
// send" on the second — and waits for the run's final status. → true only when the page then shows what the state
// is for: the record's two rows (sent, then not sent) and the count on the status line. Every wait is bounded.
async function answerConfirms(page, statusSel) {
  const up = (n) => page.waitForFunction((n) => {
    const note = document.querySelector('#ycSealedConfirm .ysc-note');
    return !!note && note.textContent.indexOf('Confirmation ' + n + ' of') !== -1;
  }, { timeout: 10000, polling: 100 }, n);
  try {
    await up(1);
    await page.waitForFunction(() => {
      const d = document.getElementById('ycSealedConfirm');
      for (const s of ['.ysc-content', '.ysc-body']) { const el = d.querySelector(s); el.scrollTop = el.scrollHeight; }
      return !d.querySelector('.ysc-yes').disabled;
    }, { timeout: 8000, polling: 100 });
    await page.evaluate(() => document.querySelector('#ycSealedConfirm .ysc-yes').click());
    await up(2);
    await page.evaluate(() => document.querySelector('#ycSealedConfirm .ysc-no').click());
    await page.waitForFunction((sel) => /^Done in \d+ ms\. 1 request sent with your OK, 1 not sent\.$/.test(document.querySelector(sel).textContent), { timeout: 10000, polling: 100 }, statusSel);
  } catch (_) { return false; }
  await sleep(300);
  return page.evaluate(() => {
    const rows = [...document.querySelectorAll('.yc-sealed-record:not([hidden]) .ysr-row')].map((r) => r.getAttribute('data-outcome'));
    return rows.length === 2 && rows[0] === 'sent_ok' && rows[1] === 'declined' && !document.getElementById('ycSealedConfirm');
  });
}

// A scroll box INSIDE a pane that scrolls sideways (scrollWidth past its
// clientWidth). measureDoc can't see it: the box clips, so the document stays
// the viewport's width. Used where a pane's whole body lives in one box —
// manuals.html's #content — and a wide table or an unbroken identifier pushes
// THAT sideways. Offenders are the outermost descendants past the box's right
// edge that aren't inside a scroll box of their own (a table in its own
// overflow-x wrapper is the fix, not an offender). The edge is the CONTENT
// box's: the box's end padding is added after whatever pokes past it, so an
// element 12px into the padding already scrolls the box 12px. An unbreakable
// text run (a long path in a heading) has no element of its own — those are
// named as `text in <parent>`.
function measureBox(sel) {
  const box = document.querySelector(sel);
  if (!box) return { sel, missing: true };
  const edge = box.getBoundingClientRect().left + box.clientLeft + box.clientWidth
    - parseFloat(getComputedStyle(box).paddingRight);
  const offenders = [];
  // true when `a` or an ancestor (below the box) scrolls/clips sideways, or
  // already pokes past the edge itself (it, not its insides, is the offender)
  const covered = (a) => {
    for (; a && a !== box; a = a.parentElement) {
      if (/(auto|scroll|hidden|clip)/.test(getComputedStyle(a).overflowX)) return true;
      if (a.getBoundingClientRect().right > edge + 1) return true;
    }
    return false;
  };
  for (const el of box.querySelectorAll('*')) {
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden') continue;
    const r = el.getBoundingClientRect();
    if ((!r.width && !r.height) || r.right <= edge + 1 || covered(el.parentElement)) continue;
    const cls = typeof el.className === 'string' && el.className.trim() ? '.' + el.className.trim().split(/\s+/)[0] : '';
    offenders.push(`${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${cls} (${Math.round(r.width)}px)`);
  }
  const tw = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
  for (let n; (n = tw.nextNode());) {
    if (!n.textContent.trim() || covered(n.parentElement)) continue;
    const range = document.createRange(); range.selectNodeContents(n);
    if ([...range.getClientRects()].some((b) => b.right > edge + 1)) {
      offenders.push(`text in ${n.parentElement.tagName.toLowerCase()} "${n.textContent.trim().slice(0, 40)}"`);
    }
  }
  return { sel, scrollW: box.scrollWidth, clientW: box.clientWidth, offenders: offenders.slice(0, 6) };
}

// Every element matching sel must hold its own content: one whose content is
// wider than its box spills over its neighbour while the page still fits, which
// no scroll check sees (the launcher editor's tabs drew over each other at 320px
// until launcher-nits L1). Shaped as a box result (the worst one's widths), so
// the box rule in problems() reports it.
function measureCrammed(sel) {
  const els = [...document.querySelectorAll(sel)].filter((el) => getComputedStyle(el).display !== 'none');
  if (!els.length) return { sel, missing: true };
  let worst = { scrollW: 0, clientW: 0 };
  const offenders = [];
  for (const el of els) {
    if (el.scrollWidth > el.clientWidth + 1) {
      offenders.push(`"${el.textContent.trim().slice(0, 30)}" (${el.scrollWidth}/${el.clientWidth}px)`);
      if (el.scrollWidth - el.clientWidth > worst.scrollW - worst.clientW) worst = { scrollW: el.scrollWidth, clientW: el.clientWidth };
    }
  }
  return { sel: sel + ' (each holds its content)', ...worst, offenders };
}

// Three ways a dialog overflows: the card itself is off-screen; something
// pokes out of the card (swal2 lets overflow show); or the content box scrolls
// sideways — .swal2-html-container is overflow:auto, so a too-wide field is
// CONTAINED there and the card's own scrollWidth never sees it.
function measurePopup() {
  const p = document.querySelector('.swal2-popup');
  if (!p) return null;
  const vw = innerWidth, r = p.getBoundingClientRect();
  const hc = p.querySelector('.swal2-html-container');
  const poking = [...p.querySelectorAll('*')].filter((el) => {
    const b = el.getBoundingClientRect();
    return (b.width || b.height) && getComputedStyle(el).visibility !== 'hidden' && b.right > r.right + 1;
  }).map((el) => el.tagName.toLowerCase() + (el.id ? '#' + el.id : '')).slice(0, 4);
  return {
    popupW: Math.round(r.width), offScreen: r.right > vw + 1 || r.left < -1, poking,
    contentScroll: hc ? hc.scrollWidth > hc.clientWidth + 1 : false,
  };
}

// ── surface walkers ─────────────────────────────────────────────────────────
async function frameOf(page, js) {
  const h = await page.evaluateHandle(js);
  const el = h.asElement();
  return el ? el.contentFrame() : null;
}

async function measure(page, frame) {
  const m = { shell: await page.evaluate(measureDoc) };
  if (frame) {
    m.pane = await frame.evaluate(measureDoc);
    m.nested = [];
    for (const cf of frame.childFrames()) {
      try {
        const fe = await cf.frameElement();
        if (!fe || !(await fe.isVisible())) continue;
        m.nested.push({ src: cf.url().replace(/^https?:\/\/[^/]+/, ''), ...(await cf.evaluate(measureDoc)) });
      } catch (_) { /* detached mid-walk */ }
    }
  }
  const owner = frame || page;
  m.popup = await owner.evaluate(measurePopup).catch(() => null);
  return m;
}

function overflowOf(m) {
  const bad = [];
  // the document scrolls sideways (its offenders), or it fits and something
  // visible is cut off at the edge anyway (`seen`, measureDoc)
  const doc = (d) => (d.docW > d.clientW ? `${d.docW}/${d.clientW} ${d.offenders.join(', ')}`
    : d.seen.length ? `${d.docW}/${d.clientW} cut off at the edge: ${d.seen.join(', ')}` : '');
  if (doc(m.shell)) bad.push(`shell ${doc(m.shell)}`);
  if (m.pane && doc(m.pane)) bad.push(`pane ${doc(m.pane)}`);
  for (const n of m.nested || []) if (doc(n)) bad.push(`nested ${n.src} ${doc(n)}`);
  for (const b of m.boxes || []) {
    if (b.missing) bad.push(`box ${b.sel} missing`);
    else if (b.scrollW > b.clientW + 1) bad.push(`box ${b.sel} ${b.scrollW}/${b.clientW} ${b.offenders.join(', ')}`);
  }
  if (m.popup && (m.popup.offScreen || m.popup.contentScroll || m.popup.poking.length)) {
    bad.push(`popup${m.popup.offScreen ? ' off-screen' : ''}${m.popup.contentScroll ? ' content-scrolls-sideways' : ''}${m.popup.poking.length ? ' poking: ' + m.popup.poking.join(', ') : ''}`);
  }
  return bad;
}

const VISIBLE_TAB_FRAME = `(() => {
  const t = [...document.querySelectorAll('.tab-main')].find(t => t.style.display === 'block');
  return t && [...t.querySelectorAll('iframe')].find(f => f.offsetParent && f.src);
})()`;

/** In a frame: the Access screen (public/js/channelAccess.js) under `host` shows a person, the Everyone entry and the Add row. */
const accessDrawn = (host) => {
  const tall = (n) => !!n && n.getBoundingClientRect().height > 0;
  const s = document.querySelector(`${host} .yc-acc`);
  return !!s && tall(s.querySelector('tr[data-grant]')) && tall(s.querySelector('[data-acc-act="add"]')) && tall(s.querySelector('.yc-acc-all'));
};

/** Click a page's "Change password…" and wait for js/mailboxPassword.js's dialog; throws when either is not showing. */
async function openPasswordDialog(fr, sel, where) {
  const clicked = await fr.evaluate((sel) => {
    const b = document.querySelector(sel);
    if (!b || !b.getBoundingClientRect().height) return false;
    b.scrollIntoView({ block: 'center' });
    b.click();
    return true;
  }, sel);
  if (!clicked) throw new Error(`${where}: "Change password…" is not showing`);
  await sleep(400);
  const open = await fr.evaluate(() => { const b = document.querySelector('#yc-mbpw .yc-mbpw-box'); return !!b && b.getBoundingClientRect().height > 0; });
  if (!open) throw new Error(`${where}: the mailbox password dialog did not open`);
}

async function walk(page, W, record) {
  const shot = async (key) => {
    const file = path.join(OUT, `${W}_${key.replace(/[^\w.-]+/g, '_')}.png`);
    await page.screenshot({ path: file });
    return file;
  };
  // Who the mock answers as (server.js PERSONA): 'staff' for the surfaces a
  // staff-only user sees differently (Config read-only, My access tables and a
  // Manage access card); every step that flips it flips it back.
  const persona = (p) => page.evaluate((p) => fetch('/__mock/persona', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ persona: p }),
  }), p);

  if (ONLY.has('tabs')) {
    // data-tab-also: tabs reached from elsewhere rather than their own sidebar
    // item — surveyed all the same. Settings is a tile on the firm's More
    // Features page (launcher-nits C4), so no row names it: listed by hand.
    // (a page's sidebar row carries its per-session tab id, ui-custom S6c-5 —
    // pages, More Features and Admin among them, are surveyed by item id in
    // the pages pass below)
    const tabs = await page.evaluate(() => [...new Set([...document.querySelectorAll('#appSidebar [data-tab]')]
      .flatMap((e) => [e.dataset.tab, ...(e.dataset.tabAlso || '').split(' ').filter(Boolean)]).concat(['tabSettings']))]
      .filter((t) => { const el = document.getElementById(t); return !(el && el.hasAttribute('data-yc-page')); }));
    for (const t of tabs) {
      await page.evaluate((t) => openMainTab(t), t); await sleep(1500);
      await record(`tab:${t}`, await measure(page, await frameOf(page, VISIBLE_TAB_FRAME)), await shot('tab_' + t));
    }

    // The loop above opens a tab bare, so the Cases table drew no rows. Every
    // caption mode, on rows holding the longest caption a court has sent
    // (fixtures/api/cases.json).
    if (tabs.includes('tabCases')) {
      for (const mode of ['column', 'name', 'off']) {
        await page.evaluate(async (m) => { openMainTab('tabCases'); casesCaptionSet(m); await tabCasesGet(0); }, mode);
        await sleep(600);
        await record(`tab:tabCases:rows:${mode}`, await measure(page, null), await shot('cases_rows_' + mode));
      }
      await page.evaluate(() => casesCaptionSet('column'));
    }

    // Contacts and Appts rows (S0, closing the headers-only gap): long
    // name/email/address, an org, a blank row, several cases per contact
    // (fixtures/api/contacts.json); appts add the per-row action buttons and
    // long types (fixtures/api/appts.json).
    if (tabs.includes('tabContacts')) {
      await page.evaluate(async () => { openMainTab('tabContacts'); await tabContactsGet(0); });
      await sleep(600);
      await record('tab:tabContacts:rows', await measure(page, null), await shot('contacts_rows'));
    }
    if (tabs.includes('tabAppts')) {
      await page.evaluate(async () => { openMainTab('tabAppts'); await tabApptsGet(0); });
      await sleep(600);
      await record('tab:tabAppts:rows', await measure(page, null), await shot('appts_rows'));
    }

    // Settings (settings arc): My access and Manage access as a staff member
    // (fixtures/api/mailboxes.staff.json, phone-lines/readable.staff.json — a
    // grant with Manage, an attorney "via role" row, an inactive box; the card's
    // grants from mailboxes/1/grants.json). The fixture user is a superuser, so the
    // plain pass above shows only the one-line superuser note. Each section opened
    // (the accordion keeps one open), then the persona and the pane are put back.
    if (tabs.includes('tabSettings')) {
      await persona('staff');
      await page.evaluate(() => openMainTab('tabSettings')); await sleep(600);
      let sf = await frameOf(page, VISIBLE_TAB_FRAME);
      if (sf) {
        await sf.evaluate(() => location.reload()); await sleep(2500);
        sf = await frameOf(page, VISIBLE_TAB_FRAME);
        // …and Password recovery (fixtures/api/auth/recovery-email.json: a long
        // staff address, the firm-mail warning and the superuser line).
        for (const [key, sec] of [['password-recovery', 'recoverySection'], ['my-access', 'myAccessSection'], ['manage-access', 'manageAccessSection']]) {
          const opened = await sf.evaluate((sec) => {
            const el = document.getElementById(sec);
            if (!el || el.hidden) return false;
            if (el.classList.contains('collapsed')) el.querySelector('.sec-head').click();
            el.scrollIntoView();
            return !el.classList.contains('collapsed');
          }, sec); await sleep(500);
          const m = await measure(page, sf);
          if (!opened) m.boxes = [{ sel: `#${sec} (did not open for the staff persona)`, missing: true }];
          // Opened is not drawn: the managed card's Access screen (public/js/channelAccess.js) has to show.
          if (key === 'manage-access' && !await sf.evaluate(accessDrawn, '#manageAccessSection')) throw new Error('tabSettings: Manage access did not draw a person, the Everyone entry and the Add row');
          await record(`tab:tabSettings:${key}`, m, await shot('tab_settings_' + key));
        }
        // …and "Change password…" on the managed card (mailboxes.staff.json provider_password).
        await openPasswordDialog(sf, '#mgCards [data-mg-act="password"]', 'tabSettings');
        await record('tab:tabSettings:mailbox-password', await measure(page, sf), await shot('tab_settings_mailbox_password'));
        await sf.evaluate(() => document.getElementById('yc-mbpw-close').click());
      }
      await persona('su');
      if (sf) { await sf.evaluate(() => location.reload()); await sleep(1500); }
    }

    // The custom pages (ui-custom S6c-5): the firm's (fixture: More Features, Admin and
    // firm:ops, the last two restricted to it / admin — the fixture user is su) and the
    // user's own (user:my-desk) — each
    // page's grid, then drilled into its first panel tile (the panel opens on the
    // page itself, on the stage). Named by item id: the tab id is per session.
    const pages = await page.evaluate(() => [...document.querySelectorAll('#ycPages > [data-yc-page]')].map((e) => ({ tab: e.id, id: e.getAttribute('data-yc-page') })));
    for (const { tab, id } of pages) {
      await page.evaluate((t) => { openMainTab(t); const el = E(t); if (el.classList.contains('drill-active')) exitDrillMode(el); }, tab); await sleep(800);
      await record(`page:${id}`, await measure(page, null), await shot('page_' + id));
      const target = await page.evaluate((t) => { const b = document.querySelector(`#${t} > .big-button[data-target]`); if (!b) return null; b.click(); return b.dataset.target; }, tab);
      if (!target) continue;
      await sleep(2000);
      const fr = await frameOf(page, `document.querySelector('#${target} iframe')`);
      await record(`page:${id}:drilled`, await measure(page, fr), await shot('page_' + id + '_drilled'));
      await page.evaluate((t) => exitDrillMode(E(t)), tab);
    }

    // Comms → Phone tab (S-PH): the texts list, one conversation (stacked at
    // phone width), the call log, New text — through the pane's own top-level
    // functions, with fixtures/api/phone-lines/* (overlong names, an unbroken
    // URL in a text, a short code).
    if (tabs.includes('tabComms')) {
      await page.evaluate(() => openMainTab('tabComms')); await sleep(1500);
      const cf = await frameOf(page, VISIBLE_TAB_FRAME);
      // Comms → Email tab (S2P): the filters sheet (behind "Filters (n)" at
      // phone width), an opened thread with its ⋯ menu open (one-line header,
      // log-status line, merged-copy chips), the Task modal, and a reply with
      // the Case field — fixtures/api/mail/* (merged copies, log_status,
      // sent_by + a pending case link, sync warnings).
      const EMAIL = [
        ['email-filters', "E('fbar-btn').click()"],
        ['email-thread-menu', "E('fbar-btn').click(); openMessage(state.messages[0]).then(() => document.querySelector('.mcard .menu-btn').click())"],
        ['email-task', 'closeMenu(); openTaskModal(state.thread.messages.find((m) => m.id === 301))'],
        ['email-reply-case', 'closeTaskModal(); openReply(state.thread.messages.find((m) => m.id === 301), false)'],
      ];
      for (const [key, js] of EMAIL) {
        if (!cf) { await record(`tab:tabComms:${key}`, await measure(page, null), await shot('comms_' + key)); continue; }
        await cf.evaluate((js) => { try { return (0, eval)(js); } catch (e) { console.error(e); } }, js); await sleep(1500);
        await record(`tab:tabComms:${key}`, await measure(page, cf), await shot('comms_' + key));
      }
      if (cf) await cf.evaluate(() => { if (state.composer) closeComposer(state.composer, { keepDraft: false }); closeThread(); });
      const PHONE = [
        ['phone-texts', "showTab('phone')"],
        // the tabs row's admin-tools slot (fixtures/api/comms-archive/admin — an archive admin): Do-not-transcribe,
        // icon-only at phone width, opening the shared dialog (fixtures/api/comms-archive/no-transcribe)
        ['phone-no-transcribe', "E('cat-notx').click()"],
        // Comms archive S6: the "In call transcripts" group under the list (fixtures/api/comms-archive/search — an unbroken
        // snippet word, a voicemail, More), as the mailbox arc's search bar would fire it
        ['phone-search-transcripts', "E('noTxDialog').close(); E('phone').dispatchEvent(new CustomEvent('ph-search', { detail: { q: 'the bankruptcy', lineId: ph.lineId } }))"],
        ['phone-thread', "E('phone').dispatchEvent(new CustomEvent('ph-search', { detail: { q: '', lineId: ph.lineId } })); openConversation(ph.rows[0].other_party, ph.rows[0].contact)"],
        // T3: the conversation's tags (one a 30-character unbroken name), the Tags window over it, its New tag… step
        ['phone-tags', 'openPhoneTags()'],
        ['phone-tag-new', "E('tag-new-btn').click(); E('tag-create').scrollIntoView()"],
        // Comms archive (S4), fixtures/api/comms-archive/*: the thread above carries a summary + Listen /
        // Transcript, a voicemail, MMS thumbnails / chips / a tombstone, and admin ⋯ buttons (archive_admin);
        // then the transcript viewer, the archive file viewer and the Purge dialog (password row)
        ['phone-archive-transcript', "closeTags(); openTranscript(ph.thread.messages.find((m) => m.id === 23).archive, 'Call recording')"],
        ['phone-archive-view', "closeTranscript(); openCaView(ph.thread.messages.find((m) => m.id === 42).attachments[1])"],
        ['phone-archive-purge', "closeCaView(); openCaAct(ph.thread.messages.find((m) => m.id === 42).attachments[0], 'Attachment'); E('ca-act-purge').click()"],
        // S3c: the re-summarise dialog (the voicemail's summary, pending, sits under its row in the thread shots)
        ['phone-archive-resummarize', "closeCaAct(); openCaRs(ph.thread.messages.find((m) => m.id === 41).voicemail, 'Voicemail')"],
        // a number no contact holds: number-only title + Add to contact; an attachment-only text
        ['phone-thread-unknown', "closeCaRs(); closeCaAct(); openConversation('5555550198', null)"],
        // T3: the list narrowed to the tag with the long name
        ['phone-tag-filter', "closePhoneThread(); loadTagList().then(() => phPickTagFilter(state.tagList.find((t) => t.name.length === 30)))"],
        ['phone-sms', "phToggleTagFilter(); setPhoneView('sms')"],
        ['phone-calls', "setPhoneView('calls')"],
        ['phone-new', "setPhoneView('all'); openNewText()"],
        // All numbers: tagged rows, a merged thread ("via <line>", From picker), merged calls, New text's From picker
        ['phone-all', "closeNewText(); selectLine('all')"],
        ['phone-all-thread', 'openConversation(ph.rows[0].other_party, ph.rows[0].contact)'],
        ['phone-all-calls', "closePhoneThread(); setPhoneView('calls')"],
        ['phone-all-new', "setPhoneView('all'); openNewText()"],
      ];
      for (const [key, js] of PHONE) {
        if (!cf) { await record(`tab:tabComms:${key}`, await measure(page, null), await shot('comms_' + key)); continue; }
        await cf.evaluate((js) => { try { return (0, eval)(js); } catch (e) { console.error(e); } }, js); await sleep(1500);
        await record(`tab:tabComms:${key}`, await measure(page, cf), await shot('comms_' + key));
      }
      if (cf) await cf.evaluate(() => { closeNewText(); showTab('email'); });
    }

    // Calendar (U9b): both modes. The loop above opens the tab bare, which
    // fetches nothing — so List goes through the tab's own opener here, with
    // fixtures/api/calendar-range (every action-cell shape: live / attended /
    // no-show / cancelled appts, live / missed / moot events, overlong
    // titles); then Grid (calendar.html in #calxGridFrame). The mode persists
    // in localStorage, which outlives the page — so it goes back to List, or
    // the next width's loop would open the tab in Grid.
    if (tabs.includes('tabCalendar')) {
      await page.evaluate(() => { calxSetView('list'); openCalendarTab(); }); await sleep(1500);
      await record('tab:tabCalendar:list', await measure(page, null), await shot('calendar_list'));
      await page.evaluate(() => calxSetView('grid')); await sleep(2500);
      await record('tab:tabCalendar:grid', await measure(page, await frameOf(page, VISIBLE_TAB_FRAME)), await shot('calendar_grid'));
      await page.evaluate(() => calxSetView('list'));
    }

    // A drawer's menu (ui-custom S5b, fixtures/firm-data.json: ui.user.items'
    // drawer — a 39-character name, the long user and firm labels inside it,
    // a role-restricted firm item (shown: the survey user is su) and an
    // unknown id (dropped)): opened from
    // its Home tile (a popover under the tile; at ≤768px a sheet at the bottom
    // over a backdrop), then from its sidebar row (beside the row; at phone
    // width the sheet again). The list clips sideways, so m.boxes checks it.
    if (tabs.includes('tabHome')) {
      const drawerBox = async (m, ok, sel) => {
        m.boxes = [ok ? await page.evaluate(measureBox, '#ycDrawer .yc-dr-list') : { sel: '#ycDrawer from ' + sel + ' (did not open)', missing: true }];
        return m;
      };
      const openFrom = (sel) => page.evaluate((sel) => {
        const t = document.querySelector(sel);
        if (t) t.click();
        const d = document.getElementById('ycDrawer');
        return !!(d && !d.hidden);
      }, sel);
      const closeDrawer = () => page.evaluate(() => { const x = document.querySelector('#ycDrawer:not([hidden]) .yc-dr-close'); if (x) x.click(); });
      await page.evaluate(() => openMainTab('tabHome')); await sleep(800);
      const fromHome = '#tabHome [data-yc-shortcut="user:morning-drawer"]';
      const okHome = await openFrom(fromHome); await sleep(300);
      await record('tab:tabHome:drawer', await drawerBox(await measure(page, null), okHome, fromHome), await shot('home_drawer'));
      await closeDrawer(); await sleep(200);
      const fromSidebar = '#appSidebar [data-yc-shortcut="user:morning-drawer"]';
      const okSidebar = await openFrom(fromSidebar); await sleep(300);
      await record('tab:tabHome:drawer-sidebar', await drawerBox(await measure(page, null), okSidebar, fromSidebar), await shot('home_drawer_sidebar'));
      await closeDrawer(); await sleep(200);
    }

    // A button that opens as a tab (ui-custom S5c-b, fixtures: ui.user.items'
    // user:leads-tab — a 39-character name, a saved view): the button tab,
    // #tabUserItem — its heading (icon + name, clipped with an ellipsis, so
    // m.boxes checks it) over the view's page. The shell is measured; the page
    // inside is the saved view's own.
    if (tabs.includes('tabHome')) {
      const okTab = await page.evaluate(() => ycLauncher.exec('user:leads-tab') === true); await sleep(1500);
      const m = await measure(page, null);
      m.boxes = [okTab ? await page.evaluate(measureBox, '#tabUserItem .yc-bt-head') : { sel: '#tabUserItem (did not open)', missing: true }];
      await record('tab:tabUserItem', m, await shot('user_item_tab'));
      await page.evaluate(() => openMainTab('tabHome')); await sleep(300);
    }

    // All → Customize my launcher (ui-custom S4b): the layout editor, a
    // full-screen panel over the shell (public/js/ycLayoutEditor.js), over the
    // fixture user layout (fixtures/firm-data.json: a 40-character section
    // label, the unbroken firm label pinned to Home, a locked item); then its
    // shortcut picker open on Home, then the Sidebar tab and its new-label box. Its body
    // scrolls vertically and clips sideways, so a too-wide row would hide from
    // measureDoc: m.boxes checks the body itself. Opening it edits nothing,
    // so it closes without a prompt.
    if (tabs.includes('tabAll')) {
      const editorBox = async (m) => {
        m.boxes = [await page.evaluate(measureBox, '#ycLayoutEditor .yle-body'), await page.evaluate(measureCrammed, '#ycLayoutEditor .yle-tab')];
        return m;
      };
      await page.evaluate(() => openMainTab('tabAll')); await sleep(800);
      // the Ctrl-K palette, whose rows carry the user's keyboard shortcuts
      // (ui-custom S4c): its list scrolls and clips sideways, so m.boxes
      const palOpen = await page.evaluate(() => !!(window.ycAll && ycAll.open(document))); await sleep(300);
      const pm = await measure(page, null);
      pm.boxes = [palOpen ? await page.evaluate(measureBox, '#ycPalette .yc-pal-list') : { sel: '#ycPalette (did not open)', missing: true }];
      await record('tab:tabAll:palette', pm, await shot('all_palette'));
      await page.evaluate(() => window.ycAll && ycAll.close(false)); await sleep(200);
      // open() reads GET /api/ui-config first (S4b fix round) and resolves to whether it opened
      const opened = await page.evaluate(() => (window.ycLayoutEditor ? ycLayoutEditor.open() : false)) === true; await sleep(600);
      let m = await measure(page, null);
      if (opened) await editorBox(m); else m.boxes = [{ sel: '#ycLayoutEditor (did not open)', missing: true }];
      await record('tab:tabAll:layout-editor', m, await shot('all_layout_editor'));
      if (opened) {
        await page.evaluate(() => {
          document.querySelector('#ycLayoutEditor .yle-sec[data-sf="home"] [data-act="pick"]').click();
          document.querySelector('#ycLayoutEditor .yle-sec[data-sf="home"] .yle-picker').scrollIntoView();
        }); await sleep(400);
        await record('tab:tabAll:layout-editor:picker', await editorBox(await measure(page, null)), await shot('all_layout_editor_picker'));
        // the Sidebar tab (launcher-nits L1: Home and Sidebar are two tabs)
        await page.evaluate(() => document.querySelector('#ycLayoutEditor .yle-tab[data-pane="sidebar"]').click()); await sleep(300);
        await record('tab:tabAll:layout-editor:sidebar', await editorBox(await measure(page, null)), await shot('all_layout_editor_sidebar'));
        await page.evaluate(() => {
          document.querySelector('#ycLayoutEditor .yle-sec[data-sf="sidebar"] [data-act="label-open"]').click();
          document.querySelector('#ycLayoutEditor .yle-sec[data-sf="sidebar"] .yle-label-add').scrollIntoView();
        }); await sleep(400);
        await record('tab:tabAll:layout-editor:label', await editorBox(await measure(page, null)), await shot('all_layout_editor_label'));
        // its Firm pages tab (launcher-nits L4b1, fixtures: the firm page firm:ops): each firm page's
        // tiles and small buttons as this user arranges them — missing tab = a failure, not a skip
        const fpTab = await page.evaluate(() => { const b = document.querySelector('#ycLayoutEditor .yle-tab[data-pane="pages"]'); if (b && !b.hidden) { b.click(); return true; } return false; }); await sleep(300);
        const fpm = await measure(page, null);
        if (fpTab) await editorBox(fpm); else fpm.boxes = [{ sel: '#ycLayoutEditor Firm pages tab (hidden or missing)', missing: true }];
        await record('tab:tabAll:layout-editor:firm-pages', fpm, await shot('all_layout_editor_firm_pages'));
        // its Keyboard shortcuts tab (ui-custom S4c, fixtures: ui.user.shortcuts):
        // the list; the add box with its picker; then a feature picked and a
        // refused combo pressed in the keys box (the longest message it draws).
        // Nothing is added, so it still closes without a prompt.
        await page.evaluate(() => document.querySelector('#ycLayoutEditor .yle-tab[data-pane="shortcuts"]').click()); await sleep(300);
        await record('tab:tabAll:layout-editor:shortcuts', await editorBox(await measure(page, null)), await shot('all_layout_editor_shortcuts'));
        await page.evaluate(() => document.querySelector('#ycLayoutEditor .ysc-sec [data-act="sc-open"]').click()); await sleep(400);
        await record('tab:tabAll:layout-editor:shortcuts-add', await editorBox(await measure(page, null)), await shot('all_layout_editor_shortcuts_add'));
        await page.evaluate(() => {
          const item = document.querySelector('#ycLayoutEditor .ysc-add .yle-pick-item[data-id="firm:unbroken"]')
            || document.querySelector('#ycLayoutEditor .ysc-add .yle-pick-item');
          item.click();
          const cap = document.querySelector('#ycLayoutEditor .ysc-capture');
          cap.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', code: 'KeyW', ctrlKey: true, bubbles: true, cancelable: true }));
          cap.scrollIntoView();
        }); await sleep(400);
        await record('tab:tabAll:layout-editor:shortcuts-capture', await editorBox(await measure(page, null)), await shot('all_layout_editor_shortcuts_capture'));
        // its My buttons tab (ui-custom S5a, fixtures: ui.user.items — a long
        // name, an unbroken one, a link with a long address; placed on Home and
        // the sidebar, one bound): the list, its titles from the pickers
        // fixture; then the add form on a tool with the longest title picked;
        // then a link the editor refuses (the longest field message it draws).
        // Nothing is added — the form is cancelled — so it still closes
        // without a prompt.
        await page.evaluate(() => document.querySelector('#ycLayoutEditor .yle-tab[data-pane="buttons"]').click()); await sleep(800);
        await record('tab:tabAll:layout-editor:buttons', await editorBox(await measure(page, null)), await shot('all_layout_editor_buttons'));
        await page.evaluate(() => {
          const set = (id, v) => { const n = document.getElementById(id); n.value = v; n.dispatchEvent(new Event(n.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); };
          document.querySelector('#ycLayoutEditor .ymb-sec [data-act="mb-open"]').click();
          set('ymb_label', 'A button name forty characters long, too');
          set('ymb_type', 'tool');
          set('ymb_key', 'qa-tool-with-a-very-long-key-name');
          document.querySelector('#ycLayoutEditor .ymb-form').scrollIntoView();
        }); await sleep(400);
        await record('tab:tabAll:layout-editor:buttons-form', await editorBox(await measure(page, null)), await shot('all_layout_editor_buttons_form'));
        // the icon picker (ui-custom S6a), opened from the form's Choose…: drawn over the editor
        // in the top document (a card on a desktop, full-bleed at phone width), the whole catalog
        // (public/js/faIcons-*.json, fetched on this first open); then Brands with a 60-character
        // query that matches nothing, so its message wraps. Its card clips, and its grid scrolls
        // and clips sideways, so m.boxes checks both. Closed (cancelled) before the next step.
        const pickOpen = await page.evaluate(() => {
          document.querySelector('#ycLayoutEditor .ymb-form [data-act="mb-icon-pick"]').click();
          return !!(window.ycIconPicker && ycIconPicker.isOpen());
        }); await sleep(1500);
        const pickBox = async (m) => {
          m.boxes = pickOpen ? [await page.evaluate(measureBox, '#ycIconPicker .yip-box'), await page.evaluate(measureBox, '#ycIconPicker .yip-grid')]
            : [{ sel: '#ycIconPicker (did not open)', missing: true }];
          return m;
        };
        await record('tab:tabAll:layout-editor:icon-picker', await pickBox(await measure(page, null)), await shot('all_layout_editor_icon_picker'));
        await page.evaluate(() => {
          const q = document.querySelector('#ycIconPicker .yip-q');
          if (!q) return;
          q.value = 'a-search-that-matches-nothing-at-all-in-sixty-characters-xy';
          q.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('#ycIconPicker .yip-chip[data-fam="brands"]').click();
        }); await sleep(300);
        await record('tab:tabAll:layout-editor:icon-picker-search', await pickBox(await measure(page, null)), await shot('all_layout_editor_icon_picker_search'));
        await page.evaluate(() => window.ycIconPicker && ycIconPicker.close()); await sleep(200);
        await page.evaluate(() => {
          const set = (id, v) => { const n = document.getElementById(id); n.value = v; n.dispatchEvent(new Event(n.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); };
          set('ymb_type', 'url');
          set('ymb_href', '/tool/qa-tool-with-a-very-long-key-name');
          document.querySelector('#ycLayoutEditor .ymb-sec [data-act="mb-commit"]').click();
          document.querySelector('#ycLayoutEditor .ymb-form').scrollIntoView();
        }); await sleep(400);
        await record('tab:tabAll:layout-editor:buttons-form-error', await editorBox(await measure(page, null)), await shot('all_layout_editor_buttons_form_error'));
        await page.evaluate(() => document.querySelector('#ycLayoutEditor .ymb-sec [data-act="mb-cancel"]').click()); await sleep(200);
        // the drawer's form (ui-custom S5b): its contents list (the long
        // labels, an Unavailable entry) with the "Add to the drawer" picker open
        await page.evaluate(() => {
          document.querySelector('#ycLayoutEditor .ymb-row[data-id="user:morning-drawer"] [data-act="mb-edit"]').click();
          document.querySelector('#ycLayoutEditor .ymb-form [data-act="mb-ref-pick"]').click();
          document.querySelector('#ycLayoutEditor .ymb-form [data-field="refs"]').scrollIntoView();
        }); await sleep(400);
        await record('tab:tabAll:layout-editor:buttons-drawer', await editorBox(await measure(page, null)), await shot('all_layout_editor_buttons_drawer'));
        await page.evaluate(() => document.querySelector('#ycLayoutEditor .ymb-sec [data-act="mb-cancel"]').click()); await sleep(200);
        await page.evaluate(() => ycLayoutEditor.close()); await sleep(300);
      }
    }
  }

  if (ONLY.has('panels')) {
    // every panel the firm's More Features and Admin pages hold (firm pages since launcher-nits C4), each once,
    // opened from the first of the two that shows it
    const panels = await page.evaluate(() => {
      const seen = new Set(), out = [];
      for (const pid of ['firm:more', 'firm:admin']) {
        const pg = document.querySelector(`#ycPages > [data-yc-page="${pid}"]`);
        if (pg) for (const b of pg.querySelectorAll(':scope > [data-target]')) if (!seen.has(b.dataset.target)) { seen.add(b.dataset.target); out.push({ id: b.dataset.target, hub: pg.id }); }
      }
      return out;
    });
    if (panels.length < 20) throw new Error(`panels: only ${panels.length} on the firm's More Features / Admin pages — the fixture's pages did not build`);
    for (const { id, hub } of panels) {
      await page.evaluate((hub) => { openMainTab(hub); const t = E(hub); if (t.classList.contains('drill-active')) exitDrillMode(t); }, hub);
      await page.evaluate((hub, id) => document.querySelector(`#${hub} > [data-target="${id}"]`).click(), hub, id); await sleep(2000);
      const fr = await frameOf(page, `document.querySelector('#${id} iframe')`);
      await record(`panel:${id}`, await measure(page, fr), await shot('panel_' + id));
      // Connections → Email Senders, Phone Lines: the sentence and button that send the reader to Channels
      if (id === 'connectionsDiv' && fr) {
        for (const tab of ['email', 'phone']) {
          const pointer = await fr.evaluate((tab) => {
            document.querySelector(`.tab[data-tab="${tab}"]`).click();
            const tall = (n) => !!n && n.getBoundingClientRect().height > 0;
            return tall(document.querySelector(`#panel-${tab} p`)) && tall(document.getElementById(`${tab}-open-channels`));
          }, tab);
          if (!pointer) throw new Error(`connectionsDiv: the ${tab} tab does not show its sentence and the button to Channels`);
          await sleep(300);
          await record(`panel:connectionsDiv:${tab}-pointer`, await measure(page, fr), await shot(`panel_connections_${tab}_pointer`));
        }
      }
      // YisraVideo → an open video's editor, then the Views tab, fixtures/api/videos*. Clicked
      // bare: a tab that has gone away must fail the run, not pass as an unmeasured surface.
      if (id === 'videoManagerDiv' && fr) {
        await fr.evaluate(() => document.querySelector('.list-item').click()); await sleep(1200);
        await record('panel:videoManagerDiv:editor', await measure(page, fr), await shot('panel_video_manager_editor'));
        await fr.evaluate(() => document.querySelector('.main-tab[data-main="views"]').click()); await sleep(1200);
        if (!await fr.evaluate(() => document.querySelectorAll('.views-table tbody tr').length === 3)) throw new Error('videoManagerDiv: the Views tab did not draw its 3 fixture rows');
        await record('panel:videoManagerDiv:views', await measure(page, fr), await shot('panel_video_manager_views'));
      }
      // System Alerts → the Comms archive health section (S4, F4), fixtures/api/comms-archive/health.json
      if (id === 'systemAlertsDiv' && fr) {
        await fr.evaluate(() => { const d = document.getElementById('caHealth'); if (d) d.open = true; }); await sleep(1200);
        await record('panel:systemAlertsDiv:comms-archive', await measure(page, fr), await shot('panel_system_alerts_comms_archive'));
      }
      // Support Inbox → report 14 expanded, then its Respond dialog on the widest
      // outcome row (problem: five pills), fixtures/api/issue-reports[/14].json —
      // a long unbroken note and a long reply address. Called bare: a dialog
      // that has gone away must fail the run, not pass unmeasured.
      if (id === 'issueReportsDiv' && fr) {
        await fr.evaluate(() => document.querySelector('tr.row[data-id="14"]').click()); await sleep(1000);
        await record('panel:issueReportsDiv:detail', await measure(page, fr), await shot('panel_issue_reports_detail'));
        await fr.evaluate(() => openRespond(14, 'cant_reproduce')); await sleep(800);
        if (!await fr.evaluate(() => document.querySelectorAll('#rdOuts input').length === 5)) throw new Error('issueReportsDiv: the Respond dialog did not draw its 5 outcomes');
        await record('panel:issueReportsDiv:respond', await measure(page, fr), await shot('panel_issue_reports_respond'));
        await fr.evaluate(() => closeRespond());
      }
      // Availability Manager: the bare shot is The firm (fixtures/api/closed-days.json, a 68-character
      // day name); then a day's popup, the save bar after a change (closed-days/preview.json), the day
      // dialog on the holiday calendar, and Each person. Clicked bare, as above.
      if (id === 'availabilityDiv' && fr) {
        if (!await fr.evaluate(() => document.querySelectorAll('#fd-rows tr').length === 9)) throw new Error('availabilityDiv: The firm did not draw its 9 fixture days');
        await fr.evaluate(() => { const d = [...document.querySelectorAll('[data-day].closed')][3]; d.scrollIntoView({ block: 'center' }); }); await sleep(300);
        await fr.evaluate(() => [...document.querySelectorAll('[data-day].closed')][3].click()); await sleep(300);
        if (await fr.evaluate(() => document.getElementById('fd-pop').hidden)) throw new Error('availabilityDiv: the day popup did not open');
        await record('panel:availabilityDiv:day-popup', await measure(page, fr), await shot('panel_availability_day_popup'));
        await fr.evaluate(() => { document.body.click(); const b = document.getElementById('fd-before'); b.value = '18'; b.dispatchEvent(new Event('change', { bubbles: true })); }); await sleep(900);
        if (await fr.evaluate(() => document.getElementById('fd-bar').hidden)) throw new Error('availabilityDiv: the save bar did not show after a change');
        await fr.evaluate(() => { document.querySelector('[data-edit="1"]').click(); }); await sleep(900);
        if (!await fr.evaluate(() => document.querySelectorAll('#fd-when .checks input').length === 24)) throw new Error('availabilityDiv: the day dialog did not list the 24 holidays');
        await record('panel:availabilityDiv:day-dialog', await measure(page, fr), await shot('panel_availability_day_dialog'));
        await fr.evaluate(() => { document.getElementById('fd-cancel').click(); document.getElementById('t-people').click(); }); await sleep(500);
        await record('panel:availabilityDiv:people', await measure(page, fr), await shot('panel_availability_people'));
      }
      // Casey Admin (Casey v2 S12): the host's three sections. The bare panel shot is Chats
      // (su persona; fixtures/api/casey/review.json — a 110-character title); then Notes
      // (fixtures/api/casey/notes.json, notes/versions.json — a 190-character edit note in the
      // versions table); then Rules (fixtures/api/app-settings.json's casey_web_lookup_blocked_patterns
      // — a 90-character pattern, a PAUSED rule and the built-in Luhn card rule (S13) — with the
      // dry run fixtures/api/casey/web-lookup-rules/check.json answering two rule errors, so the
      // red banner, two red rule cards, a dashed paused card with its tag, the built-in card and
      // its checked box under Built-in checks, the Try line's refusal and the two-step confirm box
      // all draw). Clicked bare: a tab or control that has gone away must fail the run, not pass
      // as an unmeasured surface.
      if (id === 'caseyAdminDiv' && fr) {
        if (!await fr.evaluate(() => document.querySelector('.pane.on > iframe[src="/caseyReview.html"]') && !document.getElementById('tabChats').hidden)) throw new Error('caseyAdminDiv: the Chats section did not open first for the su persona');
        await fr.evaluate(() => document.getElementById('tabNotes').click()); await sleep(1500);
        await record('panel:caseyAdminDiv:notes', await measure(page, fr), await shot('panel_casey_admin_notes'));
        await fr.evaluate(() => document.getElementById('tabRules').click()); await sleep(1500);
        const rf = await (await fr.$('.pane[data-sec="rules"] > iframe')).contentFrame();
        if (!rf || !await rf.evaluate(() => document.querySelectorAll('.rule').length === 4 && document.querySelectorAll('.rule.bad').length === 2 && document.querySelectorAll('.rule.paused').length === 1 && document.querySelectorAll('.rule.builtin').length === 1 && !document.getElementById('builtins').hidden && document.querySelector('#builtins input[data-builtin="luhn"]').checked && !document.getElementById('banner').hidden)) throw new Error('caseyAdminDiv: the Rules pane did not draw its 4 fixture rules (2 bad, 1 paused, 1 built-in with its box checked) under the banner');
        await record('panel:caseyAdminDiv:rules', await measure(page, fr), await shot('panel_casey_admin_rules'));
        await rf.evaluate(() => { document.getElementById('tryQ').value = 'What is the Chapter 7 filing fee in the Eastern District of Michigan?'; document.getElementById('tryBtn').click(); }); await sleep(1000);
        if (await rf.evaluate(() => getComputedStyle(document.getElementById('confirm')).display !== 'none' || getComputedStyle(document.getElementById('builtins')).display === 'none')) throw new Error('caseyAdminDiv: the Rules pane drew its confirm box before Turn off was pressed, or hid the built-in checks (the [hidden] override — S13b: display:flex beat the hidden attribute from S12 to S13)');
        await rf.evaluate(() => document.getElementById('off').click()); await sleep(300);
        if (!await rf.evaluate(() => !document.getElementById('confirm').hidden && getComputedStyle(document.getElementById('confirm')).display === 'flex' && /Fix the rules first/.test(document.getElementById('tryOut').textContent))) throw new Error('caseyAdminDiv: the Rules pane did not show the Try result and the confirm box');
        await record('panel:caseyAdminDiv:rules-try', await measure(page, fr), await shot('panel_casey_admin_rules_try'));
        await rf.evaluate(() => document.getElementById('confirmNo').click());
      }
      // Users → Edit (the roles checkbox row, access-control A3), fixtures/api/admin/users.json
      if (id === 'usersDiv' && fr) {
        await fr.evaluate(() => openForm(3)); await sleep(1000);
        await record('panel:usersDiv:edit-form', await measure(page, fr), await shot('panel_users_edit_form'));
        // Users → Edit on an AI user (row 6 of the fixture, the 20-character name, not shown as staff): its own
        // form, the hint under the name and the switch. A form that did not open fails.
        if (!await fr.evaluate(() => { closeForm(); openAiForm(6); const p = document.getElementById('aiPanel'); return getComputedStyle(p).display !== 'none' && document.getElementById('ai_user_name').value.length === 20 && !document.getElementById('ai_as_staff').checked; })) throw new Error('usersDiv: the AI user form did not open on row 6 of the fixture');
        await sleep(500);
        await record('panel:usersDiv:ai-form', await measure(page, fr), await shot('panel_users_ai_form'));
      }
      // Mailboxes → Edit on each mailbox a provider driver serves (the "own login" block under
      // Login / Secret), fixtures/api/mailboxes.json — one with its own login, one long address
      // without, one long address with. Clicked bare, and the block must be showing: a surface that did not open fails.
      if (id === 'mailboxesDiv' && fr) {
        // Each mailbox's sender line, one fixture row per thing it can say (fixtures/api/mailboxes.json `sender`,
        // with fixtures/api/email-credentials.json), read as it shows at this width; a line that is not there is a failure.
        const senderLines = await fr.evaluate(() => Object.fromEntries([...document.querySelectorAll('#mb-tbody tr[data-id]')].map((r) => [r.dataset.id, r.innerText.replace(/\s+/g, ' ')])));
        const wanted = {
          1: /Sends as itself.*Edit sender/, 2: /No ordinary sender has this address/, 3: /has this address but is not linked.*Link it/,
          4: /Sends through accounts\.receivable.*Edit sender/, 5: /has this address but is not linked.*Link it/, 6: /a Google sender for another address/,
          7: /a Pabbly sender/, 8: /a marketing sender \(held\)/, 9: /no longer exists/, 10: /Sends through .*its own address is not linked.*Link it instead Edit sender/, 11: /not in the list of senders/, 12: /A Pabbly sender has its own address/,
        };
        const unsaid = Object.entries(wanted).filter(([i, re]) => !re.test(senderLines[i] || '')).map(([i]) => `${i}: ${senderLines[i]}`);
        if (unsaid.length) throw new Error(`mailboxesDiv: a mailbox row does not show its sender line (${unsaid.join(' | ')})`);
        await fr.evaluate(() => document.querySelector('#mb-tbody tr[data-id="6"]').scrollIntoView({ block: 'center' })); await sleep(300);
        await record('panel:mailboxesDiv:sender-lines', await measure(page, fr), await shot('panel_mailboxes_sender_lines'));
        const rows = await fr.evaluate(() => state.rows.map((r, i) => (r.provider_login ? i : -1)).filter((i) => i >= 0));
        if (rows.length < 2) throw new Error(`mailboxesDiv: ${rows.length} fixture mailbox(es) carry provider_login, want 2`);
        let dialogs = 0;
        for (const i of rows) {
          await fr.evaluate((i) => openForm(state.rows[i]), i); await sleep(1000);
          const seen = await fr.evaluate(() => { const b = document.getElementById('mb-own-login'); return !!b && !b.hidden && b.getBoundingClientRect().height > 0; });
          if (!seen) throw new Error('mailboxesDiv: the own-login block is not showing in the editor');
      await fr.evaluate(() => document.getElementById('mb-own-login').scrollIntoView({ block: 'center' })); await sleep(300);
          await record(`panel:mailboxesDiv:editor-${i}`, await measure(page, fr), await shot('panel_mailboxes_editor_' + i));
          // "Change password…", on the box that has its own login (provider_password), over the editor.
          if (await fr.evaluate(() => state.editing.provider_password === true)) {
            await openPasswordDialog(fr, '#mb-provider-password-btn', 'mailboxesDiv');
            await record(`panel:mailboxesDiv:password-${i}`, await measure(page, fr), await shot('panel_mailboxes_password_' + i));
            await fr.evaluate(() => document.getElementById('yc-mbpw-close').click());
            dialogs++;
          }
          await fr.evaluate(() => closeForm());
        }
        if (!dialogs) throw new Error('mailboxesDiv: no fixture mailbox offers "Change password…"');
        // Access on the mailbox open to Everyone (grant_everyone in fixtures/api/mailboxes.json; its grants,
        // a 55-character name among them, in fixtures/api/mailboxes/1/grants.json). Pressed on the rendered button;
        // the Everyone entry, its hint or the long-named person not showing is a failure.
        const pressedAccess = await fr.evaluate(() => {
          const r = state.rows.find((x) => x.grant_everyone === true);
          const b = r && document.querySelector(`#mb-tbody tr[data-id="${r.id}"] [data-act="grants"]`);
          if (b) b.click();
          return !!b;
        });
        if (!pressedAccess) throw new Error('mailboxesDiv: no listed fixture mailbox is open to Everyone, or it has no Access button');
        await sleep(1000);
        const access = await fr.evaluate(() => {
          const tall = (n) => !!n && n.getBoundingClientRect().height > 0;
          const all = document.querySelector('#access-host .yc-acc-all');
          all.scrollIntoView({ block: 'center' });
          return {
            entry: tall(all) && tall(all.querySelector('.yc-flabel')),
            ticked: [...all.querySelectorAll('[data-acc-all]')].some((b) => tall(b) && b.checked),
            hint: tall(all.querySelector('.yc-hint')) && all.querySelector('.yc-hint').textContent.trim().length > 0,
            longName: [...document.querySelectorAll('#access-host .yc-acc-name')].some((n) => tall(n) && n.textContent.trim().length > 40),
          };
        });
        if (!Object.values(access).every(Boolean)) throw new Error(`mailboxesDiv: Access did not draw the Everyone entry with its tick and hint, and a long-named person (${JSON.stringify(access)})`);
        await sleep(300);
        await record('panel:mailboxesDiv:access', await measure(page, fr), await shot('panel_mailboxes_access'));
        await fr.evaluate(() => document.querySelector('#access-host [data-acc-act="close"]').click());
        // Retire (fixtures/api/mailboxes/3/retire.json: a long address, two aliases, scheduled messages, a sender with
        // users and one without), a refusal over it drawn by the page's own function, and Bring back (…/2/retire.json: two retired aliases, and no mail arriving at the provider). Pressed on
        // the rendered buttons, nothing sent. The retired row must say so where the list is narrow too.
        const opened = async (rowId) => {
          const there = await fr.evaluate((rowId) => {
            const b = document.querySelector(`#mb-tbody tr[data-id="${rowId}"] [data-act="retire"]`);
            if (!b || !(b.getBoundingClientRect().height > 0)) return false;
            b.click();
            return true;
          }, rowId);
          if (!there) throw new Error(`mailboxesDiv: mailbox ${rowId} does not show its Retire / Bring back button`);
          await sleep(1000);
          return fr.evaluate(() => {
            const tall = (n) => n.getBoundingClientRect().height > 0;
            const body = document.getElementById('mbr-body');
            return { go: tall(document.getElementById('mbr-go')) && document.getElementById('mbr-go').textContent, lines: [...body.querySelectorAll('li')].filter(tall).length, ticks: [...body.querySelectorAll('input')].filter(tall).length };
          });
        };
        const badge = await fr.evaluate(() => { const b = document.querySelector('#mb-tbody tr[data-id="2"] .badge.off'); return !!b && b.getBoundingClientRect().height > 0 && b.textContent; });
        if (badge !== 'retired') throw new Error('mailboxesDiv: the retired mailbox does not say so on its row');
        const retire = await opened(3);
        if (retire.go !== 'Retire' || retire.lines !== 16) throw new Error(`mailboxesDiv: the Retire dialog did not draw its lines (${JSON.stringify(retire)})`);
        await record('panel:mailboxesDiv:retire', await measure(page, fr), await shot('panel_mailboxes_retire'));
        await fr.evaluate(() => { retireSays(`${state.retiring.address} is already retired.`); document.getElementById('mbr-go').scrollIntoView({ block: 'end' }); });
        await sleep(300);
        await record('panel:mailboxesDiv:retire-refused', await measure(page, fr), await shot('panel_mailboxes_retire_refused'));
        await fr.evaluate(() => closeRetire());
        const back = await opened(2);
        if (back.go !== 'Bring back' || back.ticks !== 3) throw new Error(`mailboxesDiv: the Bring back dialog did not draw its two aliases' ticks and the provider's (${JSON.stringify(back)})`);
        await record('panel:mailboxesDiv:bring-back', await measure(page, fr), await shot('panel_mailboxes_bring_back'));
        // Its longest outcome: back, and the provider's half failed. Drawn by the page's own function, nothing sent.
        await fr.evaluate(() => {
          const r = state.retiring;
          drawRetire({ title: `${r.address} is back`, error: `${r.address} is back, but mail is still not arriving at Migadu for it. Migadu took the change, but still says that mail for ${r.address} does not arrive there. Try again, or change it at Migadu.`,
            body: [mk('h4', '', 'Switched on'), bullets([r.address]), providerButton('Try again', () => {}), mk('p', 'muted', `${RECEIVE_AGAIN} does the same later.`)] });
        });
        await sleep(300);
        await record('panel:mailboxesDiv:bring-back-partial', await measure(page, fr), await shot('panel_mailboxes_bring_back_partial'));
        await fr.evaluate(() => closeRetire());
        // The same read said that no mail arrives at the provider: the row says so, and offers it again. Then that
        // question, pressed, and the other one (Stop mail arriving) in its longest form, a mailbox with
        // forwards on a domain with a catch-all.
        const stopped = await fr.evaluate(() => {
          const tr = document.querySelector('#mb-tbody tr[data-id="2"]');
          const b = tr.querySelector('[data-act="receiving"]');
          const said = [...tr.querySelectorAll('.sub')].some((n) => n.textContent === 'not receiving at Migadu' && n.getBoundingClientRect().height > 0);
          if (!said || !b || !(b.getBoundingClientRect().height > 0)) return false;
          b.scrollIntoView({ block: 'center' });
          return b.textContent;
        });
        if (stopped !== 'Receive mail again') throw new Error('mailboxesDiv: the retired mailbox that receives no mail does not say so on its row, or does not offer it again');
        await sleep(300);
        await record('panel:mailboxesDiv:not-receiving', await measure(page, fr), await shot('panel_mailboxes_not_receiving'));
        await fr.evaluate(() => document.querySelector('#mb-tbody tr[data-id="2"] [data-act="receiving"]').click());
        await sleep(1000);
        const receive = await fr.evaluate(() => document.getElementById('mbr-go').textContent);
        if (receive !== 'Receive mail again') throw new Error(`mailboxesDiv: the Receive mail again question did not open (${receive})`);
        await record('panel:mailboxesDiv:receive-again', await measure(page, fr), await shot('panel_mailboxes_receive_again'));
        const stopLines = await fr.evaluate(() => {
          const long = (n) => `a-very-long-address-for-overflow-${n}@another-long-domain-name.test`;
          drawReceiving(false, { catch_all: [long('catch-all')], forwards: Array.from({ length: 12 }, (_, i) => ({ address: long(i), state: i ? 'confirmed' : 'waiting' })) });
          return [...document.querySelectorAll('#mbr-body li')].filter((n) => n.getBoundingClientRect().height > 0).length;
        });
        if (stopLines !== 6) throw new Error(`mailboxesDiv: the Stop mail arriving question did not draw its lines (${stopLines})`);
        await sleep(300);
        await record('panel:mailboxesDiv:stop-receiving', await measure(page, fr), await shot('panel_mailboxes_stop_receiving'));
        // … and the row's longest button, as it reads before a stop.
        await fr.evaluate(() => {
          closeRetire(); state.receiving.clear(); renderList();
          document.querySelector('#mb-tbody tr[data-id="2"] [data-act="receiving"]').scrollIntoView({ block: 'center' });
        });
        await sleep(300);
        await record('panel:mailboxesDiv:stop-button', await measure(page, fr), await shot('panel_mailboxes_stop_button'));
        // "At the mail provider" (fixtures/api/mail-provider.json) with one domain shown
        // (fixtures/api/mail-provider/domains/example-firm.test.json): the failing DNS checks, both tables and the
        // "not at the provider" list. Pressed on the rendered button; not showing is a failure.
        const pressed = await fr.evaluate(() => {
          const section = document.getElementById('mp-section');
          const btn = section && !section.hidden && section.querySelector('.mp-domain button');
          if (!btn || section.querySelectorAll('.mp-domain').length < 3) return false;
          btn.click();
          return true;
        });
        if (!pressed) throw new Error('mailboxesDiv: the mail provider section is not showing its domains');
        await sleep(1000);
        const drawn = await fr.evaluate(() => {
          const view = document.querySelector('#mp-section .mp-view:not([hidden])');
          if (!view) return null;
          view.scrollIntoView({ block: 'start' });
          const tall = (n) => n.getBoundingClientRect().height > 0;
          return { tables: [...view.querySelectorAll('table.list')].filter((t) => tall(t) && t.querySelectorAll('tbody td[data-col]').length).length, missing: [...view.querySelectorAll('ul li')].filter(tall).length, dns: [...view.querySelectorAll(':scope > div:first-child .sub')].filter(tall).length };
        });
        if (!drawn || drawn.tables !== 2 || drawn.missing !== 1 || drawn.dns !== 2) throw new Error(`mailboxesDiv: the shown domain did not draw its failing DNS checks, its two tables and its missing row (${JSON.stringify(drawn)})`);
        await sleep(300);
        await record('panel:mailboxesDiv:provider', await measure(page, fr), await shot('panel_mailboxes_provider'));
        // "Add to YisraCase", pressed on the row the fixture has no YisraCase mailbox for: the question in its
        // longest form (an existing sender, the first mailbox on the domain, a contact's email),
        // then the longest outcome (a refusal with both lists), drawn by the page's own function. Never sent.
        const asking = await fr.evaluate(() => {
          const btn = document.querySelector('#mp-section .mp-add');
          if (!btn || !(btn.getBoundingClientRect().height > 0)) return false;
          btn.click();
          return document.getElementById('mpa-backdrop').getBoundingClientRect().height > 0 && document.querySelectorAll('#mpa-body li').length === 7 && /\(#9\)/.test(document.getElementById('mpa-body').textContent);
        });
        if (!asking) throw new Error('mailboxesDiv: "Add to YisraCase" is not showing, or its question did not open');
        await sleep(300);
        await record('panel:mailboxesDiv:provider-add', await measure(page, fr), await shot('panel_mailboxes_provider_add'));
        await fr.evaluate(() => {
          const address = state.adding.address;
          drawAdd({
            title: `${address} was not added`, error: 'The new login could not read mail at Migadu.', go: true,
            body: [mk('h4', '', 'Done'), bullets([`A login made for YisraCase, yc-${address}, may still be at Migadu. Nothing uses it. YisraCase tries to remove it when the mailbox is added, and raises an alert if it cannot.`]),
              mk('h4', '', 'Not done'), bullets([`${address} was not added to YisraCase by this press.`])],
          });
        });
        await sleep(300);
        await record('panel:mailboxesDiv:provider-add-failed', await measure(page, fr), await shot('panel_mailboxes_provider_add_failed'));
        // The answer after a success, a Pabbly sender having the address (the longest of the server's sentences about one),
        // with its two controls (reading, Access), by the page's own nextSteps().
        const steps = await fr.evaluate(() => {
          const a = state.adding;
          const did = ['YisraCase made its own login on it at Migadu and tested it: it can read, and sign in to send.',
            `No sender was made or linked, so the mailbox cannot send from Comms: the sender with this address (#9) sends through Pabbly, which a mailbox cannot use. Change that on the Senders tab, then link it on the mailbox's row. Staff who send as ${a.address} now need Send on this mailbox to do it.`];
          const out = { mailbox: { id: 99, address: a.address, label: 'A long display name for the wrapping check' }, did };
          drawAdd({
            title: `${a.address} was added to YisraCase`,
            body: [mk('h4', '', 'What was done'), bullets(did), mk('h4', '', 'What to do next'), ...nextSteps(out, { hold() {}, leave: closeAdd, reload() {} })],
          });
          return [...document.querySelectorAll('#mpa-body .mp-next')].filter((n) => n.getBoundingClientRect().height > 0 && n.querySelector('input, button')).length;
        });
        if (steps !== 2) throw new Error(`mailboxesDiv: the answer after "Add to YisraCase" does not show its controls (${steps})`);
        await sleep(300);
        await record('panel:mailboxesDiv:provider-added', await measure(page, fr), await shot('panel_mailboxes_provider_added'));
        await fr.evaluate(() => closeAdd());
        // "Create a mailbox", pressed on the section's button: every line it can say on a domain nobody looked at, a
        // long name on the longest domain, the password closed; then on a domain with an ordinary sender for the
        // address (fixtures/api/email-credentials.json #1), the password field shown; then the longest outcome, drawn by
        // the page's own function. Never sent. A field, a line or the button not showing is a failure.
        const creating = await fr.evaluate(() => {
          const tall = (id) => document.getElementById(id).getBoundingClientRect().height > 0;
          const type = (id, v) => { const n = document.getElementById(id); n.value = v; n.dispatchEvent(new Event('input', { bubbles: true })); };
          if (!tall('mp-create')) return 'no button';
          document.getElementById('mp-create').click();
          const names = [...document.getElementById('mpc-domain').options].map((o) => o.value);
          type('mpc-domain', names.sort((a, b) => b.length - a.length)[0]);
          type('mpc-local', 'a-very-long-mailbox-name-that-is-about-to-be-created');
          type('mpc-name', 'A long display name for the wrapping check');
          return tall('mpc-backdrop') && tall('mpc-pass-none') && !tall('mpc-pass-fld') && document.querySelectorAll('#mpc-will li').length === 7 ? '' : document.getElementById('mpc-backdrop').innerText;
        });
        if (creating) throw new Error(`mailboxesDiv: "Create a mailbox" did not open with its fields and its seven lines (${creating})`);
        await sleep(300);
        await record('panel:mailboxesDiv:provider-create', await measure(page, fr), await shot('panel_mailboxes_provider_create'));
        const typing = await fr.evaluate(() => {
          const type = (id, v) => { const n = document.getElementById(id); n.value = v; n.dispatchEvent(new Event('input', { bubbles: true })); };
          type('mpc-domain', 'example-firm.test');
          type('mpc-local', 'accounts.receivable.and.billing');
          document.getElementById('mpc-pass-own').click();
          document.getElementById('mpc-pass').scrollIntoView({ block: 'center' });
          return document.getElementById('mpc-pass').getBoundingClientRect().height > 0 && /\(#1\)/.test(document.getElementById('mpc-will').textContent);
        });
        if (!typing) throw new Error('mailboxesDiv: "Create a mailbox" does not show its password field, or the sender the address has already');
        await sleep(300);
        await record('panel:mailboxesDiv:provider-create-password', await measure(page, fr), await shot('panel_mailboxes_provider_create_password'));
        await fr.evaluate(() => {
          const { address } = createTarget();
          drawCreate({
            title: `${address} was not created`, form: true,
            error: `Migadu refused to create ${address} (Migadu answered 400). It does not say why. The likely causes: the address is taken, the name is not allowed, or the password was refused.`,
            body: doneLists({ done: [], notDone: [`${address} was not created at Migadu by this press, and not added to YisraCase.`] }),
          });
          document.getElementById('mpc-title').scrollIntoView({ block: 'start' });
        });
        await sleep(300);
        await record('panel:mailboxesDiv:provider-create-failed', await measure(page, fr), await shot('panel_mailboxes_provider_create_failed'));
        // Created, and not brought in: the longest title, both lists and "Finish adding it".
        const finishing = await fr.evaluate(() => {
          const { address } = createTarget();
          drawCreate({
            title: `${address} was created, but not added to YisraCase`, finish: true,
            error: `The new login could not sign in to send at Migadu. ${address} exists at Migadu now, but was not brought into YisraCase.`,
            body: [...doneLists({ done: [`${address} was created at Migadu.`], notDone: [`${address} was not added to YisraCase.`, 'No sender was made for it.'] }),
              mk('p', '', 'Press Finish adding it to do that part again. It does not create the mailbox a second time.')],
          });
          document.getElementById('mpc-title').scrollIntoView({ block: 'start' });
          return document.getElementById('mpc-finish').getBoundingClientRect().height > 0;
        });
        if (!finishing) throw new Error('mailboxesDiv: "Finish adding it" is not showing');
        await sleep(300);
        await record('panel:mailboxesDiv:provider-create-partial', await measure(page, fr), await shot('panel_mailboxes_provider_create_partial'));
        await fr.evaluate(() => closeCreate());
        // The Phone lines tab: the list (fixtures/api/phone-lines/readable.json — an overlong name, an inactive
        // line), a line's Access (1/grants), the editor (admin, ../credentials) and Do-not-transcribe
        // (comms-archive/no-transcribe — a long note, an unbroken one). Each is pressed on the rendered
        // button, and one that did not draw is a failure.
        await fr.evaluate(() => document.getElementById('tab-phones').click()); await sleep(1000);
        const lines = await fr.evaluate(() => {
          const tall = (n) => !!n && n.getBoundingClientRect().height > 0;
          const rows = [...document.querySelectorAll('#phone-list tr[data-id]')].filter(tall);
          return {
            rows: rows.length >= 2,
            longName: rows.some((r) => tall(r.querySelector('.sub')) && r.querySelector('.sub').textContent.length > 45),
            inactive: rows.some((r) => tall(r.querySelector('[data-toggle="active"]')) && !r.querySelector('[data-toggle="active"]').checked),
            everyone: /\+ everyone/.test(rows.map((r) => r.innerText).join(' ')),
          };
        });
        if (!Object.values(lines).every(Boolean)) throw new Error(`mailboxesDiv: the Phone lines tab did not draw its lines (${JSON.stringify(lines)})`);
        await record('panel:mailboxesDiv:phone-lines', await measure(page, fr), await shot('panel_mailboxes_phone_lines'));
        await fr.evaluate(() => document.querySelector('#phone-list tr[data-id="1"] [data-action="access"]').click()); await sleep(1500);
        if (!await fr.evaluate(accessDrawn, '#phone-access-host')) throw new Error('mailboxesDiv: a line\'s Access did not draw a person, the Everyone entry and the Add row');
        await record('panel:mailboxesDiv:phone-access', await measure(page, fr), await shot('panel_mailboxes_phone_access'));
        await fr.evaluate(() => { document.querySelector('#phone-access-host [data-acc-act="close"]').click(); document.querySelector('#phone-list tr[data-id="1"] [data-action="edit"]').click(); }); await sleep(1000);
        const lineForm = await fr.evaluate(() => {
          const tall = (n) => !!n && n.getBoundingClientRect().height > 0;
          return tall(document.querySelector('#pl-backdrop .modal')) && document.getElementById('phone-number').value === '5555550100'
            && tall(document.getElementById('phone-credential-id')) && document.getElementById('phone-provider').options.length === 2;
        });
        if (!lineForm) throw new Error('mailboxesDiv: the phone line editor did not open with its line, providers and credential');
        await record('panel:mailboxesDiv:phone-editor', await measure(page, fr), await shot('panel_mailboxes_phone_editor'));
        await fr.evaluate(() => { document.getElementById('pl-cancel').click(); document.getElementById('phone-notx').click(); }); await sleep(1500);
        if (!await fr.evaluate(() => { const d = document.getElementById('noTxDialog'); return !!d && d.open && d.querySelectorAll('#noTxBody button').length >= 2; })) throw new Error('mailboxesDiv: Do-not-transcribe did not open with its fixture numbers');
        await record('panel:mailboxesDiv:phone-no-transcribe', await measure(page, fr), await shot('panel_mailboxes_phone_no_transcribe'));
        // The Senders tab: the three groups (fixtures/api/email-credentials.json — an overlong address and name, a
        // mailbox with the address and another linked in its place, a held marketing sender), the editor on the SMTP one (its longest
        // form; email-credentials/1, admin/users), the test dialog, and what Verify aliases found (2/verify-aliases).
        await fr.evaluate(() => { document.getElementById('noTxDialog').close(); document.getElementById('tab-senders').click(); }); await sleep(1000);
        const senders = await fr.evaluate(() => {
          const tall = (n) => !!n && n.getBoundingClientRect().height > 0;
          const group = (k) => [...document.querySelectorAll(`#sender-list tbody[data-kind="${k}"] tr[data-id]`)].filter(tall);
          const words = (k) => group(k).map((r) => r.innerText).join(' ');
          return {
            groups: ['mailbox', 'open', 'marketing'].every((k) => group(k).length >= 1),
            unlinked: /is not linked to this sender[^]*does not count/.test(words('mailbox')), open: /open to all staff/.test(words('open')), held: /held since/.test(words('marketing')),
          };
        });
        if (!Object.values(senders).every(Boolean)) throw new Error(`mailboxesDiv: the Senders tab did not draw its three groups (${JSON.stringify(senders)})`);
        await record('panel:mailboxesDiv:senders', await measure(page, fr), await shot('panel_mailboxes_senders'));
        await fr.evaluate(() => document.querySelector('#sender-list tr[data-id="1"] [data-action="edit"]').click()); await sleep(1000);
        const senderForm = await fr.evaluate(() => {
          const tall = (n) => !!n && n.getBoundingClientRect().height > 0;
          return tall(document.querySelector('#sd-backdrop .modal')) && document.getElementById('email-smtp-port').value === '465'
            && ['email-smtp-host', 'email-config-set', 'email-sig-preview'].every((id) => tall(document.getElementById(id))) && document.getElementById('email-owner').options.length > 1;
        });
        if (!senderForm) throw new Error('mailboxesDiv: the sender editor did not open with its SMTP fields, owners and signature');
        await record('panel:mailboxesDiv:sender-editor', await measure(page, fr), await shot('panel_mailboxes_sender_editor'));
        await fr.evaluate(() => { document.getElementById('email-cancel').click(); document.querySelector('#sender-list tr[data-id="1"] [data-action="test"]').click(); }); await sleep(500);
        if (!await fr.evaluate(() => document.getElementById('testEmailSend').getBoundingClientRect().height > 0)) throw new Error('mailboxesDiv: the sender test dialog did not open');
        await record('panel:mailboxesDiv:sender-test', await measure(page, fr), await shot('panel_mailboxes_sender_test'));
        await fr.evaluate(() => { document.getElementById('testEmailCancel').click(); document.querySelector('#sender-list tr[data-id="2"] [data-action="verify"]').click(); }); await sleep(1000);
        if (!await fr.evaluate(() => { const b = document.getElementById('aliasResultBody'); return b.getBoundingClientRect().height > 0 && b.querySelectorAll('li').length === 2; })) throw new Error('mailboxesDiv: Verify aliases did not draw its two fixture aliases');
        await record('panel:mailboxesDiv:sender-aliases', await measure(page, fr), await shot('panel_mailboxes_sender_aliases'));
        await fr.evaluate(() => { document.getElementById('aliasResultClose').click(); document.getElementById('tab-mailboxes').click(); });
      }
      // Manuals (manuals-ui S1): the real routes/manuals.js serves the repo's
      // manual/ (server.js), so these are real chapters. The pane's whole body
      // scrolls inside #content, so a wide table or a long identifier pushes
      // #content sideways without widening the document — these surfaces ALSO
      // fail when #content scrolls sideways (m.boxes). The chapters are the
      // three widest measured before the fix (wide tables, long inline code)
      // plus one whose overflow was prose; the drawer is the phone TOC.
      if (id === 'manualsDiv' && fr) {
        const MANUALS = [
          ['index', 'manualsLoad()'],
          ['section-03-YisraFlow', "manualsLoad('03-YisraFlow')"],
          ['03-YisraFlow-05-internal-functions', "manualsLoad('03-YisraFlow', '05-internal-functions')"],
          ['03-YisraFlow-15-triggers', "manualsLoad('03-YisraFlow', '15-triggers')"],
          ['05-Subsystems-13-custom-fields', "manualsLoad('05-Subsystems', '13-custom-fields')"],
          // unbreakable runs in PROSE, not code: API paths in its h2s
          ['02-YisraForms-11-api-reference', "manualsLoad('02-YisraForms', '11-api-reference')"],
          // search (S3): a term with many hits (50-row cap, highlighted
          // snippets), then the chapter its first result lands on (scrolled
          // to the heading, terms highlighted in prose, tables and code)
          ['search-workflow', "go(searchHash('workflow'))"],
          ['search-hit', "go(searchHash('workflow')).then(() => document.querySelector('.sr-item').click())"],
          ['drawer', "document.body.classList.add('toc-open')"],
        ];
        for (const [key, js] of MANUALS) {
          await fr.evaluate((js) => { try { return (0, eval)(js); } catch (e) { console.error(e); } }, js);
          await fr.waitForFunction(() => !document.querySelector('#content .state-msg'), { timeout: 10000 }).catch(() => {});
          await sleep(600);
          const m = await measure(page, fr);
          m.boxes = [await fr.evaluate(measureBox, '#content')];
          await record(`panel:manualsDiv:${key}`, m, await shot('panel_manuals_' + key));
        }
        await fr.evaluate(() => document.body.classList.remove('toc-open'));
      }
      // Booking Manager → the view editor on a branded view (BR1c: the brand picker, the brand's name on
      // the list rows — fixtures/api/booking-views.json, brands.json). A picker that is missing, or that
      // does not hold the view's brand, is a FAILURE.
      if (id === 'bookingDiv' && fr) {
        const picked = await fr.evaluate(async () => {
          const row = document.querySelector('tr[data-id="1"] td');
          if (!row) return null;
          row.click();
          await new Promise((res) => setTimeout(res, 500));
          const sel = document.getElementById('f-brand');
          if (sel) sel.scrollIntoView({ block: 'center' });
          return sel ? sel.value : null;
        });
        await sleep(400);
        const m = await measure(page, fr);
        // the modal scrolls its own content, so it is measured as a box
        m.boxes = picked === '1' ? [await fr.evaluate(measureBox, '#modal-backdrop .modal')]
          : [{ sel: `#f-brand (${picked === null ? 'the editor did not open' : 'holds "' + picked + '", not the view\'s brand'})`, missing: true }];
        await record('panel:bookingDiv:editor', m, await shot('panel_booking_editor'));
        await fr.evaluate(() => closeEditor());
        // → the Sources dialog of the same view (leads L3b, fixtures/api/booking-views/stats.json: ten tags, one of
        // 30 characters and one whose visits are not known apart, 64-character utm values, a 253-character host
        // as the referring site and again under By host, leads L3d).
        // The list's count cells are in the panel's own shot. A dialog that did not open, or that did not draw the
        // host, is a FAILURE.
        const drawn = await fr.evaluate(async () => {
          const b = document.querySelector('tr[data-id="1"] td.stats-cell button[data-action=sources]');
          if (!b) return null;
          b.click();
          await new Promise((res) => setTimeout(res, 300));
          if (!document.getElementById('st-backdrop').classList.contains('open')) return null;
          return Math.max(0, ...[...document.querySelectorAll('#st-body td.st-value')].map((td) => td.textContent.length));
        });
        await sleep(300);
        const ms = await measure(page, fr);
        ms.boxes = drawn === 253 ? [await fr.evaluate(measureBox, '#st-backdrop .modal')]
          : [{ sel: `#st-backdrop (${drawn === null ? 'the Sources dialog did not open' : 'its longest value is ' + drawn + ' characters, not the 253-character host'})`, missing: true }];
        await record('panel:bookingDiv:sources', ms, await shot('panel_booking_sources'));
        await fr.evaluate(() => closeSources());
      }
      // Landing Pages → editor (the hook row: create-hook button / role sentence, B3), fixtures/api/pages*
      if (id === 'landingPagesDiv' && fr) {
        await fr.evaluate(() => openEditor(4)); await sleep(1000);
        await record('panel:landingPagesDiv:editor', await measure(page, fr), await shot('panel_landing_editor'));
        // → the Addresses view (hosts-routes S2b, fixtures/api/host-routes.json: a long host, an
        // 8-segment path, a long tag and form key, a page that is gone) and its editor on the long
        // booking address. A view or editor that did not open is a FAILURE.
        await fr.evaluate(() => closeEditor());
        const listed = await fr.evaluate(async () => {
          document.getElementById('tab-addresses').click();
          await new Promise((res) => setTimeout(res, 300));
          return document.querySelectorAll('#addr-region tr[data-addr-id]').length;
        });
        const ma = await measure(page, fr);
        if (listed !== 5) ma.boxes = [{ sel: `#addr-region (${listed} address rows, not 5)`, missing: true }];
        await record('panel:landingPagesDiv:addresses', ma, await shot('panel_landing_addresses'));
        const opened = await fr.evaluate(async () => {
          document.querySelector('#addr-region tr[data-addr-id="2"] button[data-action=edit]').click();
          await new Promise((res) => setTimeout(res, 800));
          return document.getElementById('addr-backdrop').classList.contains('open') ? document.getElementById('a-target').value : null;
        });
        const me = await measure(page, fr);
        me.boxes = opened === 'mediate' ? [await fr.evaluate(measureBox, '#addr-backdrop .modal')]
          : [{ sel: `#addr-backdrop (${opened === null ? 'the editor did not open' : 'points at "' + opened + '", not the row\'s view'})`, missing: true }];
        await record('panel:landingPagesDiv:addressEditor', me, await shot('panel_landing_address_editor'));
        await fr.evaluate(() => { closeAddrEditor(); document.getElementById('tab-pages').click(); });
        // → back on Pages, the Sources dialog of the page (leads L3d, fixtures/api/pages/stats.json: ten tags, one of 30
        // characters, a 100-character utm value, a 253-character referring host and, under By host, a 255-character
        // host). The list's count cells are in the panel's own shot. A dialog that did not open, or that did not draw
        // the host, is a FAILURE.
        const drawnP = await fr.evaluate(async () => {
          const b = document.querySelector('tr[data-id="4"] td.stats-cell button[data-action=sources]');
          if (!b) return null;
          b.click();
          await new Promise((res) => setTimeout(res, 300));
          if (!document.getElementById('st-backdrop').classList.contains('open')) return null;
          return Math.max(0, ...[...document.querySelectorAll('#st-body td.st-value')].map((td) => td.textContent.length));
        });
        await sleep(300);
        const mp = await measure(page, fr);
        mp.boxes = drawnP === 255 ? [await fr.evaluate(measureBox, '#st-backdrop .modal')]
          : [{ sel: `#st-backdrop (${drawnP === null ? 'the Sources dialog did not open' : 'its longest value is ' + drawnP + ' characters, not the 255-character host'})`, missing: true }];
        await record('panel:landingPagesDiv:sources', mp, await shot('panel_landing_sources'));
        await fr.evaluate(() => closeSources());
      }
      // Tools (SU) → the editor on a restricted tool, its roles showing (launcher-nits L5), fixtures/api/tools*
      if (id === 'toolsDiv' && fr) {
        await fr.evaluate(() => openEditor(3)); await sleep(800);
        const m = await measure(page, fr);
        const shown = await fr.evaluate(() => getComputedStyle(document.getElementById('f-vis-roles')).display !== 'none');
        const gone = await fr.evaluate(() => { document.getElementById('f-vis-all').click(); return getComputedStyle(document.getElementById('f-vis-roles')).display === 'none'; });
        await fr.evaluate(() => document.getElementById('f-vis-some').click());
        if (!shown || !gone) m.boxes = [{ sel: `#f-vis-roles (${shown ? 'not hidden on Everyone' : 'not shown'})`, missing: true }];
        await record('panel:toolsDiv:editor', m, await shot('panel_tools_editor'));
        await fr.evaluate(() => closeEditor());
      }
      // (can_edit_firm, 38-40-character labels, a long href, a long picker title). The tab is gated
      // on can_edit_firm, so one that never opened is a FAILURE here (a missing box), not a quiet
      // capture of whichever tab was showing.
      if (id === 'caseConfigDiv' && fr) {
        const opened = await fr.evaluate(() => {
          switchSubPage('firm');
          const b = document.getElementById('tabnav-firm');
          return !!b && !b.hidden && b.classList.contains('active');
        });
        await sleep(1500);
        const m = await measure(page, fr);
        if (!opened) m.boxes = [{ sel: '#tabnav-firm (the Firm tab did not open)', missing: true }];
        await record('panel:caseConfigDiv:firm', m, await shot('panel_caseconfig_firm'));
      }
      // …its "Arrange pages and defaults…" (ui-custom S6c-3): the layout editor in firm mode, drawn in
      // the top document over the fixture firm layout (More with Clio in row 5 and the long firm labels,
      // the Admin page minus Scratch) — Home, Sidebar, More Features and Admin, then More's picker open. Its body scrolls
      // and clips sideways, so m.boxes checks it. Nothing is edited, so it closes without a prompt. Then
      // the Firm tab's History on "Pages and defaults" with a version's View open.
      if (id === 'caseConfigDiv' && fr) {
        const ff = page.frames().find((f) => /caseconfig\/firm\.html/.test(f.url()));
        const ok = !!ff && await ff.evaluate(async () => {
          const b = document.querySelector('[data-act="arrange"]');
          if (!b) return false;
          b.click();
          for (let i = 0; i < 40 && !(window.top.ycLayoutEditor && window.top.ycLayoutEditor.isOpen()); i++) await new Promise((r) => setTimeout(r, 100));
          return window.top.ycLayoutEditor.isOpen() && window.top.ycLayoutEditor.scope() === 'firm';
        });
        const firmBox = async (m) => {
          m.boxes = ok ? [await page.evaluate(measureBox, '#ycLayoutEditor .yle-body'), await page.evaluate(measureCrammed, '#ycLayoutEditor .yle-tab')]
            : [{ sel: '#ycLayoutEditor (firm mode did not open)', missing: true }];
          return m;
        };
        for (const pane of ['home', 'sidebar', 'pages']) {
          if (ok) { await page.evaluate((p) => document.querySelector(`#ycLayoutEditor .yle-tab[data-pane="${p}"]`).click(), pane); await sleep(300); }
          await record('panel:caseConfigDiv:firm-editor:' + pane, await firmBox(await measure(page, null)), await shot('panel_caseconfig_firm_editor_' + pane));
          if (!ok) break;
        }
        if (ok) {
          await page.evaluate(() => {
            const sf = 'page:firm:more:tiles';   // More Features' tiles (a firm page since C4)
            document.querySelector('#ycLayoutEditor .yle-tab[data-pane="pages"]').click();
            document.querySelector(`#ycLayoutEditor .yle-sec[data-sf="${sf}"] [data-act="pick"]`).click();
            document.querySelector(`#ycLayoutEditor .yle-sec[data-sf="${sf}"] .yle-picker`).scrollIntoView();
          }); await sleep(400);
          await record('panel:caseConfigDiv:firm-editor:more-picker', await firmBox(await measure(page, null)), await shot('panel_caseconfig_firm_editor_more_picker'));
          await page.evaluate(() => ycLayoutEditor.close()); await sleep(300);
          await ff.evaluate(async () => {
            const wait = () => new Promise((r) => setTimeout(r, 400));
            document.querySelector('[data-act="history"]').click(); await wait();
            const d = document.querySelector('[data-hist-doc="layout"]'); if (d) d.click(); await wait();
            const v = document.querySelector('.fm-ver [data-ver-act="view"]'); if (v) v.click(); await wait();
            const h = document.getElementById('fm-history'); if (h) h.scrollIntoView();
          }); await sleep(400);
          const hm = await measure(page, fr);
          await record('panel:caseConfigDiv:firm-history-layout', hm, await shot('panel_caseconfig_firm_history_layout'));
        }
      }
      // Settings arc: the Firm tab's settings — a setting's History open
      // (fixtures/api/app-settings/firm_name/history.json: an overlong name) —
      // then every other Config sub-tab as the holder (Contact Roles, Lists,
      // System and the vocabulary tabs; a tab that does not open is a FAILURE),
      // then the staff persona: Config read-only (the banner, write controls
      // gone) on the vocabulary tabs, and back.
      if (id === 'caseConfigDiv' && fr) {
        const ff = page.frames().find((f) => /caseconfig\/firm\.html/.test(f.url()));
        await fr.evaluate(() => switchSubPage('firm')); await sleep(600);
        const histOk = !!ff && await ff.evaluate(async () => {
          const b = document.querySelector('[data-key="firm_name"] [data-ycsr="history"]');
          if (!b) return false;
          b.click();
          await new Promise((r) => setTimeout(r, 800));
          b.closest('[data-key]').scrollIntoView();
          return b.getAttribute('aria-expanded') === 'true';
        }); await sleep(400);
        const hm = await measure(page, fr);
        if (!histOk) hm.boxes = [{ sel: '[data-key="firm_name"] History (did not open)', missing: true }];
        await record('panel:caseConfigDiv:firm-setting-history', hm, await shot('panel_caseconfig_firm_setting_history'));
        // Follow-ups F0: the Automated acknowledgements section, three stops so the
        // screenshots show all of it — its head and switches, the response-time row
        // (a long description) with the subject, and the email-body template (the
        // longest description and the seeded wording) with the text template. Fewer
        // than its 9 rows, or a stop that is not there, is a FAILURE (a missing box).
        for (const [stop, sel] of [['', '#fm-sec-acks'], ['-response-time', '#fm-sec-acks [data-key="web_ack_response_time"]'], ['-email-body', '#fm-sec-acks [data-key="web_ack_email_body"]']]) {
          const ackRows = ff ? await ff.evaluate((q) => {
            const el = document.querySelector(q);
            if (!el) return -1;
            el.scrollIntoView();
            return document.querySelectorAll('#fm-sec-acks .ycsr-row').length;
          }, sel) : -1;
          await sleep(400);
          const am = await measure(page, fr);
          if (ackRows !== 9) am.boxes = [{ sel: `${sel} (${ackRows < 0 ? 'not there' : ackRows + ' rows, expected 9'})`, missing: true }];
          await record('panel:caseConfigDiv:firm-acks' + stop, am, await shot('panel_caseconfig_firm_acks' + stop.replace('-', '_')));
        }

        const subs = await fr.evaluate(() => SUB_PAGES.map((p) => p.id).filter((x) => x !== 'firm'));
        const openSub = async (sub) => {
          const ok = await fr.evaluate((x) => {
            switchSubPage(x);
            const b = document.getElementById('tabnav-' + x);
            return !!b && !b.hidden && b.classList.contains('active');
          }, sub);
          await sleep(1500);
          return ok;
        };
        for (const sub of subs) {
          const ok = await openSub(sub);
          const m = await measure(page, fr);
          if (!ok) m.boxes = [{ sel: `#tabnav-${sub} (the ${sub} tab did not open)`, missing: true }];
          await record('panel:caseConfigDiv:' + sub, m, await shot('panel_caseconfig_' + sub));
        }
        // Brands (BR1c, fixtures/api/brands.json: a long name / slug / email / link, a sender that is no
        // longer offered, a retired brand) — the editor open on the long one, top and bottom (the actions
        // row). An editor that did not open, or opened without its Save, is a FAILURE.
        const brandsEditor = async (key, wantSave) => {
          const ok = await openSub('brands');
          const bf = page.frames().find((f) => /caseconfig\/brands\.html/.test(f.url()));
          const state = ok && bf ? await bf.evaluate(async () => {
            const ed = document.getElementById('br-editor');
            if (ed.hidden) {
              const r = document.querySelector('[data-br-open="1"]');
              if (!r) return null;
              r.click();
              await new Promise((res) => setTimeout(res, 600));
            }
            ed.scrollIntoView();
            return { open: !ed.hidden, save: getComputedStyle(document.getElementById('br-save')).display !== 'none' };
          }) : null;
          await sleep(300);
          // The page scrolls inside #wrap under a body that clips, so the document never widens and
          // measureDoc skips what a clipping ancestor holds: #wrap is measured as a box, both times.
          const good = !!state && state.open && state.save === wantSave;
          const boxes = async () => (good ? [await bf.evaluate(measureBox, '#wrap')]
            : [{ sel: `brands editor (${!state || !state.open ? 'did not open' : 'Save ' + (wantSave ? 'missing' : 'shown read-only')})`, missing: true }]);
          const m = await measure(page, fr);
          m.boxes = await boxes();
          await record('panel:caseConfigDiv:' + key, m, await shot('panel_caseconfig_' + key.replace(/[^a-z]+/g, '_')));
          if (bf) await bf.evaluate(() => { const w = document.getElementById('wrap'); w.scrollTop = w.scrollHeight; }).catch(() => {});
          await sleep(300);
          const mb = await measure(page, fr);
          mb.boxes = await boxes();
          await record('panel:caseConfigDiv:' + key + ':bottom', mb, await shot('panel_caseconfig_' + key.replace(/[^a-z]+/g, '_') + '_bottom'));
        };
        await brandsEditor('brands-editor', true);

        await persona('staff');
        await fr.evaluate(() => location.reload()); await sleep(2500);
        for (const sub of subs.filter((x) => x !== 'system')) {
          const ok = await openSub(sub);
          const banner = await fr.evaluate(() => { const b = document.getElementById('ro-banner'); return !!b && !b.hidden; });
          const m = await measure(page, fr);
          if (!ok || !banner) m.boxes = [{ sel: `${sub} read-only (${ok ? 'no banner' : 'tab did not open'})`, missing: true }];
          await record('panel:caseConfigDiv:readonly:' + sub, m, await shot('panel_caseconfig_readonly_' + sub));
        }
        await brandsEditor('readonly:brands-editor', false);
        await persona('su');
        await fr.evaluate(() => location.reload()); await sleep(2000);
      }
      // Portal Manager → Cards with a BRAND's card open (Brands BR13,
      // fixtures/api/portal-cards-admin/*: a long key, title and link; the brand
      // is brands.json's long-named one): the list's portal note and the editor's
      // Portal picker. A picker that is missing, or not on the card's brand, is a FAILURE.
      if (id === 'portalManagerDiv' && fr) {
        const cf = page.frames().find((f) => /portaladmin\/portalCards\.html/.test(f.url()));
        const picked = cf ? await cf.evaluate(() => {
          if (typeof selectCard !== 'function') return null;
          selectCard(4);
          const el = document.getElementById('f-portal');
          if (!el || !document.querySelector('.portal-note')) return null;
          el.scrollIntoView();
          return el.value;
        }) : null;
        await sleep(600);
        const m = await measure(page, fr);
        if (picked !== '1') m.boxes = [{ sel: `#f-portal (${picked === null ? 'the editor did not open, or no portal note in the list' : 'holds "' + picked + '", not the card\'s brand'})`, missing: true }];
        await record('panel:portalManagerDiv:cards-editor', m, await shot('panel_portal_manager_cards_editor'));
      }
      // Portal Manager → Settings (the portal's settings home: the three emails /
      // callback-task keys, PUT-only saves), fixtures/api/app-settings.json
      if (id === 'portalManagerDiv' && fr) {
        await fr.evaluate(() => switchSubPage('settings')); await sleep(1500);
        await record('panel:portalManagerDiv:settings', await measure(page, fr), await shot('panel_portal_manager_settings'));
      }
      // CTA Links → Link defaults (opened: it loads on first open)
      if (id === 'ctaLinksDiv' && fr) {
        const ok = await fr.evaluate(() => { const d = document.getElementById('cta-defaults'); if (!d || d.hidden) return false; d.open = true; d.scrollIntoView(); return true; });
        await sleep(1200);
        const m = await measure(page, fr);
        if (!ok) m.boxes = [{ sel: '#cta-defaults (not shown)', missing: true }];
        await record('panel:ctaLinksDiv:defaults', m, await shot('panel_cta_links_defaults'));
      }
    }
    // Connect an AI app (the MCP OAuth consent pane, P1a-3). It sits in no layout, so no tile
    // above opens it: it is opened the way /oauth/authorize does, by the deep link's rest
    // (?open=tabPanel~mcpConnect~req-<id>), fixtures/api/mcp-oauth/request/<id>.json — a long
    // loopback return address, a long unbroken client id and name, and both warnings showing.
    // A pane that did not open, or did not draw the request, fails the run. The fixture also offers
    // "Who it acts as" (AI user B1: two AI users, one with a name of the full 20 characters): the
    // choice is in the first state, unticked; the last state is the pane with an AI user chosen
    // (the picker open, the levels in the AI user's wording, the two reset notices put away) and
    // the write level ticked again for its password form.
    {
      if (!await page.evaluate(() => wsRestoreDrill('tabPanel', 'mcpConnect~req-SurveyRequestId0000001'))) throw new Error('mcpConnectDiv: the deep link did not open the consent pane');
      await sleep(2500);
      const fr = await frameOf(page, `document.querySelector('#mcpConnectDiv iframe')`);
      const drawn = fr && await fr.evaluate(() => !document.getElementById('ask').hidden && !document.getElementById('resetWarn').hidden && !document.getElementById('loopWarn').hidden
        && !document.getElementById('actAsBox').hidden && document.getElementById('actMe').checked && document.getElementById('aiPick').hidden
        && document.getElementById('redirect').textContent.startsWith('http://localhost:53124/callback/'));
      if (!drawn) throw new Error('mcpConnectDiv: the consent pane did not draw the fixture request');
      await record('panel:mcpConnectDiv:request', await measure(page, fr), await shot('panel_mcp_connect_request'));
      // The write level (P3): the fixture offers it; ticking it puts the password form in the pane.
      const asked = await fr.evaluate(() => { const cb = document.querySelector('#levels input[value="write"]'); if (!cb) return false; cb.click(); return !!document.querySelector('#pwSlot .pwAsk .pwField'); });
      if (!asked) throw new Error('mcpConnectDiv: ticking the write level did not show the password form');
      await sleep(300);
      await record('panel:mcpConnectDiv:write', await measure(page, fr), await shot('panel_mcp_connect_write'));
      // Act as an AI user (AI user B1): the radio's own click; the picker, the other lead line, no reset notice.
      const asAi = await fr.evaluate(() => { document.getElementById('actAi').click(); const cb = document.querySelector('#levels input[value="write"]'); if (cb) cb.click();
        return !document.getElementById('aiPick').hidden && document.querySelectorAll('#aiUser option').length === 2 && !document.getElementById('leadAi').hidden && document.getElementById('leadMe').hidden
          && document.getElementById('resetWarn').hidden && !!document.querySelector('#pwSlot .pwAsk .pwField'); });
      if (!asAi) throw new Error('mcpConnectDiv: choosing "Act as an AI user" did not draw the picker and the AI user\'s levels');
      await sleep(300);
      await record('panel:mcpConnectDiv:aiuser', await measure(page, fr), await shot('panel_mcp_connect_aiuser'));
    }
    // AI connections (the connector's connections page, P1a-4b). In no layout either: opened by
    // its deep link. fixtures/api/mcp-oauth/connections.json — a superuser looking at everyone's:
    // long unbroken names and addresses, a connection that no longer works, an ended one, and
    // the settings card with a long approved address — and the viewer's own working connection
    // with its developer tools on (the state line and its two buttons) — and two connections that
    // act as an AI user (AI user B1): one the viewer approved (a 20-character name, "Approved by:
    // you" and the line that it does not act as them), one approved by someone with a long name
    // who is no longer an active superuser (its state line). Measured as drawn, with
    // the developer tools' question open (what the level opens, before the password), and again
    // with an ending half-confirmed (its two buttons side by side).
    {
      if (!await page.evaluate(() => wsRestoreDrill('tabPanel', 'mcpConnections'))) throw new Error('mcpConnectionsDiv: the deep link did not open the connections page');
      await sleep(2500);
      const fr = await frameOf(page, `document.querySelector('#mcpConnectionsDiv iframe')`);
      const drawn = fr && await fr.evaluate(() => document.querySelectorAll('#list .conn').length === 6 && document.querySelectorAll('#list .conn .aiMark').length === 2 && !document.getElementById('settings').hidden
        && document.getElementById('redirects').value.split('\n').length === 3);
      if (!drawn) throw new Error('mcpConnectionsDiv: the connections page did not draw the fixture');
      await record('panel:mcpConnectionsDiv:list', await measure(page, fr), await shot('panel_mcp_connections_list'));
      const devDrawn = await fr.evaluate(() => document.querySelectorAll('#list .dev:not(.wr)').length === 1 && document.querySelectorAll('#list .dev:not(.wr) .row button').length >= 2 && document.querySelectorAll('#list .dev.wr button').length === 1);
      if (!devDrawn) throw new Error('mcpConnectionsDiv: the developer tools of the viewer\'s own connection were not drawn');
      await fr.evaluate(() => { document.querySelector('#list .dev:not(.wr) .row button').click(); });
      await sleep(400);
      const devAsked = await fr.evaluate(() => { const a = document.querySelector('#list .dev:not(.wr) .devAsk'); return !!a && !a.hidden && [...a.querySelectorAll('button')].some((b) => b.textContent === 'Yes, renew'); });
      if (!devAsked) throw new Error('mcpConnectionsDiv: the Renew button did not show what developer tools open');
      await record('panel:mcpConnectionsDiv:devask', await measure(page, fr), await shot('panel_mcp_connections_devask'));
      await fr.evaluate(() => { [...document.querySelectorAll('#list .dev:not(.wr) .devAsk button')].find((b) => b.textContent === 'Not now').click(); });
      await sleep(200);
      await fr.evaluate(() => { document.querySelector('#list .conn button.end').click(); });
      await sleep(400);
      const asked = await fr.evaluate(() => [...document.querySelectorAll('#list .conn button')].filter((b) => !b.hidden && b.textContent === 'Yes, end it').length === 1);
      if (!asked) throw new Error('mcpConnectionsDiv: the End button did not ask for a second click');
      await record('panel:mcpConnectionsDiv:confirm', await measure(page, fr), await shot('panel_mcp_connections_confirm'));
    }
    // Tenants (the platform operator's read-only registry page, tenancy PC2). In no layout: opened by
    // its deep link, which the launcher follows on the platform tenant only (R1: fixtures/firm-data.json
    // says `platform: true` — without it the item is in nobody's launcher and this step fails). fixtures/api/admin/platform/tenants.json — four tenants: the firm itself, one
    // with a 63-character slug, long unbroken host names and two migrations behind (one with a long
    // unbroken script name), a suspended one whose database gives no answer, one being provisioned;
    // a registry line with a failed read. Measured as the list (its table scrolls inside its own
    // box), and with the long tenant's detail open (fixtures/api/admin/platform/tenants/<slug>.json:
    // hosts, the provisioning ledger with a long unbroken detail, the last migrations).
    {
      if (!await page.evaluate(() => wsRestoreDrill('tabPanel', 'adminPlatformTenants'))) throw new Error('platformTenantsDiv: the deep link did not open the Tenants page');
      await sleep(2500);
      const fr = await frameOf(page, `document.querySelector('#platformTenantsDiv iframe')`);
      const drawn = fr && await fr.evaluate(() => document.querySelectorAll('#rows tr.tenant').length === 4 && !document.getElementById('tableBox').hidden
        && /1 read in a row failed/.test(document.getElementById('registryLine').textContent));
      if (!drawn) throw new Error('platformTenantsDiv: the Tenants page did not draw the fixture');
      await record('panel:platformTenantsDiv:list', await measure(page, fr), await shot('panel_platform_tenants_list'));
      await fr.evaluate(() => { document.querySelectorAll('#rows tr.tenant')[1].querySelector('button.slug').click(); });
      await sleep(1200);
      const opened = await fr.evaluate(() => !document.getElementById('detailCard').hidden && document.querySelectorAll('#detailBody table').length === 3
        && document.querySelectorAll('#detailBody ul.plain li.mono').length === 2
        && !!document.getElementById('driftCheck') && document.querySelectorAll('#detailBody ul.plain li:not(.mono)').length === 12);
      if (!opened) throw new Error('platformTenantsDiv: a click on a tenant did not open its detail');
      await fr.evaluate(() => { document.getElementById('detailCard').scrollIntoView(); });
      await sleep(300);
      await record('panel:platformTenantsDiv:detail', await measure(page, fr), await shot('panel_platform_tenants_detail'));
    }
  }

  if (ONLY.has('files')) {
    for (const [kind, label, id] of [['case', '26-99999', 'TESTCASE1'], ['client', 'Jane Testcase', '9001']]) {
      await page.evaluate((k, l, i) => addFile(l, k, i), kind, label, id); await sleep(3000);
      // Wait for the file page to draw its tabs: under load 3 s is not enough,
      // and a page read too early yields 0 tabs = 0 surfaces, silently (all 19
      // case:* surfaces vanished at 1000px, 2026-10-27, exit 0). A page that
      // draws none within the wait is recorded as a FAILED surface instead.
      let fr = null, tabs = [];
      for (const end = Date.now() + 20000; !tabs.length && Date.now() < end; ) {
        fr = await frameOf(page, VISIBLE_TAB_FRAME);
        if (fr) tabs = await fr.evaluate(() => [...document.querySelectorAll('.tab')].filter((t) => t.offsetParent)
          .map((t, i) => ({ i, text: t.textContent.trim().replace(/\s+/g, ' ') }))).catch(() => []);
        if (!tabs.length) await sleep(500);
      }
      if (!tabs.length) {
        const m = await measure(page, fr);
        m.boxes = [{ sel: `${kind} file ${id} (drew no tabs within 23 s)`, missing: true }];
        await record(`${kind}:(no tabs)`, m, await shot(`${kind}_no_tabs`));
        continue;
      }
      await fr.evaluate(() => window.Swal && Swal.close());
      for (const t of tabs) {
        if (t.text === 'Refresh') continue;           // opens a reload confirm
        await fr.evaluate((i) => [...document.querySelectorAll('.tab')].filter((t) => t.offsetParent)[i].click(), t.i);
        await sleep(1800);
        await fr.evaluate(() => window.Swal && Swal.close());
        await record(`${kind}:${t.text}`, await measure(page, fr), await shot(`${kind}_${t.i}_${t.text}`));
      }
    }
  }

  if (ONLY.has('dialogs')) {
    const DIALOGS = [
      ['new-client', 'newContact()'],
      // the existing-contact box (fixtures/api/contact-lookup: a long name,
      // a phone match and an email match), opened by submitting the dialog
      ['new-client-match', "newContact(); setTimeout(() => { E('NCName').value = 'Jane Testcase'; E('NCPhone').value = '(313) 555-0100'; E('NCEmail').value = 'jane@example.com'; Swal.clickConfirm(); }, 600)"],
      ['new-case', 'NewCaseForm()'],
      ['new-appt', 'newApptDialog({ contactPick: true, casePick: true })'],
      ['new-event', 'newEventDialog({ linkPick: true })'],
      ['reschedule', "apptUpdate(7000, 'Reschedule', '2026-10-07T10:00')"],
      ['show-appt', 'showAppt(7000)'],
      // a staff link to one document (/?document=<id>): fixtures/api/documents/9001(.json, /view.json), a long name and path to wrap
      ['document-link', 'showDocument(9001)'],
      // the Calendar list's deadline quick actions (scripts.js, U9b-P2)
      ['deadline-complete', 'eventCompleteDeadline(8000)'],
      ['deadline-cancel', 'eventCancelDeadline(8000)'],
      ['adopt-docket', "CaseAdoptDialog('2:26-bk-41234')"],
      ['adopt-phone', "OrphanAdoptDialog('3135550100', 'phone')"],
      // The Columns modals (R1) — cases and contacts as the representatives
      // (the four tabs share ycColsDialog; only the row lists differ). Each
      // first turns its fixture cf column ON (fixtures/api/field-defs.json
      // flags cf_court / cf_referral_source_detail), so the shot carries the
      // modal over a table whose header includes a custom column — the
      // long-label row and the grown header both face the width check.
      ['cases-columns', "openMainTab('tabCases'); setTimeout(() => { casesColsSave({ orderedKeys: CASES_COLUMNS.map((c) => c.key), checkedKeys: [...new Set(casesColsVis.map((c) => c.key).concat('cf_court'))] }); casesColsDialog(); }, 500)"],
      ['contacts-columns', "openMainTab('tabContacts'); setTimeout(() => { contactsColsSave({ orderedKeys: CONTACT_COLUMNS.map((c) => c.key), checkedKeys: [...new Set(contactsColsVis.map((c) => c.key).concat('cf_referral_source_detail'))] }); contactsColsDialog(); }, 500)"],
    ];
    for (const [key, js] of DIALOGS) {
      await page.evaluate(() => Swal.close()); await sleep(300);
      await page.evaluate((js) => { try { (0, eval)(js); } catch (e) { console.error(e); } }, js); await sleep(1800);
      const fr = await frameOf(page, `document.querySelector('.swal2-popup iframe')`);
      await record(`dialog:${key}`, await measure(page, fr), await shot('dialog_' + key));
    }
    await page.evaluate(() => Swal.close());

    // Comms composers (mailbox S3): they live in the comms pane, not the shell —
    // opened through the pane's own functions (top-level names of its one
    // inline script), with fixtures/api/mail/identities.json and
    // …/messages/301/reply.json (long names / addresses / subject to wrap).
    const PANE_DIALOGS = [
      ['comms-compose', 'openCompose()'],
      ['comms-reply-all', 'openMessage(state.messages[0]).then(() => openReply(state.thread.messages.find((m) => m.id === 301), true))'],
      // Email attachments S3: File attachments (fixtures/api/mail/attachments/preview.json — every tag, a long
      // unbroken file name, a move row, a long reviewer name) opened from an email whose card shows a Filed chip
      // (…/threads/t1%40example-firm.test.json part 3 — that card alone is comms-thread-files), and the
      // list's select mode with every row ticked.
      ['comms-thread-files', "openMessage(state.messages[0]).then(() => { const a = document.querySelector('.mcard.anchor .atts'); if (a) a.scrollIntoView(); })"],
      // The reader's "Read by" line at its longest (the same fixture's message 298: a full name for want of
      // initials, two digits in day and hour), its folded card opened.
      ['comms-read-by', "openMessage(state.messages[0]).then(() => { const c = document.querySelector('.mcard[data-id=\"298\"]'); if (c) { c.querySelector('.mhead').click(); c.scrollIntoView(); } })"],
      ['comms-file-attachments', 'openMessage(state.messages[0]).then(() => openFileDialog([301, 300]))'],
      // T2: the Tags window of an open conversation (fixtures/api/comm-tags.json — ten tags, so its search box shows,
      // a 30-character unbroken name; …/messages/301/tags.json — four on it and the last changes), its New tag…
      // step, and the list narrowed to the longest name (the filter button says it).
      ['comms-tags', 'openMessage(state.messages[0]).then(() => openTags())'],
      ['comms-tag-new', "openMessage(state.messages[0]).then(() => openTagDialog({ mode: 'thread', conv: mailConv(301, 't1@example-firm.test') })).then(() => { E('tag-new-btn').click(); E('tag-create').scrollIntoView(); })"],
      ['comms-tag-filter', "loadTagList().then(() => pickTagFilter(state.tagList.find((t) => t.name.length === 30)))"],
      ['comms-select', 'setSelectMode(true); for (const m of state.messages) state.sel.add(m.id); renderList()'],
    ];
    for (const [key, js] of PANE_DIALOGS) {
      await page.evaluate(() => openMainTab('tabComms')); await sleep(1500);
      const fr = await frameOf(page, VISIBLE_TAB_FRAME);
      if (!fr) { await record(`dialog:${key}`, await measure(page, null), await shot('dialog_' + key)); continue; }
      await fr.evaluate((js) => { try { return (0, eval)(js); } catch (e) { console.error(e); } }, js); await sleep(1500);
      await record(`dialog:${key}`, await measure(page, fr), await shot('dialog_' + key));
      await fr.evaluate(() => { if (state.composer) closeComposer(state.composer, { keepDraft: false }); if (state.fa) closeFileDialog(); if (state.sel) setSelectMode(false); closeTags(); if (state.tagFilter) toggleTagFilter(); closeThread(); });
    }

    // Follow-ups F4 (public/followups.html): the plain tab pass measures the rows
    // (fixtures/api/followups.json — every group at once, since the mock ignores the
    // query: a long name, an overlong address, a long want holding an unbroken URL,
    // four channel badges, a snoozed lead, a closed row and two dropped rows — one closed by
    // T5's expiry, whose reason reads "no message, closed"); these open
    // the folded unknown-callers group and the page's six dialogs (Details from
    // fixtures/api/followups/1.json: a long subject, an unbroken text, a withheld
    // recording; F4b: the Flag and Report-a-problem dialog, a flagged row with a long
    // reviewer name, a Low row). Opened through the pane's own top-level names; a stop
    // that does not open (no pane, no dialog) is measured as it stands.
    const FU_STOPS = [
      ['followups-unknown-open', "document.querySelector('#fu-list [data-act=\"group\"][data-group=\"unknown_calls\"]').click()"],
      ['followups-details', 'fuShowDetail(1)'],
      ['followups-snooze', 'fuSnooze(fuData.rows[0])'],
      ['followups-reassign', 'fuReassign(fuData.rows[0])'],
      ['followups-task', 'fuTask(fuData.rows[0])'],
      ['followups-flag', 'fuFlag(fuData.rows[0])'],
      ['followups-report', 'fuFlag(null)'],
    ];
    for (const [key, js] of FU_STOPS) {
      await page.evaluate(() => openMainTab('tabFollowups')); await sleep(1500);
      const fr = await frameOf(page, VISIBLE_TAB_FRAME);
      if (!fr) { await record(`dialog:${key}`, await measure(page, null), await shot('dialog_' + key)); continue; }
      await fr.evaluate((js) => { try { (0, eval)(js); } catch (e) { console.error(e); } }, js); await sleep(1500);
      await record(`dialog:${key}`, await measure(page, fr), await shot('dialog_' + key));
      await fr.evaluate(() => { Swal.close(); fuOpenGroups.clear(); fuRender(); }); await sleep(300);
    }

    // The Code dialog (public/js/ycCodeBox.js), opened through the launcher's
    // own dispatch, with code typed in and run (the mock answers the audit
    // POST with its generic success): the result, an unbroken 4,000-character
    // string, must wrap inside the box. The editor scrolls sideways by design
    // (wrap off) and holds no child nodes, so m.boxes never sees its text.
    await page.evaluate(() => openMainTab('tabHome')); await sleep(500);
    const cbOpen = await page.evaluate(() => ycLauncher.exec('code') === true && !!(window.ycCodeBox && ycCodeBox.isOpen())); await sleep(300);
    if (cbOpen) {
      await page.evaluate(() => {
        document.querySelector('#ycCodeBox textarea').value = "'" + 'x'.repeat(400) + "'.repeat(10)";
        document.querySelector('#ycCodeBox .ycb-run').click();
      }); await sleep(800);
    }
    const cm = await measure(page, null);
    // the run must have produced its long result, or the box measured is an error state
    const cbRan = cbOpen && await page.evaluate(() => document.querySelector('#ycCodeBox .ycb-out').textContent.length === 4000);
    cm.boxes = cbRan ? [await page.evaluate(measureBox, '#ycCodeBox .ycb-box'), await page.evaluate(measureBox, '#ycCodeBox .ycb-out')]
      : [{ sel: cbOpen ? '#ycCodeBox .ycb-out (the run did not produce its result)' : '#ycCodeBox (did not open)', missing: true }];
    await record('dialog:code-box', cm, await shot('dialog_code_box'));

    // The same window, a SEALED run whose two requests each ask for the person's OK (the mock: server.js,
    // /api/survey/outside-send): the first is agreed to, the second declined, so the page's own record of them —
    // two rows above the output, each with a long unbroken address — and the count on the status line are on
    // screen. The code also prints a line in the record's own words: it is text in the output block below.
    const cbSealed = cbOpen && await page.evaluate((code) => {
      const q = (s) => document.querySelector('#ycCodeBox ' + s);
      q('.ycb-clear').click();
      if (q('.ycb-mode').hidden) return false;
      q('.ycb-sealed').click();
      q('textarea').value = code;
      q('.ycb-run').click();
      return true;
    }, CONFIRM_RUN_CODE);
    const cbTold = cbSealed && await answerConfirms(page, '#ycCodeBox .ycb-status');
    const cfm = await measure(page, null);
    cfm.boxes = cbTold ? [await page.evaluate(measureBox, '#ycCodeBox .ycb-box'), await page.evaluate(measureBox, '#ycCodeBox .yc-sealed-record'), await page.evaluate(measureBox, '#ycCodeBox .ycb-out')]
      : [{ sel: cbSealed ? '#ycCodeBox .yc-sealed-record (the sealed run did not end with one request sent and one not sent)' : '#ycCodeBox .ycb-sealed (the Sealed switch is not offered)', missing: true }];
    await record('dialog:code-box:confirms', cfm, await shot('dialog_code_box_confirms'));
    await page.evaluate(() => window.ycCodeBox && ycCodeBox.close()); await sleep(200);

    // "From your AI" (public/js/ycAiInbox.js): the one-time notice in the corner, the list with every kind of row
    // (fixtures/api/ai-inbox.json — a long title and a long app name with an unbroken address, a title with no
    // spaces, a snippet whose connection is no longer active, a text draft, a row flagged before that stays open
    // to its owner, and "there are more"), a row after a flag whose alert was not stored (the mock answers snippet
    // 9001 that way: the sentence and "Flag again" stay on the row), the flag dialog, and the empty list. The mock
    // answers "nothing new" unless told otherwise (server.js AI_INBOX), so the notice is on screen for these
    // steps alone; it is put back at the end. The list, the flag dialog and the notice are also shot in dark. Each
    // step fails when what it is there to measure was not drawn.
    {
      const aiMock = (o) => page.evaluate((o) => fetch('/__mock/ai-inbox', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(o),
      }).then((r) => r.json()), o);
      const dark = (on) => page.evaluate((on) => document.documentElement.setAttribute('data-theme', on ? 'dark' : 'light'), on);
      const wasDark = await page.evaluate(() => document.documentElement.getAttribute('data-theme') === 'dark');
      try {
        await page.evaluate(() => openMainTab('tabHome')); await sleep(300);
        await aiMock({ list: 'items', notice: true });
        const started = await page.evaluate(() => !!window.ycAiInbox && ycAiInbox.start() === true);
        const toastUp = started && await page.waitForFunction(() => {
          const c = document.getElementById('ycAiToast');
          return !!c && c.getBoundingClientRect().height > 0 && /^Your AI filed more than 2 items for you$/.test(c.querySelector('.yai-toast-text').textContent);
        }, { timeout: 10000 }).then(() => true, () => false);
        await sleep(300);
        const tm = await measure(page, null);
        tm.boxes = toastUp ? [await page.evaluate(measureBox, '#ycAiToast')]
          : [{ sel: started ? '#ycAiToast (the notice was not drawn)' : 'ycAiInbox.start() (the notice did not start: no live session for it)', missing: true }];
        await record('dialog:ai-inbox:toast', tm, await shot('dialog_ai_inbox_toast'));
        if (toastUp) { await dark(true); await sleep(200); await record('dialog:ai-inbox:toast:dark', await measure(page, null), await shot('dialog_ai_inbox_toast_dark')); await dark(false); await sleep(200); }

        // the list, opened from the notice's own Open button (else through the launcher), then a flag of 9001
        const listUp = await page.evaluate(() => {
          const b = document.querySelector('#ycAiToast .yai-toast-open');
          if (b) b.click(); else if (window.ycLauncher) ycLauncher.exec('aiInbox');
          return !!(window.ycAiInbox && ycAiInbox.isOpen());
        }) && await page.waitForFunction(() => document.querySelectorAll('#ycAiInbox .yai-item').length === 5 && !document.getElementById('ycAiToast'), { timeout: 10000 }).then(() => true, () => false);
        const flagged = listUp && await page.evaluate(() => {
          const row = document.querySelector('#ycAiInbox .yai-item[data-kind="snippet"][data-id="9001"]');
          row.querySelector('.yai-flagbtn').click();
          document.querySelector('#ycAiInbox .yai-reason input[value="not_asked"]').click();
          document.querySelector('#ycAiInbox .yai-flag-go').click();
          return true;
        }) && await page.waitForFunction(() => {
          const row = document.querySelector('#ycAiInbox .yai-item[data-kind="snippet"][data-id="9001"]');
          const again = row.querySelector('.yai-flagbtn');
          return /^Flagged, but IT could not be told just now\./.test(row.querySelector('.yai-rowmsg').textContent) && !!again && again.textContent === 'Flag again';
        }, { timeout: 10000 }).then(() => true, () => false);
        await sleep(300);
        const lm = await measure(page, null);
        const asMeant = flagged && await page.evaluate(() => {
          const row = (k, id) => document.querySelector(`#ycAiInbox .yai-item[data-kind="${k}"][data-id="${id}"]`);
          const shown = (n) => !!n && n.getBoundingClientRect().height > 0;
          return shown(row('snippet', 9003).querySelector('.yai-note')) && /no longer active/.test(row('snippet', 9003).querySelector('.yai-note').textContent)
            && /still open to its owner/.test(row('snippet', 9002).querySelector('.yai-note').textContent) && !row('snippet', 9002).querySelector('.yai-flagbtn')
            && shown(row('draft', 9101).querySelector('.yai-new')) && shown(document.querySelector('#ycAiInbox .yai-more'));
        });
        lm.boxes = asMeant ? [await page.evaluate(measureBox, '#ycAiInbox .yai-box'), await page.evaluate(measureBox, '#ycAiInbox .yai-body')]
          : [{ sel: !listUp ? '#ycAiInbox (the list was not drawn with its five rows)' : !flagged ? '#ycAiInbox (the flag of snippet 9001 did not end as "IT could not be told")' : '#ycAiInbox (a row is not as the fixture says)', missing: true }];
        await record('dialog:ai-inbox:list', lm, await shot('dialog_ai_inbox_list'));
        if (asMeant) {
          // the last rows and the foot, scrolled into view
          await page.evaluate(() => { const b = document.querySelector('#ycAiInbox .yai-body'); b.scrollTop = b.scrollHeight; }); await sleep(200);
          await record('dialog:ai-inbox:list:end', await measure(page, null), await shot('dialog_ai_inbox_list_end'));
          await dark(true); await sleep(200);
          const ldm = await measure(page, null);
          ldm.boxes = [await page.evaluate(measureBox, '#ycAiInbox .yai-box'), await page.evaluate(measureBox, '#ycAiInbox .yai-body')];
          await record('dialog:ai-inbox:list:dark', ldm, await shot('dialog_ai_inbox_list_dark'));
          await dark(false); await sleep(200);
        }

        // the flag dialog, on the draft with the long subject
        const flagUp = listUp && await page.evaluate(() => {
          const b = document.querySelector('#ycAiInbox .yai-item[data-kind="draft"][data-id="9101"] .yai-flagbtn');
          if (!b) return false;
          b.click();
          const box = document.querySelector('#ycAiInbox .yai-flag');
          return !box.hidden && document.querySelectorAll('#ycAiInbox .yai-reason').length === 3;
        });
        await sleep(300);
        const fm = await measure(page, null);
        fm.boxes = flagUp ? [await page.evaluate(measureBox, '#ycAiInbox .yai-flag-box')] : [{ sel: '#ycAiInbox .yai-flag (the flag dialog did not open)', missing: true }];
        await record('dialog:ai-inbox:flag', fm, await shot('dialog_ai_inbox_flag'));
        if (flagUp) {
          await dark(true); await sleep(200);
          const fdm = await measure(page, null);
          fdm.boxes = [await page.evaluate(measureBox, '#ycAiInbox .yai-flag-box')];
          await record('dialog:ai-inbox:flag:dark', fdm, await shot('dialog_ai_inbox_flag_dark'));
          await dark(false); await sleep(200);
          await page.evaluate(() => document.querySelector('#ycAiInbox .yai-flag-cancel').click());
        }

        // the empty list
        await aiMock({ list: 'empty', notice: false });
        const emptyUp = listUp && await page.evaluate(() => { document.querySelector('#ycAiInbox .yai-refresh').click(); return true; })
          && await page.waitForFunction(() => document.querySelector('#ycAiInbox .yai-msg').textContent === 'Nothing from your AI apps is waiting for you.'
            && !document.querySelector('#ycAiInbox .yai-item'), { timeout: 10000 }).then(() => true, () => false);
        await sleep(200);
        const em = await measure(page, null);
        em.boxes = emptyUp ? [await page.evaluate(measureBox, '#ycAiInbox .yai-box')] : [{ sel: '#ycAiInbox (the empty list was not drawn)', missing: true }];
        await record('dialog:ai-inbox:empty', em, await shot('dialog_ai_inbox_empty'));
      } finally {
        await aiMock({ list: 'items', notice: false });
        await dark(wasDark);
        await page.evaluate(() => { if (window.ycAiInbox) ycAiInbox.close(); const c = document.querySelector('#ycAiToast .yai-toast-x'); if (c) c.click(); });
        await sleep(200);
      }
    }

    // The view of ONE filed snippet (public/js/ycSnippetView.js), for code a
    // connection that acts as an AI user filed (AI user B2): its first line
    // names the AI user and who approved the connection, to the approver
    // (fixtures/api/code-box/snippets/9001.json — "which you approved", with
    // Discard) and to a person the approver named (9002.json — the approver's
    // long name, no Discard). The longest AI user name the rule allows, a long
    // hyphenated approver name, a long app name with an unbroken address, a
    // long title, a long unbroken identifier in the code and Casey's panel.
    // The view has ONE way in — ?snippet=<digits> in the page's own address,
    // read when the page loads — so each state is its own page load, and this
    // is the LAST step of the walk: nothing after it depends on the shell's
    // state. The step fails when the view did not draw the fixture.
    for (const [key, id, discard] of [['approver', 9001, true], ['named', 9002, false]]) {
      await page.goto(new URL('/?snippet=' + id, page.url()).href, { waitUntil: 'networkidle2' });
      await page.waitForFunction(() => window.firmData && document.getElementById('appSidebar').style.display === 'flex', { timeout: 15000 });
      const drawn = await page.waitForFunction(() => {
        const v = document.getElementById('ycSnippetView');
        const from = v && !v.hidden && v.querySelector('.ysv-from');
        return !!from && !from.hidden && /^Filed by the connection of the AI user Intake Assistant \(2\)/.test(from.textContent)
          && v.querySelector('.ysv-code').textContent.length > 100;
      }, { timeout: 10000 }).then(() => true, () => false);
      await sleep(400);
      const sm = await measure(page, null);
      const asMeant = drawn && await page.evaluate((discard) => {
        const v = document.getElementById('ycSnippetView');
        return v.querySelector('.ysv-discard').hidden === !discard && !v.querySelector('.ysv-run').hidden;
      }, discard);
      sm.boxes = asMeant ? [await page.evaluate(measureBox, '#ycSnippetView .ysv-box'), await page.evaluate(measureBox, '#ycSnippetView .ysv-body')]
        : [{ sel: drawn ? `#ycSnippetView (the ${key} state: Discard or Run is not as the fixture says)` : '#ycSnippetView (the snippet an AI user\'s connection filed was not drawn)', missing: true }];
      await record('dialog:snippet-ai:' + key, sm, await shot('dialog_snippet_ai_' + key));
      await page.evaluate(() => window.ycSnippetView && ycSnippetView.close()); await sleep(200);
    }

    // A filed snippet RUN from its view (fixtures/api/code-box/snippets/9003.json: the code of CONFIRM_RUN_CODE,
    // the person's own, no review): two requests ask for an OK, the first agreed to and the second declined — the
    // record's two rows, the count on the status line and the output are on screen under the code.
    await page.goto(new URL('/?snippet=9003', page.url()).href, { waitUntil: 'networkidle2' });
    await page.waitForFunction(() => window.firmData && document.getElementById('appSidebar').style.display === 'flex', { timeout: 15000 });
    const svDrawn = await page.waitForFunction(() => {
      const run = document.querySelector('#ycSnippetView .ysv-run');
      return !!run && !run.hidden && !run.disabled && document.querySelector('#ycSnippetView .ysv-code').textContent.length > 100;
    }, { timeout: 10000 }).then(() => true, () => false);
    if (svDrawn) await page.evaluate(() => document.querySelector('#ycSnippetView .ysv-run').click());
    const svTold = svDrawn && await answerConfirms(page, '#ycSnippetView .ysv-status');
    if (svTold) await page.evaluate(() => { const r = document.querySelector('#ycSnippetView .yc-sealed-record'); r.scrollIntoView({ block: 'center' }); });
    await sleep(300);
    const svm = await measure(page, null);
    svm.boxes = svTold ? [await page.evaluate(measureBox, '#ycSnippetView .ysv-box'), await page.evaluate(measureBox, '#ycSnippetView .ysv-body'), await page.evaluate(measureBox, '#ycSnippetView .yc-sealed-record')]
      : [{ sel: svDrawn ? '#ycSnippetView .yc-sealed-record (the run did not end with one request sent and one not sent)' : '#ycSnippetView (snippet 9003 was not drawn with Run)', missing: true }];
    await record('dialog:snippet-confirms', svm, await shot('dialog_snippet_confirms'));
    await page.evaluate(() => window.ycSnippetView && ycSnippetView.close()); await sleep(200);

    // The view of ONE message draft an AI connection filed (public/js/ycDraftView.js; fixtures/api/mcp-drafts/):
    // an email with one recipient who is a contact and one who is not (9101 — a long app name, a long sender, a long
    // unbroken address, a long subject), a reply (9102 — the message it answers; Cc; no signature), a text (9103)
    // a draft already sent (9104 — one sentence, no Send, no Discard), and a reply from which a send was STARTED
    // before (9105 — the warning, the tick-box above the buttons with Send off, the notice that the reply does not go
    // to the sender, an address with a letter that is not a plain English one, a long contact name in its box, a
    // contact with no name). Like the snippet's view it has ONE way
    // in, ?draft=<digits> in the page's own address, so each state is its own page load. The step fails when the
    // view did not draw the fixture, or drew Send where the fixture means none.
    for (const [key, id, send] of [['email', 9101, true], ['reply', 9102, true], ['text', 9103, true], ['sent', 9104, false], ['started', 9105, true]]) {
      await page.goto(new URL('/?draft=' + id, page.url()).href, { waitUntil: 'networkidle2' });
      await page.waitForFunction(() => window.firmData && document.getElementById('appSidebar').style.display === 'flex', { timeout: 15000 });
      const drawn = await page.waitForFunction(() => {
        const v = document.getElementById('ycDraftView');
        const text = v && !v.hidden && v.querySelector('[data-ydv-field="body"]');
        return !!text && text.value.length > 50 && v.querySelectorAll('.ydv-who-to .ydv-who-row').length > 0;
      }, { timeout: 10000 }).then(() => true, () => false);
      await sleep(400);
      const dm = await measure(page, null);
      const asMeant = drawn && await page.evaluate((send, key) => {
        const v = document.getElementById('ycDraftView');
        const off = (sel) => { const n = v.querySelector(sel); return !n || n.hidden || n.closest('[hidden]') !== null; };
        return off('.ydv-send') === !send && off('.ydv-discard') === !send && off('.ydv-state') === send
          && off('.ydv-f-reply') === (key !== 'reply' && key !== 'started') && off('.ydv-f-subject') === (key === 'text')
          && off('.ydv-started') === (key !== 'started') && off('.ydv-replyto') === (key !== 'started') && off('.ydv-ack') === (key !== 'started')
          && (key !== 'started' || (v.querySelector('.ydv-send').disabled === true && v.querySelectorAll('.ydv-who-flag').length === 1
            && v.querySelectorAll('.ydv-who-name').length === 1 && v.querySelectorAll('.ydv-who-noname').length === 1))
          && (key !== 'email' || (v.querySelectorAll('.ydv-who-row.is-known').length === 1 && v.querySelectorAll('.ydv-who-row.is-unknown').length === 1));
      }, send, key);
      dm.boxes = asMeant ? [await page.evaluate(measureBox, '#ycDraftView .ydv-box'), await page.evaluate(measureBox, '#ycDraftView .ydv-body'), await page.evaluate(measureBox, '#ycDraftView .ydv-foot')]
        : [{ sel: drawn ? `#ycDraftView (the ${key} state is not as the fixture says)` : `#ycDraftView (draft ${id} was not drawn)`, missing: true }];
      await record('dialog:draft:' + key, dm, await shot('dialog_draft_' + key));
      // The recipient rows sit below the first screen of a long draft: a second shot of the started state with the
      // reply notice at the top of the column, so the rows under To and Cc are in the picture for the eye check.
      if (key === 'started' && asMeant) {
        await page.evaluate(() => document.querySelector('#ycDraftView .ydv-replyto').scrollIntoView({ block: 'start' }));
        await sleep(200);
        const rm = await measure(page, null);
        rm.boxes = [await page.evaluate(measureBox, '#ycDraftView .ydv-who-to'), await page.evaluate(measureBox, '#ycDraftView .ydv-who-cc'), await page.evaluate(measureBox, '#ycDraftView .ydv-replyto')];
        await record('dialog:draft:started:rows', rm, await shot('dialog_draft_started_rows'));
      }
      await page.evaluate(() => window.ycDraftView && ycDraftView.close()); await sleep(200);
    }

    // The sign-in box on a page somebody holds (public/index.html loginBlocking): the name fixed, the hint under it
    // and the third button, "Not <name>? Sign out", with a 40-character unbroken username. The holder is whoever's
    // token the page booted with, so this is a page load of its own with that token in place of the walk's; the
    // box is then opened the way an ended session opens it. The step fails when the box is not the fixed one.
    {
      const longName = 'averylongusernameofexactlyfortyletters12';
      const { identifier } = await page.evaluateOnNewDocument((jwt) => { try { localStorage.setItem('jwt', jwt); } catch (_) { } }, fakeJwt({ sub: 1, username: longName }));
      try {
        await page.goto(new URL('/', page.url()).href, { waitUntil: 'networkidle2' });
        await page.waitForFunction(() => window.firmData && document.getElementById('appSidebar').style.display === 'flex', { timeout: 15000 });
        await page.evaluate(() => { loginBlocking(); });
        const drawn = await page.waitForFunction(() => !!document.querySelector('.swal2-popup #password'), { timeout: 10000 }).then(() => true, () => false);
        await sleep(400);
        const lm = await measure(page, null);
        const asMeant = drawn && await page.evaluate((longName) => {
          const shown = (n) => !!n && n.getBoundingClientRect().height > 0;
          const name = document.getElementById('username'), out = Swal.getCancelButton();
          return name.readOnly === true && name.value === longName && shown(document.getElementById('loginLockedHint'))
            && shown(out) && out.textContent === `Not ${longName}? Sign out` && shown(Swal.getDenyButton()) && shown(Swal.getConfirmButton());
        }, longName);
        lm.boxes = asMeant ? [await page.evaluate(measureBox, '.swal2-popup .swal2-actions'), await page.evaluate(measureBox, '.swal2-popup .swal2-cancel')]
          : [{ sel: drawn ? '.swal2-popup (the sign-in box is not the fixed one)' : '.swal2-popup (the sign-in box was not drawn)', missing: true }];
        await record('dialog:relogin-locked', lm, await shot('dialog_relogin_locked'));
      } finally {
        await page.removeScriptToEvaluateOnNewDocument(identifier);
      }
    }
  }
}

// A pane iframe that reloads while the walk holds its Frame handle makes the
// next evaluate throw puppeteer's "Attempted to use detached Frame" — seen
// twice in two days on one width each (after the firm layout editor; after the
// client Documents pane), never reproducible on a lone re-run. It is the
// harness losing its handle, not the page overflowing, so a width that dies
// that way is walked ONCE more from a fresh page (its partial rows and counts
// discarded); a second death, or any other error, still ends the run with
// exit 2 as before. (2026-11-11)
function isDetachedFrameError(err) {
  const m = String((err && err.message) || err || '');
  // The detached frame is usually the first symptom of Chromium going away
  // (2026-11-11: the retry's fresh page then failed with ConnectionClosedError),
  // so a closed connection / target / session counts as the same death.
  return /Attempted to use detached Frame|Connection closed|Target closed|Session closed/i.test(m);
}
const WIDTH_ATTEMPTS = 2;

// ── main ────────────────────────────────────────────────────────────────────
(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const { server, url } = await start(0);
  const launch = () => puppeteer.launch({ executablePath: findChrome(), headless: true, args: ['--no-sandbox'] });
  let browser = await launch();
  const report = [];
  let overflowCount = 0, errorCount = 0;

  try {
    for (const W of WIDTHS) for (let attempt = 1; attempt <= WIDTH_ATTEMPTS; attempt++) {
      const mark = { rows: report.length, overflowCount, errorCount };
      // A death that took Chromium with it leaves `browser` disconnected: a
      // fresh page cannot be opened on it, so the retry launches a new one.
      if (!browser.connected) {
        console.log(`${W}  RELAUNCH  the browser connection is closed — launching a new Chromium for this attempt`);
        try { await browser.close(); } catch (_) { /* already gone */ }
        browser = await launch();
      }
      let page = null;
      try {
      page = await browser.newPage();
      await page.setViewport({ width: W, height: 812, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
      await page.evaluateOnNewDocument((jwt) => { try { localStorage.setItem('jwt', jwt); } catch (_) { } }, fakeJwt());
      let errors = [];
      page.on('pageerror', (e) => errors.push(String(e.message || e).slice(0, 160)));
      // pageerror sees exceptions only; "ResizeObserver loop completed with
      // undelivered notifications" reaches a window `error` listener and never
      // pageerror. So every frame (evaluateOnNewDocument runs in iframes too)
      // also reports window error / unhandledrejection. An exception reaches
      // BOTH channels; the listener sends the text pageerror records (the
      // thrown value's message, not the event's "Uncaught …"), so the
      // per-surface Set in the record callback folds the pair into one.
      await page.exposeFunction('__ycSurveyError', (msg) => errors.push(String(msg).slice(0, 160)));
      await page.evaluateOnNewDocument(() => {
        const send = (x) => { try { window.__ycSurveyError(String((x && x.message) || x)); } catch (_) { } };
        addEventListener('error', (e) => send(e.error != null ? e.error : e.message));
        addEventListener('unhandledrejection', (e) => send(e.reason));
      });
      await page.goto(url + '/', { waitUntil: 'networkidle2' });
      await page.waitForFunction(() => window.firmData && document.getElementById('appSidebar').style.display === 'flex', { timeout: 15000 });

      await walk(page, W, async (key, m, shotFile) => {
        const bad = overflowOf(m);
        const errs = [...new Set(errors)]; errors = [];
        overflowCount += bad.length ? 1 : 0;
        errorCount += errs.length ? 1 : 0;
        report.push({ width: W, surface: key, overflow: bad, errors: errs, screenshot: shotFile });
        const tag = bad.length ? 'OVERFLOW' : (errs.length ? 'errors  ' : 'ok      ');
        console.log(`${W}  ${tag}  ${key}${bad.length ? '\n          ' + bad.join('\n          ') : ''}${errs.length ? '\n          ! ' + errs.join('\n          ! ') : ''}`);
      });
      await page.close();
      break;
      } catch (err) {
        try { if (page) await page.close(); } catch (_) { /* already gone */ }
        if (!isDetachedFrameError(err) || attempt >= WIDTH_ATTEMPTS) throw err;
        report.length = mark.rows; overflowCount = mark.overflowCount; errorCount = mark.errorCount;
        console.log(`${W}  RETRY     detached frame mid-walk (${String(err.message || err).slice(0, 80)}) — walking this width once more from a fresh page`);
      }
    }
  } finally {
    await browser.close();
    server.close();
  }

  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 1));
  console.log(`\n${report.length} surfaces, ${overflowCount} overflowing, ${errorCount} with page errors.  Screenshots + report.json: ${OUT}`);
  process.exit(overflowCount || (FAIL_ON_ERRORS && errorCount) ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
