// scripts/mobile-survey/server.js
//
// A stand-in origin for layout testing: serves public/ the way server.js does
// (express.static, so text/html gets the same charset header — case.html and
// contact.html have no <meta charset> and depend on it), and answers the API
// from synthetic fixtures. NO database, NO auth: every /api/* and /admin/*
// request succeeds.
//
//   POST /login                   -> a fake, UNSIGNED token (any username and
//                                    password) so the page can be browsed by
//                                    hand; nothing here verifies it.
//   GET /api/firm-data            -> fixtures/firm-data.json. Its
//                                    settings.app_logo_url is a path on this
//                                    server; it goes out with the server's own
//                                    origin in front, because the shell shows
//                                    only an http(s) logo address.
//   GET /__survey/wide-logo.svg   -> a 6:1 wordmark, the widest header logo a
//                                    firm can set (the header holds it to a
//                                    maximum width): the header is surveyed
//                                    with the logo that takes the most room.
//   ANY /api/<path>, /admin/<path> -> fixtures/api/<path>.json when it exists
//                                    (exact path only — /api/cases/X/pipeline
//                                    does NOT fall back to /api/cases/X),
//                                    otherwise an empty-success envelope.
//   ANY /checklists[/…], /checkitems[/…]
//                                 -> the same, for the Notes & Lists routes,
//                                    which are ROOT routes (routes/api.checklists.js
//                                    mounts without /api): fixtures/api/checklists.json
//                                    is the board (`checklistsDiv`, checklistView.html).
//                                    Until 2026-11-14 the mock served them as static
//                                    404s, so the board rendered only its error banner
//                                    at every width and its layout was never surveyed.
//   PUT /api/ui-config            -> echoes the body's document back as saved
//   POST /api/ui-config/versions/:id/restore
//                                 -> fixtures/api/ui-config/versions/<id>.json's
//                                    document as the restored one (else 404).
//                                    No state: the Firm tab (Config shell) can be
//                                    clicked through, nothing persists. The GETs
//                                    …/pickers, …/versions[/<id>] are plain fixtures.
//   GET/PUT /api/app-settings[…]  -> fixtures/api/app-settings.json, filtered
//                                    by ?home=; history per key; PUT / restore
//                                    echo (see the route block below).
//   POST /__mock/persona          -> { persona: 'su' | 'staff' } — who the mock
//                                    answers as (see PERSONA below).
//   POST /__mock/ai-inbox         -> { list: 'items' | 'empty', notice: bool } —
//                                    what the "From your AI" routes answer
//                                    (see AI_INBOX below).
//   GET /api/ai-inbox[/new], POST /api/ai-inbox/flag
//                                 -> the list fixture or an empty list; nothing
//                                    new unless the notice is switched on; a flag
//                                    answered as the route answers it (below).
//   GET /api/ui-config            -> fixtures/api/ui-config.json (can_edit_firm)
//                                    with firm / user taken from firm-data.json's
//                                    `ui`: one source for the layers, as in
//                                    production (the layout editor re-reads them).
//   GET /manual[/:section[/:file]] -> the REAL routes/manuals.js, reading the
//                                    repo's manual/ from disk (no DB); only its
//                                    auth middleware is swapped for a
//                                    pass-through (manualsRouter below).
//
// Fixtures are synthetic on purpose (the repo is treated as public): no real
// staff, clients, phone numbers or emails. See README.md.
//
// Standalone:  node scripts/mobile-survey/server.js [port]   (default 8765)
// survey.js starts it in-process via start().

'use strict';

const path    = require('path');
const fs      = require('fs');
const express = require('express');

const ROOT     = path.join(__dirname, '..', '..');
const PUBLIC   = path.join(ROOT, 'public');
const FIXTURES = path.join(__dirname, 'fixtures');

// Covers the list shapes the panes read (data / rows / items / entries /
// documents …) so an un-fixtured endpoint renders an empty state, not a crash.
const EMPTY = Object.freeze({
  status: 'success', ok: true, success: true, total: 0, count: 0,
  data: [], rows: [], items: [], results: [], entries: [], list: [], documents: [],
});

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** '{{TODAY}}' / '{{TODAY+N}}' / '{{TODAY-N}}' in a fixture → the local civil
 *  date N days out (YYYY-MM-DD), resolved at read time. Date-driven fixtures
 *  (calendar-feed.json) stay inside the surveyed week forever instead of
 *  rotting past it. Same en-CA idiom the panes themselves use. */
