// lib/codeBoxFrame.js
//
// The document a sealed code run's frame loads (snippet box S1), and the
// headers it is served with. Built ONCE at load from two files:
//   views/codeBoxFrame/boot.js     the trusted bootstrap, inline in the page
//   views/codeBoxFrame/prelude.js  the worker's convenience layer, carried
//                                  inside the bootstrap as a string
// They live in views/, not public/, so the static middleware never serves
// them as scripts of the app's own origin.
//
// The Content-Security-Policy names the inline bootstrap by the SHA-256 of
// the exact text this module serves, computed here from those bytes: nothing
// else may run in the frame (no unsafe-inline, no unsafe-eval, no blob: in
// script-src); a worker may be started from a blob: only; nothing may be
// fetched (default-src 'none'); `sandbox allow-scripts` holds even when the
// document is opened outside the sandboxed iframe the host makes; and only
// this origin may frame it. The page carries no user data and needs no login.
// tests/codeBoxFrame.test.js recomputes the hash from the served body.

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DIR = path.join(__dirname, '..', 'views', 'codeBoxFrame');
const FRAME_PATH = '/code-box/frame';   // public/js/ycSealedBox.js FRAME_URL

function build() {
  const prelude = fs.readFileSync(path.join(DIR, 'prelude.js'), 'utf8');
  const tpl = fs.readFileSync(path.join(DIR, 'boot.js'), 'utf8');
  for (const slot of ['__PRELUDE_JSON__', '__LINES_BEFORE__']) {
    if (tpl.split(slot).length !== 2) throw new Error(`codeBoxFrame: boot.js must name ${slot} exactly once`);
  }
  // `<` is written as an escape so no text of the prelude can end the inline script.
  const preludeJson = JSON.stringify(prelude).replace(/</g, '\\u003c');
  // Lines the worker's source holds before the snippet's first line: the prelude's, plus the wrapper's own.
  const linesBefore = prelude.split('\n').length + 1;
  const boot = tpl.replace('__PRELUDE_JSON__', () => preludeJson).replace('__LINES_BEFORE__', () => String(linesBefore));
  if (/<\/script|<!--/i.test(boot)) throw new Error('codeBoxFrame: the bootstrap would end its own script element');
  const hash = crypto.createHash('sha256').update(boot, 'utf8').digest('base64');
  const html = '<!doctype html><html><head><meta charset="utf-8"><title>Sealed code</title></head><body><script>' + boot + '</script></body></html>';
  const csp = `default-src 'none'; script-src 'sha256-${hash}'; worker-src blob:; sandbox allow-scripts; frame-ancestors 'self'`;
  return Object.freeze({ html, boot, hash, csp, linesBefore });
}

const FRAME = build();

/** GET handler: the fixed document, never cached, never sniffed. */
function serve(_req, res) {
  res.set('Content-Security-Policy', FRAME.csp);
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('X-Frame-Options', 'SAMEORIGIN');
  res.set('Cache-Control', 'no-store');
  res.set('Referrer-Policy', 'no-referrer');
  res.type('html').send(FRAME.html);
}

module.exports = { FRAME, FRAME_PATH, serve, _build: build };
