// The live git commit, end to end: cloudbuild.yaml → Dockerfile (APP_COMMIT) →
// lib/appBuild.commit → GET /api/version `commit` → the sidebar's "Ver ba5b2c8".
//
// Why the build files are pinned here: without the build arg the whole feature
// is INERT and nothing else notices — appBuild finds no .git in the image,
// `commit` is null, and the sidebar quietly falls back to the build date. The
// ARG-before-ENV order is load-bearing too: an ENV that expands an ARG declared
// later expands to "". (build-commit slice, 2026-12-01)

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { JSDOM } = require('jsdom');

const ROOT = path.join(__dirname, '..');
const FULL = 'ba5b2c8e2e9ea1a824be206d4d48b818fa594c90';

function freshAppBuild(env) {
  const saved = process.env.APP_COMMIT;
  if (env === undefined) delete process.env.APP_COMMIT;
  else process.env.APP_COMMIT = env;
  let mod;
  try {
    jest.isolateModules(() => {
      mod = require('../lib/appBuild');
    });
  } finally {
    if (saved === undefined) delete process.env.APP_COMMIT;
    else process.env.APP_COMMIT = saved;
  }
  return mod;
}

describe('lib/appBuild.commit', () => {
  const { parseCommit } = require('../lib/appBuild');

  test('parseCommit accepts a 7–40 hex SHA, lower-cases it, rejects the rest', () => {
    expect(parseCommit(FULL)).toBe(FULL);
    expect(parseCommit(FULL.toUpperCase())).toBe(FULL);
    expect(parseCommit(`  ${FULL}\n`)).toBe(FULL);
    expect(parseCommit('ba5b2c8')).toBe('ba5b2c8');
    expect(parseCommit('ba5b2c')).toBeNull(); // 6 — shorter than git's own short form
    expect(parseCommit(FULL + 'a')).toBeNull(); // 41
    expect(parseCommit('svpcac-02286-nn2')).toBeNull(); // a revision name is not a commit
    expect(parseCommit('gggggggg')).toBeNull();
    expect(parseCommit('')).toBeNull();
    expect(parseCommit(null)).toBeNull();
    expect(parseCommit(undefined)).toBeNull();
  });

  test('APP_COMMIT (what the Dockerfile bakes in) wins and is normalised', () => {
    expect(freshAppBuild(FULL.toUpperCase()).commit).toBe(FULL);
  });

  test('without APP_COMMIT it is the checkout HEAD (local dev / jest)', () => {
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT }).toString().trim();
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(freshAppBuild(undefined).commit).toBe(head);
    expect(freshAppBuild('svpcac-02286-nn2').commit).toBe(head); // garbage env → fallback, never garbage
  });
});

describe('GET /api/version', () => {
  test('carries `commit` next to build / revision', async () => {
    const appBuild = require('../lib/appBuild');
    const router = require('../routes/api.version');
    const layer = router.stack.find((l) => l.route && l.route.path === '/api/version');
    expect(layer).toBeTruthy();
    let body = null;
    const res = { set() {}, json(b) { body = b; } };
    const req = { db: { query: async () => [[]] } };
    await layer.route.stack[0].handle(req, res);
    expect(body).toMatchObject({ build: appBuild.build, revision: appBuild.revision, commit: appBuild.commit, mtime: appBuild.mtime });
    expect(body.commit).toMatch(/^[0-9a-f]{40}$/); // in jest: the checkout HEAD
  });
});

describe('the deploy wiring that makes the commit reach the image', () => {
  test('cloudbuild.yaml passes $COMMIT_SHA to the docker build step', () => {
    const yml = fs.readFileSync(path.join(ROOT, 'cloudbuild.yaml'), 'utf8');
    const buildStep = yml.split(/\n  - name:/).find((s) => /^\s*-\s*build\s*$/m.test(s));
    expect(buildStep).toBeTruthy();
    expect(buildStep).toMatch(/^\s*- --build-arg=COMMIT_SHA=\$COMMIT_SHA\s*$/m);
  });

  test('Dockerfile declares ARG COMMIT_SHA before ENV APP_COMMIT expands it', () => {
    const df = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
    const arg = df.search(/^ARG COMMIT_SHA(=.*)?$/m);
    const env = df.search(/^ENV APP_COMMIT=\$COMMIT_SHA$/m);
    expect(arg).toBeGreaterThan(-1);
    expect(env).toBeGreaterThan(-1);
    expect(arg).toBeLessThan(env);
    // .git never ships in the image, so the env var is the ONLY production source.
    expect(fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8')).toMatch(/^\.git$/m);
  });
});

describe('the sidebar label (public/js/versionGuard.js)', () => {
  const SRC = fs.readFileSync(path.join(ROOT, 'public/js/versionGuard.js'), 'utf8');

  async function boot(versionBody) {
    const dom = new JSDOM('<!doctype html><body><div class="sb-version" data-app-version="Ver">Ver …</div></body>', {
      url: 'https://app.example/',
      runScripts: 'outside-only',
      pretendToBeVisual: true,
    });
    const w = dom.window;
    w.fetch = jest.fn(async () => ({ ok: true, json: async () => versionBody }));
    w.eval(SRC);
    w.VersionGuard.check();
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    expect(w.fetch).toHaveBeenCalledTimes(1);
    return w;
  }

  const MTIME = Date.UTC(2026, 7, 8, 14, 34); // 2026-08-08 14:34Z

  test('shows the short commit, keeps the full one and the date in the tooltip', async () => {
    const w = await boot({ build: 'svpcac-02286-nn2', revision: 'svpcac-02286-nn2', mtime: MTIME, commit: FULL, minBuild: 0 });
    const el = w.document.querySelector('[data-app-version]');
    expect(el.textContent).toBe('Ver ba5b2c8');
    expect(el.title).toContain('Build svpcac-02286-nn2');
    expect(el.title).toContain('Commit ' + FULL);
    expect(el.title).toMatch(/2026/); // the date line
    expect(w.VersionGuard.versionText()).toBe('ba5b2c8');
    expect(w.VersionGuard.info()).toMatchObject({ bootBuild: 'svpcac-02286-nn2', bootMtime: MTIME, bootCommit: FULL });
  });

  test('a server that does not know its commit → the build-date label, as before', async () => {
    for (const body of [
      { build: 'mt-1', mtime: MTIME, commit: null, minBuild: 0 },
      { build: 'mt-1', mtime: MTIME, minBuild: 0 }, // an older server: no field at all
    ]) {
      const w = await boot(body);
      const el = w.document.querySelector('[data-app-version]');
      expect(el.textContent).toMatch(/^Ver b26\.08\d\d\.\d{4}$/); // local-zone minute, so only the shape
      expect(el.title).not.toContain('Commit');
      expect(w.VersionGuard.versionText()).toBe(el.textContent.slice(4));
      expect(w.VersionGuard.info().bootCommit).toBeNull();
    }
  });

  test('a fetch that never answers leaves the fallback text alone', async () => {
    const dom = new JSDOM('<!doctype html><body><div data-app-version="Ver">Ver …</div></body>', { url: 'https://app.example/', runScripts: 'outside-only' });
    dom.window.fetch = jest.fn(async () => ({ ok: false, status: 503 }));
    dom.window.eval(SRC);
    dom.window.VersionGuard.check();
    for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
    expect(dom.window.document.querySelector('[data-app-version]').textContent).toBe('Ver …');
    expect(dom.window.VersionGuard.versionText()).toBeNull();
  });
});