function resolveDates(text) {
  return text.replace(/\{\{TODAY([+-]\d+)?\}\}/g, (_, off) =>
    new Date(Date.now() + (Number(off) || 0) * 86400000).toLocaleDateString('en-CA'));
}

// The persona the mock answers as (settings arc): 'su' — the fixture user,
// a superuser holding every capability (the default); 'staff' — a staff-only
// user: GET /api/ui-config says neither gate, the settings API serves no
// system / comms rows and nothing editable, and a fixture with a `.staff`
// twin (fixtures/api/<path>.staff.json — mailboxes, phone-lines/readable)
// answers from the twin. Switched by POST /__mock/persona { persona }; the
// survey flips it around the steps that need it and reloads the pane.
let PERSONA = 'su';

// What the "From your AI" routes answer (public/js/ycAiInbox.js): the list is
// fixtures/api/ai-inbox.json or empty; GET /api/ai-inbox/new answers nothing
// new unless `notice` is on (then fixtures/api/ai-inbox/new.json) — the shell
// asks it at every boot, and a notice in the corner of every other surface
// of the walk would be measured with it. Switched by POST /__mock/ai-inbox;
// the survey switches it back after its own steps.
const AI_INBOX = { list: 'items', notice: false };

function fixtureFor(urlPath) {
  // '/api/cases/TESTCASE1' -> fixtures/api/cases/TESTCASE1.json
  const rel = urlPath.replace(/^\/(api|admin)\//, '').replace(/^\//, '');   // root routes (/checklists) map like /api ones
  if (!rel || rel.includes('..')) return null;
  const twin = PERSONA !== 'su' && path.join(FIXTURES, 'api', `${rel}.${PERSONA}.json`);
  const file = twin && fs.existsSync(twin) ? twin : path.join(FIXTURES, 'api', rel + '.json');
  return fs.existsSync(file) ? JSON.parse(resolveDates(fs.readFileSync(file, 'utf8'))) : null;
}

/** Unsigned JWT-shaped token with a far-future exp. The shell only decodes
 *  the payload (exp, username, and sub — who holds the page, and who "From
 *  your AI" asks for) — it never verifies a signature. */
function fakeJwt(claims = {}) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub: 1, userId: 1, username: 'layout-test', exp: 4102444800, ...claims })}.x`;
}

/** The real routes/manuals.js with its one dependency outside express/fs —
 *  lib/auth.jwtOrApiKey — replaced by a pass-through: the module is pre-seeded
 *  in require.cache for the duration of the router's require, then the cache
 *  entry is put back the way it was, so nothing else loaded in this process
 *  ever gets the stub. The router captures the stub at require time. */
let manualsRouterCache = null;
function manualsRouter() {
  if (manualsRouterCache) return manualsRouterCache;
  const Module   = require('module');
  const authPath = require.resolve(path.join(ROOT, 'lib', 'auth.jwtOrApiKey'));
  const routerPath = require.resolve(path.join(ROOT, 'routes', 'manuals'));
  const prevAuth = require.cache[authPath];
  const prevRouter = require.cache[routerPath];
  const stub = new Module(authPath);
  stub.filename = authPath;
  stub.loaded = true;
  stub.exports = (req, res, next) => next();
  require.cache[authPath] = stub;
  delete require.cache[routerPath];
  try {
    manualsRouterCache = require(routerPath);
  } finally {
    if (prevAuth) require.cache[authPath] = prevAuth; else delete require.cache[authPath];
    if (prevRouter) require.cache[routerPath] = prevRouter; else delete require.cache[routerPath];
  }
  return manualsRouterCache;
}

function createApp({ log = null } = {}) {
  const app = express();

  app.post('/login', (req, res) => res.json({ token: fakeJwt() }));
  app.post('/__mock/persona', express.json(), (req, res) => {
    const p = (req.body || {}).persona;
    if (p !== 'su' && p !== 'staff') return res.status(400).json({ error: 'persona: su | staff' });
    PERSONA = p;
    res.json({ persona: PERSONA });
  });

  app.post('/__mock/ai-inbox', express.json(), (req, res) => {
    const b = req.body || {};
    if ((b.list !== 'items' && b.list !== 'empty') || typeof b.notice !== 'boolean') return res.status(400).json({ error: 'list: items | empty, notice: true | false' });
    AI_INBOX.list = b.list;
    AI_INBOX.notice = b.notice;
    res.json({ ...AI_INBOX });
  });
  // "From your AI" (routes/api.aiInbox.js): the shapes are the route's own. A flag of snippet 9001 is answered
  // "flagged, and the alert is not stored" (alerted false), so the row keeps its Flag button; any other flag is
  // answered alerted, and dismissed by the list fixture's own may_discard.
  app.get('/api/ai-inbox', (req, res) => {
    res.json(AI_INBOX.list === 'empty' ? { status: 'success', items: [], more: false } : fixtureFor('/api/ai-inbox'));
  });
  app.get('/api/ai-inbox/new', (req, res) => {
    res.json(AI_INBOX.notice ? fixtureFor('/api/ai-inbox/new') : { status: 'success', count: 0, items: [], more: false });
  });
  app.post('/api/ai-inbox/flag', express.json(), (req, res) => {
    const b = req.body || {};
    const it = fixtureFor('/api/ai-inbox').items.find((x) => x.kind === b.kind && x.id === b.id);
    if (!it || !['not_asked', 'wrong', 'other'].includes(b.reason)) return res.status(404).json({ status: 'error', message: 'Not found' });
    res.json({ status: 'success', kind: it.kind, id: it.id, flagged: true, dismissed: it.may_discard === true, alerted: it.id !== 9001,
      ...(it.kind === 'draft' ? { send_starts: 0, send_started_at: null } : {}) });
  });

  app.use(manualsRouter());

  // GET /api/ui-config: its layers ARE firm-data.json's `ui` — in production
  // both reads come from one uiConfigService.readFor, and the layout editor
  // (ui-custom S4b) refreshes the shell from this read when the two differ, so
  // a mock that disagreed with itself would re-run the launcher mid-survey.
  // The rest (can_edit_firm, …) comes from fixtures/api/ui-config.json.
  app.get('/api/ui-config', (req, res) => {
    const ui = readJson(path.join(FIXTURES, 'firm-data.json')).ui || {};
    const staff = PERSONA === 'staff' ? { can_edit_firm: false, can_edit_system: false } : {};
    res.json({ ...fixtureFor('/api/ui-config'), ...staff, firm: ui.firm || {}, user: ui.user || {} });
  });

  // ui-custom S3.2 — the Firm tab's two writes (stateless; see the header).
  app.put('/api/ui-config', express.json(), (req, res) => {
    const b = req.body || {};
    res.json({ status: 'success', scope: b.scope, config_key: b.config_key, config: b.config, changed: true, versioned: b.scope === 'firm' });
  });
  app.post(/^\/api\/ui-config\/versions\/(\d+)\/restore$/, (req, res) => {
    const v = fixtureFor(`/api/ui-config/versions/${req.params[0]}`);
    if (!v || !v.version) return res.status(404).json({ status: 'error', message: 'Version not found' });
    res.json({ status: 'success', scope: 'firm', config_key: v.version.config_key, config: v.version.config,
      changed: true, versioned: true, restored_from: v.version.id });
  });

  // Settings arc — the settings API (routes/api.appSettings.js): GET serves
  // fixtures/api/app-settings.json filtered by ?home= the way the route does
  // (sections only for the homes served); PUT echoes the value; history is a
  // plain per-key fixture (fixtures/api/app-settings/<key>/history.json, else
  // none); restore answers that history's OLD value. Stateless, like the
  // Firm tab's ui-config writes above.
  app.get('/api/app-settings', (req, res) => {
    const all = fixtureFor('/api/app-settings');
    if (PERSONA === 'staff') {   // what the route serves a staff-only user: no system / comms rows, nothing editable
      all.caps = { firm: false, system: false };
      all.settings = all.settings.filter((r) => r.home !== 'system' && r.home !== 'comms').map((r) => ({ ...r, can_edit: false }));
    }
    const homes = String(req.query.home || '').split(',').map((h) => h.trim()).filter(Boolean);
    const settings = homes.length ? all.settings.filter((r) => homes.includes(r.home)) : all.settings;
    const sections = {};
    for (const r of settings) sections[r.home] = all.sections[r.home];
    res.json({ ...all, sections, settings });
  });
  app.get(/^\/api\/app-settings\/([^/]+)\/history$/, (req, res) => {
    const h = fixtureFor(`/api/app-settings/${req.params[0]}/history`);
    res.json(h || { status: 'success', key: req.params[0], versions: [] });
  });
  app.put(/^\/api\/app-settings\/([^/]+)$/, express.json(), (req, res) => {
    res.json({ status: 'success', setting: { key: req.params[0], value: String((req.body || {}).value ?? ''), updated_at: new Date().toISOString() } });
  });
  app.post(/^\/api\/app-settings\/([^/]+)\/restore$/, express.json(), (req, res) => {
    const h = fixtureFor(`/api/app-settings/${req.params[0]}/history`);
    const v = h && h.versions.find((x) => x.id === Number((req.body || {}).version_id));
    if (!v) return res.status(404).json({ status: 'error', message: 'Version not found' });
    res.json({ status: 'success', setting: { key: req.params[0], value: v.old_value ?? '', updated_at: new Date().toISOString() } });
  });

  // A SEALED code run whose requests ask for the person's OK (dialog:code-box:confirms, dialog:snippet-confirms):
  // the real frame document (lib/codeBoxFrame.js, as routes/api.codeBox.js serves it), a run opened as sealed —
  // for a filed snippet, with the fixture's own code — one address that is asked about (428 until the request
  // carries a confirmation), and the route that records a confirmation. Nothing here judges anything: the gate's
  // rules are tests/codeRunGate.test.js; this is only enough of a server for the page to draw what it draws.
  const codeBoxFrame = require(path.join(ROOT, 'lib', 'codeBoxFrame'));
  app.get(codeBoxFrame.FRAME_PATH, codeBoxFrame.serve);
  app.post('/api/code-box/runs', express.json(), (req, res, next) => {
    const b = req.body || {};
    if (b.mode !== 'sealed') return next();            // a page-mode run: the generic answer below, as before
    const filed = b.snippet_id ? fixtureFor(`/api/code-box/snippets/${Number(b.snippet_id)}`) : null;
    res.json({ status: 'success', run_id: 1, mode: 'sealed', lifetime_s: 1800,
      ...(filed ? { snippet_id: filed.snippet.id, sha256: filed.snippet.sha256, code: filed.snippet.code } : {}) });
  });
  app.post(/^\/api\/code-box\/runs\/\d+\/confirm$/, (req, res) => res.json({ status: 'success', token: 'survey-confirmation', expires_in_s: 120 }));
  app.post('/api/survey/outside-send', (req, res) => {
    if (req.get('X-YC-Code-Run') && !req.get('X-YC-Code-Confirm')) {
      return res.status(428).json({ error: 'This call needs your confirmation. It is sent only after you confirm it.', code: 'code_run_confirm_required', label: 'send an email' });
    }
    res.json({ status: 'success' });
  });

  app.all(/^\/(api\/|admin\/|checklists(\/|$)|checkitems(\/|$))/, (req, res) => {
    let body = fixtureFor(req.path) || EMPTY;
    if (req.path === '/api/firm-data') {
      body = readJson(path.join(FIXTURES, 'firm-data.json'));
      const logo = body.settings && body.settings.app_logo_url;
      if (typeof logo === 'string' && logo.startsWith('/')) {
        body.settings.app_logo_url = `${req.protocol}://${req.get('host')}${logo}`;
      }
    }
    if (log) log(`${req.method} ${req.path} ${body === EMPTY ? 'empty' : 'fixture'}`);
    res.json(body);
  });

  app.get('/__survey/wide-logo.svg', (req, res) => {
    res.type('image/svg+xml').send('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="100" viewBox="0 0 600 100">'
      + '<rect width="600" height="100" rx="12" fill="#1b3a5c"/>'
      + '<text x="300" y="64" font-family="sans-serif" font-size="44" fill="#fff" text-anchor="middle">SURVEY &amp; PARTNERS</text></svg>');
  });

  app.get('/', (req, res) => res.sendFile(path.join(PUBLIC, 'index.html')));
  app.use(express.static(PUBLIC));
  return app;
}

/** Start on `port` (0 = any free port). Resolves { server, url }. */
function start(port = 0, opts = {}) {
  return new Promise((resolve, reject) => {
    const server = createApp(opts).listen(port, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
    });
    server.on('error', reject);
  });
}

module.exports = { start, createApp, fakeJwt };

if (require.main === module) {
  const port = Number(process.argv[2]) || 8765;
  start(port, { log: (l) => console.log(l) }).then(({ url }) => {
    console.log(`mobile-survey mock origin on ${url} — open it in a browser at phone width`);
  });
}
